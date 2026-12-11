import type { CheckContext } from '@tsugimori/plugin-sdk';
import type { TestContext } from 'node:test';

import assert from 'node:assert/strict';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { test } from 'node:test';

import {
  browserExecutable,
  headedBrowserPath,
} from '../src/browser-session.ts';
import browserChromium from '../src/index.ts';
import { browserChecks, installBrowser } from '../src/install.ts';

const sites = [{ match: 'x.com', profile: 'main', concurrent: true }];

async function fixture(t: TestContext, options: Record<string, unknown>) {
  const root = await mkdtemp(join(tmpdir(), 'tsugimori-browser-install-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runtimeDir = join(root, 'runtime', 'browser-chromium');
  const commands: string[][] = [];
  const ctx = {
    arch: 'x64',
    entry: { id: 'browser-chromium', kind: 'browser-chromium', options },
    // Leave the Linux system libraries out; setup and install.sh handle them.
    platform: 'darwin',
    runtimeDir,
    workspace: join(root, 'ws'),
    async runCommand(command: readonly string[]) {
      commands.push([...command]);
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  } as unknown as CheckContext;
  return { commands, ctx, runtimeDir };
}

async function installed(path: string) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, '#!/bin/sh\n');
  await chmod(path, 0o755);
}

function cacheOf(command: string[]) {
  return command
    .find((part) => part.startsWith('PLAYWRIGHT_BROWSERS_PATH='))
    ?.slice('PLAYWRIGHT_BROWSERS_PATH='.length);
}

test('both browsers launch builds from the plugin browser cache that Playwright names', async (t) => {
  const { runtimeDir } = await fixture(t, {});
  const cache = join(runtimeDir, 'chromium');
  for (const path of [
    headedBrowserPath(runtimeDir),
    browserExecutable('chromium-headless-shell', runtimeDir)!,
  ]) {
    assert.ok(!relative(cache, path).startsWith('..'), path);
    assert.match(relative(cache, path), /^chromium(?:_headless_shell)?-\d+\//u);
  }
  assert.ok(!headedBrowserPath(runtimeDir).startsWith(homedir() + '/.cache'));
});

test('install puts a missing headless shell in the plugin browser cache and keeps other builds', async (t) => {
  const { commands, ctx, runtimeDir } = await fixture(t, { sites: [] });
  await installBrowser(ctx, {});
  assert.equal(commands.length, 1);
  const [command] = commands;
  assert.deepEqual(command!.slice(-3), ['install', 'chromium', '--only-shell']);
  assert.equal(cacheOf(command!), join(runtimeDir, 'chromium'));
  assert.ok(command!.includes('PLAYWRIGHT_SKIP_BROWSER_GC=1'));
});

test('install with a display adds the full build to the same cache, keeping other builds', async (t) => {
  const { commands, ctx, runtimeDir } = await fixture(t, {
    display: ':99',
    sites,
  });
  await installBrowser(ctx, {});
  assert.deepEqual(
    commands.map((command) => command.at(-1)),
    ['--only-shell', '--no-shell'],
  );
  for (const command of commands) {
    assert.equal(cacheOf(command), join(runtimeDir, 'chromium'));
    assert.ok(command.includes('PLAYWRIGHT_SKIP_BROWSER_GC=1'));
  }
});

test('install downloads nothing when the builds of this Playwright release are present', async (t) => {
  const { commands, ctx, runtimeDir } = await fixture(t, {
    display: ':99',
    sites,
  });
  await installed(headedBrowserPath(runtimeDir));
  await installed(browserExecutable('chromium-headless-shell', runtimeDir)!);
  await installBrowser(ctx, {});
  assert.deepEqual(commands, []);
});

test('install keeps the persistent profile and the configured sites', async (t) => {
  const options = { display: ':99', sites };
  const { ctx, runtimeDir } = await fixture(t, options);
  const cookies = join(runtimeDir, 'profile', 'Default', 'Cookies');
  await mkdir(dirname(cookies), { recursive: true });
  await writeFile(cookies, 'signed-in');
  const previous = join(runtimeDir, 'chromium', 'chromium-1200', 'chrome');
  await installed(previous);
  await installBrowser(ctx, {});
  assert.equal(await readFile(cookies, 'utf8'), 'signed-in');
  assert.deepEqual(await readdir(join(runtimeDir, 'profile')), ['Default']);
  assert.equal(await readFile(previous, 'utf8'), '#!/bin/sh\n');
  assert.deepEqual(ctx.entry.options, { display: ':99', sites });
});

test('setup runs the browser installs as the service user through its installer', async (t) => {
  const { commands, ctx } = await fixture(t, { display: ':99', sites });
  const system: [string[], boolean][] = [];
  await installBrowser(ctx, {
    async runSystemInstall(command, sudo) {
      system.push([command, sudo]);
      return true;
    },
  });
  assert.deepEqual(commands, []);
  assert.deepEqual(
    system.map(([command, sudo]) => [command.at(-1), sudo]),
    [
      ['--only-shell', false],
      ['--no-shell', false],
    ],
  );
});

test('the gateway runs the browser install at startup', () => {
  const plugin = browserChromium();
  assert.equal(plugin.updateOnStartup, true);
  assert.equal(plugin.install, installBrowser);
});

test('checks report a missing headed build with its fix and record why the shell could not launch', async (t) => {
  const { ctx, runtimeDir } = await fixture(t, { display: ':99', sites });
  const items = await browserChecks(ctx);
  const shell = items.find(({ id }) => id === 'headless-shell');
  assert.equal(shell?.status, 'fail');
  assert.ok(shell?.error instanceof Error);
  const headed = items.find(({ id }) => id === 'headed-browser');
  assert.equal(headed?.status, 'fail');
  assert.equal(headed?.startup, undefined);
  assert.equal(cacheOf(headed!.fix!.command!), join(runtimeDir, 'chromium'));
  await installed(headedBrowserPath(runtimeDir));
  const after = await browserChecks(ctx);
  assert.equal(after.find(({ id }) => id === 'headed-browser')?.status, 'ok');
});

test('checks leave the headed build out without a display', async (t) => {
  const { ctx } = await fixture(t, { sites: [] });
  const items = await browserChecks(ctx);
  assert.deepEqual(
    items.map(({ id }) => id),
    ['headless-shell'],
  );
});

test('checks report missing CJK fonts with the packages that provide them', async (t) => {
  const { ctx } = await fixture(t, { sites: [] });
  const fonts = { stdout: '' };
  const linux = {
    ...ctx,
    platform: 'linux',
    async runCommand(command: readonly string[]) {
      return command[0] === 'fc-list'
        ? { exitCode: 0, stdout: fonts.stdout, stderr: '' }
        : { exitCode: 1, stdout: '', stderr: '' };
    },
  } as CheckContext;
  const missing = (await browserChecks(linux)).find(
    ({ id }) => id === 'cjk-fonts',
  );
  assert.equal(missing?.status, 'fail');
  assert.equal(missing?.startup, undefined);
  assert.match(missing?.fix?.hint ?? '', /fonts-noto-cjk.*apt-get/u);
  assert.match(missing?.fix?.hint ?? '', /google-noto-sans-cjk-fonts.*dnf/u);
  assert.match(
    missing?.localized?.['zh-TW']?.hint ?? '',
    /fonts-noto-cjk.*google-noto-sans-cjk-fonts/u,
  );
  fonts.stdout = 'Noto Sans CJK TC\n';
  const found = (await browserChecks(linux)).find(
    ({ id }) => id === 'cjk-fonts',
  );
  assert.equal(found?.status, 'ok');
});

test('the headless shell check keeps its report and comes first', async (t) => {
  const { ctx } = await fixture(t, { sites: [] });
  const items = await browserChecks({ ...ctx, platform: 'linux' });
  assert.deepEqual(
    items.map(({ id }) => id),
    ['headless-shell', 'cjk-fonts'],
  );
  const { error, fix, ...shell } = items[0]!;
  assert.ok(error instanceof Error);
  assert.deepEqual(fix?.command?.slice(-3), [
    'install',
    'chromium',
    '--only-shell',
  ]);
  assert.deepEqual(shell, {
    id: 'headless-shell',
    title: 'Chromium headless shell',
    startup: true,
    status: 'fail',
    detail: 'Chromium could not launch.',
    localized: {
      'zh-TW': {
        title: 'Chromium headless shell',
        detail: 'Chromium 無法啟動。',
        hint: '請以 gateway 服務使用者身分執行 tsugimori setup --yes。',
      },
    },
  });
});

test('checks launch the logged-in build once with a temporary profile and leave the persistent profile and its lock alone', async (t) => {
  const { ctx, runtimeDir } = await fixture(t, { display: ':99', sites });
  const profile = join(runtimeDir, 'profile');
  const cookies = join(profile, 'Default', 'Cookies');
  await mkdir(dirname(cookies), { recursive: true });
  await writeFile(cookies, 'signed-in');
  await symlink('host-1234', join(profile, 'SingletonLock'));
  const before = await snapshot(profile);
  // The fake build records its arguments and exits, so the launch fails.
  const record = join(runtimeDir, 'arguments');
  const headed = headedBrowserPath(runtimeDir);
  await mkdir(dirname(headed), { recursive: true });
  await writeFile(
    headed,
    `#!/bin/sh\nprintf '%s\\n' "$@" > '${record}'\nexit 1\n`,
  );
  await chmod(headed, 0o755);

  const items = await browserChecks(ctx);
  const launch = items.find(({ id }) => id === 'headed-browser-launch');
  assert.equal(launch?.status, 'fail');
  assert.equal(launch?.startup, undefined);
  assert.ok(launch?.error instanceof Error);
  const args = (await readFile(record, 'utf8')).split('\n');
  const userDataDir = args
    .find((arg) => arg.startsWith('--user-data-dir='))
    ?.slice('--user-data-dir='.length);
  assert.ok(
    userDataDir?.startsWith(join(tmpdir(), 'tsugimori-chromium-check-')),
  );
  assert.ok(args.includes('--headless'));
  await assert.rejects(stat(userDataDir!));
  assert.deepEqual(await snapshot(profile), before);

  const startup = await browserChecks({ ...ctx, startup: true });
  assert.ok(!startup.some(({ id }) => id === 'headed-browser-launch'));
});

async function snapshot(directory: string) {
  const entries = await readdir(directory, {
    recursive: true,
    withFileTypes: true,
  });
  return Promise.all(
    entries
      .map((entry) => join(entry.parentPath, entry.name))
      .sort()
      .map(async (path) => {
        const info = await lstat(path);
        return [
          relative(directory, path),
          info.isSymbolicLink()
            ? await readlink(path)
            : info.isFile()
              ? await readFile(path, 'utf8')
              : 'directory',
          info.mtimeMs,
        ];
      }),
  );
}
