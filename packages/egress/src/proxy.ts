import type { WebRouteResolver } from '@tsugimori/plugin-sdk';
import type { IncomingHttpHeaders } from 'node:http';
import type { Duplex } from 'node:stream';

import { createServer, request } from 'node:http';
import { connect } from 'node:net';

import {
  BlockedPublicWebAddress,
  connectPublicSocket,
  parsePublicWebUrl,
  resolvePublicWebAddresses,
} from './public-web.ts';
import { RouteUnavailable } from './route-tunnel.ts';

const maxNetworkBytes = 64 * 1024 * 1024;
export const unavailableRouteHeader = 'x-tsugimori-browser-route-unavailable';

interface ProxyAllowlist {
  allows(hostname: string): boolean;
  deny(hostname: string): void;
  socketPath: string;
}

interface UnixProxyOptions {
  allowlist: ProxyAllowlist;
  kind: string;
  maxBytes?: number;
  resolveRoute?: never;
  shared?: never;
}

interface TcpProxyOptions {
  allowlist?: never;
  kind: string;
  maxBytes?: never;
  resolveRoute?: WebRouteResolver;
  shared?: boolean;
}

export interface EgressProxy {
  close(): void;
  readonly exhausted: boolean;
  refreshRoutes(): void;
}

export interface TcpEgressProxy extends EgressProxy {
  url: string;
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

// Clients have no direct network path. Check each request, including HTTP
// redirects, and pin each connection to an address that passed the public IP check.
export function startEgressProxy(
  signal: AbortSignal,
  options: UnixProxyOptions,
): Promise<EgressProxy>;
export function startEgressProxy(
  signal: AbortSignal,
  options: TcpProxyOptions,
): Promise<TcpEgressProxy>;
export async function startEgressProxy(
  signal: AbortSignal,
  {
    allowlist,
    kind,
    maxBytes = maxNetworkBytes,
    resolveRoute,
    shared = false,
  }: UnixProxyOptions | TcpProxyOptions,
): Promise<EgressProxy | TcpEgressProxy> {
  const allows = (url: URL) => {
    if (!allowlist || allowlist.allows(url.hostname)) return true;
    allowlist.deny(url.hostname);
    return false;
  };
  const addressesFor = async (url: URL) => {
    try {
      return await resolvePublicWebAddresses(url, kind, signal);
    } catch (error) {
      if (error instanceof BlockedPublicWebAddress)
        allowlist?.deny(url.hostname);
      throw error;
    }
  };
  const sockets = new Set<Duplex>();
  const connections = new Set<{
    client: Duplex;
    hostname: string;
    route?: string;
  }>();
  // Shared proxies leave byte limits to the callers that share them.
  let remaining = shared ? Infinity : maxBytes;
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
      if (route && !active.aborted) throw new RouteUnavailable(route.name);
      throw error;
    } finally {
      if (!connected) connections.delete(connection);
      client.off('close', cancel);
    }
  };
  const server = createServer((incoming, outgoing) => {
    void (async () => {
      if (remaining < 0) return outgoing.destroy();
      const url = parsePublicWebUrl(incoming.url ?? '', kind);
      if (url.protocol !== 'http:') return outgoing.destroy();
      if (!allows(url)) {
        outgoing.writeHead(403, { connection: 'close' });
        return outgoing.end();
      }
      const addresses = await addressesFor(url);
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
      if (allowlist) incoming.on('data', countBytes);
      incoming.pipe(upstream);
    })().catch((error) => {
      if (error instanceof RouteUnavailable && !outgoing.destroyed) {
        outgoing.writeHead(502, {
          [unavailableRouteHeader]: error.route,
          connection: 'close',
        });
        outgoing.end();
      } else if (
        allowlist &&
        error instanceof BlockedPublicWebAddress &&
        !outgoing.destroyed
      ) {
        outgoing.writeHead(403, { connection: 'close' });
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
      const url = parsePublicWebUrl(`https://${authority}`, kind);
      if (!allows(url)) return socket.destroy();
      const addresses = await addressesFor(url);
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
      if (allowlist) {
        countBytes(head);
        socket.on('data', countBytes);
      }
      if (head.length) upstream.write(head);
      socket.pipe(upstream).pipe(socket);
    })().catch((error) => {
      if (error instanceof RouteUnavailable && !socket.destroyed)
        socket.end(
          'HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n',
        );
      else socket.destroy();
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    if (allowlist) server.listen(allowlist.socketPath, resolve);
    else server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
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
  const proxy = {
    get exhausted() {
      return remaining < 0;
    },
    close,
    refreshRoutes() {
      for (const { client, hostname, route } of connections)
        if (resolveRoute?.(hostname)?.name !== route) client.destroy();
    },
  };
  if (allowlist) return proxy;
  if (!address || typeof address === 'string') {
    close();
    throw new Error('Browser proxy failed to listen');
  }
  return Object.assign(proxy, { url: `http://127.0.0.1:${address.port}` });
}
