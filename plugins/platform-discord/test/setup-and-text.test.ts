import type { SetupContext } from '@tsugimori/plugin-sdk';

import { SetupError, userMentionLinks } from '@tsugimori/plugin-sdk';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import plugin from '../src/index.ts';
import {
  closeFailure,
  discordMessages,
  intentsFailure,
  tokenFailure,
} from '../src/messages.ts';
import {
  discordChecks,
  discordSetup,
  invitePermissions,
} from '../src/setup.ts';
import { discordContent, splitContent } from '../src/text.ts';
import { appId, botId, fakeFetch, ownerId, token } from './fixtures/discord.ts';

test('Discord declares its label, mention syntax and user ID pattern', () => {
  const factory = plugin.adapters!.discord!;
  assert.equal(factory.label, 'Discord');
  assert.deepEqual(
    [
      ...userMentionLinks(
        '[Ann](discord://user?id=200000000000000002) [Bad](discord://user?id=12)',
        factory.mentionSyntax,
      ),
    ].map(({ userId }) => userId),
    ['200000000000000002'],
  );
  assert.ok(factory.userIdPattern!.test(ownerId));
  assert.ok(!factory.userIdPattern!.test('12345'));
});

test('Markdown becomes Discord Markdown without tables or stray formatting', () => {
  const text = [
    '# Title',
    '#### Small',
    'Some **bold**, *it*, ~~gone~~, `code` and [a link](https://example.com/a_(b)).',
    '- item',
    '> quoted',
    '',
    '| a | b |',
    '|---|---|',
    '| 1 | 2 |',
    '',
    'Tag [Ann](discord://user?id=200000000000000002), not <@123456789012345678> or @everyone.',
  ].join('\n');
  assert.equal(
    discordContent({ text, format: 'markdown' }),
    [
      '# Title',
      '**Small**',
      'Some **bold**, *it*, ~~gone~~, `code` and [a link](https://example.com/a_%28b%29).',
      '- item',
      '> quoted',
      '',
      '```',
      '| a | b |',
      '|---|---|',
      '| 1 | 2 |',
      '```',
      '',
      'Tag <@200000000000000002>, not \\<@123456789012345678> or @everyone.',
    ].join('\n'),
  );
  // Plain text shows as written.
  assert.equal(
    discordContent({ text: '# 1. *x* snake_case https://a.example/x_y_' }),
    '\\# 1. \\*x\\* snake_case https://a.example/x_y_',
  );
  assert.equal(
    discordContent({ text: '1. first\n- second' }),
    '1\\. first\n\\- second',
  );
  assert.equal(
    discordContent({ text: 'hi', mentions: ['200000000000000002'] }),
    'hi\n\n<@200000000000000002>',
  );
});

test('splitting keeps code blocks closed and reopened with their language', () => {
  const code = Array.from(
    { length: 200 },
    (_, index) => `line ${index} ${'x'.repeat(10)}`,
  );
  const parts = splitContent(
    ['intro', '```ts', ...code, '```', 'outro'].join('\n'),
  );
  assert.ok(parts.length > 1);
  for (const [index, part] of parts.entries()) {
    assert.ok(part.length <= 2_000);
    assert.equal(part.match(/^```/gmu)!.length % 2, 0, 'Every block is closed');
    if (index > 0) assert.ok(part.startsWith('```ts\n'));
  }
  assert.ok(parts.at(-1)!.endsWith('```\noutro'));
  assert.deepEqual(
    splitContent('a'.repeat(4_500)).map((part) => part.length),
    [2_000, 2_000, 500],
  );
});

test('setup and check texts exist in English and Traditional Chinese', () => {
  const { en, 'zh-TW': zh } = discordMessages;
  for (const area of ['setup', 'checks'] as const) {
    assert.deepEqual(
      Object.keys(zh[area]).sort(),
      Object.keys(en[area]).sort(),
    );
    for (const [key, value] of Object.entries(en[area])) {
      const other = zh[area][key as keyof (typeof zh)[typeof area]] as unknown;
      const read = (text: unknown) =>
        typeof text === 'function'
          ? (text as (code: number) => string)(4010)
          : text;
      assert.ok(String(read(value)).trim(), `en ${area}.${key}`);
      assert.ok(String(read(other)).trim(), `zh-TW ${area}.${key}`);
      assert.notEqual(
        read(other),
        read(value),
        `zh-TW ${area}.${key} is translated`,
      );
    }
  }
  for (const step of discordSetup) {
    assert.ok(step.localized?.['zh-TW'], step.id);
    for (const ask of step.asks ?? []) assert.ok(ask.localized?.['zh-TW']);
  }
  for (const failure of [tokenFailure, intentsFailure, closeFailure(4011)]) {
    assert.ok(failure.detail && failure.fix?.hint);
    const zhText = failure.localized?.['zh-TW'];
    assert.ok(zhText?.title && zhText.detail && zhText.hint);
  }
  assert.match(tokenFailure.fix!.hint!, /Bot page.*Reset Token/u);
  assert.match(
    intentsFailure.fix!.hint!,
    /Privileged Gateway Intents.*Message Content Intent/u,
  );
  assert.equal(closeFailure(4004), tokenFailure);
  assert.equal(closeFailure(4013), intentsFailure);
  assert.equal(closeFailure(4014), intentsFailure);
});

function setupContext(
  locale: 'en' | 'zh-TW',
  answers: string[],
  fetch: typeof globalThis.fetch,
) {
  const prompts: string[] = [];
  const shown: string[] = [];
  const credentials = new Map<string, string>();
  const config: Record<string, unknown>[] = [];
  const entry: Record<string, unknown> = {
    id: 'discord-main',
    kind: 'discord',
  };
  const ctx = {
    locale,
    entry,
    fetch,
    signal: AbortSignal.timeout(5_000),
    credential: (name: string) => credentials.get(name),
    async prompt({ text }: { text: string }) {
      prompts.push(text);
      return answers.shift() ?? '';
    },
    async show(text: string) {
      shown.push(text);
    },
    record() {},
    writeCredential(key: string, value: string) {
      credentials.set(key, value);
    },
    writeConfig(patch: { entry?: Record<string, unknown> }) {
      config.push(patch);
      Object.assign(entry, patch.entry);
    },
  } as unknown as SetupContext;
  return { ctx, prompts, shown, credentials, config };
}

for (const locale of ['en', 'zh-TW'] as const)
  test(`guided setup verifies the token, sets the owner and shows the invite link (${locale})`, async () => {
    const http = fakeFetch();
    const { ctx, prompts, shown, credentials, config } = setupContext(
      locale,
      [token, ownerId],
      http.fetch,
    );
    for (const step of discordSetup) await step.run(ctx);
    const m = discordMessages[locale].setup;
    assert.deepEqual(prompts, [m.token, m.owner]);
    assert.equal([...credentials.values()][0], token);
    assert.deepEqual(config.at(-1), { ownerId });
    assert.equal(invitePermissions, 274878024768n);
    const link = `https://discord.com/oauth2/authorize?client_id=${appId}&scope=bot&permissions=274878024768`;
    assert.equal(shown.length, 1);
    assert.ok(shown[0]!.startsWith(m.invite));
    assert.ok(shown[0]!.includes(link));
    assert.deepEqual(
      http.calls.map((call) => call.path),
      ['/users/@me', '/applications/@me'],
    );
  });

test('guided setup rejects a malformed token and a refused one in the chosen language', async () => {
  const refused = fakeFetch(() =>
    Response.json({ message: '401: Unauthorized', code: 0 }, { status: 401 }),
  );
  for (const locale of ['en', 'zh-TW'] as const) {
    const m = discordMessages[locale].setup;
    const malformed = setupContext(locale, ['not a token'], refused.fetch);
    await assert.rejects(
      async () => discordSetup[0]!.run(malformed.ctx),
      (error: unknown) =>
        error instanceof SetupError && error.message === m.invalidToken,
    );
    const rejected = setupContext(locale, [token], refused.fetch);
    await assert.rejects(
      async () => discordSetup[0]!.run(rejected.ctx),
      (error: unknown) =>
        error instanceof SetupError && error.message === m.rejectedToken,
    );
    const owner = setupContext(locale, ['12'], refused.fetch);
    await assert.rejects(
      async () => discordSetup[1]!.run(owner.ctx),
      (error: unknown) =>
        error instanceof SetupError && error.message === m.invalidOwner,
    );
  }
});

test('checks report a missing, accepted, refused and unreachable token', async () => {
  const run = (fetch: typeof globalThis.fetch, credential?: string) =>
    discordChecks({
      entry: { id: 'discord-main', kind: 'discord', tokenEnv: 'TOKEN' },
      credential: () => credential,
      fetch,
    } as unknown as Parameters<typeof discordChecks>[0]);
  const ok = fakeFetch();
  assert.deepEqual(
    (await run(ok.fetch)).map(({ id, status }) => [id, status]),
    [['discord-token', 'fail']],
  );
  assert.deepEqual(
    (await run(ok.fetch, token)).map(({ id, status }) => [id, status]),
    [['discord-token', 'ok']],
  );
  const refused = fakeFetch(() =>
    Response.json({ message: '401: Unauthorized', code: 0 }, { status: 401 }),
  );
  const [failure] = await run(refused.fetch, token);
  assert.equal(failure!.id, 'discord-token');
  assert.equal(failure!.status, 'fail');
  assert.match(failure!.fix!.hint!, /Reset Token/u);
  const down = fakeFetch(() => new Response('down', { status: 503 }));
  assert.deepEqual(
    (await run(down.fetch, token)).map(({ id, status }) => [id, status]),
    [['discord-connection', 'fail']],
  );
  assert.equal(botId.length, 18);
});
