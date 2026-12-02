import type { BrowserCredentialContext } from '@tsugimori/plugin-sdk';
import type { ElementHandle, Frame, Page } from 'playwright-core';

import { ToolFailure } from '@tsugimori/plugin-sdk';
import { randomInt } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

import type { BrowseTask } from './web-browse.ts';

import { untilAborted } from './abort.ts';
import {
  browserSubmissionTimeoutMs,
  CurrentBrowserTabUnavailable,
} from './persistent-browser.ts';
import { browserRedactor } from './web-browse.ts';

type FieldName = 'password' | 'totp' | 'username';
type Input = ElementHandle<HTMLInputElement>;
type PersistentTask = NonNullable<BrowseTask['persistent']>;
type FillArguments = Parameters<BrowserCredentialContext['fillCredentials']>;

const settleMs = 2_000;

async function submitLogin(
  page: Page,
  signal: AbortSignal,
  timeoutMs: number,
  checkFocus: () => Promise<void>,
) {
  // Chromium distinguishes a new document (including a reload) from a
  // history or fragment change, even when both produce a framenavigated event.
  const session = await page.context().newCDPSession(page);
  try {
    const frame = await untilAborted(signal, async () => {
      await session.send('Page.enable');
      await session.send('Page.setLifecycleEventsEnabled', { enabled: true });
      const { frameTree } = await session.send('Page.getFrameTree');
      return frameTree.frame;
    });
    await checkFocus();
    const url = page.url();
    const loaded = Promise.withResolvers<void>();
    const idle = Promise.withResolvers<void>();
    const changed = Promise.withResolvers<void>();
    let loaderId: string | undefined;
    session.on('Page.frameNavigated', ({ frame: next }) => {
      if (!next.parentId) loaderId = next.loaderId;
    });
    session.on('Page.lifecycleEvent', (event) => {
      if (event.frameId !== frame.id || event.loaderId !== loaderId) return;
      if (event.name === 'load') loaded.resolve();
      if (event.name === 'networkIdle') idle.resolve();
    });
    session.on('Page.navigatedWithinDocument', (event) => {
      if (event.frameId === frame.id && event.url !== url) changed.resolve();
    });

    const stop = new AbortController();
    const closed = () => stop.abort(new ToolFailure('The browser tab closed'));
    page.once('close', closed);
    if (page.isClosed()) closed();
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), timeoutMs);
    const wait = AbortSignal.any([signal, deadline.signal, stop.signal]);
    const settle = () => delay(settleMs, undefined, { signal: wait });
    try {
      const settled = Promise.race([
        untilAborted(wait, () => loaded.promise).then(() =>
          Promise.race([settle(), untilAborted(wait, () => idle.promise)]),
        ),
        untilAborted(wait, () => changed.promise).then(settle),
      ]);
      const press = untilAborted(wait, () => page.keyboard.press('Enter'));
      await Promise.race([settled, press.then(() => settled)]);
    } catch (error) {
      signal.throwIfAborted();
      stop.signal.throwIfAborted();
      if (!deadline.signal.aborted) throw error;
    } finally {
      clearTimeout(timer);
      stop.abort();
      page.off('close', closed);
    }
  } finally {
    void session.detach().catch(() => {});
  }
}

async function findField(
  frame: Frame,
  origin: string,
  name: FieldName | 'totp-autocomplete',
) {
  const handle = await frame.evaluateHandle(
    ({ name, origin }) => {
      if (location.origin !== origin) return null;
      const inputs = [...document.querySelectorAll('input')].filter((input) => {
        if (
          input.matches(':disabled, [readonly]') ||
          !input.getClientRects().length ||
          getComputedStyle(input).visibility !== 'visible'
        )
          return false;
        return !input.form || URL.parse(input.form.action)?.origin === origin;
      });
      const description = (input: HTMLInputElement) =>
        [
          input.name,
          input.id,
          input.placeholder,
          input.getAttribute('aria-label'),
          ...Array.from(input.labels ?? [], (label) => label.textContent),
        ].join(' ');
      if (name === 'totp-autocomplete')
        return (
          inputs.find((input) =>
            input.autocomplete
              .toLowerCase()
              .split(/\s+/u)
              .includes('one-time-code'),
          ) ?? null
        );
      if (name === 'totp')
        return (
          inputs.find(
            (input) =>
              ['text', 'number', 'tel'].includes(input.type) &&
              (!input.hasAttribute('maxlength') ||
                (input.maxLength >= 6 && input.maxLength <= 8)) &&
              /otp|2fa|mfa|code|verification|驗證碼/iu.test(description(input)),
          ) ?? null
        );
      const password = inputs.find(
        (input) =>
          input.type === 'password' &&
          !input.autocomplete
            .toLowerCase()
            .split(/\s+/u)
            .includes('new-password'),
      );
      if (name === 'password') return password ?? null;

      const text = inputs.filter(
        (input) =>
          ['text', 'email', 'tel'].includes(input.type) &&
          (!password || input.form === password.form),
      );
      const labelled = text.find((input) =>
        input.autocomplete
          .toLowerCase()
          .split(/\s+/u)
          .some((part) => part === 'username' || part === 'email'),
      );
      return (
        labelled ??
        text.find((input) => input.type === 'email') ??
        text.find((input) =>
          /user|email|e-mail|login|identifier/iu.test(description(input)),
        ) ??
        (password?.form && text.length === 1 ? text[0]! : null)
      );
    },
    { name, origin },
  );
  const element = handle.asElement();
  if (element) return element;
  await handle.dispose();
}

async function enterLogin(
  page: Page,
  origin: string,
  values: FillArguments[0],
  signal: AbortSignal,
  redactions: Set<string>,
  getTotp: FillArguments[1]['getTotp'],
  submitTimeoutMs?: number,
) {
  const held: Input[] = [];
  try {
    const frames = page
      .frames()
      .filter((frame) => URL.parse(frame.url())?.origin === origin);
    const find = async (name: Parameters<typeof findField>[2]) => {
      for (const frame of frames) {
        signal.throwIfAborted();
        const field = await findField(frame, origin, name);
        if (field) {
          held.push(field);
          return field;
        }
      }
    };
    const useTotp = Boolean(values.totp || getTotp);
    const password =
      values.password || useTotp ? await find('password') : undefined;
    const totp =
      !password && useTotp
        ? ((await find('totp-autocomplete')) ?? (await find('totp')))
        : undefined;
    const username =
      !totp && values.username ? await find('username') : undefined;
    const fields = { password, totp, username };

    const focused = async (field: Input) => {
      signal.throwIfAborted();
      if (
        URL.parse(page.url())?.origin !== origin ||
        !(await field.evaluate(
          (input, origin) =>
            location.origin === origin &&
            document.activeElement === input &&
            input.isConnected &&
            !input.matches(':disabled, [readonly]') &&
            (!input.form || URL.parse(input.form.action)?.origin === origin),
          origin,
        ))
      )
        throw new ToolFailure('The login field changed before submission');
      signal.throwIfAborted();
    };

    const filled: FieldName[] = [];
    let last: Input | undefined;
    for (const name of ['username', 'password', 'totp'] as const) {
      const field = fields[name];
      if (!field) continue;
      signal.throwIfAborted();
      const value =
        values[name] || (name === 'totp' ? await getTotp?.(signal) : undefined);
      if (!value) continue;
      if (name === 'totp') redactions.add(value);
      if (/[\r\n]/u.test(value))
        throw new ToolFailure(
          'The credential cannot be typed into a single-line field',
        );
      signal.throwIfAborted();
      await field.focus();
      await focused(field);
      await page.keyboard.press('ControlOrMeta+A');
      await focused(field);
      await page.keyboard.press('Backspace');
      for (const key of value) {
        await focused(field);
        await page.keyboard.type(key, { delay: randomInt(40, 141) });
      }
      filled.push(name);
      last = field;
    }
    if (!last)
      throw new ToolFailure(
        'No visible login field for the supplied credentials',
      );
    const field = last;
    if (submitTimeoutMs === undefined) await focused(field);
    else await submitLogin(page, signal, submitTimeoutMs, () => focused(field));
    return { filled, submitted: submitTimeoutMs !== undefined };
  } finally {
    for (const field of held) void field.dispose().catch(() => {});
  }
}

export function browserCredentials(
  task: PersistentTask | undefined,
  caller: AbortSignal,
  authorize: () => void,
  submissionTimeoutMs = browserSubmissionTimeoutMs,
): BrowserCredentialContext | undefined {
  if (!task?.browser() || !task.sites().length) return;
  const operation = (signal?: AbortSignal) =>
    AbortSignal.any([caller, signal ?? AbortSignal.timeout(40_000)]);

  return {
    async current(signal) {
      authorize();
      const browser = task.browser();
      if (!browser) return;
      try {
        return await browser.useCurrent(
          task.task,
          task.sites(),
          operation(signal),
          async (_page, origin, site) => ({ origin, site: site.match }),
        );
      } catch (error) {
        if (!(error instanceof CurrentBrowserTabUnavailable)) throw error;
      }
    },
    async fillCredentials(
      values,
      { getTotp, origin: expected, signal, submit },
    ) {
      authorize();
      const browser = task.browser();
      if (!browser) throw new CurrentBrowserTabUnavailable();
      const call = operation(signal);
      if (values.password) task.redactions.add(values.password);
      const sites = task.sites();
      try {
        return await browser.useCurrent(
          task.task,
          sites,
          call,
          async (page, origin, site, active) => {
            authorize();
            if (origin !== expected)
              throw new ToolFailure(
                'The browser tab changed origin before credential entry',
              );
            const result = await browser.withSubmissionWindow(
              page,
              site,
              sites,
              active,
              () =>
                enterLogin(
                  page,
                  origin,
                  values,
                  active,
                  task.redactions,
                  getTotp,
                  submit ? submissionTimeoutMs : undefined,
                ),
            );
            return {
              ...result,
              url: browserRedactor(task.redactions)(page.url()),
            };
          },
          { noRetryOnTakeover: true },
        );
      } catch (error) {
        caller.throwIfAborted();
        if (error instanceof ToolFailure) throw error;
        if (call.aborted)
          throw new ToolFailure('Browser credential entry timed out');
        throw new ToolFailure('Browser credentials could not be entered');
      }
    },
    redact(values) {
      for (const value of values) if (value) task.redactions.add(value);
    },
  };
}
