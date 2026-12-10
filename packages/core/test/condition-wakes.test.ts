import type { JobRecord } from '@tsugimori/plugin-sdk';
import type { ScheduleCondition, ScheduleRecord } from '@tsugimori/storage';

import { Scheduler } from '@tsugimori/scheduler';
import { SqliteStore } from '@tsugimori/storage-sqlite';
import { Tracer } from '@tsugimori/trace';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import { ConditionWakes } from '../src/condition-wakes.ts';
import {
  Jobs,
  jobStallLimits,
  newJobRecord,
  runnerJobProvider,
} from '../src/jobs.ts';
import { chat, fixture, inbound, until } from './fixtures/gateway.ts';

const minute = 60_000;

function runnerJob(status: JobRecord['status'], chatId = chat.chatId) {
  return newJobRecord({
    adapterId: chat.adapterId,
    chatId,
    label: 'fix #7',
    provider: runnerJobProvider,
    runnerId: 'box',
    startedAt: 1_000,
    status,
    userId: 'owner',
  });
}

function condition(
  store: SqliteStore,
  value: ScheduleCondition,
  prompt: string,
  chatId = chat.chatId,
) {
  const id = crypto.randomUUID();
  assert.ok(
    store.createSchedule(
      {
        adapterId: chat.adapterId,
        chatId,
        id,
        action: { kind: 'agent', prompt },
        address: { chatId },
        target: { chatId },
        createdBy: 'owner',
        deliveryApprovedBy: null,
        mentions: [],
        missed: 'latest',
        nextDueAt: null,
        status: 'active',
        timezone: 'UTC',
        trigger: { kind: 'condition', condition: value },
      },
      20,
    ),
  );
  return id;
}

/**
 * Jobs, the scheduler and condition wake-ups on one store, joined as the
 * gateway joins them: a job's own wake-up carries the to-dos of its chat,
 * and the scheduler runs the others as their own turns (`fired`).
 */
function setup(t: TestContext) {
  const store = new SqliteStore(':memory:');
  store.ensureChat({ ...chat, kind: 'dm', title: null }, true);
  store.ensureChat(
    { adapterId: chat.adapterId, chatId: 'other', kind: 'dm', title: null },
    true,
  );
  const trace = new Tracer(store, { ringSize: 500 });
  let now = 10 * minute;
  const fired: { firing: unknown; schedule: ScheduleRecord }[] = [];
  const woken: { condition?: string; messageId: string; text: string }[] = [];
  const scheduler = new Scheduler({
    store,
    now: () => now,
    approve: async () => undefined,
    attachedAdapters: () => [chat.adapterId],
    canSchedule: () => true,
    deliver: async (schedule) => {
      fired.push({
        schedule,
        firing:
          schedule.trigger.kind === 'condition'
            ? schedule.trigger.fired
            : undefined,
      });
      return 'sent';
    },
    isOwner: () => true,
    logError: (_event, _id, error) => {
      throw error;
    },
    mentionSyntax: () => undefined,
    model: () => 'm',
    primaryOwner: () => 'owner',
    settings: () => ({ timezone: 'UTC' }),
    conditionOpen: (value) =>
      value.event === 'startup' ||
      !['done', 'failed', 'cancelled', 'timed_out', 'interrupted'].includes(
        store.getJob(value.jobId)?.status ?? 'done',
      ),
  });
  const conditions = new ConditionWakes({
    log: () => {},
    now: () => now,
    scheduler,
    store,
    sameChat: (a, b) => a.adapterId === b.adapterId && a.chatId === b.chatId,
  });
  const jobs = new Jobs({
    locale: () => 'en',
    log: () => {},
    now: () => now,
    redact: (text) => text,
    store,
    trace,
    wake: async (job, { condition: event, text }, messageId) => {
      const merged = event
        ? conditions.fire(event, messageId, { job, into: job })
        : [];
      woken.push({
        condition: event,
        messageId,
        text: text + conditions.text(merged),
      });
      conditions.settle(merged, 'dispatched');
      return 'dispatched';
    },
    conditionEvent: (job, event, key) => conditions.fire(event, key, { job }),
    ended: (job) => scheduler.endJobConditions(job.id),
    quiet: (job, quietMs, stallId) =>
      conditions.fire('job_no_progress', `job:${job.id}:quiet:${stallId}`, {
        job,
        holds: (value) =>
          value.event === 'job_no_progress' &&
          quietMs >= value.minutes * minute,
      }),
  });
  t.after(async () => {
    jobs.close();
    await trace.flush();
    store.close();
  });
  const settled = async () => {
    for (let i = 0; i < 5; i++) await new Promise(setImmediate);
  };
  return {
    advance: (ms: number) => {
      now += ms;
    },
    fired,
    jobs,
    settled,
    store,
    woken,
  };
}

test('a stall condition wakes once per stall with the job facts, again after new activity, and ends with the job', async (t) => {
  const f = setup(t);
  const job = f.jobs.create(runnerJob('running'), 50, () => 'limit');
  f.jobs.event(job.id, 'progress', 'Tests written', null, 1);
  const here = condition(
    f.store,
    { event: 'job_stalled', jobId: job.id },
    'Check what holds the lead',
  );
  const elsewhere = condition(
    f.store,
    { event: 'job_stalled', jobId: job.id },
    'Tell the other chat',
    'other',
  );
  const stall = async (stallId: string, quietMs: number) => {
    f.jobs.recordActivity({
      jobId: job.id,
      quietMs,
      stallId,
      turnEnded: false,
    });
    await f.jobs.wakeStalled(job.id);
    await f.settled();
  };
  // Below the gateway's stall limit nothing wakes.
  await stall('1', jobStallLimits.wakeAfterMs - minute);
  assert.equal(f.woken.length, 0);
  await stall('1', jobStallLimits.wakeAfterMs);
  assert.equal(f.woken.length, 1);
  const [wake] = f.woken;
  assert.equal(wake!.condition, 'job_stalled');
  // The to-do of this chat rides on the existing stall wake-up.
  assert.match(
    wake!.text,
    new RegExp(
      `\\[Condition wake-up #${here.slice(0, 6)}\\] Job ${job.id} has had no output from its lead for 15 minutes .*\\nJob ${job.id}: status=running, last progress \\d{4}-.*Z\\.\\n.*\\nCheck what holds the lead\\nThis wake-up comes again on the next occurrence until the job ends\\.$`,
      'su',
    ),
  );
  // The other chat's to-do runs as its own turn with the same facts.
  assert.deepEqual(
    f.fired.map(({ schedule }) => schedule.id),
    [elsewhere],
  );
  // The same stall does not wake again; both watches stay active.
  await stall('1', jobStallLimits.wakeAfterMs + minute);
  assert.equal(f.woken.length, 1);
  assert.equal(f.fired.length, 1);
  assert.equal(f.store.getSchedule(here)?.status, 'active');
  assert.equal(f.store.getSchedule(elsewhere)?.status, 'active');
  // New activity starts a new stall, which wakes once more.
  f.advance(minute);
  await stall('2', jobStallLimits.wakeAfterMs);
  assert.equal(f.woken.length, 2);
  assert.ok(f.woken[1]!.text.includes('Check what holds the lead'));
  assert.equal(f.fired.length, 2);
  // The end of the job ends both watches.
  await f.jobs.transition(job.id, 'done', { reason: null });
  assert.equal(f.store.getSchedule(here)?.status, 'done');
  assert.equal(f.store.getSchedule(elsewhere)?.status, 'done');
});

test('a no-progress condition wakes once per quiet stretch of the lead and its subagents, again after new activity, and ends with the job', async (t) => {
  const f = setup(t);
  const job = f.jobs.create(runnerJob('running'), 50, () => 'limit');
  f.jobs.event(job.id, 'progress', 'Tests written', null, 1);
  const id = condition(
    f.store,
    { event: 'job_no_progress', jobId: job.id, minutes: 3 },
    'Look at what the job is stuck on',
  );
  // The runner's quiet time counts the subagents' output, so a lead that
  // waits for a working subagent reports a short quiet time.
  const report = async (stallId: string, quietMs: number) => {
    f.jobs.recordActivity({
      jobId: job.id,
      quietMs,
      stallId,
      turnEnded: false,
    });
    f.jobs.watchQuiet(job.id);
    await f.settled();
  };
  await report('1', 1 * minute);
  await report('1', 2 * minute);
  assert.equal(f.fired.length, 0);
  await report('1', 3 * minute);
  assert.equal(f.fired.length, 1);
  const firing = f.fired[0]!.firing as {
    jobStatus: string;
    lastProgressAt: number;
  };
  assert.equal(firing.jobStatus, 'running');
  assert.equal(typeof firing.lastProgressAt, 'number');
  // The same quiet stretch wakes once.
  await report('1', 4 * minute);
  assert.equal(f.fired.length, 1);
  // New output starts another stretch, which wakes again after 3 minutes.
  f.advance(2 * minute);
  await report('2', 1 * minute);
  assert.equal(f.fired.length, 1);
  await report('2', 3 * minute);
  assert.equal(f.fired.length, 2);
  assert.equal(f.store.getSchedule(id)?.status, 'active');
  await f.jobs.transition(job.id, 'done', { reason: null });
  assert.equal(f.store.getSchedule(id)?.status, 'done');
});

test('a quota condition wakes each time the job resumes after its usage limit, until it ends', async (t) => {
  const f = setup(t);
  const job = f.jobs.create(runnerJob('running'), 50, () => 'limit');
  const id = condition(
    f.store,
    { event: 'job_quota_resumed', jobId: job.id },
    'Continue the review',
  );
  for (let round = 1; round <= 2; round++) {
    await f.jobs.transition(job.id, 'waiting_quota', { from: ['running'] });
    await f.settled();
    assert.equal(f.fired.length, round - 1, 'pausing does not wake');
    f.advance(minute);
    await f.jobs.transition(job.id, 'running', { from: ['waiting_quota'] });
    await f.settled();
    assert.equal(f.fired.length, round);
    assert.deepEqual(
      (f.fired.at(-1)!.firing as { jobStatus: string }).jobStatus,
      'running',
    );
    assert.equal(f.store.getSchedule(id)?.status, 'active');
  }
  // Resuming after a question is not a quota resume.
  await f.jobs.transition(job.id, 'waiting_input', { from: ['running'] });
  await f.jobs.transition(job.id, 'running', { from: ['waiting_input'] });
  await f.settled();
  assert.equal(f.fired.length, 2);
  await f.jobs.transition(job.id, 'done', { reason: null });
  assert.equal(f.store.getSchedule(id)?.status, 'done');
});

test('an end condition of a job ended without a wake-up runs on its own', async (t) => {
  const f = setup(t);
  const job = f.jobs.create(runnerJob('running'), 50, () => 'limit');
  const id = condition(
    f.store,
    { event: 'job_ended', jobId: job.id },
    'Report the cancelled job',
  );
  await f.jobs.transition(job.id, 'cancelled', { silent: true });
  await f.settled();
  assert.equal(f.woken.length, 0);
  assert.deepEqual(
    f.fired.map(({ schedule }) => schedule.id),
    [id],
  );
  assert.equal(f.store.getSchedule(id)?.status, 'done');
});

/** A gateway whose agent records each turn's message and runs `tool <name> <json>`. */
async function gatewayFixture(t: TestContext, jobs: JobRecord[]) {
  const prompts: string[] = [];
  const results: unknown[] = [];
  const ids: Record<string, string> = {};
  const f = await fixture(
    t,
    async function* (request) {
      const prompt = request.context.findLast(
        ({ source }) => source === 'message',
      )?.content;
      if (typeof prompt !== 'string') return;
      prompts.push(prompt);
      const call = /^tool (\S+) ([\s\S]+)$/u.exec(prompt);
      if (call)
        results.push(
          await request.tools
            .find(({ name }) => name === call[1])!
            .run(JSON.parse(call[2]!))
            .catch((error: Error) => ({ error: error.message })),
        );
      yield { type: 'text.final', text: 'Done' };
    },
    true,
    {
      beforeStart(store) {
        store.ensureChat({ ...chat, kind: 'dm', title: null }, true);
        for (const job of jobs) {
          store.createJob(job, { chat: 50, total: 50 });
          if (job.status === 'waiting_input')
            store.addJobEvent({
              jobId: job.id,
              seq: 1,
              kind: 'question',
              text: 'Which API?',
              data: { questionId: 'q1' },
              at: 2_000,
            });
          if (job.status === 'done')
            store.updateJob(job.id, { endedAt: 2_000 });
        }
        ids.end = condition(
          store,
          { event: 'job_ended', jobId: jobs[0]!.id },
          'Merge it and report',
        );
        if (jobs[0]!.status === 'waiting_input')
          ids.question = condition(
            store,
            { event: 'job_question', jobId: jobs[0]!.id },
            'Answer from the ticket',
          );
      },
    },
  );
  const tool = async (messageId: string, name: string, args: object) => {
    const before = results.length;
    await f.platform.emit(
      inbound(messageId, `tool ${name} ${JSON.stringify(args)}`),
    );
    await until(t, () => results.length > before);
    await f.gateway.idle();
    return results.at(-1) as { error?: string; summary?: string };
  };
  return { ...f, ids, prompts, tool };
}

test('a job end wakes once with the result and the end to-do in the same turn', async (t) => {
  const job = runnerJob('done');
  const f = await gatewayFixture(t, [job]);
  await until(t, () => f.prompts.length === 1);
  await f.gateway.idle();
  const [prompt] = f.prompts;
  assert.ok(prompt!.startsWith('[Runner job finished]'), prompt);
  assert.ok(prompt!.includes(`Job ${job.id} has ended`), prompt);
  assert.ok(prompt!.includes('Merge it and report'), prompt);
  assert.equal(f.store.getSchedule(f.ids.end!)?.status, 'done');
  await new Promise((resolve) => setTimeout(resolve, 1_100));
  await f.gateway.idle();
  assert.equal(f.prompts.length, 1);
});

test('a job question fires only the question condition; the end condition waits for the end', async (t) => {
  const job = runnerJob('waiting_input');
  const f = await gatewayFixture(t, [job]);
  await until(t, () => f.prompts.length === 1);
  await new Promise((resolve) => setTimeout(resolve, 1_100));
  await f.gateway.idle();
  assert.equal(f.prompts.length, 1);
  const [prompt] = f.prompts;
  assert.ok(prompt!.startsWith('[Runner job question]'), prompt);
  assert.ok(prompt!.includes('Answer from the ticket'), prompt);
  assert.ok(!prompt!.includes('Merge it and report'), prompt);
  assert.equal(f.store.getSchedule(f.ids.question!)?.status, 'done');
  assert.equal(f.store.getSchedule(f.ids.end!)?.status, 'active');
  // schedule.list shows the condition and the to-do.
  const listed = await f.tool('list', 'schedule.list', {});
  assert.match(
    listed.summary!,
    new RegExp(`When job ${job.id} ends .*Merge it and report`, 'u'),
  );
});

test('schedule.create checks a job condition against the jobs of this chat', async (t) => {
  const running = runnerJob('running');
  const ended = runnerJob('done');
  const f = await gatewayFixture(t, [running, ended]);
  await until(t, () => f.prompts.length === 1);
  await f.gateway.idle();
  const created = await f.tool('a', 'schedule.create', {
    action: { kind: 'agent', prompt: 'Report' },
    trigger: {
      kind: 'condition',
      event: 'job_stalled',
      jobId: running.id.slice(0, 8),
    },
  });
  assert.equal(created.error, undefined);
  const saved = f.store
    .listSchedules(chat)
    .find(
      ({ trigger }) =>
        trigger.kind === 'condition' &&
        trigger.condition.event === 'job_stalled',
    );
  // A short job ID is stored in full.
  assert.deepEqual(saved?.trigger, {
    kind: 'condition',
    condition: { event: 'job_stalled', jobId: running.id },
  });
  assert.equal(saved?.nextDueAt, null);
  // Without minutes, no progress means 10 minutes.
  await f.tool('a2', 'schedule.create', {
    action: { kind: 'agent', prompt: 'Report' },
    trigger: { kind: 'condition', event: 'job_no_progress', jobId: running.id },
  });
  assert.ok(
    f.store
      .listSchedules(chat)
      .some(
        ({ trigger }) =>
          trigger.kind === 'condition' &&
          trigger.condition.event === 'job_no_progress' &&
          trigger.condition.minutes === 10,
      ),
  );
  assert.equal(saved?.deliveryApprovedBy, null);
  assert.match(
    (
      await f.tool('b', 'schedule.create', {
        action: { kind: 'agent', prompt: 'Report' },
        trigger: { kind: 'condition', event: 'job_ended', jobId: ended.id },
      })
    ).error!,
    /already ended/u,
  );
  assert.match(
    (
      await f.tool('c', 'schedule.create', {
        action: { kind: 'message', text: 'Hi' },
        trigger: { kind: 'condition', event: 'startup' },
      })
    ).error!,
    /agent action/u,
  );
  assert.match(
    (
      await f.tool('d', 'schedule.create', {
        action: { kind: 'agent', prompt: 'Report' },
        trigger: { kind: 'condition', event: 'job_ended' },
      })
    ).error!,
    /needs jobId/u,
  );
});
