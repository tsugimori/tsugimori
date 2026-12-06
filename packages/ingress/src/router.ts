import type {
  IngressIdentity,
  PublicationRequest,
} from '@tsugimori/plugin-sdk';
import type {
  IncomingHttpHeaders,
  IncomingMessage,
  OutgoingHttpHeaders,
  ServerResponse,
} from 'node:http';
import type { Duplex } from 'node:stream';

import {
  ingressIdentityHeader,
  parseWebhookListen,
} from '@tsugimori/plugin-sdk';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';

const key = randomBytes(32);
const cookieName = '__Host-tsugimori-preview';
const hopByHop = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

function equals(actual: string | undefined, expected: string) {
  if (!actual || actual.length !== expected.length) return false;
  const value = Buffer.from(actual);
  const secret = Buffer.from(expected);
  return value.length === secret.length && timingSafeEqual(value, secret);
}

function mac(scope: string, value: string) {
  return createHmac('sha256', key)
    .update(scope + '.' + value)
    .digest('base64url');
}

function reservedCookie(value: string) {
  const name = value.split('=', 1)[0]?.trim().toLowerCase();
  return name === cookieName.toLowerCase() || name?.startsWith('cf_');
}

function headers(
  source: IncomingHttpHeaders,
  response: boolean,
  preview: boolean,
) {
  const nominations =
    source.connection
      ?.toLowerCase()
      .split(',')
      .map((part) => part.trim()) ?? [];
  const result: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(source)) {
    if (
      value === undefined ||
      hopByHop.has(name) ||
      name === ingressIdentityHeader ||
      (nominations.includes(name) && name !== 'host' && name !== 'origin') ||
      name.startsWith('cf-') ||
      (!response && (name.startsWith('x-forwarded-') || name === 'forwarded'))
    )
      continue;
    result[name] = value;
  }
  if (response && preview) {
    if (Array.isArray(result['set-cookie']))
      result['set-cookie'] = result['set-cookie']
        .filter((value) => !reservedCookie(value))
        .map((value) => value.replace(/;\s*Domain\s*=[^;]*/gi, ''));
    result['referrer-policy'] = 'no-referrer';
  } else if (!response) {
    const cookies =
      typeof result.cookie === 'string'
        ? result.cookie
            .split(';')
            .map((value) => value.trim())
            .filter((value) => !reservedCookie(value))
        : [];
    delete result.cookie;
    if (cookies.length) result.cookie = cookies.join('; ');
    if (preview) delete result.authorization;
  }
  return result;
}

function requestPath(req: IncomingMessage) {
  const path = req.url ?? '/';
  if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\'))
    return;
  const parsed = new URL(path, 'http://localhost');
  if (parsed.pathname.startsWith('//')) return;
  return { path, parsed };
}

export class Route {
  readonly #scope = randomBytes(24).toString('base64url');
  readonly #shutdown = new AbortController();
  readonly #token = randomBytes(24).toString('base64url');
  readonly #session = randomBytes(32).toString('base64url');
  readonly target: PublicationRequest;
  readonly #verify: (
    req: IncomingMessage,
  ) => Promise<IngressIdentity | undefined>;
  #redeemed = false;

  constructor(
    target: PublicationRequest,
    verify: (req: IncomingMessage) => Promise<IngressIdentity | undefined>,
  ) {
    this.target = target;
    this.#verify = verify;
  }

  get closed() {
    return this.#shutdown.signal;
  }

  url(origin: string, includeToken: boolean) {
    const url = new URL(this.target.path ?? '/', origin);
    if (includeToken && this.target.audience === 'link')
      url.searchParams.set('token', this.#token);
    return this.target.path || url.search ? url.href : url.origin;
  }

  close() {
    this.#shutdown.abort();
  }

  identity(req: IncomingMessage) {
    const header = req.headers[ingressIdentityHeader];
    if (
      this.closed.aborted ||
      this.target.audience !== 'restricted' ||
      typeof header !== 'string'
    )
      return;
    const [encoded, signature, extra] = header.split('.');
    if (
      !encoded ||
      extra !== undefined ||
      !equals(signature, mac(this.#scope, encoded))
    )
      return;
    return JSON.parse(
      Buffer.from(encoded, 'base64url').toString('utf8'),
    ) as IngressIdentity;
  }

  async authorize(req: IncomingMessage, url: URL, res?: ServerResponse) {
    delete req.headers[ingressIdentityHeader];
    const { audience, until, path } = this.target;
    if (
      this.closed.aborted ||
      (until && until.getTime() <= Date.now()) ||
      (path &&
        path !== '/' &&
        url.pathname !== path &&
        !url.pathname.startsWith(path.replace(/\/$/, '') + '/'))
    )
      return { status: 404 };
    if (audience === 'restricted') {
      const identity = await this.#verify(req);
      if (!identity || this.closed.aborted) return { status: 403 };
      const value = Buffer.from(JSON.stringify(identity)).toString('base64url');
      return { identity: value + '.' + mac(this.#scope, value), status: 200 };
    }
    if (audience === 'link') {
      const token = url.searchParams.get('token');
      if (token !== null) {
        if (
          !res ||
          this.#redeemed ||
          req.method !== 'GET' ||
          !equals(token, this.#token)
        )
          return { status: 403 };
        this.#redeemed = true;
        url.searchParams.delete('token');
        const age = until
          ? '; Max-Age=' +
            Math.max(1, Math.floor((until.getTime() - Date.now()) / 1000))
          : '';
        res
          .writeHead(303, {
            Location: url.pathname + url.search,
            'Set-Cookie': `${cookieName}=${this.#session}; Secure; HttpOnly; SameSite=Lax; Path=/${age}`,
            'Cache-Control': 'no-store',
            'Referrer-Policy': 'no-referrer',
          })
          .end();
        return { status: 303 };
      }
      const cookie = req.headers.cookie
        ?.split(';')
        .map((part) => part.trim())
        .find((part) => part.startsWith(cookieName + '='))
        ?.slice(cookieName.length + 1);
      if (!this.#redeemed || !equals(cookie, this.#session))
        return { status: 403 };
    }
    return { status: 200 };
  }
}

export class OriginRouter {
  readonly routes = new Map<string, Route>();
  readonly #sockets = new Set<Duplex>();
  readonly #logError?: (event: string, error: unknown) => void;
  readonly #server = createServer((req, res) => {
    void this.#handle(req, res).catch((error: unknown) => {
      this.#logError?.('ingress.proxy_failed', error);
      if (res.headersSent) res.destroy();
      else res.writeHead(502).end();
    });
  });

  /** `logError` records a request that could not be forwarded to its origin. */
  constructor(logError?: (event: string, error: unknown) => void) {
    this.#logError = logError;
    this.#server.on('connection', (socket) => {
      this.#sockets.add(socket);
      socket.once('close', () => this.#sockets.delete(socket));
    });
    this.#server.on('upgrade', (req, socket, head) => {
      socket.on('error', () => socket.destroy());
      void this.#handle(req, undefined, socket, head).catch(
        (error: unknown) => {
          this.#logError?.('ingress.proxy_failed', error);
          socket.destroy();
        },
      );
    });
  }

  async start(listen: string) {
    const binding = parseWebhookListen(listen);
    if (!binding) throw new Error('Invalid ingress listen address');
    const ready = Promise.withResolvers<void>();
    this.#server.once('error', ready.reject);
    try {
      this.#server.listen(binding, ready.resolve);
      await ready.promise;
    } finally {
      this.#server.off('error', ready.reject);
    }
  }

  async stop() {
    for (const route of this.routes.values()) route.close();
    this.routes.clear();
    if (!this.#server.listening) return;
    const closed = Promise.withResolvers<void>();
    this.#server.close((error) =>
      error ? closed.reject(error) : closed.resolve(),
    );
    for (const socket of this.#sockets) socket.destroy();
    await closed.promise;
  }

  async #handle(
    req: IncomingMessage,
    res?: ServerResponse,
    socket?: Duplex,
    head?: Buffer,
  ) {
    const deny = (status: number) => {
      if (res) res.writeHead(status, { 'Cache-Control': 'no-store' }).end();
      else
        socket?.end(
          `HTTP/1.1 ${status} ${status === 403 ? 'Forbidden' : status === 404 ? 'Not Found' : 'Bad Request'}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
        );
    };
    const host = req.headers.host?.toLowerCase().replace(/:\d+$/, '');
    const route = host ? this.routes.get(host) : undefined;
    if (!route) return deny(404);
    const path = requestPath(req);
    if (!path || (socket && req.headers.upgrade?.toLowerCase() !== 'websocket'))
      return deny(400);
    const auth = await route.authorize(req, path.parsed, res);
    if (auth.status === 303) return;
    if (auth.status !== 200) return deny(auth.status);
    if (res?.destroyed || socket?.destroyed || route.closed.aborted) return;
    const { target } = route;
    const preview =
      target.audience === 'link' || target.name.startsWith('preview.');
    const forwarded = headers(req.headers, false, preview);
    forwarded['x-forwarded-for'] = req.socket.remoteAddress;
    forwarded['x-forwarded-host'] = req.headers.host;
    forwarded['x-forwarded-proto'] = 'https';
    forwarded['x-forwarded-port'] = '443';
    if (auth.identity) forwarded[ingressIdentityHeader] = auth.identity;
    if (socket) {
      forwarded.connection = 'Upgrade';
      forwarded.upgrade = 'websocket';
    }
    const request = target.protocol === 'https:' ? httpsRequest : httpRequest;
    const upstream = request({
      hostname: target.host ?? '127.0.0.1',
      port: target.port,
      method: req.method,
      path: path.path,
      headers: forwarded,
      signal: route.closed,
    });
    upstream.on('error', (error) => {
      if (!route.closed.aborted)
        this.#logError?.('ingress.upstream_failed', error);
      if (res && !res.headersSent) res.writeHead(502).end();
      else if (res) res.destroy();
      else socket?.destroy();
    });
    upstream.on('response', (app) => {
      if (res) {
        res.writeHead(
          app.statusCode ?? 502,
          headers(app.headers, true, preview),
        );
        app.on('error', () => res.destroy());
        app.pipe(res);
      } else {
        app.resume();
        socket?.end(
          'HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n',
        );
      }
    });
    if (socket) {
      upstream.once('upgrade', (app, stream, upstreamHead) => {
        const response = headers(app.headers, true, preview);
        response.connection = 'Upgrade';
        response.upgrade = 'websocket';
        const lines = Object.entries(response).flatMap(([name, value]) =>
          (Array.isArray(value) ? value : [value]).map(
            (item) => `${name}: ${item}`,
          ),
        );
        const abort = () => stream.destroy();
        route.closed.addEventListener('abort', abort, { once: true });
        stream.once('close', () => {
          route.closed.removeEventListener('abort', abort);
          socket.destroy();
        });
        stream.on('error', abort);
        socket.once('close', abort);
        if (route.closed.aborted || socket.destroyed) return abort();
        socket.write(
          ['HTTP/1.1 101 Switching Protocols', ...lines, '', ''].join('\r\n'),
        );
        if (upstreamHead.length) socket.write(upstreamHead);
        if (head?.length) stream.write(head);
        socket.pipe(stream).pipe(socket);
      });
      socket.once('close', () => upstream.destroy());
      upstream.end();
    } else {
      upstream.setTimeout(60_000, () => upstream.destroy());
      req.on('error', () => upstream.destroy());
      res?.once('close', () => upstream.destroy());
      req.pipe(upstream);
    }
  }
}
