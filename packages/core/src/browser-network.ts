import type { BrowserSite } from '@tsugimori/config';
import type { IncomingHttpHeaders } from 'node:http';
import type { Duplex } from 'node:stream';
import type { Route, WebSocketRoute } from 'playwright-core';

import { createServer, request } from 'node:http';
import { connect } from 'node:net';

import {
  connectPublicSocket,
  parsePublicWebUrl,
  resolvePublicWebAddresses,
} from './public-web.ts';

export const browserPageKind = 'Browser page';
const maxNetworkBytes = 64 * 1024 * 1024;

export function matchesBrowserDomain(hostname: string, domain: string) {
  const host = hostname.replace(/\.$/u, '');
  return host === domain || host.endsWith(`.${domain}`);
}

export function browserSiteFor(url: URL, sites: readonly BrowserSite[]) {
  let match: BrowserSite | undefined;
  for (const site of sites) {
    if (
      (!match || site.match.length > match.match.length) &&
      matchesBrowserDomain(url.hostname, site.match)
    )
      match = site;
  }
  return match;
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
export async function startBrowserProxy(signal: AbortSignal, shared = false) {
  const sockets = new Set<Duplex>();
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
  ) => {
    if (client.destroyed || signal.aborted) return;
    const clientClosed = new AbortController();
    const cancel = () => clientClosed.abort();
    client.once('close', cancel);
    try {
      const upstream = await connectPublicSocket(
        addresses,
        port,
        AbortSignal.any([signal, clientClosed.signal]),
        (options) => {
          const socket = connect(options);
          track(socket);
          return socket;
        },
      );
      if (client.destroyed || signal.aborted) {
        upstream.destroy();
        return;
      }
      const destroy = () => upstream.destroy();
      client.once('close', destroy);
      upstream.once('close', () => client.off('close', destroy));
      return upstream;
    } finally {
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
          outgoing.writeHead(
            response.statusCode ?? 502,
            proxyHeaders(response.headers),
          );
          response.pipe(outgoing);
        },
      );
      upstream.on('error', () => outgoing.destroy());
      outgoing.once('close', () => upstream.destroy());
      incoming.pipe(upstream);
    })().catch(() => outgoing.destroy());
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
      );
      if (!upstream || upstream.destroyed || socket.destroyed)
        return socket.destroy();
      upstream.once('close', () => socket.destroy());
      upstream.on('data', countBytes);
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      socket.pipe(upstream).pipe(socket);
    })().catch(() => socket.destroy());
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
    url: `http://127.0.0.1:${address.port}`,
  };
}
