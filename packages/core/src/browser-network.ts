import type { BrowserSite } from '@tsugimori/config';
import type { IncomingHttpHeaders } from 'node:http';
import type { Duplex } from 'node:stream';
import type {
  Page,
  Request,
  Response,
  Route,
  WebSocketRoute,
} from 'playwright-core';

import { createServer, request } from 'node:http';
import { connect } from 'node:net';

import type { BrowserRouteResolver } from './browser-route-tunnel.ts';

import { BrowserRouteUnavailable } from './browser-route-tunnel.ts';
import {
  connectPublicSocket,
  parsePublicWebUrl,
  resolvePublicWebAddresses,
} from './public-web.ts';

export const browserPageKind = 'Browser page';
const maxNetworkBytes = 64 * 1024 * 1024;
const unavailableRouteHeader = 'x-tsugimori-browser-route-unavailable';

export function matchesBrowserDomain(hostname: string, domain: string) {
  const host = hostname.replace(/\.$/u, '');
  return host === domain || host.endsWith(`.${domain}`);
}

export function browserSiteFor(url: URL, sites: readonly BrowserSite[]) {
  return browserSiteForHostname(url.hostname, sites);
}

export function browserSiteForHostname(
  hostname: string,
  sites: readonly BrowserSite[],
) {
  let match: BrowserSite | undefined;
  for (const site of sites) {
    if (
      (!match || site.match.length > match.match.length) &&
      matchesBrowserDomain(hostname, site.match)
    )
      match = site;
  }
  return match;
}

export async function withBrowserRouteFailures<T>(
  page: Page,
  routeName: (hostname: string) => string,
  run: (checkRoute: () => void) => Promise<T>,
) {
  let failure: BrowserRouteUnavailable | undefined;
  const failed = (request: Request) => {
    if (request.failure()?.errorText !== 'net::ERR_TUNNEL_CONNECTION_FAILED')
      return;
    const url = URL.parse(request.url());
    const route = url && routeName(url.hostname);
    if (route && route !== 'direct')
      failure ??= new BrowserRouteUnavailable(route);
  };
  const response = (response: Response) => {
    if (response.status() !== 502 || !response.url().startsWith('http:'))
      return;
    const route = response.headers()[unavailableRouteHeader];
    if (route) failure ??= new BrowserRouteUnavailable(route);
  };
  const check = () => {
    if (failure) throw failure;
  };
  page.on('requestfailed', failed);
  page.on('response', response);
  try {
    return await run(check);
  } finally {
    page.off('requestfailed', failed);
    page.off('response', response);
    check();
  }
}

export async function routeBrowserRead(route: Route, signal: AbortSignal) {
  try {
    const url = parsePublicWebUrl(route.request().url(), browserPageKind);
    await resolvePublicWebAddresses(url, browserPageKind, signal);
    signal.throwIfAborted();
  } catch {
    await route.abort().catch(() => {});
    return;
  }
  await route.continue().catch(() => {});
}

export function parseBrowserSocketUrl(value: string) {
  return parsePublicWebUrl(
    value.replace(/^ws(s?):/i, 'http$1:'),
    browserPageKind,
  );
}

export async function routeBrowserSocket(
  socket: WebSocketRoute,
  signal: AbortSignal,
) {
  try {
    const url = parseBrowserSocketUrl(socket.url());
    await resolvePublicWebAddresses(url, browserPageKind, signal);
    signal.throwIfAborted();
  } catch {
    await socket.close().catch(() => {});
    return;
  }
  return socket.connectToServer();
}

function proxyHeaders(headers: IncomingHttpHeaders) {
  const forwarded = { ...headers };
  for (const name of [
    ...(headers.connection ?? '').split(','),
    'connection',
    'keep-alive',
    'proxy-connection',
    'proxy-authenticate',
    'proxy-authorization',
    'te',
    'trailer',
    'transfer-encoding',
    'upgrade',
  ])
    delete forwarded[name.trim().toLowerCase()];
  return forwarded;
}

// Playwright routes only the first URL of a redirect chain. The browser has
// no direct network path: its proxy checks every HTTP request and pins each
// HTTPS tunnel to a vetted IP. Chromium still verifies the TLS identity.
export async function startBrowserProxy(
  signal: AbortSignal,
  shared = false,
  resolveRoute?: BrowserRouteResolver,
) {
  const sockets = new Set<Duplex>();
  const connections = new Set<{
    client: Duplex;
    hostname: string;
    route?: string;
  }>();
  // The headed browser shares its proxy across tasks and owner sessions.
  let remaining = shared ? Infinity : maxNetworkBytes;
  const countBytes = (chunk: Buffer) => {
    remaining -= chunk.byteLength;
    if (remaining < 0) for (const socket of sockets) socket.destroy();
  };
  const track = (socket: Duplex) => {
    sockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.once('close', () => sockets.delete(socket));
  };
  const connectUpstream = async (
    addresses: readonly [string, ...string[]],
    port: number,
    client: Duplex,
    hostname: string,
  ) => {
    if (client.destroyed || signal.aborted) return;
    const clientClosed = new AbortController();
    const cancel = () => clientClosed.abort();
    client.once('close', cancel);
    const active = AbortSignal.any([signal, clientClosed.signal]);
    const route = resolveRoute?.(hostname);
    const connection = { client, hostname, route: route?.name };
    connections.add(connection);
    let connected = false;
    try {
      const upstream = route
        ? await route.connect(addresses, port, active)
        : await connectPublicSocket(addresses, port, active, (options) => {
            const socket = connect(options);
            track(socket);
            return socket;
          });
      if (route) track(upstream);
      if (client.destroyed || signal.aborted) {
        upstream.destroy();
        return;
      }
      const destroy = () => upstream.destroy();
      client.once('close', destroy);
      upstream.once('close', () => {
        connections.delete(connection);
        client.off('close', destroy);
      });
      connected = true;
      return upstream;
    } catch (error) {
      if (route && !active.aborted)
        throw new BrowserRouteUnavailable(route.name);
      throw error;
    } finally {
      if (!connected) connections.delete(connection);
      client.off('close', cancel);
    }
  };
  const server = createServer((incoming, outgoing) => {
    void (async () => {
      if (remaining < 0) return outgoing.destroy();
      const url = parsePublicWebUrl(incoming.url ?? '', browserPageKind);
      if (url.protocol !== 'http:') return outgoing.destroy();
      const addresses = await resolvePublicWebAddresses(
        url,
        browserPageKind,
        signal,
      );
      const socket = await connectUpstream(
        addresses,
        Number(url.port || 80),
        incoming.socket,
        url.hostname,
      );
      if (!socket || socket.destroyed || outgoing.destroyed) {
        socket?.destroy();
        return outgoing.destroy();
      }
      const upstream = request(
        {
          createConnection: () => socket,
          headers: {
            ...proxyHeaders(incoming.headers),
            ...(incoming.headers['transfer-encoding'] && {
              'transfer-encoding': 'chunked',
            }),
            host: url.host,
          },
          hostname: url.hostname,
          method: incoming.method,
          path: url.pathname + url.search,
          port: url.port || 80,
          signal,
        },
        (response) => {
          response.on('data', countBytes);
          response.on('error', () => outgoing.destroy());
          const headers = proxyHeaders(response.headers);
          delete headers[unavailableRouteHeader];
          outgoing.writeHead(response.statusCode ?? 502, headers);
          response.pipe(outgoing);
        },
      );
      upstream.on('error', () => outgoing.destroy());
      outgoing.once('close', () => upstream.destroy());
      incoming.pipe(upstream);
    })().catch((error) => {
      if (error instanceof BrowserRouteUnavailable && !outgoing.destroyed) {
        outgoing.writeHead(502, {
          [unavailableRouteHeader]: error.route,
          connection: 'close',
        });
        outgoing.end();
      } else outgoing.destroy();
    });
  });
  server.on('connection', track);
  server.on('upgrade', (_request, socket) => socket.destroy());
  server.on('connect', (incoming, socket, head) => {
    void (async () => {
      if (remaining < 0) return socket.destroy();
      const authority = incoming.url ?? '';
      if (!/^(?:\[[a-f\d:.]+\]|[a-z\d.\-_]+):\d{1,5}$/i.test(authority))
        return socket.destroy();
      const url = parsePublicWebUrl(`https://${authority}`, browserPageKind);
      const addresses = await resolvePublicWebAddresses(
        url,
        browserPageKind,
        signal,
      );
      const upstream = await connectUpstream(
        addresses,
        Number(url.port || 443),
        socket,
        url.hostname,
      );
      if (!upstream || upstream.destroyed || socket.destroyed)
        return socket.destroy();
      upstream.once('close', () => socket.destroy());
      upstream.on('data', countBytes);
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      socket.pipe(upstream).pipe(socket);
    })().catch((error) => {
      if (error instanceof BrowserRouteUnavailable && !socket.destroyed)
        socket.end(
          'HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n',
        );
      else socket.destroy();
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string')
    throw new Error('Browser proxy failed to listen');
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    signal.removeEventListener('abort', close);
    for (const socket of sockets) socket.destroy();
    server.close();
  };
  if (signal.aborted) close();
  else signal.addEventListener('abort', close, { once: true });
  return {
    get exhausted() {
      return remaining < 0;
    },
    close,
    refreshRoutes() {
      for (const { client, hostname, route } of connections)
        if (resolveRoute?.(hostname)?.name !== route) client.destroy();
    },
    url: `http://127.0.0.1:${address.port}`,
  };
}
