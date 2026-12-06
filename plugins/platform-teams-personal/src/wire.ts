import { setTimeout as delay } from 'node:timers/promises';

export type Wait = (ms: number, signal: AbortSignal) => Promise<void>;

export const waitFor: Wait = (ms, signal) =>
  delay(ms, undefined, { signal, ref: false });

export type Data = Record<string, unknown>;

export function object(value: unknown): Data | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value))
    return value as Data;
}

export function json(text: string): Data {
  try {
    const data = object(JSON.parse(text));
    if (data) return data;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  throw new Error('Teams returned invalid JSON');
}

export function string(value: unknown): string | undefined {
  return typeof value === 'string' && value.length ? value : undefined;
}

export function mri(value: unknown): string | undefined {
  const id = string(value);
  if (id && /^8:[A-Za-z0-9_.:-]{1,200}$/u.test(id)) return id;
}

export function messageId(value: unknown): string | undefined {
  const id =
    typeof value === 'number' && Number.isSafeInteger(value)
      ? String(value)
      : string(value);
  if (id && /^[1-9]\d{0,23}$/u.test(id)) return id;
}

export function chatKind(id: string) {
  if (mri(id)) return 'dm';
  // Teams uses uni01 thread IDs for one-to-one chats across account types.
  if (/^19:uni01_[A-Za-z0-9_-]{1,240}@thread\.v2$/u.test(id)) return 'dm';
  if (/^19:[A-Za-z0-9_-]{1,240}@thread\.v2$/u.test(id)) return 'group';
}

export class HttpError extends Error {
  readonly retryAfterMs?: number;
  readonly status: number;

  constructor(status: number, retryAfterMs?: number) {
    super(`Teams request failed (HTTP ${status})`);
    this.retryAfterMs = retryAfterMs;
    this.status = status;
  }
}

export function retryAfter(value: string | null) {
  if (!value) return;
  const ms = /^\d+(?:\.\d+)?$/u.test(value)
    ? Number(value) * 1000
    : Date.parse(value) - Date.now();
  if (Number.isFinite(ms)) return Math.min(2 ** 31 - 1, Math.max(0, ms));
}

export async function request(
  fetch: typeof globalThis.fetch,
  url: string | URL,
  init: RequestInit,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const timeout = AbortSignal.timeout(15_000);
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    return await fetch(url, { ...init, redirect: 'error', signal: deadline });
  } catch (error) {
    signal?.throwIfAborted();
    throw new Error('Teams network request failed', { cause: error });
  }
}

export async function readJson(response: Response, allowEmpty = false) {
  const reader = response.body?.getReader();
  let data = '';
  if (reader) {
    const decoder = new TextDecoder();
    let bytes = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > 2_000_000) {
          await reader.cancel();
          throw new Error('Teams response exceeded its size limit');
        }
        data += decoder.decode(value, { stream: true });
      }
      data += decoder.decode();
    } catch (error) {
      throw new Error('Could not read Teams response', { cause: error });
    } finally {
      reader.releaseLock();
    }
  }
  return !data && allowEmpty ? {} : json(data);
}
