import type { IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';

import { ToolFailure, untilAborted } from '@tsugimori/plugin-sdk';
import { lookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { BlockList, connect, isIP } from 'node:net';
import { connect as connectTls } from 'node:tls';

const nonPublic = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8], // This network and unspecified
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // Carrier-grade NAT
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24],
  ['192.88.99.0', 24], // Deprecated 6to4 relay anycast
  ['192.168.0.0', 16],
  ['198.18.0.0', 15], // Benchmarking
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 3], // Multicast, reserved, and limited broadcast
] as const)
  nonPublic.addSubnet(network, prefix, 'ipv4');
for (const [network, prefix] of [
  ['2001::', 23], // IETF protocol assignments, including Teredo
  ['2001:db8::', 32],
  ['2002::', 16], // 6to4 embeds an IPv4 destination
  ['3fff::', 20],
] as const)
  nonPublic.addSubnet(network, prefix, 'ipv6');
const globalUnicast = new BlockList();
globalUnicast.addSubnet('2000::', 3, 'ipv6');

function publicAddress(address: string) {
  switch (isIP(address)) {
    case 4:
      return !nonPublic.check(address, 'ipv4');
    case 6:
      // Global unicast excludes mapped IPv4, ULA, link-local and multicast.
      return (
        !address.includes('%') &&
        globalUnicast.check(address, 'ipv6') &&
        !nonPublic.check(address, 'ipv6')
      );
    default:
      return false;
  }
}

export interface WebResponse extends AsyncIterable<Uint8Array> {
  destroy(): void;
  headers: IncomingMessage['headers'];
  statusCode?: number;
}

export interface PublicWebNetwork {
  connect: (options: { host: string; port: number }) => Socket;
  request(
    url: URL,
    socket: Socket,
    options: {
      accept: string;
      headers?: Readonly<Record<string, string>>;
      signal: AbortSignal;
    },
  ): Promise<WebResponse>;
  resolve(hostname: string): Promise<readonly string[]>;
}

function hostname(url: URL) {
  return url.hostname.replace(/^\[|\]$/g, '');
}

export class BlockedPublicWebAddress extends ToolFailure {}

export function parsePublicWebUrl(
  source: string,
  kind: string,
  base?: URL,
  httpsOnly = false,
) {
  const url =
    base || /^https?:\/\//i.test(source) ? URL.parse(source, base) : null;
  if (httpsOnly && url?.protocol !== 'https:')
    throw new ToolFailure(`Expected an HTTPS ${kind.toLowerCase()} URL`);
  if (url?.protocol !== 'http:' && url?.protocol !== 'https:')
    throw new ToolFailure(
      `Expected an HTTP or HTTPS ${kind.toLowerCase()} URL`,
    );
  if (url.username || url.password)
    throw new ToolFailure(`${kind} URLs cannot contain credentials`);
  return url;
}

export async function resolvePublicWebAddresses(
  url: URL,
  kind: string,
  signal: AbortSignal,
  resolve = publicWebNetwork.resolve,
) {
  const host = hostname(url);
  const addresses = isIP(host)
    ? [host]
    : await untilAborted(signal, () => resolve(host));
  signal.throwIfAborted();
  if (addresses.some((address) => !publicAddress(address)))
    throw new BlockedPublicWebAddress(
      `${kind} URL points to a blocked address`,
    );
  const [first, ...rest] = addresses;
  if (!first) throw new ToolFailure(`${kind} host could not be resolved`);
  return [first, ...rest] as const;
}

const tlsHandshakeTimeoutMs = 10_000;

function connectionTimeout() {
  return Object.assign(new Error('Connection timed out'), {
    code: 'ETIMEDOUT',
  });
}

function webPort(url: URL) {
  return Number(url.port || (url.protocol === 'https:' ? 443 : 80));
}

const publicWebNetwork: PublicWebNetwork = {
  connect: (options) => connect(options),
  async resolve(host) {
    return (await lookup(host, { all: true })).map(({ address }) => address);
  },
  request(url, socket, { accept, headers, signal }) {
    const host = hostname(url);
    return new Promise((resolve, reject) => {
      const outgoing = httpRequest(
        {
          // The connected socket pins the IP. HTTP Host and TLS identity use the URL.
          createConnection: () => {
            if (url.protocol === 'http:') return socket;
            const tls = connectTls({
              socket,
              host,
              servername: isIP(host) ? undefined : host,
              rejectUnauthorized: true,
            });
            const timer = setTimeout(
              () => tls.destroy(connectionTimeout()),
              tlsHandshakeTimeoutMs,
            );
            const clear = () => clearTimeout(timer);
            tls.once('secureConnect', clear);
            tls.once('close', clear);
            return tls;
          },
          hostname: host,
          port: webPort(url),
          path: url.pathname + url.search,
          signal,
          headers: {
            Host: url.host,
            'User-Agent': 'Tsugimori',
            Accept: accept,
            'Accept-Encoding': 'identity',
            ...headers,
          },
        },
        resolve,
      );
      outgoing.once('error', reject);
      outgoing.end();
    });
  },
};

function* alternateAddressFamilies([first, ...rest]: readonly [
  string,
  ...string[],
]) {
  const firstFamily = isIP(first);
  const preferred = [first];
  const alternate: string[] = [];
  for (const address of rest)
    (isIP(address) === firstFamily ? preferred : alternate).push(address);
  for (let i = 0; i < Math.max(preferred.length, alternate.length); i++) {
    const primary = preferred[i];
    const secondary = alternate[i];
    if (primary) yield primary;
    if (secondary) yield secondary;
  }
}

// Some network paths drop individual flows, so a later attempt to the same
// address can succeed on a new source port.
const connectRounds = 3;
const minConnectAttempts = 6;
const connectAttemptDelayMs = 250;
const connectBudgetMs = 10_000;

export function* connectAttemptOrder(
  addresses: readonly [string, ...string[]],
) {
  const order = [...alternateAddressFamilies(addresses)];
  const count = Math.max(minConnectAttempts, order.length * connectRounds);
  for (let i = 0; i < count; i++) yield order[i % order.length]!;
}

export function connectPublicSocket(
  addresses: readonly [string, ...string[]],
  port: number,
  signal: AbortSignal,
  dial: PublicWebNetwork['connect'],
  negotiate?: (socket: Socket, host: string) => Promise<void>,
) {
  const attempts = connectAttemptOrder(addresses);
  return new Promise<Socket>((resolve, reject) => {
    signal.throwIfAborted();
    const pending = new Set<Socket>();
    let stagger: ReturnType<typeof setTimeout> | undefined;
    let lastError: unknown;
    let timedOut = false;
    let next = attempts.next();

    const finish = () => {
      clearTimeout(budget);
      clearTimeout(stagger);
      signal.removeEventListener('abort', abort);
      for (const socket of pending) socket.destroy();
      pending.clear();
    };
    const fail = (error: unknown) => {
      finish();
      reject(error);
    };
    const abort = () => fail(signal.reason);
    const budget = setTimeout(() => fail(connectionTimeout()), connectBudgetMs);

    const recordFailure = (error: unknown) => {
      lastError = error;
      timedOut ||= errorCode(error) === 'ETIMEDOUT';
    };
    const startNext = () => {
      clearTimeout(stagger);
      while (!next.done && !signal.aborted) {
        const host = next.value;
        next = attempts.next();
        let socket: Socket;
        try {
          socket = dial({ host, port });
        } catch (error) {
          recordFailure(error);
          continue;
        }
        const onReady = () => {
          if (!pending.delete(socket)) return;
          finish();
          resolve(socket);
        };
        const onFailure = (error?: Error) => {
          if (!pending.delete(socket)) return;
          recordFailure(
            error ??
              Object.assign(new Error('Connection closed'), {
                code: 'ECONNRESET',
              }),
          );
          socket.destroy();
          startNext();
        };
        const onConnect = () => {
          if (negotiate) void negotiate(socket, host).then(onReady, onFailure);
          else onReady();
        };
        // Keep the error listener through close, including on discarded sockets.
        socket.on('error', onFailure);
        socket.once('close', () => {
          socket.off('connect', onConnect);
          socket.off('error', onFailure);
          onFailure();
        });
        if (signal.aborted) {
          socket.destroy();
          return;
        }
        pending.add(socket);
        socket.once('connect', onConnect);
        if (!next.done) stagger = setTimeout(startNext, connectAttemptDelayMs);
        return;
      }
      if (!signal.aborted && pending.size === 0)
        fail(timedOut ? connectionTimeout() : lastError);
    };
    signal.addEventListener('abort', abort, { once: true });
    startNext();
  });
}

const connectionErrors = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
]);

function errorCode(error: unknown) {
  return error instanceof Error && 'code' in error ? error.code : undefined;
}

export type PublicWebSocketOpener = (
  url: URL,
  addresses: readonly [string, ...string[]],
  signal: AbortSignal,
) => Promise<Socket> | undefined;

async function connectPublicWeb(
  url: URL,
  addresses: readonly [string, ...string[]],
  io: PublicWebNetwork,
  {
    accept,
    headers,
    kind,
    openSocket,
    signal,
  }: {
    accept: string;
    headers?: Readonly<Record<string, string>>;
    kind: string;
    openSocket?: PublicWebSocketOpener;
    signal: AbortSignal;
  },
) {
  let socket: Socket | undefined;
  try {
    socket = await (openSocket?.(url, addresses, signal) ??
      connectPublicSocket(
        addresses,
        webPort(url),
        signal,
        io.connect.bind(io),
      ));
    signal.throwIfAborted();
    if (socket.destroyed) throw new Error('Connection closed');
    const response = await io.request(url, socket, { accept, headers, signal });
    return { response, socket };
  } catch (error) {
    socket?.destroy();
    throw publicWebConnectionFailure(error, kind);
  }
}

function publicWebConnectionFailure(error: unknown, kind: string) {
  const code = errorCode(error);
  if (code === 'ETIMEDOUT')
    return new ToolFailure(`${kind} download timed out`, { cause: error });
  if (typeof code === 'string' && connectionErrors.has(code))
    return new ToolFailure(`${kind} download failed (${code})`, {
      cause: error,
    });
  return error;
}

const redirects = new Set([301, 302, 303, 307, 308]);

export async function requestPublicWeb<T>(
  {
    accept,
    headers,
    kind,
    openSocket,
    parentSignal,
    source,
    httpsOnly,
    timeoutMs,
    io = publicWebNetwork,
  }: {
    accept: string;
    headers?: (
      url: URL,
      signal: AbortSignal,
    ) =>
      | Readonly<Record<string, string>>
      | Promise<Readonly<Record<string, string>>>;
    httpsOnly?: boolean;
    io?: PublicWebNetwork;
    kind: string;
    openSocket?: PublicWebSocketOpener;
    parentSignal: AbortSignal;
    source: string;
    timeoutMs: number;
  },
  consume: (response: WebResponse, url: URL, status: number) => Promise<T>,
): Promise<T> {
  const signal = AbortSignal.any([
    parentSignal,
    AbortSignal.timeout(timeoutMs),
  ]);
  try {
    return await untilAborted(signal, async () => {
      let url = parsePublicWebUrl(source, kind, undefined, httpsOnly);
      for (let hops = 0; ; hops++) {
        const addresses = await resolvePublicWebAddresses(
          url,
          kind,
          signal,
          io.resolve.bind(io),
        );
        const { response, socket } = await connectPublicWeb(
          url,
          addresses,
          io,
          {
            accept,
            headers: await headers?.(url, signal),
            kind,
            openSocket,
            signal,
          },
        );
        try {
          signal.throwIfAborted();
          const status = response.statusCode ?? 0;
          if (redirects.has(status) && response.headers.location) {
            if (hops === 3)
              throw new ToolFailure(`Too many ${kind.toLowerCase()} redirects`);
            url = parsePublicWebUrl(
              response.headers.location,
              kind,
              url,
              httpsOnly,
            );
            continue;
          }
          return await consume(response, url, status);
        } finally {
          response.destroy();
          socket.destroy();
        }
      }
    });
  } catch (error) {
    parentSignal.throwIfAborted();
    if (signal.aborted) throw new ToolFailure(`${kind} download timed out`);
    if (error instanceof ToolFailure) throw error;
    throw new ToolFailure(`${kind} download failed`, { cause: error });
  }
}

export async function readWebBody(response: WebResponse, maxBytes: number) {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response) {
    const remaining = maxBytes - size;
    if (chunk.byteLength > remaining) {
      chunks.push(chunk.subarray(0, remaining));
      return { bytes: Buffer.concat(chunks, maxBytes), truncated: true };
    }
    chunks.push(chunk);
    size += chunk.byteLength;
  }
  return { bytes: Buffer.concat(chunks, size), truncated: false };
}
