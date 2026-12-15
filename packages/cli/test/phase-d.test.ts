import type { SetupDependencies } from '@tsugimori/core';

import claude from '@tsugimori/agent-claude-sdk';
import codex from '@tsugimori/agent-codex';
import { Auth } from '@tsugimori/auth';
import bitwarden from '@tsugimori/bitwarden';
import { loadSettings } from '@tsugimori/config';
import {
  GuidedSetup,
  migrateWorkspaceLayout,
  plainSetupText,
  PluginRegistry,
  workspaceLayoutMigration,
} from '@tsugimori/core';
import line from '@tsugimori/platform-line';
import telegram from '@tsugimori/platform-telegram';
import { SqliteStore } from '@tsugimori/storage-sqlite';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';

import { namedCredentialStore } from '../../plugin-sdk/src/index.ts';
import { main } from '../src/index.ts';

/** Host programs count as installed, so checks do not depend on this machine. */
const present = async (program: string) => `/usr/bin/${program}`;

const ok = { exitCode: 0, stdout: '', stderr: '' };
const missing = { ...ok, exitCode: 1 };
const asset = 'codex-package-x86_64-unknown-linux-musl.tar.gz';
const tarball = Buffer.from('fake archive');

async function fixture(t: TestContext, config = {}) {
  // The workspace sits inside the installation root, whose runtime/ holds
  // managed releases.
  const root = await mkdtemp(join(tmpdir(), 'tsugimori-phase-d-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const directory = join(root, 'ws');
  await mkdir(directory);
  await writeFile(join(directory, 'tsugimori.json'), JSON.stringify(config));
  return directory;
}

test('CLI init does not create a workspace environment file', async (t) => {
  const root = await fixture(t);
  const workspace = join(root, 'new-workspace');
  t.mock.method(console, 'log', () => {});
  await main(['init', workspace]);
  assert.equal(
    (await loadSettings(workspace)).storage.path,
    'data/tsugimori.db',
  );
  await assert.rejects(readFile(join(workspace, '.env')), { code: 'ENOENT' });
});

test('a fresh workspace starts in the current layout and needs no migration', async (t) => {
  const root = await fixture(t);
  const workspace = join(root, 'fresh');
  t.mock.method(console, 'log', () => {});
  await main(['init', workspace]);
  assert.deepEqual((await readdir(workspace)).sort(), [
    'chats',
    'data',
    'platform-guides',
    'rules',
    'tsugimori.json',
  ]);
  assert.deepEqual(
    (await readdir(join(workspace, 'data'))).filter(
      (name) => !name.startsWith('tsugimori.db'),
    ),
    [],
  );
  const store = new SqliteStore(join(workspace, 'data', 'tsugimori.db'));
  try {
    assert.ok(store.dataMigrationApplied(workspaceLayoutMigration));
  } finally {
    store.close();
  }
  const logs: string[] = [];
  await migrateWorkspaceLayout(workspace, {
    log: ({ event }) => logs.push(event),
    openStore: (path) => new SqliteStore(path),
  });
  assert.deepEqual(logs, []);
  assert.deepEqual(
    (await readdir(join(workspace, 'data'))).filter(
      (name) => !name.startsWith('tsugimori.db'),
    ),
    [],
  );
});

test('setup prints the guided platform and registered agent commands for an empty workspace', async (t) => {
  const workspace = join(await fixture(t), "owner's workspace");
  const logs = t.mock.method(console, 'log', () => {});
  assert.equal(
    await main(['setup', workspace], undefined, {
      runCommand: async () => ok,
      findProgram: present,
    }),
    0,
  );
  const lines = logs.mock.calls.map(({ arguments: [line] }) => line);
  const path = "'" + workspace.replaceAll("'", "'\\''") + "'";
  assert.deepEqual(lines, [
    'No platform is configured.',
    `  tsugimori setup platform telegram --dir ${path}`,
    'No agent is configured. Choose one of these commands.',
    `  tsugimori setup agent codex --dir ${path}`,
    `  tsugimori setup agent claude-sdk --dir ${path}`,
  ]);
});

test('CLI pair issues a 24-hour code and replaces the previous one', async (t) => {
  const workspace = await fixture(t, { storage: { path: 'state.db' } });
  const logs = t.mock.method(console, 'log', () => {});
  const args = ['pair', workspace, '--adapter', 'trial'];
  const codes = [];
  for (let i = 0; i < 2; i++) {
    await main(args);
    const output = String(logs.mock.calls.at(-1)?.arguments[0]);
    assert.match(output, /expires in 24 hours/);
    const code = /\/setup pair ([\w-]{16})/.exec(output)?.[1];
    assert.ok(code);
    codes.push(code);
  }
  const store = new SqliteStore(join(workspace, 'state.db'));
  t.after(() => store.close());
  const auth = new Auth({ store, now: () => Date.now() + 23 * 60 * 60_000 });
  assert.equal(auth.claimPairing('trial', 'owner', codes[0]!), false);
  assert.equal(auth.claimPairing('trial', 'owner', codes[1]!), true);
});

test('guided setup sends localized plans before any prompts', async (t) => {
  const workspace = await fixture(t, {
    locale: 'zh-TW',
    ingress: {
      provider: 'cloudflare',
      endpoints: { webhooks: { hostname: 'hooks.example.test' } },
    },
  });
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  const registry = new PluginRegistry([line, claude, telegram]);
  const setup = new GuidedSetup({ store, workspace, registry });
  const cases = [
    {
      category: 'platform',
      kind: 'line',
      locale: undefined,
      plan: [
        '設定流程',
        '1. 驗證 LINE 頻道憑證 · 頻道密鑰（私訊） / 長效存取權杖（私訊） / 確認機器人名稱（yes/no）',
        '2. 選擇無法回覆時是否改用推播 · 推播模式（auto/ask/never）',
        '3. 儲存設定後在 LINE 設定 Webhook 網址 · 自動執行',
        '儲存時機：第 1 步在你確認機器人名稱後將頻道密鑰與存取權杖儲存至執行個體的私有目錄；第 2 步將 push 儲存至執行個體選項；所有步驟及檢查通過後儲存工作區設定。',
        '隨時可以傳 /cancel 取消',
      ],
      header: '（1/3）驗證 LINE 頻道憑證',
      prompt:
        '（1/3）驗證 LINE 頻道憑證 · 第 1 題，共 3 題：請輸入 LINE 頻道密鑰，可在 LINE Developers Console 中頻道的 Basic settings 分頁找到：https://developers.line.biz/console/',
    },
    {
      category: 'agent',
      kind: 'claude-sdk',
      locale: undefined,
      plan: [
        '設定流程',
        '1. 登入 Claude · 登入方式（login/token/api-key） / 設定權杖、API 金鑰，或瀏覽器登入所需的一次性授權碼（私訊） / 若 API 金鑰是整個組織範圍，會再請你輸入 workspace ID（wrkspc_…），可隨時取消 / 確認帳號或已驗證的憑證（yes/no）',
        '2. 執行 Claude 測試回合 · 自動執行',
        '儲存時機：第 1 步確認帳號或憑證且測試回合與檢查通過後，將登入憑證儲存至執行個體的私有目錄；所有步驟及檢查通過後儲存工作區設定。',
        '隨時可以傳 /cancel 取消',
      ],
      header: '（1/2）登入 Claude',
      prompt:
        '（1/2）登入 Claude · 第 1 題，最多 4 題：請回覆 login 登入 Claude、token 使用 claude setup-token 產生的權杖，或 api-key 使用 Anthropic API 金鑰。',
    },
    {
      category: 'platform',
      kind: 'telegram',
      locale: 'en',
      plan: [
        'Setup plan',
        '1. Verify Telegram bot token · Bot token (DM)',
        '2. Set Telegram owner · Owner’s numeric user ID',
        'Saves: Step 1: saves the verified bot token in the instance’s private home · workspace configuration after all steps and checks pass.',
        'Send /cancel at any time to cancel setup.',
      ],
      header: '(1/2) Verify Telegram bot token',
      prompt:
        '(1/2) Enter the Telegram bot token. Create a bot or get its token from BotFather: https://t.me/BotFather',
    },
  ] as const;
  for (const { category, kind, locale, plan, header, prompt } of cases) {
    const messages: string[] = [];
    await assert.rejects(
      setup.run(
        {
          mode: 'add',
          category,
          kind,
          id: category === 'platform' ? `${kind}-main` : kind,
        },
        {
          locale,
          webhookStatus: async () => ({ state: 'ok' }),
          signal: AbortSignal.timeout(2_000),
          show: async (text) => {
            messages.push(plainSetupText(text));
          },
          prompt: async ({ text }) => {
            assert.equal(plainSetupText(text), prompt);
            assert.deepEqual(messages, [plan.join('\n'), header]);
            throw new Error('Stop at the first prompt');
          },
        },
      ),
      /Stop at the first prompt/,
    );
  }
});

function releases(
  version: string,
  digest = createHash('sha256').update(tarball).digest('hex'),
  name = asset,
) {
  const download = `https://github.com/openai/codex/releases/download/rust-v${version}/${name}`;
  const requested: string[] = [];
  const fetch: typeof globalThis.fetch = async (url) => {
    requested.push(String(url));
    if (url === download) return new Response(tarball);
    assert.match(
      String(url),
      /^https:\/\/api\.github\.com\/repos\/openai\/codex\/releases\/(?:latest|tags\/rust-v.+)$/,
    );
    return Response.json({
      tag_name: 'rust-v' + version,
      assets: [
        {
          name,
          browser_download_url: download,
          digest: 'sha256:' + digest,
        },
      ],
    });
  };
  return { fetch, requested };
}

function cliRunner(
  commands: string[][],
  {
    archiveName = asset,
    entrypoint = 'bin/codex',
    listing,
    manifest,
    version = '1.2.3',
  }: {
    archiveName?: string;
    entrypoint?: string;
    listing?: string;
    manifest?: object;
    version?: string;
  } = {},
): NonNullable<SetupDependencies['runCommand']> {
  return async ([bin, ...args]) => {
    commands.push([bin, ...args]);
    if (bin === 'git' || bin === 'bwrap') return missing;
    if (bin === 'tar') {
      assert.equal(basename(args[1]!), archiveName);
      const helper = entrypoint.endsWith('.exe')
        ? 'codex-code-mode-host.exe'
        : 'codex-code-mode-host';
      if (args[0] === '-tzf')
        return {
          ...ok,
          stdout:
            listing ??
            [
              'codex-package.json',
              entrypoint,
              `${dirname(entrypoint)}/${helper}`,
              'codex-resources/bwrap',
              'codex-path/',
            ].join('\n'),
        };
      assert.deepEqual(args, ['-xzf', args[1], '-C', args[3]]);
      const directory = args[3]!;
      const binary = join(directory, entrypoint);
      await mkdir(dirname(binary), { recursive: true });
      await mkdir(join(directory, 'codex-resources'));
      await mkdir(join(directory, 'codex-path'));
      await writeFile(binary, 'fake binary');
      await writeFile(join(dirname(binary), helper), 'fake helper');
      await writeFile(
        join(directory, 'codex-resources', 'bwrap'),
        'fake sandbox',
      );
      await writeFile(
        join(directory, 'codex-package.json'),
        JSON.stringify({ layoutVersion: 1, version, entrypoint, ...manifest }),
      );
      return ok;
    }
    // The package install, with `sudo` or, as root, without it.
    if (
      bin === 'sudo' ||
      (bin === 'env' && args[1] === 'apt-get') ||
      bin === 'apt-get'
    )
      return ok;
    assert.fail(`Unexpected external command ${bin}`);
  };
}

test('doctor reads only enabled checks, reports repairs and leaves the workspace untouched', async (t) => {
  const workspace = await fixture(t, {
    storage: { path: 'uncreated/data.db' },
    platforms: [{ id: 'telegram-off', kind: 'telegram', enabled: false }],
    agents: [{ id: 'off', kind: 'codex', enabled: false }],
  });
  const logs = t.mock.method(console, 'log', () => {});
  const commands: string[][] = [];
  const status = await main(['doctor', workspace, '--json'], undefined, {
    runCommand: cliRunner(commands),
    findProgram: present,
    fetch: async () => {
      assert.fail('Disabled plugins must not send requests');
    },
  });
  assert.equal(status, 1);
  const items = JSON.parse(String(logs.mock.calls[0]?.arguments[0]));
  assert.deepEqual(
    items.map((item: { id: string }) => item.id),
    [
      'node',
      'database',
      'git',
      'ffmpeg',
      'gh',
      'ingress-web',
      'ingress-webhooks',
      'ingress-handoff.control',
      'ingress-handoff.viewer',
      'ingress-preview',
      'ingress-webhook-probe',
    ],
  );
  assert.equal(items[1].status, 'ok');
  assert.equal(items[2].status, 'fail');
  assert.match(items[2].fix.command.join(' '), /apt-get install -y git$/);
  assert.deepEqual(commands, [
    ['git', '--version'],
    ['apt-get', '--version'],
  ]);
  assert.deepEqual(await readdir(workspace), ['tsugimori.json']);
});

test('startup and doctor report configured listener conflicts and their addresses', async (t) => {
  const config = {
    web: { listen: '127.0.0.1:8789' },
    ingress: { provider: 'cloudflare', webhookListen: '127.0.0.1:8789' },
    platforms: [
      { id: 'line-main', kind: 'line' },
      { id: 'line-duplicate', kind: 'line' },
    ],
  };
  const workspace = await fixture(t, config);
  const registry = new PluginRegistry([
    {
      name: 'test-line',
      adapters: {
        // Declaring webhook ingress makes the gateway open the webhook listener.
        line: Object.assign(
          () =>
            assert.fail(
              'Startup should check listener conflicts before attaching adapters',
            ),
          { requires: ['webhook'] as const },
        ),
      },
    },
  ]);
  const deps: SetupDependencies = {
    runCommand: async () => ok,
    findProgram: present,
  };
  const logs = t.mock.method(console, 'log', () => {});
  const reports = () =>
    JSON.parse(String(logs.mock.calls.at(-1)?.arguments[0])) as {
      detail: string;
      id: string;
      status: string;
    }[];
  const collision = /127\.0\.0\.1:8789.*web\.listen.*ingress\.webhookListen/;

  assert.equal(await main(['doctor', workspace, '--json'], registry, deps), 1);
  const conflicts = reports().filter(({ id }) => id === 'listener-conflict');
  assert.deepEqual(
    conflicts.map(({ status }) => status),
    ['fail'],
  );
  assert.match(conflicts[0]!.detail, collision);
  await assert.rejects(main(['start', workspace], registry, deps), (error) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, collision);
    return true;
  });

  await writeFile(
    join(workspace, 'tsugimori.json'),
    JSON.stringify({
      ...config,
      web: { ...config.web, enabled: false },
      platforms: [
        config.platforms[0],
        config.platforms[1],
        { id: 'line-ipv6', kind: 'line' },
      ],
    }),
  );
  assert.equal(await main(['doctor', workspace, '--json'], registry, deps), 0);
  assert.ok(reports().every(({ status }) => status !== 'fail'));
  await writeFile(
    join(workspace, 'tsugimori.json'),
    JSON.stringify({ ...config, web: { listen: '127.0.0.1:8788' } }),
  );
  assert.equal(await main(['doctor', workspace, '--json'], registry, deps), 1);
  assert.match(
    reports().find(({ id }) => id === 'listener-conflict')!.detail,
    /127\.0\.0\.1:8788.*web\.listen.*ingress\.listen/,
  );
  await writeFile(
    join(workspace, 'tsugimori.json'),
    JSON.stringify({
      ...config,
      web: { enabled: false },
      ingress: { ...config.ingress, listen: '127.0.0.1:8789' },
    }),
  );
  assert.equal(await main(['doctor', workspace, '--json'], registry, deps), 1);
  assert.match(
    reports().find(({ id }) => id === 'listener-conflict')!.detail,
    /127\.0\.0\.1:8789.*ingress\.listen.*ingress\.webhookListen/,
  );
});

test('doctor reports webhook ingress and the LINE endpoint check', async (t) => {
  const workspace = await fixture(t, {
    platforms: [
      {
        id: 'line-main',
        kind: 'line',
        secretEnv: 'TEST_LINE_SECRET',
        tokenEnv: 'TEST_LINE_TOKEN',
      },
    ],
  });
  await namedCredentialStore(workspace, 'platform', 'line-main').save({
    TEST_LINE_SECRET: 'fake-channel-secret',
    TEST_LINE_TOKEN: 'fake-channel-token',
  });
  const registry = new PluginRegistry([line]);
  const deps: SetupDependencies = {
    runCommand: async () => ok,
    findProgram: present,
    fetch: async (url) => {
      assert.equal(String(url), 'https://api.line.me/v2/bot/info');
      return Response.json({
        userId: 'U' + '1'.repeat(32),
        basicId: '@test',
        displayName: 'Test Bot',
      });
    },
  };
  const logs = t.mock.method(console, 'log', () => {});
  assert.equal(await main(['doctor', workspace, '--json'], registry, deps), 1);
  const output = JSON.parse(String(logs.mock.calls.at(-1)?.arguments[0]));
  assert.equal(
    output.find(({ id }: { id: string }) => id === 'ingress-webhook-probe')
      ?.status,
    'info',
  );
  assert.equal(
    output.find(({ id }: { id: string }) => id === 'line-webhook')?.status,
    'fail',
  );
});
test('terminal setup saves the Bitwarden CLI version and preserves plugin options', async (t) => {
  const options = { server: 'https://vault.bitwarden.eu' };
  const workspace = await fixture(t, { plugins: { bitwarden: options } });
  const install = t.mock.fn(async () => '2026.11.0');
  const registry = new PluginRegistry([{ ...bitwarden, install }]);
  t.mock.method(console, 'log', () => {});
  assert.equal(
    await main(['setup', workspace], registry, {
      runCommand: async () => ok,
      findProgram: present,
    }),
    0,
  );
  assert.deepEqual((await loadSettings(workspace, registry)).plugins, {
    bitwarden: { ...options, version: '2026.11.0' },
  });
  assert.equal(install.mock.callCount(), 1);
});

test('setup prints package installs, verifies Codex archives and bumps pins only on upgrade', async (t) => {
  const workspace = await fixture(t, {
    agentWeb: { fetch: false },
    exec: {},
    agents: [
      { id: 'bot', kind: 'codex', version: '1.2.3' },
      { id: 'off', kind: 'codex', enabled: false },
    ],
  });
  const logs = t.mock.method(console, 'log', () => {});
  const commands: string[][] = [];
  const registry = new PluginRegistry([codex]);
  const base = {
    platform: 'linux' as const,
    arch: 'x64',
    runCommand: cliRunner(commands),
    findProgram: present,
  };
  const runtime = join(workspace, '..', 'runtime', 'codex');
  const previous = join(runtime, '1.2.3');
  await mkdir(previous, { recursive: true });
  await writeFile(join(previous, 'codex'), 'old single-binary install');
  const initial = releases('1.2.3');
  assert.equal(await main(['doctor', workspace, '--json'], undefined, base), 1);
  const reports = JSON.parse(String(logs.mock.calls.at(-1)?.arguments[0]));
  const cli = reports.find((item: { id: string }) => item.id === 'codex-cli');
  assert.equal(cli?.status, 'fail');
  assert.equal(cli?.fix.hint, 'Run tsugimori setup --upgrade');
  const setupLogIndex = logs.mock.callCount();
  assert.equal(
    await main(['setup', workspace], undefined, {
      ...base,
      fetch: initial.fetch,
    }),
    0,
  );
  assert.match(
    String(logs.mock.calls[setupLogIndex]?.arguments[0]),
    /apt-get install -y git bubblewrap$/,
  );
  assert.equal(
    commands.some((argv) => argv.includes('install')),
    false,
  );
  assert.match(initial.requested[0]!, /tags\/rust-v1\.2\.3$/);
  assert.deepEqual(await readdir(runtime), ['1.2.3']);
  assert.deepEqual((await readdir(previous)).sort(), [
    'bin',
    'codex-package.json',
    'codex-path',
    'codex-resources',
  ]);
  assert.equal(
    await readFile(join(previous, 'bin', 'codex-code-mode-host'), 'utf8'),
    'fake helper',
  );
  assert.equal(
    await readFile(join(previous, 'codex-resources', 'bwrap'), 'utf8'),
    'fake sandbox',
  );
  assert.equal(
    (await loadSettings(workspace, registry)).agents[0]?.version,
    '1.2.3',
  );
  const corrupted = releases('1.2.4', 'b'.repeat(64));
  assert.equal(
    await main(['setup', workspace, '--upgrade'], undefined, {
      ...base,
      fetch: corrupted.fetch,
    }),
    1,
  );
  assert.deepEqual(
    commands.filter(([bin]) => bin === 'tar').map(([, flag]) => flag),
    ['-tzf', '-xzf'],
  );
  assert.deepEqual(await readdir(runtime), ['1.2.3']);
  assert.equal(
    (await loadSettings(workspace, registry)).agents[0]?.version,
    '1.2.3',
  );
  const upgrade = releases('1.2.4');
  assert.equal(
    await main(['setup', workspace, '--yes', '--upgrade'], undefined, {
      ...base,
      fetch: upgrade.fetch,
      runCommand: cliRunner(commands, { version: '1.2.4' }),
    }),
    0,
  );
  assert.match(upgrade.requested[0]!, /latest$/);
  assert.equal(commands.filter((argv) => argv.includes('install')).length, 1);
  assert.equal(
    (await loadSettings(workspace, registry)).agents[0]?.version,
    '1.2.4',
  );
  assert.equal(
    (await loadSettings(workspace, registry)).agents[1]?.version,
    undefined,
  );
});

test('managed Codex setup rejects unsafe archive members and invalid manifests', async (t) => {
  for (const { options, message, tarFlags } of [
    {
      options: { listing: '/absolute' },
      message: /unsafe member path/,
      tarFlags: ['-tzf'],
    },
    {
      options: { listing: 'subdir/../file' },
      message: /unsafe member path/,
      tarFlags: ['-tzf'],
    },
    {
      options: { manifest: { entrypoint: 'bin/../codex' } },
      message: /invalid layout, version, or entrypoint/,
      tarFlags: ['-tzf', '-xzf'],
    },
    {
      options: { manifest: { layoutVersion: 2 } },
      message: /invalid layout, version, or entrypoint/,
      tarFlags: ['-tzf', '-xzf'],
    },
    {
      options: { manifest: { version: '3.2.1' } },
      message: /invalid layout, version, or entrypoint/,
      tarFlags: ['-tzf', '-xzf'],
    },
  ]) {
    const workspace = await fixture(t, {
      agentWeb: { fetch: false },
      agents: [{ id: 'bot', kind: 'codex', version: '1.2.3' }],
    });
    const logs = t.mock.method(console, 'log', () => {});
    const commands: string[][] = [];
    const runtime = join(workspace, '..', 'runtime', 'codex');
    const previous = join(runtime, '1.2.3');
    await mkdir(previous, { recursive: true });
    await writeFile(join(previous, 'codex'), 'old single-binary install');
    assert.equal(
      await main(['setup', workspace], undefined, {
        arch: 'x64',
        platform: 'linux',
        fetch: releases('1.2.3').fetch,
        runCommand: cliRunner(commands, options),
      }),
      1,
    );
    assert.match(String(logs.mock.calls.at(-1)?.arguments[0]), message);
    logs.mock.restore();
    assert.deepEqual(
      commands.filter(([bin]) => bin === 'tar').map(([, flag]) => flag),
      tarFlags,
    );
    assert.deepEqual(await readdir(runtime), ['1.2.3']);
    assert.deepEqual(await readdir(previous), ['codex']);
  }
});

test('managed Codex setup selects the Windows package and reports when it is missing', async (t) => {
  const workspace = await fixture(t, {
    agentWeb: { fetch: false },
    agents: [{ id: 'bot', kind: 'codex' }],
  });
  const logs = t.mock.method(console, 'log', () => {});
  const commands: string[][] = [];
  const archiveName = 'codex-package-x86_64-pc-windows-msvc.tar.gz';
  const base = {
    arch: 'x64',
    platform: 'win32' as const,
    runCommand: cliRunner(commands, {
      archiveName,
      entrypoint: 'bin/codex.exe',
    }),
  };
  const legacyOnly = releases(
    '1.2.3',
    undefined,
    'codex-x86_64-pc-windows-msvc.exe.tar.gz',
  );
  assert.equal(
    await main(['setup', workspace], undefined, {
      ...base,
      fetch: legacyOnly.fetch,
    }),
    1,
  );
  assert.match(
    String(logs.mock.calls.at(-1)?.arguments[0]),
    /no managed package archive for x86_64-pc-windows-msvc/,
  );
  assert.equal(legacyOnly.requested.length, 1);
  const release = releases('1.2.3', undefined, archiveName);
  assert.equal(
    await main(['setup', workspace], undefined, {
      ...base,
      fetch: release.fetch,
    }),
    0,
  );
  assert.equal(basename(release.requested.at(-1)!), archiveName);
  assert.deepEqual(
    (
      await readdir(join(workspace, '..', 'runtime', 'codex', '1.2.3', 'bin'))
    ).sort(),
    ['codex-code-mode-host.exe', 'codex.exe'],
  );
});

const codexLoginFixture = JSON.stringify({
  tokens: { access_token: 'private login fixture' },
});

test('Codex add and /login confirm the device-login account before testing it at the fixed path', async (t) => {
  const workspace = await fixture(t);
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  const registry = new PluginRegistry([codex]);
  const repo = releases('1.2.3');
  const commands: string[][] = [];
  const seen: string[] = [];
  let tested = 0;
  const entrypoint = 'alternate/codex-entry';
  const runner = cliRunner(commands, { entrypoint });
  const home = join(workspace, 'agents', 'codex-1', 'home');
  const setup = new GuidedSetup({
    registry,
    workspace,
    store,
    platform: 'linux',
    arch: 'x64',
    fetch: repo.fetch,
    testAgent: async () => {
      tested++;
    },
    async runCommand(args, options) {
      const [bin, command, subcommand] = args;
      if (bin === 'tar') return runner(args, options);
      assert.equal(
        bin,
        join(workspace, '..', 'runtime', 'codex', '1.2.3', entrypoint),
      );
      const commandHome = options?.env?.CODEX_HOME;
      assert.ok(commandHome);
      assert.ok(commandHome === home || dirname(commandHome) === home);
      if (command === 'logout') return ok;
      if (command === '--version') return { ...ok, stdout: 'codex-cli 1.2.3' };
      if (command === 'login' && subcommand === 'status') return ok;
      const io = { close() {}, write() {} };
      const onLine = options?.onLine;
      assert.ok(onLine);
      if (command === 'login') {
        assert.notEqual(commandHome, home);
        await writeFile(join(commandHome, 'auth.json'), codexLoginFixture, {
          mode: 0o600,
        });
        await onLine('https://auth.openai.com/codex/device', io);
        await onLine('ABCD-EFGH', io);
        await onLine('unrelated output never relayed', io);
      } else {
        assert.equal(command, 'app-server');
        await onLine(JSON.stringify({ id: 1, result: {} }), io);
        await onLine(
          JSON.stringify({
            id: 2,
            result: {
              account: { type: 'chatgpt', email: 'test@example.test' },
            },
          }),
          io,
        );
      }
      return ok;
    },
  });
  const answers = ['no', 'yes', 'yes'];
  const io = {
    signal: AbortSignal.timeout(10_000),
    show: async (text: string, options?: { code?: string }) => {
      seen.push(options?.code ? `${text} ${options.code}` : text);
    },
    prompt: async ({ text }: { text: string }) => {
      assert.match(text, /test@example\.test/);
      return answers.shift()!;
    },
  };
  const request = {
    mode: 'add',
    category: 'agent',
    kind: 'codex',
    id: 'codex-1',
  } as const;
  await assert.rejects(setup.run(request, io), /not confirmed/);
  assert.match(
    seen[0] ?? '',
    /1\. Install the pinned Codex CLI · Runs automatically\n2\. Sign in to Codex .*confirm the account \(yes\/no\)\n3\. Run a Codex test turn · Runs automatically/,
  );
  assert.deepEqual((await loadSettings(workspace, registry)).agents, []);
  const resumed = seen.length;
  await setup.run(request, io);
  assert.match(seen[resumed] ?? '', /^Setup plan\n2\. Sign in to Codex/);
  assert.doesNotMatch(seen[resumed] ?? '', /Install the pinned Codex CLI/);
  assert.equal(
    (await loadSettings(workspace, registry)).agents[0]?.version,
    '1.2.3',
  );
  assert.ok(seen.some((text) => text.includes('ABCD-EFGH')));
  assert.ok(seen.every((text) => !text.includes('unrelated output')));
  assert.deepEqual(
    commands.filter(([bin]) => bin === 'tar').map(([, flag]) => flag),
    ['-tzf', '-xzf'],
  );
  assert.equal(tested, 1);
  const login = seen.length;
  await setup.run({ mode: 'login', id: 'codex-1' }, io);
  assert.match(seen[login] ?? '', /^Setup plan\n1\. Sign in to Codex/);
  assert.match(seen[login] ?? '', /test turn/);
  assert.equal(tested, 2);
  assert.equal(
    (await loadSettings(workspace, registry)).agents[0]?.enabled,
    true,
  );
});

test('delegated Codex add keeps a fresh CLI and device login staged until the checks pass', async (t) => {
  const workspace = await fixture(t);
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  const registry = new PluginRegistry([codex]);
  const runTar = cliRunner([]);
  const runtime = join(workspace, '..', 'runtime', 'codex');
  const home = join(workspace, 'agents', 'trial', 'home');
  const fixed = join(home, 'auth.json');
  const email = 'delegated@example.test';
  let tested = 0;
  let stagedHome: string | undefined;
  const setup = new GuidedSetup({
    registry,
    workspace,
    store,
    platform: 'linux',
    arch: 'x64',
    fetch: releases('1.2.3').fetch,
    async runCommand(args, options) {
      const [bin, verb, action] = args;
      if (bin === 'tar') return runTar(args, options);
      assert.ok(bin.startsWith(join(runtime, '.1.2.3.install-')));
      if (verb === '--version') return { ...ok, stdout: 'codex-cli 1.2.3' };
      if (verb === 'login' && action === '--device-auth') {
        stagedHome = options?.env?.CODEX_HOME;
        assert.ok(stagedHome && dirname(stagedHome) === home);
        await writeFile(join(stagedHome, 'auth.json'), codexLoginFixture, {
          mode: 0o600,
        });
      }
      if (verb === 'app-server')
        await options?.onLine?.(
          JSON.stringify({
            id: 2,
            result: { account: { type: 'chatgpt', email } },
          }),
          { close() {}, write() {} },
        );
      return ok;
    },
    async testAgent(entry) {
      assert.equal(entry.options?.codexHome, undefined);
      assert.equal(typeof entry.options?.command, 'string');
      assert.ok((await readFile(fixed, 'utf8')) === codexLoginFixture);
      tested++;
    },
  });
  const request = {
    mode: 'add',
    category: 'agent',
    kind: 'codex',
    id: 'trial',
  } as const;
  const io = {
    delegated: true,
    signal: AbortSignal.timeout(5_000),
    show: async () => {},
    prompt: async () => assert.fail('delegated setup skips the confirmation'),
  };
  await setup.run(request, io);
  assert.equal(tested, 1);
  assert.deepEqual(await readdir(runtime), ['1.2.3']);
  assert.ok((await readFile(fixed, 'utf8')) === codexLoginFixture);
  assert.deepEqual(await readdir(home), ['auth.json']);
  const [agent] = (await loadSettings(workspace, registry)).agents;
  assert.equal(agent?.version, '1.2.3');
  assert.equal(agent?.options?.command, undefined);
});

test('Claude uses the SDK binary and keeps setup-token auth out of the config and progress', async (t) => {
  const workspace = await fixture(t);
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  const registry = new PluginRegistry([claude]);
  const rejected = 'sk-ant-oat01-synthetic-rejected-example';
  const token = 'sk-ant-oat01-test-test-test-test-test-tests';
  const home = join(workspace, 'agents', 'claude-1', 'home');
  const prompts: boolean[] = [];
  const progress: string[] = [];
  let tested = 0;
  const setup = new GuidedSetup({
    registry,
    workspace,
    store,
    testAgent: async (_entry, ctx) => {
      await assert.rejects(readFile(join(workspace, '.env')), {
        code: 'ENOENT',
      });
      const key = (await loadSettings(workspace, registry)).agents[0]?.options
        ?.tokenEnv;
      assert.equal(key, undefined);
      const actual = ctx.credential('CLAUDE_CODE_OAUTH_TOKEN_636C617564652D31');
      assert.ok(actual === (tested === 0 ? rejected : token));
      if (++tested === 1) throw new Error('test turn rejected the token');
    },
    async runCommand([cli, subcommand, action, flag], options) {
      assert.match(cli, /claude-agent-sdk-[^/]+\/claude(?:\.exe)?$/);
      if (subcommand === '--help')
        return { ...ok, stdout: '--autocompact <auto|tokens>' };
      assert.equal(subcommand, 'auth');
      assert.equal(action, 'status');
      assert.equal(flag, '--json');
      const commandHome = options?.env?.CLAUDE_CONFIG_DIR;
      assert.ok(commandHome);
      assert.equal(commandHome, home);
      assert.ok(
        options?.env?.CLAUDE_CODE_OAUTH_TOKEN ===
          (tested === 0 ? rejected : token),
      );
      return { ...ok, stdout: '{"loggedIn":true}' };
    },
  });
  const run = () =>
    setup.run(
      { mode: 'add', category: 'agent', id: 'claude-1', kind: 'claude-sdk' },
      {
        signal: AbortSignal.timeout(5_000),
        show: async (text) => {
          progress.push(text);
        },
        prompt: async ({ secret, text }) => {
          prompts.push(Boolean(secret));
          return secret
            ? tested === 0
              ? rejected
              : token
            : text.includes('Claude accepted')
              ? 'yes'
              : 'token';
        },
      },
    );
  await assert.rejects(run(), /test turn rejected/);
  assert.deepEqual((await loadSettings(workspace, registry)).agents, []);
  await run();
  assert.deepEqual(prompts, [false, true, false, false, true, false]);
  assert.equal(tested, 2);
  assert.ok(
    !JSON.stringify(await loadSettings(workspace, registry)).includes(token),
  );
  assert.ok(!progress.join('\n').includes(token));
  assert.ok(!progress.join('\n').includes(rejected));
});

test('Claude browser login relays the vendor URL, handles a partial code prompt and confirms identity', async (t) => {
  const workspace = await fixture(t);
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  const registry = new PluginRegistry([claude]);
  const progress: string[] = [];
  const code = 'example-one-time#expected-state';
  const signIn =
    'https://claude.com/cai/oauth/authorize?code=true&state=random&code_challenge=example';
  const prompts: { secret?: boolean; text: string }[] = [];
  let written = '';
  let tested = 0;
  const setup = new GuidedSetup({
    registry,
    workspace,
    store,
    testAgent: async () => {
      tested++;
    },
    async runCommand([, verb, action], options) {
      if (verb === '--help')
        return { ...ok, stdout: '--autocompact <auto|tokens>' };
      assert.equal(verb, 'auth');
      if (action === 'status')
        return {
          ...ok,
          stdout: '{"loggedIn":true,"email":"owner@example.test"}',
        };
      assert.equal(action, 'login');
      const home = options?.env?.CLAUDE_CONFIG_DIR;
      assert.ok(home);
      await writeFile(
        join(home, '.credentials.json'),
        JSON.stringify({
          claudeAiOauth: { accessToken: 'fake browser credential' },
        }),
        { mode: 0o600 },
      );

      const onChunk = options?.onChunk;
      assert.ok(onChunk);
      const io = {
        close() {},
        write(text: string) {
          written += text;
        },
      };
      await onChunk(
        'Opening ' +
          signIn.replace('code=true', 'code=ignored-callback-secret') +
          '\n',
        io,
      );
      await onChunk('Opening ' + signIn.slice(0, 45), io);
      await onChunk(signIn.slice(45) + '\nPaste code ', io);
      await onChunk('here > ', io);
      return ok;
    },
  });
  const run = (
    mode: 'add' | 'login',
    confirm: string,
    cancel?: AbortController,
  ) => {
    prompts.length = 0;
    return setup.run(
      mode === 'add'
        ? { mode, category: 'agent', id: 'claude', kind: 'claude-sdk' }
        : { mode, id: 'claude' },
      {
        signal: AbortSignal.timeout(5_000),
        cancelSignal: cancel?.signal,
        show: async (text) => {
          progress.push(text);
        },
        prompt: async (question) => {
          prompts.push(question);
          if (prompts.length === 3) cancel?.abort();
          return prompts.length === 1
            ? 'login'
            : question.secret
              ? code
              : confirm;
        },
      },
    );
  };
  await assert.rejects(run('add', 'no'), /not confirmed/);
  assert.equal(tested, 0);
  await run('add', 'yes');
  await assert.rejects(
    run('login', 'yes', new AbortController()),
    /No credentials or configuration were saved/,
  );
  assert.equal(
    (await loadSettings(workspace, registry)).agents[0]?.enabled,
    true,
  );
  await run('login', 'yes');
  assert.notEqual(
    (await loadSettings(workspace, registry)).agents[0]?.enabled,
    false,
  );
  assert.equal(tested, 2);
  assert.equal(written, (code + '\n').repeat(4));
  assert.match(prompts[1]?.text ?? '', /^\(1\/2\) [^·]* · Question 2 of 3:/);
  assert.match(
    prompts[2]?.text ?? '',
    /^\(1\/2\) [^·]* · Question 3 of 3: .*owner@example\.test/,
  );
  assert.ok(progress.some((text) => text.includes(signIn)));
  assert.ok(!progress.join('\n').includes(code));
  assert.ok(!progress.join('\n').includes('ignored-callback-secret'));
});

for (const kind of ['codex', 'claude-sdk'] as const) {
  test(`${kind} /login stages browser credentials for owner and operator attempts`, async (t) => {
    const usesCodex = kind === 'codex';
    const initial = {
      id: kind,
      kind,
      options: usesCodex
        ? { command: 'fake-codex' }
        : { tokenEnv: null, apiKeyEnv: null },
    };
    const configuration = JSON.stringify({ agents: [initial] });
    const workspace = await fixture(t, { agents: [initial] });
    const path = join(workspace, 'tsugimori.json');
    const home = join(workspace, 'agents', kind, 'home');
    await mkdir(home, { recursive: true, mode: 0o700 });
    const authFile = usesCodex ? 'auth.json' : '.credentials.json';
    const credentials = (directory: string) => join(directory, authFile);
    const old = 'old@example.test';
    const next = 'next@example.test';
    const payload = (account: string) =>
      JSON.stringify(
        usesCodex
          ? { tokens: { access_token: 'synthetic', account } }
          : { claudeAiOauth: { accessToken: 'synthetic', account } },
      );
    const getAccount = async (directory: string) => {
      const data = JSON.parse(await readFile(credentials(directory), 'utf8'));
      return (data.tokens ?? data.claudeAiOauth).account;
    };
    const settings = usesCodex ? 'config.toml' : 'settings.json';
    const unrelated = join(home, 'secrets');
    const metadata = (directory: string) => join(directory, '.claude.json');
    const metadataAccount = async () =>
      JSON.parse(await readFile(metadata(home), 'utf8')).oauthAccount.email;
    if (!usesCodex)
      await writeFile(
        metadata(home),
        JSON.stringify({ oauthAccount: { email: old }, kept: true }),
        { mode: 0o600 },
      );
    await writeFile(credentials(home), payload(old), { mode: 0o600 });
    await writeFile(join(home, settings), 'fake existing settings');
    await writeFile(unrelated, 'fake unrelated data');

    const registry = new PluginRegistry([usesCodex ? codex : claude]);
    const store = new SqliteStore(':memory:');
    t.after(() => store.close());
    let failSignIn = false;
    let failTest = false;
    let confirmations = 0;
    const setup = new GuidedSetup({
      workspace,
      registry,
      store,
      async testAgent(entry) {
        assert.equal(
          entry.options?.[usesCodex ? 'codexHome' : 'claudeHome'],
          undefined,
        );
        assert.equal(await getAccount(home), next);
        if (!usesCodex) assert.equal(await metadataAccount(), next);
        assert.ok(
          (await readdir(home)).some((name) => name.endsWith('.previous')),
        );
        assert.equal(await readFile(path, 'utf8'), configuration);
        if (failTest) throw new Error('fake test turn failed');
      },
      async runCommand([, verb, action], options) {
        const directory =
          options?.env?.[usesCodex ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR'];
        assert.ok(directory);
        if (verb === '--version' || verb === '--help') return ok;
        if (verb === 'logout' || (verb === 'auth' && action === 'logout'))
          return ok;
        const staged = directory !== home;
        const signingIn = usesCodex
          ? verb === 'login' && action === '--device-auth'
          : verb === 'auth' && action === 'login';
        if (signingIn) {
          assert.ok(staged);
          assert.equal(dirname(directory), home);
          assert.equal((await stat(directory)).mode & 0o777, 0o700);
          assert.equal(
            await readFile(join(directory, settings), 'utf8'),
            'fake existing settings',
          );
          await assert.rejects(readFile(credentials(directory)), {
            code: 'ENOENT',
          });
          await writeFile(credentials(directory), payload(next), {
            mode: 0o600,
          });
          if (!usesCodex) {
            await writeFile(
              metadata(directory),
              JSON.stringify({ oauthAccount: { email: next } }),
              { mode: 0o600 },
            );
            assert.equal(
              options?.env?.CLAUDE_SECURESTORAGE_CONFIG_DIR,
              directory,
            );
            const io = {
              close() {},
              write(input: string) {
                assert.equal(input, 'fake-code-with-state\n');
              },
            };
            await options?.onChunk?.(
              'https://claude.com/cai/oauth/authorize?code=true&state=fake\nPaste code here > ',
              io,
            );
          }
          return failSignIn ? missing : ok;
        }
        const email = await getAccount(directory);
        if (verb === 'app-server')
          await options?.onLine?.(
            JSON.stringify({
              id: 2,
              result: { account: email ? { type: 'chatgpt', email } : null },
            }),
            { close() {}, write() {} },
          );
        return {
          ...ok,
          stdout: JSON.stringify({ loggedIn: Boolean(email), email }),
        };
      },
    });
    const request = { mode: 'login', id: kind } as const;
    const attempt = ({
      answer = 'yes',
      cancel,
      delegated,
      failActivation,
    }: {
      answer?: string;
      cancel?: AbortController;
      delegated?: boolean;
      failActivation?: boolean;
    } = {}) =>
      setup.run(request, {
        delegated,
        cancelSignal: cancel?.signal,
        signal: AbortSignal.timeout(5_000),
        show: async () => {},
        async prompt({ secret, text }) {
          if (secret) return 'fake-code-with-state';
          if (text.includes('Reply login')) return 'login';
          confirmations++;
          assert.match(text, new RegExp(next.replace('.', '\.')));
          assert.match(text, /Switch .* from old@example\.test/);
          assert.equal(await getAccount(home), old);
          assert.equal(await readFile(path, 'utf8'), configuration);
          cancel?.abort();
          return answer;
        },
        async activateLogin(_target, signal, write) {
          await write();
          if (!signal) {
            assert.equal(await getAccount(home), old);
            return;
          }
          assert.equal(await getAccount(home), next);
          if (failActivation) throw new Error('fake activation failed');
        },
      });
    const oldLogin = async () => {
      assert.deepEqual(
        (await readdir(home)).sort(),
        [
          authFile,
          settings,
          'secrets',
          ...(!usesCodex ? ['.claude.json'] : []),
        ].sort(),
      );
      assert.equal(await getAccount(home), old);
      if (!usesCodex) assert.equal(await metadataAccount(), old);
      assert.equal(await readFile(path, 'utf8'), configuration);
    };

    await assert.rejects(attempt({ answer: 'no' }), /not confirmed/);
    await oldLogin();
    await assert.rejects(
      attempt({ cancel: new AbortController() }),
      /Setup cancelled/,
    );
    await oldLogin();
    failSignIn = true;
    await assert.rejects(
      attempt(),
      /sign-in could not complete|device login did not complete/,
    );
    failSignIn = false;
    await oldLogin();
    failTest = true;
    await assert.rejects(attempt(), /fake test turn failed/);
    failTest = false;
    await oldLogin();
    await assert.rejects(
      attempt({ failActivation: true }),
      /fake activation failed/,
    );
    await oldLogin();

    const beforeDelegation = confirmations;
    await attempt({ delegated: true });
    assert.equal(confirmations, beforeDelegation);
    assert.equal(await getAccount(home), next);
    if (!usesCodex) {
      assert.equal(await metadataAccount(), next);
      assert.equal(
        JSON.parse(await readFile(metadata(home), 'utf8')).kept,
        true,
      );
    }
    assert.equal((await stat(credentials(home))).mode & 0o777, 0o600);
    assert.deepEqual(
      (await readdir(home)).sort(),
      [
        authFile,
        settings,
        'secrets',
        ...(!usesCodex ? ['.claude.json'] : []),
      ].sort(),
    );
    assert.equal(
      await readFile(join(home, settings), 'utf8'),
      'fake existing settings',
    );
    assert.equal(await readFile(unrelated, 'utf8'), 'fake unrelated data');
    assert.equal(await readFile(path, 'utf8'), configuration);
  });
}

for (const method of ['token', 'api-key'] as const) {
  test(`Claude /login rolls back the existing ${method} if the replacement fails its test turn`, async (t) => {
    const id = 'claude';
    const usingKey = method === 'api-key';
    const environmentKey = usingKey
      ? 'ANTHROPIC_API_KEY'
      : 'CLAUDE_CODE_OAUTH_TOKEN';
    const key = environmentKey + '_636C61756465';
    const prefix = usingKey ? 'sk-ant-api-' : 'sk-ant-oat-';
    const workspace = await fixture(t, {
      agents: [
        {
          id,
          kind: 'claude-sdk',
          options: {
            apiKeyEnv: usingKey ? key : null,
            tokenEnv: usingKey ? null : key,
          },
        },
      ],
    });
    const credentials = namedCredentialStore(workspace, 'agent', id);
    const old = prefix + 'old-fake-setup-token-fixture';
    const next = prefix + 'replacement-fake-setup-token-fixture';
    await credentials.save({ [key]: old });
    const previous = await credentials.readVersion();
    const store = new SqliteStore(':memory:');
    t.after(() => store.close());
    let failTest = true;
    const setup = new GuidedSetup({
      workspace,
      store,
      registry: new PluginRegistry([claude]),
      async fetch(input, init) {
        assert.equal(
          String(input),
          'https://api.anthropic.com/v1/messages/count_tokens',
        );
        assert.ok(new Headers(init?.headers).get('x-api-key') === next);
        return new Response('{}', { status: 200 });
      },
      async testAgent(_entry, ctx) {
        assert.ok(ctx.credential(key) === next);
        assert.ok((await credentials.read())?.[key] === next);
        if (failTest) throw new Error('fake token test turn failed');
      },
      async runCommand([, verb], options) {
        if (verb === '--help') return ok;
        assert.ok(options?.env?.[environmentKey] === next);
        return { ...ok, stdout: '{"loggedIn":true}' };
      },
    });
    const request = { mode: 'login', id } as const;
    const login = (answer: string, delegated = false) =>
      setup.run(request, {
        delegated,
        signal: AbortSignal.timeout(5_000),
        show: async () => {},
        async prompt({ secret, text }) {
          assert.ok(
            (await credentials.readVersion())?.version === previous?.version,
          );
          if (secret) return next;
          const confirm = /Claude accepted|Confirm using/.test(text);
          if (delegated) assert.equal(confirm, false);
          return confirm ? answer : method;
        },
      });
    await assert.rejects(login('no'), /not confirmed/);
    assert.ok((await credentials.readVersion())?.version === previous?.version);
    await assert.rejects(login('yes', true), /fake token test turn failed/);
    assert.ok((await credentials.readVersion())?.version === previous?.version);
    failTest = false;
    await login('yes', true);
    assert.ok((await credentials.read())?.[key] === next);
    await assert.rejects(readFile(join(workspace, '.env')), { code: 'ENOENT' });
  });
}

async function apiKeySetup(
  t: TestContext,
  responses: (Error | { body?: string; status: number })[],
  answers: string[],
  agent: Record<string, unknown> = {},
) {
  const id = 'claude';
  const workspace = await fixture(t, {
    locale: 'en',
    agents: [{ id, kind: 'claude-sdk', ...agent }],
  });
  const models: string[] = [];
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  const probes: (null | string)[] = [];
  const prompts: string[] = [];
  const tested: unknown[] = [];
  const logs: { attrs?: Record<string, unknown>; event: string }[] = [];
  let key = '';
  const setup = new GuidedSetup({
    workspace,
    store,
    log: (entry) => logs.push(entry),
    registry: new PluginRegistry([claude]),
    async fetch(input, init) {
      assert.equal(
        String(input),
        'https://api.anthropic.com/v1/messages/count_tokens',
      );
      const headers = new Headers(init?.headers);
      assert.ok(headers.get('x-api-key') === key);
      probes.push(headers.get('anthropic-workspace-id'));
      models.push((JSON.parse(String(init?.body)) as { model: string }).model);
      const next = responses.shift();
      if (!next) throw new Error('unexpected probe');
      if (next instanceof Error) throw next;
      return new Response(next.body ?? '{}', { status: next.status });
    },
    async testAgent(entry) {
      tested.push(entry.options?.workspaceId);
    },
    async runCommand([, verb]) {
      if (verb === '--help') return ok;
      throw new Error('claude auth status is not an API key check');
    },
  });
  const run = (value: string) => {
    key = value;
    return setup.run(
      { mode: 'login', id },
      {
        signal: AbortSignal.timeout(5_000),
        show: async () => {},
        async prompt({ secret, text }) {
          prompts.push(text);
          if (secret) return value;
          if (/Reply login to sign in/.test(text)) return 'api-key';
          if (/Confirm using/.test(text)) return 'yes';
          const answer = answers.shift();
          if (answer === undefined) throw new Error(`no answer for ${text}`);
          return answer;
        },
      },
    );
  };
  const saved = async () => ({
    credentials: await namedCredentialStore(workspace, 'agent', id).read(),
    options: (
      JSON.parse(await readFile(join(workspace, 'tsugimori.json'), 'utf8')) as {
        agents: { options?: Record<string, unknown> }[];
      }
    ).agents[0]?.options,
  });
  const checks = () => logs.filter(({ event }) => event === 'claude.key_check');
  return { checks, logs, models, probes, prompts, run, saved, tested };
}

const fakeAnthropicKey = (prefix: string) =>
  `sk-ant-${prefix}-${'f'.repeat(30)}`;
const workspaceMissing = JSON.stringify({
  type: 'error',
  error: {
    type: 'invalid_request_error',
    message:
      'This API key is not scoped to a workspace, so this request must include the anthropic-workspace-id header with the ID of the workspace to use.',
  },
});

for (const prefix of ['api03', 'usr01', 'xyz01'])
  test(`Claude api-key setup verifies an sk-ant-${prefix} key without asking for a workspace`, async (t) => {
    const f = await apiKeySetup(t, [{ status: 200 }], []);
    const key = fakeAnthropicKey(prefix);
    await f.run(key);
    assert.deepEqual(f.probes, [null]);
    // No configured model: the check counts tokens for claude-opus-5-5.
    assert.deepEqual(f.models, ['claude-opus-5-5']);
    assert.ok(!f.prompts.some((text) => /workspace/i.test(text)));
    const { credentials, options } = await f.saved();
    assert.ok(Object.values(credentials ?? {}).includes(key));
    assert.equal(options?.workspaceId, undefined);
    assert.deepEqual(f.tested, [undefined]);
  });

test('Claude api-key setup asks an organization-wide key for its workspace until one works', async (t) => {
  const f = await apiKeySetup(
    t,
    [
      { status: 400, body: workspaceMissing },
      {
        status: 404,
        body: JSON.stringify({
          type: 'error',
          error: {
            type: 'not_found_error',
            message: 'Workspace 42 not found.',
          },
        }),
      },
      { status: 200 },
    ],
    ['not-a-workspace', 'wrkspc_other', 'wrkspc_fake01'],
  );
  const key = fakeAnthropicKey('usr01');
  await f.run(key);
  assert.deepEqual(f.probes, [null, 'wrkspc_other', 'wrkspc_fake01']);
  const asked = f.prompts.filter((text) => /workspace/i.test(text));
  assert.equal(asked.length, 3);
  assert.match(asked[0] ?? '', /covers the whole organization.*wrkspc_/);
  assert.match(asked[1] ?? '', /starts with wrkspc_/);
  assert.match(
    asked[2] ?? '',
    /cannot access that workspace[\s\S]*Workspace 42 not found/,
  );
  const { credentials, options } = await f.saved();
  assert.ok(Object.values(credentials ?? {}).includes(key));
  assert.equal(options?.workspaceId, 'wrkspc_fake01');
  assert.deepEqual(f.tested, ['wrkspc_fake01']);
});

test('Claude api-key setup refuses a key it cannot verify and saves nothing', async (t) => {
  const cases: [Error | { body?: string; status: number }, RegExp][] = [
    [{ status: 401 }, /did not accept the API key/],
    [
      {
        status: 403,
        body: JSON.stringify({
          type: 'error',
          error: { type: 'permission_error', message: 'Role cannot call.' },
        }),
      },
      /no permission to call Claude[\s\S]*Role cannot call\./,
    ],
    [{ status: 429 }, /could not be verified right now.*status: 429/],
    [{ status: 503 }, /could not be verified right now.*status: 503/],
    [
      new TypeError('fetch failed', {
        cause: Object.assign(new Error('down'), { code: 'ENOTFOUND' }),
      }),
      /could not be verified right now.*status: ENOTFOUND/,
    ],
  ];
  for (const [response, message] of cases) {
    const f = await apiKeySetup(t, [response], []);
    await assert.rejects(f.run(fakeAnthropicKey('api03')), message);
    const { credentials, options } = await f.saved();
    assert.deepEqual(credentials ?? {}, {});
    assert.equal(options, undefined);
    assert.deepEqual(f.tested, []);
  }
});

test('Claude api-key setup checks with the agent model and names a model the API does not know', async (t) => {
  const used = await apiKeySetup(t, [{ status: 200 }], [], {
    model: 'claude-sonnet-fake-1',
  });
  await used.run(fakeAnthropicKey('api03'));
  assert.deepEqual(used.models, ['claude-sonnet-fake-1']);
  const alias = await apiKeySetup(t, [{ status: 200 }], [], { model: 'opus' });
  await alias.run(fakeAnthropicKey('api03'));
  assert.deepEqual(alias.models, ['claude-opus-5-5']);
  const unknown = await apiKeySetup(
    t,
    [
      { status: 400, body: workspaceMissing },
      {
        status: 404,
        body: JSON.stringify({
          type: 'error',
          error: {
            type: 'not_found_error',
            message: 'model: claude-sonnet-fake-1',
          },
        }),
      },
    ],
    ['wrkspc_fake01'],
    { model: 'claude-sonnet-fake-1' },
  );
  await assert.rejects(
    unknown.run(fakeAnthropicKey('usr01')),
    (error: Error) => {
      assert.match(
        error.message,
        /does not know the model ID[\s\S]*claude-sonnet-fake-1[\s\S]*setting; the key and workspace were not the problem[\s\S]*model: claude-sonnet-fake-1/,
      );
      assert.doesNotMatch(
        error.message,
        /cannot access that workspace|did not accept/,
      );
      return true;
    },
  );
  const { credentials, options } = await unknown.saved();
  assert.deepEqual(credentials ?? {}, {});
  assert.equal(options, undefined);
});

test('Claude api-key setup logs every check with its status, error, model, header and branch, without the key', async (t) => {
  const f = await apiKeySetup(
    t,
    [
      {
        status: 400,
        body: JSON.stringify({
          type: 'error',
          error: {
            type: 'invalid_request_error',
            message: 'Pick a Workspace first.',
          },
        }),
      },
      { status: 200 },
    ],
    ['wrkspc_fake01'],
  );
  const key = fakeAnthropicKey('usr01');
  await f.run(key);
  assert.deepEqual(
    f.checks().map(({ attrs }) => attrs),
    [
      {
        result: 'workspace',
        status: 400,
        errorType: 'invalid_request_error',
        errorMessage: 'Pick a Workspace first.',
        model: 'claude-opus-5-5',
        workspaceHeader: false,
      },
      {
        result: 'ok',
        status: 200,
        errorType: null,
        errorMessage: null,
        model: 'claude-opus-5-5',
        workspaceHeader: true,
      },
    ],
  );
  assert.equal((await f.saved()).options?.workspaceId, 'wrkspc_fake01');
  assert.ok(!JSON.stringify(f.logs).includes(key));
});

test('Claude api-key setup reports a 400 that names no workspace as unverified with the API message', async (t) => {
  const key = fakeAnthropicKey('usr01');
  const f = await apiKeySetup(
    t,
    [
      {
        status: 400,
        body: JSON.stringify({
          type: 'error',
          error: {
            type: 'invalid_request_error',
            message: `messages: field required for ${key}`,
          },
        }),
      },
    ],
    [],
  );
  await assert.rejects(f.run(key), (error: Error) => {
    assert.match(
      error.message,
      /could not be verified right now.*status: 400[\s\S]*API error: messages: field required for \[redacted\]/,
    );
    assert.doesNotMatch(error.message, /did not accept|workspace/i);
    return true;
  });
  assert.ok(!f.prompts.some((text) => /workspace ID/.test(text)));
  assert.equal(f.checks()[0]?.attrs?.result, 'unverified');
  assert.deepEqual((await f.saved()).credentials ?? {}, {});
});

test('Claude api-key setup refuses text that is not an sk-ant- key before any probe', async (t) => {
  const f = await apiKeySetup(t, [], []);
  await assert.rejects(
    f.run('sk-other-' + 'f'.repeat(30)),
    /valid Anthropic API key/,
  );
  assert.deepEqual(f.probes, []);
});

test('setup and doctor report the bundled Claude CLI and the agent home', async (t) => {
  const workspace = await fixture(t, {
    agents: [
      { id: 'claude', kind: 'claude-sdk' },
      {
        id: 'blocked',
        kind: 'claude-sdk',
        options: { claudeHome: 'tsugimori.json/home' },
      },
    ],
  });
  const logs = t.mock.method(console, 'log', () => {});
  const deps: SetupDependencies = {
    platform: 'linux',
    arch: 'x64',
    async runCommand([bin, arg]) {
      if (bin === 'git') return ok;
      assert.match(bin, /claude-agent-sdk-linux-x64\/claude$/);
      assert.equal(arg, '--help');
      return { ...ok, stdout: '--autocompact <auto|tokens>' };
    },
  };
  for (const command of ['setup', 'doctor']) {
    logs.mock.resetCalls();
    assert.equal(
      await main([command, workspace], undefined, deps),
      command === 'doctor' ? 1 : 0,
    );
    const report = logs.mock.calls
      .map(({ arguments: args }) => args[0])
      .join('\n');
    assert.match(
      report,
      /\[OK\] agent\/claude · Claude Agent SDK bundled CLI: Bundled Claude CLI runs on linux-x64\./,
    );
    assert.match(report, /\[OK\] agent\/claude · Claude home directory/);
    assert.match(report, /\[FAIL\] agent\/blocked · Claude home directory/);
  }
  assert.ok(!(await readdir(workspace)).includes('agents'));
});

test('doctor distinguishes bubblewrap namespaces from Cloudflare ingress checks', async (t) => {
  const workspace = await fixture(t, {
    exec: {},
    preview: {},
    ingress: {
      provider: 'cloudflare',
      owner: { email: 'owner@example.test' },
      cloudflare: {
        accountId: '1'.repeat(32),
        tunnelId: '12345678-1234-1234-1234-123456789012',
        zoneId: '0'.repeat(32),
        previewDomain: 'example.test',
        accessTeam: 'example',
        tokenEnv: 'TEST_PHASE_D_CLOUDFLARE',
      },
    },
  });
  const logs = t.mock.method(console, 'log', () => {});
  process.env.TEST_PHASE_D_CLOUDFLARE = 'fake-api-token';
  t.after(() => {
    delete process.env.TEST_PHASE_D_CLOUDFLARE;
  });
  const status = await main(['doctor', workspace], undefined, {
    platform: 'linux',
    async runCommand([bin, arg]) {
      switch (bin) {
        case 'git':
          return ok;
        case 'bwrap':
          return arg === '--version' ? ok : missing;
        case 'cloudflared':
          return missing;
        default:
          assert.fail(`Unexpected command ${bin}`);
      }
    },
    async fetch(url, options) {
      assert.match(String(url), /api\.cloudflare\.com.*\/client\/v4\//);
      assert.equal(
        new Headers(options?.headers).get('authorization'),
        'Bearer fake-api-token',
      );
      return Response.json({ success: true, result: [] });
    },
  });
  assert.equal(status, 1);
  const output = String(logs.mock.calls[0]?.arguments[0]);
  assert.match(output, /\[OK\].*Bubblewrap is available/);
  assert.match(output, /\[FAIL\].*Unprivileged user namespaces/);
  assert.match(output, /\[WARN\].*Cloudflare Tunnel CLI/);
  assert.match(output, /\[OK\].*DNS Edit/);
  assert.ok(!output.includes('fake-api-token'));
});

test('doctor checks only the configured sandbox backends', async (t) => {
  const logs = t.mock.method(console, 'log', () => {});
  for (const [kind, executable, unused] of [
    ['podman', 'podman', 'bwrap'],
    ['local-sandbox', 'bwrap', 'podman'],
  ] as const) {
    const workspace = await fixture(t, { exec: { kind: [kind] } });
    const probes: string[] = [];
    const status = await main(['doctor', workspace, '--json'], undefined, {
      platform: 'linux',
      findProgram: present,
      async runCommand([bin]) {
        probes.push(bin);
        return bin === 'git' ? ok : missing;
      },
    });
    assert.equal(status, 1);
    const items = JSON.parse(String(logs.mock.calls.at(-1)?.arguments[0]));
    assert.deepEqual(
      [
        ...new Set(
          items
            .filter(({ target }: { target: string }) =>
              target.startsWith('exec/'),
            )
            .map(({ target }: { target: string }) => target),
        ),
      ],
      [`exec/${kind}`],
    );
    assert.ok(probes.includes(executable));
    assert.ok(!probes.includes(unused));
  }
});

test('doctor selects the first usable sandbox backend in order', async (t) => {
  const logs = t.mock.method(console, 'log', () => {});
  const doctor = async (usable: string[]) => {
    const workspace = await fixture(t, { exec: {} });
    await main(['doctor', workspace, '--json'], undefined, {
      platform: 'linux',
      findProgram: present,
      async runCommand([bin]) {
        return bin === 'git' || usable.includes(bin) ? ok : missing;
      },
    });
    return JSON.parse(String(logs.mock.calls.at(-1)?.arguments[0])) as {
      backend?: string;
      cause?: string;
      detail: string;
      id: string;
      status: string;
      target: string;
    }[];
  };

  // Podman comes first by default; when it is missing, bubblewrap runs.
  const fallback = await doctor(['bwrap']);
  const selection = fallback.find(({ id }) => id === 'exec-backend');
  assert.equal(selection?.status, 'warn');
  assert.equal(selection?.backend, 'local-sandbox');
  assert.match(selection?.cause ?? '', /^podman: Podman is unavailable/);
  assert.ok(
    fallback
      .filter(
        ({ target, status }) => target === 'exec/podman' && status !== 'ok',
      )
      .every(({ status }) => status === 'warn'),
  );
  assert.ok(!fallback.some(({ status }) => status === 'fail'));

  const none = await doctor([]);
  const failure = none.find(({ id }) => id === 'exec-backend');
  assert.equal(failure?.status, 'fail');
  assert.equal(failure?.backend, undefined);
  assert.match(failure?.detail ?? '', /podman: Podman is unavailable/);
  assert.match(
    failure?.detail ?? '',
    /local-sandbox: Bubblewrap is unavailable/,
  );
  assert.ok(
    none.some(
      ({ status, target }) => target === 'exec/podman' && status === 'fail',
    ),
  );
});

test('setup --yes installs missing bubblewrap with the system package manager', async (t) => {
  t.mock.method(console, 'log', () => {});
  const workspace = await fixture(t, { exec: { kind: ['local-sandbox'] } });
  const installed: string[] = [];
  const runs: { command: readonly string[]; interactive?: boolean }[] = [];
  const status = await main(['setup', workspace, '--yes'], undefined, {
    platform: 'linux',
    findProgram: present,
    async runCommand(command, options) {
      runs.push({ command, interactive: options?.interactive });
      const [bin] = command;
      if (command.includes('install')) {
        installed.push(command.at(-1)!);
        return ok;
      }
      if (bin === 'git' || bin === 'apt-get') return ok;
      if (bin === 'bwrap')
        return installed.includes('bubblewrap') ? ok : missing;
      return missing;
    },
  });
  assert.equal(status, 0);
  const sudo = process.getuid?.() !== 0 ? ['sudo'] : [];
  assert.deepEqual(
    runs.filter(({ command }) => command.includes('install')),
    [
      {
        command: [
          ...sudo,
          'env',
          'DEBIAN_FRONTEND=noninteractive',
          'apt-get',
          'install',
          '-y',
          'bubblewrap',
        ],
        interactive: true,
      },
    ],
  );
});
