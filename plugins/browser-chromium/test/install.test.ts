import type { CheckContext } from '@tsugimori/plugin-sdk';
import type { TestContext } from 'node:test';

import assert from 'node:assert/strict';
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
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
