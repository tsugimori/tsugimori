import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import {
  ghCredentialOptions,
  gitEnvironment,
  runGit,
  withoutCredentials,
} from '../src/projects.ts';

test('git never prompts and keeps the host SSH command', () => {
  assert.deepEqual(
    [
      gitEnvironment({}).GIT_SSH_COMMAND,
      gitEnvironment({}).GIT_TERMINAL_PROMPT,
    ],
    ['ssh -o BatchMode=yes', '0'],
  );
  assert.equal(
    gitEnvironment({ GIT_SSH_COMMAND: 'ssh -i ~/.ssh/deploy' }).GIT_SSH_COMMAND,
    'ssh -i ~/.ssh/deploy -o BatchMode=yes',
  );
});

test('credentials are removed from remote URLs', () => {
  assert.equal(
    withoutCredentials('https://someone:ghp_x@github.com/a/b.git'),
    'https://github.com/a/b.git',
  );
  assert.equal(
    withoutCredentials('https://ghp_x@github.com/a/b.git'),
    'https://github.com/a/b.git',
  );
  assert.equal(
    withoutCredentials('ssh://git:secret@host/a/b.git'),
    'ssh://git@host/a/b.git',
  );
  for (const remote of [
    'ssh://git@host/a/b.git',
    'git@github.com:a/b.git',
    'https://github.com/a/b.git',
    '/srv/b.git',
  ])
    assert.equal(withoutCredentials(remote), remote);
});

/**
 * Puts a fake git (and optionally gh) alone on the PATH. The fake prints its
 * arguments and SSH command, and fails or hangs when FAKE_GIT_MODE says so.
 */
async function fakeTools(t: TestContext, gh: boolean) {
  const directory = await mkdtemp(join(tmpdir(), 'tsm-git-'));
  const bin = join(directory, 'bin');
  await mkdir(bin);
  const sleep = execFileSync('sh', ['-c', 'command -v sleep'])
    .toString()
    .trim();
  await writeFile(
    join(bin, 'git'),
    [
      '#!/bin/sh',
      'printf "%s\\n" "$@"',
      'echo "ssh=$GIT_SSH_COMMAND"',
      'case "$FAKE_GIT_MODE" in',
      "  fail) echo 'fatal: could not read Username for https://github.com' >&2; exit 128 ;;",
      `  hang) ${sleep} 30 & echo $! > "$FAKE_GIT_PID"; wait ;;`,
      'esac',
      '',
    ].join('\n'),
  );
  await chmod(join(bin, 'git'), 0o755);
  if (gh) {
    await writeFile(join(bin, 'gh'), '#!/bin/sh\n');
    await chmod(join(bin, 'gh'), 0o755);
  }
  const saved = { ...process.env };
  process.env.PATH = bin;
  delete process.env.GIT_SSH_COMMAND;
  t.after(async () => {
    // Restore in place: replacing the object leaves the process's real
    // environment, which child processes are looked up with, on this PATH.
    for (const name of Object.keys(process.env))
      if (!(name in saved)) delete process.env[name];
    Object.assign(process.env, saved);
    await rm(directory, { recursive: true, force: true });
  });
  return directory;
}

test('HTTPS GitHub remotes use the gh login when gh is installed', async (t) => {
  await fakeTools(t, true);
  const github = await runGit([
    'ls-remote',
    '--',
    'https://github.com/a/b.git',
  ]);
  assert.deepEqual(github.split('\n').slice(0, 4), ghCredentialOptions);
  assert.match(github, /^ssh=ssh -o BatchMode=yes$/mu);
  const local = await runGit(['ls-remote', '--', '/srv/b.git']);
  assert.equal(local.split('\n')[0], 'ls-remote');
});

test('a GitHub read without gh says that gh is missing', async (t) => {
  await fakeTools(t, false);
  process.env.FAKE_GIT_MODE = 'fail';
  await assert.rejects(
    runGit(['ls-remote', '--', 'https://github.com/a/private.git']),
    (error: Error) => {
      assert.match(
        error.message,
        /^git ls-remote failed: fatal: could not read Username/u,
      );
      assert.match(error.message, /gh is not installed/u);
      return true;
    },
  );
  await assert.rejects(
    runGit(['ls-remote', '--', '/srv/b.git']),
    (error: Error) => !error.message.includes('gh is not installed'),
  );
});

/** Whether a process has exited (a zombie waiting for its parent counts). */
function exited(pid: number) {
  try {
    process.kill(pid, 0);
  } catch {
    return true;
  }
  try {
    return /^\d+ \(.*\) Z/u.test(
      readFileSync(`/proc/${String(pid)}/stat`, 'utf8'),
    );
  } catch {
    return true;
  }
}

test('a git timeout stops every process git started', async (t) => {
  const directory = await fakeTools(t, false);
  const pidFile = join(directory, 'pid');
  process.env.FAKE_GIT_MODE = 'hang';
  process.env.FAKE_GIT_PID = pidFile;
  await assert.rejects(
    runGit(['fetch', '--', '/srv/b.git'], { timeoutMs: 500 }),
    (error: Error) =>
      error.message.startsWith('git fetch timed out after 0.5s'),
  );
  const pid = Number((await readFile(pidFile, 'utf8')).trim());
  assert.ok(pid > 0);
  for (let tries = 0; !exited(pid); tries++) {
    assert.ok(tries < 200, `process ${String(pid)} still runs`);
    await delay(10);
  }
});
