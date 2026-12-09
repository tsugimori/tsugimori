import type { ElementHandle, Page } from 'playwright-core';

import { ToolFailure, untilAborted } from '@tsugimori/plugin-sdk';
import { randomInt } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

import type { BrowserTiming } from './browser-timing.ts';

import { browserDelay } from './browser-timing.ts';

export async function typeBrowserCharacters(
  page: Page,
  value: string,
  beforeKey: () => Promise<void>,
  timing: BrowserTiming,
) {
  for (const key of value) {
    await beforeKey();
    await page.keyboard.type(key, {
      delay: browserDelay(timing.typingDelayMs),
    });
  }
}

export interface BrowserPoint {
  x: number;
  y: number;
}

const mousePositions = new WeakMap<Page, BrowserPoint>();

export function browserViewport(page: Page, signal: AbortSignal) {
  return untilAborted(signal, () =>
    page.evaluate(() => ({ width: innerWidth, height: innerHeight })),
  );
}

function pointHitsControl(element: Element, { x, y }: BrowserPoint) {
  const hits = (node: Element): boolean => {
    const root = node.getRootNode() as Document | ShadowRoot;
    const target = root.elementFromPoint(x, y);
    return (
      target !== null &&
      node.contains(target) &&
      (root.nodeType !== 11 || hits((root as ShadowRoot).host))
    );
  };
  if (
    !element.isConnected ||
    element.matches(':disabled') ||
    element.closest('[inert], [aria-disabled="true" i]')
  )
    return false;
  const frames: Element[] = [];
  for (
    let frame: Window | null = element.ownerDocument.defaultView;
    frame && frame !== frame.top;
    frame = frame.parent
  ) {
    if (!frame.frameElement) return false;
    frames.unshift(frame.frameElement);
  }
  for (const frame of frames) {
    if (!hits(frame)) return false;
    const bounds = frame.getBoundingClientRect();
    x -= bounds.left + frame.clientLeft;
    y -= bounds.top + frame.clientTop;
  }
  return hits(element);
}

function between(low: number, high: number) {
  return low + (high - low) * Math.random();
}

export async function moveBrowserMouse(
  page: Page,
  target: BrowserPoint,
  { width, height }: { height: number; width: number },
  signal: AbortSignal,
  humanize: boolean | undefined,
  timing: BrowserTiming,
) {
  const move = async (point: BrowserPoint) => {
    signal.throwIfAborted();
    await page.mouse.move(point.x, point.y);
    mousePositions.set(page, point);
  };
  if (!humanize) return move(target);
  const start = mousePositions.get(page) ?? { x: 0, y: 0 };
  const control = {
    x: between(
      Math.max(0, Math.min(start.x, target.x) - 120),
      Math.min(width, Math.max(start.x, target.x) + 120),
    ),
    y: between(
      Math.max(0, Math.min(start.y, target.y) - 120),
      Math.min(height, Math.max(start.y, target.y) + 120),
    ),
  };
  const steps = randomInt(18, 36);
  for (let step = 1; step <= steps; step++) {
    await delay(browserDelay(timing.mouseStepMs), undefined, { signal });
    const time = step / steps;
    const t = time * time * (3 - 2 * time);
    const remaining = 1 - t;
    const point = {
      x:
        remaining ** 2 * start.x +
        2 * remaining * t * control.x +
        t ** 2 * target.x,
      y:
        remaining ** 2 * start.y +
        2 * remaining * t * control.y +
        t ** 2 * target.y,
    };
    await move(point);
  }
  await delay(browserDelay(timing.mousePauseMs), undefined, { signal });
}

export async function clickBrowserMouse(
  page: Page,
  options: { button?: 'left' | 'right'; clickCount?: number },
  signal: AbortSignal,
  humanize: boolean | undefined,
  timing: BrowserTiming,
) {
  signal.throwIfAborted();
  await page.mouse.down(options);
  try {
    if (humanize)
      await delay(browserDelay(timing.clickHoldMs), undefined, { signal });
  } finally {
    await page.mouse.up(options);
  }
}

export async function humanBrowserClick(
  page: Page,
  handle: ElementHandle<Element>,
  signal: AbortSignal,
  timing: BrowserTiming,
) {
  await handle.scrollIntoViewIfNeeded({ signal });
  const box = await untilAborted(signal, () => handle.boundingBox());
  const viewport = await browserViewport(page, signal);
  const { width, height } = viewport;
  const outside = new ToolFailure(
    'The control cannot be clicked at its current position',
  );
  if (!box) throw outside;
  const left = Math.max(0, box.x + box.width * 0.3);
  const right = Math.min(width, box.x + box.width * 0.7);
  const top = Math.max(0, box.y + box.height * 0.35);
  const bottom = Math.min(height, box.y + box.height * 0.65);
  if (left >= right || top >= bottom) throw outside;
  const target = { x: between(left, right), y: between(top, bottom) };
  await moveBrowserMouse(page, target, viewport, signal, true, timing);
  if (
    !(await untilAborted(signal, () =>
      handle.evaluate(pointHitsControl, target),
    ))
  )
    throw outside;
  await clickBrowserMouse(page, {}, signal, true, timing);
}

export async function humanBrowserFill(
  page: Page,
  handle: ElementHandle<Element>,
  value: string,
  signal: AbortSignal,
  timing: BrowserTiming,
) {
  await humanBrowserClick(page, handle, signal, timing);
  const focused = async () => {
    const matches = await untilAborted(signal, () =>
      handle.evaluate((element) => {
        const root = element.getRootNode() as Document | ShadowRoot;
        return (
          root.activeElement === element &&
          !element.matches(':disabled, [readonly]')
        );
      }),
    );
    if (!matches) throw new ToolFailure('The field lost focus during typing');
    signal.throwIfAborted();
  };
  await focused();
  await page.keyboard.press('ControlOrMeta+A');
  await focused();
  await page.keyboard.press('Delete');
  await typeBrowserCharacters(
    page,
    value.replace(/\r\n?/gu, '\n'),
    focused,
    timing,
  );
}
