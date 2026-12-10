import type { Config } from '@tsugimori/config';
import type { Store } from '@tsugimori/storage';
import type { Tracer } from '@tsugimori/trace';

import type { Logger } from './hooks.ts';

import { describeError } from './errors.ts';
import { systemMessages } from './system-messages.ts';

const day = 86_400_000;

/**
 * When the owner hears that a login ends, most urgent first: once it has
 * ended, a day before and a week before. Each is sent once per expiry.
 */
export const loginExpiryThresholds = [
  { name: 'expired', before: 0 },
  { name: '1d', before: day },
  { name: '7d', before: 7 * day },
] as const;

export type LoginExpiryThreshold =
  (typeof loginExpiryThresholds)[number]['name'];

/** A login whose end is known: an agent's own or a runner's own. */
export interface LoginExpiryTarget {
  expiresAt: number;
  /** What `/setup login` takes: the agent or runner ID. */
  id: string;
  kind: 'agent' | 'runner';
  /** Runners that share an agent's login and stop with it. */
  sharedBy?: readonly string[];
}

/** The most urgent threshold reached, or undefined while none is. */
export function dueThreshold(
  expiresAt: number,
  now: number,
): LoginExpiryThreshold | undefined {
  return loginExpiryThresholds.find(({ before }) => expiresAt - now <= before)
    ?.name;
}

/** `2026-12-23 21:05 (Asia/Taipei)` in the workspace time zone. */
export function formatLoginExpiry(at: number, timezone: string) {
  const text = new Intl.DateTimeFormat('sv-SE', {
    dateStyle: 'short',
    timeStyle: 'short',
    timeZone: timezone,
  }).format(at);
  return `${text} (${timezone})`;
}

/** The reminder text, in the workspace locale and time zone. */
export function loginExpiryText(
  target: LoginExpiryTarget,
  {
    locale,
    now,
    timezone,
  }: Pick<Config, 'locale' | 'timezone'> & {
    now: number;
  },
) {
  const m = systemMessages(locale).loginExpiry;
  const subject = m.subject(target.kind, target.id);
  const at = formatLoginExpiry(target.expiresAt, timezone);
  const ended = target.expiresAt <= now;
  return [
    ended
      ? m.expired(subject, at)
      : m.soon(subject, at, Math.ceil((target.expiresAt - now) / day)),
    target.kind === 'agent'
      ? m.agentImpact(target.sharedBy ?? [], ended)
      : m.runnerImpact(ended),
    m.action(target.id),
  ].join('\n');
}

/** How a reminder went: `undelivered` is retried at the next check. */
export type LoginExpirySend = 'sent' | 'undelivered';

interface Dependencies {
  config(): Pick<Config, 'locale' | 'timezone'>;
  log: Logger;
  now?(): number;
  redact(text: string): string;
  /** Sends the reminder to the owner's DM with a button that starts the login. */
  send(text: string, target: LoginExpiryTarget): Promise<LoginExpirySend>;
  store: Pick<Store, 'loginExpiryNoticeSent' | 'recordLoginExpiryNotice'>;
  /** The logins whose end is known now; reading them calls no model. */
  targets(): Promise<readonly LoginExpiryTarget[]>;
  trace: Pick<Tracer, 'record'>;
}

/**
 * Reminds the owner before an agent's or runner's login ends. Each check
 * reads the logins' end times and sends the most urgent threshold reached,
 * once per target and expiry; a new login changes the expiry and starts the
 * thresholds over. Checks run one at a time.
 */
export class LoginExpiryNotices {
  readonly #deps: Dependencies;
  #running?: Promise<void>;

  constructor(deps: Dependencies) {
    this.#deps = deps;
  }

  /** Runs a check, or joins the one already running. */
  check() {
    this.#running ??= this.#check().finally(() => {
      this.#running = undefined;
    });
    return this.#running;
  }

  /** Settles once the running check, if any, has finished. */
  async idle() {
    await this.#running;
  }

  async #check() {
    const { log, store, trace } = this.#deps;
    let targets: readonly LoginExpiryTarget[];
    try {
      targets = await this.#deps.targets();
    } catch (error) {
      log({
        level: 'warn',
        event: 'login_expiry.read_failed',
        error: describeError(error, this.#deps.redact),
      });
      return;
    }
    for (const target of targets) {
      const now = this.#deps.now?.() ?? Date.now();
      const threshold = dueThreshold(target.expiresAt, now);
      if (!threshold) continue;
      const key = `${target.kind}/${target.id}`;
      if (store.loginExpiryNoticeSent(key, target.expiresAt, threshold))
        continue;
      let outcome: LoginExpirySend;
      try {
        outcome = await this.#deps.send(
          loginExpiryText(target, { ...this.#deps.config(), now }),
          target,
        );
      } catch (error) {
        log({
          level: 'warn',
          event: `login_expiry.notice_failed.${threshold}`,
          target: key,
          error: describeError(error, this.#deps.redact),
        });
        continue;
      }
      trace.record(
        'login_expiry.notice',
        { target: key, threshold, expiresAt: target.expiresAt, outcome },
        0,
        outcome === 'sent' ? 'ok' : 'error',
      );
      if (outcome === 'sent')
        store.recordLoginExpiryNotice({
          target: key,
          expiresAt: target.expiresAt,
          threshold,
          sentAt: now,
        });
    }
  }
}
