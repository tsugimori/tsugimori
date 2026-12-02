import type { Socket, TcpNetConnectOpts } from 'node:net';

import { connect, isIP } from 'node:net';

import { connectPublicSocket } from './public-web.ts';

function readExactly(socket: Socket, size: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      socket.off('readable', read);
      socket.off('end', closed);
      socket.off('close', closed);
    };
    const closed = () => {
      cleanup();
      reject(new Error('SOCKS5 connection closed during negotiation'));
    };
    const read = () => {
      const chunk: Buffer | null = socket.read(size);
      if (chunk?.length === size) {
        cleanup();
        resolve(chunk);
      } else if (socket.destroyed || socket.readableEnded) closed();
    };
    socket.on('readable', read);
    socket.once('end', closed);
    socket.once('close', closed);
    read();
  });
}

function encodeAddress(host: string) {
  switch (isIP(host)) {
    case 4:
      return Buffer.from([1, ...host.split('.').map(Number)]);
    case 6: {
      const normalized = new URL(`http://[${host}]`).hostname.slice(1, -1);
      const [first, last] = normalized.split('::');
      const prefix = first ? first.split(':') : [];
      const suffix = last ? last.split(':') : [];
      const address = Buffer.alloc(17);
      address[0] = 4;
      for (const [index, word] of prefix.entries())
        address.writeUInt16BE(Number.parseInt(word, 16), 1 + index * 2);
      for (const [index, word] of suffix.entries())
        address.writeUInt16BE(
          Number.parseInt(word, 16),
          17 - (suffix.length - index) * 2,
        );
      return address;
    }
    default:
      throw new Error('SOCKS5 CONNECT requires an IP literal');
  }
}

async function negotiateSocks5(socket: Socket, host: string, port: number) {
  socket.write(Buffer.from([5, 1, 0]));
  const [version, method] = await readExactly(socket, 2);
  if (version !== 5 || method !== 0)
    throw new Error('SOCKS5 server rejected no-authentication method');

  const address = encodeAddress(host);
  const request = Buffer.concat([
    Buffer.from([5, 1, 0]),
    address,
    Buffer.alloc(2),
  ]);
  request.writeUInt16BE(port, request.length - 2);
  socket.write(request);

  const [replyVersion, status, reserved, type] = await readExactly(socket, 4);
  if (replyVersion !== 5 || status !== 0 || reserved !== 0)
    throw new Error('SOCKS5 server rejected CONNECT');
  let addressLength: number;
  switch (type) {
    case 1:
      addressLength = 4;
      break;
    case 3:
      [addressLength = 0] = await readExactly(socket, 1);
      if (!addressLength) throw new Error('Invalid SOCKS5 reply address');
      break;
    case 4:
      addressLength = 16;
      break;
    default:
      throw new Error('Invalid SOCKS5 reply address');
  }
  await readExactly(socket, addressLength + 2);
}

export function connectBrowserSocks5(
  endpoint: TcpNetConnectOpts,
  addresses: readonly [string, ...string[]],
  port: number,
  signal: AbortSignal,
) {
  return connectPublicSocket(
    addresses,
    port,
    signal,
    () => connect(endpoint),
    (socket, host) => negotiateSocks5(socket, host, port),
  );
}
