import type {
  AdapterContext,
  AgentFactory,
  AgentRequest,
  InboundMessage,
  MessageTarget,
  OutboundMessage,
  PluginDefinition,
} from '@tsugimori/plugin-sdk';
import type { TestContext } from 'node:test';

import { Auth } from '@tsugimori/auth';
import { loadSettings, parseConfig } from '@tsugimori/config';
import {
  chatSetupText,
  namedCredentialStore,
  plainSetupText,
  PlatformStartError,
  renderMarkdown,
  setupCode,
  SetupError,
} from '@tsugimori/plugin-sdk';
import { SqliteStore } from '@tsugimori/storage-sqlite';
import { Tracer } from '@tsugimori/trace';
import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import type { Logger } from '../src/index.ts';

import bitwarden from '../../../plugins/bitwarden/src/index.ts';
import { Gateway, GuidedSetup, PluginRegistry } from '../src/index.ts';

const adapterId = 'chat';
const ownerId = '42';
const group = {
  chatId: '-100',
  chatTitle: 'Setup group',
  threadId: '7',
  chatKind: 'supergroup',
} as const;

function fixturePlatform({
  contactLink,
  editable = false,
  inlineButtons = false,
  kind = 'chat',
  onSend,
  onStart,
  onStop,
  setupSteps,
}: {
  contactLink?: string;
  editable?: boolean;
  inlineButtons?: boolean;
  kind?: string;
  onSend?(message: OutboundMessage): void;
  onStart?(): void;
  onStop?(): void | Promise<void>;
  setupSteps?: PluginDefinition['setupSteps'];
} = {}) {
  let callback: AdapterContext | undefined;
  const sent: (OutboundMessage & { messageId: string; source: string })[] = [];
  const removed: string[] = [];
  const edited: { messageId: string; text: string }[] = [];
  return {
    sent,
    removed,
    edited,
    plugin: {
      name: kind,
      credentialNames: () => [],
      setupSteps,
      adapters: {
        [kind]: ({ id }) => ({
          id,
          kind,
          capabilities: { inlineButtons },
          ...(inlineButtons && { async respondToApproval() {} }),
          async contactLink() {
            return contactLink;
          },
          async start(ctx) {
            onStart?.();
            callback = ctx;
          },
          async stop() {
            callback = undefined;
            await onStop?.();
          },
          async deleteMessage({ messageId }) {
            removed.push(messageId);
          },
          ...(editable && {
            async editMessage({ messageId }: MessageTarget, text: string) {
              edited.push({ messageId, text });
            },
          }),
          async send(message) {
            onSend?.(message);
            const messageId = String(sent.length + 100);
            // Record what the user reads; keep the Markdown source for checks.
            sent.push({
              ...message,
              messageId,
              source: message.text,
              text:
                message.format === 'markdown'
                  ? renderMarkdown(message.text, new Map(), false).text
                  : message.text,
            });
            return { messageId, raw: { text: message.text } };
          },
        }),
      },
    } satisfies PluginDefinition,
    async press(message: (typeof sent)[number], userId: string, button = 0) {
      assert.ok(callback);
      await callback.emit({
        type: 'callback',
        callbackId: message.buttons![button]!.id,
        chatId: message.chatId,
        threadId: message.threadId,
        messageId: message.messageId,
        userId,
      });
    },
    async receive(
      messageId: string,
      text: string,
      overrides: Partial<InboundMessage> = {},
    ) {
      assert.ok(callback);
      await callback.emit({
        chatId: ownerId,
        chatKind: 'dm',
        type: 'message',
        userId: ownerId,
        messageId,
        text,
        ...overrides,
      });
    },
  };
}

async function fixture(
  t: TestContext,
  registry: PluginRegistry,
  extra: object = {},
  privateRuntime = false,
) {
  const directory = await mkdtemp(join(tmpdir(), 'tsugimori-guided-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const workspace = privateRuntime ? join(directory, 'ws') : directory;
  if (privateRuntime) await mkdir(workspace);
  await writeFile(
    join(workspace, 'tsugimori.json'),
    JSON.stringify({
      owner: { [adapterId]: ownerId },
      platforms: [{ id: adapterId, kind: 'chat' }],
      ...extra,
    }),
  );
  const store = new SqliteStore(join(workspace, 'state.db'));
  const trace = new Tracer(store, { ringSize: 256 });
  const logs: Parameters<Logger>[0][] = [];
  const gateway = new Gateway({
    setup: {
      runCommand: async (command) => {
        assert.deepEqual(command, ['git', '--version']);
        return { exitCode: 1, stdout: '', stderr: '' };
      },
    },
    registry,
    workspace,
    store,
    trace,
    log: (entry) => logs.push(entry),
  });
  t.after(async () => {
    await gateway.stop();
    store.close();
  });
  await gateway.start();
  return { workspace, store, gateway, trace, logs };
}

async function until<T>(find: () => T | undefined) {
  const signal = AbortSignal.timeout(4_000);
  for (;;) {
    const value = find();
    if (value !== undefined) return value;
    await delay(10, undefined, { signal });
  }
}

const codeLine = /^`?\/pair ([\w-]{16})`?$/m;
const contactLink = 'https://example.com/new-bot';
const configureTrial = {
  id: 'configure',
  title: 'Configure the trial bot',
  asks: [],
  run() {},
};

test('owner DM setup includes a usable code and contact link without saving the secret', async (t) => {
  const origin = fixturePlatform();
  const target = fixturePlatform({
    kind: 'trial',
    contactLink,
    setupSteps: [configureTrial],
  });
  Object.assign(target.plugin.adapters.trial!, { label: 'Trial Platform' });
  const { logs, store, trace, workspace } = await fixture(
    t,
    new PluginRegistry([origin.plugin, target.plugin]),
  );
  await origin.receive('menu', '/add platform');
  assert.match(
    origin.sent.at(-1)?.text ?? '',
    /Trial Platform \(\/add platform trial\)/,
  );
  await origin.receive('add', '/add platform trial --id target');
  const finish = await until(() =>
    origin.sent.find(({ text }) => text.startsWith('target is attached.')),
  );
  assert.equal(finish.chatId, ownerId);
  assert.equal(finish.format, 'markdown');
  assert.match(finish.text, /direct message to the new bot .*within 24 hours/);
  assert.ok(finish.text.includes(contactLink));
  const code = codeLine.exec(finish.text)?.[1];
  assert.ok(code);
  const dm = { adapterId, chatId: ownerId };
  assert.equal(store.getMessage(dm, finish.messageId), undefined);
  assert.ok(store.isSetupSecret(dm, finish.messageId));

  await origin.receive('quote', 'Thanks', {
    replyTo: { id: finish.messageId, text: finish.text },
    raw: { reply: finish.text },
  });
  assert.equal(store.getMessage(dm, 'quote'), undefined);
  await origin.receive('forward', finish.text, {
    ...group,
    raw: { forwardedMessage: finish.text },
  });
  const forwarded = store.getMessage(
    { adapterId, chatId: '-100_7' },
    'forward',
  );
  assert.match(forwarded?.text ?? '', /^\/pair \[redacted\]$/m);
  assert.equal(forwarded?.raw, null);

  const db = new DatabaseSync(join(workspace, 'state.db'), { readOnly: true });
  t.after(() => db.close());
  const [row] = db.prepare('SELECT * FROM pairing_codes').all();
  assert.equal(row?.adapter_id, 'target');
  assert.equal(typeof row?.digest, 'string');
  assert.ok(!JSON.stringify(row).includes(code));
  await target.receive('claim', `/pair ${code}`, { raw: { code } });
  assert.equal(store.getOwner('target'), ownerId);
  assert.equal(target.sent.at(-1)?.text, 'Owner paired.');
  await origin.receive('status', '/status');
  assert.match(origin.sent.at(-1)?.text ?? '', /target · Trial Platform/);
  assert.equal(
    store.getMessage({ adapterId: 'target', chatId: ownerId }, 'claim')?.text,
    '/pair [redacted]',
  );
  await trace.flush();
  for (const table of [
    'messages',
    'tasks',
    'task_records',
    'setup_runs',
    'trace_spans',
  ]) {
    const rows = db.prepare(`SELECT * FROM ${table}`).all();
    assert.ok(!JSON.stringify(rows).includes(code), table);
  }
  assert.ok(!JSON.stringify([trace.recent, logs]).includes(code));
});

for (const fail of [false, true]) {
  test(`group setup ${fail ? 'gives a private retry hint when DM fails' : 'sends the pairing code only in DM'}`, async (t) => {
    const attempts: OutboundMessage[] = [];
    const origin = fixturePlatform({
      onSend(message) {
        if (!codeLine.test(message.text)) return;
        attempts.push(message);
        if (fail) throw new Error(`API rejected message: ${message.text}`);
      },
    });
    const target = fixturePlatform({
      kind: 'trial',
      contactLink,
      setupSteps: [configureTrial],
    });
    const { logs, trace } = await fixture(
      t,
      new PluginRegistry([origin.plugin, target.plugin]),
    );
    await origin.receive('add', '/add platform trial --id target', group);
    const finish = await until(() =>
      origin.sent.find(({ text }) => text.startsWith('target is attached.')),
    );
    assert.equal(finish.chatId, group.chatId);
    assert.equal(finish.threadId, group.threadId);
    assert.match(
      finish.text,
      fail
        ? /couldn’t deliver.*\/pair new target/
        : /sent the pairing code in a direct message/,
    );
    assert.equal(attempts.length, 1);
    const dm = attempts[0]!;
    assert.equal(dm.chatId, ownerId);
    assert.equal(dm.threadId, undefined);
    assert.ok(
      renderMarkdown(dm.text, new Map(), false).text.includes(contactLink),
    );
    const code = codeLine.exec(dm.text)?.[1];
    assert.ok(code);
    assert.ok(!JSON.stringify([finish, logs, trace.recent]).includes(code));
    assert.equal(
      origin.sent.some(({ text }) => codeLine.test(text)),
      !fail,
    );
  });
}

test('setup does not issue a code for an already-paired adapter', async (t) => {
  const origin = fixturePlatform();
  const target = fixturePlatform({
    kind: 'trial',
    setupSteps: [configureTrial],
  });
  const { store } = await fixture(
    t,
    new PluginRegistry([origin.plugin, target.plugin]),
  );
  const auth = new Auth({ store });
  assert.ok(
    auth.claimPairing('target', 'existing', auth.createPairingCode('target')),
  );
  await origin.receive('add', '/add platform trial --id target');
  const finish = await until(() =>
    origin.sent.find(({ text }) => text.startsWith('target is attached.')),
  );
  assert.equal(finish.text, 'target is attached.');
  assert.equal(store.getOwner('target'), 'existing');
});

for (const disabled of [false, true]) {
  test(`setup gives a pairing hint for a ${disabled ? 'disabled' : 'saved but unattached'} platform`, async (t) => {
    const timeout = AbortSignal.timeout;
    t.mock.method(AbortSignal, 'timeout', (ms: number) =>
      timeout(ms === 15_000 ? 250 : ms),
    );
    const origin = fixturePlatform();
    const target = fixturePlatform({
      kind: 'trial',
      onStart() {
        throw new PlatformStartError('Trial bot could not start', {
          failure: {
            id: 'trial.start',
            title: 'Trial startup',
            status: 'fail',
            detail: 'Trial bot could not start',
          },
        });
      },
      setupSteps: [
        {
          ...configureTrial,
          run(ctx) {
            ctx.writeConfig({ entry: { enabled: !disabled } });
          },
        },
      ],
    });
    const { workspace } = await fixture(
      t,
      new PluginRegistry([origin.plugin, target.plugin]),
    );
    await origin.receive('add', '/add platform trial --id target');
    const finish = await until(() =>
      origin.sent.find(({ text }) => text.includes('/pair new target')),
    );
    assert.match(
      finish.text,
      disabled
        ? /target .*disabled/
        : /Setup saved for target, but it has not attached/,
    );
    assert.match(finish.text, /Once the platform is running/);
    assert.doesNotMatch(finish.text, codeLine);
    const db = new DatabaseSync(join(workspace, 'state.db'), {
      readOnly: true,
    });
    t.after(() => db.close());
    assert.deepEqual(db.prepare('SELECT * FROM pairing_codes').all(), []);
  });
}

test('/pair new is an owner DM command and its code works in any chat', async (t) => {
  const origin = fixturePlatform();
  const target = fixturePlatform({ kind: 'trial' });
  const owned = fixturePlatform({ kind: 'owned-kind' });
  const { store, workspace } = await fixture(
    t,
    new PluginRegistry([
      origin.plugin,
      target.plugin,
      owned.plugin,
      {
        name: 'dummy-agent',
        agents: { dummy: () => assert.fail('Disabled agent started') },
      },
    ]),
    {
      owner: { [adapterId]: ownerId, 'owned-kind': 'someone' },
      platforms: [
        { id: adapterId, kind: 'chat' },
        { id: 'target', kind: 'trial' },
        { id: 'owned', kind: 'owned-kind', enabled: false },
      ],
      agents: [{ id: 'agent-target', kind: 'dummy', enabled: false }],
    },
  );
  const command = '/pair new target';
  const previousCount = origin.sent.length;
  await origin.receive('member', command, { userId: '43', chatId: '43' });
  await target.receive('unowned', command);
  assert.equal(origin.sent.length, previousCount);
  assert.equal(target.sent.length, 0);
  await origin.receive('group', command, group);
  assert.match(
    origin.sent.at(-1)?.text ?? '',
    /Use \/pair new in a direct message/,
  );
  assert.match(origin.sent.at(-1)?.source ?? '', /`\/pair new`/);
  await origin.receive('unknown', '/pair new unknown');
  assert.match(origin.sent.at(-1)?.text ?? '', /Unknown adapter: unknown/);
  await origin.receive('wrong-category', '/pair new agent-target');
  assert.match(
    origin.sent.at(-1)?.text ?? '',
    /Pairing requires a platform adapter/,
  );
  await origin.receive('owned', '/pair new owned');
  assert.match(origin.sent.at(-1)?.text ?? '', /owned already has an owner/);

  await origin.receive('first', command);
  const first = codeLine.exec(origin.sent.at(-1)?.text ?? '')?.[1];
  assert.ok(first);
  await origin.receive('second', command);
  const latest = origin.sent.at(-1)!;
  const second = codeLine.exec(latest.text)?.[1];
  assert.ok(second);
  assert.equal(latest.format, 'markdown');
  assert.notEqual(second, first);
  assert.doesNotMatch(latest.text, /https?:/);
  assert.equal(
    store.getMessage({ adapterId, chatId: ownerId }, latest.messageId),
    undefined,
  );
  await target.receive('old', `/pair ${first}`);
  assert.equal(target.sent.at(-1)?.text, 'Pairing code is invalid or expired.');
  // A pairing code can be claimed from a group chat too.
  await target.receive('new', `/pair ${second}`, group);
  assert.equal(target.sent.at(-1)?.text, 'Owner paired.');
  assert.equal(target.sent.at(-1)?.chatId, group.chatId);
  const db = new DatabaseSync(join(workspace, 'state.db'), { readOnly: true });
  t.after(() => db.close());
  assert.deepEqual(
    db.prepare('SELECT adapter_id FROM pairing_codes').all(),
    [],
  );
  await origin.receive('paired', command);
  assert.match(origin.sent.at(-1)?.text ?? '', /target already has an owner/);
  await origin.receive('help', '/help');
  assert.match(origin.sent.at(-1)?.source ?? '', /`\/pair new`/);
});

test('reloading a configured platform owner removes the pending pairing code', async (t) => {
  const origin = fixturePlatform();
  const target = fixturePlatform({ kind: 'trial' });
  const platforms = [
    { id: adapterId, kind: 'chat' },
    { id: 'target', kind: 'trial' },
  ];
  const { logs, workspace } = await fixture(
    t,
    new PluginRegistry([origin.plugin, target.plugin]),
    { platforms },
  );
  await origin.receive('issue', '/pair new target');
  assert.match(origin.sent.at(-1)?.text ?? '', codeLine);
  const db = new DatabaseSync(join(workspace, 'state.db'), { readOnly: true });
  t.after(() => db.close());
  const pending = db.prepare('SELECT adapter_id FROM pairing_codes');
  assert.equal(pending.get()?.adapter_id, 'target');

  await writeFile(
    join(workspace, 'tsugimori.json'),
    JSON.stringify({ owner: { [adapterId]: ownerId, trial: '43' }, platforms }),
  );
  await until(() => logs.find(({ event }) => event === 'config.reloaded'));
  assert.equal(pending.get(), undefined);
});

test('guided setup removes a pending code when it assigns an owner before the gateway starts', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'tsugimori-guided-owner-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  await writeFile(join(workspace, 'tsugimori.json'), '{}');
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  const auth = new Auth({ store });
  const code = auth.createPairingCode('target');
  const target = fixturePlatform({
    kind: 'trial',
    setupSteps: [
      {
        ...configureTrial,
        run(ctx) {
          ctx.writeConfig({ ownerId });
        },
      },
    ],
  });
  const registry = new PluginRegistry([target.plugin]);
  const setup = new GuidedSetup({ store, workspace, registry });
  await setup.run(
    { mode: 'add', category: 'platform', kind: 'trial', id: 'target' },
    {
      signal: AbortSignal.timeout(2_000),
      async prompt() {
        assert.fail('This setup needs no prompts');
      },
      async show() {},
    },
  );
  assert.equal((await loadSettings(workspace, registry)).owner.target, ownerId);
  assert.equal(auth.claimPairing('target', '43', code), false);
});

test('guided add suggests available platform names, retries once, and honors explicit IDs', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'tsugimori-names-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  await writeFile(join(workspace, 'tsugimori.json'), '{}');
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  const registry = new PluginRegistry([
    {
      name: 'named',
      adapters: { demo: () => assert.fail('Unexpected adapter start') },
      agents: { demo: () => assert.fail('Unexpected agent start') },
      setupSteps: [
        { id: 'configure', title: 'Configure plugin', asks: [], run() {} },
      ],
    },
  ]);
  const setup = new GuidedSetup({ workspace, store, registry });
  const shown: string[] = [];
  const prompts: string[] = [];
  const run = (
    category: 'agent' | 'platform',
    answers: string[],
    id?: string,
  ) => {
    shown.length = prompts.length = 0;
    return setup.run(
      { mode: 'add', category, kind: 'demo', id },
      {
        signal: AbortSignal.timeout(2000),
        secretInput: 'terminal',
        show: async (text) => {
          shown.push(plainSetupText(text));
        },
        prompt: async ({ secret, text }) => {
          assert.equal(secret, undefined);
          prompts.push(plainSetupText(text));
          const answer = answers.shift();
          assert.notEqual(answer, undefined);
          return answer!;
        },
      },
    );
  };
  const first = (await run('platform', ['default'])).id;
  assert.match(prompts[0] ?? '', /Choices: default/);
  assert.match(first, /^[0-9a-f]{6}$/);
  assert.match(shown[0]!, /^Setup plan\n1\. Name the instance/);
  assert.match(prompts[0]!, new RegExp(`use ${first}`));
  const second = (await run('platform', [first, '-'])).id;
  assert.match(second, /^[0-9a-f]{6}$/);
  assert.notEqual(second, first);
  assert.match(prompts[1]!, new RegExp(`already configured.*use ${second}`));
  await assert.rejects(
    run('platform', ['bad name', 'still bad']),
    /valid plugin instance ID/,
  );
  assert.equal(prompts.length, 2);
  assert.equal((await run('platform', [], 'fixed')).id, 'fixed');
  assert.match(shown[0]!, /^Setup plan\n1\. Configure plugin/);
  assert.deepEqual(prompts, []);
  assert.equal((await run('agent', ['-'])).id, 'demo');
  assert.match(prompts[0]!, /use demo\./);
  assert.equal((await run('agent', ['default'])).id, 'demo-2');
  assert.match(prompts[0]!, /use demo-2\./);
  assert.deepEqual(
    (await loadSettings(workspace, registry)).platforms.map(({ id }) => id),
    [first, second, 'fixed'],
  );
});

test('setup offers typed choices when the chat platform has no inline buttons', async (t) => {
  const platform = fixturePlatform();
  const answers: string[] = [];
  const registry = new PluginRegistry([
    platform.plugin,
    {
      name: 'choice',
      agents: { choice: () => assert.fail('The test agent stays disabled') },
      setupSteps: [
        {
          id: 'choice',
          title: '登入方式',
          async run(ctx) {
            answers.push(
              await ctx.prompt({
                text: '請選擇登入方式。',
                choices: [
                  { value: 'login', label: 'Sign in' },
                  { value: 'token', label: 'Token' },
                ],
              }),
            );
            ctx.writeConfig({ entry: { enabled: false } });
          },
        },
      ],
    },
  ]);
  await fixture(t, registry, { locale: 'zh-TW' });
  await platform.receive('add', '/add agent choice --id choice');
  const prompt = await until(() =>
    platform.sent.find(({ text }) => text.includes('請選擇登入方式。')),
  );
  assert.match(prompt.text, /選項：login \/ token/);
  assert.equal(prompt.buttons, undefined);
  await platform.receive('selection', 'token', {
    replyTo: { id: prompt.messageId },
  });
  await until(() => answers[0]);
  assert.deepEqual(answers, ['token']);
});

test('workspace plugin options are validated using the registered plugin schema', () => {
  const registry = new PluginRegistry([bitwarden]);
  const config = (options: unknown) =>
    JSON.stringify({ plugins: { bitwarden: options } });
  assert.deepEqual(parseConfig(config({}), registry).plugins, {
    bitwarden: {},
  });
  assert.deepEqual(
    parseConfig(config({ server: 'https://vault.bitwarden.eu' }), registry)
      .plugins,
    { bitwarden: { server: 'https://vault.bitwarden.eu' } },
  );
  for (const server of [
    'http://vault.example.com',
    'https://',
    'https://example.com:bad',
    'https://user:pass@example.com',
  ])
    assert.throws(
      () => parseConfig(config({ server }), registry),
      /\/plugins\/bitwarden\/server format/,
    );
  assert.throws(
    () => parseConfig(config({ password: 'example' }), registry),
    /additionalProperties/,
  );
  assert.throws(
    () =>
      parseConfig(
        JSON.stringify({ browser: { display: ':0', bitwarden: {} } }),
        registry,
      ),
    /additionalProperties/,
  );
});

for (const editable of [false, true])
  test(`workspace plugin setup saves credentials from the owner DM without recording their values (editable: ${editable})`, async (t) => {
    const platform = fixturePlatform({ editable });
    const registry = new PluginRegistry([
      platform.plugin,
      { ...bitwarden, install: async () => '2026.11.0' },
    ]);
    const options = { server: 'https://vault.example.com' };
    const f = await fixture(
      t,
      registry,
      { plugins: { bitwarden: options } },
      true,
    );
    await platform.receive('dm', '/status', { chatId: 'owner-dm' });
    await platform.receive('add', '/add bitwarden', group);
    const values = {
      client_id: 'example-client-id',
      client_secret: 'example-client-secret',
      password: ' example-master-password ',
    };
    for (const [name, value] of Object.entries(values)) {
      const target = name === 'password' ? 'master password' : name;
      const question = await until(() =>
        platform.sent.find(
          ({ text }) =>
            text.includes(' · Question ') &&
            text.includes(
              `Enter the Bitwarden ${name === 'password' ? '' : 'API '}${target}.`,
            ),
        ),
      );
      assert.equal(question.chatId, 'owner-dm');
      assert.ok(
        question.text.startsWith(
          `(2/3) Set up Bitwarden credentials · Question ${Object.keys(values).indexOf(name) + 1} of 3: `,
        ),
      );
      await platform.receive(name, value, {
        chatId: 'owner-dm',
        replyTo: { id: question.messageId },
        raw: { value },
      });
    }
    await until(() =>
      platform.sent.find(({ text }) => text === 'Bitwarden credentials saved.'),
    );
    const notice = /Continue there for that step\./;
    const groupSent = platform.sent.filter(
      ({ chatId }) => chatId === group.chatId,
    );
    // The private-prompt notice appears once for the step, not once per question.
    if (editable) {
      assert.equal(groupSent.filter(({ text }) => notice.test(text)).length, 0);
      assert.equal(
        platform.edited.filter(({ text }) => notice.test(text)).length,
        1,
      );
      assert.deepEqual(
        groupSent.map(({ text }) => text.split('\n')[0]),
        ['Setup plan', 'Bitwarden credentials saved.'],
      );
    } else
      assert.equal(groupSent.filter(({ text }) => notice.test(text)).length, 1);
    assert.deepEqual(
      platform.removed.filter((id) => id in values),
      Object.keys(values),
    );
    assert.deepEqual(
      await namedCredentialStore(f.workspace, 'plugin', 'bitwarden').read(),
      values,
    );
    assert.deepEqual(
      JSON.parse(
        await readFile(
          join(f.workspace, '..', 'runtime', 'plugins', 'bitwarden.json'),
          'utf8',
        ),
      ),
      values,
    );
    assert.deepEqual((await loadSettings(f.workspace, registry)).plugins, {
      bitwarden: { ...options, version: '2026.11.0' },
    });
    for (const name of Object.keys(values))
      assert.equal(
        f.store.getMessage({ adapterId, chatId: 'owner-dm' }, name),
        undefined,
      );
    const publicData = JSON.stringify([
      platform.sent,
      f.logs,
      f.trace.recent,
      f.store.getSetupRun('["add","plugin","bitwarden"]'),
      await readFile(join(f.workspace, 'tsugimori.json'), 'utf8'),
    ]);
    for (const value of Object.values(values))
      assert.equal(publicData.includes(value.trim()), false);
  });

test('guided chat setup uses the original topic for progress and consumes secrets only in owner DM', async (t) => {
  const platform = fixturePlatform();
  const credential = '123456789:fake_token_long_enough_for_filtering';
  let attached = 0;
  const registry = new PluginRegistry([
    platform.plugin,
    {
      name: 'builtin',
      checks: ({ credential: get }) => [
        {
          id: 'token',
          status: get('FAKE_TOKEN') === credential ? 'ok' : 'fail',
          title: 'Token',
          detail: 'Fake credential check',
        },
      ],
      adapters: {
        new: ({ id }, ctx) => {
          assert.equal(ctx.credential('FAKE_TOKEN'), credential);
          return {
            id,
            kind: 'new',
            capabilities: {},
            async start() {
              attached++;
            },
            async stop() {},
            async send() {
              return { messageId: 'new' };
            },
          };
        },
      },
      setupSteps: [
        {
          id: 'token',
          title: 'Verify token',
          asks: [{ text: 'Token', secret: true }],
          async run(ctx) {
            const value = await ctx.prompt({
              text: 'Enter token.',
              secret: true,
            });
            assert.equal(value, credential);
            ctx.writeCredential('FAKE_TOKEN', value);
            ctx.writeConfig({ entry: { tokenEnv: 'FAKE_TOKEN' } });
          },
        },
        {
          id: 'owner',
          title: 'Set owner',
          asks: [{ text: 'Owner ID' }],
          async run(ctx) {
            const ownerId = await ctx.prompt({ text: 'Enter owner ID.' });
            ctx.writeConfig({ ownerId });
          },
        },
      ],
    },
  ]);
  const f = await fixture(t, registry);
  await platform.receive('member-add', '/add platform new --id attached', {
    ...group,
    userId: '43',
  });
  assert.equal(
    platform.sent.filter(({ text }) => text.includes('Enter token.')).length,
    0,
  );
  await platform.receive('owner-add', '/add platform new', group);
  const name = await until(() =>
    platform.sent.find(({ text }) =>
      text.startsWith('(1/3) Enter the instance name'),
    ),
  );
  assert.match(
    platform.sent.find(({ text }) => text.startsWith('Setup plan'))?.text ?? '',
    /^Setup plan\n1\. Name the instance · Instance name/,
  );
  assert.match(name.text, /use [0-9a-f]{6}/);
  await platform.receive('invalid-name', 'invalid name', {
    ...group,
    replyTo: { id: name.messageId },
  });
  const retry = await until(() =>
    platform.sent.find(({ text }) =>
      text.startsWith('(1/3) Use a valid plugin instance ID.'),
    ),
  );
  await platform.receive('custom-name', 'attached', {
    ...group,
    replyTo: { id: retry.messageId },
  });
  const secret = await until(() =>
    platform.sent.find(({ text }) => text.startsWith('(2/3) Enter token.')),
  );
  assert.equal(secret.chatId, ownerId);
  assert.equal(secret.threadId, undefined);
  assert.match(secret.text, /Setup started in Setup group\./);
  await platform.receive('group-token', credential, {
    ...group,
    replyTo: { id: secret.messageId },
    raw: { credential },
  });
  await platform.receive('stranger-token', credential, {
    userId: '43',
    chatId: '43',
    replyTo: { id: secret.messageId },
    raw: { credential },
  });
  assert.equal(attached, 0);
  await platform.receive('owner-token', credential, {
    replyTo: { id: secret.messageId },
    raw: { credential },
  });
  const owner = await until(() =>
    platform.sent.find(({ text }) => text.startsWith('(3/3) Enter owner ID.')),
  );
  assert.equal(owner.chatId, group.chatId);
  assert.equal(owner.threadId, group.threadId);
  assert.equal(owner.replyTo, 'owner-add');
  await platform.receive('owner-answer', ownerId, {
    ...group,
    replyTo: { id: owner.messageId },
  });
  const done = await until(() =>
    platform.sent.find(({ text }) => text === 'attached is attached.'),
  );
  assert.equal(done.threadId, group.threadId);
  assert.equal(done.replyTo, 'owner-add');
  assert.equal(attached, 1);
  assert.equal(
    (await loadSettings(f.workspace, registry)).owner.attached,
    ownerId,
  );
  await platform.receive('late-token', 'arbitrary secret input', {
    replyTo: { id: secret.messageId },
    raw: { credential },
  });
  assert.deepEqual(platform.removed, [
    'group-token',
    'stranger-token',
    'owner-token',
    'late-token',
  ]);
  for (const [chatId, messageId] of [
    ['-100_7', 'group-token'],
    ['43', 'stranger-token'],
    ['42', 'owner-token'],
    ['42', 'late-token'],
  ] as const)
    assert.equal(
      f.store.getMessage({ adapterId, chatId }, messageId),
      undefined,
    );
  assert.ok(
    !JSON.stringify([
      platform.sent,
      f.logs,
      f.trace.recent,
      f.store.getSetupRun('["add","platform","attached"]'),
      f.store.taskToolCalls(
        f.store
          .listChats()
          .flatMap((chat) => f.store.listChatTasks(chat).map(({ id }) => id)),
      ),
    ]).includes(credential),
  );
});

test('only the owner can cancel setup in the origin or pending secret DM, and the next run starts fresh', async (t) => {
  const platform = fixturePlatform();
  const credential = 'a'.repeat(32);
  const key = '["add","platform","trial"]';
  const registry = new PluginRegistry([
    platform.plugin,
    {
      name: 'target',
      adapters: {
        trial: () => assert.fail('Cancelled setup must stay detached'),
      },
      setupSteps: [
        {
          id: 'secret',
          title: 'Save the token',
          asks: [{ text: 'Test token', secret: true }],
          async run(ctx) {
            const token = await ctx.prompt({
              text: 'Enter test token.',
              secret: true,
            });
            ctx.writeCredential('TEST_SETUP_TOKEN', token);
            ctx.writeConfig({ entry: { tokenEnv: 'TEST_SETUP_TOKEN' } });
          },
        },
        {
          id: 'confirm',
          title: 'Confirm the bot',
          asks: [{ text: 'Bot name (yes/no)' }],
          async run(ctx) {
            await ctx.prompt({ text: 'Confirm test bot (yes/no).' });
          },
        },
      ],
    },
  ]);
  const { store, workspace } = await fixture(t, registry);
  await platform.receive('idle', '/cancel');
  assert.equal(platform.sent.at(-1)?.text, 'No setup is in progress.');
  await platform.receive('help', '/help');
  assert.match(
    platform.sent.at(-1)?.source ?? '',
    /^`\/cancel` · Cancel guided setup$/m,
  );
  await platform.receive('add1', '/add platform trial --id trial', group);
  const dmPrompt = (start: number) =>
    until(() =>
      platform.sent
        .slice(start)
        .find(({ text }) => text.startsWith('(1/2) Enter test token.')),
    );
  const first = await dmPrompt(0);
  const count = platform.sent.length;
  await platform.receive('member-cancel', '/cancel', {
    ...group,
    userId: '43',
  });
  assert.equal(platform.sent.length, count);
  assert.equal(store.getSetupRun(key)?.status, 'pending');
  await platform.receive('other-thread-cancel', '/cancel', {
    ...group,
    threadId: '8',
  });
  assert.equal(platform.sent.at(-1)?.text, 'No setup is in progress.');
  assert.equal(store.getSetupRun(key)?.status, 'pending');
  await platform.receive('dm-cancel', '/cancel', {
    replyTo: { id: first.messageId },
  });
  assert.equal(
    platform.sent.at(-1)?.text,
    'Setup cancelled. No credentials or configuration were saved in this run.',
  );
  assert.equal(platform.sent.at(-1)?.chatId, ownerId);
  assert.deepEqual(store.getSetupRun(key), {
    id: key,
    category: 'platform',
    mode: 'add',
    status: 'cancelled',
    step: 0,
    lease: null,
    leaseUntil: 0,
    draft: {
      entry: { id: 'trial', kind: 'trial', enabled: true },
      startedBy: { adapterId, userId: ownerId },
    },
  });
  const afterCancel = platform.sent.length;
  await platform.receive('late-linked-secret', 'arbitrary credential', {
    replyTo: { id: first.messageId },
  });
  await platform.receive('late-unlinked-secret', credential);
  assert.equal(platform.sent.length, afterCancel);
  for (const id of ['late-linked-secret', 'late-unlinked-secret']) {
    assert.equal(
      store.getMessage({ adapterId, chatId: ownerId }, id),
      undefined,
    );
    assert.ok(platform.removed.includes(id));
  }

  await platform.receive('add2', '/add platform trial --id trial', group);
  const second = await dmPrompt(afterCancel);
  await platform.receive('answer2', credential, {
    replyTo: { id: second.messageId },
  });
  const confirm = await until(() =>
    platform.sent.find(({ text }) => text.startsWith('(2/2) Confirm test bot')),
  );
  assert.equal(store.getSetupRun(key)?.step, 0);
  await platform.receive('group-cancel', '/cancel', {
    ...group,
    replyTo: { id: confirm.messageId },
  });
  assert.equal(
    platform.sent.at(-1)?.text,
    'Setup cancelled. No credentials or configuration were saved in this run.',
  );
  assert.equal(platform.sent.at(-1)?.threadId, group.threadId);
  assert.equal(store.getSetupRun(key)?.status, 'cancelled');
  assert.equal(store.getSetupRun(key)?.step, 0);
  assert.equal(store.getSetupRun(key)?.draft.entry.tokenEnv, undefined);
  assert.deepEqual(
    (await loadSettings(workspace, registry)).platforms.map(({ id }) => id),
    [adapterId],
  );
  const afterSecondCancel = platform.sent.length;
  await platform.receive('late-confirm', 'yes', {
    ...group,
    replyTo: { id: confirm.messageId },
  });
  assert.equal(
    store.getMessage({ adapterId, chatId: '-100_7' }, 'late-confirm'),
    undefined,
  );
  assert.equal(platform.sent.length, afterSecondCancel);
  await platform.receive('add3', '/add platform trial --id trial', group);
  await dmPrompt(afterSecondCancel);
  assert.equal(store.getSetupRun(key)?.step, 0);
});

test('runtime isolates agent and execution failures and keeps owner-visible chat working', async (t) => {
  const platform = fixturePlatform();
  const requests: AgentRequest[] = [];
  const createAgent: AgentFactory = ({ id }) => {
    assert.notEqual(id, 'bad');
    return {
      id,
      implementation: 'Test Connector',
      kind: 'agent',
      loop: 'external',
      async *run(request) {
        requests.push(request);
        yield await Promise.resolve({
          type: 'text.final',
          text: 'Still working.',
        });
      },
    };
  };
  const registry = new PluginRegistry([
    platform.plugin,
    {
      name: 'agents',
      credentialNames: () => [],
      checks: ({ entry }) => [
        {
          id: 'login',
          title: 'Login',
          status: entry.id === 'bad' ? 'fail' : 'ok',
          detail: 'Sign in first.',
          localized: { 'zh-TW': { title: '代理程式登入', hint: '請先登入。' } },
          capabilities: ['agent'],
        },
      ],
      agents: {
        agent: Object.assign(createAgent, { implementation: 'Test SDK' }),
      },
    },
    {
      name: 'sandbox',
      checks: () => [
        {
          id: 'bubblewrap',
          title: 'Bubblewrap',
          status: 'fail',
          detail: 'Missing bwrap.',
          localized: {
            'zh-TW': { title: 'Bubblewrap', hint: '請安裝 bwrap。' },
          },
          capabilities: ['exec'],
        },
      ],
      execBackends: [
        {
          id: 'local-sandbox',
          capabilities: () => ({
            packages: false,
            persistent: false,
            fork: false,
            network: 'per-run',
            remote: false,
          }),
          async prepare() {
            assert.fail('Missing exec backend must stay disabled');
          },
          async run() {
            assert.fail('Missing exec backend must stay disabled');
          },
          async stop() {},
          async discard() {},
        },
      ],
    },
  ]);
  const f = await fixture(t, registry, {
    agents: [
      { id: 'bad', kind: 'agent' },
      {
        id: 'good',
        kind: 'agent',
        options: { codexHome: 'custom-codex', claudeHome: 'custom-claude' },
      },
    ],
    defaultAgent: 'bad',
    locale: 'zh-TW',
    exec: {},
    context: { summary: { enabled: false } },
  });
  assert.deepEqual(platform.sent[0]?.text.split('\n'), [
    '環境檢查有問題：',
    'core · Git：請執行 tsugimori setup 查看安裝指令。',
    'exec/local-sandbox · Bubblewrap：請安裝 bwrap。',
    'agent/bad · 代理程式登入：請先登入。',
  ]);
  assert.equal(platform.sent[0]?.chatId, ownerId);
  await platform.receive('status', '/status');
  const status = platform.sent.at(-1)?.text ?? '';
  assert.match(
    status,
    /^chat、good · Test Connector 運作中\nbad · Test SDK 無法使用 · 請先登入。$/m,
  );
  assert.match(status, /^Agent：bad · Test SDK$/m);
  assert.match(status, /^沙箱已停用 · 環境檢查 3 項未通過$/m);
  assert.match(status, /^🔴 tsugimori/u);
  await platform.receive('unavailable', 'Hello');
  await f.gateway.idle();
  assert.equal(
    platform.sent.at(-1)?.text,
    'agent/bad · 代理程式登入：請先登入。',
  );
  await platform.receive('route', '/model good default');
  assert.match(platform.sent.at(-1)?.text ?? '', /^已將供應商設為 good。/);
  await platform.receive('works', 'Hello');
  await f.gateway.idle();
  assert.equal(platform.sent.at(-1)?.text, 'Still working.');
  assert.equal(
    platform.sent.filter(({ text }) => text.startsWith('環境檢查有問題：'))
      .length,
    1,
  );
  assert.equal(requests[0]?.toolsDisabled, true);
  assert.ok(!requests[0]?.tools.some((tool) => tool.name.startsWith('exec.')));
  for (const name of [
    '.env',
    'agents',
    'agents/good/home',
    'custom-codex',
    'custom-claude',
  ])
    assert.ok(requests[0]?.sandbox?.denyRead.includes(join(f.workspace, name)));
  assert.ok(!(await readdir(requests[0]!.workdir)).includes('.git'));
});

test('completed steps and the setup lease survive reopening SQLite', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'tsugimori-resume-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  await writeFile(join(workspace, 'tsugimori.json'), '{}');
  const db = join(workspace, 'state.db');
  let executions = 0;
  const blocked = Promise.withResolvers<void>();
  const registry = new PluginRegistry([
    {
      name: 'resume',
      agents: {
        trial: () => {
          assert.fail('Should not start during setup');
        },
      },
      setupSteps: [
        {
          id: 'first',
          title: 'First',
          run(ctx) {
            executions++;
            ctx.writeConfig({ entry: { model: 'm' } });
          },
        },
        {
          id: 'second',
          title: 'Second',
          async run(ctx) {
            await ctx.prompt({ text: 'Continue?' });
          },
        },
      ],
    },
  ]);
  const request = {
    category: 'agent',
    id: 'target',
    kind: 'trial',
    mode: 'add',
  } as const;
  const show = async () => {};
  const signal = AbortSignal.timeout(5_000);
  const store = new SqliteStore(db);
  const concurrent = new SqliteStore(db);
  const run = new GuidedSetup({ store, registry, workspace }).run(request, {
    signal,
    show,
    async prompt() {
      await blocked.promise;
      throw new SetupError('Interrupted');
    },
  });
  const startRejected = assert.rejects(run, /Interrupted/);
  const key = '["add","agent","target"]';
  await until(() =>
    concurrent.getSetupRun(key)?.step === 1 ? true : undefined,
  );
  await assert.rejects(
    new GuidedSetup({ store: concurrent, registry, workspace }).run(request, {
      signal,
      show,
      prompt: async () => 'yes',
    }),
    /Another setup/,
  );
  blocked.resolve();
  await startRejected;
  store.close();
  concurrent.close();
  const reopened = new SqliteStore(db);
  t.after(() => reopened.close());
  await new GuidedSetup({ store: reopened, registry, workspace }).run(request, {
    signal,
    show,
    prompt: async () => 'yes',
  });
  assert.equal(executions, 1);
  assert.equal((await loadSettings(workspace, registry)).agents[0]?.model, 'm');
  assert.equal(reopened.getSetupRun(key)?.status, 'complete');
});

test('platform /login keeps the receiver running through confirmation and restores it after failed activation', async (t) => {
  const origin = fixturePlatform();
  let starts = 0;
  let stops = 0;
  let credential = 'old';
  let failStart = true;
  const target = fixturePlatform({
    kind: 'login-platform',
    onStart() {
      starts++;
      if (credential === 'new' && failStart)
        throw new Error('Receiver rejected new login');
    },
    onStop() {
      stops++;
    },
    setupSteps: [
      {
        id: 'login',
        title: 'Confirm login',
        async run(ctx) {
          const answer = await ctx.prompt({
            text: 'Confirm this platform account',
          });
          assert.equal(answer, 'yes');
          ctx.stageLogin({
            async activate(authorize) {
              await authorize();
              const previous = credential;
              credential = 'new';
              return async () => {
                credential = previous;
              };
            },
          });
          ctx.writeConfig({ entry: { options: { account: 'new' } } });
        },
      },
    ],
  });
  const registry = new PluginRegistry([origin.plugin, target.plugin]);
  const { workspace, gateway, store } = await fixture(t, registry, {
    owner: { chat: ownerId, target: ownerId },
    platforms: [
      { id: 'chat', kind: 'chat' },
      { id: 'target', kind: 'login-platform', options: { account: 'old' } },
    ],
  });
  await target.receive('same', '/login target');
  await until(() =>
    target.sent.find(({ text }) =>
      text.includes('another platform or the terminal'),
    ),
  );

  const prompt = async (attempt: number) => {
    await origin.receive(`login-${attempt}`, '/login target');
    return until(
      () =>
        origin.sent.filter(({ text }) =>
          text.includes('Confirm this platform account'),
        )[attempt - 1],
    );
  };
  const state = () => gateway.admin.overview(Date.now()).platforms?.[1]?.state;
  const account = async () =>
    (await loadSettings(workspace, registry)).platforms[1]?.options?.account;

  await prompt(1);
  assert.equal(starts, 1);
  assert.equal(stops, 0);
  assert.equal(credential, 'old');
  assert.equal(await account(), 'old');
  assert.equal(state(), 'running');
  await origin.receive('cancel-target', '/cancel');
  await until(() =>
    origin.sent.find(({ text }) => text.includes('Setup cancelled')),
  );
  assert.equal(starts, 1);
  assert.equal(stops, 0);
  assert.equal(
    store.getSetupRun(JSON.stringify(['login', 'platform', 'target']))?.status,
    'cancelled',
  );

  const failing = await prompt(2);
  await origin.receive('confirm-failure', 'yes', {
    replyTo: { id: failing.messageId },
  });
  await until(() =>
    origin.sent.find(({ text }) =>
      text.includes('replacement could not start'),
    ),
  );
  assert.equal(starts, 3);
  assert.equal(credential, 'old');
  assert.equal(await account(), 'old');
  assert.equal(state(), 'running');

  failStart = false;
  const succeeding = await prompt(3);
  await origin.receive('confirm-success', 'yes', {
    replyTo: { id: succeeding.messageId },
  });
  await until(() =>
    origin.sent.find(({ text }) => text.includes('target is attached')),
  );
  assert.equal(credential, 'new');
  assert.equal(await account(), 'new');
  assert.equal(state(), 'running');
});

test('platform and agent IDs are ambiguous for /login', async (t) => {
  const platform = fixturePlatform();
  const registry = new PluginRegistry([
    platform.plugin,
    {
      name: 'agent',
      agents: {
        stub: ({ id }) => ({
          id,
          kind: 'stub',
          loop: 'external',
          async *run() {},
        }),
      },
    },
  ]);
  const { workspace } = await fixture(t, registry, {
    agents: [{ id: 'chat', kind: 'stub' }],
  });
  await platform.receive('ambiguous', '/login chat');
  await until(() =>
    platform.sent.find(({ text }) =>
      text.includes('matches an agent and a platform'),
    ),
  );
  const config = await loadSettings(workspace, registry);
  assert.equal(config.agents[0]?.enabled, true);
  assert.equal(config.platforms[0]?.enabled, true);
});

test('setup text marks values as inline code and escapes the rest for chat', () => {
  const text = `${setupCode('a_b')} saved *now* (see ${setupCode('/pair new a_b')})`;
  assert.deepEqual(chatSetupText(text), {
    format: 'markdown',
    text: '`a_b` saved \\*now\\* \\(see `/pair new a_b`\\)',
  });
  assert.equal(
    renderMarkdown(chatSetupText(text).text, new Map(), false).text,
    plainSetupText(text),
  );
  assert.equal(plainSetupText(text), 'a_b saved *now* (see /pair new a_b)');
  assert.deepEqual(chatSetupText('plain *text*'), { text: 'plain *text*' });
  assert.deepEqual(chatSetupText(`id ${setupCode('a`b')}`), {
    format: 'markdown',
    text: 'id a\\`b',
  });
});

test('chat setup edits one status message and removes it after the result', async (t) => {
  const origin = fixturePlatform({ editable: true });
  const target = fixturePlatform({
    kind: 'trial',
    setupSteps: [configureTrial],
  });
  await fixture(t, new PluginRegistry([origin.plugin, target.plugin]));
  await origin.receive('add', '/add platform trial --id target');
  const result = await until(() =>
    origin.sent.find(({ text }) => text.startsWith('target is attached.')),
  );
  await until(() => origin.removed.length > 0 || undefined);
  const status = origin.sent.find(({ text }) => text.startsWith('Setup plan'))!;
  assert.ok(status);
  assert.notEqual(result.messageId, status.messageId);
  assert.deepEqual(
    origin.edited.map(({ messageId }) => messageId),
    [status.messageId],
  );
  assert.match(
    origin.edited[0]!.text,
    /^Setup plan\n[\s\S]*\n\n\(1\/1\) Configure the trial bot$/,
  );
  assert.ok(
    !origin.sent.some(({ text }) => text.startsWith('(1/1) Configure')),
  );
  assert.deepEqual(origin.removed, [status.messageId]);
});

test(
  'delegated setup can only be resumed or cancelled by its initiating operator',
  { timeout: 5_000 },
  async (t) => {
    const platform = fixturePlatform();
    const registry = new PluginRegistry([
      platform.plugin,
      {
        name: 'delegated-target',
        adapters: {
          test: () => assert.fail('Unfinished setup must stay detached'),
        },
        setupSteps: [
          {
            id: 'prepare',
            title: 'Prepare the instance',
            async run(ctx) {
              const answer = await ctx.prompt({
                text: 'Continue delegated setup?',
              });
              if (answer === 'interrupt')
                throw new SetupError('Setup interrupted here.');
            },
          },
          {
            id: 'credential',
            title: 'Set a credential',
            supportsDelegatedLogin: true,
            async run(ctx) {
              await ctx.prompt({ text: 'Enter the credential.', secret: true });
            },
          },
        ],
      },
    ]);
    const { store, workspace } = await fixture(t, registry);
    await writeFile(
      join(workspace, 'permissions.json'),
      JSON.stringify({
        grants: ['alice', 'bob'].map((user) => ({
          user: `${adapterId}:${user}`,
          items: ['/add', '/cancel'],
        })),
      }),
    );
    const command = '/add platform test --id delegated';
    const key = '["add","platform","delegated"]';
    const alice = { ...group, userId: 'alice' };
    const bob = { ...group, userId: 'bob' };
    const ownerDraft = {
      id: '["add","platform","owner-draft"]',
      category: 'platform',
      mode: 'add',
      status: 'pending',
      step: 1,
      lease: null,
      leaseUntil: 0,
      draft: {
        entry: { id: 'owner-draft', kind: 'test', enabled: true },
        startedBy: { adapterId, userId: 'alice' },
        ownerId: 'alice',
      },
    } as const;
    assert.ok(store.claimSetupRun(ownerDraft, Date.now()));
    const beforeOwnerDraft = platform.sent.length;
    await platform.receive(
      'alice-resumes-owner-draft',
      '/add platform test --id owner-draft',
      alice,
    );
    await until(() =>
      platform.sent
        .slice(beforeOwnerDraft)
        .find(
          ({ text }) =>
            text ===
            'Another setup is in progress. Retry once it has finished.',
        ),
    );
    assert.equal(store.getSetupRun(ownerDraft.id)?.lease, null);
    assert.equal(store.getSetupRun(ownerDraft.id)?.step, 1);
    await platform.receive('alice-add', command, alice);
    const prompt = await until(() =>
      platform.sent.find(({ text }) =>
        text.includes('Continue delegated setup?'),
      ),
    );
    await platform.receive('bob-cancel', '/cancel', bob);
    assert.equal(platform.sent.at(-1)?.text, 'No setup is in progress.');
    assert.equal(store.getSetupRun(key)?.status, 'pending');

    await platform.receive('alice-interrupt', 'interrupt', {
      ...alice,
      replyTo: { id: prompt.messageId },
    });
    await until(() =>
      store.getSetupRun(key)?.lease === null
        ? platform.sent.find(({ text }) => text === 'Setup interrupted here.')
        : undefined,
    );
    assert.deepEqual(store.getSetupRun(key)?.draft.startedBy, {
      adapterId,
      userId: 'alice',
    });
    const beforeBob = platform.sent.length;
    await platform.receive('bob-resume', command, bob);
    await until(() =>
      platform.sent
        .slice(beforeBob)
        .find(
          ({ text }) =>
            text ===
            'Another setup is in progress. Retry once it has finished.',
        ),
    );
    assert.deepEqual(store.getSetupRun(key)?.draft.startedBy, {
      adapterId,
      userId: 'alice',
    });

    await platform.receive('alice-resume', command, alice);
    const resumed = await until(() =>
      platform.sent
        .slice(beforeBob)
        .find(({ text }) => text.includes('Continue delegated setup?')),
    );
    await platform.receive('alice-next', 'continue', {
      ...alice,
      replyTo: { id: resumed.messageId },
    });
    const secretPrompt = await until(() =>
      platform.sent.find(({ text }) => text.includes('Enter the credential.')),
    );
    assert.equal(secretPrompt.chatId, 'alice');
    assert.equal(secretPrompt.threadId, undefined);
  },
);

test('delegated add stages the credential and ownership until the owner decides', async (t) => {
  for (const outcome of [
    'approve',
    'decline',
    'expire',
    'cancel',
    'bot-cancel',
    'revoke',
  ] as const) {
    await t.test(outcome, async (t) => {
      const origin = fixturePlatform({ inlineButtons: true });
      const secret = 'private-fixture-password';
      let disposed = false;
      let activated = false;
      const target = fixturePlatform({
        kind: 'trial',
        setupSteps: [
          {
            id: 'token',
            title: 'Verify trial token',
            supportsDelegatedLogin: true,
            asks: [{ text: 'Trial token', secret: true }],
            async run(ctx) {
              const token = await ctx.prompt({
                text: 'Enter trial token.',
                secret: true,
              });
              assert.equal(token, secret);
              await ctx.show(`Verified token ${token}`);
              ctx.reportAccount({ signedIn: `@trial ${token}` });
              ctx.writeCredential('TRIAL_TOKEN', token);
              ctx.writeConfig({
                entry: { tokenEnv: 'TRIAL_TOKEN' },
                ownerId: '99',
              });
              ctx.stageLogin({
                async activate(authorize) {
                  await authorize();
                  activated = true;
                  return async () => {
                    activated = false;
                  };
                },
                async dispose(saved) {
                  assert.equal(saved, outcome === 'approve');
                  disposed = true;
                },
              });
            },
          },
        ],
      });
      const registry = new PluginRegistry([origin.plugin, target.plugin]);
      const { store, workspace } = await fixture(t, registry);
      const grants = join(workspace, 'permissions.json');
      const envFile = join(workspace, '.env');
      const credentials = namedCredentialStore(workspace, 'platform', 'trial');
      const configFile = join(workspace, 'tsugimori.json');
      const before = await readFile(configFile, 'utf8');
      const key = '["add","platform","trial"]';
      await writeFile(
        grants,
        JSON.stringify({
          grants: [{ user: 'chat:alice', items: ['/add', '/cancel'] }],
        }),
      );
      await origin.receive('record-owner-dm', '/help', { chatId: 'owner-dm' });
      if (outcome === 'expire') t.mock.timers.enable({ apis: ['setTimeout'] });

      const operator = {
        userId: 'alice',
        ...(outcome === 'bot-cancel' && { botMessage: true }),
      };
      await origin.receive('add-trial', '/add platform trial --id trial', {
        ...group,
        ...operator,
      });
      const prompt = await until(() =>
        origin.sent.find(({ text }) => text.includes('Enter trial token.')),
      );
      assert.equal(prompt.chatId, 'alice');
      await origin.receive('operator-secret', secret, {
        ...operator,
        chatId: 'alice',
        replyTo: { id: prompt.messageId },
      });
      const card = await until(() =>
        origin.sent.find(({ text }) =>
          text.includes('Approve saving setup for trial?'),
        ),
      );
      assert.equal(card.chatId, 'owner-dm');
      const pending = await until(() =>
        origin.sent.find(({ text }) => text.startsWith('Got it — this needs')),
      );
      assert.equal(pending.chatId, group.chatId);
      assert.equal(pending.threadId, group.threadId);
      assert.equal(pending.replyTo, 'add-trial');
      assert.equal(
        pending.text,
        "Got it — this needs a quick confirmation first. I've sent it on and it'll take effect once confirmed; I'll let you know.",
      );
      assert.match(card.text, /Verify trial token/);
      assert.match(card.text, /Account: @trial/);
      assert.match(card.text, /instance owner to user 99/);
      assert.ok(origin.sent.every(({ source }) => !source.includes(secret)));
      const dm = { adapterId, chatId: 'alice' };
      assert.equal(store.getMessage(dm, 'operator-secret'), undefined);
      assert.ok(origin.removed.includes('operator-secret'));
      assert.equal(activated, false);
      assert.equal(disposed, false);
      assert.equal(
        JSON.stringify(store.getSetupRun(key)?.draft).includes(secret),
        false,
      );
      await assert.rejects(readFile(envFile), { code: 'ENOENT' });
      assert.equal(await credentials.read(), undefined);
      assert.equal(await readFile(configFile, 'utf8'), before);
      await origin.press(card, 'alice');
      assert.equal(activated, false);

      if (outcome === 'approve') await origin.press(card, ownerId);
      if (outcome === 'decline') await origin.press(card, ownerId, 1);
      if (outcome === 'expire') t.mock.timers.tick(10 * 60_000);
      if (outcome === 'cancel' || outcome === 'bot-cancel')
        await origin.receive('cancel-add', '/cancel', {
          ...group,
          ...operator,
        });
      if (outcome === 'revoke') {
        await writeFile(grants, '{"grants":[]}');
        await origin.press(card, ownerId);
      }
      await until(() => (disposed ? true : undefined));
      if (outcome === 'decline' || outcome === 'expire') {
        const text =
          outcome === 'decline'
            ? 'Not going ahead this time — feel free to adjust it and ask me again.'
            : "No confirmation came, so I've cancelled it — just ask again if you still need it.";
        const notice = await until(() =>
          origin.sent.find((message) => message.text === text),
        );
        assert.equal(notice.chatId, group.chatId);
        assert.equal(notice.threadId, group.threadId);
      }
      const config = await loadSettings(workspace, registry);
      if (outcome === 'approve') {
        assert.equal(activated, true);
        assert.ok((await credentials.read())?.TRIAL_TOKEN === secret);
        await assert.rejects(readFile(envFile), { code: 'ENOENT' });
        assert.equal(config.owner.trial, '99');
        assert.equal(
          config.platforms.find(({ id }) => id === 'trial')?.tokenEnv,
          'TRIAL_TOKEN',
        );
        assert.equal(store.getSetupRun(key)?.status, 'complete');
      } else {
        await origin.press(card, ownerId);
        assert.equal(activated, false);
        await assert.rejects(readFile(envFile), { code: 'ENOENT' });
        assert.equal(await credentials.read(), undefined);
        assert.equal(await readFile(configFile, 'utf8'), before);
        assert.equal(store.getSetupRun(key)?.status, 'cancelled');
      }
    });
  }
});

test('delegated login needs owner approval before testing or activating an account', async (t) => {
  for (const switched of [false, true]) {
    await t.test(
      switched
        ? 'different account with typed approval'
        : 'same account with buttons',
      async (t) => {
        const origin = fixturePlatform({ inlineButtons: !switched });
        const old = 'old@example.com';
        const candidate = switched ? 'new@example.com' : old;
        const order: string[] = [];
        const agent: AgentFactory = ({ id, options }) => ({
          id,
          implementation: 'Fixture agent',
          kind: 'account-login',
          loop: 'external',
          async *run() {
            assert.equal(options?.staged, true);
            assert.deepEqual(order, ['sign-in']);
            order.push('test');
            yield { type: 'text.final', text: 'pong' };
          },
        });
        const registry = new PluginRegistry([
          origin.plugin,
          {
            name: 'account-login',
            agents: { 'account-login': agent },
            setupSteps: [
              {
                id: 'login',
                title: 'Sign in',
                supportsDelegatedLogin: true,
                run(ctx) {
                  order.push('sign-in');
                  ctx.reportAccount({ current: old, signedIn: candidate });
                  ctx.stageLogin({
                    entry: { options: { staged: true } },
                    async activate(authorize) {
                      await authorize();
                      assert.deepEqual(order, ['sign-in', 'test']);
                      order.push('activate');
                      return async () => {
                        order.push('rollback');
                      };
                    },
                  });
                  ctx.writeConfig({
                    entry: { options: { account: candidate } },
                  });
                },
              },
              {
                id: 'test',
                title: 'Test the candidate',
                runOnLogin: true,
                supportsDelegatedLogin: true,
                run: (ctx) => ctx.testTurn(),
              },
            ],
          },
        ]);
        const { store, workspace } = await fixture(t, registry, {
          agents: [
            { id: 'target', kind: 'account-login', options: { account: old } },
          ],
        });
        const key = '["login","agent","target"]';
        await writeFile(
          join(workspace, 'permissions.json'),
          JSON.stringify({
            grants: [{ user: 'chat:alice', items: ['/login'] }],
          }),
        );
        const operator = { ...group, userId: 'alice' };
        await origin.receive('operator-login', '/login target', operator);
        const card = await until(() =>
          origin.sent.find(({ text }) =>
            text.includes('Approve saving setup for target?'),
          ),
        );
        assert.equal(card.chatId, group.chatId);
        assert.equal(card.threadId, group.threadId);
        assert.match(card.text, /Sign in/);
        assert.ok(
          card.text.includes(
            switched ? `from ${old} to ${candidate}` : `Account: ${old}`,
          ),
        );
        const reply = { ...group, replyTo: { id: card.messageId } };
        await origin.receive('operator-approval', 'yes', {
          ...reply,
          userId: 'alice',
        });
        assert.deepEqual(order, ['sign-in']);
        const currentAccount = async () =>
          (await loadSettings(workspace, registry)).agents[0]?.options?.account;
        assert.equal(await currentAccount(), old);
        if (switched) await origin.receive('owner-approval', 'yes', reply);
        else await origin.press(card, ownerId);
        await until(() =>
          store.getSetupRun(key)?.status === 'complete' ? true : undefined,
        );
        assert.deepEqual(order, ['sign-in', 'test', 'activate']);
        assert.equal(await currentAccount(), candidate);
        assert.equal(
          origin.sent.some(({ text }) =>
            text.startsWith('Got it — this needs'),
          ),
          false,
        );
      },
    );
  }
});
