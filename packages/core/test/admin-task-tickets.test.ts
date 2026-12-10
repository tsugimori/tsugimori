import type { ChatRef } from '@tsugimori/plugin-sdk';
import type { TaskRecord } from '@tsugimori/storage';
import type { TestContext } from 'node:test';

import { workAdapterId } from '@tsugimori/storage';
import { SqliteStore } from '@tsugimori/storage-sqlite';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';

import { adminReader } from '../src/admin.ts';

const chat: ChatRef = { adapterId: 'tg', chatId: 'group' };

function setup(t: TestContext) {
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  const reader = adminReader({
    agentInfo: () => ({ isDefault: true, login: 'signed-in', state: 'ready' }),
    config: () =>
      ({ agents: [], locale: 'en', platforms: [], timezone: 'UTC' }) as never,
    details: {} as never,
    globalMemory: async () => [],
    isOwner: () => false,
    ingress: () => ({ probe: { state: 'unconfigured' }, publications: [] }),
    platforms: () => [],
    reloadListeners: new Set(),
    route: (() => ({
      agentId: undefined,
      isDefault: true,
      model: {},
      thinking: {},
      serviceTier: {},
    })) as never,
    store,
    workspace: '/nonexistent',
  });
  const ticket = (title: string) =>
    store.createTicket({
      kind: 'dev',
      title,
      status: 'todo',
      parentId: null,
      project: null,
      originAdapterId: null,
      originChatId: null,
      originMessageId: null,
      visibility: 'owner',
      mixed: false,
      homeAdapterId: null,
      homeChatId: null,
      createdAt: 1,
      updatedAt: 1,
      closedAt: null,
    }).id;
  const task = (id: string, ref: ChatRef = chat): TaskRecord => {
    const record: TaskRecord = {
      ...ref,
      id,
      createdAt: 1,
      sourceMessageId: 'source-' + id,
      status: 'sent',
      startedAt: 1,
      finishedAt: 2,
      agentId: 'agent',
      model: 'model',
    };
    store.createTask(record);
    return record;
  };
  const tickets = async (id: string) =>
    (await reader.task(id))!.tickets.map(({ id: ticketId }) => ticketId);
  return { reader, store, task, ticket, tickets };
}

test('a work chat task belongs to its ticket', async (t) => {
  const { task, ticket, tickets, reader } = setup(t);
  const id = ticket('Timeline events');
  task('work', { adapterId: workAdapterId, chatId: String(id) });
  assert.deepEqual((await reader.task('work'))!.tickets, [
    { id, title: 'Timeline events' },
  ]);
  task('plain');
  assert.deepEqual(await tickets('plain'), []);
});

test('a task belongs to the tickets of the runner jobs it started', async (t) => {
  const { store, task, ticket, tickets } = setup(t);
  const first = ticket('First');
  const second = ticket('Second');
  task('starter');
  for (const [id, ticketId] of [
    ['j1', second],
    ['j2', first],
    ['j3', second],
  ] as const)
    store.createJob(
      {
        ...chat,
        id,
        threadId: null,
        userId: 'owner',
        taskId: 'starter',
        provider: 'runner',
        runnerId: 'box',
        label: 'job',
        status: 'done',
        exitCode: null,
        output: '',
        startedAt: 1,
        endedAt: 2,
        notifiedAt: null,
        ticketId,
        stateReason: null,
        then: null,
        request: null,
        sessionId: null,
        branch: null,
        baseSha: null,
        headSha: null,
        result: null,
        activeMs: 0,
        timeoutMs: 1,
        display: null,
        lastSeq: 0,
      },
      { chat: 10, total: 10 },
    );
  assert.deepEqual(await tickets('starter'), [first, second]);
});

test('a task belongs to the ticket of its triggering message', async (t) => {
  const { store, task, ticket, tickets } = setup(t);
  const id = ticket('Message ticket');
  const message = store.recordInbound(
    { ...chat, kind: 'group', title: null },
    { ...chat, userId: 'member', display: null },
    {
      ...chat,
      userId: 'member',
      messageId: 'source-triggered',
      text: 'please fix',
      direction: 'inbound',
      raw: null,
      replyTo: null,
      threadId: null,
    },
  )!;
  store.setMessageTicket(message.seq, id);
  task('triggered');
  assert.deepEqual(await tickets('triggered'), [id]);
});

test('a task belongs to the tickets its ticket tool calls name, even in truncated arguments', async (t) => {
  const { store, task, ticket, tickets } = setup(t);
  const ids = ['A', 'B', 'C', 'D', 'E', 'F'].map(ticket);
  task('tools');
  const call = (name: string, args: string | null) =>
    store.createToolCall({
      taskId: 'tools',
      approvalId: null,
      args,
      callId: null,
      name,
      startedAt: 1,
      endedAt: 2,
      status: 'ok',
      result: null,
    });
  call('ticket.status', `{"ticket":${ids[0]},"status":"done"}`);
  call('ticket.merge', `{"items":[{"from":"#${ids[1]}","into":"${ids[2]}"}]}`);
  // Recorded arguments keep the beginning and end of a long field.
  call(
    'ticket.split',
    `{"parent": ${ids[3]}, "summary":"long…[1200 chars omitted]…end"`,
  );
  // Other tools and refs that are not the task's ticket do not count.
  call('memory.add', `{"ticket":${ids[4]}}`);
  call('ticket.open', `{"distinctFrom":[${ids[5]}],"title":"New"}`);
  call('ticket.get', null);
  assert.deepEqual(await tickets('tools'), ids.slice(0, 4));
});

test('ticket references to tickets that do not exist are dropped', async (t) => {
  const { store, task, ticket, tickets } = setup(t);
  const id = ticket('Exists');
  task('missing', { adapterId: workAdapterId, chatId: '999' });
  store.createToolCall({
    taskId: 'missing',
    approvalId: null,
    args: `{"ticket":"#${id}"}`,
    callId: null,
    name: 'ticket.get',
    startedAt: 1,
    endedAt: 2,
    status: 'ok',
    result: null,
  });
  assert.deepEqual(await tickets('missing'), [id]);
});

test('task detail reports a record that retention pruned', async (t) => {
  const { store, task, reader } = setup(t);
  for (const id of ['a-old', 'b-new']) {
    task(id);
    store.saveTaskExecution(id, {
      agent: null,
      input: [],
      output: randomBytes(8000).toString('base64'),
      refs: {
        tsugimori: { commit: 'unknown' },
        history: {},
        session: { mode: 'new' },
        order: [],
      },
      outcome: { kind: 'delivered' },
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
  }
  assert.equal((await reader.task('a-old'))!.pruned, false);
  store.pruneRecords(Math.floor(store.recordUsage().bytes * 0.8));
  assert.equal((await reader.task('a-old'))!.pruned, true);
  assert.equal((await reader.task('b-new'))!.pruned, false);
});

test('the overview counts queued and running runner jobs', (t) => {
  const { store, reader } = setup(t);
  assert.deepEqual(reader.overview(Date.now()).jobs, {
    queued: 0,
    running: 0,
  });
  for (const [id, status] of [
    ['q', 'queued'],
    ['r', 'running'],
    ['w', 'waiting_input'],
  ] as const)
    store.createJob(
      {
        ...chat,
        id,
        threadId: null,
        userId: 'owner',
        taskId: null,
        provider: 'runner',
        runnerId: 'box',
        label: 'job',
        status,
        exitCode: null,
        output: '',
        startedAt: 1,
        endedAt: null,
        notifiedAt: null,
        ticketId: null,
        stateReason: null,
        then: null,
        request: null,
        sessionId: null,
        branch: null,
        baseSha: null,
        headSha: null,
        result: null,
        activeMs: 0,
        timeoutMs: 1,
        display: null,
        lastSeq: 0,
      },
      { chat: 10, total: 10 },
    );
  assert.deepEqual(reader.overview(Date.now()).jobs, {
    queued: 1,
    running: 1,
  });
});
