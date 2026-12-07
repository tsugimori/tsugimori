import type { RunnerDispatch } from '@tsugimori/core/runner-protocol';

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';

import type { DriverDeps } from '../src/driver-claude.ts';

import { ClaudeJob, driverLimits, testTail } from '../src/driver-claude.ts';
import { mirrorPath, salvageRef } from '../src/git.ts';
import { driverDeps, runnerFixture, until } from './helpers.ts';

type Event = Parameters<DriverDeps['emit']>[0];

const saved = { ...driverLimits };
afterEach(() => Object.assign(driverLimits, saved));

function dispatch(repo: string, jobId: string, prompt: string): RunnerDispatch {
  return {
    type: 'job.dispatch',
    requestId: `request-${jobId}`,
    jobId,
    label: 'test',
    repo,
    base: 'main',
    branch: `tsugimori/test-${jobId}`,
    prompt,
    agent: { kind: 'claude' },
    timeoutMs: 60_000,
    activeMs: 0,
    isolated: false,
    query: false,
  };
}

async function started(prompt: string, jobId: string) {
  const fixture = await runnerFixture();
  const events: Event[] = [];
  const job = new ClaudeJob(
    driverDeps(fixture, events),
    ClaudeJob.newMeta(dispatch(fixture.repo, jobId, prompt), 0),
  );
  await job.save();
  await job.start();
  return { fixture, events, job };
}

const types = (events: Event[]) => events.map((event) => event.type);

test('a job runs to done, captures the session, pushes and reports', async () => {
  const { fixture, events, job } = await started('Add the feature', 'job-done');
  await until(
    () => job.meta.state === 'done',
    () => job.poll(),
  );
  assert.deepEqual(types(events), [
    'job.started',
    'job.session',
    'job.progress',
    'job.result',
  ]);
  const session = events.find((event) => event.type === 'job.session');
  assert.equal(
    session?.type === 'job.session' && session.sessionId,
    'session-1',
  );
  const progress = events.find((event) => event.type === 'job.progress');
  assert.equal(
    progress?.type === 'job.progress' && progress.text,
    'Editing the files',
  );
  const result = events.at(-1);
  assert.ok(result?.type === 'job.result');
  assert.equal(result.status, 'done');
  assert.equal(result.pushed, true);
  assert.equal(result.commits.length, 1);
  assert.equal(result.commits[0]?.subject, 'feat: add the feature');
  assert.equal(result.diffstat.files, 1);
  assert.equal(result.diffstat.perFile[0]?.path, 'feature.txt');
  assert.equal(result.testTail, 'all 3 tests passed');
  const remote = execFileSync(
    'git',
    ['rev-parse', `refs/heads/${job.meta.dispatch.branch}`],
    { cwd: fixture.origin },
  )
    .toString()
    .trim();
  assert.equal(remote, result.headSha);
  // The pushed worktree is removed; the branch stays in the mirror.
  await assert.rejects(access(job.meta.tree!));
});

test('ask waits for input and the reply resumes the session', async () => {
  const { events, job } = await started('ASK first', 'job-ask');
  await until(
    () => job.meta.state === 'waiting_input',
    () => job.poll(),
  );
  const question = events.find((event) => event.type === 'job.question');
  assert.ok(question?.type === 'job.question');
  assert.equal(question.text, 'Which colour?');
  assert.deepEqual(question.options, ['red', 'blue']);
  await assert.rejects(job.reply('other-question', 'blue'), /already answered/);
  await job.reply(question.questionId, 'blue');
  await until(
    () => job.meta.state === 'done',
    () => job.poll(),
  );
  const calls = (await readFile(join(job.dir, 'calls.jsonl'), 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { args: string[]; prompt: string });
  assert.equal(calls.length, 2);
  assert.ok(!calls[0]!.args.includes('--resume'));
  assert.deepEqual(
    calls[1]!.args.slice(
      calls[1]!.args.indexOf('--resume'),
      calls[1]!.args.indexOf('--resume') + 2,
    ),
    ['--resume', 'session-1'],
  );
  assert.equal(calls[1]!.prompt, 'blue');
  assert.ok(types(events).includes('job.resumed'));
});

test('a usage limit waits for the reset and resumes', async () => {
  driverLimits.quotaResumeDelayMs = 0;
  const { events, job } = await started('QUOTA now', 'job-quota');
  await until(
    () => job.meta.state === 'waiting_quota',
    () => job.poll(),
  );
  const quota = events.find((event) => event.type === 'job.quota');
  assert.ok(quota?.type === 'job.quota');
  assert.ok(quota.resetAt > Date.now() - 5_000);
  await until(
    () => job.meta.state === 'done',
    () => job.poll(),
  );
  const resumed = events.find((event) => event.type === 'job.resumed');
  assert.equal(resumed?.type === 'job.resumed' && resumed.cause, 'quota');
  const calls = (await readFile(join(job.dir, 'calls.jsonl'), 'utf8'))
    .trim()
    .split('\n');
  assert.equal(
    (JSON.parse(calls[1]!) as { prompt: string }).prompt,
    'Continue where you stopped.',
  );
});

test('the progress tool takes over from commentary', async () => {
  const { events, job } = await started('PROGRESS please', 'job-progress');
  await until(
    () => job.meta.state === 'done',
    () => job.poll(),
  );
  const progress = events.filter((event) => event.type === 'job.progress');
  assert.deepEqual(
    progress.map((event) => event.type === 'job.progress' && event.text),
    ['Half way'],
  );
  assert.equal(job.meta.ownProgress, true);
});

test('cancel kills the process group and salvages uncommitted work', async () => {
  driverLimits.killGraceMs = 2_000;
  const { fixture, events, job } = await started('SLEEP long', 'job-cancel');
  const tree = job.meta.tree!;
  await until(async () => {
    await job.poll();
    return access(join(tree, 'unsaved.txt')).then(
      () => true,
      () => false,
    );
  });
  const pid = (await readFile(join(job.dir, 'pid'), 'utf8')).trim();
  await job.cancel('user');
  const result = events.at(-1);
  assert.ok(result?.type === 'job.result');
  assert.equal(result.status, 'cancelled');
  assert.throws(() => process.kill(-Number(pid), 0));
  const mirror = mirrorPath(fixture.paths, fixture.repo);
  const files = execFileSync(
    'git',
    ['ls-tree', '-r', '--name-only', salvageRef('job-cancel')],
    { cwd: mirror },
  ).toString();
  assert.match(files, /unsaved\.txt/);
  await assert.rejects(access(tree));
});

test('a timeout cancel reports timed_out', async () => {
  const { events, job } = await started('SLEEP again', 'job-timeout');
  driverLimits.killGraceMs = 1_000;
  await until(() =>
    access(join(job.dir, 'pid')).then(
      () => true,
      () => false,
    ),
  );
  await job.cancel('timeout');
  const result = events.at(-1);
  assert.equal(result?.type === 'job.result' && result.status, 'timed_out');
});

test('a query job has no branch, pushes nothing and uses the query rules', async () => {
  for (const withRepo of [true, false]) {
    const fixture = await runnerFixture();
    const events: Event[] = [];
    const jobId = `job-query-${withRepo}`;
    const job = new ClaudeJob(driverDeps(fixture, events), {
      ...ClaudeJob.newMeta(
        {
          ...dispatch(fixture.repo, jobId, 'PROGRESS read only'),
          repo: withRepo ? fixture.repo : null,
          branch: null,
          query: true,
        },
        0,
      ),
    });
    await job.save();
    await job.start();
    const tree = job.meta.tree!;
    await until(
      () => job.meta.state === 'done',
      () => job.poll(),
    );
    const rules = await readFile(join(job.dir, 'rules.md'), 'utf8');
    assert.match(rules, /runner lead \(query\)/);
    assert.doesNotMatch(rules, /runner pushes/);
    const result = events.at(-1);
    assert.ok(result?.type === 'job.result');
    assert.equal(result.branch, null);
    assert.equal(result.pushed, false);
    assert.equal(result.summary, 'Finished.');
    await assert.rejects(access(tree));
    if (withRepo)
      assert.equal(
        execFileSync(
          'git',
          ['for-each-ref', 'refs/tsugimori/salvage/', 'refs/heads/'],
          { cwd: mirrorPath(fixture.paths, fixture.repo) },
        ).toString(),
        '',
      );
  }
});

test('the change rules describe the lead role', async () => {
  const { job } = await started('PROGRESS lead', 'job-lead-rules');
  const rules = await readFile(join(job.dir, 'rules.md'), 'utf8');
  assert.match(rules, /lead agent for one requirement/);
  assert.match(rules, /subagents/);
  assert.match(
    rules,
    /rebase `tsugimori\/test-job-lead-rules` onto `origin\/main`/,
  );
  assert.match(rules, /never pushes `main`/);
  await until(
    () => job.meta.state === 'done',
    () => job.poll(),
  );
});

test('the test tail comes from the Tests heading', () => {
  assert.equal(
    testTail('Done.\n\n## Tests\nok 1\nok 2\n\n## Left\nnothing'),
    'ok 1\nok 2',
  );
  assert.equal(testTail('No checks were run.'), '');
  assert.equal(
    testTail('Tests:\n' + 'x'.repeat(9000)).length,
    driverLimits.testTailBytes,
  );
});
