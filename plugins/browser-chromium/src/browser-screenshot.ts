import type { ChatRef, JSONSchema } from '@tsugimori/plugin-sdk';
import type { ElementHandle, Page } from 'playwright-core';

import {
  ToolFailure,
  toolResultWithImages,
  untilAborted,
  withWorkspaceChanges,
  writeWorkspaceFile,
} from '@tsugimori/plugin-sdk';
import { lstat, mkdir, readdir, realpath, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { staleBrowserControl } from './browser-controls.ts';
import { browserViewport } from './browser-input.ts';
import { overlayBrowserScreenshotGrid } from './browser-screenshot-grid.ts';

const lifetimeMs = 60 * 60 * 1_000;
const screenshotDirectory = ['.tsugimori', 'browser'];
const screenshotName = /^[\w-]{1,8}\.png$/u;
const elementPadding = 16;
const minimumClipSize = 32;

export type ScreenshotWorkdir = (chat: ChatRef) => Promise<string>;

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

  const filename = target.taskId.slice(0, 8) + '.png';
  if (!screenshotName.test(filename))
    throw new ToolFailure('Invalid task ID for browser screenshot');
  const workspace = await realpath(await untilAborted(signal, target.workdir));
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
    await writeWorkspaceFile(
      join(directory, filename),
      png,
      0o600,
      checkCapture,
    );
  });
  return {
    clip: region,
    path: [...screenshotDirectory, filename].join('/'),
    png,
    viewport,
  };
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
