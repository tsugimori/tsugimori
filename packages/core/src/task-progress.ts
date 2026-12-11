import type {
  MessageTarget,
  OutboundMessage,
  PlatformAdapter,
} from '@tsugimori/plugin-sdk';
import type { TraceSpan } from '@tsugimori/storage';
import type { Tracer } from '@tsugimori/trace';

import {
  outboundRetryAfterMs,
  plainSetupText,
  untilAborted,
} from '@tsugimori/plugin-sdk';
import { setTimeout as delay } from 'node:timers/promises';

import type { Logger } from './hooks.ts';
import type { Outbound } from './outbound.ts';

import { describeError, recordError } from './errors.ts';
import { progressEditIntervalMs } from './outbound-rate.ts';
import { conversationId } from './outbound.ts';

const cleanupTimeoutMs = 45_000;

interface Dependencies {
  log: Logger;
  outbound: Outbound;
  redact(text: string): string;
  /** Records each send, edit, and deletion of the message. */
  trace?: Tracer;
}

/**
 * What a progress message shows, as its trace spans name it: a runner or
 * background job's status (`job`), or a task's message, which shows the
 * framework's status alone (`status`) or the agent's `send.progress` lines,
 * with the framework's status after them while it shows (`progress`).
 */
export type ProgressKind = 'job' | 'progress' | 'status';

/**
 * Which kind a progress message's spans record: a job's status, the
 * framework's status alone (such as a queued task's), or a task's message,
 * whose kind follows what it shows.
 */
export type ProgressSpans =
  { jobId: string; kind: 'job' } | { kind: 'status' } | { kind: 'task' };

/** One progress message in the chat and the lines it should show. */
interface Slot {
  failed?: boolean;
  lines: string[];
  /** The text of the last send or edit the platform accepted, for the deletion's span. */
  platformText?: string;
  /** Lines already passed to the record callback. */
  recorded: number;
  /** The lines last passed to the record callback in `delete` mode. */
  recordedText?: string;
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
 *
 * The framework's note shows after the last line, or alone before the first
 * line. A new line removes it, and it is never recorded or kept: a message
 * that shows only the note is deleted when the task ends in either mode.
 */
export class TaskProgress {
  readonly #deps: Dependencies;
  readonly #adapter: PlatformAdapter;
  readonly #address: Omit<OutboundMessage, 'text'>;
  readonly #taskId: string;
  readonly #keep: boolean;
  readonly #record: (text: string, messageId: string) => void;
  readonly #spans: ProgressSpans;
  readonly #updates = new AbortController();
  readonly #signal: AbortSignal;
  readonly #session: AbortSignal;
  readonly #slots: Slot[] = [];
  #closed = false;
  #last?: string;
  #nextEdit = 0;
  #note?: string;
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
    spans: ProgressSpans = { kind: 'task' },
  ) {
    this.#deps = deps;
    this.#adapter = adapter;
    this.#address = address;
    this.#taskId = taskId;
    this.#keep = keep;
    this.#record = record;
    this.#spans = spans;
    this.#session = session;
    this.#signal = AbortSignal.any([signal, session, this.#updates.signal]);
  }

  /** The platform adapter that shows the message. */
  get adapterId() {
    return this.#adapter.id;
  }

  /** The platform conversation that shows the message. */
  get chatId() {
    return this.#address.chatId;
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
    const line = this.#slots.at(-1)?.lines.at(-1);
    return line === undefined ? undefined : plainSetupText(line);
  }

  /**
   * The text a slot shows: its lines, then the note on the last slot when
   * both fit the platform's text length.
   */
  #text(slot: Slot) {
    const lines = slotText(slot);
    const limit = this.#adapter.capabilities.maxTextLength;
    return slot === this.#slots.at(-1) &&
      this.#note &&
      (limit === undefined || lines.length + this.#note.length <= limit)
      ? lines + this.#note
      : lines;
  }

  // Returns at once; the send and later edits run in the background so
  // progress never delays the agent.
  async update(text: string, signal: AbortSignal) {
    signal.throwIfAborted();
    // A message that failed while it showed only the note gives way to a new
    // one; one that failed with the agent's own lines stops the updates.
    if (this.#slots.length === 1 && this.#failedWithNoteOnly(this.#slots[0]!))
      this.#slots.pop();
    const current = this.#slots.at(-1);
    if (this.#signal.aborted || current?.failed) return { skipped: true };
    this.#note = undefined;
    if (!this.#keep) {
      if (current) current.lines = [text];
      else this.#slots.push({ lines: [text], recorded: 0, targets: [] });
    } else if (text !== this.#last) {
      this.#last = text;
      const limit = this.#adapter.capabilities.maxTextLength;
      if (
        current &&
        (!current.lines.length ||
          limit === undefined ||
          slotText(current).length + 1 + text.length <= limit)
      )
        current.lines.push(text);
      else this.#slots.push({ lines: [text], recorded: 0, targets: [] });
    }
    this.#start(this.#signal, true);
    return { queued: true };
  }

  #failedWithNoteOnly(slot: Slot) {
    return slot.failed === true && !slot.lines.length;
  }

  /**
   * Sets or clears the framework's note. It shows alone until the first
   * line, then after the last line. Returns at once like `update`. A change
   * that edits a message is skipped when `mayEdit` says no.
   */
  note(text: string | undefined, mayEdit: () => boolean = () => true) {
    const current = this.#slots.at(-1);
    if (this.#signal.aborted || current?.failed || text === this.#note) return;
    if (current && !mayEdit()) return;
    this.#note = text;
    if (!current) {
      if (!text) return;
      this.#slots.push({ lines: [], recorded: 0, targets: [] });
    }
    this.#start(this.#signal, true);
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
    return this.#slots.find((slot) => {
      if (slot.failed) return false;
      const text = this.#text(slot);
      // A message with only the note is deleted when the note goes.
      if (!text) return false;
      return slot.sent ? slot.targets.length > 0 && text !== slot.tried : send;
    });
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
    const text = this.#text(slot);
    const lines = [...slot.lines];
    slot.tried = text;
    slot.sent = this.#deps.outbound.sendProgress(
      this.#adapter,
      { ...this.#address, text, parseTextMentions: false },
      AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      this.#taskId,
      { attrs: this.#spanAttrs(slot, text), redact: this.#deps.redact },
    );
    try {
      slot.targets = await slot.sent;
      slot.platformText = text;
      this.#recordNotice(slot, text);
    } catch (error) {
      slot.failed = true;
      if (!signal.aborted) this.#warn('outbound.progress_send_failed', error);
      return;
    }
    if (!this.#closed) this.#shown(slot, text, lines);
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
          const text = this.#text(slot);
          const lines = [...slot.lines];
          slot.tried = text;
          if (text === slot.shown) return;
          await this.#traced('outbound.progress_edit', target, slot, text, () =>
            this.#deps.outbound.edit(this.#adapter, target, text, active, {
              record: false,
            }),
          );
          slot.platformText = text;
          this.#recordNotice(slot, text);
          active.throwIfAborted();
          this.#shown(slot, text, lines);
        },
        { timeoutMs: 5_000 },
      );
    } catch (error) {
      if (signal.aborted) {
        slot.tried = slot.shown;
        return;
      }
      const retryAfter = outboundRetryAfterMs(error);
      // After a rate limit the next edit waits out the platform's delay too,
      // so the status does not run into the limit again.
      this.#markEditTime(retryAfter);
      if (retryAfter === undefined)
        this.#warn('outbound.progress_edit_failed', error);
      // A limited edit of the agent's own lines tries again after the
      // interval; one with the note waits for the note's next update.
      else if (slot.tried === slotText(slot)) slot.tried = slot.shown;
    }
  }

  #markEditTime(retryAfterMs = 0) {
    this.#nextEdit =
      performance.now() +
      retryAfterMs +
      (this.#adapter.capabilities.outboundRate?.editIntervalMs ??
        progressEditIntervalMs);
  }

  /**
   * Records what the chat now shows without the note; kept messages record
   * only their new lines.
   */
  #shown(slot: Slot, text: string, lines: readonly string[]) {
    slot.shown = text;
    this.#markEditTime();
    const messageId = slot.targets[0]!.messageId;
    if (!this.#keep) {
      // The lines as sent: a newer line may have replaced them meanwhile.
      const shown = lines.join('\n');
      if (!shown || shown === slot.recordedText) return;
      slot.recordedText = shown;
      this.#record(plainSetupText(shown), messageId);
      return;
    }
    const added = lines.slice(slot.recorded);
    slot.recorded = Math.max(slot.recorded, lines.length);
    if (added.length) this.#record(plainSetupText(added.join('\n')), messageId);
  }

  /**
   * Records the message as a bot notice. Only the framework's own status,
   * such as "Thinking…" or the queue position, keeps its text; once the
   * agent's lines or a job's label show, the notice keeps only its kind.
   */
  #recordNotice(slot: Slot, text: string) {
    const status = this.#progressKind(slot) === 'status';
    this.#deps.outbound.recordNotice(
      this.#adapter.id,
      slot.targets,
      status ? 'progress-status' : 'progress',
      status ? plainSetupText(text) : null,
    );
  }

  #progressKind(slot: Slot): ProgressKind {
    return this.#spans.kind !== 'task'
      ? this.#spans.kind
      : slot.lines.length
        ? 'progress'
        : 'status';
  }

  /**
   * The span attributes of a slot's message: its kind and the redacted text
   * it shows or was asked to show, before platform formatting. A text that
   * cannot be redacted is left out, and the message is still sent.
   */
  #spanAttrs(slot: Slot, text: string | undefined): TraceSpan['attrs'] {
    const kind = this.#progressKind(slot);
    const attrs: TraceSpan['attrs'] = {
      kind,
      ...(this.#spans.kind === 'job' && { jobId: this.#spans.jobId }),
    };
    if (text !== undefined)
      try {
        attrs.text = this.#deps.redact(text);
      } catch (error) {
        this.#deps.log({
          level: 'warn',
          event: 'outbound.progress_record_failed',
          taskId: this.#taskId,
          adapterId: this.#adapter.id,
          // The redactor itself failed: the error is the redactor's own.
          error: describeError(error),
        });
      }
    return attrs;
  }

  async #traced<T>(
    name: string,
    target: MessageTarget,
    slot: Slot,
    text: string | undefined,
    run: () => Promise<T>,
  ) {
    const trace = this.#deps.trace;
    if (!trace) return run();
    const attrs: TraceSpan['attrs'] = {
      ...this.#spanAttrs(slot, text),
      adapterId: this.#adapter.id,
      chatId: target.chatId,
      messageId: target.messageId,
      taskId: this.#taskId,
    };
    const end = trace.begin(name, attrs);
    try {
      const result = await run();
      end();
      return result;
    } catch (error) {
      recordError(attrs, error, this.#deps.redact);
      end('error');
      throw error;
    }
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
    this.#note = undefined;
    const removed = this.#slots.flatMap((slot, index) =>
      this.#keep && slot.lines.length
        ? []
        : (sent[index] ?? []).map((target) => ({ slot, target })),
    );
    // Kept messages show lines that waited for the edit interval, without the
    // note; a message that was never sent stays unsent.
    if (this.#keep) await this.#sync(signal, false);
    for (const { slot, target } of removed) {
      const remove = () =>
        this.#deps.outbound.taskCall(
          this.#adapter,
          target.chatId,
          signal,
          (active) =>
            this.#traced(
              'outbound.progress_delete',
              target,
              slot,
              slot.platformText,
              () => this.#adapter.deleteMessage!(target, active),
            ),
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
