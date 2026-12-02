import type { ChatRef } from '@tsugimori/plugin-sdk';
import type { Page } from 'playwright-core';

import { ToolFailure, toolResultWithImages } from '@tsugimori/plugin-sdk';
import { lstat, mkdir, readdir, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';

import type { PersistentBrowser } from './persistent-browser.ts';

import { untilAborted } from './abort.ts';
import { statIfPresent } from './removal-files.ts';
import { withWorkspaceChanges, writeWorkspaceFile } from './workspace-files.ts';

const lifetimeMs = 60 * 60 * 1_000;
const screenshotDirectory = ['.tsugimori', 'browser'];
const screenshotName = /^[\w-]{1,8}\.png$/u;

export type ScreenshotWorkdir = (chat: ChatRef) => Promise<string>;

export interface BrowserScreenshot {
  path: string;
  png: Buffer;
}

export interface BrowserScreenshotTarget {
  taskId: string;
  workdir(): Promise<string>;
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
  browser: PersistentBrowser,
  signal: AbortSignal,
  target: BrowserScreenshotTarget,
): Promise<BrowserScreenshot> {
  browser.checkOwnerLock(signal);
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
  browser.checkOwnerLock(signal);
  const png = await page.screenshot({ fullPage: false, signal, type: 'png' });
  browser.checkOwnerLock(signal);

  const filename = target.taskId.slice(0, 8) + '.png';
  if (!screenshotName.test(filename))
    throw new ToolFailure('Invalid task ID for browser screenshot');
  const workspace = await realpath(await untilAborted(signal, target.workdir));
  await withWorkspaceChanges(workspace, async () => {
    browser.checkOwnerLock(signal);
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
      const stat = await statIfPresent(path);
      if (stat?.isFile() && stat.mtimeMs < cutoff)
        await rm(path, { force: true });
    }
    await writeWorkspaceFile(join(directory, filename), png, 0o600, () =>
      browser.checkOwnerLock(signal),
    );
  });
  return { path: [...screenshotDirectory, filename].join('/'), png };
}

export function withBrowserScreenshot(
  result: object,
  capture: BrowserScreenshot | undefined,
) {
  return capture
    ? toolResultWithImages({ ...result, screenshot: capture.path }, [
        { data: capture.png.toString('base64'), mime: 'image/png' },
      ])
    : result;
}
