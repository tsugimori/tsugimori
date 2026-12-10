import type {
  ContextBlock,
  ContextSupplement,
  InboundMessage,
  OutboundMessage,
} from '@tsugimori/plugin-sdk';
import type { TriggerMode } from '@tsugimori/storage';

import type { TaskAction } from './task-activity.ts';

/** A one-off turn started by /ask, /btw or /review. */
export type SessionCommand =
  | { mode: 'ask' | 'btw'; prompt: string }
  /**
   * A private command the owner sent from the admin console as a chat member.
   * Like /btw it branches from the chat's session and stays out of ordinary
   * history; its replies stay in the console.
   */
  | { mode: 'member'; prompt: string }
  /** Reviews the recorded task that delivered the replied-to message. */
  | { mode: 'review'; prompt: string; taskId: string };

export interface TaskInput {
  /**
   * Set on a new mention that does not reply to anything. When a task is
   * running in the chat, the mention still starts its own task at once, and
   * the classifier decides alongside whether it only supplements a running one.
   */
  classify?: boolean;
  commandAuthorized?(): boolean;
  compact?: boolean;
  /**
   * A work chat turn that a non-owner triggered from one chat sees only the
   * messages mirrored from that chat; the value is their mirror ID prefix.
   */
  historySource?: string;
  incognitoPrompt?: string;
  incognitoThreadId?: number;
  message: InboundMessage & {
    migratedFromChatId?: string;
  };
  /**
   * The owner started this turn from the admin console for a stored message.
   * It runs as the message's sender, with the sender's rights and memory,
   * even where the sender could not trigger the agent.
   */
  ownerStarted?: boolean;
  receivedAt?: number;
  revision?: number;
  scheduled?: {
    authorized(): boolean;
    /**
     * Whether the turn continues the chat's agent session like an ordinary
     * turn; true for job wake-ups and update results, which run in the chat
     * they report to. A schedule starts its own session.
     */
    continuesSession?: boolean;
    delayNote: string;
    /**
     * What the gateway tells the agent to do in this turn, such as with a job
     * wake-up. It goes after the newest message as trusted turn instructions
     * and is not part of the stored message.
     */
    instructions?: string;
    /** Whether the turn may use memory as the message's sender; true for schedules, false for job wake-ups. */
    memory: boolean;
    model?: string;
    target: Omit<OutboundMessage, 'text'>;
  };
  seq: number;
  sessionCommand?: SessionCommand;
  /** Trigger mode when an ordinary message was admitted. */
  triggerMode?: TriggerMode | null;
  /**
   * Set when the message reached the agent only because the chat reads every
   * message, so the agent decides whether to answer. The framework shows no
   * status of its own for such a turn.
   */
  unaddressed?: boolean;
}

export interface PendingContext {
  /** What the chat's other tasks did since this task last heard of them. */
  actions: TaskAction[];
  inputs: TaskInput[];
  omitted: number;
  /** IDs of merged messages the user deleted after the agent saw them. */
  withdrawn: string[];
}

export class Supplements {
  #actions: TaskAction[] = [];
  readonly #contextSeqs = new Set<number>();
  #collected: TaskInput[] = [];
  #replies: TaskInput[] = [];
  #queue: TaskInput[] = [];
  readonly contextDeadline?: number;
  readonly delivered = new Set<number>();
  #available = Promise.withResolvers<void>();
  #context: TaskInput[] = [];
  #contextAvailable = Promise.withResolvers<void>();
  #contextClosed = false;
  #contextFinished = false;
  #contextGeneration = 0;
  #contextCount = 0;
  #contextLength = 0;
  #omitted = 0;
  #omittedTotal = 0;
  #sourceEdit?: { index: number; input: TaskInput };
  #withdrawn: string[] = [];

  constructor(contextDeadline?: number) {
    this.contextDeadline = contextDeadline;
  }

  get pendingCount() {
    return this.#queue.length;
  }

  push(input: TaskInput) {
    this.#queue.push(input);
    this.#replies.push(input);
    if (this.contextDeadline !== undefined) this.#collected.push(input);
    this.#wake();
  }

  /** Queues what another task of the chat did, for the next delivery. */
  pushAction(action: TaskAction) {
    this.#actions.push(action);
    this.#wakeContext();
  }

  takeActions() {
    return this.#actions.splice(0);
  }

  /** Drops queued actions of tasks whose actions the task learns another way. */
  dropActions(taskIds: ReadonlySet<string>) {
    this.#actions = this.#actions.filter(({ taskId }) => !taskIds.has(taskId));
  }

  /**
   * Takes the replies and context that arrived during a pass. Withdrawal
   * notices that the pass did not receive come back even when the task takes
   * no context.
   */
  takePending(now?: number) {
    const replies = this.#queue.splice(0);
    for (const input of replies) this.delivered.add(input.seq);
    const context =
      now === undefined ? undefined : this.takeContext(now, false);
    return { replies, context, withdrawn: this.#withdrawn.splice(0) };
  }

  /**
   * Handles a merged message that the user deleted. One the agent has not
   * received yet is dropped; for one it has received, a notice waits for the
   * next delivery. Returns undefined when the message was not merged here.
   */
  withdraw(
    messageId: string,
    sourceChatId?: string,
  ): 'dropped' | 'notified' | undefined {
    const matches = ({ message }: TaskInput) =>
      message.messageId === messageId &&
      message.migratedFromChatId === sourceChatId;
    const merged = [...this.#replies, ...this.#collected].filter(matches);
    if (!merged.length) return;
    const received = merged.some(({ seq }) => this.delivered.has(seq));
    this.#queue = this.#queue.filter((input) => !matches(input));
    for (let index = this.#context.length - 1; index >= 0; index--)
      if (matches(this.#context[index]!)) {
        this.#context.splice(index, 1);
        if (this.#sourceEdit && index < this.#sourceEdit.index)
          this.#sourceEdit.index--;
      }
    // A rerun replays the remaining messages without the deleted one.
    this.#replies = this.#replies.filter((input) => !matches(input));
    this.#collected = this.#collected.filter((input) => !matches(input));
    if (!received) return 'dropped';
    if (!this.#withdrawn.includes(messageId)) this.#withdrawn.push(messageId);
    this.#wake();
    this.#wakeContext();
    return 'notified';
  }

  /** Stored sequence numbers of the messages one sender added as context. */
  contextSeqsFrom(userId: string): number[] {
    return [
      ...new Set(
        this.#collected
          .filter(
            ({ message, seq }) =>
              message.userId === userId && this.#contextSeqs.has(seq),
          )
          .map(({ seq }) => seq),
      ),
    ];
  }

  hasContextMessage(seq: number) {
    return this.#contextSeqs.has(seq);
  }

  hasMessage(seq: number) {
    return (
      this.hasContextMessage(seq) ||
      this.#replies.some((input) => input.seq === seq)
    );
  }

  /** Returns whether the message was kept rather than counted as omitted. */
  pushContext(input: TaskInput, replacePending: boolean) {
    if (this.#contextClosed) return false;
    const length = this.#contextLength + input.message.text.length;
    if (this.#omitted || this.#contextCount >= 20 || length > 4_000) {
      this.#omitted++;
      this.#omittedTotal++;
      if (this.#omitted === 1) this.#wakeContext();
      return false;
    }
    this.#contextCount++;
    this.#contextLength = length;
    // An edit folded into queued context still uses part of the task's budget.
    const index = replacePending
      ? this.#context.findIndex(({ seq }) => seq === input.seq)
      : -1;
    if (index >= 0) {
      this.#collected[this.#collected.indexOf(this.#context[index]!)] = input;
      this.#context[index] = input;
    } else {
      this.#context.push(input);
      this.#collected.push(input);
    }
    this.#contextSeqs.add(input.seq);
    this.#wakeContext();
    return true;
  }

  pushSourceEdit(input: TaskInput) {
    if (this.#contextClosed) return;
    this.#sourceEdit = { index: this.#context.length, input };
    this.#wakeContext();
  }

  closeContext() {
    if (this.contextDeadline === undefined || this.#contextClosed) return;
    this.#contextClosed = true;
    this.#wakeContext();
  }

  finishContext() {
    this.#contextFinished = true;
    this.closeContext();
  }

  discardSource(throughRevision = Infinity) {
    if (
      this.#sourceEdit &&
      (this.#sourceEdit.input.revision ?? 0) <= throughRevision
    )
      this.#sourceEdit = undefined;
  }

  restartContext(replayReplies = false) {
    this.#contextGeneration++;
    this.#contextClosed = false;
    this.#contextFinished = false;
    this.#omitted = this.#omittedTotal;
    this.#queue.length = 0;
    this.delivered.clear();
    this.#context = replayReplies
      ? this.#collected.filter((input) => !this.#replies.includes(input))
      : this.#collected.slice();
    if (replayReplies) this.#queue.push(...this.#replies);
    this.#sourceEdit = undefined;
    // A new attempt never saw the withdrawn messages, so it needs no notice.
    this.#withdrawn = [];
  }

  takeContext(now: number, includeSource = true) {
    if (now >= (this.contextDeadline ?? Infinity)) this.closeContext();
    const batch = this.#pendingContext(includeSource);
    if (batch) this.#deliveredContext(batch);
    return batch;
  }

  async *contextStream(
    signal: AbortSignal,
    now: () => number,
    blocks: (batch: PendingContext) => readonly ContextBlock[],
    record: (batch: PendingContext, blocks: readonly ContextBlock[]) => void,
  ): AsyncIterable<ContextSupplement> {
    const generation = this.#contextGeneration;
    const wake = () => this.#wakeContext();
    signal.addEventListener('abort', wake, { once: true });
    try {
      while (!signal.aborted) {
        const remaining = (this.contextDeadline ?? Infinity) - now();
        if (remaining <= 0) this.closeContext();
        const batch = this.#pendingContext(true, true);
        if (batch) {
          let delivered = false;
          const snapshot = (pending: PendingContext): ContextSupplement => {
            const context = blocks(pending);
            return {
              blocks: context,
              delivered: () => {
                if (delivered || generation !== this.#contextGeneration) return;
                delivered = true;
                this.#deliveredContext(pending);
                record(pending, context);
              },
            };
          };
          yield {
            ...snapshot(batch),
            refresh: () => {
              if (signal.aborted || generation !== this.#contextGeneration)
                return;
              if (now() >= (this.contextDeadline ?? Infinity))
                this.closeContext();
              const pending = this.#pendingContext(true, true);
              if (pending) return snapshot(pending);
            },
          };
          if (!delivered) return;
        } else {
          // A closed window still passes on what other tasks do.
          const timer =
            this.#omitted && !this.#contextClosed
              ? setTimeout(wake, remaining).unref()
              : undefined;
          try {
            await this.#contextAvailable.promise;
          } finally {
            clearTimeout(timer);
          }
        }
      }
    } finally {
      signal.removeEventListener('abort', wake);
    }
  }

  #pendingContext(
    includeSource = true,
    includeActions = false,
  ): PendingContext | undefined {
    const actions = includeActions ? this.#actions.slice() : [];
    // Messages stop once the model has answered; other tasks' actions do not.
    if (this.#contextFinished)
      return actions.length
        ? { actions, inputs: [], omitted: 0, withdrawn: [] }
        : undefined;
    const omitted = this.#contextClosed ? this.#omitted : 0;
    const source = includeSource ? this.#sourceEdit : undefined;
    if (
      actions.length ||
      this.#context.length ||
      source ||
      omitted ||
      this.#withdrawn.length
    )
      return {
        actions,
        inputs: source
          ? this.#context.toSpliced(source.index, 0, source.input)
          : this.#context.slice(),
        omitted,
        withdrawn: this.#withdrawn.slice(),
      };
  }

  #deliveredContext({ actions, inputs, omitted, withdrawn }: PendingContext) {
    this.#actions = this.#actions.filter((action) => !actions.includes(action));
    this.#withdrawn = this.#withdrawn.filter((id) => !withdrawn.includes(id));
    for (const input of inputs) {
      const index = this.#context.indexOf(input);
      if (index >= 0) {
        this.#context.splice(index, 1);
        if (this.#sourceEdit && index < this.#sourceEdit.index)
          this.#sourceEdit.index--;
      }
      if (input === this.#sourceEdit?.input) this.#sourceEdit = undefined;
      this.delivered.add(input.seq);
    }
    this.#omitted -= omitted;
  }

  #wakeContext() {
    this.#contextAvailable.resolve();
    this.#contextAvailable = Promise.withResolvers<void>();
  }

  async *stream(
    signal: AbortSignal,
    onDelivery: (input: TaskInput) => InboundMessage,
  ): AsyncIterable<InboundMessage> {
    const wake = () => this.#wake();
    signal.addEventListener('abort', wake);
    try {
      while (!signal.aborted) {
        const input = this.#queue.shift();
        if (input) {
          this.delivered.add(input.seq);
          yield onDelivery(input);
        } else {
          await this.#available.promise;
        }
      }
    } finally {
      signal.removeEventListener('abort', wake);
    }
  }

  #wake() {
    this.#available.resolve();
    this.#available = Promise.withResolvers<void>();
  }
}
