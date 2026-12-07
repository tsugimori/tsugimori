import { Gateway, PluginRegistry } from '@tsugimori/core';
import { SqliteStore } from '@tsugimori/storage-sqlite';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import type { TaskStatus, TraceSpan } from '../../storage/src/index.ts';

import { main } from '../src/index.ts';
import { listenForRemoval } from '../src/removal.ts';

const day = 86_400_000;
const now = 10 * day;
const chat = { adapterId: 'test', chatId: 'alpha' };

test('speed-report measures answered turns against the speed targets through the local gateway', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'tsugimori-speed-report-'));
  const store = new SqliteStore(':memory:');
  const registry = new PluginRegistry([]);
  const gateway = new Gateway({
    workspace,
    registry,
    store,
    log: () => {},
    now: () => now,
  });
  const close = await listenForRemoval(workspace, {
    async plan() {
      throw new Error('Reports must never plan a removal');
    },
    async execute() {
      throw new Error('Reports must never perform a removal');
    },
    async speedReport(days) {
      return gateway.speedReport(days);
    },
  });
  t.after(async () => {
    await close();
    store.close();
    await rm(workspace, { recursive: true, force: true });
  });
  await writeFile(join(workspace, 'tsugimori.json'), JSON.stringify({}));

  const turn = (
    id: string,
    receivedAt: number,
    finishedAt: number,
    {
      reason = 'mention',
      status = 'sent',
    }: { reason?: 'job' | 'mention' | 'scheduled'; status?: TaskStatus } = {},
  ) => {
    const message = store.recordInbound(
      { ...chat, kind: 'dm', title: null },
      { adapterId: chat.adapterId, userId: 'user', display: null },
      {
        ...chat,
        direction: 'inbound',
        messageId: `message-${id}`,
        text: 'PRIVATE_MESSAGE',
        userId: 'user',
        raw: null,
        replyTo: null,
        threadId: null,
      },
    );
    assert.ok(message);
    store.createTask({
      ...chat,
      id,
      agentId: 'test-agent',
      model: 'default',
      sourceMessageId: message.messageId,
      createdAt: receivedAt + 1,
      startedAt: receivedAt + 1,
      finishedAt,
      status,
    });
    store.saveTrigger(
      {
        ...chat,
        messageId: message.messageId,
        at: receivedAt,
        triggered: true,
        reason,
        taskId: id,
      },
      message.seq,
    );
  };
  const span = (
    name: string,
    taskId: string,
    startedAt: number,
    endedAt: number,
    attrs: TraceSpan['attrs'] = {},
  ): TraceSpan => ({
    name,
    startedAt,
    endedAt,
    durationMs: endedAt - startedAt,
    status: 'ok',
    attrs: { taskId, ...attrs },
  });
  const model = { agentId: 'test-agent', model: 'default' };

  // A turn with one tool call and fast feedback.
  const fast = 9 * day;
  turn('fast', fast, fast + 3_000);
  // A turn that waited behind another task before typing started.
  const queued = fast + 100_000;
  turn('queued', queued, queued + 3_300);
  // A turn that joined the typing indicator of a running task.
  const shared = fast + 200_000;
  turn('shared', shared, shared + 1_000);
  // Turns that the report leaves out.
  turn('job', fast + 300_000, fast + 301_000, { reason: 'job' });
  turn('scheduled', fast + 400_000, fast + 401_000, { reason: 'scheduled' });
  turn('stopped', fast + 500_000, fast + 501_000, { status: 'cancelled' });
  turn('old', 2 * day, 2 * day + 1_000);
  store.writeTraceSpans([
    span('task.queue', 'fast', fast + 5, fast + 7),
    span('outbound.typing', 'fast', fast + 10, fast + 10),
    span('context.assembled', 'fast', fast + 12, fast + 40),
    span('agent.run', 'fast', fast + 50, fast + 2_500, {
      ...model,
      resolvedModel: 'model-a',
    }),
    span('agent.first_text', 'fast', fast + 50, fast + 1_050, {
      ...model,
      resolvedModel: 'model-a',
    }),
    span('tool.run', 'fast', fast + 600, fast + 900, {
      name: 'web.search',
      toolCallSeq: 1,
    }),
    span('outbound.send', 'fast', fast + 2_500, fast + 2_900),
    span('outbound.record', 'fast', fast + 2_900, fast + 2_905),
    // The summary runs after the task finished and is not part of the turn.
    span('agent.run', 'fast', fast + 3_100, fast + 9_000, {
      ...model,
      purpose: 'summary',
    }),

    span('task.queue', 'queued', queued + 1, queued + 2_001),
    span('outbound.typing', 'queued', queued + 2_010, queued + 2_010),
    span('agent.run', 'queued', queued + 2_100, queued + 3_000, model),
    span('outbound.send', 'queued', queued + 3_000, queued + 3_200),

    span('task.queue', 'shared', shared + 1, shared + 2),
    span('outbound.typing', 'shared', shared + 5, shared + 5, {
      shared: true,
    }),
    span('agent.run', 'shared', shared + 10, shared + 800, model),
    span('outbound.send', 'shared', shared + 800, shared + 950),

    span('agent.run', 'job', fast + 300_010, fast + 300_900, model),
    span('agent.run', 'old', 2 * day + 10, 2 * day + 900, model),
  ]);

  const output = t.mock.method(console, 'log', () => {});
  await main(['speed-report', workspace, '--json'], registry);
  const report: ReturnType<Gateway['speedReport']> = JSON.parse(
    output.mock.calls[0]!.arguments[0],
  );
  assert.equal(report.days, 7);
  assert.equal(report.since, now - 7 * day);
  assert.equal(report.turns, 3);
  assert.deepEqual(report.targets.firstFeedback, {
    targetMs: 1_000,
    samples: 3,
    p50: 10,
    p95: 2_010,
    max: 2_010,
    noFeedback: 0,
    over: 1,
    met: false,
  });
  // Total minus queue, agent run and send: fast 3000 - 2 - 2450 - 400 = 148,
  // queued 3300 - 2000 - 900 - 200 = 200, shared 1000 - 1 - 790 - 150 = 59.
  assert.deepEqual(report.targets.framework, {
    targetMs: 500,
    samples: 3,
    p50: 148,
    p95: 200,
    max: 200,
    over: 0,
    met: true,
  });
  assert.deepEqual(report.queue, {
    samples: 3,
    p50: 2,
    p95: 2_000,
    max: 2_000,
  });
  const [none, few] = report.byToolCalls;
  assert.equal(none?.turns, 2);
  assert.equal(few?.toolCalls, '1-2');
  assert.equal(few.turns, 1);
  assert.equal(few.model.p50, 2_150);
  assert.equal(few.tools.p50, 300);
  assert.equal(few.platform.p50, 400);
  assert.deepEqual(
    report.models.map(({ model, purpose, runs, firstText, total }) => [
      model,
      purpose,
      runs,
      firstText.p50,
      total.p50,
    ]),
    [
      ['default', 'reply', 2, null, 790],
      ['default', 'summary', 1, null, 5_900],
      ['model-a', 'reply', 1, 1_000, 2_450],
    ],
  );
  assert.equal(
    report.stages.find(({ name }) => name === 'context.assembled')?.kind,
    'framework',
  );
  assert.ok(!report.stages.some(({ name }) => name === 'outbound.typing'));
  assert.deepEqual(
    report.slowest.map(({ taskId }) => taskId),
    ['queued', 'fast', 'shared'],
  );
  assert.deepEqual(
    report.lateFeedback.map(({ taskId, queueMs }) => [taskId, queueMs]),
    [['queued', 2_000]],
  );

  await main(['speed-report', workspace, '--days', '1'], registry);
  const human: string = output.mock.calls[1]!.arguments[0];
  assert.match(human, /^Speed report: 3 answered turns in the last 1 days/);
  assert.match(
    human,
    /First feedback, every turn within 1000 ms\t3\t10 ms\t2010 ms\t2010 ms\t1\tmissed/,
  );
  assert.match(
    human,
    /Framework time, p95 under 500 ms\t3\t148 ms\t200 ms\t200 ms\t0\tmet/,
  );
  assert.match(human, /1-2\t1\t3000 ms \/ 3000 ms\t2150 ms \/ 2150 ms/);
  assert.match(human, /Turns over the first-feedback target \(1 of 1 listed\)/);
  for (const call of output.mock.calls)
    assert.doesNotMatch(call.arguments[0], /PRIVATE_/);

  for (const days of ['0', '366', '1.5', 'week'])
    await assert.rejects(
      main(['speed-report', workspace, '--days', days], registry),
      /Usage:/,
    );
});
