import type { TestContext } from 'node:test';

import { ToolFailure } from '@tsugimori/plugin-sdk';
import assert from 'node:assert/strict';
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { PersistentBrowser } from '../src/persistent-browser.ts';
import {
  chromiumLaunchCause,
  releaseStaleProfileLock,
} from '../src/profile-lock.ts';

const singletons = ['SingletonCookie', 'SingletonLock', 'SingletonSocket'];

/** A signed-in profile with a lock that `owner` holds. */
async function profile(t: TestContext, owner: string) {
  const runtime = await mkdtemp(join(tmpdir(), 'tsugimori-profile-lock-'));
  t.after(() => rm(runtime, { recursive: true, force: true }));
  const dir = join(runtime, 'profile');
  await mkdir(join(dir, 'Default'), { recursive: true });
  await writeFile(join(dir, 'Default', 'Cookies'), 'signed-in');
  await writeFile(join(dir, 'Local State'), '{"profile":{}}');
  await symlink(owner, join(dir, 'SingletonLock'));
  await symlink('8842171301', join(dir, 'SingletonCookie'));
  await symlink(
    join(tmpdir(), 'org.chromium.Chromium.gone', 'SingletonSocket'),
    join(dir, 'SingletonSocket'),
  );
  return { dir, runtime };
}

async function present(dir: string, name: string) {
  return lstat(join(dir, name)).then(
    () => true,
    () => false,
  );
}

async function untouched(dir: string) {
  assert.equal(
    await readFile(join(dir, 'Default', 'Cookies'), 'utf8'),
    'signed-in',
  );
  assert.equal(
    await readFile(join(dir, 'Local State'), 'utf8'),
    '{"profile":{}}',
  );
}

test('a lock copied from another host is removed and the profile files stay', async (t) => {
  const { dir } = await profile(t, 'komorebi-gateway-902064');
  const result = await releaseStaleProfileLock(dir, {
    alive: () => true,
    hostname: 'new-host',
  });
  assert.deepEqual(result, {
    lock: { host: 'komorebi-gateway', pid: 902064 },
    state: 'released',
  });
  for (const name of singletons) assert.equal(await present(dir, name), false);
  await untouched(dir);
  assert.deepEqual((await readdir(dir)).sort(), ['Default', 'Local State']);
});

test('a lock of a process that no longer runs on this host is removed', async (t) => {
  const { dir } = await profile(t, 'gateway-host-4242');
  const checked: number[] = [];
  const result = await releaseStaleProfileLock(dir, {
    alive: (pid) => {
      checked.push(pid);
      return false;
    },
    hostname: 'gateway-host',
  });
  assert.equal(result.state, 'released');
  assert.deepEqual(checked, [4242]);
  for (const name of singletons) assert.equal(await present(dir, name), false);
  await untouched(dir);
});

test('a lock that a running process on this host holds is kept', async (t) => {
  const owner = `${hostname()}-${process.pid}`;
  const { dir } = await profile(t, owner);
  assert.deepEqual(await releaseStaleProfileLock(dir), {
    lock: { host: hostname(), pid: process.pid },
    state: 'held',
  });
  assert.equal(await readlink(join(dir, 'SingletonLock')), owner);
  for (const name of singletons) assert.equal(await present(dir, name), true);
  await untouched(dir);
});

test('a profile without a Chromium lock is free', async (t) => {
  const { dir } = await profile(t, 'unused-1');
  for (const name of singletons) await rm(join(dir, name));
  assert.deepEqual(await releaseStaleProfileLock(dir), { state: 'free' });
  await writeFile(join(dir, 'SingletonLock'), 'not a symlink');
  assert.deepEqual(await releaseStaleProfileLock(dir), { state: 'free' });
  assert.equal(await present(dir, 'SingletonLock'), true);
});

test('the logged-in browser refuses a profile a running process holds, with a clear error', async (t) => {
  const { dir, runtime } = await profile(t, `${hostname()}-${process.pid}`);
  const browser = new PersistentBrowser(runtime, ':99');
  t.after(() => browser.close());
  await assert.rejects(browser.start(), (error) => {
    assert.ok(error instanceof ToolFailure);
    assert.equal(
      error.message,
      `The logged-in browser profile is in use by Chromium process ${process.pid} on this host. Stop that process, then try again.`,
    );
    return true;
  });
  assert.equal(await present(dir, 'SingletonLock'), true);
  await untouched(dir);
});

test('the logged-in browser releases a stale lock, logs it, and launches', async (t) => {
  const { dir, runtime } = await profile(t, 'komorebi-gateway-902064');
  const warnings: [string, string][] = [];
  const browser = new PersistentBrowser(
    runtime,
    ':99',
    undefined,
    undefined,
    undefined,
    undefined,
    (event, reason) => warnings.push([event, reason]),
  );
  t.after(() => browser.close());
  // The temporary runtime has no Chromium build, so the launch then stops there.
  await assert.rejects(
    browser.start(),
    /Chromium for logged-in browsing is not installed\. Run tsugimori setup --yes/u,
  );
  assert.deepEqual(warnings, [
    [
      'web.profile_lock_released',
      'Removed a stale Chromium profile lock of process 902064 on komorebi-gateway.',
    ],
  ]);
  for (const name of singletons) assert.equal(await present(dir, name), false);
  await untouched(dir);
});

test('a launch failure names the cause Chromium logged', () => {
  const error = new Error(
    [
      'browserType.launchPersistentContext: Target page, context or browser has been closed',
      'Browser logs:',
      '',
      '<launching> /runtime/chromium/chromium-1255/chrome-linux64/chrome --user-data-dir=/runtime/profile',
      '<launched> pid=245603',
      '[pid=245603][err] [245603:245603:1211/063920.010972:ERROR:chrome/browser/process_singleton_posix.cc:367] The profile appears to be in use by another Chromium process (902064) on another computer (komorebi-gateway).',
      '[pid=245603][err] [245603:245603:1211/063920.011390:ERROR:chrome/browser/ui/dialogs/process_singleton_dialog_linux.cc:93] Cannot show profile-in-use dialog.',
    ].join('\n'),
  );
  assert.equal(
    chromiumLaunchCause(error),
    'The profile appears to be in use by another Chromium process (902064) on another computer (komorebi-gateway).',
  );
  assert.equal(
    chromiumLaunchCause(
      new Error(
        'browserType.launchPersistentContext: Timeout 8000ms exceeded.\nCall log:',
      ),
    ),
    'browserType.launchPersistentContext: Timeout 8000ms exceeded.',
  );
});
