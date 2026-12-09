import type { BrowserCredentialContext } from '@tsugimori/plugin-sdk';
import type { ElementHandle, Frame, Page } from 'playwright-core';

import { ToolFailure, untilAborted } from '@tsugimori/plugin-sdk';
import { setTimeout as delay } from 'node:timers/promises';

import type { BrowserTiming } from './browser-timing.ts';
import type { BrowseTask } from './web-browse.ts';

import { typeBrowserCharacters } from './browser-input.ts';
import {
  browserSubmissionTimeoutMs,
  CurrentBrowserTabUnavailable,
} from './persistent-browser.ts';
import { browserRedactor } from './web-browse.ts';

type Input = ElementHandle<HTMLInputElement>;
type PersistentTask = NonNullable<BrowseTask['persistent']>;
type FillArguments = Parameters<BrowserCredentialContext['fillCredentials']>;
type FieldName = keyof FillArguments[0];

const noNewPassword = 'No new-password field on this page';

async function submitLogin(
  page: Page,
  signal: AbortSignal,
  timeoutMs: number,
  checkFocus: () => Promise<void>,
  settleMs: number,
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
  name:
    | FieldName
    | 'confirm-password'
    | 'new-password-autocomplete'
    | 'password-pair'
    | 'signup-username'
    | 'totp-autocomplete',
  anchor?: Input,
) {
  const handle = await frame.evaluateHandle(
    ({ anchor, name, origin }) => {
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
      const autocomplete = (input: HTMLInputElement) =>
        input.autocomplete.toLowerCase().split(/\s+/u);
      const usernameField = (
        candidates: HTMLInputElement[],
        allowOnlyText = false,
      ) => {
        const text = candidates.filter((input) =>
          ['text', 'email', 'tel'].includes(input.type),
        );
        return (
          text.find((input) =>
            autocomplete(input).some(
              (part) => part === 'username' || part === 'email',
            ),
          ) ??
          text.find((input) => input.type === 'email') ??
          text.find((input) =>
            /user|email|e-mail|login|identifier/iu.test(description(input)),
          ) ??
          (allowOnlyText && text.length === 1 ? text[0]! : null)
        );
      };
      const passwords = inputs.filter((input) => input.type === 'password');
      if (name === 'new-password-autocomplete')
        return (
          inputs.find((input) =>
            autocomplete(input).includes('new-password'),
          ) ?? null
        );
      if (name === 'password-pair')
        return (
          passwords.find(
            (input) =>
              input.form &&
              passwords.some(
                (next) => next !== input && next.form === input.form,
              ),
          ) ?? null
        );
      if (name === 'newPassword') {
        const only = passwords[0];
        return passwords.length === 1 &&
          only?.form &&
          usernameField(inputs.filter((input) => input.form === only.form))
          ? only
          : null;
      }
      if (anchor && inputs.includes(anchor)) {
        if (name === 'signup-username') {
          const username = usernameField(
            inputs.filter(
              (input) => input !== anchor && input.form === anchor.form,
            ),
          );
          return username?.value === '' ? username : null;
        }
        if (name === 'confirm-password' && anchor.form)
          return (
            inputs
              .slice(inputs.indexOf(anchor) + 1)
              .find(
                (input) =>
                  input.type === 'password' &&
                  input.form === anchor.form &&
                  !autocomplete(input).includes('current-password'),
              ) ?? null
          );
      }
      if (name === 'totp-autocomplete')
        return (
          inputs.find((input) =>
            autocomplete(input).includes('one-time-code'),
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
      const password = passwords.find(
        (input) => !autocomplete(input).includes('new-password'),
      );
      if (name === 'password') return password ?? null;
      if (name === 'username')
        return usernameField(
          inputs.filter((input) => !password || input.form === password.form),
          Boolean(password?.form),
        );
      return null;
    },
    { anchor, name, origin },
  );
  const element = handle.asElement();
  if (element) return element;
  await handle.dispose();
}

function credentialFrames(page: Page, origin: string) {
  return page
    .frames()
    .filter((frame) => URL.parse(frame.url())?.origin === origin);
}

async function findNewPassword(
  page: Page,
  origin: string,
  signal: AbortSignal,
) {
  const frames = credentialFrames(page, origin);
  for (const name of [
    'new-password-autocomplete',
    'password-pair',
    'newPassword',
  ] as const) {
    for (const frame of frames) {
      signal.throwIfAborted();
      const field = await findField(frame, origin, name);
      if (field) return { field, frame };
    }
  }
  throw new ToolFailure(noNewPassword);
}

async function enterCredentials(
  page: Page,
  origin: string,
  values: FillArguments[0],
  signal: AbortSignal,
  trackSecret: (value: string, totp: boolean) => void,
  getTotp: FillArguments[1]['getTotp'],
  timing: BrowserTiming,
  submitTimeoutMs?: number,
) {
  const held: Input[] = [];
  try {
    const fields: { field: Input; name: FieldName }[] = [];
    const add = (name: FieldName, field: Input | undefined) => {
      if (!field) return;
      held.push(field);
      // Keep username first so that password or TOTP receives Enter.
      if (name === 'username') fields.unshift({ field, name });
      else fields.push({ field, name });
    };
    if (values.newPassword) {
      const { field, frame } = await findNewPassword(page, origin, signal);
      add('newPassword', field);
      add(
        'newPassword',
        await findField(frame, origin, 'confirm-password', field),
      );
      if (values.username)
        add(
          'username',
          await findField(frame, origin, 'signup-username', field),
        );
    } else {
      const frames = credentialFrames(page, origin);
      const find = async (name: Parameters<typeof findField>[2]) => {
        for (const frame of frames) {
          signal.throwIfAborted();
          const field = await findField(frame, origin, name);
          if (field) return field;
        }
      };
      const useTotp = Boolean(values.totp || getTotp);
      const password =
        values.password || useTotp ? await find('password') : undefined;
      const totp =
        !password && useTotp
          ? ((await find('totp-autocomplete')) ?? (await find('totp')))
          : undefined;
      add('password', password);
      add('totp', totp);
      if (!totp && values.username) add('username', await find('username'));
    }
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

    const filled = new Set<FieldName>();
    let last: Input | undefined;
    for (const { field, name } of fields) {
      signal.throwIfAborted();
      const value =
        values[name] || (name === 'totp' ? await getTotp?.(signal) : undefined);
      if (!value) continue;
      if (/[\r\n]/u.test(value))
        throw new ToolFailure(
          'The credential cannot be typed into a single-line field',
        );
      signal.throwIfAborted();
      await field.focus();
      await focused(field);
      if (values.newPassword && name === 'username') {
        if (!(await field.evaluate((input) => input.value === ''))) continue;
      } else {
        await page.keyboard.press('ControlOrMeta+A');
        await focused(field);
        await page.keyboard.press('Backspace');
      }
      if (name !== 'username') trackSecret(value, name === 'totp');
      await typeBrowserCharacters(page, value, () => focused(field), timing);
      filled.add(name);
      last = field;
    }
    if (!last)
      throw new ToolFailure(
        'No visible login field for the supplied credentials',
      );
    const field = last;
    if (submitTimeoutMs === undefined) await focused(field);
    else
      await submitLogin(
        page,
        signal,
        submitTimeoutMs,
        () => focused(field),
        timing.submitSettleMs,
      );
    return { filled: [...filled], submitted: submitTimeoutMs !== undefined };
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
  const requireOrigin = (origin: string, expected: string) => {
    authorize();
    if (origin !== expected)
      throw new ToolFailure(
        'The browser tab changed origin before credential entry',
      );
  };

  return {
    async checkNewPassword(expected, signal) {
      authorize();
      const browser = task.browser();
      if (!browser) throw new CurrentBrowserTabUnavailable();
      await browser.useCurrent(
        task.task,
        task.sites(),
        operation(signal),
        async (page, origin, _site, active) => {
          requireOrigin(origin, expected);
          const { field } = await findNewPassword(page, origin, active);
          await field.dispose();
        },
      );
    },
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
      if (values.newPassword) task.redactions.add(values.newPassword);
      const sites = task.sites();
      try {
        return await browser.useCurrent(
          task.task,
          sites,
          call,
          async (page, origin, site, active) => {
            requireOrigin(origin, expected);
            const result = await enterCredentials(
              page,
              origin,
              values,
              active,
              (value, totp) => {
                task.redactions.add(value);
                browser.trackSecret(task.task, value, site.match, totp);
              },
              getTotp,
              browser.timing,
              submit ? submissionTimeoutMs : undefined,
            );
            return {
              ...result,
              url: browserRedactor(task.redactions, task.redact)(page.url()),
            };
          },
          { noRetryOnTakeover: true },
        );
      } catch (error) {
        caller.throwIfAborted();
        if (error instanceof ToolFailure) throw error;
        if (call.aborted)
          throw new ToolFailure('Browser credential entry timed out', {
            cause: error,
          });
        throw new ToolFailure('Browser credentials could not be entered', {
          cause: error,
        });
      }
    },
    redact(values) {
      for (const value of values) if (value) task.redactions.add(value);
    },
  };
}
