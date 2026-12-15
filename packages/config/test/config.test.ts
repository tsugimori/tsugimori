import assert from 'node:assert/strict';
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import {
  ConfigError,
  configuredOwners,
  loadConfig,
  noPluginKinds,
  parseConfig,
  serializeConfig,
  updateSettings,
  watch,
  webhookListen,
} from '../src/index.ts';

test('platform IDs never collide with the built-in ticket adapter ~work', () => {
  const config = parseConfig(
    JSON.stringify({
      platforms: [{ id: 'other-work', kind: 'other', enabled: false }],
    }),
  );
  assert.equal(config.platforms[0]?.id, 'other-work');
  for (const id of [
    'other:work',
    'work',
    'telegram-work',
    'other-',
    'other-.x',
  ])
    assert.throws(
      () =>
        parseConfig(
          JSON.stringify({
            platforms: [{ id, kind: 'other', enabled: false }],
          }),
        ),
      /Invalid tsugimori\.json: \/platforms\/0\/id/,
      id,
    );
  assert.throws(
    () =>
      parseConfig(
        JSON.stringify({
          platforms: [{ id: '~work', kind: 'other', enabled: false }],
        }),
      ),
    /Invalid tsugimori\.json/,
  );
});

test('agent IDs use the same characters as platform instance names', () => {
  const agents = (id: string) =>
    parseConfig(
      JSON.stringify({ agents: [{ id, kind: 'other', enabled: false }] }),
    );
  for (const id of ['codex', 'claude-sdk', 'a_b.c'])
    assert.equal(agents(id).agents[0]?.id, id);
  for (const id of ['claude:work', '-a', '.a', 'a b'])
    assert.throws(
      () => agents(id),
      /Invalid tsugimori\.json: \/agents\/0\/id/,
      id,
    );
  assert.throws(
    () => parseConfig(JSON.stringify({ defaultAgent: 'claude:work' })),
    /\/defaultAgent/,
  );
});

test('validates workspace JSON and accepts disabled, unregistered plugin kinds', () => {
  const config = parseConfig(
    JSON.stringify({
      platforms: [
        { id: 'other-main', kind: 'other', enabled: false, custom: true },
      ],
      agents: [{ id: 'test', kind: 'fake', model: 'test-model' }],
    }),
    { ...noPluginKinds, agentKinds: new Set(['fake']) },
  );
  assert.equal(config.platforms[0]?.enabled, false);
  assert.equal(config.agents[0]?.enabled, true);
  assert.equal(config.agents[0]?.compactAt, 250_000);
  assert.equal(config.context.recentMessages, 30);
  assert.equal(config.locale, 'en');
  assert.equal(config.notifications.startup, true);
  assert.equal(parseConfig('{"locale":"zh-TW"}').locale, 'zh-TW');
  assert.throws(() => parseConfig('{"locale":"zh-CN"}'), /locale/);
  assert.equal(config.storage.path, 'data/tsugimori.db');
  assert.throws(
    () => parseConfig('{"agents":[{"id":"bad","kind":"random"}]}'),
    /Unknown agent kind/,
  );
  assert.throws(
    () => parseConfig('{"context":{"recentMessages":0}}'),
    /recentMessages/,
  );
  assert.throws(() => parseConfig('{"timezone":"unknown"}'), /time zone/);
  assert.throws(
    () => parseConfig('{"platforms":[{"id":"..","kind":"test"}]}'),
    /pattern/,
  );
});

test('validates the startup notice setting', () => {
  assert.equal(parseConfig('{"notifications":{}}').notifications.startup, true);
  assert.equal(
    parseConfig('{"notifications":{"startup":false}}').notifications.startup,
    false,
  );
  assert.throws(
    () => parseConfig('{"notifications":{"startup":"false"}}'),
    /\/notifications\/startup/,
  );
});

test('an owner is one ID or a list, read as a list without duplicates', () => {
  const owner = (value: unknown) =>
    parseConfig(JSON.stringify({ owner: { telegram: value } })).owner.telegram;
  assert.deepEqual(owner('100'), ['100']);
  assert.deepEqual(owner(['100', '200']), ['100', '200']);
  assert.deepEqual(owner(['200', '100', '200', '300', '100']), [
    '200',
    '100',
    '300',
  ]);
  for (const invalid of [[], [''], ['100', ''], '', 100, [100], null])
    assert.throws(
      () => owner(invalid),
      /Invalid tsugimori\.json: \/owner\/telegram/,
    );
  const config = parseConfig(
    JSON.stringify({
      owner: { telegram: ['100', '200'], 'line-main': 'U1' },
      platforms: [{ id: 'telegram-main', kind: 'telegram', enabled: false }],
    }),
  );
  assert.deepEqual(configuredOwners(config, 'telegram-main', 'telegram'), [
    '100',
    '200',
  ]);
  assert.deepEqual(configuredOwners(config, 'line-main', 'line'), ['U1']);
  assert.equal(configuredOwners(config, 'teams-main', 'teams'), undefined);
});

test('writing the config keeps a single owner ID as a string and a list as a list', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'tsugimori-owner-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const path = join(workspace, 'tsugimori.json');
  await writeFile(
    path,
    JSON.stringify({ owner: { telegram: '100', line: ['U1', 'U2', 'U1'] } }),
  );
  await updateSettings(workspace, noPluginKinds, (config) => {
    config.locale = 'zh-TW';
  });
  const text = await readFile(path, 'utf8');
  assert.deepEqual(JSON.parse(text).owner, {
    telegram: '100',
    line: ['U1', 'U2'],
  });
  assert.equal(serializeConfig(parseConfig(text)), text);
});

test('defaults private owner cards to the primary platform', () => {
  assert.equal(parseConfig('{}').notifications.privatePlatform, 'primary');
  assert.equal(
    parseConfig('{"notifications":{"privatePlatform":"origin"}}').notifications
      .privatePlatform,
    'origin',
  );
  assert.throws(
    () => parseConfig('{"notifications":{"privatePlatform":"telegram"}}'),
    /\/notifications\/privatePlatform/,
  );
});

test('defaults to hourly update checks and validates the minimum interval', () => {
  const interval = (value: unknown) =>
    parseConfig(JSON.stringify({ update: { checkMinutes: value } })).update
      ?.checkMinutes;
  assert.equal(parseConfig('{}').update?.checkMinutes, 60);
  assert.equal(interval(5), 5);
  for (const value of [0, 4, 5.5, '5'])
    assert.throws(() => interval(value), /\/update\/checkMinutes/);
});

test('validates task classifier and progress settings', () => {
  const tasks = (settings: unknown) =>
    parseConfig(JSON.stringify({ tasks: settings })).tasks;
  assert.equal(parseConfig('{}').tasks, undefined);
  const settings = {
    classifier: { model: 'haiku' },
    progress: { keep: 'keep' },
  };
  assert.deepEqual(tasks(settings), settings);
  assert.deepEqual(tasks({ progress: { keep: 'delete' } }), {
    progress: { keep: 'delete' },
  });
  assert.deepEqual(tasks({ classifier: { enabled: false } }), {
    classifier: { enabled: false },
  });
  for (const invalid of [
    { classifier: { model: '' } },
    { classifier: { enabled: 'off' } },
    { classifier: { timeoutMs: 1_000 } },
    { progress: { keep: 'edit' } },
    { progress: { keep: true } },
    { other: true },
  ])
    assert.throws(() => tasks(invalid), /\/tasks/);
});

test('validates approval reviewer settings', () => {
  const review = (settings: unknown) =>
    parseConfig(JSON.stringify({ approvals: { review: settings } })).approvals
      ?.review;
  assert.equal(parseConfig('{}').approvals, undefined);
  assert.deepEqual(review({}), { timeoutMs: 30_000 });
  const settings = {
    agent: 'claude-review',
    model: 'haiku',
    timeoutMs: 1_000,
  };
  assert.deepEqual(review(settings), settings);
  for (const invalid of [
    { kinds: ['exec.request'] },
    { agent: '' },
    { agent: 'claude:review' },
    { model: '' },
    { timeoutMs: 0 },
    { timeoutMs: 2_147_483_648 },
  ])
    assert.throws(() => review(invalid), /\/approvals\/review/);
});

test('validates reply review settings', () => {
  const replyReview = (settings: unknown) =>
    parseConfig(JSON.stringify({ replyReview: settings })).replyReview;
  assert.equal(parseConfig('{}').replyReview, undefined);
  assert.deepEqual(replyReview({}), {});
  const settings = {
    agent: 'claude-review',
    model: 'haiku',
    ticket: 12,
    weeklyBudgetUsd: 2.5,
  };
  assert.deepEqual(replyReview(settings), settings);
  for (const invalid of [
    { agent: '' },
    { agent: 'claude:review' },
    { model: '' },
    { ticket: 0 },
    { ticket: 1.5 },
    { ticket: '12' },
    { weeklyBudgetUsd: 0 },
    { weeklyBudgetUsd: -1 },
    { weeklyBudgetUsd: '5' },
    { other: true },
  ])
    assert.throws(() => replyReview(invalid), /\/replyReview/);
});

test('validates the ordered sandbox backend list and Podman settings', () => {
  const sandbox = (exec: object) => parseConfig(JSON.stringify({ exec })).exec;
  assert.deepEqual(sandbox({})?.kind, ['podman', 'local-sandbox']);
  assert.deepEqual(sandbox({ kind: ['local-sandbox'] })?.kind, [
    'local-sandbox',
  ]);
  assert.equal(sandbox({ kind: ['podman'] })?.idleMinutes, 10);
  assert.deepEqual(
    sandbox({ kind: ['podman'], idleMinutes: 8, limits: { pids: 64 } })?.limits,
    {
      pids: 64,
      memoryMiB: 1024,
    },
  );
  for (const exec of [
    { kind: 'podman' },
    { kind: [] },
    { kind: ['docker'] },
    { kind: ['podman', 'podman'] },
    { idleMinutes: 0 },
    { limits: { pids: 0 } },
    { limits: { memoryMiB: 0 } },
  ])
    assert.throws(() => sandbox(exec));
});

test('validates sandbox network modes and defaults to allowlist', () => {
  const network = (settings: unknown) =>
    parseConfig(JSON.stringify({ exec: { network: settings } })).exec?.network;
  assert.equal(parseConfig('{}').exec, undefined);
  assert.deepEqual(network({}), { mode: 'allowlist' });
  for (const mode of ['strict', 'allowlist', 'auto-approve', 'open'])
    assert.deepEqual(network({ mode }), { mode });
  for (const mode of ['default', 'share-net', null, 1])
    assert.throws(() => network({ mode }), /\/exec\/network\/mode/);
});

test('preserves per-agent compaction thresholds and rejects invalid counts', () => {
  const agent = { id: 'fake', kind: 'fake', enabled: false };
  const compactAt = (value: unknown) =>
    parseConfig(JSON.stringify({ agents: [{ ...agent, compactAt: value }] }))
      .agents[0]?.compactAt;
  assert.equal(compactAt(180_000), 180_000);
  for (const invalid of [0, -1, 1.5, '250000', null])
    assert.throws(() => compactAt(invalid), /\/agents\/0\/compactAt/);
});

test('validates ingress loopback addresses, hostnames and allow entries', () => {
  const config = parseConfig(
    JSON.stringify({
      ingress: {
        webhookListen: '[::1]:8989',
        endpoints: {
          web: {
            hostname: 'WEB.example.test',
            allow: ['owner', 'Viewer@example.test', 'viewer@example.test'],
          },
        },
      },
    }),
  );
  assert.equal(webhookListen(config), '[::1]:8989');
  assert.deepEqual(config.ingress?.endpoints?.web, {
    hostname: 'web.example.test',
    allow: ['owner', 'viewer@example.test'],
  });
  for (const allow of [['alias'], ['a.access'], Array(33).fill('owner')])
    assert.throws(
      () =>
        parseConfig(
          JSON.stringify({
            ingress: {
              endpoints: { web: { allow } },
            },
          }),
        ),
      ConfigError,
    );
  for (const listen of ['0.0.0.0:8788', '127.0.0.1:65536'])
    assert.throws(
      () =>
        parseConfig(
          JSON.stringify({ ingress: { provider: 'cloudflare', listen } }),
        ),
      ConfigError,
    );
  assert.throws(
    () => parseConfig('{"webhooks":{"provider":"manual"}}'),
    ConfigError,
  );
});

test('validates and preserves optional per-agent service tiers', () => {
  const tier = (serviceTier: unknown) =>
    parseConfig(
      JSON.stringify({
        agents: [{ id: 'codex', kind: 'codex', enabled: false, serviceTier }],
      }),
    ).agents[0]?.serviceTier;
  assert.equal(tier(undefined), undefined);
  for (const value of ['fast', 'default', 'provider-specific'])
    assert.equal(tier(value), value);
  for (const invalid of ['', '  ', 5, false, null, {}])
    assert.throws(() => tier(invalid), /\/agents\/0\/serviceTier/);
});

test('defaults and validates conversation summary settings', () => {
  const settings = (summary: object) =>
    parseConfig(JSON.stringify({ context: { summary } })).context.summary;
  const defaults = {
    maxBatchChars: 60_000,
    maxMessageChars: 1_000,
    maxMessages: 200,
    minIntervalMinutes: 15,
    minMessages: 20,
    thinking: 'low',
    timeoutMs: 120_000,
  };
  assert.deepEqual(parseConfig('{}').context.summary, defaults);
  assert.deepEqual(settings({}), defaults);
  const overrides = {
    maxBatchChars: 1_000,
    maxMessageChars: 100,
    maxMessages: 40,
    minIntervalMinutes: 5,
    minMessages: 50,
    thinking: 'medium',
    timeoutMs: 180_000,
  };
  assert.deepEqual(settings(overrides), overrides);
  assert.equal(settings({ minIntervalMinutes: 0 })?.minIntervalMinutes, 0);
  for (const [name, invalid] of [
    ['maxBatchChars', 999],
    ['maxBatchChars', 1_000.5],
    ['maxMessageChars', 99],
    ['maxMessageChars', 100.5],
    ['maxMessages', 0],
    ['maxMessages', 1.5],
    ['maxMessages', Number.MAX_SAFE_INTEGER + 1],
    ['minIntervalMinutes', -1],
    ['minIntervalMinutes', 1.5],
    ['minIntervalMinutes', 35_792],
    ['minMessages', 0],
    ['minMessages', 1.5],
    ['thinking', ''],
    ['thinking', 1],
    ['timeoutMs', 0],
    ['timeoutMs', 2 ** 31],
  ] as const)
    assert.throws(
      () => settings({ [name]: invalid }),
      new RegExp(`/context/summary/${name}`),
    );
});

test('Codex async compaction is a boolean that defaults to on', () => {
  const options = (value: object) =>
    parseConfig(
      JSON.stringify({
        agents: [
          { id: 'codex', kind: 'codex', enabled: false, options: value },
        ],
      }),
    ).agents[0]?.options;
  assert.equal(options({})?.asyncCompaction, true);
  assert.equal(options({ asyncCompaction: false })?.asyncCompaction, false);
  assert.throws(() => options({ asyncCompaction: 'true' }), /asyncCompaction/);
});

test('loads workspace settings even when a stray .env contains invalid assignments', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'tsugimori-config-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'tsugimori.json'), '{"locale":"en"}');
  await writeFile(join(root, '.env'), 'invalid assignment');
  assert.equal((await loadConfig(root)).config.locale, 'en');
});

test(
  'reloads validated config and keeps the last good value on invalid edits',
  { timeout: 5_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'tsugimori-config-'));
    const config = join(root, 'tsugimori.json');
    await writeFile(config, '{}');

    const accepted: number[] = [];
    const errors: unknown[] = [];
    const close = watch(root, noPluginKinds, {
      debounceMs: 20,
      onConfig: ({ config }) => {
        accepted.push(config.context.recentMessages);
      },
      onError: (error) => {
        errors.push(error);
      },
    });
    t.after(async () => {
      await close();
      await rm(root, { recursive: true, force: true });
    });
    while (!accepted.length) await delay(10, undefined, { signal: t.signal });
    assert.equal(accepted.at(-1), 30);

    await writeFile(config, '{"context":{"recentMessages":0}}');
    while (!errors.length) await delay(10, undefined, { signal: t.signal });
    assert.equal(accepted.at(-1), 30);

    const replacement = join(root, 'replacement.json');
    await writeFile(replacement, '{"context":{"recentMessages":12}}');
    await rename(replacement, config);
    while (accepted.at(-1) !== 12)
      await delay(10, undefined, { signal: t.signal });
    assert.equal(accepted.at(-1), 12);
  },
);

test(
  'skips the first reload when the config still matches the applied one',
  { timeout: 5_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'tsugimori-config-'));
    const config = join(root, 'tsugimori.json');
    await writeFile(config, '{}');
    const current = await loadConfig(root, noPluginKinds);

    const accepted: number[] = [];
    const close = watch(root, noPluginKinds, {
      current,
      debounceMs: 20,
      onConfig: ({ config }) => {
        accepted.push(config.context.recentMessages);
      },
      onError: (error) => {
        throw error;
      },
    });
    t.after(async () => {
      await close();
      await rm(root, { recursive: true, force: true });
    });
    await delay(100, undefined, { signal: t.signal });

    // Later edits still reload, including a save of the same content.
    const edited = '{"context":{"recentMessages":12}}';
    await writeFile(config, edited);
    while (!accepted.length) await delay(10, undefined, { signal: t.signal });
    assert.deepEqual(accepted, [12]);
    await writeFile(config, edited);
    while (accepted.length < 2)
      await delay(10, undefined, { signal: t.signal });
    assert.deepEqual(accepted, [12, 12]);
  },
);

test(
  'reloads a save of the applied content made before the first check',
  { timeout: 5_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'tsugimori-config-'));
    const config = join(root, 'tsugimori.json');
    await writeFile(config, '{"context":{"recentMessages":12}}');
    const current = await loadConfig(root, noPluginKinds);

    const accepted: number[] = [];
    const close = watch(root, noPluginKinds, {
      current,
      debounceMs: 200,
      onConfig: ({ config }) => {
        accepted.push(config.context.recentMessages);
      },
      onError: (error) => {
        throw error;
      },
    });
    t.after(async () => {
      await close();
      await rm(root, { recursive: true, force: true });
    });
    await writeFile(config, '{"context":{"recentMessages":12}}');
    while (!accepted.length) await delay(10, undefined, { signal: t.signal });
    assert.deepEqual(accepted, [12]);
  },
);

test(
  'reloads an edit made between the applied load and the watcher start',
  { timeout: 5_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'tsugimori-config-'));
    const config = join(root, 'tsugimori.json');
    await writeFile(config, '{}');
    const current = await loadConfig(root, noPluginKinds);
    await writeFile(config, '{"context":{"recentMessages":12}}');

    const accepted: number[] = [];
    const close = watch(root, noPluginKinds, {
      current,
      debounceMs: 20,
      onConfig: ({ config }) => {
        accepted.push(config.context.recentMessages);
      },
      onError: (error) => {
        throw error;
      },
    });
    t.after(async () => {
      await close();
      await rm(root, { recursive: true, force: true });
    });
    while (!accepted.length) await delay(10, undefined, { signal: t.signal });
    assert.deepEqual(accepted, [12]);
  },
);

test('defaults rich messages to off and validates the setting for Telegram only', () => {
  const parse = (entry: object) =>
    parseConfig(
      JSON.stringify({
        platforms: [
          {
            kind: 'telegram',
            tokenEnv: 'TEST_TOKEN',
            ...entry,
            id: `${(entry as { kind?: string }).kind ?? 'telegram'}-main`,
          },
        ],
      }),
      {
        ...noPluginKinds,
        platformKinds: new Set(['telegram', 'line', 'custom']),
      },
    ).platforms[0];
  assert.equal(parse({})?.richMessages, false);
  assert.equal(parse({ richMessages: true })?.richMessages, true);
  assert.equal(
    parse({ enabled: false, tokenEnv: undefined })?.richMessages,
    false,
  );
  assert.equal(parse({ kind: 'line' })?.richMessages, undefined);
  for (const entry of [
    { richMessages: 'yes' },
    { kind: 'line', richMessages: true },
    { kind: 'custom', richMessages: false },
  ])
    assert.throws(() => parse(entry), /richMessages/);
});

test('rejects the removed legacy configuration layout', () => {
  for (const legacy of [
    { browser: {} },
    { webhooks: { provider: 'cloudflare' } },
    { preview: { named: { domain: 'preview.example.test' } } },
    { web: { accessTeam: 'test-team' } },
  ])
    assert.throws(
      () => parseConfig(JSON.stringify(legacy), noPluginKinds),
      ConfigError,
    );
});
