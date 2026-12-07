import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';

export const defaultWebhookListen = '127.0.0.1:8789';
export const webhookListenPattern =
  '^(127\\.0\\.0\\.1|\\[::1\\]):([0-9]{1,5})$';

export function parseWebhookListen(value: unknown = defaultWebhookListen) {
  const match =
    typeof value === 'string' && new RegExp(webhookListenPattern).exec(value);
  if (!match || Number(match[2]) < 1 || Number(match[2]) > 65535) return;
  return {
    host: match[1] === '[::1]' ? '::1' : '127.0.0.1',
    port: Number(match[2]),
  };
}

export interface WebhookStatus {
  baseUrl?: string;
  checkedAt?: string;
  provider?: string;
  reason?: string;
  reasonCode?: string;
  state: 'unconfigured' | 'checking' | 'ok' | 'failed';
}

export type WebhookRoute = (req: IncomingMessage, res: ServerResponse) => void;

/** Handles an HTTP upgrade (WebSocket) request; it owns the socket. */
export type WebhookUpgrade = (
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
) => void;

export interface WebhookIngress {
  /** Calls the listener after each status change until the signal aborts. */
  onStatus(listener: () => void, signal: AbortSignal): void;
  register(
    path: string,
    route: WebhookRoute,
    signal: AbortSignal,
    options?: { prefix?: boolean },
  ): Promise<() => Promise<void>>;
  /** Routes WebSocket upgrades for an exact path until the release runs. */
  registerUpgrade?(
    path: string,
    upgrade: WebhookUpgrade,
    signal: AbortSignal,
  ): Promise<() => Promise<void>>;
  status(): WebhookStatus;
  url(path: string): string | undefined;
}

export function parseWebhookBaseUrl(value: unknown): URL | undefined {
  if (
    typeof value !== 'string' ||
    !/^https:\/\/[^/\s\\?#@]+(?:\/[^\s\\?#]*)?$/i.test(value) ||
    /[\s\x00-\x1f\x7f]/u.test(value)
  )
    return;
  return URL.parse(value) ?? undefined;
}
