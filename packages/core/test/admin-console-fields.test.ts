import type { ChatRef, TaskExecution } from '@tsugimori/plugin-sdk';
import type { TaskRecord } from '@tsugimori/storage';
import type { TestContext } from 'node:test';

import { SqliteStore } from '@tsugimori/storage-sqlite';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { adminReader } from '../src/admin.ts';

const chat: ChatRef = { adapterId: 'tg', chatId: 'group' };
const day = Date.UTC(2026, 11, 10);

function setup(t: TestContext) {
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  const reader = adminReader({
    agentInfo: () => ({ isDefault: true, login: 'signed-in', state: 'ready' }),
    config: () =>
      ({
        agents: [{ id: 'agent', kind: 'fake' }],
        locale: 'en',
        platforms: [{ id: 'tg', kind: 'telegram' }],
        timezone: 'UTC',
      }) as never,
    details: {} as never,
    globalMemory: async () => [],
    isOwner: () => false,
    ingress: () => ({ probe: { state: 'unconfigured' }, publications: [] }),
    platforms: () => [],
    reloadListeners: new Set(),
    route: (() => ({
      agentId: 'agent',
      isDefault: true,
      model: {},
      thinking: {},
      serviceTier: {},
    })) as never,
    store,
    workspace: '/nonexistent',
  });
  store.ensureChat({ ...chat, kind: 'group', title: 'Group' }, true);
  const message = (id: string, userId: string, display: string | null) =>
    store.recordInbound(
      { ...chat, kind: 'group', title: 'Group' },
      { ...chat, userId, display },
      {
        ...chat,
        userId,
        messageId: id,
        text: 'please ' + id,
        direction: 'inbound',
        raw: null,
        replyTo: null,
        threadId: null,
      },
    )!;
  const task = (id: string, fields: Partial<TaskRecord> = {}) => {
    const record: TaskRecord = {
      ...chat,
      id,
      createdAt: day + 1000,
      sourceMessageId: 'source-' + id,
      status: 'completed',
      startedAt: day + 1100,
      finishedAt: day + 2000,
      agentId: 'agent',
      model: 'model',
      ...fields,
    };
    store.createTask(record);
    return record;
  };
  const execution = (
    session: TaskExecution['refs']['session'],
    outcome: TaskExecution['outcome'] = { kind: 'delivered' },
  ): TaskExecution => ({
    agent: null,
    input: [],
    output: null,
    refs: {
      tsugimori: { commit: 'unknown' },
      history: {},
      session,
      order: [],
    },
    outcome,
    timing: {
      queuedMs: 0,
      contextMs: 0,
      agentMs: 1,
      toolsMs: 0,
      deliveryMs: 1,
      totalMs: 2,
    },
    supplements: [],
  });
  const silent = (taskId: string, attrs: Record<string, unknown> = {}) =>
    store.writeTraceSpans([
      {
        name: 'outbound.silent',
        attrs: { taskId, reply: 'silent', ...attrs },
        startedAt: day + 1500,
        endedAt: day + 1500,
        durationMs: 0,
        status: 'ok',
      },
    ]);
  return { execution, message, reader, silent, store, task };
}

test('the overview counts today’s silent tasks and the queued and running tasks', (t) => {
  const { reader, silent, task } = setup(t);
  const now = day + 10_000;
  assert.deepEqual(reader.overview(now).tasks, { queued: 0, running: 0 });
  assert.equal(reader.overview(now).totals.silentToday, 0);
  task('silent');
  silent('silent');
  // A fallback reply is not silent, and only completed tasks of today count.
  task('fallback');
  silent('fallback', { fallback: true });
  task('failed', { status: 'failed' });
  silent('failed');
  task('yesterday', { createdAt: day - 1000 });
  silent('yesterday');
  task('queued', { status: 'queued', startedAt: null, finishedAt: null });
  task('running', { status: 'running', finishedAt: null });
  task('sending', { status: 'sending', finishedAt: null });
  const overview = reader.overview(now);
  assert.equal(overview.totals.silentToday, 1);
  assert.deepEqual(overview.tasks, { queued: 1, running: 1 });
  assert.equal(
    reader.tasks({ limit: 25 }).filter((row) => row.silent).length,
    2,
    'the list marks the same silent span, whatever the day',
  );
});

test('an agent’s recent tasks carry their creation and start times', (t) => {
  const { reader, task } = setup(t);
  task('recent');
  assert.deepEqual(
    reader
      .agents(day + 10_000)[0]!
      .recent.map(({ createdAt, id, startedAt }) => ({
        createdAt,
        id,
        startedAt,
      })),
    [{ createdAt: day + 1000, id: 'recent', startedAt: day + 1100 }],
  );
});

test('task list rows and the task page name the sender, and rows carry the error code', async (t) => {
  const { execution, message, reader, store, task } = setup(t);
  message('source-named', 'u1', 'Ken');
  message('source-unnamed', 'u2', null);
  task('named', { status: 'failed' });
  store.saveTaskExecution(
    'named',
    execution(
      { mode: 'new' },
      {
        kind: 'failed',
        error: { code: 'rate_limit', message: 'slow down', stage: 'agent' },
      },
    ),
  );
  task('unnamed');
  store.saveTaskExecution('unnamed', execution({ mode: 'new' }));
  task('unrecorded');
  const rows = new Map(reader.tasks({ limit: 25 }).map((row) => [row.id, row]));
  assert.equal(rows.get('named')?.sender, 'Ken');
  assert.equal(rows.get('named')?.errorCode, 'rate_limit');
  assert.equal(rows.get('unnamed')?.sender, null);
  assert.equal(rows.get('unnamed')?.errorCode, null);
  assert.equal(rows.get('unrecorded')?.sender, null);
  assert.equal(rows.get('unrecorded')?.errorCode, null);
  assert.equal((await reader.task('named'))?.sender, 'Ken');
  assert.equal((await reader.task('unnamed'))?.sender, null);
});

test('a task’s turn counts the turns of its agent session and is absent when unknown', async (t) => {
  const { execution, reader, store, task } = setup(t);
  const turn = async (id: string) => (await reader.task(id))?.task.turn;
  const run = (id: string, session: TaskExecution['refs']['session']) => {
    task(id);
    store.saveTaskExecution(id, execution(session));
  };
  // A task recorded before turns were resumes a session with no known turn.
  run('older', { mode: 'resumed', sessionId: 's0', previousSessionId: 's0' });
  run('first', { mode: 'new', sessionId: 's1' });
  run('second', { mode: 'resumed', sessionId: 's1', previousSessionId: 's1' });
  // A checkpoint resume continues in a new copy of the session.
  run('copy', {
    mode: 'resumed',
    sessionId: 's2',
    previousSessionId: 's1',
    resumedAt: 'checkpoint',
  });
  run('fork', { mode: 'fork', sessionId: 's3', previousSessionId: 's2' });
  run('ephemeral', { mode: 'ephemeral' });
  run('pending', { mode: 'new' });
  assert.equal(await turn('older'), undefined);
  assert.equal(await turn('first'), 1);
  assert.equal(await turn('second'), 2);
  assert.equal(await turn('copy'), 3);
  assert.equal(await turn('fork'), 4);
  assert.equal(await turn('ephemeral'), undefined);
  assert.equal(await turn('pending'), undefined);
  assert.equal('turn' in (await reader.task('older'))!.task, false);
});

test('the chat page counts all of the chat’s tasks and lists each message’s trigger decisions', (t) => {
  const { message, reader, store, task } = setup(t);
  const source = message('source-retried', 'u1', 'Ken');
  for (let index = 0; index < 3; index++) task('task-' + index);
  task('other', { chatId: 'other' });
  const decision = {
    ...chat,
    messageId: 'source-retried',
    at: day,
    triggered: false,
    reason: 'not-addressed' as const,
  };
  store.saveTrigger(decision, source.seq);
  store.saveTrigger(
    { ...decision, at: day + 1, reason: 'duplicate' },
    source.seq,
  );
  store.saveTrigger(
    {
      ...decision,
      at: day + 2,
      reason: 'manual',
      triggered: true,
      taskId: 'task-0',
    },
    source.seq,
  );
  const conversation = reader.chat(chat)!;
  assert.equal(conversation.taskCount, 3);
  const [retried] = conversation.messages;
  assert.deepEqual(
    retried?.triggers?.map(({ at, reason }) => ({ at, reason })),
    [
      { at: day, reason: 'not-addressed' },
      { at: day + 2, reason: 'manual' },
    ],
  );
  assert.equal(retried?.trigger?.reason, 'manual');
});

test('approvals list their stored summary, and older approvals have none', (t) => {
  const { reader, store, task } = setup(t);
  task('asking');
  const approval = {
    ...chat,
    taskId: 'asking',
    action: 'exec.run',
    resource: { type: 'global' as const },
    requester: 'u1',
    approverId: null,
    continuation: null,
    expiresAt: null,
    requestedAt: day,
    promptMessageId: null,
    promptFormat: null,
    decidedAt: null,
    decidedBy: null,
  };
  store.createApproval({
    ...approval,
    id: 'new',
    status: 'pending',
    summary: 'Run the nightly backup',
  });
  store.createApproval({ ...approval, id: 'old', status: 'denied' });
  const conversation = reader.chat(chat)!;
  assert.deepEqual(
    conversation.approvals?.map(({ id, summary }) => ({ id, summary })),
    [{ id: 'new', summary: 'Run the nightly backup' }],
  );
  assert.deepEqual(
    conversation.recentApprovals?.map(({ id, summary }) => ({ id, summary })),
    [{ id: 'old', summary: null }],
  );
  assert.deepEqual(
    reader
      .approvals()
      .approvals.map(({ id, summary }) => ({ id, summary }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    [
      { id: 'new', summary: 'Run the nightly backup' },
      { id: 'old', summary: null },
    ],
  );
});

test('a pending schedule approval’s summary is worded when the console reads it, and an ended one shows the sentence written when it ended', (t) => {
  const { reader, store, task } = setup(t);
  task('asking');
  const now = Date.now();
  store.createApproval({
    ...chat,
    id: 'schedule',
    taskId: 'asking',
    action: 'schedule.create',
    resource: { type: 'global' },
    requester: 'u1',
    approverId: null,
    continuation: null,
    expiresAt: now + 2 * 86_400_000,
    requestedAt: now,
    promptMessageId: null,
    promptFormat: null,
    decidedAt: null,
    decidedBy: null,
    status: 'pending',
    scheduleSummary: {
      content: 'Go',
      dueAt: now + 86_400_000,
      kind: 'message',
      place: { kind: 'here' },
    },
  });
  const [approval] = reader.chat(chat)!.approvals!;
  const clock = new Date(now).toISOString().slice(11, 16);
  assert.equal(
    approval?.summary,
    `Tomorrow at ${clock} in this chat, remind “Go” (once)`,
  );
  assert.equal(
    approval?.confirmSummary,
    `Tomorrow at ${clock} in this chat, remind “Go”`,
  );
  assert.equal(
    reader.approvals().approvals.find(({ id }) => id === 'schedule')?.summary,
    approval?.summary,
  );
  // Once decided the console shows the sentence written then, with dates.
  store.setScheduleSummaryWording(() => 'written when it ended');
  store.decideApproval('schedule', {
    decidedAt: now,
    decidedBy: 'owner',
    status: 'denied',
  });
  const decided = setupReaderLater(reader, now + 3 * 86_400_000);
  const ended = decided.find(({ id }) => id === 'schedule');
  assert.equal(ended?.summary, 'written when it ended');
  assert.equal(ended?.confirmSummary, undefined);
});

/** The console's recently decided approvals as read at `at`. */
function setupReaderLater(reader: ReturnType<typeof adminReader>, at: number) {
  const real = Date.now;
  Date.now = () => at;
  try {
    return reader.chat(chat)!.recentApprovals ?? [];
  } finally {
    Date.now = real;
  }
}
