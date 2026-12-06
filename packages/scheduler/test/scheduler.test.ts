import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Scheduler } from '../src/index.ts';

test('a failed tick logs the error itself, not only the event', () => {
  const failure = new Error('database is locked');
  const logged: [string, string | undefined, unknown][] = [];
  const scheduler = new Scheduler({
    attachedAdapters: () => [],
    logError: (event: string, scheduleId: string | undefined, error: unknown) =>
      logged.push([event, scheduleId, error]),
    store: {
      dueSchedules: () => {
        throw failure;
      },
    },
  } as unknown as ConstructorParameters<typeof Scheduler>[0]);
  scheduler.tick();
  assert.deepEqual(logged, [['schedule.tick_failed', undefined, failure]]);
});
