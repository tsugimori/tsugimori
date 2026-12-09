import type { ApprovalImage, ChatRef, JSONSchema } from '@tsugimori/plugin-sdk';
import type { ElementHandle, Page } from 'playwright-core';

import {
  ToolFailure,
  toolResultWithImages,
  untilAborted,
  withWorkspaceChanges,
  writeWorkspaceFile,
} from '@tsugimori/plugin-sdk';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, realpath, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { staleBrowserControl } from './browser-controls.ts';
import { browserViewport } from './browser-input.ts';
import { overlayBrowserScreenshotGrid } from './browser-screenshot-grid.ts';

// A turn deletes its screenshots when it ends; this sweep removes files that
// an interrupted gateway left behind.
const lifetimeMs = 60 * 60 * 1_000;
const screenshotDirectory = ['.tsugimori', 'browser'];
const screenshotName = /^[\w-]{1,8}(?:\.png|-approval\.jpg)$/u;
/** Cap the approval screenshot so it never slows the approval. */
export const approvalImageTimeoutMs = 1_500;
const elementPadding = 16;
const minimumClipSize = 32;

/**
 * The chat workdir for screenshots. `saved` receives each saved file's
 * absolute path, so the task can delete it when the turn ends.
 */
export type ScreenshotWorkdir = ((chat: ChatRef) => Promise<string>) & {
  saved?(path: string): void;
};

interface Viewport {
  height: number;
  width: number;
}

interface Clip extends Viewport {
  x: number;
  y: number;
}

export type ScreenshotRequest =
  true | { clip?: Clip; grid?: boolean; ref?: string };

export const browserScreenshotSchema: JSONSchema = {
  description:
    'Capture the viewport with true, or use ref or clip for a region. Use grid: true in the screenshot object to label coordinates every 100 CSS pixels. Clip coordinates are viewport CSS pixels. To read small text, take a region screenshot instead of processing the image yourself.',
  anyOf: [
    { const: true },
    {
      type: 'object',
      properties: {
        grid: {
          type: 'boolean',
          description: 'Overlay a labeled coordinate grid on the image.',
        },
        ref: {
          type: 'string',
          minLength: 1,
          description: 'Element ref, padded by 16 pixels.',
        },
        clip: {
          type: 'object',
          properties: {
            x: { type: 'number' },
            y: { type: 'number' },
            width: { type: 'number', exclusiveMinimum: 0 },
            height: { type: 'number', exclusiveMinimum: 0 },
          },
          required: ['x', 'y', 'width', 'height'],
          additionalProperties: false,
        },
      },
      not: { required: ['ref', 'clip'] },
      additionalProperties: false,
    },
  ],
};

export interface BrowserScreenshot {
  clip: Clip;
  path: string;
  png: Buffer;
  viewport: Viewport;
}

export interface BrowserScreenshotTarget {
  request?: ScreenshotRequest;
  /** Receives the absolute path of each saved screenshot. */
  saved?(path: string): void;
  taskId: string;
  workdir(): Promise<string>;
}

export function screenshotRef(request: ScreenshotRequest | undefined) {
  if (request === undefined || request === true) return;
  if (request.ref !== undefined && request.clip !== undefined)
    throw new ToolFailure('Choose either a screenshot ref or a clip');
  return request.ref;
}

export function viewportScreenshot(
  request: ScreenshotRequest | undefined,
): ScreenshotRequest {
  return typeof request === 'object' && request.grid ? { grid: true } : true;
}

function clampAxis(
  start: number,
  size: number,
  limit: number,
  minimum: number,
) {
  const end = start + size;
  if (
    !Number.isFinite(start) ||
    !Number.isFinite(size) ||
    size <= 0 ||
    end <= 0 ||
    start >= limit ||
    limit < minimum
  )
    throw new ToolFailure('The screenshot region must overlap the viewport');
  const low = Math.min(Math.max(0, Math.floor(start)), limit - minimum);
  return {
    start: low,
    size: Math.max(minimum, Math.min(limit, Math.ceil(end)) - low),
  };
}

async function screenshotRegion(
  request: ScreenshotRequest | undefined,
  handle: ElementHandle<Element> | undefined,
  viewport: Viewport,
  signal: AbortSignal,
) {
  if (request === undefined || request === true) return;
  let box = request.clip;
  let minimum = minimumClipSize;
  if (request.ref !== undefined) {
    if (!handle) throw staleBrowserControl();
    let bounds = await untilAborted(signal, () => handle.boundingBox());
    if (
      bounds &&
      (bounds.x + bounds.width <= 0 ||
        bounds.x >= viewport.width ||
        bounds.y + bounds.height <= 0 ||
        bounds.y >= viewport.height)
    ) {
      await handle.scrollIntoViewIfNeeded({ signal });
      bounds = await untilAborted(signal, () => handle.boundingBox());
    }
    if (!bounds) throw staleBrowserControl();
    box = {
      x: bounds.x - elementPadding,
      y: bounds.y - elementPadding,
      width: bounds.width + 2 * elementPadding,
      height: bounds.height + 2 * elementPadding,
    };
    minimum = 1;
  }
  if (!box) return;
  const x = clampAxis(box.x, box.width, viewport.width, minimum);
  const y = clampAxis(box.y, box.height, viewport.height, minimum);
  return { x: x.start, y: y.start, width: x.size, height: y.size };
}

function clearScreenshotFocus(elements: Element[]) {
  for (const element of elements as HTMLInputElement[]) {
    if (
      element.value &&
      (element.type === 'password' ||
        /(?:^|\s)(?:one-time-code|current-password|new-password)(?:\s|$)/i.test(
          element.autocomplete,
        )) &&
      element.getClientRects().length &&
      element.checkVisibility({
        opacityProperty: true,
        visibilityProperty: true,
      })
    )
      element.blur();
  }
  let active = document.activeElement;
  while (active?.shadowRoot?.activeElement)
    active = active.shadowRoot.activeElement;
  if (active instanceof HTMLElement || active instanceof SVGElement)
    active.blur();
}

export async function captureBrowserScreenshot(
  page: Page,
  signal: AbortSignal,
  target: BrowserScreenshotTarget,
  handle?: ElementHandle<Element>,
  checkOwnerLock?: () => void,
): Promise<BrowserScreenshot> {
  const checkCapture = () => {
    signal.throwIfAborted();
    checkOwnerLock?.();
  };
  checkCapture();
  for (const frame of page.frames().reverse()) {
    try {
      await untilAborted(signal, () =>
        frame.locator('input').evaluateAll(clearScreenshotFocus),
      );
    } catch (error) {
      signal.throwIfAborted();
      if (!frame.isDetached()) throw error;
    }
  }
  const viewport = await browserViewport(page, signal);
  const clip = await screenshotRegion(target.request, handle, viewport, signal);
  checkCapture();
  const screenshot = await page.screenshot({
    clip,
    fullPage: false,
    scale: 'css',
    signal,
    type: 'png',
  });
  checkCapture();
  const region = clip ?? { x: 0, y: 0, ...viewport };
  const png =
    typeof target.request === 'object' && target.request.grid
      ? overlayBrowserScreenshotGrid(screenshot, region)
      : screenshot;

  return {
    clip: region,
    path: await saveBrowserScreenshot(
      png,
      target.taskId.slice(0, 8) + '.png',
      target,
      signal,
      checkCapture,
    ),
    png,
    viewport,
  };
}

/** Write a screenshot under the chat's browser directory and return its workspace-relative path. */
async function saveBrowserScreenshot(
  image: Buffer,
  filename: string,
  { saved, workdir }: Pick<BrowserScreenshotTarget, 'saved' | 'workdir'>,
  signal: AbortSignal,
  checkCapture: () => void,
) {
  if (!screenshotName.test(filename))
    throw new ToolFailure('Invalid task ID for browser screenshot');
  const workspace = await realpath(await untilAborted(signal, workdir));
  await withWorkspaceChanges(workspace, async () => {
    checkCapture();
    let directory = workspace;
    for (const segment of screenshotDirectory) {
      directory = join(directory, segment);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      if (
        !(await lstat(directory)).isDirectory() ||
        (await realpath(directory)) !== directory
      )
        throw new ToolFailure('Browser screenshot directory must be local');
    }
    const cutoff = Date.now() - lifetimeMs;
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      signal.throwIfAborted();
      const path = join(directory, entry.name);
      const info = await stat(path).catch((error: unknown) => {
        if (!(
          error instanceof Error &&
          'code' in error &&
          error.code === 'ENOENT'
        ))
          throw error;
      });
      if (info?.isFile() && info.mtimeMs < cutoff)
        await rm(path, { force: true });
    }
    const path = join(directory, filename);
    saved?.(path);
    await writeWorkspaceFile(path, image, 0o600, checkCapture);
  });
  return [...screenshotDirectory, filename].join('/');
}

/**
 * Capture the viewport with the approval target outlined, or a marker at the
 * clicked point, then remove the highlight. Report why the image is missing
 * instead of throwing, so the approval never waits on it.
 */
export async function captureApprovalImage(
  page: Page,
  target: {
    handle: ElementHandle<Element>;
    point?: { x: number; y: number };
  },
  { saved, taskId, workdir }: Omit<BrowserScreenshotTarget, 'request'>,
  task: AbortSignal,
  checkOwnerLock: () => void,
): Promise<ApprovalImage> {
  const deadline = AbortSignal.timeout(approvalImageTimeoutMs);
  const signal = AbortSignal.any([task, deadline]);
  const id = 'tsugimori-approval-' + randomUUID();
  let marked = false;
  // Restore the page right after the capture, even when it timed out.
  const unmark = async () => {
    if (!marked) return;
    marked = false;
    await untilAborted(
      AbortSignal.any([task, AbortSignal.timeout(approvalImageTimeoutMs)]),
      () => page.evaluate((id) => document.getElementById(id)?.remove(), id),
    ).catch(() => {});
  };
  try {
    checkOwnerLock();
    let mark: { height: number; width: number; x: number; y: number };
    if (target.point) {
      const size = 28;
      mark = {
        x: target.point.x - size / 2,
        y: target.point.y - size / 2,
        width: size,
        height: size,
      };
    } else {
      const viewport = await browserViewport(page, signal);
      let bounds = await untilAborted(signal, () =>
        target.handle.boundingBox(),
      );
      if (
        bounds &&
        (bounds.x + bounds.width <= 0 ||
          bounds.x >= viewport.width ||
          bounds.y + bounds.height <= 0 ||
          bounds.y >= viewport.height)
      ) {
        // The action scrolls the target into view anyway.
        await target.handle.scrollIntoViewIfNeeded({ signal });
        bounds = await untilAborted(signal, () => target.handle.boundingBox());
      }
      if (!bounds) return { failed: 'target-hidden' };
      const pad = 4;
      mark = {
        x: bounds.x - pad,
        y: bounds.y - pad,
        width: bounds.width + 2 * pad,
        height: bounds.height + 2 * pad,
      };
    }
    marked = true;
    await untilAborted(signal, () =>
      page.evaluate(showApprovalMark, {
        id,
        mark,
        round: target.point !== undefined,
      }),
    );
    checkOwnerLock();
    const data = await page.screenshot({
      fullPage: false,
      quality: 80,
      scale: 'css',
      signal,
      type: 'jpeg',
    });
    await unmark();
    const path = await saveBrowserScreenshot(
      data,
      taskId.slice(0, 8) + '-approval.jpg',
      { saved, workdir },
      signal,
      () => signal.throwIfAborted(),
    );
    return { data, mime: 'image/jpeg', path };
  } catch (error) {
    task.throwIfAborted();
    return {
      error,
      failed: deadline.aborted ? 'capture-timeout' : 'capture-failed',
    };
  } finally {
    await unmark();
  }
}

function showApprovalMark({
  id,
  mark,
  round,
}: {
  id: string;
  mark: { height: number; width: number; x: number; y: number };
  round: boolean;
}) {
  const element = document.createElement('div');
  element.id = id;
  element.setAttribute('aria-hidden', 'true');
  Object.assign(element.style, {
    background: 'transparent',
    border: '4px solid #ff1744',
    borderRadius: round ? '50%' : '6px',
    boxShadow: '0 0 0 2px #fff, 0 0 12px 2px rgba(255, 23, 68, 0.6)',
    boxSizing: 'border-box',
    height: `${mark.height}px`,
    inset: 'auto',
    left: `${mark.x}px`,
    margin: '0',
    overflow: 'visible',
    padding: '0',
    pointerEvents: 'none',
    position: 'fixed',
    top: `${mark.y}px`,
    width: `${mark.width}px`,
    zIndex: '2147483647',
  });
  document.documentElement.append(element);
  // The top layer keeps the outline above open modal dialogs.
  if ('showPopover' in element) {
    element.popover = 'manual';
    element.showPopover();
  }
}

export function withBrowserScreenshot(
  result: object,
  capture: BrowserScreenshot | undefined,
) {
  return capture
    ? toolResultWithImages(
        {
          ...result,
          screenshot: capture.path,
          clip: capture.clip,
          viewport: capture.viewport,
        },
        [{ data: capture.png.toString('base64'), mime: 'image/png' }],
      )
    : result;
}
