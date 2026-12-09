import type { ToolDefinition } from '@tsugimori/plugin-sdk';
import type { ElementHandle, Page, Request } from 'playwright-core';

import { siteFor } from '@tsugimori/egress';
import { renderWebText } from '@tsugimori/egress/web-page-source';
import {
  ToolFailure,
  untilAborted,
  webActToolName,
} from '@tsugimori/plugin-sdk';

import type { BrowserControlListing } from './browser-controls.ts';
import type { BrowserPoint } from './browser-input.ts';
import type {
  ScreenshotRequest,
  ScreenshotWorkdir,
} from './browser-screenshot.ts';
import type { BrowserTiming } from './browser-timing.ts';
import type { BrowseTask } from './web-browse.ts';

import {
  browserStuckMessage,
  prepareBrowserActionProgress,
} from './browser-action-progress.ts';
import { signedInTurnsOnly } from './browser-authority.ts';
import {
  browserControlAtPoint,
  browserControlIdentity,
  browserControlListingProperties,
  emptyBrowserControls,
  inspectBrowserControl,
  readBrowserControls,
  staleBrowserControl,
  takeBrowserControls,
} from './browser-controls.ts';
import {
  browserViewport,
  clickBrowserMouse,
  humanBrowserClick,
  humanBrowserFill,
  moveBrowserMouse,
} from './browser-input.ts';
import { mainPageId } from './browser-popups.ts';
import {
  browserScreenshotSchema,
  captureApprovalImage,
  captureBrowserScreenshot,
  screenshotRef,
  viewportScreenshot,
  withBrowserScreenshot,
} from './browser-screenshot.ts';
import {
  browserSubmissionTimeoutMs,
  CurrentBrowserTabUnavailable,
} from './persistent-browser.ts';
import { browserRedactor } from './web-browse.ts';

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
const pageActions = ['switch', 'close'] as const;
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
const maxHumanFill = 300;
const totalTimeout = 40_000;

interface ActArgs extends BrowserControlListing {
  action: (typeof actions)[number];
  button?: 'left' | 'right';
  double?: boolean;
  humanize?: boolean;
  ref?: string;
  screenshot?: ScreenshotRequest;
  value?: string;
  x?: number;
  y?: number;
}

interface PageActArgs extends BrowserControlListing {
  action: (typeof pageActions)[number];
  pages: string[];
}

type ActionControl = NonNullable<ReturnType<typeof inspectBrowserControl>>;

function isPageAction(args: ActArgs | PageActArgs): args is PageActArgs {
  return (pageActions as readonly string[]).includes(args.action);
}

function actionPoint({ action, button, double, ref, x, y }: ActArgs) {
  if (x === undefined && y === undefined) {
    if (!ref)
      throw new ToolFailure('Choose a control ref or click coordinates');
    if (button !== undefined || double !== undefined)
      throw new ToolFailure('Button and double require click coordinates');
    return;
  }
  if (
    action !== 'click' ||
    ref !== undefined ||
    x === undefined ||
    y === undefined
  )
    throw new ToolFailure(
      'Supply both x and y instead of a ref for a coordinate click',
    );
  return { x, y };
}

function prepareAction(
  page: Page,
  handle: ElementHandle<Element>,
  { action, humanize, value }: ActArgs,
  control: ActionControl,
  characters: number,
  timing: BrowserTiming,
) {
  switch (action) {
    case 'click':
      return (signal: AbortSignal) =>
        humanize
          ? humanBrowserClick(page, handle, signal, timing)
          : handle.click({ signal });
    case 'fill': {
      if (!control.text) throw new ToolFailure('Choose an editable text field');
      const limit = humanize ? maxHumanFill : maxFill;
      if (value === undefined || characters > limit)
        throw new ToolFailure(
          `Fill requires a value of up to ${limit} characters`,
        );
      if (!control.textarea && /[\r\n]/u.test(value))
        throw new ToolFailure('Use a single line for this field');
      return (signal: AbortSignal) =>
        humanize
          ? humanBrowserFill(page, handle, value, signal, timing)
          : handle.fill(value, { signal });
    }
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

async function readActionValue(
  element: Element,
  { action, credential }: { action: ActArgs['action']; credential: boolean },
) {
  if (!element.isConnected) return;
  if (action === 'check' || action === 'uncheck') {
    const input = element as HTMLInputElement;
    return element.tagName === 'INPUT' &&
      (input.type === 'checkbox' || input.type === 'radio')
      ? input.checked
      : element.getAttribute('aria-checked');
  }
  if (element.tagName === 'SELECT') {
    const select = element as HTMLSelectElement;
    return select.multiple
      ? JSON.stringify(
          Array.from(select.selectedOptions, (option) => option.value),
        )
      : select.value;
  }
  const value = (element as HTMLInputElement | HTMLTextAreaElement).value;
  if (!credential || value === undefined) return value;
  const hash = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(value),
  );
  return new Uint8Array(hash).join(',');
}

async function inspectActionControl(
  page: Page,
  handle: ElementHandle<Element>,
  origin: string,
  action: ActArgs,
  signal: AbortSignal,
) {
  const click = action.action === 'click';
  const enter = action.action === 'press' && action.value === 'Enter';
  const nameTarget = click || action.action === 'press';
  const control = await untilAborted(signal, () =>
    handle.evaluate(inspectBrowserControl, {
      enter,
      nameFromContent: click,
      nameTarget,
      origin,
      selection: action.action === 'select' ? action.value : undefined,
    }),
  ).catch(() => null);
  signal.throwIfAborted();
  if (!control || URL.parse(page.url())?.origin !== origin)
    throw staleBrowserControl();
  const accessible = control.nameSelector
    ? await browserControlIdentity(handle, control.nameSelector, signal)
    : undefined;
  const identity =
    click && accessible
      ? {
          role: accessible.role || 'generic',
          name: accessible.name || control.alternateName || control.name || '',
        }
      : accessible;
  const label = control.submitSelector
    ? (await browserControlIdentity(handle, control.submitSelector, signal))
        .name
    : click || enter
      ? accessible?.name
      : undefined;
  const approvalLabel =
    label &&
    accessible?.role !== 'link' &&
    !control.nativeLink &&
    consequentialBrowserControl.test(label)
      ? label
      : undefined;
  return { approvalLabel, control, identity, origin };
}

async function clickAtPoint(
  page: Page,
  handle: ElementHandle<Element>,
  point: BrowserPoint,
  action: ActArgs,
  { approvalLabel, origin }: Awaited<ReturnType<typeof inspectActionControl>>,
  signal: AbortSignal,
  checkOwnerLock: () => void,
  timing: BrowserTiming,
) {
  const viewport = await browserViewport(page, signal);
  await moveBrowserMouse(
    page,
    point,
    viewport,
    signal,
    action.humanize,
    timing,
  );
  const clicks = action.double ? 2 : 1;
  for (let clickCount = 1; clickCount <= clicks; clickCount++) {
    // Hover or the first click can replace a control or change an approved label.
    const hit = await browserControlAtPoint(page, point, signal);
    try {
      const same = await untilAborted(signal, () =>
        hit.evaluate((element, expected) => element === expected, handle),
      );
      if (!same) throw staleBrowserControl();
      const updated = await inspectActionControl(
        page,
        hit,
        origin,
        action,
        signal,
      );
      if (updated.approvalLabel !== approvalLabel) throw staleBrowserControl();
      checkOwnerLock();
      await clickBrowserMouse(
        page,
        { button: action.button, clickCount },
        signal,
        action.humanize,
        timing,
      );
    } finally {
      void hit.dispose().catch(() => {});
    }
  }
}

async function actAndSettle(
  page: Page,
  signal: AbortSignal,
  deadline: AbortSignal,
  run: (signal: AbortSignal) => Promise<unknown>,
  idleMs: number,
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
    const outcome = await run(wait).then(
      () => ({}),
      (error: unknown) => ({ error }),
    );
    acted = true;
    activity();
    try {
      await untilAborted(wait, () => settled.promise);
    } catch (error) {
      signal.throwIfAborted();
      if (!deadline.aborted) throw error;
    }
    return outcome;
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

async function runPageAction(
  args: PageActArgs,
  persistent: NonNullable<BrowseTask['persistent']>,
  signal: AbortSignal,
) {
  const browser = persistent.browser();
  const sites = persistent.sites();
  if (!browser || !sites.length) throw new CurrentBrowserTabUnavailable();
  if (args.action === 'switch') {
    if (args.pages.length !== 1)
      throw new ToolFailure('Switch takes exactly one page id');
    browser.selectPage(persistent.task, args.pages[0]!);
  } else {
    if (args.pages.includes(mainPageId))
      throw new ToolFailure(
        'Only popups can be closed. Switch to main to leave a popup open.',
      );
    await browser.closePopups(persistent.task, args.pages);
  }
  const redact = browserRedactor(persistent.redactions, persistent.redact);
  const describe = async (page: Page) => ({
    done: true,
    url: redact(page.url()),
    title: renderWebText(
      redact((await page.title().catch(() => '')).trim()),
      512,
    ),
  });
  try {
    return await browser.useCurrent(
      persistent.task,
      sites,
      AbortSignal.any([signal, AbortSignal.timeout(totalTimeout)]),
      async (page, origin, _site, active) => ({
        ...(await describe(page)),
        ...(await readBrowserControls(page, origin, active, redact, args)),
      }),
    );
  } catch (error) {
    // A popup outside the configured sites has no controls to list.
    const page = browser.activePage(persistent.task);
    if (!(error instanceof CurrentBrowserTabUnavailable) || !page) throw error;
    return describe(page);
  }
}

export function webActTool(
  persistent: NonNullable<BrowseTask['persistent']>,
  workdir: ScreenshotWorkdir,
): ToolDefinition {
  return {
    name: webActToolName,
    deferred: {
      summary:
        'Click, type, scroll, or fill forms in the current signed-in browser tab after web.browse (e.g. "click the button", "fill in the form", "log in and download it").',
    },
    webReader: true,
    details: { input: 'browserAction', result: 'browserScreenshot' },
    returnsImages: true,
    description:
      signedInTurnsOnly +
      ' Operate the current persistent tab using refs from web.browse or web.act. Control lists are capped at 60. Use find to filter by name or href and offset to page through matches. Open a link’s href directly with web.browse. Use x/y only when the control is not in the list; prefer ref. Coordinates are in viewport CSS pixels and coordinate clicks always return a viewport screenshot. When a step fails, look at the screenshot once, try at most one reasonable alternative, then ask the user. Do not press random keys or process screenshots with exec.run. To read small text, take a region screenshot instead of processing the image yourself. When the page asks for a decision the user has not made, describe the options in chat and ask first, then act after they reply. This includes consent, account recovery or security prompts, purchases, sending messages, and deleting or changing settings. When asking the user about a page, include a screenshot. Use screenshot on web.browse or web.act and pass the returned path to send.image. Your own account details such as email or name may appear; send it anyway. If it shows something more sensitive, such as card numbers or codes, say what it shows and ask before sending. Never skip a screenshot without saying why. Use web.handoff only for steps you cannot do, such as a CAPTCHA or a code you do not have. Popups that your click opens, such as a sign-in window, appear under popups in browser results. Use action switch with pages ["<id>"] to act in one (or ["main"] to go back), and close with one or more popup ids. Popups the page opens without your click, beyond 3 per tab, or unused for 5 minutes close automatically. When the active popup closes, you return to its opener page.',
    schema: {
      type: 'object',
      properties: {
        ...browserControlListingProperties,
        ref: { type: 'string', minLength: 1 },
        action: { type: 'string', enum: [...actions, ...pageActions] },
        pages: {
          type: 'array',
          items: { type: 'string', minLength: 1 },
          minItems: 1,
          uniqueItems: true,
          description:
            'Page ids for switch (one id, or main) and close (one or more popup ids).',
        },
        x: {
          type: 'number',
          description: 'Horizontal position in viewport CSS pixels.',
        },
        y: {
          type: 'number',
          description: 'Vertical position in viewport CSS pixels.',
        },
        button: {
          type: 'string',
          enum: ['left', 'right'],
          description: 'Mouse button for a coordinate click (default left).',
        },
        double: {
          type: 'boolean',
          description: 'Double-click at the coordinates.',
        },
        humanize: {
          type: 'boolean',
          default: false,
          description:
            'Use human-like input when the user asks for it or the site seems to ignore instant input. Otherwise leave it off.',
        },
        screenshot: browserScreenshotSchema,
        value: {
          type: 'string',
          description:
            'Text for fill, exact option label or value for select, or key name for press.',
        },
      },
      required: ['action'],
      oneOf: [
        {
          required: ['ref'],
          properties: { action: { enum: [...actions] } },
          not: {
            anyOf: ['x', 'y', 'button', 'double', 'pages'].map((key) => ({
              required: [key],
            })),
          },
        },
        {
          required: ['x', 'y'],
          properties: { action: { const: 'click' } },
          not: { anyOf: [{ required: ['ref'] }, { required: ['pages'] }] },
        },
        {
          required: ['pages'],
          properties: { action: { enum: [...pageActions] } },
          not: {
            anyOf: [
              'ref',
              'x',
              'y',
              'button',
              'double',
              'humanize',
              'screenshot',
              'value',
            ].map((key) => ({ required: [key] })),
          },
        },
      ],
      additionalProperties: false,
    },
    async run(args, { chat, requestApproval, signal, taskId }) {
      if (isPageAction(args as ActArgs | PageActArgs))
        return runPageAction(
          args as PageActArgs,
          persistent,
          AbortSignal.any([signal, persistent.task]),
        );
      const browser = persistent.browser();
      const sites = persistent.sites();
      if (!browser || !sites.length) throw new CurrentBrowserTabUnavailable();
      if (!browser.hasTab(persistent.task)) throw staleBrowserControl();
      const { timing } = browser;
      const task = AbortSignal.any([signal, persistent.task]);
      const action = args as ActArgs;
      const point = actionPoint(action);
      const options = { noRetryOnTakeover: true };
      const characters =
        action.action === 'fill' ? [...(action.value ?? '')].length : 0;
      const typingTime = action.humanize
        ? Math.min(characters, maxHumanFill) * timing.typingDelayMs.max
        : 0;
      const progressFor = (page: Page, active: AbortSignal) =>
        prepareBrowserActionProgress(page, browser, persistent.task, active);
      let screenshotHandle: ElementHandle<Element> | undefined;
      const complete = async (
        page: Page,
        site: string,
        active: AbortSignal,
        handle: ElementHandle<Element>,
        inspected: Awaited<ReturnType<typeof inspectActionControl>>,
        progress: Awaited<ReturnType<typeof progressFor>>,
        checkNavigation: () => void,
      ) => {
        const { control, identity } = inspected;
        const run = point
          ? (signal: AbortSignal) =>
              clickAtPoint(
                page,
                handle,
                point,
                action,
                inspected,
                signal,
                () => browser.checkOwnerLock(signal),
                timing,
              )
          : prepareAction(page, handle, action, control, characters, timing);
        const readValue = () =>
          untilAborted(active, () =>
            handle.evaluate(readActionValue, {
              action: action.action,
              credential: control.credential,
            }),
          );
        const beforeValue = identity ? undefined : await readValue();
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
        const settle = AbortSignal.timeout(
          browserSubmissionTimeoutMs + typingTime,
        );
        // Popups that open during a click or key press are the agent's own.
        const outcome =
          action.action === 'click' || action.action === 'press'
            ? await browser.withAgentGesture(persistent.task, () =>
                actAndSettle(page, active, settle, run, timing.actionIdleMs),
              )
            : await actAndSettle(
                page,
                active,
                settle,
                run,
                timing.actionIdleMs,
              );
        active.throwIfAborted();
        checkNavigation();
        const afterValue = identity
          ? undefined
          : await readValue().catch(() => undefined);
        const step =
          identity &&
          JSON.stringify([
            progress.stepUrl,
            identity.role,
            identity.name,
            action.action,
            action.action === 'press' ? action.value : undefined,
          ]);
        const stuck = await progress.record(step, beforeValue !== afterValue);
        if (!stuck && 'error' in outcome) throw outcome.error;
        const capture =
          point || stuck || action.screenshot
            ? await captureBrowserScreenshot(
                page,
                active,
                {
                  request:
                    point || stuck
                      ? viewportScreenshot(action.screenshot)
                      : action.screenshot,
                  saved: workdir.saved,
                  taskId,
                  workdir: () => workdir(chat),
                },
                screenshotHandle,
                () => browser.checkOwnerLock(active),
              )
            : undefined;
        const redact = browserRedactor(
          persistent.redactions,
          persistent.redact,
        );
        const url = page.url();
        const title = renderWebText(redact((await page.title()).trim()), 512);
        const currentUrl = URL.parse(url);
        const controls =
          currentUrl?.protocol === 'https:' && siteFor(currentUrl, sites)
            ? await readBrowserControls(
                page,
                currentUrl.origin,
                active,
                redact,
                action,
              )
            : emptyBrowserControls;
        const href = identity?.role === 'link' ? control.href : undefined;
        return withBrowserScreenshot(
          {
            done: true,
            url: redact(url),
            title,
            ...controls,
            ...(point &&
              identity && {
                target: {
                  role: identity.role,
                  name: renderWebText(
                    redact(
                      identity.name ||
                        (href === undefined ? '' : (control.hrefPath ?? '')),
                    ),
                    120,
                  ),
                  ...(href !== undefined && { href: redact(href) }),
                },
              }),
            ...(stuck && { stuck: true, message: browserStuckMessage }),
          },
          capture,
        );
      };

      let deadline: AbortSignal | undefined = AbortSignal.timeout(
        totalTimeout + typingTime,
      );
      let selected: ElementHandle<Element> | undefined;
      try {
        const initial = await browser.useCurrent(
          persistent.task,
          sites,
          AbortSignal.any([task, deadline]),
          async (page, origin, site, active, checkNavigation) => {
            const progress = await progressFor(page, active);
            const ref = point ? undefined : screenshotRef(action.screenshot);
            [selected, screenshotHandle] = takeBrowserControls(
              page,
              action.ref,
              ref,
            );
            if (point)
              selected = await browserControlAtPoint(page, point, active);
            const handle = selected;
            if (!handle || (ref !== undefined && !screenshotHandle))
              throw staleBrowserControl();
            const inspected = await inspectActionControl(
              page,
              handle,
              origin,
              action,
              active,
            );
            const { approvalLabel } = inspected;
            if (approvalLabel !== undefined)
              return {
                approval: {
                  handle,
                  // Show the approver what the action will hit.
                  image: await captureApprovalImage(
                    page,
                    { handle, point },
                    {
                      saved: workdir.saved,
                      taskId,
                      workdir: () => workdir(chat),
                    },
                    active,
                    () => browser.checkOwnerLock(active),
                  ),
                  label: approvalLabel,
                  origin,
                  owner: browser.ownerTakeoverSignal(),
                  page,
                },
              };
            return {
              result: await complete(
                page,
                site.match,
                active,
                handle,
                inspected,
                progress,
                checkNavigation,
              ),
            };
          },
          options,
        );
        if (!initial.approval) return initial.result;

        // Release the tab before prompting so the owner can take over.
        deadline = undefined;
        const { handle, image, label, origin, owner, page } = initial.approval;
        const approval = AbortSignal.any([task, owner]);
        const redact = browserRedactor(
          persistent.redactions,
          persistent.redact,
        );
        const approved = await untilAborted(approval, async () =>
          requestApproval?.(
            {
              action: 'web.act.consequential',
              liveAction: true,
              description: [
                redact(origin),
                action.action === 'press' ? 'Enter' : 'Click',
                redact(label).replace(/\s+/gu, ' ').slice(0, 500),
              ].join(' · '),
              image,
              resource: { ...chat, type: 'chat' },
            },
            approval,
          ),
        );
        if (!approved)
          throw new ToolFailure(
            'Browser action approval was denied or timed out',
          );

        deadline = AbortSignal.timeout(totalTimeout + typingTime);
        return await browser.useCurrent(
          persistent.task,
          sites,
          AbortSignal.any([approval, deadline]),
          async (current, currentOrigin, site, active, checkNavigation) => {
            const progress = await progressFor(current, active);
            if (current !== page || currentOrigin !== origin)
              throw staleBrowserControl();
            const inspected = await inspectActionControl(
              current,
              handle,
              origin,
              action,
              active,
            );
            if (inspected.approvalLabel !== label) throw staleBrowserControl();
            return complete(
              current,
              site.match,
              active,
              handle,
              inspected,
              progress,
              checkNavigation,
            );
          },
          options,
        );
      } catch (error) {
        task.throwIfAborted();
        if (error instanceof ToolFailure) throw error;
        if (deadline?.aborted)
          throw new ToolFailure('The browser action timed out', {
            cause: error,
          });
        throw new ToolFailure('The browser action could not be completed', {
          cause: error,
        });
      } finally {
        if (screenshotHandle !== selected)
          void screenshotHandle?.dispose().catch(() => {});
        void selected?.dispose().catch(() => {});
      }
    },
  };
}
