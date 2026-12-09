import assert from 'node:assert/strict';
import { test } from 'node:test';

import { defaultBrowserTiming } from '../src/browser-timing.ts';

test('the browser keeps its production waits when tests do not shorten them', () => {
  assert.deepEqual(defaultBrowserTiming, {
    actionIdleMs: 500,
    clickHoldMs: { min: 40, max: 110 },
    mediaSettleMs: 500,
    mousePauseMs: { min: 60, max: 180 },
    postsExpandMs: 1_000,
    postsResponseMs: 1_000,
    postsScrollMs: 500,
    mouseStepMs: { min: 6, max: 18 },
    renderPollMs: 500,
    submitSettleMs: 2_000,
    typingDelayMs: { min: 40, max: 140 },
  });
});
