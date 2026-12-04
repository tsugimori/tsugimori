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

test('preserves per-agent compaction thresholds and rejects invalid counts', () => {
  const agent = { id: 'fake', kind: 'fake', enabled: false };
  const compactAt = (value: unknown) =>
    parseConfig(JSON.stringify({ agents: [{ ...agent, compactAt: value }] }))
      .agents[0]?.compactAt;
  assert.equal(compactAt(180_000), 180_000);
  for (const invalid of [0, -1, 1.5, '250000', null])
    assert.throws(() => compactAt(invalid), /\/agents\/0\/compactAt/);
});

test('validates public webhook base URLs and maps legacy configurations to manual', () => {
  const workspace = (publicBaseUrl: unknown) =>
    parseConfig(JSON.stringify({ webhooks: { publicBaseUrl } }));
  const config = workspace('https://webhooks.example.com');
  assert.equal(config.webhooks?.publicBaseUrl, 'https://webhooks.example.com');
  assert.equal(config.webhooks?.provider, 'manual');
  assert.throws(
    () => parseConfig('{"webhooks":{"provider":"manual"}}'),
    /required/,
  );
  assert.throws(
    () => parseConfig('{"webhooks":{"listen":"127.0.0.1:8789"}}'),
    /required/,
  );
  assert.throws(
    () =>
      parseConfig(
        '{"webhooks":{"provider":"cloudflare","listen":"127.0.0.1:65536"}}',
      ),
    /webhooks\/listen/,
  );
  for (const value of [
    null,
    'http://example.com',
    'https:///prefix',
    'https://example.com:99999',
    'https://name@example.com',
    'https://example.com/path?',
    'https://example.com/path#',
    'https://%00/path',
  ]) {
    assert.throws(() => workspace(value), /\/webhooks\/publicBaseUrl/);
  }
});

test('warns about legacy LINE settings and adopts the first valid nondefault listener', () => {
  const platforms = [
    { kind: 'line', id: 'main', listen: '0.0.0.0:42', publicUrl: false },
    { kind: 'line', id: 'team', listen: '[::1]:9876', publicUrl: 'invalid' },
  ];
  const kinds = { ...noPluginKinds, platformKinds: new Set(['line']) };
  const warnings: string[] = [];
  const load = (webhooks?: object) =>
    parseConfig(JSON.stringify({ platforms, webhooks }), kinds, (warning) =>
      warnings.push(warning),
    );
  assert.equal(webhookListen(load()), '[::1]:9876');
  assert.deepEqual(warnings, [
    'platforms/0/listen is ignored; use webhooks.listen',
    'platforms/0/publicUrl is ignored; use webhooks.publicBaseUrl',
    'platforms/1/listen is used as webhooks.listen for this release; move it to webhooks.listen',
    'platforms/1/publicUrl is ignored; use webhooks.publicBaseUrl',
  ]);
  warnings.length = 0;
  assert.equal(
    webhookListen(load({ provider: 'cloudflare', listen: '127.0.0.1:12345' })),
    '127.0.0.1:12345',
  );
  assert.ok(warnings.every((message) => message.includes('is ignored')));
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

test('moves the control URL to the enabled Selkies plugin exactly once', async (t) => {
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
    assert.deepEqual(JSON.parse(migrated).plugins, {
      'browser-chromium': browser,
      'handoff-selkies': {
        ...existing,
        controlUrl,
        display: browser.display,
        enabled: true,
      },
    });
    assert.deepEqual((await loadConfig(workspace, kinds)).config, config);
    assert.equal(await readFile(path, 'utf8'), migrated);
  }
});
