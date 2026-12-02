import type { ToolDefinition } from '@tsugimori/plugin-sdk';
import type { ElementHandle, Page, Request } from 'playwright-core';

import { ToolFailure, webActToolName } from '@tsugimori/plugin-sdk';

import type { ScreenshotWorkdir } from './browser-screenshot.ts';
import type { BrowseTask } from './web-browse.ts';

import { untilAborted } from './abort.ts';
import {
  browserControlName,
  inspectBrowserControl,
  readBrowserControls,
  staleBrowserControl,
  takeBrowserControl,
} from './browser-controls.ts';
import { browserSiteFor } from './browser-network.ts';
import {
  captureBrowserScreenshot,
  withBrowserScreenshot,
} from './browser-screenshot.ts';
import {
  browserSubmissionTimeoutMs,
  CurrentBrowserTabUnavailable,
} from './persistent-browser.ts';
import { browserRedactor } from './web-browse.ts';
import { renderWebText } from './web-fetch.ts';

export const browserActionApproval = 'web.act.consequential';
export const consequentialBrowserControl =
  /發佈|發布|發文|貼文|刪除|移除|購買|結帳|付款|支付|訂閱|傳送|送出訊息|授權|同意|允許|\b(?:publish|post|tweet|delete|remove|buy|purchase|checkout|pay|subscribe|send|authorize|allow|agree|accept)\b/iu;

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

async function inspectActionControl(
  page: Page,
  handle: ElementHandle<Element>,
  origin: string,
  action: ActArgs,
  signal: AbortSignal,
) {
  const enter = action.action === 'press' && action.value === 'Enter';
  const nameTarget = action.action === 'click' || enter;
  const control = await untilAborted(signal, () =>
    handle.evaluate(inspectBrowserControl, {
      enter,
      nameTarget,
      origin,
      selection: action.action === 'select' ? action.value : undefined,
    }),
  ).catch(() => null);
  signal.throwIfAborted();
  if (!control || URL.parse(page.url())?.origin !== origin)
    throw staleBrowserControl();
  const label = nameTarget
    ? await browserControlName(handle, control.nameSelector!, signal)
    : undefined;
  return { control, label };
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
    async run(args, { chat, requestApproval, signal, taskId }) {
      const browser = persistent.browser();
      const sites = persistent.sites();
      if (!browser || !sites.length) throw new CurrentBrowserTabUnavailable();
      if (!browser.hasTab(persistent.task)) throw staleBrowserControl();
      const task = AbortSignal.any([signal, persistent.task]);
      const action = args as ActArgs;
      const options = { noRetryOnTakeover: true };
      const complete = async (
        page: Page,
        site: string,
        active: AbortSignal,
        handle: ElementHandle<Element>,
        control: NonNullable<ReturnType<typeof inspectBrowserControl>>,
      ) => {
        const run = prepareAction(handle, action, control);
        browser.checkOwnerLock(active);
        if (action.action === 'fill' && control.credential && action.value) {
          persistent.redactions.add(action.value);
          browser.trackSecret(
            persistent.task,
            action.value,
            site,
            control.totp,
          );
        }
        const settle = AbortSignal.timeout(browserSubmissionTimeoutMs);
        await actAndSettle(page, active, settle, run);
        const redact = browserRedactor(persistent.redactions);
        const url = page.url();
        const title = renderWebText(redact((await page.title()).trim()), 512);
        const currentUrl = URL.parse(url);
        const controls =
          currentUrl?.protocol === 'https:' && browserSiteFor(currentUrl, sites)
            ? await readBrowserControls(page, currentUrl.origin, active, redact)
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
      };

      let deadline: AbortSignal | undefined = AbortSignal.timeout(totalTimeout);
      let selected: ElementHandle<Element> | undefined;
      try {
        const initial = await browser.useCurrent(
          persistent.task,
          sites,
          AbortSignal.any([task, deadline]),
          async (page, origin, site, active) => {
            const handle = takeBrowserControl(page, action.ref);
            if (!handle) throw staleBrowserControl();
            selected = handle;
            const { control, label } = await inspectActionControl(
              page,
              handle,
              origin,
              action,
              active,
            );
            if (label !== undefined && consequentialBrowserControl.test(label))
              return {
                approval: {
                  handle,
                  label,
                  origin,
                  owner: browser.ownerTakeoverSignal(),
                  page,
                },
              };
            return {
              result: await complete(page, site.match, active, handle, control),
            };
          },
          options,
        );
        if (!initial.approval) return initial.result;

        // Release the tab before prompting so the owner can take over.
        deadline = undefined;
        const { handle, label, origin, owner, page } = initial.approval;
        const approval = AbortSignal.any([task, owner]);
        const redact = browserRedactor(persistent.redactions);
        const approved = await untilAborted(approval, async () =>
          requestApproval?.(
            {
              action: browserActionApproval,
              description: [
                redact(origin),
                action.action === 'press' ? 'Enter' : 'Click',
                redact(label).replace(/\s+/gu, ' ').slice(0, 500),
              ].join(' · '),
              resource: { ...chat, type: 'chat' },
            },
            approval,
          ),
        );
        if (!approved)
          throw new ToolFailure(
            'Browser action approval was denied or timed out',
          );

        deadline = AbortSignal.timeout(totalTimeout);
        return await browser.useCurrent(
          persistent.task,
          sites,
          AbortSignal.any([approval, deadline]),
          async (current, currentOrigin, site, active) => {
            if (current !== page || currentOrigin !== origin)
              throw staleBrowserControl();
            const inspected = await inspectActionControl(
              current,
              handle,
              origin,
              action,
              active,
            );
            if (inspected.label !== label) throw staleBrowserControl();
            return complete(
              current,
              site.match,
              active,
              handle,
              inspected.control,
            );
          },
          options,
        );
      } catch (error) {
        task.throwIfAborted();
        if (error instanceof ToolFailure) throw error;
        if (deadline?.aborted)
          throw new ToolFailure('The browser action timed out');
        throw new ToolFailure('The browser action could not be completed');
      } finally {
        void selected?.dispose().catch(() => {});
      }
    },
  };
}
