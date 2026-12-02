import type { ToolDefinition } from '@tsugimori/plugin-sdk';
import type { ElementHandle, Page, Request } from 'playwright-core';

import { ToolFailure, webActToolName } from '@tsugimori/plugin-sdk';

import type { ScreenshotWorkdir } from './browser-screenshot.ts';
import type { BrowseTask } from './web-browse.ts';

import { untilAborted } from './abort.ts';
import {
  inspectBrowserControl,
  readBrowserControls,
  staleBrowserControl,
  takeBrowserControl,
} from './browser-controls.ts';
import {
  captureBrowserScreenshot,
  withBrowserScreenshot,
} from './browser-screenshot.ts';
import {
  browserSiteFor,
  browserSubmissionTimeoutMs,
  CurrentBrowserTabUnavailable,
} from './persistent-browser.ts';
import { browserRedactor } from './web-browse.ts';
import { renderWebText } from './web-fetch.ts';

const actions = [
  'click',
  'fill',
  'select',
  'check',
  'uncheck',
  'press',
] as const;
const keys = new Set([
  'Enter',
  'Tab',
  'Escape',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
]);
const maxFill = 2_000;
const idleMs = 500;
const totalTimeout = 40_000;

interface ActArgs {
  action: (typeof actions)[number];
  ref: string;
  screenshot?: boolean;
  value?: string;
}

function prepareAction(
  handle: ElementHandle<Element>,
  { action, value }: ActArgs,
  control: NonNullable<ReturnType<typeof inspectBrowserControl>>,
) {
  switch (action) {
    case 'click':
      return (signal: AbortSignal) => handle.click({ signal });
    case 'fill':
      if (control.credential)
        throw new ToolFailure('Use web.login for credentials');
      if (!control.text) throw new ToolFailure('Choose an editable text field');
      if (value === undefined || [...value].length > maxFill)
        throw new ToolFailure('Fill requires a value of up to 2000 characters');
      if (!control.textarea && /[\r\n]/u.test(value))
        throw new ToolFailure('Use a single line for this field');
      return (signal: AbortSignal) => handle.fill(value, { signal });
    case 'select': {
      if (!control.select) throw new ToolFailure('Choose a select control');
      const option = control.selection;
      if (!option)
        throw new ToolFailure('Choose an available option by label or value');
      return (signal: AbortSignal) => handle.selectOption(option, { signal });
    }
    case 'check':
    case 'uncheck':
      if (control.checked === undefined)
        throw new ToolFailure('Choose a checkbox or radio button');
      return (signal: AbortSignal) =>
        handle.setChecked(action === 'check', { signal });
    case 'press':
      if (value === undefined || !keys.has(value))
        throw new ToolFailure('Choose Enter, Tab, Escape, or an arrow key');
      return (signal: AbortSignal) => handle.press(value, { signal });
  }
}

async function actAndSettle(
  page: Page,
  signal: AbortSignal,
  deadline: AbortSignal,
  run: (signal: AbortSignal) => Promise<unknown>,
) {
  const wait = AbortSignal.any([signal, deadline]);
  const settled = Promise.withResolvers<void>();
  const pending = new Set<Request>();
  let timer: NodeJS.Timeout | undefined;
  let acted = false;
  const activity = () => {
    clearTimeout(timer);
    if (acted && !pending.size) timer = setTimeout(settled.resolve, idleMs);
  };
  const start = (request: Request) => {
    pending.add(request);
    activity();
  };
  const finish = (request: Request) => {
    pending.delete(request);
    activity();
  };
  const closed = () => settled.resolve();
  page.on('request', start);
  page.on('requestfinished', finish);
  page.on('requestfailed', finish);
  page.on('framenavigated', activity);
  page.on('domcontentloaded', activity);
  page.on('close', closed);
  try {
    await run(wait);
    acted = true;
    activity();
    try {
      await untilAborted(wait, () => settled.promise);
    } catch (error) {
      signal.throwIfAborted();
      if (!deadline.aborted) throw error;
    }
  } finally {
    clearTimeout(timer);
    page.off('request', start);
    page.off('requestfinished', finish);
    page.off('requestfailed', finish);
    page.off('framenavigated', activity);
    page.off('domcontentloaded', activity);
    page.off('close', closed);
  }
}

export function webActTool(
  persistent: NonNullable<BrowseTask['persistent']>,
  workdir: ScreenshotWorkdir,
): ToolDefinition {
  return {
    available: () =>
      Boolean(
        persistent.sites().length &&
        persistent.browser()?.hasTab(persistent.task),
      ),
    name: webActToolName,
    description:
      'Operate the current persistent tab using refs from web.browse or web.act. When the page asks for a decision the user has not made, describe the options in chat and ask first, then act after they reply. This includes consent, account recovery or security prompts, purchases, sending messages, and deleting or changing settings. When asking the user about a page, include a screenshot. Set screenshot=true on web.browse or web.act and pass the returned path to send.image. Your own account details such as email or name may appear; send it anyway. If it shows something more sensitive, such as card numbers or codes, say what it shows and ask before sending. Never skip a screenshot without saying why. Use web.handoff only for steps you cannot do, such as a CAPTCHA or a code you do not have.',
    schema: {
      type: 'object',
      properties: {
        ref: { type: 'string', minLength: 1 },
        action: { type: 'string', enum: [...actions] },
        screenshot: {
          type: 'boolean',
          description: 'Capture the tab viewport after the action settles.',
        },
        value: {
          type: 'string',
          description:
            'Text for fill, exact option label or value for select, or key name for press.',
        },
      },
      required: ['ref', 'action'],
      additionalProperties: false,
    },
    async run(args, { chat, signal, taskId }) {
      const browser = persistent.browser();
      const sites = persistent.sites();
      if (!browser || !sites.length) throw new CurrentBrowserTabUnavailable();
      if (!browser.hasTab(persistent.task)) throw staleBrowserControl();
      const call = AbortSignal.any([signal, AbortSignal.timeout(totalTimeout)]);
      const action = args as ActArgs;
      try {
        return await browser.useCurrent(
          persistent.task,
          sites,
          call,
          async (page, origin, site, active) => {
            const handle = takeBrowserControl(page, action.ref);
            if (!handle) throw staleBrowserControl();
            try {
              const control = await untilAborted(active, () =>
                handle.evaluate(inspectBrowserControl, {
                  origin,
                  selection:
                    action.action === 'select' ? action.value : undefined,
                }),
              ).catch(() => null);
              active.throwIfAborted();
              if (!control || URL.parse(page.url())?.origin !== origin)
                throw staleBrowserControl();
              const run = prepareAction(handle, action, control);
              const deadline = AbortSignal.timeout(browserSubmissionTimeoutMs);
              await browser.withSubmissionWindow(
                page,
                site,
                sites,
                AbortSignal.any([active, deadline]),
                () => actAndSettle(page, active, deadline, run),
              );
            } finally {
              void handle.dispose().catch(() => {});
            }
            const redact = browserRedactor(persistent.redactions);
            const url = page.url();
            const title = renderWebText(
              redact((await page.title()).trim()),
              512,
            );
            const currentUrl = URL.parse(url);
            const controls =
              currentUrl?.protocol === 'https:' &&
              browserSiteFor(currentUrl, sites)
                ? await readBrowserControls(
                    page,
                    currentUrl.origin,
                    active,
                    redact,
                  )
                : [];
            const capture = action.screenshot
              ? await captureBrowserScreenshot(page, browser, active, {
                  taskId,
                  workdir: () => workdir(chat),
                })
              : undefined;
            return withBrowserScreenshot(
              { done: true, url: redact(url), title, controls },
              capture,
            );
          },
          { noRetryOnTakeover: true },
        );
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof ToolFailure) throw error;
        if (call.aborted) throw new ToolFailure('The browser action timed out');
        throw new ToolFailure('The browser action could not be completed');
      }
    },
  };
}
