import type { RunnerDispatch } from '@tsugimori/core/runner-protocol';

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  access,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, test } from 'node:test';

import type { DriverDeps } from '../src/driver-claude.ts';

import {
  ClaudeJob,
  driverLimits,
  leadSettings,
  supplementHeader,
} from '../src/driver-claude.ts';
import { supplementFile, supplementPaths } from '../src/lead-hook.ts';
import { driverDeps, runnerFixture, uniqueJobId, until } from './helpers.ts';

type Event = Parameters<DriverDeps['emit']>[0];

const saved = { ...driverLimits };
afterEach(() => Object.assign(driverLimits, saved));

/** The real helpers, which the fake lead runs as Claude Code would. */
const mcpHelper = resolve(import.meta.dirname, '..', 'src', 'job-mcp.ts');
const hookHelper = resolve(import.meta.dirname, '..', 'src', 'lead-hook.ts');

function dispatch(repo: string, name: string, prompt: string): RunnerDispatch {
  const jobId = uniqueJobId(name);
  return {
    type: 'job.dispatch',
    requestId: `request-${jobId}`,
    jobId,
    label: 'test',
    repo,
    base: 'main',
    branch: `tsugimori/test-${name}`,
    prompt,
    agent: { kind: 'claude' },
    timeoutMs: 60_000,
    activeMs: 0,
    isolated: false,
    query: false,
    delivery: 'branch',
    commitIdentity: 'framework',
  };
}

async function started(prompt: string, name: string, start = true) {
  const fixture = await runnerFixture();
  const events: Event[] = [];
  const deps = driverDeps(fixture, events, { mcpHelper });
  const job = new ClaudeJob(
    deps,
    ClaudeJob.newMeta(dispatch(fixture.repo, name, prompt), 0),
  );
  await job.save();
  if (start) await job.start();
  return { deps, events, fixture, job };
}

/** The lead's turns as the fake `claude` recorded them. */
async function calls(dir: string) {
  return (await readFile(join(dir, 'calls.jsonl'), 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { args: string[]; prompt: string });
}

const types = (events: Event[]) => events.map(({ type }) => type);

/** Runs the lead's PostToolUse hook command with `input`, as Claude Code does. */
function runHook(dir: string, input: unknown) {
  const [hook] = leadSettings(dir, hookHelper).hooks.PostToolUse;
  return spawnSync('sh', ['-c', hook!.hooks[0]!.command], {
    input: JSON.stringify(input),
    encoding: 'utf8',
  });
}

test('the supplement hook does nothing while no supplement waits', async () => {
  const dir = await mkdtemp(join(tmpdir(), "tsugimori supplement '"));
  const [hook] = leadSettings(dir, hookHelper).hooks.PostToolUse;
  assert.equal(hook!.matcher, '*');
  // No node process: a missing helper would fail the call if it ran.
  const [idle] = leadSettings(dir, '/nonexistent/lead-hook.ts').hooks
    .PostToolUse;
  for (const shell of ['sh', 'bash']) {
    const run = spawnSync(shell, ['-c', idle!.hooks[0]!.command], {
      input: '{"tool_name":"Bash"}',
      encoding: 'utf8',
    });
    assert.equal(run.status, 0);
    assert.equal(run.stdout, '');
    assert.equal(run.stderr, '');
  }
});

test('the supplement hook hands waiting supplements to the lead once, oldest first, and leaves them for the lead on a subagent’s call', async () => {
  const dir = await mkdtemp(join(tmpdir(), "tsugimori supplement '"));
  const pending = join(dir, supplementPaths.pending);
  await mkdir(pending);
  await writeFile(join(pending, supplementFile(2, 'second')), 'Use green.');
  await writeFile(join(pending, supplementFile(1, 'first')), 'Use blue.');
  const sub = runHook(dir, { tool_name: 'Bash', agent_id: 'a1' });
  assert.equal(sub.status, 0, sub.stderr);
  assert.equal(sub.stdout, '');
  assert.equal((await readdir(pending)).length, 2);
  const lead = runHook(dir, { tool_name: 'Bash' });
  assert.equal(lead.status, 0, lead.stderr);
  assert.deepEqual(JSON.parse(lead.stdout), {
    hookSpecificOutput: {
      hookEventName: 'PostToolUse',
      additionalContext: 'Use blue.\n\nUse green.',
    },
  });
  assert.deepEqual(await readdir(pending), []);
  const log = (await readFile(join(dir, supplementPaths.log), 'utf8'))
    .trim()
    .split('\n')
    .map((line) => (JSON.parse(line) as { id: string }).id);
  assert.deepEqual(log, ['first', 'second']);
  // Handed over once: the next call gets nothing.
  assert.equal(runHook(dir, { tool_name: 'Bash' }).stdout, '');
});

test('a running lead gets a supplement after its next own tool call, in the same session, and the job is not cancelled', async () => {
  const { events, job } = await started(
    'SUPPLEMENTSUB work for a while',
    'job-supplement-running',
  );
  await until(
    () => job.meta.activity?.count !== undefined && job.meta.activity.count > 1,
    () => job.poll(),
  );
  await job.supplement('s1', 'The owner answered: use blue.');
  await until(
    () => job.meta.state === 'done',
    () => job.poll(),
  );
  const got = await readFile(join(job.dir, 'lead-got.txt'), 'utf8');
  assert.equal(got, `${supplementHeader}\n\nThe owner answered: use blue.`);
  // The subagent's tool calls left it to the lead.
  await assert.rejects(access(join(job.dir, 'subagent-got.txt')));
  // One turn, one session: the lead was never restarted.
  assert.equal((await calls(job.dir)).length, 1);
  const delivered = events.find(({ type }) => type === 'job.supplement');
  assert.ok(delivered?.type === 'job.supplement');
  assert.equal(delivered.supplementId, 's1');
  assert.ok(delivered.delayMs >= 0 && delivered.delayMs < 20_000);
  const result = events.at(-1);
  assert.ok(result?.type === 'job.result');
  assert.equal(result.status, 'done');
  assert.match(result.summary, /The owner answered: use blue\./u);
  assert.ok(!types(events).includes('job.question'));
  assert.equal(job.meta.supplements?.s1, undefined);
});

test('a supplement that comes after the lead’s last tool call goes on in the same session instead of being left behind', async () => {
  const { events, job } = await started(
    'SUPPLEMENTEND work',
    'job-supplement-turn-end',
  );
  await until(
    () => job.meta.activity?.count !== undefined && job.meta.activity.count > 1,
    () => job.poll(),
  );
  await job.supplement('s1', 'Also update the docs.');
  await writeFile(join(job.dir, 'gate'), '');
  await until(
    () => job.meta.state === 'done',
    () => job.poll(),
  );
  const turns = await calls(job.dir);
  assert.equal(turns.length, 2);
  const second = turns[1]!;
  assert.equal(second.args[second.args.indexOf('--resume') + 1], 'session-1');
  assert.equal(second.prompt, `${supplementHeader}\n\nAlso update the docs.`);
  assert.ok(types(events).includes('job.supplement'));
  const result = events.at(-1);
  assert.ok(result?.type === 'job.result');
  assert.equal(result.status, 'done');
  // The round before the supplement stays in the report.
  assert.match(result.summary, /Done before the supplement arrived\./u);
});

test('a job that waits for an answer gets a supplement with the answer; one still queued gets it with its first prompt', async () => {
  const waiting = await started('ASK first', 'job-supplement-waiting');
  await until(
    () => waiting.job.meta.state === 'waiting_input',
    () => waiting.job.poll(),
  );
  await waiting.job.supplement('s1', 'Requirements v2 replace v1.');
  await waiting.job.reply(waiting.job.meta.question!.questionId, 'blue');
  await until(
    () => waiting.job.meta.state === 'done',
    () => waiting.job.poll(),
  );
  const turns = await calls(waiting.job.dir);
  assert.equal(
    turns[1]!.prompt,
    `blue\n\n${supplementHeader}\n\nRequirements v2 replace v1.`,
  );
  assert.ok(types(waiting.events).includes('job.supplement'));

  const queued = await started(
    'Add the feature',
    'job-supplement-queued',
    false,
  );
  await queued.job.supplement('s2', 'Use the new name.');
  await queued.job.start();
  await until(
    () => queued.job.meta.state === 'done',
    () => queued.job.poll(),
  );
  assert.equal(
    (await calls(queued.job.dir))[0]!.prompt,
    `Add the feature\n\n${supplementHeader}\n\nUse the new name.`,
  );
});

test('a supplement accepted before a runner restart is still handed over and reported', async () => {
  const { deps, events, job } = await started(
    'SUPPLEMENT work',
    'job-supplement-restart',
  );
  await job.supplement('s1', 'Use blue.');
  // The runner restarts; the lead runs on detached.
  const loaded = await ClaudeJob.load(deps, job.id);
  await until(
    () => loaded.meta.state === 'done',
    () => loaded.poll(),
  );
  const delivered = events.filter(({ type }) => type === 'job.supplement');
  assert.equal(delivered.length, 1);
  assert.match(
    await readFile(join(job.dir, 'lead-got.txt'), 'utf8'),
    /Use blue\./u,
  );
});

test('a supplement for a job that has ended is refused with job_finished', async () => {
  const { job } = await started('Add the feature', 'job-supplement-ended');
  await until(
    () => job.meta.state === 'done',
    () => job.poll(),
  );
  await assert.rejects(job.supplement('s1', 'Too late.'), {
    code: 'job_finished',
  });
});

test('cancelling a job with a supplement its lead has not got still stops it at once and reports no delivery', async () => {
  driverLimits.killGraceMs = 1_000;
  driverLimits.killCheckMs = 20;
  const { events, job } = await started('SLEEP long', 'job-supplement-cancel');
  await job.supplement('s1', 'Never seen.');
  const before = Date.now();
  await job.cancel('user');
  assert.ok(Date.now() - before < 10_000);
  const result = events.at(-1);
  assert.equal(result?.type === 'job.result' && result.status, 'cancelled');
  assert.ok(!types(events).includes('job.supplement'));
});
