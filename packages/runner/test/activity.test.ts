import type { RunnerDispatch } from '@tsugimori/core/runner-protocol';

import assert from 'node:assert/strict';
import { access, appendFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import type { DriverDeps } from '../src/driver-claude.ts';

import {
  ClaudeJob,
  driverLimits,
  isFinalState,
  withoutCd,
} from '../src/driver-claude.ts';
import { stopPaths } from '../src/lead-hook.ts';
import { driverDeps, runnerFixture, uniqueJobId, until } from './helpers.ts';

type Event = Parameters<DriverDeps['emit']>[0];

const minute = 60_000;
const start = Date.parse('2026-01-05T10:00:00.000Z');

/** A dispatch for the job `name`, under a `uniqueJobId`. */
function dispatch(name: string): RunnerDispatch {
  const jobId = uniqueJobId(name);
  return {
    type: 'job.dispatch',
    requestId: `request-${jobId}`,
    jobId,
    label: 'test',
    repo: null,
    base: 'main',
    branch: null,
    prompt: 'Look',
    agent: { kind: 'claude' },
    timeoutMs: 60 * minute,
    activeMs: 0,
    isolated: false,
    query: true,
    delivery: null,
    commitIdentity: null,
  };
}

/**
 * A job whose turn started at `start` and whose lead process is this test
 * process (so it counts as alive), driven by a clock the test moves. Lines
 * are written to the job's stream as the lead would.
 */
async function runningJob(jobId: string) {
  const fixture = await runnerFixture();
  const clock = { now: start };
  const events: Event[] = [];
  const execs: string[] = [];
  const deps = driverDeps(fixture, events, { now: () => clock.now });
  const backend = deps.backend;
  deps.backend = {
    ...backend,
    exec: (command, options) => {
      execs.push(command);
      return backend.exec(command, options);
    },
  };
  const meta = {
    ...ClaudeJob.newMeta(dispatch(jobId), 0),
    state: 'running' as const,
    turn: 1,
    activity: {
      at: start,
      background: [],
      calls: [],
      count: 1,
      turnEnded: false,
    },
  };
  const job = new ClaudeJob(deps, meta);
  await job.save();
  await writeFile(join(job.dir, 'pid'), `${process.pid}\n`);
  const write = (...lines: Record<string, unknown>[]) =>
    appendFile(
      join(job.dir, 'agent.jsonl'),
      lines.map((line) => JSON.stringify(line) + '\n').join(''),
    );
  /** Moves the clock to `minutes` after the turn started and reads the stream. */
  const at = async (minutes: number) => {
    clock.now = start + minutes * minute;
    await job.poll();
    return job.activity();
  };
  return { at, clock, deps, events, execs, fixture, job, write };
}

const stamp = (minutes: number) =>
  new Date(start + minutes * minute).toISOString();

const toolUse = (
  minutes: number,
  id: string,
  name: string,
  input: Record<string, unknown>,
  parent: null | string = null,
) => ({
  type: 'assistant',
  timestamp: stamp(minutes),
  parent_tool_use_id: parent,
  message: { content: [{ type: 'tool_use', id, name, input }] },
});

const toolResult = (
  minutes: number,
  id: string,
  extra: Record<string, unknown> = {},
) => ({
  type: 'user',
  timestamp: stamp(minutes),
  message: {
    content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }],
  },
  ...extra,
});

const heartbeat = (id: string, seconds: number) => ({
  type: 'tool_progress',
  tool_use_id: `${id}-heartbeat-${seconds}`,
  tool_name: 'Bash',
  parent_tool_use_id: id,
  elapsed_time_seconds: seconds,
  heartbeat: true,
});

test('a foreground command with only heartbeats is quiet; liveness still counts the heartbeats', async () => {
  const { at, execs, job, write } = await runningJob('fg');
  await write(
    toolUse(1, 'bash-1', 'Bash', {
      command: 'corepack pnpm check > $TMPDIR/check.log 2>&1\necho done',
    }),
  );
  assert.deepEqual(await at(1), {
    jobId: job.id,
    quietMs: 0,
    stallId: '2',
    command: {
      text: 'corepack pnpm check > $TMPDIR/check.log 2>&1',
      runningMs: 0,
    },
    turnEnded: false,
  });
  // A heartbeat every 30 seconds, read as it comes.
  for (let second = 30; second <= 600; second += 30) {
    await write(heartbeat('bash-1', second));
    await at(1 + second / 60);
  }
  const activity = job.activity();
  assert.equal(activity?.quietMs, 10 * minute);
  assert.equal(activity?.stallId, '2');
  assert.equal(activity?.command?.runningMs, 10 * minute);
  // The liveness check never ran: each heartbeat showed the agent lives.
  assert.ok(execs.every((command) => !command.startsWith('kill -0')));
  // Without any line for longer, it does check.
  await at(13);
  assert.ok(execs.some((command) => command.startsWith('kill -0')));
  assert.equal(job.meta.state, 'running');
  // The result ends the stall and the command.
  await write(toolResult(13, 'bash-1'));
  const after = await at(14);
  assert.equal(after?.quietMs, minute);
  assert.equal(after?.command, undefined);
  assert.equal(after?.stallId, '3');
});

test('background tasks count once the turn ended; the oldest is the one shown', async () => {
  const { at, job, write } = await runningJob('bg');
  await write(
    toolUse(1, 'bash-bg', 'Bash', {
      command: 'corepack pnpm check',
      run_in_background: true,
    }),
    toolResult(1, 'bash-bg'),
    {
      type: 'system',
      subtype: 'background_tasks_changed',
      tasks: [
        {
          task_id: 'b1',
          task_type: 'local_bash',
          description: 'corepack pnpm check',
        },
      ],
    },
  );
  await at(1);
  await write({
    type: 'system',
    subtype: 'background_tasks_changed',
    tasks: [
      {
        task_id: 'b1',
        task_type: 'local_bash',
        description: 'corepack pnpm check',
      },
      {
        task_id: 'a2',
        task_type: 'local_agent',
        description: 'Review the change',
      },
    ],
  });
  await at(2);
  await write({ type: 'result', subtype: 'success', result: 'Waiting.' });
  await at(3);
  const activity = await at(20);
  assert.deepEqual(activity, {
    jobId: job.id,
    quietMs: 17 * minute,
    stallId: activity?.stallId,
    command: {
      text: 'corepack pnpm check',
      runningMs: 19 * minute,
      background: true,
    },
    turnEnded: true,
  });
  // Once they end, nothing runs.
  await write({
    type: 'system',
    subtype: 'background_tasks_changed',
    tasks: [],
  });
  const ended = await at(21);
  assert.equal(ended?.command, undefined);
  assert.equal(ended?.quietMs, 0);
  // A new round of the lead clears the turn end.
  await write({
    type: 'assistant',
    timestamp: stamp(22),
    message: { content: [{ type: 'text', text: 'Back.' }] },
  });
  assert.equal((await at(22))?.turnEnded, false);
});

const taskStarted = (
  taskId: string,
  toolUseId: string,
  description: string,
) => ({
  type: 'system',
  subtype: 'task_started',
  task_id: taskId,
  tool_use_id: toolUseId,
  description,
  is_backgrounded: true,
  task_type: 'local_bash',
});

const backgroundTasks = (...tasks: { description: string; id: string }[]) => ({
  type: 'system',
  subtype: 'background_tasks_changed',
  tasks: tasks.map(({ description, id }) => ({
    task_id: id,
    task_type: 'local_bash',
    description,
  })),
});

test('a background task shows the command it runs, not the description the lead gave it', async () => {
  const { at, deps, job, write } = await runningJob('described');
  // The order the Claude CLI writes them in.
  await write(
    toolUse(1, 'bash-sleep', 'Bash', {
      command: 'sleep 1080',
      description: 'Wait 18 minutes in background',
      run_in_background: true,
    }),
    backgroundTasks({ id: 'b1', description: 'Wait 18 minutes in background' }),
    taskStarted('b1', 'bash-sleep', 'Wait 18 minutes in background'),
    toolResult(1, 'bash-sleep'),
    { type: 'result', subtype: 'success', result: 'Waiting.' },
  );
  const activity = await at(4);
  assert.deepEqual(activity?.command, {
    text: 'sleep 1080',
    runningMs: 0,
    background: true,
  });
  // A later change of the task list keeps it, and so does a restart.
  await write(
    backgroundTasks(
      { id: 'b1', description: 'Wait 18 minutes in background' },
      { id: 'b2', description: 'Wait more' },
    ),
  );
  await at(5);
  const loaded = await ClaudeJob.load(deps, job.id);
  assert.equal(
    loaded.activity(start + 20 * minute)?.command?.text,
    'sleep 1080',
  );
});

test('a background command without a description or cd shows as before', async () => {
  const { at, write } = await runningJob('plain');
  // Without a description the CLI gives the command as one.
  await write(
    toolUse(1, 'bash-check', 'Bash', {
      command: 'corepack pnpm check',
      run_in_background: true,
    }),
    backgroundTasks({ id: 'b1', description: 'corepack pnpm check' }),
    taskStarted('b1', 'bash-check', 'corepack pnpm check'),
    toolResult(1, 'bash-check'),
  );
  assert.equal((await at(3))?.command?.text, 'corepack pnpm check');
});

test('a background task without its command shows its description', async () => {
  const { at, write } = await runningJob('unmatched');
  // A task whose call the runner did not read, such as one from before it
  // restarted, and one started by another tool.
  await write(
    backgroundTasks({ id: 'b1', description: 'Wait 18 minutes in background' }),
    taskStarted('b1', 'unknown-call', 'Wait 18 minutes in background'),
    toolUse(2, 'agent-1', 'Agent', { prompt: 'Look' }),
    taskStarted('a2', 'agent-1', 'Look around'),
    { type: 'result', subtype: 'success', result: 'Waiting.' },
  );
  assert.deepEqual((await at(4))?.command, {
    text: 'Wait 18 minutes in background',
    runningMs: 0,
    background: true,
  });
});

test('a background command drops its leading cd steps', async () => {
  const { at, write } = await runningJob('cd');
  const command =
    'cd /x/y && cd "a b" && timeout 1500 corepack pnpm check > log 2>&1';
  await write(
    toolUse(1, 'bash-cd', 'Bash', {
      command,
      description: 'Run the checks',
      run_in_background: true,
    }),
    taskStarted('b1', 'bash-cd', 'Run the checks'),
    backgroundTasks({ id: 'b1', description: 'Run the checks' }),
    toolResult(1, 'bash-cd'),
    // Without a description the CLI uses the command, which drops them too.
    backgroundTasks(
      { id: 'b1', description: 'Run the checks' },
      { id: 'b2', description: 'cd /x && sleep 5' },
    ),
  );
  const activity = await at(2);
  assert.equal(
    activity?.command?.text,
    'timeout 1500 corepack pnpm check > log 2>&1',
  );
  assert.equal(withoutCd('cd /x && sleep 5'), 'sleep 5');
  // Only leading steps, and a foreground command keeps them.
  assert.equal(withoutCd('make && cd /x && ls'), 'make && cd /x && ls');
  await write(toolUse(3, 'bash-fg', 'Bash', { command: 'cd /x && make' }));
  assert.deepEqual((await at(3))?.command, {
    text: 'cd /x && make',
    runningMs: 0,
  });
});

test('subagent output and tool results are output; the innermost open call is shown', async () => {
  const { at, write } = await runningJob('sub');
  await write(toolUse(1, 'agent-1', 'Agent', { prompt: 'Look around' }));
  await at(1);
  await write(
    toolUse(4, 'sub-bash', 'Bash', { command: 'grep -r foo .' }, 'agent-1'),
  );
  const activity = await at(5);
  assert.equal(activity?.quietMs, minute);
  assert.deepEqual(activity?.command, {
    text: 'grep -r foo .',
    runningMs: minute,
  });
  await write({
    type: 'system',
    subtype: 'task_progress',
    task_id: 'a1',
    description: 'Look around',
  });
  assert.equal((await at(8))?.quietMs, 0);
  await write(toolResult(9, 'sub-bash'));
  const parent = await at(10);
  assert.equal(parent?.quietMs, minute);
  assert.deepEqual(parent?.command, { text: 'Agent', runningMs: 9 * minute });
});

test('a round the lead scheduled itself is reported until it is due or stopped', async () => {
  const { at, write } = await runningJob('wake');
  await write(
    toolUse(1, 'w1', 'ScheduleWakeup', { delaySeconds: 1200, prompt: 'x' }),
  );
  assert.equal((await at(1))?.wakeInMs, 20 * minute);
  // The tool's result has the time it actually scheduled.
  await write(
    toolResult(1, 'w1', {
      tool_use_result: { scheduledFor: start + 25 * minute },
    }),
    { type: 'result', subtype: 'success', result: 'Later.' },
  );
  const waiting = await at(16);
  assert.equal(waiting?.wakeInMs, 9 * minute);
  assert.equal(waiting?.turnEnded, true);
  assert.equal(waiting?.command, undefined);
  assert.equal((await at(26))?.wakeInMs, undefined);
  await write(toolUse(27, 'w2', 'ScheduleWakeup', { delaySeconds: 600 }));
  assert.equal((await at(27))?.wakeInMs, 10 * minute);
  await write(toolUse(28, 'w3', 'ScheduleWakeup', { stop: true }));
  assert.equal((await at(28))?.wakeInMs, undefined);
});

test('a restarted runner continues the stall it was timing', async () => {
  const { at, deps, job, write } = await runningJob('restart');
  await write(
    toolUse(1, 'bash-1', 'Bash', { command: 'sleep 3600' }),
    toolResult(1, 'bash-1'),
    {
      type: 'system',
      subtype: 'background_tasks_changed',
      tasks: [{ task_id: 'b1', description: 'sleep 3600' }],
    },
    { type: 'result', subtype: 'success', result: 'Waiting.' },
  );
  const before = await at(3);
  assert.ok(before);
  const loaded = await ClaudeJob.load(deps, job.id);
  const later = loaded.activity(start + 20 * minute);
  assert.deepEqual(later, {
    ...before,
    // Lines without their own time count from when they were read.
    quietMs: 17 * minute,
    command: { text: 'sleep 3600', runningMs: 17 * minute, background: true },
  });
  assert.equal(later?.stallId, before.stallId);
});

test('only a running job reports activity', async () => {
  const { job } = await runningJob('states');
  assert.ok(job.activity());
  for (const state of ['queued', 'waiting_input', 'waiting_quota'] as const) {
    job.meta.state = state;
    assert.equal(job.activity(), undefined);
  }
  // A job a runner before this change started has none until its next output.
  job.meta.state = 'running';
  delete job.meta.activity;
  assert.equal(job.activity(), undefined);
});

test('long commands are kept to their first line', async () => {
  const { at, write } = await runningJob('long');
  await write(
    toolUse(1, 'b', 'Bash', { command: `${'x'.repeat(5000)}\nsecond line` }),
  );
  const text = (await at(1))?.command?.text ?? '';
  assert.equal([...text].length, driverLimits.activityTextChars);
  assert.ok(text.endsWith('…'));
});

test('an answered question starts a new stall from the new turn', async () => {
  const fixture = await runnerFixture();
  const events: Event[] = [];
  const job = new ClaudeJob(
    driverDeps(fixture, events),
    ClaudeJob.newMeta({ ...dispatch('asked'), prompt: 'ASK first' }, 0),
  );
  await job.save();
  await job.start();
  await until(
    () => job.meta.state === 'waiting_input',
    () => job.poll(),
  );
  // Waiting for an answer is not a stall.
  assert.equal(job.activity(), undefined);
  const before = job.meta.activity!.count;
  const question = events.find((event) => event.type === 'job.question');
  assert.ok(question?.type === 'job.question');
  await job.reply(question.questionId, 'blue');
  const resumed = job.activity();
  assert.ok(resumed);
  assert.ok(Number(resumed.stallId) > before);
  assert.ok(resumed.quietMs < 5_000);
  assert.equal(resumed.turnEnded, false);
  // The fake lead's second turn ends the job; how does not matter here.
  await until(
    () => isFinalState(job.meta.state),
    () => job.poll(),
  );
});

const agentStarted = (
  taskId: string,
  toolUseId: string,
  description: string,
  background = true,
) => ({
  type: 'system',
  subtype: 'task_started',
  task_id: taskId,
  tool_use_id: toolUseId,
  description,
  subagent_type: 'general-purpose',
  is_backgrounded: background,
  spawn_depth: 1,
  task_type: 'local_agent',
});

const subagentText = (minutes: number, parent: string, text: string) => ({
  type: 'assistant',
  timestamp: stamp(minutes),
  parent_tool_use_id: parent,
  message: { content: [{ type: 'text', text }] },
});

const subagentResult = (
  minutes: number,
  parent: string,
  id: string,
  content: unknown,
) => ({
  type: 'user',
  timestamp: stamp(minutes),
  parent_tool_use_id: parent,
  message: { content: [{ type: 'tool_result', tool_use_id: id, content }] },
});

test('a running subagent shows its task, open tool, latest output line and idle time, and a restart keeps it', async () => {
  const { at, deps, job, write } = await runningJob('subagents');
  // The order the Claude CLI writes them in, for a subagent in the background.
  await write(
    toolUse(1, 'agent-1', 'Agent', {
      description: 'Review the chat page',
      prompt: 'Review it',
      run_in_background: true,
    }),
    agentStarted('a1', 'agent-1', 'Review the chat page'),
    toolResult(1, 'agent-1'),
    { type: 'result', subtype: 'success', result: 'Waiting.' },
    toolUse(
      2,
      'sub-bash',
      'Bash',
      { command: 'cd /x && corepack pnpm test:related\necho done' },
      'agent-1',
    ),
  );
  assert.deepEqual((await at(3))?.subagents, [
    {
      title: 'Review the chat page',
      quietMs: minute,
      tool: 'corepack pnpm test:related',
    },
  ]);
  // Its tool's result ends the tool and is its latest output: the last line.
  await write(
    subagentResult(4, 'agent-1', 'sub-bash', [
      { type: 'text', text: 'ok 1\nok 12 - renders on phones\n\n' },
    ]),
  );
  assert.deepEqual((await at(4))?.subagents, [
    {
      title: 'Review the chat page',
      quietMs: 0,
      output: 'ok 12 - renders on phones',
    },
  ]);
  await write(
    subagentText(5, 'agent-1', 'The page passes.\nNow the console.'),
    toolUse(5, 'sub-read', 'Read', { file_path: '/x/a.ts' }, 'agent-1'),
  );
  assert.deepEqual((await at(8))?.subagents, [
    {
      title: 'Review the chat page',
      quietMs: 3 * minute,
      tool: 'Read',
      output: 'Now the console.',
    },
  ]);
  const loaded = await ClaudeJob.load(deps, job.id);
  assert.deepEqual(loaded.activity(start + 9 * minute)?.subagents, [
    {
      title: 'Review the chat page',
      quietMs: 4 * minute,
      tool: 'Read',
      output: 'Now the console.',
    },
  ]);
});

test('a subagent ends with its task notice, a killed update, or the lead’s result for a foreground one, and is then not listed', async () => {
  const { at, write } = await runningJob('subagents-end');
  await write(
    toolUse(1, 'agent-1', 'Agent', { description: 'One', prompt: 'x' }),
    agentStarted('a1', 'agent-1', 'One'),
    toolResult(1, 'agent-1'),
    toolUse(1, 'agent-2', 'Agent', { description: 'Two', prompt: 'x' }),
    agentStarted('a2', 'agent-2', 'Two'),
    toolResult(1, 'agent-2'),
    toolUse(1, 'agent-3', 'Agent', { description: 'Three', prompt: 'x' }),
    agentStarted('a3', 'agent-3', 'Three', false),
  );
  const titles = async (minutes: number) =>
    ((await at(minutes))?.subagents ?? []).map(({ title }) => title);
  assert.deepEqual(await titles(2), ['One', 'Two', 'Three']);
  await write({
    type: 'system',
    subtype: 'task_notification',
    task_id: 'a1',
    tool_use_id: 'agent-1',
    status: 'completed',
    summary: 'Done',
  });
  assert.deepEqual(await titles(3), ['Two', 'Three']);
  await write({
    type: 'system',
    subtype: 'task_updated',
    task_id: 'a2',
    patch: { status: 'killed', end_time: start },
  });
  assert.deepEqual(await titles(4), ['Three']);
  // A foreground subagent ends with the lead's result for its call.
  await write(toolResult(5, 'agent-3'));
  assert.equal((await at(5))?.subagents, undefined);
});

test('a foreground subagent moved to the background outlives its call’s result, and its progress notice counts as activity', async () => {
  const { at, write } = await runningJob('subagents-moved');
  await write(
    toolUse(1, 'agent-1', 'Agent', { description: 'Long', prompt: 'x' }),
    agentStarted('a1', 'agent-1', 'Long', false),
    {
      type: 'system',
      subtype: 'task_updated',
      task_id: 'a1',
      patch: { is_backgrounded: true },
    },
    toolResult(2, 'agent-1'),
    {
      type: 'system',
      subtype: 'task_progress',
      task_id: 'a1',
      tool_use_id: 'agent-1',
      description: 'Running tests',
      timestamp: stamp(6),
    },
  );
  assert.deepEqual((await at(7))?.subagents, [
    { title: 'Long', quietMs: minute },
  ]);
});

test('a subagent’s lines still count as the lead’s output, so the lead is not quiet while its subagent works', async () => {
  const { at, write } = await runningJob('subagents-busy');
  await write(
    toolUse(0, 'agent-1', 'Agent', { description: 'Tests', prompt: 'x' }),
    agentStarted('a1', 'agent-1', 'Tests', false),
  );
  // The lead waits on its subagent for 6 minutes; the subagent works throughout.
  for (let minutes = 1; minutes <= 6; minutes += 1)
    await write(
      toolUse(minutes, `s${minutes}`, 'Bash', { command: 'ls' }, 'agent-1'),
      subagentResult(minutes, 'agent-1', `s${minutes}`, 'a.ts'),
    );
  const activity = await at(6.5);
  assert.equal(activity?.quietMs, 0.5 * minute);
  assert.equal(activity?.command?.text, 'Agent');
  assert.deepEqual(activity?.subagents, [
    { title: 'Tests', quietMs: 0.5 * minute, output: 'a.ts' },
  ]);
});

/** The lead's Stop hook marking the end of a round at `minutes`. */
const stopHook = (dir: string, minutes: number) =>
  writeFile(join(dir, stopPaths.stopped), String(start + minutes * minute));

const exists = (file: string) =>
  access(file).then(
    () => true,
    () => false,
  );

test('a round the lead ended while its subagent runs is ended before the CLI writes the result, and its subagent’s lines do not reopen it', async () => {
  const { at, job, write } = await runningJob('round-end');
  const waits = join(job.dir, stopPaths.waits);
  await write(
    toolUse(1, 'agent-1', 'Agent', {
      description: 'Segment 1',
      prompt: 'x',
      run_in_background: true,
    }),
    backgroundTasks({ id: 'a1', description: 'Segment 1' }),
    agentStarted('a1', 'agent-1', 'Segment 1'),
    toolResult(1, 'agent-1'),
    {
      type: 'assistant',
      timestamp: stamp(2),
      parent_tool_use_id: null,
      message: { content: [{ type: 'text', text: 'Waiting for segment 1.' }] },
    },
  );
  // Before the hook marks the end, the round is still open.
  assert.equal((await at(2))?.turnEnded, false);
  // The lead's process waits for its own background subagent.
  assert.ok(await exists(waits));
  await stopHook(job.dir, 2);
  assert.equal((await at(3))?.turnEnded, true);
  // The subagent works on; that is not a new round of the lead.
  await write(subagentText(4, 'agent-1', 'Still on it.'));
  assert.equal((await at(4))?.turnEnded, true);
  assert.ok(await exists(waits));
  // Its end notice starts the lead's next round: the hook must let go.
  await write({
    type: 'system',
    subtype: 'task_notification',
    task_id: 'a1',
    tool_use_id: 'agent-1',
    status: 'completed',
    summary: 'Segment 1 done',
  });
  await at(15);
  assert.equal(await exists(waits), false);
  await write(
    { type: 'system', subtype: 'background_tasks_changed', tasks: [] },
    {
      type: 'assistant',
      timestamp: stamp(15),
      parent_tool_use_id: null,
      message: { content: [{ type: 'text', text: 'Merging segment 1.' }] },
    },
  );
  // The lead's own line opens the next round, and an earlier mark is old.
  assert.equal((await at(15))?.turnEnded, false);
  assert.equal(await exists(waits), false);
});

test('only the lead’s own background tasks and a scheduled round keep lead-waits', async () => {
  const { at, job, write } = await runningJob('lead-waits');
  const waits = join(job.dir, stopPaths.waits);
  // A subagent's own background command is not the lead's to wait for.
  await write({
    type: 'system',
    subtype: 'background_tasks_changed',
    tasks: [
      {
        task_id: 'b9',
        task_type: 'local_bash',
        description: 'sleep 60',
        parent_task_id: 'a1',
      },
    ],
  });
  await at(1);
  assert.equal(await exists(waits), false);
  await write(
    toolUse(2, 'w1', 'ScheduleWakeup', { delaySeconds: 600, prompt: 'x' }),
    toolResult(2, 'w1'),
  );
  await at(3);
  assert.ok(await exists(waits));
  // Due: the CLI starts the scheduled round.
  await at(13);
  assert.equal(await exists(waits), false);
});

test('a subagent stopped or killed before it finished is reported with the CLI’s reason; a finished one is not', async () => {
  const { at, events, job, write } = await runningJob('stopped');
  await write(
    toolUse(1, 'agent-1', 'Agent', { description: 'Segment 1', prompt: 'x' }),
    agentStarted('a1', 'agent-1', 'Segment 1'),
    toolUse(1, 'agent-2', 'Agent', { description: 'Segment 2', prompt: 'x' }),
    agentStarted('a2', 'agent-2', 'Segment 2'),
    toolUse(1, 'agent-3', 'Agent', { description: 'Segment 3', prompt: 'x' }),
    agentStarted('a3', 'agent-3', 'Segment 3'),
  );
  await at(1);
  await writeFile(
    join(job.dir, 'agent.err'),
    'Background tasks still running 10m after the last turn (subagent "Segment 1", subagent "Segment 2"); stopping them. Set CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS=0 to wait indefinitely.\n',
  );
  // The order the CLI writes them in when it stops them.
  await write(
    {
      type: 'system',
      subtype: 'task_updated',
      task_id: 'a1',
      patch: { status: 'killed', end_time: start },
    },
    {
      type: 'system',
      subtype: 'task_notification',
      task_id: 'a1',
      tool_use_id: 'agent-1',
      status: 'stopped',
      summary: 'Segment 1',
    },
    {
      type: 'system',
      subtype: 'task_notification',
      task_id: 'a3',
      tool_use_id: 'agent-3',
      status: 'completed',
      summary: 'Done',
    },
  );
  await at(12);
  // Stopped by the lead, with no CLI line naming it.
  await write({
    type: 'system',
    subtype: 'task_notification',
    task_id: 'a2',
    tool_use_id: 'agent-2',
    status: 'stopped',
    summary: 'Stopped by the lead',
  });
  await writeFile(join(job.dir, 'agent.err'), '');
  await at(13);
  const stopped = events.filter(({ type }) => type === 'job.subagent_stopped');
  assert.deepEqual(stopped, [
    {
      type: 'job.subagent_stopped',
      jobId: job.id,
      task: 'Segment 1',
      reason:
        'Background tasks still running 10m after the last turn (subagent "Segment 1", subagent "Segment 2"); stopping them. Set CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS=0 to wait indefinitely.',
    },
    {
      type: 'job.subagent_stopped',
      jobId: job.id,
      task: 'Segment 2',
      reason: 'stopped: Stopped by the lead',
    },
  ]);
});
