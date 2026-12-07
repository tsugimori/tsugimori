import type { WebhookRoute, WebhookUpgrade } from '@tsugimori/plugin-sdk';
import type { Server } from 'node:http';

import {
  defaultWebhookListen,
  parseWebhookListen,
  untilAborted,
} from '@tsugimori/plugin-sdk';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';

export const probePath = '/.well-known/tsugimori/probe/';
const nonceTtlMs = 60_000;
const maxPending = 4;

export function normalizedWebhookPath(path: string) {
  return path.endsWith('/') ? path.slice(0, -1) || '/' : path;
}

export class WebhookListener {
  readonly #routes = new Map<string, { prefix: boolean; run: WebhookRoute }>();
  readonly #upgrades = new Map<string, WebhookUpgrade>();
  readonly #pending = new Map<string, { consumed: boolean; expires: number }>();
  readonly #now: () => number;
  #address = defaultWebhookListen;
  #server?: { address: string; server: Server };
  #queue = Promise.resolve();
  #probes = 0;
  #keepListening = false;
  #stopped = false;

  constructor({ now = Date.now }: { now?: () => number } = {}) {
    this.#now = now;
  }

  get listen() {
    return this.#address;
  }

  configure(address: string) {
    this.#address = address;
    return this.#sync();
  }

  keepListening(enabled: boolean) {
    this.#keepListening = enabled;
    return this.#sync();
  }

  async register(
    path: string,
    route: WebhookRoute,
    signal: AbortSignal,
    { prefix = false }: { prefix?: boolean } = {},
  ) {
    const key = normalizedWebhookPath(path);
    if (
      !/^\/(?!\/)[^?#\s\\]*$/.test(path) ||
      key === probePath.slice(0, -1) ||
      key.startsWith(probePath)
    )
      throw new Error('Invalid webhook path');
    signal.throwIfAborted();
    if (this.#stopped) throw new Error('Webhook listener has stopped');
    if (this.#routes.has(key))
      throw new Error('Webhook path is already registered');
    this.#routes.set(key, { prefix, run: route });
    let closing: Promise<void> | undefined;
    const release = () => {
      if (closing) return closing;
      this.#routes.delete(key);
      return (closing = this.#sync());
    };
    try {
      await this.#sync();
      signal.throwIfAborted();
      return release;
    } catch (error) {
      await release();
      throw error;
    }
  }

  /** Routes WebSocket upgrade requests for an exact path. */
  async registerUpgrade(
    path: string,
    upgrade: WebhookUpgrade,
    signal: AbortSignal,
  ) {
    const key = normalizedWebhookPath(path);
    if (!/^\/(?!\/)[^?#\s\\]*$/.test(path) || key.startsWith(probePath))
      throw new Error('Invalid webhook path');
    signal.throwIfAborted();
    if (this.#stopped) throw new Error('Webhook listener has stopped');
    if (this.#upgrades.has(key))
      throw new Error('Webhook upgrade path is already registered');
    this.#upgrades.set(key, upgrade);
    let closing: Promise<void> | undefined;
    const release = () => {
      if (closing) return closing;
      this.#upgrades.delete(key);
      return (closing = this.#sync());
    };
    try {
      await this.#sync();
      signal.throwIfAborted();
      return release;
    } catch (error) {
      await release();
      throw error;
    }
  }

  #route(path: string) {
    const exact = this.#routes.get(normalizedWebhookPath(path));
    if (exact) return exact.run;
    let length = 0;
    let route: WebhookRoute | undefined;
    for (const [base, { prefix, run }] of this.#routes) {
      if (prefix && base.length > length && path.startsWith(base + '/')) {
        length = base.length;
        route = run;
      }
    }
    return route;
  }

  has(path: string) {
    const key = normalizedWebhookPath(path);
    return this.#routes.has(key) || this.#upgrades.has(key);
  }

  paths() {
    return this.isListening()
      ? [...new Set([...this.#routes.keys(), ...this.#upgrades.keys()])]
      : [];
  }

  isListening() {
    return (
      this.#server?.server.listening === true &&
      this.#server.address === this.#address
    );
  }

  async probe(
    baseUrl: string,
    fetch: typeof globalThis.fetch,
    signal: AbortSignal,
  ) {
    this.#expire();
    if (this.#probes >= maxPending || this.#stopped)
      throw new Error('Webhook listener cannot start another probe');
    this.#probes++;
    const nonce = randomBytes(32).toString('base64url');
    try {
      await this.#sync();
      signal.throwIfAborted();
      const pending = { consumed: false, expires: this.#now() + nonceTtlMs };
      this.#pending.set(nonce, pending);
      const url = baseUrl + probePath + nonce;
      return await untilAborted(signal, async () => {
        const response = await fetch(url, {
          method: 'GET',
          redirect: 'manual',
          signal,
        });
        if (response.status !== 200 || !pending.consumed) {
          await response.body?.cancel();
          return { ok: false, status: response.status };
        }
        return {
          ok: await matchesNonce(response, nonce),
          status: response.status,
        };
      });
    } finally {
      this.#pending.delete(nonce);
      this.#probes--;
      await this.#sync();
    }
  }

  #expire() {
    const now = this.#now();
    for (const [nonce, { expires }] of this.#pending)
      if (expires <= now) this.#pending.delete(nonce);
  }

  #sync() {
    const work = this.#queue.then(async () => {
      const address = this.#address;
      const needed =
        !this.#stopped &&
        (this.#keepListening ||
          this.#routes.size > 0 ||
          this.#upgrades.size > 0 ||
          this.#probes > 0);
      if (this.#server && (!needed || this.#server.address !== address)) {
        const { server } = this.#server;
        this.#server = undefined;
        const closed = Promise.withResolvers<void>();
        server.close((error) =>
          error ? closed.reject(error) : closed.resolve(),
        );
        server.closeAllConnections();
        await closed.promise;
      }
      if (!needed || this.#server) return;
      const binding = parseWebhookListen(address);
      if (!binding) throw new Error('Invalid webhook listen address');
      const server = createServer((request, response) => {
        const path = request.url?.split('?', 1)[0] ?? '';
        if (path.startsWith(probePath)) {
          const nonce = path.slice(probePath.length);
          const pending = this.#pending.get(nonce);
          if (
            request.method === 'GET' &&
            pending &&
            pending.expires > this.#now()
          ) {
            pending.consumed = true;
            this.#pending.delete(nonce);
            response
              .writeHead(200, {
                'content-type': 'text/plain',
                'cache-control': 'no-store',
                connection: 'close',
              })
              .end(nonce);
            return;
          }
        } else {
          const route = this.#route(path);
          if (route) {
            route(request, response);
            return;
          }
        }
        response.writeHead(404).end();
      });
      server.on('upgrade', (request, socket, head) => {
        const path = request.url?.split('?', 1)[0] ?? '';
        const upgrade = this.#upgrades.get(normalizedWebhookPath(path));
        if (upgrade) {
          upgrade(request, socket, head);
          return;
        }
        socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      });
      const ready = Promise.withResolvers<void>();
      server.once('error', ready.reject);
      try {
        server.listen(binding, ready.resolve);
        await ready.promise;
        this.#server = { address, server };
      } finally {
        server.off('error', ready.reject);
      }
    });
    this.#queue = work.catch(() => {}); // Allow a later registration or check to retry.
    return work;
  }

  stop() {
    this.#stopped = true;
    this.#pending.clear();
    this.#routes.clear();
    this.#upgrades.clear();
    return this.#sync();
  }
}

async function matchesNonce(response: Response, nonce: string) {
  const reader = response.body?.getReader();
  if (!reader) return false;
  const expected = Buffer.from(nonce);
  let offset = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return offset === expected.length;
      if (
        !Buffer.from(value).equals(
          expected.subarray(offset, offset + value.length),
        )
      )
        return false;
      offset += value.length;
    }
  } finally {
    await reader.cancel();
  }
}
