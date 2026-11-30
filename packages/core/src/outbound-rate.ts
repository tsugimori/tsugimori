import type { PlatformAdapter } from '@tsugimori/plugin-sdk';

import { outboundRetryAfterMs } from '@tsugimori/plugin-sdk';
import { setTimeout as delay } from 'node:timers/promises';

import { untilAborted } from './abort.ts';

const minIntervalMs = 1_000;
const requestTimeoutMs = 30_000;
const hardTimeoutMs = 60_000;
export const progressEditIntervalMs = 3_000;

export interface RateOptions<T> {
  keepReceipt?: boolean;
  onLateResult?(result: PromiseSettledResult<T>): void;
  timeoutMs?: number;
}

interface ChatRate {
  busy?: Promise<void>;
  next: number;
  timer?: NodeJS.Timeout;
}

export class OutboundRate {
  readonly #chats = new Map<string, ChatRate>();

  async run<T>(
    adapter: PlatformAdapter,
    chatId: string,
    signal: AbortSignal,
    call: (signal: AbortSignal, deadline: number) => Promise<T>,
    {
      keepReceipt = false,
      onLateResult,
      timeoutMs = requestTimeoutMs,
    }: RateOptions<T> = {},
  ): Promise<T> {
    const key = JSON.stringify([adapter.id, chatId]);
    for (;;) {
      signal.throwIfAborted();
      const chat = this.#chats.get(key) ?? { next: 0 };
      const remaining = chat.next - performance.now();
      if (chat.busy) {
        const { busy } = chat;
        await untilAborted(signal, () => busy);
      } else if (remaining > 0) {
        await delay(Math.min(remaining, 2 ** 31 - 1), undefined, { signal });
      } else {
        clearTimeout(chat.timer);
        const done = Promise.withResolvers<void>();
        chat.busy = done.promise;
        chat.next =
          performance.now() +
          (adapter.capabilities.outboundRate?.minIntervalMs ?? minIntervalMs);
        this.#chats.set(key, chat);
        const deadline = performance.now() + timeoutMs;
        const timeout = AbortSignal.timeout(timeoutMs);
        const active = keepReceipt
          ? timeout
          : AbortSignal.any([signal, timeout]);
        const hardLimit = AbortSignal.timeout(hardTimeoutMs);
        const wait = keepReceipt ? hardLimit : active;
        const caller = Promise.withResolvers<T>();
        const cancel = () => caller.reject(wait.reason);
        const release = () => {
          if (chat.busy !== done.promise) return;
          chat.busy = undefined;
          this.#expire(key, chat);
          done.resolve();
        };
        hardLimit.addEventListener('abort', release, { once: true });
        wait.addEventListener('abort', cancel, { once: true });
        const finish = (result: PromiseSettledResult<T>) => {
          if (result.status === 'rejected' && chat.busy === done.promise) {
            const backoff = outboundRetryAfterMs(result.reason);
            if (backoff !== undefined)
              chat.next = Math.max(chat.next, performance.now() + backoff);
          }
          if (wait.aborted) onLateResult?.(result);
          else if (result.status === 'fulfilled') caller.resolve(result.value);
          else caller.reject(result.reason);
        };
        // Keep the slot and observe the native result even after the caller leaves.
        void Promise.resolve()
          .then(() => {
            signal.throwIfAborted();
            active.throwIfAborted();
            return call(active, deadline);
          })
          .then(
            (value) => finish({ status: 'fulfilled', value }),
            (reason: unknown) => finish({ status: 'rejected', reason }),
          )
          .finally(() => {
            wait.removeEventListener('abort', cancel);
            hardLimit.removeEventListener('abort', release);
            release();
          })
          .catch(caller.reject);
        return caller.promise;
      }
    }
  }

  #expire(key: string, chat: ChatRate) {
    const remaining = chat.next - performance.now();
    if (remaining <= 0) this.#chats.delete(key);
    else
      chat.timer = setTimeout(
        () => this.#expire(key, chat),
        Math.min(remaining, 2 ** 31 - 1),
      ).unref();
  }
}
