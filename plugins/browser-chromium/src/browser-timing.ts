import { randomInt } from 'node:crypto';

/** An inclusive range of milliseconds to pick a random delay from. */
export interface BrowserDelayRange {
  readonly max: number;
  readonly min: number;
}

/**
 * Waits the browser tools use to let pages settle and to pace humanized input.
 * The gateway uses {@link defaultBrowserTiming}; tests inject shorter values.
 */
export interface BrowserTiming {
  /** Quiet network time after a web.act action before the page counts as settled. */
  readonly actionIdleMs: number;
  /** How long a humanized click holds the mouse button down. */
  readonly clickHoldMs: BrowserDelayRange;
  /** Wait after a media page's DOM loads before reading its media. */
  readonly mediaSettleMs: number;
  /** Pause after a humanized mouse movement reaches its target. */
  readonly mousePauseMs: BrowserDelayRange;
  /** Delay between the steps of a humanized mouse movement. */
  readonly mouseStepMs: BrowserDelayRange;
  /** Pause after web.read_posts expands replies, before it reads the page again. */
  readonly postsExpandMs: number;
  /** Longest wait at the end of web.read_posts for responses the page still loads. */
  readonly postsResponseMs: number;
  /** Pause after web.read_posts scrolls, before it reads the page again. */
  readonly postsScrollMs: number;
  /** Interval between checks that a page's rendered text stopped changing. */
  readonly renderPollMs: number;
  /** Wait after a credential submission loads a document or changes the URL. */
  readonly submitSettleMs: number;
  /** Delay between typed characters. */
  readonly typingDelayMs: BrowserDelayRange;
}

export const defaultBrowserTiming: BrowserTiming = Object.freeze({
  actionIdleMs: 500,
  clickHoldMs: Object.freeze({ min: 40, max: 110 }),
  mediaSettleMs: 500,
  mousePauseMs: Object.freeze({ min: 60, max: 180 }),
  postsExpandMs: 1_000,
  postsResponseMs: 1_000,
  postsScrollMs: 500,
  mouseStepMs: Object.freeze({ min: 6, max: 18 }),
  renderPollMs: 500,
  submitSettleMs: 2_000,
  typingDelayMs: Object.freeze({ min: 40, max: 140 }),
});

export function browserDelay({ min, max }: BrowserDelayRange) {
  return randomInt(min, max + 1);
}
