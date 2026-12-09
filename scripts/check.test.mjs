import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  check,
  checksRef,
  checkSteps,
  cleanTree,
  passedNote,
} from './check.mjs';

/** The test's own git environment: no job hooks, no global configuration. */
function gitEnvironment(identity = true) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !name.startsWith('GIT_') && !name.startsWith('TSUGIMORI_'),
    ),
  );
  return {
    ...env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    ...(identity && {
      GIT_AUTHOR_NAME: 'Check Test',
      GIT_AUTHOR_EMAIL: 'check@example.com',
      GIT_COMMITTER_NAME: 'Check Test',
      GIT_COMMITTER_EMAIL: 'check@example.com',
    }),
  };
}

async function repository(t, { identity = true } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'tsugimori-check-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = gitEnvironment(identity);
  const git = (...args) =>
    execFileSync('git', args, { cwd: dir, encoding: 'utf8', env }).trim();
  git('init', '-q', '-b', 'main');
  await writeFile(join(dir, 'file.txt'), 'one\n');
  git('add', '.');
  execFileSync('git', ['commit', '-q', '--no-verify', '-m', 'chore: seed'], {
    cwd: dir,
    env: gitEnvironment(true),
  });
  const steps = [];
  const outcome = { failAt: undefined };
  const run = async (_cwd, step) => {
    steps.push(step);
    return step === outcome.failAt ? 1 : 0;
  };
  const lines = [];
  const options = {
    cwd: dir,
    env,
    log: (line) => lines.push(line),
    warn: (line) => lines.push(line),
    run,
  };
  return { dir, env, git, lines, options, outcome, steps };
}

test('a passing check records the tree and a second run skips it', async (t) => {
  const r = await repository(t);
  assert.equal(await check(r.options), 0);
  assert.deepEqual(r.steps, checkSteps);
  const tree = r.git('rev-parse', 'HEAD^{tree}');
  assert.match(passedNote(r.dir, tree, r.env) ?? '', /^pnpm check passed /);
  r.steps.length = 0;
  assert.equal(await check(r.options), 0);
  assert.deepEqual(r.steps, []);
  assert.match(r.lines.at(-1), /already passed the full check/);
});

test('a commit with the same tree reuses the recorded pass', async (t) => {
  const r = await repository(t);
  await check(r.options);
  // A merge commit of an up-to-date branch has the branch's tree.
  r.git('commit', '-q', '--allow-empty', '--no-verify', '-m', 'chore: same');
  r.steps.length = 0;
  assert.equal(await check(r.options), 0);
  assert.deepEqual(r.steps, []);
});

test('--force checks a recorded tree again', async (t) => {
  const r = await repository(t);
  await check(r.options);
  r.steps.length = 0;
  assert.equal(await check({ ...r.options, force: true }), 0);
  assert.deepEqual(r.steps, checkSteps);
});

test('a worktree with changes always runs the full check and records nothing', async (t) => {
  const r = await repository(t);
  await check(r.options);
  const tree = r.git('rev-parse', 'HEAD^{tree}');
  for (const change of [
    () => writeFile(join(r.dir, 'file.txt'), 'two\n'),
    () => writeFile(join(r.dir, 'untracked.txt'), 'new\n'),
  ]) {
    await rm(join(r.dir, 'untracked.txt'), { force: true });
    r.git('checkout', '--', 'file.txt');
    await change();
    assert.equal(cleanTree(r.dir, r.env), undefined);
    r.steps.length = 0;
    assert.equal(await check(r.options), 0);
    assert.deepEqual(r.steps, checkSteps);
  }
  assert.equal(
    r.git('notes', `--ref=${checksRef}`, 'list').split('\n').length,
    1,
  );
  assert.ok(passedNote(r.dir, tree, r.env));
});

test('a failing step stops the check and records nothing', async (t) => {
  const r = await repository(t);
  r.outcome.failAt = 'test';
  assert.equal(await check(r.options), 1);
  assert.deepEqual(r.steps, ['typecheck', 'lint', 'format:check', 'test']);
  assert.equal(
    passedNote(r.dir, r.git('rev-parse', 'HEAD^{tree}'), r.env),
    undefined,
  );
});

test('a pass that cannot be recorded still passes', async (t) => {
  const r = await repository(t);
  // A file in place of the notes ref makes git unable to update it.
  await writeFile(join(r.dir, '.git', 'refs', 'notes'), 'not a directory');
  assert.equal(await check(r.options), 0);
  assert.deepEqual(r.steps, checkSteps);
  assert.match(r.lines.at(-1), /Could not record the pass/);
});

test('a host without a git identity still records the pass', async (t) => {
  const r = await repository(t, { identity: false });
  assert.equal(await check(r.options), 0);
  assert.ok(passedNote(r.dir, r.git('rev-parse', 'HEAD^{tree}'), r.env));
});
