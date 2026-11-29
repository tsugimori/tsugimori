import type { InboundMessage, OutboundMessage } from '@tsugimori/plugin-sdk';

export interface TaskInput {
  compact?: boolean;
  incognitoPrompt?: string;
  incognitoThreadId?: number;
  message: InboundMessage & {
    migratedFromChatId?: string;
  };
  scheduled?: {
    allowTextMentions: boolean;
    delayNote: string;
    model?: string;
    target: Omit<OutboundMessage, 'text'>;
  };
  seq: number;
  sessionCommand?: { mode: 'ask' | 'btw'; prompt: string };
}

export class Supplements {
  readonly #queue: TaskInput[] = [];
  readonly delivered = new Set<number>();
  #available = Promise.withResolvers<void>();

  get pendingCount() {
    return this.#queue.length;
  }

  push(input: TaskInput) {
    this.#queue.push(input);
    this.#wake();
  }

  takePending() {
    const batch = this.#queue.splice(0);
    for (const input of batch) this.delivered.add(input.seq);
    return batch;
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
