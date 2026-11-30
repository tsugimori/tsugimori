import type {
  ContextBlock,
  ContextSupplement,
  InboundMessage,
  OutboundMessage,
} from '@tsugimori/plugin-sdk';

export interface TaskInput {
  compact?: boolean;
  incognitoPrompt?: string;
  incognitoThreadId?: number;
  message: InboundMessage & {
    migratedFromChatId?: string;
  };
  receivedAt?: number;
  revision?: number;
  scheduled?: {
    allowTextMentions: boolean;
    delayNote: string;
    model?: string;
    target: Omit<OutboundMessage, 'text'>;
  };
  seq: number;
  sessionCommand?: { mode: 'ask' | 'btw'; prompt: string };
}

export interface PendingContext {
  inputs: TaskInput[];
  omitted: number;
}

export class Supplements {
  readonly #contextSeqs = new Set<number>();
  readonly #collected: TaskInput[] = [];
  readonly #queue: TaskInput[] = [];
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

  constructor(contextDeadline?: number) {
    this.contextDeadline = contextDeadline;
  }

  get pendingCount() {
    return this.#queue.length;
  }

  push(input: TaskInput) {
    this.#queue.push(input);
    if (this.contextDeadline !== undefined) this.#collected.push(input);
    this.#wake();
  }

  takePending(now?: number) {
    const replies = this.#queue.splice(0);
    for (const input of replies) this.delivered.add(input.seq);
    let context = now === undefined ? undefined : this.takeContext(now);
    if (!context && !replies.length && now !== undefined) {
      // The turn is over. An omission count alone is not worth another turn.
      this.closeContext();
      context = this.takeContext(now);
      if (context && !context.inputs.length) context = undefined;
    }
    return { replies, context };
  }

  hasContextMessage(seq: number) {
    return this.#contextSeqs.has(seq);
  }

  pushContext(input: TaskInput, replacePending: boolean) {
    if (this.#contextClosed) return;
    const length = this.#contextLength + input.message.text.length;
    if (this.#omitted || this.#contextCount >= 20 || length > 4_000) {
      this.#omitted++;
      this.#omittedTotal++;
      if (this.#omitted === 1) this.#wakeContext();
      return;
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

  discardSource(seq: number, throughRevision = Infinity) {
    for (let index = this.#context.length - 1; index >= 0; index--) {
      const input = this.#context[index]!;
      if (input.seq === seq && (input.revision ?? 0) <= throughRevision)
        this.#context.splice(index, 1);
    }
  }

  restartContext(sourceSeq: number) {
    this.#contextGeneration++;
    this.#contextClosed = false;
    this.#contextFinished = false;
    this.#omitted = this.#omittedTotal;
    this.#queue.length = 0;
    this.delivered.clear();
    this.#context = this.#collected.filter(({ seq }) => seq !== sourceSeq);
  }

  takeContext(now: number) {
    if (now >= (this.contextDeadline ?? Infinity)) this.closeContext();
    const batch = this.#pendingContext();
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
        const batch = this.#pendingContext();
        if (batch) {
          const context = blocks(batch);
          let delivered = false;
          yield {
            blocks: context,
            delivered: () => {
              if (delivered || generation !== this.#contextGeneration) return;
              delivered = true;
              this.#deliveredContext(batch);
              record(batch, context);
            },
          };
          if (!delivered) return;
        } else if (this.#contextClosed) {
          return;
        } else {
          const timer = this.#omitted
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

  #pendingContext(): PendingContext | undefined {
    if (this.#contextFinished) return;
    const omitted = this.#contextClosed ? this.#omitted : 0;
    if (this.#context.length || omitted)
      return { inputs: this.#context.slice(), omitted };
  }

  #deliveredContext({ inputs, omitted }: PendingContext) {
    for (const input of inputs) {
      const index = this.#context.indexOf(input);
      if (index >= 0) this.#context.splice(index, 1);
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
