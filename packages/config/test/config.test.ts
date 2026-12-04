import { credentialStore, namedCredentialStore } from '@tsugimori/plugin-sdk';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import {
  ConfigError,
  loadConfig,
  noPluginKinds,
  parseConfig,
  watch,
  webhookListen,
} from '../src/index.ts';

test('validates workspace JSON and accepts disabled, unregistered plugin kinds', () => {
  const config = parseConfig(
    JSON.stringify({
      platforms: [
        { id: 'other:main', kind: 'other', enabled: false, custom: true },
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

test('defaults to hourly update checks and validates the minimum interval', () => {
  const interval = (value: unknown) =>
    parseConfig(JSON.stringify({ update: { checkMinutes: value } })).update
      ?.checkMinutes;
  assert.equal(parseConfig('{}').update?.checkMinutes, 60);
  assert.equal(interval(5), 5);
  for (const value of [0, 4, 5.5, '5'])
    assert.throws(() => interval(value), /\/update\/checkMinutes/);
});

test('validates approval reviewer settings', () => {
  const review = (settings: unknown) =>
    parseConfig(JSON.stringify({ approvals: { review: settings } })).approvals
      ?.review;
  assert.equal(parseConfig('{}').approvals, undefined);
  assert.deepEqual(review({}), { timeoutMs: 30_000 });
  const settings = {
    agent: 'claude:review',
    model: 'haiku',
    timeoutMs: 1_000,
  };
  assert.deepEqual(review(settings), settings);
  for (const invalid of [
    { kinds: ['exec.request'] },
    { agent: '' },
    { model: '' },
    { timeoutMs: 0 },
    { timeoutMs: 2_147_483_648 },
  ])
    assert.throws(() => review(invalid), /\/approvals\/review/);
});

test('validates Podman backend settings and preserves bubblewrap as the default', () => {
  const sandbox = (exec: object) => parseConfig(JSON.stringify({ exec })).exec;
  assert.equal(sandbox({})?.kind, 'local-sandbox');
  assert.equal(sandbox({ kind: 'podman' })?.idleMinutes, 10);
  assert.deepEqual(
    sandbox({ kind: 'podman', idleMinutes: 8, limits: { pids: 64 } })?.limits,
    {
      pids: 64,
      memoryMiB: 1024,
    },
  );
  for (const exec of [
    { kind: 'docker' },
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

test('Codex async compaction is a boolean opt-in', () => {
  const options = (value: object) =>
    parseConfig(
      JSON.stringify({
        agents: [
          { id: 'codex', kind: 'codex', enabled: false, options: value },
        ],
      }),
    ).agents[0]?.options;
  assert.equal(options({})?.asyncCompaction, false);
  assert.equal(options({ asyncCompaction: true })?.asyncCompaction, true);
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

test('defaults rich messages to off and validates the setting for Telegram only', () => {
  const parse = (entry: object) =>
    parseConfig(
      JSON.stringify({
        platforms: [
          { id: 'main', kind: 'telegram', tokenEnv: 'TEST_TOKEN', ...entry },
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

test('migrates the legacy browser block to an enabled plugin entry once', async (t) => {
  const workspace = await mkdtemp(
    join(tmpdir(), 'tsugimori-browser-migration-'),
  );
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const path = join(workspace, 'tsugimori.json');
  const browser = {
    display: ':99',
    sites: [{ match: 'example.test', profile: 'main', route: 'fixture' }],
  };
  const routes = {
    fixture: { command: ['/usr/bin/ssh'], socks5: '127.0.0.1:18080' },
  };
  const initial = JSON.stringify({ browser, web: { routes } });
  const kinds = {
    ...noPluginKinds,
    pluginConfigSchemas: new Map([['browser-chromium', true]]),
  };
  assert.throws(() => parseConfig(initial, kinds), ConfigError);
  await writeFile(path, initial);
  const { config } = await loadConfig(workspace, kinds);
  const migrated = await readFile(path, 'utf8');
  const plugins = { 'browser-chromium': { ...browser, enabled: true } };
  assert.deepEqual(JSON.parse(migrated), { plugins, web: { routes } });
  assert.deepEqual(config.plugins, plugins);
  assert.deepEqual((await loadConfig(workspace, kinds)).config, config);
  assert.equal(await readFile(path, 'utf8'), migrated);
});

test('moves the legacy control URL to ingress and enables the Selkies plugin exactly once', async (t) => {
  const workspace = await mkdtemp(
    join(tmpdir(), 'tsugimori-handoff-migration-'),
  );
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const path = join(workspace, 'tsugimori.json');
  const kinds = {
    ...noPluginKinds,
    pluginConfigSchemas: new Map([
      ['browser-chromium', true],
      ['handoff-selkies', true],
    ]),
  };
  const controlUrl = 'https://control.example.test';
  const browser = {
    display: ':98',
    sites: [{ match: 'example.test', profile: 'main' }],
  };
  for (const existing of [
    undefined,
    { enabled: false, viewer: { port: 6090 } },
  ]) {
    await writeFile(
      path,
      JSON.stringify({
        plugins: {
          'browser-chromium': { ...browser, controlUrl },
          'handoff-selkies': existing,
        },
      }),
    );
    const { config } = await loadConfig(workspace, kinds);
    const migrated = await readFile(path, 'utf8');
    assert.equal(
      config.ingress?.endpoints?.['handoff.control']?.hostname,
      'control.example.test',
    );
    assert.equal(config.ingress?.provider, undefined);
    assert.deepEqual(JSON.parse(migrated).plugins, {
      'browser-chromium': browser,
      'handoff-selkies': {
        ...existing,
        display: browser.display,
        enabled: true,
      },
    });
    assert.deepEqual((await loadConfig(workspace, kinds)).config, config);
    assert.equal(await readFile(path, 'utf8'), migrated);
  }
});

test('migrates Cloudflare ingress, named previews and web ownership only once', async (t) => {
  const workspace = await mkdtemp(
    join(tmpdir(), 'tsugimori-ingress-migration-'),
  );
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const path = join(workspace, 'tsugimori.json');
  const client = 'a'.repeat(32) + '.access';
  const settings = {
    accountId: 'a'.repeat(32),
    zoneId: 'b'.repeat(32),
    tunnelId: '12345678-1234-1234-1234-123456789012',
  };
  await writeFile(
    path,
    JSON.stringify({
      webhooks: {
        provider: 'cloudflare',
        listen: '127.0.0.1:8989',
        cloudflare: {
          ...settings,
          hostname: 'hooks.example.test',
        },
      },
      preview: {
        maxTtlMinutes: 12,
        named: {
          zoneId: settings.zoneId,
          tunnelId: settings.tunnelId,
          domain: 'preview.example.test',
          listen: '[::1]:8988',
          accessAud: 'old-audience',
          accessTeam: 'test-team',
          ownerEmail: 'old@example.test',
          ownerSub: 'old-sub',
          tokenEnv: 'PREVIEW_FAKE_TOKEN',
        },
      },
      plugins: {
        web: {
          listen: '127.0.0.1:8987',
          ownerEmail: 'owner@example.test',
          ownerSub: 'web-sub',
          viewerEmails: ['guest@example.test'],
          viewerServiceTokens: [client],
        },
      },
    }),
  );
  const { config, warnings } = await loadConfig(workspace, noPluginKinds);
  assert.deepEqual(config.ingress, {
    provider: 'cloudflare',
    listen: '[::1]:8988',
    webhookListen: '127.0.0.1:8989',
    owner: { email: 'owner@example.test', sub: 'web-sub' },
    endpoints: {
      webhooks: { hostname: 'hooks.example.test' },
      web: { allow: ['owner', 'guest@example.test', client] },
    },
    cloudflare: {
      ...settings,
      tokenEnv: 'CLOUDFLARE_API_TOKEN',
      accessTeam: 'test-team',
      previewDomain: 'preview.example.test',
    },
  });
  assert.equal(config.web?.listen, '127.0.0.1:8987');
  assert.deepEqual(config.preview, { maxTtlMinutes: 12 });
  assert.equal(warnings?.length, 1);
  assert.match(warnings![0]!, /Kept the web values/);
  assert.doesNotMatch(warnings![0]!, /owner@example|old-sub|web-sub/);
  const migrated = await readFile(path, 'utf8');
  assert.deepEqual((await loadConfig(workspace, noPluginKinds)).config, config);
  assert.equal(await readFile(path, 'utf8'), migrated);
});

test('migrates manual ingress and consolidates the Cloudflare credential files', async (t) => {
  const workspace = await mkdtemp(
    join(tmpdir(), 'tsugimori-ingress-credentials-'),
  );
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const path = join(workspace, 'tsugimori.json');
  await writeFile(
    path,
    JSON.stringify({
      preview: { maxTtlMinutes: 12 },
      webhooks: {
        provider: 'manual',
        listen: '[::1]:9789',
        publicBaseUrl: 'https://hooks.example.test/legacy',
      },
    }),
  );
  const makeLegacy = (kind: string) =>
    credentialStore(
      workspace,
      join(workspace, 'data', kind, 'cloudflare', 'home'),
      {
        filename: 'credentials.json',
        validate: (value: unknown) => value as Record<string, string>,
      },
    );
  await makeLegacy('webhooks').save({ TOKEN: 'fake-webhook' });
  await makeLegacy('previews').save({
    TOKEN: 'fake-preview',
    OTHER: 'fake-other',
  });
  const { config, warnings } = await loadConfig(workspace, noPluginKinds);
  assert.deepEqual(config.ingress, {
    webhookListen: '[::1]:9789',
    owner: {},
    endpoints: { webhooks: { hostname: 'hooks.example.test' } },
  });
  assert.deepEqual(config.plugins, {});
  assert.match(warnings?.join(' ') ?? '', /No ingress provider is configured/);
  assert.match(warnings?.join(' ') ?? '', /Kept the webhook credential/);
  assert.doesNotMatch(warnings?.join(' ') ?? '', /fake-/);
  const store = namedCredentialStore(workspace, 'ingress', 'cloudflare');
  const migrated = await store.readVersion();
  assert.deepEqual(migrated?.value, {
    TOKEN: 'fake-webhook',
    OTHER: 'fake-other',
  });
  for (const kind of ['webhooks', 'previews'])
    await assert.rejects(
      readFile(
        join(workspace, 'data', kind, 'cloudflare', 'home', 'credentials.json'),
      ),
      { code: 'ENOENT' },
    );
  const reloaded = await loadConfig(workspace, noPluginKinds);
  assert.deepEqual(reloaded.config.ingress, config.ingress);
  assert.deepEqual(reloaded.warnings, []);
  assert.equal((await store.readVersion())?.version, migrated?.version);
});

test('selects Cloudflare for each legacy Cloudflare source', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'tsugimori-ingress-legacy-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const path = join(workspace, 'tsugimori.json');
  const manual = {
    provider: 'manual',
    publicBaseUrl: 'https://hooks.example.test',
  };
  for (const legacy of [
    { webhooks: { provider: 'cloudflare' } },
    {
      webhooks: manual,
      preview: { named: { domain: 'preview.example.test' } },
    },
    { webhooks: manual, web: { accessTeam: 'test-team' } },
  ]) {
    await writeFile(path, JSON.stringify(legacy));
    const { config, warnings } = await loadConfig(workspace, noPluginKinds);
    assert.equal(config.ingress?.provider, 'cloudflare');
    assert.deepEqual(warnings, []);
    if (legacy.webhooks === manual)
      assert.equal(
        config.ingress?.endpoints?.webhooks?.hostname,
        'hooks.example.test',
      );
  }
});
