import type { RawFile, ResponseLike, RouteLike } from '@discordjs/rest';

import {
  DiscordAPIError,
  HTTPError,
  RateLimitError,
  RequestMethod,
  REST,
} from '@discordjs/rest';

/**
 * Pacing waits up to this long stay inside the REST queue: Discord announced
 * the bucket before the request was sent, so waiting is spacing, not a retry.
 * A longer wait is rejected so the gateway's own retry decides what to do.
 */
const maxQueuedWaitMs = 1_000;

/** A failed Discord API call, with what the gateway's retry needs. */
export class DiscordError extends Error {
  /** Discord's JSON error code, such as 10003 for an unknown channel. */
  readonly code?: number;
  /** Set when Discord rate limited the call; the request was not applied. */
  readonly retryAfterMs?: number;
  /** HTTP status, when Discord answered. */
  readonly status?: number;

  constructor(
    label: string,
    details: { code?: number; retryAfterMs?: number; status?: number },
    detail?: string,
    options?: ErrorOptions,
  ) {
    super(
      `Discord ${label} failed${details.status === undefined ? '' : ` (${details.status}${details.code === undefined ? '' : `, code ${details.code}`})`}${detail ? `: ${detail}` : ''}`,
      options,
    );
    this.name = 'DiscordError';
    this.code = details.code;
    this.retryAfterMs = details.retryAfterMs;
    this.status = details.status;
  }

  /** Discord may have applied the request: no answer or a server error. */
  get deliveryUnknown() {
    return this.status === undefined || this.status >= 500;
  }
}

/** A 429 answer, raised before the REST queue can wait and resend it. */
class RateLimited extends Error {
  readonly retryAfterMs: number;

  constructor(retryAfterMs: number) {
    super('Discord rate limited the request');
    this.retryAfterMs = retryAfterMs;
  }
}

async function retryAfter(response: Response) {
  let seconds: unknown;
  try {
    seconds = ((await response.json()) as { retry_after?: unknown })
      .retry_after;
  } catch {
    seconds = Number(response.headers.get('retry-after'));
  }
  return typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0
    ? Math.ceil(seconds * 1_000)
    : 1_000;
}

/**
 * A REST client whose every request goes through `fetch`, with the package's
 * own retries off: a 429 or a server error reaches the caller at once.
 */
export function createRest(fetch: typeof globalThis.fetch, token: string) {
  return new REST({
    retries: 0,
    rejectOnRateLimit: ({ retryAfter }) => retryAfter > maxQueuedWaitMs,
    async makeRequest(url, init) {
      const response = await fetch(url, init as RequestInit);
      if (response.status === 429)
        throw new RateLimited(await retryAfter(response));
      // The package types the body as Node's stream type; it reads it as a web stream.
      return response as unknown as ResponseLike;
    },
  }).setToken(token);
}

export type HttpMethod = 'DELETE' | 'GET' | 'PATCH' | 'POST' | 'PUT';

export interface CallOptions {
  /** False for interaction callbacks and interaction webhooks, which use their token instead. */
  auth?: boolean;
  body?: unknown;
  files?: RawFile[];
  /** The route as logged, without secrets such as an interaction token. */
  label?: string;
  signal?: AbortSignal;
}

const methods: Record<HttpMethod, RequestMethod> = {
  DELETE: RequestMethod.Delete,
  GET: RequestMethod.Get,
  PATCH: RequestMethod.Patch,
  POST: RequestMethod.Post,
  PUT: RequestMethod.Put,
};

export class DiscordApi {
  readonly rest: REST;

  constructor(rest: REST) {
    this.rest = rest;
  }

  async call<T = unknown>(
    method: HttpMethod,
    route: RouteLike,
    { auth, body, files, label, signal }: CallOptions = {},
  ): Promise<T> {
    const name = `${method} ${label ?? route}`;
    try {
      return (await this.rest.request({
        fullRoute: route,
        method: methods[method],
        auth,
        body,
        files,
        signal,
      })) as T;
    } catch (error) {
      signal?.throwIfAborted();
      throw discordError(name, error);
    }
  }
}

/** A Discord error that keeps no request URL, with the status and wait the gateway needs. */
export function discordError(label: string, error: unknown) {
  if (error instanceof RateLimited)
    return new DiscordError(label, {
      status: 429,
      retryAfterMs: error.retryAfterMs,
    });
  if (error instanceof RateLimitError)
    return new DiscordError(label, {
      status: 429,
      retryAfterMs: Math.max(0, Math.ceil(error.retryAfter)),
    });
  // The package's errors carry the request URL, which can hold an
  // interaction token, so only their status and Discord's text are kept.
  if (error instanceof DiscordAPIError)
    return new DiscordError(
      label,
      {
        status: error.status,
        code: typeof error.code === 'number' ? error.code : undefined,
      },
      error.message,
    );
  if (error instanceof HTTPError)
    return new DiscordError(label, { status: error.status });
  return new DiscordError(label, {}, undefined, { cause: error });
}

/** The error is Discord's answer that the resource does not exist. */
export function isNotFound(error: unknown) {
  return error instanceof DiscordError && error.status === 404;
}
