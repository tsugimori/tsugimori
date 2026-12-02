import type { IncomingHttpHeaders } from 'node:http';
import type { Duplex } from 'node:stream';
import type { Route } from 'playwright-core';

import { createServer, request } from 'node:http';
import { connect } from 'node:net';

import {
  connectPublicSocket,
  parsePublicWebUrl,
  resolvePublicWebAddresses,
} from './public-web.ts';

export const browserPageKind = 'Browser page';
const maxNetworkBytes = 64 * 1024 * 1024;

export interface BrowserSubmission {
  allows(url: URL): boolean;
  signal: AbortSignal;
}

export function matchesBrowserDomain(hostname: string, domain: string) {
  const host = hostname.replace(/\.$/u, '');
  return host === domain || host.endsWith(`.${domain}`);
}

export async function routeBrowserRead(
  route: Route,
  signal: AbortSignal,
  submission?: BrowserSubmission,
) {
  const request = route.request();
  try {
    const url = parsePublicWebUrl(request.url(), browserPageKind);
    const method = request.method();
    const post = method === 'POST' && submission;
    if (
      method !== 'GET' &&
      method !== 'HEAD' &&
      (!post || url.protocol !== 'https:' || !post.allows(url))
    ) {
      await route.abort();
      return;
    }
    const requestSignal = post
      ? AbortSignal.any([signal, post.signal])
      : signal;
    await resolvePublicWebAddresses(url, browserPageKind, requestSignal);
    requestSignal.throwIfAborted();
  } catch {
    await route.abort().catch(() => {});
    return;
  }
  await route.continue().catch(() => {});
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
  ownerAccess?: () => boolean,
) {
  const sockets = new Set<Duplex>();
  // The headed browser shares its proxy across tasks and owner sessions.
  let remaining = ownerAccess ? Infinity : maxNetworkBytes;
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
      if (
        url.protocol !== 'http:' ||
        (!ownerAccess?.() &&
          ((incoming.method !== 'GET' && incoming.method !== 'HEAD') ||
            incoming.headers['transfer-encoding'] ||
            Number(incoming.headers['content-length'] ?? 0) !== 0))
      )
        return outgoing.destroy();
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
          headers: { ...proxyHeaders(incoming.headers), host: url.host },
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
      if (ownerAccess) incoming.pipe(upstream);
      else upstream.end();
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
