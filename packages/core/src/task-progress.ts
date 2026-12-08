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

/** One progress message in the chat and the lines it should show. */
interface Slot {
  failed?: boolean;
  lines: string[];
  /** Lines already passed to the record callback. */
  recorded: number;
  sent?: Promise<MessageTarget[]>;
  shown?: string;
  targets: readonly MessageTarget[];
  /** The text of the last send or edit attempt, so a failed edit waits for the next update. */
  tried?: string;
}

const slotText = ({ lines }: Slot) => lines.join('\n');

/**
 * A task's progress message. In `delete` mode it shows the latest line and is
 * deleted when the task ends. In `keep` mode each new line is appended, an
 * identical consecutive line is skipped, the message continues in a new
 * message before it passes the platform's text length, and it stays in the
 * chat without a closing line. Edits keep the platform's edit interval.
 */
export class TaskProgress {
  readonly #deps: Dependencies;
  readonly #adapter: PlatformAdapter;
  readonly #address: Omit<OutboundMessage, 'text'>;
  readonly #taskId: string;
  readonly #keep: boolean;
  readonly #record: (text: string, messageId: string) => void;
  readonly #updates = new AbortController();
  readonly #signal: AbortSignal;
  readonly #session: AbortSignal;
  readonly #slots: Slot[] = [];
  #closed = false;
  #last?: string;
  #nextEdit = 0;
  #worker?: Promise<void>;

  constructor(
    deps: Dependencies,
    adapter: PlatformAdapter,
    address: Omit<OutboundMessage, 'text'>,
    taskId: string,
    signal: AbortSignal,
    session: AbortSignal,
    record: (text: string, messageId: string) => void,
    keep = false,
  ) {
    this.#deps = deps;
    this.#adapter = adapter;
    this.#address = address;
    this.#taskId = taskId;
    this.#keep = keep;
    this.#record = record;
    this.#session = session;
    this.#signal = AbortSignal.any([signal, session, this.#updates.signal]);
  }

  /** The platform adapter that shows the message. */
  get adapterId() {
    return this.#adapter.id;
  }

  hasMessage(chatId: string, messageId: string) {
    return this.#slots.some(({ targets }) =>
      targets.some(
        (target) =>
          target.messageId === messageId && conversationId(target) === chatId,
      ),
    );
  }

  /** The newest progress line. */
  get latest(): string | undefined {
    return this.#slots.at(-1)?.lines.at(-1);
  }

  // Returns at once; the send and later edits run in the background so
  // progress never delays the agent.
  async update(text: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const current = this.#slots.at(-1);
    if (this.#signal.aborted || current?.failed) return { skipped: true };
    if (!this.#keep) {
      if (current) current.lines = [text];
      else this.#slots.push({ lines: [text], recorded: 0, targets: [] });
    } else if (text !== this.#last) {
      this.#last = text;
      const limit = this.#adapter.capabilities.maxTextLength;
      if (
        current &&
        (limit === undefined ||
          slotText(current).length + 1 + text.length <= limit)
      )
        current.lines.push(text);
      else this.#slots.push({ lines: [text], recorded: 0, targets: [] });
    }
    this.#start(this.#signal, true);
    return { queued: true };
  }

  #start(signal: AbortSignal, send: boolean) {
    if (this.#worker || signal.aborted) return;
    this.#worker = this.#sync(signal, send).finally(() => {
      this.#worker = undefined;
      // An update that arrived while the loop was finishing starts it again.
      if (this.#pending(send)) this.#start(signal, send);
    });
  }

  #pending(send: boolean) {
    return this.#slots.find(
      (slot) =>
        !slot.failed &&
        (slot.sent
          ? slot.targets.length > 0 && slotText(slot) !== slot.tried
          : send),
    );
  }

  async #sync(signal: AbortSignal, send: boolean) {
    for (;;) {
      const slot = this.#pending(send);
      if (!slot || signal.aborted) return;
      if (slot.sent) await this.#edit(slot, signal);
      else await this.#send(slot, signal);
    }
  }

  async #send(slot: Slot, signal: AbortSignal) {
    const text = slotText(slot);
    const count = slot.lines.length;
    slot.tried = text;
    slot.sent = this.#deps.outbound.sendProgress(
      this.#adapter,
      { ...this.#address, text, parseTextMentions: false },
      AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      this.#taskId,
    );
    try {
      slot.targets = await slot.sent;
    } catch (error) {
      slot.failed = true;
      if (!signal.aborted) this.#warn('outbound.progress_send_failed', error);
      return;
    }
    if (!this.#closed) this.#shown(slot, text, count);
  }

  async #edit(slot: Slot, signal: AbortSignal) {
    const target = slot.targets[0]!;
    try {
      const wait = this.#nextEdit - performance.now();
      if (wait > 0) await delay(Math.ceil(wait), undefined, { signal });
      await this.#deps.outbound.taskCall(
        this.#adapter,
        target.chatId,
        signal,
        async (active) => {
          const text = slotText(slot);
          const count = slot.lines.length;
          slot.tried = text;
          if (text === slot.shown) return;
          await this.#deps.outbound.edit(this.#adapter, target, text, active);
          active.throwIfAborted();
          this.#shown(slot, text, count);
        },
        { timeoutMs: 5_000 },
      );
    } catch (error) {
      if (signal.aborted) {
        slot.tried = slot.shown;
        return;
      }
      this.#markEditTime();
      if (outboundRetryAfterMs(error) === undefined)
        this.#warn('outbound.progress_edit_failed', error);
      else slot.tried = slot.shown;
    }
  }

  #markEditTime() {
    this.#nextEdit =
      performance.now() +
      (this.#adapter.capabilities.outboundRate?.editIntervalMs ??
        progressEditIntervalMs);
  }

  /** Records what the chat now shows; kept messages record only their new lines. */
  #shown(slot: Slot, text: string, count: number) {
    slot.shown = text;
    this.#markEditTime();
    const messageId = slot.targets[0]!.messageId;
    if (!this.#keep) {
      this.#record(text, messageId);
      return;
    }
    const added = slot.lines.slice(slot.recorded, count);
    slot.recorded = Math.max(slot.recorded, count);
    if (added.length) this.#record(added.join('\n'), messageId);
  }

  stopUpdates() {
    this.#updates.abort();
  }

  async close() {
    if (this.#closed) return;
    this.#closed = true;
    this.stopUpdates();
    if (!this.#slots.length) return;
    const signal = AbortSignal.any([
      this.#session,
      AbortSignal.timeout(cleanupTimeoutMs),
    ]);
    let sent: (readonly MessageTarget[])[];
    try {
      sent = await untilAborted(signal, () =>
        Promise.all(
          this.#slots.map((slot) => slot.sent?.catch(() => []) ?? []),
        ),
      );
      await untilAborted(signal, async () => this.#worker);
    } catch (error) {
      this.#warn(
        this.#keep
          ? 'outbound.progress_edit_failed'
          : 'outbound.progress_delete_failed',
        error,
      );
      return;
    }
    if (this.#keep) {
      // Shows lines that waited for the edit interval; a message that was
      // never sent stays unsent.
      await this.#sync(signal, false);
      return;
    }
    for (const target of sent.flat()) {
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
