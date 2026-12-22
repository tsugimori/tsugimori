import type { ClaudeCliState } from '@tsugimori/plugin-sdk';

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  bundledCliVersion,
  ClaudeCliManager,
  cliVersionSetting,
} from '../src/cli-version.ts';

const bundled = '2.1.354';

async function manager(
  options: {
    fail?: Set<string>;
    latest?: string | Error;
  } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), 'tsugimori-claude-cli-'));
  const installed: string[] = [];
  const errors: string[] = [];
  const cli = new ClaudeCliManager({
    bundled,
    dir,
    logError: (event) => errors.push(event),
    resolve: async (spec) => {
      if (spec !== 'latest') return spec;
      if (options.latest instanceof Error) throw options.latest;
      return options.latest ?? '2.1.400';
    },
    install: async (target, version) => {
      if (options.fail?.has(version)) throw new Error('registry offline');
      await mkdir(join(target, version), { recursive: true });
      await writeFile(join(target, version, 'claude'), '', { mode: 0o755 });
      installed.push(version);
      return join(target, version, 'claude');
    },
    ready: async (target, version) =>
      installed.includes(version) ? join(target, version, 'claude') : undefined,
  });
  const changes: ClaudeCliState[] = [];
  cli.subscribe((state) => changes.push(state));
  return { cli, dir, installed, errors, changes };
}

test('cliVersion defaults to latest', () => {
  assert.equal(cliVersionSetting({}), 'latest');
  assert.equal(cliVersionSetting({ cliVersion: '2.1.352' }), '2.1.352');
});

test('the bundled version is the Agent SDK claudeCodeVersion', () => {
  assert.match(bundledCliVersion(), /^\d+\.\d+\.\d+/);
});

test('latest resolves on npm and runs the downloaded newer version', async () => {
  const { cli, dir, installed, changes } = await manager();
  assert.deepEqual(cli.current(), {
    bundled: true,
    setting: 'latest',
    version: bundled,
  });
  await cli.refresh();
  assert.deepEqual(installed, ['2.1.400']);
  assert.deepEqual(cli.current(), {
    bundled: false,
    path: join(dir, '2.1.400', 'claude'),
    setting: 'latest',
    version: '2.1.400',
  });
  assert.equal(changes.length, 1);
});

test('an exact version older than the bundled one still runs', async () => {
  const { cli, dir } = await manager();
  cli.configure('2.1.300');
  await cli.refresh();
  cli.stop();
  assert.deepEqual(cli.current(), {
    bundled: false,
    path: join(dir, '2.1.300', 'claude'),
    setting: '2.1.300',
    version: '2.1.300',
  });
});

test('latest older than the bundled version falls back with the reason', async () => {
  const { cli, installed } = await manager({ latest: '2.1.300' });
  await cli.refresh();
  assert.deepEqual(installed, []);
  assert.deepEqual(cli.current(), {
    bundled: true,
    setting: 'latest',
    version: bundled,
    fallback: 'npm latest 2.1.300 is older than the bundled 2.1.354',
  });
});

test('latest equal to the bundled version downloads nothing', async () => {
  const { cli, installed } = await manager({ latest: bundled });
  await cli.refresh();
  assert.deepEqual(installed, []);
  assert.deepEqual(cli.current(), {
    bundled: true,
    setting: 'latest',
    version: bundled,
  });
});

test('with an empty cache a failed download falls back to the bundled CLI with the reason', async () => {
  const { cli, errors } = await manager({ fail: new Set(['2.1.999']) });
  cli.configure('2.1.999');
  await cli.refresh();
  cli.stop();
  assert.deepEqual(cli.current(), {
    bundled: true,
    setting: '2.1.999',
    version: bundled,
    fallback: 'Could not download Claude CLI 2.1.999: registry offline',
  });
  assert.ok(errors.includes('claude.cli_install_failed'));
});

test('with an empty cache npm out of reach leaves the bundled CLI running for replies', async () => {
  const { cli, errors } = await manager({
    latest: new TypeError('fetch failed'),
  });
  await cli.refresh();
  assert.equal(cli.current().bundled, true);
  assert.equal(cli.current().version, bundled);
  assert.match(cli.current().fallback ?? '', /Could not look up latest/);
  assert.ok(errors.includes('claude.cli_resolve_failed'));
});

for (const failure of ['npm out of reach', 'download fails'] as const)
  test(`with a downloaded version running, ${failure}: the version stays and runners get no new version`, async () => {
    const options: { fail: Set<string>; latest: string | Error } = {
      latest: '2.1.400',
      fail: new Set<string>(),
    };
    const { cli, changes } = await manager(options);
    await cli.refresh();
    const before = cli.current();
    if (failure === 'npm out of reach')
      options.latest = new TypeError('fetch failed');
    else {
      options.latest = '2.1.401';
      options.fail.add('2.1.401');
    }
    await cli.refresh();
    // A setting change to a version that cannot be downloaded keeps it too.
    options.fail.add('2.1.999');
    cli.configure('2.1.999');
    await cli.refresh();
    cli.stop();
    assert.equal(cli.current().version, before.version);
    assert.equal(cli.current().path, before.path);
    assert.equal(cli.current().bundled, false);
    assert.match(cli.current().fallback ?? '', /2\.1\.999/);
    // Listeners (the runner push) never saw another version.
    assert.deepEqual(
      new Set(changes.map(({ version }) => version)),
      new Set(['2.1.400']),
    );
  });

test('an exact version already in the cache runs without contacting npm', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tsugimori-claude-cli-'));
  await mkdir(join(dir, '2.1.300'));
  await writeFile(join(dir, '2.1.300', 'claude'), '', { mode: 0o755 });
  const fetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = (async () => {
    requests++;
    throw new TypeError('fetch failed');
  }) as typeof globalThis.fetch;
  try {
    const cli = new ClaudeCliManager({ bundled, dir });
    cli.configure('2.1.300');
    await cli.refresh();
    cli.stop();
    assert.equal(requests, 0);
    assert.deepEqual(cli.current(), {
      bundled: false,
      path: join(dir, '2.1.300', 'claude'),
      setting: '2.1.300',
      version: '2.1.300',
    });
  } finally {
    globalThis.fetch = fetch;
  }
});

test('a restart uses the version the last check left before npm answers', async () => {
  const { cli, dir, installed } = await manager();
  await cli.refresh();
  let release!: () => void;
  const answered = new Promise<void>((resolve) => (release = resolve));
  const restarted = new ClaudeCliManager({
    bundled,
    dir,
    resolve: async () => {
      await answered;
      return '2.1.400';
    },
    install: async () => join(dir, '2.1.400', 'claude'),
    ready: async (target, version) =>
      installed.includes(version) ? join(target, version, 'claude') : undefined,
  });
  const checking = restarted.refresh();
  // The stored state is read before npm is asked.
  for (let attempt = 0; attempt < 50 && restarted.current().bundled; attempt++)
    await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(restarted.current().version, '2.1.400');
  assert.equal(restarted.current().bundled, false);
  release();
  await checking;
});

test('the cache keeps the version in use and the one before it', async () => {
  const options = { latest: '2.1.400' };
  const { cli, dir } = await manager(options);
  for (const version of ['2.1.400', '2.1.401', '2.1.402']) {
    options.latest = version;
    await cli.refresh();
  }
  const kept = (await readdir(dir)).filter((name) => name !== 'state.json');
  assert.deepEqual(kept.sort(), ['2.1.401', '2.1.402']);
});
