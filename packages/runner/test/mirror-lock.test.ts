import type { RunnerDispatch } from '@tsugimori/core/runner-protocol';

import assert from 'node:assert/strict';
import { access, cp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';

import type { DriverDeps } from '../src/driver-claude.ts';

import { CommandError } from '../src/backends.ts';
import { ClaudeJob } from '../src/driver-claude.ts';
import {
  addWorktree,
  fetchMirror,
  gitLockRetry,
  mirrorPath,
} from '../src/git.ts';
import { driverDeps, runnerFixture, uniqueJobId, until } from './helpers.ts';

const saved = [...gitLockRetry.delaysMs];
afterEach(() => {
  gitLockRetry.delaysMs = [...saved];
});

/** Holds the mirror's `config.lock`, as another process's git would. */
async function holdConfigLock(mirror: string) {
  const lock = join(mirror, 'config.lock');
  await writeFile(lock, '');
  return lock;
}

const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );

test('five jobs that start at once on one mirror all prepare their worktrees', async () => {
  const fixture = await runnerFixture();
  const results = await Promise.all(
    Array.from({ length: 5 }, async (_, index) => {
      const { mirror } = await fetchMirror(fixture.git, fixture.repo);
      return addWorktree(fixture.git, {
        base: 'main',
        branch: `tsugimori/parallel-${index}`,
        jobId: `job-parallel-${index}`,
        mirror,
      });
    }),
  );
  assert.equal(results.length, 5);
  for (const { baseSha } of results) assert.match(baseSha, /^[0-9a-f]{40}$/);
});

test('a lock that another process holds for a moment is retried until it is free', async () => {
  const fixture = await runnerFixture();
  const { mirror } = await fetchMirror(fixture.git, fixture.repo);
  const lock = await holdConfigLock(mirror);
  setTimeout(() => void rm(lock), 300);
  const { remote } = await fetchMirror(fixture.git, fixture.repo);
  assert.equal(remote.fetchUrl, 'given');
});

test('a lock still held after the last retry fails with git’s error and stays in place', async () => {
  gitLockRetry.delaysMs = [10, 10];
  const fixture = await runnerFixture();
  const { mirror } = await fetchMirror(fixture.git, fixture.repo);
  const lock = await holdConfigLock(mirror);
  await assert.rejects(
    fetchMirror(fixture.git, fixture.repo),
    (error: Error) => {
      assert.ok(error instanceof CommandError);
      assert.match(error.stderr, /could not lock config file .*: File exists/);
      return true;
    },
  );
  // The runner never deletes a lock file.
  assert.equal(await exists(lock), true);
});

test('a mirror waiting for its lock does not hold up another mirror', async () => {
  const fixture = await runnerFixture();
  const otherOrigin = join(fixture.root, 'other.git');
  await cp(fixture.origin, otherOrigin, { recursive: true });
  const other = `file://${otherOrigin}`;
  const { mirror } = await fetchMirror(fixture.git, fixture.repo);
  const lock = await holdConfigLock(mirror);
  let blockedDone = false;
  const blocked = fetchMirror(fixture.git, fixture.repo).finally(() => {
    blockedDone = true;
  });
  const free = await fetchMirror(fixture.git, other);
  assert.equal(free.mirror, mirrorPath(fixture.paths, other));
  assert.equal(blockedDone, false);
  await rm(lock);
  await blocked;
});

test('a workspace that cannot be prepared reports git’s error to the gateway', async () => {
  gitLockRetry.delaysMs = [10];
  const fixture = await runnerFixture();
  const { mirror } = await fetchMirror(fixture.git, fixture.repo);
  await holdConfigLock(mirror);
  const events: Parameters<DriverDeps['emit']>[0][] = [];
  const jobId = uniqueJobId('job-lock-failed');
  const dispatch: RunnerDispatch = {
    type: 'job.dispatch',
    requestId: `request-${jobId}`,
    jobId,
    label: 'test',
    repo: fixture.repo,
    base: 'main',
    branch: 'tsugimori/test-lock-failed',
    prompt: 'Add the feature',
    agent: { kind: 'claude' },
    timeoutMs: 60_000,
    activeMs: 0,
    isolated: false,
    query: false,
    delivery: 'branch',
    commitIdentity: 'framework',
  };
  const job = new ClaudeJob(
    driverDeps(fixture, events),
    ClaudeJob.newMeta(dispatch, 0),
  );
  await job.save();
  await job.start();
  await until(
    () => events.at(-1)?.type === 'job.result',
    () => job.poll(),
  );
  const result = events.at(-1);
  assert.ok(result?.type === 'job.result');
  assert.equal(result.status, 'failed');
  assert.equal(result.error?.code, 'prepare_failed');
  assert.match(
    result.error?.detail ?? '',
    /could not lock config file .*: File exists/,
  );
});
