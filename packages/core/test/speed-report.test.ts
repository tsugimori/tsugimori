import type { TraceSpan } from '@tsugimori/storage';

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildSpeedReport } from '../src/speed-report.ts';

test('the speed report counts queued feedback as first feedback unless it showed nothing', () => {
  const turn = (id: string) => ({
    adapterId: 'test',
    chatId: 'alpha',
    id,
    receivedAt: 1_000,
    finishedAt: 9_000,
    status: 'sent' as const,
  });
  const span = (
    taskId: string,
    feedback: string,
    endedAt: number,
  ): TraceSpan => ({
    name: 'task.queued_feedback',
    attrs: { taskId, feedback, queuePosition: 1, tasksAhead: 1 },
    startedAt: 1_010,
    endedAt,
    durationMs: endedAt - 1_010,
    status: 'ok',
  });
  const report = buildSpeedReport(
    {
      turns: [turn('reaction'), turn('none')],
      spans: [
        span('reaction', 'reaction', 1_200),
        span('none', 'none', 1_010),
        {
          ...span('none', 'none', 0),
          name: 'outbound.send',
          attrs: { taskId: 'none' },
          startedAt: 8_000,
          endedAt: 8_500,
          durationMs: 500,
        },
      ],
    },
    { days: 1, since: 0, until: 10_000 },
  );
  assert.deepEqual(
    report.lateFeedback.map(({ taskId, firstFeedbackMs }) => [
      taskId,
      firstFeedbackMs,
    ]),
    [['none', 7_500]],
  );
  assert.equal(report.targets.firstFeedback.p50, 200);
});
