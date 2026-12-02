import type { IncomingMessage } from 'node:http';

import { ToolFailure } from '@tsugimori/plugin-sdk';
import { lookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';

import { untilAborted } from './abort.ts';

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
  connect(
    url: URL,
    address: string,
    options: {
      accept: string;
      headers?: Readonly<Record<string, string>>;
      /** Called after TCP connect for HTTP, or after the TLS handshake for HTTPS. */
      onConnected: () => void;
      signal: AbortSignal;
    },
  ): Promise<WebResponse>;
  resolve(hostname: string): Promise<readonly string[]>;
}

function hostname(url: URL) {
  return url.hostname.replace(/^\[|\]$/g, '');
}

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
    throw new ToolFailure(`${kind} URL points to a blocked address`);
  const [first, ...rest] = addresses;
  if (!first) throw new ToolFailure(`${kind} host could not be resolved`);
  return [first, ...rest] as const;
}

const publicWebNetwork: PublicWebNetwork = {
  async resolve(host) {
    return (await lookup(host, { all: true })).map(({ address }) => address);
  },
  connect(url, address, { accept, headers, onConnected, signal }) {
    const secure = url.protocol === 'https:';
    const request = secure ? httpsRequest : httpRequest;
    const host = hostname(url);
    return new Promise((resolve, reject) => {
      // The socket uses the checked IP. HTTP Host and TLS identity use the URL.
      const outgoing = request(
        {
          agent: false,
          hostname: address,
          port: url.port || undefined,
          path: url.pathname + url.search,
          servername: isIP(host) ? '' : host,
          rejectUnauthorized: true,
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
      outgoing.once('socket', (socket) => {
        socket.once(secure ? 'secureConnect' : 'connect', onConnected);
      });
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

export function* connectAttemptOrder(
  addresses: readonly [string, ...string[]],
) {
  for (let round = 0; round < connectRounds; round++)
    yield* alternateAddressFamilies(addresses);
}

const connectionErrors = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
]);

async function connectPublicWeb(
  url: URL,
  addresses: readonly [string, ...string[]],
  io: PublicWebNetwork,
  {
    accept,
    connectTimeoutMs,
    headers,
    kind,
    signal,
  }: {
    accept: string;
    connectTimeoutMs: number;
    headers?: Readonly<Record<string, string>>;
    kind: string;
    signal: AbortSignal;
  },
) {
  let failure: ToolFailure | undefined;
  for (const address of connectAttemptOrder(addresses)) {
    signal.throwIfAborted();
    const attempt = new AbortController();
    const timer = setTimeout(() => attempt.abort(), connectTimeoutMs);
    const onConnected = () => clearTimeout(timer);
    try {
      return await io.connect(url, address, {
        accept,
        headers,
        onConnected,
        signal: AbortSignal.any([signal, attempt.signal]),
      });
    } catch (error) {
      signal.throwIfAborted();
      const code = error instanceof Error && 'code' in error && error.code;
      if (attempt.signal.aborted || code === 'ETIMEDOUT')
        failure = new ToolFailure(`${kind} download timed out`);
      else if (typeof code === 'string' && connectionErrors.has(code))
        failure = new ToolFailure(`${kind} download failed (${code})`);
      else throw error;
    } finally {
      clearTimeout(timer);
    }
  }
  throw failure;
}

const redirects = new Set([301, 302, 303, 307, 308]);

export async function requestPublicWeb<T>(
  {
    accept,
    headers,
    kind,
    parentSignal,
    source,
    httpsOnly,
    timeoutMs,
    connectTimeoutMs = 5_000,
    io = publicWebNetwork,
  }: {
    accept: string;
    connectTimeoutMs?: number;
    headers?: (url: URL) => Readonly<Record<string, string>>;
    httpsOnly?: boolean;
    io?: PublicWebNetwork;
    kind: string;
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
        const response = await connectPublicWeb(url, addresses, io, {
          accept,
          connectTimeoutMs,
          headers: headers?.(url),
          kind,
          signal,
        });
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
        }
      }
    });
  } catch (error) {
    parentSignal.throwIfAborted();
    if (signal.aborted) throw new ToolFailure(`${kind} download timed out`);
    if (error instanceof ToolFailure) throw error;
    throw new ToolFailure(`${kind} download failed`);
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
