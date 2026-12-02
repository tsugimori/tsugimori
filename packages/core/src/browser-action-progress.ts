import type { Page } from 'playwright-core';

import { ToolFailure } from '@tsugimori/plugin-sdk';
import { createHash } from 'node:crypto';

import type { PersistentBrowser } from './persistent-browser.ts';

import { untilAborted } from './abort.ts';

const repeatedStepLimit = 2;
const unchangedActionLimit = 6;
const fingerprintTextLimit = 16_384;

export const browserStuckMessage =
  'This step made no visible progress twice. Stop trying other ways. Send a screenshot of the page to the user, describe what you tried, and ask how to proceed.';

interface TabProgress {
  fingerprint?: string;
  lastStep?: string;
  repeated: number;
  stuck: boolean;
}

const tasks = new WeakMap<
  AbortSignal,
  {
    owner: AbortSignal;
    tabs: WeakMap<Page, TabProgress>;
    unchanged: number;
  }
>();

async function fingerprint(
  page: Page,
  browser: PersistentBrowser,
  task: AbortSignal,
  signal: AbortSignal,
) {
  const { url, text } = await untilAborted(signal, () =>
    page.evaluate(
      (limit) => ({
        text: (document.body?.innerText ?? '').slice(0, limit),
        url: location.href,
      }),
      fingerprintTextLimit,
    ),
  );
  const address = new URL(url);
  address.hash = '';
  const hash = createHash('sha256')
    .update(JSON.stringify([address.href, text, browser.openTabCount(task)]))
    .digest('hex');
  address.search = '';
  return { hash, stepUrl: address.href };
}

export async function prepareBrowserActionProgress(
  page: Page,
  browser: PersistentBrowser,
  task: AbortSignal,
  signal: AbortSignal,
) {
  const before = await fingerprint(page, browser, task, signal);
  const owner = browser.ownerTakeoverSignal();
  signal.throwIfAborted();
  owner.throwIfAborted();
  let progress = tasks.get(task);
  if (progress?.owner !== owner) {
    progress = { owner, tabs: new WeakMap(), unchanged: 0 };
    tasks.set(task, progress);
  }
  let tab = progress.tabs.get(page);
  if (tab?.fingerprint !== before.hash) {
    if (tab) progress.unchanged = 0;
    tab = { fingerprint: before.hash, repeated: 0, stuck: false };
    progress.tabs.set(page, tab);
  }
  if (tab.stuck) throw new ToolFailure(browserStuckMessage);

  return {
    stepUrl: before.stepUrl,
    async record(step: string | undefined, valueChanged: boolean) {
      const after = await fingerprint(page, browser, task, signal);
      signal.throwIfAborted();
      tab.fingerprint = after.hash;
      const unchanged = before.hash === after.hash;
      tab.repeated =
        unchanged && step ? (step === tab.lastStep ? tab.repeated : 0) + 1 : 0;
      tab.lastStep = unchanged ? step : undefined;
      progress.unchanged =
        unchanged && !valueChanged ? progress.unchanged + 1 : 0;
      tab.stuck =
        tab.repeated >= repeatedStepLimit ||
        progress.unchanged >= unchangedActionLimit;
      return tab.stuck;
    },
  };
}
