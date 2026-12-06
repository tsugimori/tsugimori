import type {
  MessageTarget,
  OutboundMessage,
  PlatformAdapter,
} from '@tsugimori/plugin-sdk';

import { outboundRetryAfterMs, untilAborted } from '@tsugimori/plugin-sdk';
import { setTimeout as delay } from 'node:timers/promises';

import type { Logger } from './hooks.ts';
import type { Outbound } from './outbound.ts';

import { describeError } from './errors.ts';
import { progressEditIntervalMs } from './outbound-rate.ts';
import { conversationId } from './outbound.ts';

const cleanupTimeoutMs = 45_000;

interface Dependencies {
  log: Logger;
  outbound: Outbound;
  redact(text: string): string;
}

export class TaskProgress {
  readonly #deps: Dependencies;
  readonly #adapter: PlatformAdapter;
  readonly #address: Omit<OutboundMessage, 'text'>;
  readonly #taskId: string;
  readonly #record: (text: string, messageId: string) => void;
  readonly #updates = new AbortController();
  readonly #signal: AbortSignal;
  readonly #session: AbortSignal;
  #closed = false;
  #first?: Promise<MessageTarget[]>;
  #edit?: Promise<void>;
  #nextEdit = 0;
  #pending?: string;
  #targets: readonly MessageTarget[] = [];
  #text?: string;

  constructor(
    deps: Dependencies,
    adapter: PlatformAdapter,
    address: Omit<OutboundMessage, 'text'>,
    taskId: string,
    signal: AbortSignal,
    session: AbortSignal,
    record: (text: string, messageId: string) => void,
  ) {
    this.#deps = deps;
    this.#adapter = adapter;
    this.#address = address;
    this.#taskId = taskId;
    this.#record = record;
    this.#session = session;
    this.#signal = AbortSignal.any([signal, session, this.#updates.signal]);
  }

  hasMessage(chatId: string, messageId: string) {
    return this.#targets.some(
      (target) =>
        target.messageId === messageId && conversationId(target) === chatId,
    );
  }

  // Returns at once; the send and later edits run in the background so
  // progress never delays the agent.
  async update(text: string, signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.#signal.aborted) return { skipped: true };
    if (!this.#first) {
      const deadline = AbortSignal.any([
        this.#signal,
        AbortSignal.timeout(10_000),
      ]);
      this.#first = this.#deps.outbound
        .sendProgress(
          this.#adapter,
          { ...this.#address, text, parseTextMentions: false },
          deadline,
          this.#taskId,
        )
        .then((targets) => {
          this.#targets = targets;
          if (!this.#closed) this.#setText(text, targets[0]!.messageId);
          return targets;
        });
      void this.#first.catch((error: unknown) => {
        if (!this.#signal.aborted)
          this.#warn('outbound.progress_send_failed', error);
      });
      return { queued: true };
    }
    this.#pending = text;
    void this.#first.then(
      ([target]) => {
        if (!this.#signal.aborted) this.#scheduleEdit(target!);
      },
      () => {},
    );
    return { queued: true };
  }

  #scheduleEdit(target: MessageTarget) {
    if (
      this.#edit ||
      this.#signal.aborted ||
      this.#pending === undefined ||
      this.#pending === this.#text
    )
      return;
    this.#edit = this.#editLatest(target)
      .catch((error: unknown) => {
        if (!this.#signal.aborted)
          this.#warn('outbound.progress_edit_failed', error);
      })
      .finally(() => {
        this.#edit = undefined;
        this.#scheduleEdit(target);
      });
  }

  #markEditTime() {
    this.#nextEdit =
      performance.now() +
      (this.#adapter.capabilities.outboundRate?.editIntervalMs ??
        progressEditIntervalMs);
  }

  #setText(text: string, messageId: string) {
    this.#text = text;
    this.#markEditTime();
    this.#record(text, messageId);
  }

  async #editLatest(target: MessageTarget) {
    const signal = this.#signal;
    while (this.#pending !== this.#text && this.#pending !== undefined) {
      const wait = this.#nextEdit - performance.now();
      if (wait > 0) await delay(Math.ceil(wait), undefined, { signal });
      try {
        await this.#deps.outbound.taskCall(
          this.#adapter,
          target.chatId,
          signal,
          async (active) => {
            const text = this.#pending;
            this.#pending = undefined;
            if (text === this.#text || text === undefined) return;
            await this.#adapter.editMessage!(target, text, active);
            active.throwIfAborted();
            this.#setText(text, target.messageId);
          },
          { timeoutMs: 5_000 },
        );
      } catch (error) {
        if (signal.aborted) return;
        this.#markEditTime();
        if (outboundRetryAfterMs(error) === undefined)
          this.#warn('outbound.progress_edit_failed', error);
      }
    }
  }

  stopUpdates() {
    this.#updates.abort();
  }

  async close() {
    if (this.#closed) return;
    this.#closed = true;
    this.stopUpdates();
    const first = this.#first;
    if (!first) return;
    const signal = AbortSignal.any([
      this.#session,
      AbortSignal.timeout(cleanupTimeoutMs),
    ]);
    let targets;
    try {
      targets = await untilAborted(signal, () => first.catch(() => []));
    } catch (error) {
      this.#warn('outbound.progress_delete_failed', error);
      return;
    }
    for (const target of targets) {
      const remove = () =>
        this.#deps.outbound.taskCall(
          this.#adapter,
          target.chatId,
          signal,
          (active) => this.#adapter.deleteMessage!(target, active),
          { timeoutMs: 10_000 },
        );
      try {
        try {
          await remove();
        } catch (error) {
          if (outboundRetryAfterMs(error) === undefined) throw error;
          await remove();
        }
      } catch (error) {
        this.#warn('outbound.progress_delete_failed', error);
      }
    }
  }

  #warn(event: string, error: unknown) {
    this.#deps.log({
      level: 'warn',
      event,
      taskId: this.#taskId,
      adapterId: this.#adapter.id,
      error: describeError(error, this.#deps.redact),
    });
  }
}
