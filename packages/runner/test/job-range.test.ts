import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { addWorktree, collectResult, fetchMirror } from '../src/git.ts';
import { identity, runnerFixture } from './helpers.ts';

const someone = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Someone Else',
  GIT_AUTHOR_EMAIL: 'someone@example.com',
  GIT_COMMITTER_NAME: 'Someone Else',
  GIT_COMMITTER_EMAIL: 'someone@example.com',
};

/** A job worktree on `tsugimori/range` and a clone where others push to main. */
async function setup() {
  const fixture = await runnerFixture();
  const { mirror } = await fetchMirror(fixture.git, fixture.repo);
  const { baseSha, tree } = await addWorktree(fixture.git, {
    base: 'main',
    branch: 'tsugimori/range',
    jobId: 'job-range',
    mirror,
  });
  const other = join(fixture.root, 'other');
  execFileSync('git', ['clone', '-q', fixture.origin, other]);
  const inTree = (...args: string[]) =>
    execFileSync('git', args, {
      cwd: tree,
      env: { ...process.env, ...identity },
      encoding: 'utf8',
    }).trim();
  const inOther = (...args: string[]) =>
    execFileSync('git', args, { cwd: other, env: someone, encoding: 'utf8' });
  /** Writes `lines` lines to `file` in `cwd` and commits it. */
  const change = async (
    cwd: string,
    file: string,
    lines: number,
    subject: string,
    env: NodeJS.ProcessEnv,
  ) => {
    await writeFile(
      join(cwd, file),
      Array.from({ length: lines }, (_, i) => `line ${i}\n`).join(''),
    );
    execFileSync('git', ['add', file], { cwd, env });
    execFileSync('git', ['commit', '-q', '-m', subject], { cwd, env });
  };
  const own = (file: string, lines: number, subject: string) =>
    change(tree, file, lines, subject, { ...process.env, ...identity });
  /**
   * Someone pushes a commit straight to main and a pull request is merged
   * there with a merge commit, then the mirror fetches it.
   */
  const advanceBase = async () => {
    await change(other, 'pushed.txt', 4, 'fix: pushed to main', someone);
    inOther('checkout', '-q', '-b', 'feature');
    await change(other, 'merged.txt', 6, 'feat: from a pull request', someone);
    inOther('checkout', '-q', 'main');
    execFileSync(
      'git',
      ['merge', '-q', '--no-ff', '-m', 'Merge pull request #1', 'feature'],
      {
        cwd: other,
        env: {
          ...someone,
          GIT_COMMITTER_NAME: 'Platform',
          GIT_COMMITTER_EMAIL: 'noreply@example.com',
        },
      },
    );
    inOther('push', '-q', 'origin', 'main');
    await fetchMirror(fixture.git, fixture.repo);
  };
  const collect = (from?: string) =>
    collectResult(fixture.git, {
      base: 'main',
      tree,
      ...(from !== undefined && { from }),
    });
  return { advanceBase, baseSha, collect, fixture, inTree, own, tree };
}

const subjects = (result: Awaited<ReturnType<typeof collectResult>>) =>
  result.commits.map((commit) => commit.subject);

test('a branch rebased onto a newer base with the old base reported counts only its own commits', async () => {
  const { advanceBase, baseSha, collect, inTree, own } = await setup();
  await own('own.txt', 3, 'feat: own change');
  await advanceBase();
  inTree('rebase', '-q', 'origin/main');
  const result = await collect(baseSha);
  assert.deepEqual(subjects(result), ['feat: own change']);
  assert.deepEqual(result.diffstat, {
    files: 1,
    insertions: 3,
    deletions: 0,
    perFile: [{ path: 'own.txt', insertions: 3, deletions: 0 }],
  });
});

test('a reported base that is where the branch sits counts as before', async () => {
  const { advanceBase, collect, inTree, own } = await setup();
  await advanceBase();
  inTree('rebase', '-q', 'origin/main');
  const reported = inTree('rev-parse', 'HEAD');
  await own('a.txt', 2, 'feat: first');
  await own('b.txt', 5, 'feat: second');
  const result = await collect(reported);
  assert.deepEqual(subjects(result), ['feat: second', 'feat: first']);
  assert.deepEqual(result.diffstat, {
    files: 2,
    insertions: 7,
    deletions: 0,
    perFile: [
      { path: 'a.txt', insertions: 2, deletions: 0 },
      { path: 'b.txt', insertions: 5, deletions: 0 },
    ],
  });
});

test('a branch pushed to the base still lists its own commits from the reported base', async () => {
  const { collect, fixture, inTree, own } = await setup();
  const reported = inTree('rev-parse', 'HEAD');
  await own('direct.txt', 2, 'feat: direct');
  inTree('push', '-q', 'origin', 'HEAD:refs/heads/main');
  await fetchMirror(fixture.git, fixture.repo);
  assert.equal(inTree('rev-parse', 'origin/main'), inTree('rev-parse', 'HEAD'));
  const result = await collect(reported);
  assert.deepEqual(subjects(result), ['feat: direct']);
  assert.equal(result.diffstat.files, 1);
  assert.equal(result.diffstat.insertions, 2);
});

test('without a reported base, or with one that does not exist, counting starts at origin/<base>', async () => {
  const { advanceBase, collect, inTree, own } = await setup();
  await own('own.txt', 3, 'feat: own change');
  await advanceBase();
  inTree('rebase', '-q', 'origin/main');
  for (const from of [undefined, 'f'.repeat(40)]) {
    const result = await collect(from);
    assert.deepEqual(subjects(result), ['feat: own change']);
    assert.equal(result.diffstat.files, 1);
  }
});
