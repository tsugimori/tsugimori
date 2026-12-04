import type { IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';

import { createServer, request } from 'node:http';

import { loopback } from './config.ts';

export const viewerUser = 'viewer';

export async function startViewProxy(
  port: number,
  upstreamPort: number,
  password: string,
) {
  const authorization =
    'Basic ' + Buffer.from(viewerUser + ':' + password).toString('base64');
  const forward = (incoming: IncomingMessage) =>
    request({
      agent: false,
      hostname: loopback,
      port: upstreamPort,
      method: incoming.method,
      path: incoming.url,
      headers: { ...incoming.headers, authorization },
    });

  const server = createServer((incoming, response) => {
    const outgoing = forward(incoming);
    outgoing.on('response', (upstream) => {
      response.writeHead(upstream.statusCode ?? 502, upstream.rawHeaders);
      upstream.on('error', () => response.destroy());
      upstream.pipe(response);
    });
    outgoing.on('error', () => {
      if (response.headersSent) response.destroy();
      else response.writeHead(502).end();
    });
    response.on('close', () => outgoing.destroy());
    incoming.on('error', () => outgoing.destroy());
    incoming.pipe(outgoing);
  });
  server.on('upgrade', (incoming, client, clientHead) => {
    const outgoing = forward(incoming);
    const reject = () =>
      client.end(
        'HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n',
      );
    outgoing.on('error', reject);
    outgoing.on('response', (upstream) => {
      upstream.resume();
      reject();
    });
    outgoing.on('upgrade', (upstream, socket, upstreamHead) => {
      client.write(
        [
          `HTTP/${upstream.httpVersion} ${upstream.statusCode} ${upstream.statusMessage}`,
          ...upstream.rawHeaders.flatMap((header, index, headers) =>
            index % 2 === 0 ? [`${header}: ${headers[index + 1]}`] : [],
          ),
          '',
          '',
        ].join('\r\n'),
      );
      client.write(upstreamHead);
      socket.write(clientHead);
      socket.on('error', () => client.destroy());
      socket.on('close', () => client.destroy());
      client.on('close', () => socket.destroy());
      client.pipe(socket).pipe(client);
    });
    client.on('error', () => outgoing.destroy());
    client.on('close', () => outgoing.destroy());
    outgoing.end();
  });

  const sockets = new Set<Socket>();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, loopback, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  return {
    address: server.address(),
    close() {
      const closed = new Promise<void>((resolve) =>
        server.close(() => resolve()),
      );
      for (const socket of sockets) socket.destroy();
      return closed;
    },
  };
}
