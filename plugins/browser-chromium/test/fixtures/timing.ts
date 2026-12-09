import type { BrowserTiming } from '../../src/browser-timing.ts';

/** Short browser waits so tests do not spend the production settle times. */
export const testBrowserTiming: BrowserTiming = Object.freeze({
  actionIdleMs: 20,
  clickHoldMs: Object.freeze({ min: 1, max: 2 }),
  mediaSettleMs: 10,
  mousePauseMs: Object.freeze({ min: 1, max: 2 }),
  postsExpandMs: 10,
  postsResponseMs: 10,
  postsScrollMs: 10,
  mouseStepMs: Object.freeze({ min: 0, max: 1 }),
  renderPollMs: 10,
  submitSettleMs: 100,
  typingDelayMs: Object.freeze({ min: 1, max: 2 }),
});
