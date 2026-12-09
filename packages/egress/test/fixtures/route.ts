import type { WebRouteConfig } from '@tsugimori/config';
import type { TestContext } from 'node:test';

import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';

const script = `
  const { appendFileSync } = require('node:fs');
  const { createServer } = require('node:net');
  const [port, records, mode, label] = process.argv.slice(1);
  const record = (line) => appendFileSync(records, line + '\\n');
  record('start ' + label);
  if (mode === 'startup-failure') process.exit(17);
  process.on('SIGTERM', () => { record('term ' + label); process.exit(0); });
  process.stderr.write('private-command-output'.repeat(500));
  createServer((socket) => {
    socket.on('error', () => {});
    socket.once('data', (greeting) => {
      if (!greeting.equals(Buffer.from([5, 1, 0]))) return socket.destroy();
      socket.write(Buffer.from([5, 0]));
      socket.once('data', (request) => {
        record('connect ' + request.toString('hex'));
        const success = mode !== 'refuse';
        socket.write(Buffer.from([5, success ? 0 : 5, 0, 1, 0, 0, 0, 0, 0, 0]));
        if (!success) return socket.end();
        socket.on('data', (payload) => {
          if (payload.toString() === 'exit') process.exit(17);
          if (payload.toString().startsWith('GET ') || payload.toString().startsWith('POST ')) {
            const path = payload.toString().split(' ')[1];
            record('http ' + path);
            const body = path === '/with-subresource'
              ? '<script src="https://1.0.0.1/asset.js"></script>'
              : 'routed page';
            socket.end('HTTP/1.1 200 OK\\r\\nContent-Type: text/html\\r\\nConnection: close\\r\\nContent-Length: ' + body.length + '\\r\\n\\r\\n' + body);
          } else socket.end(payload);
        });
      });
    });
  }).listen(Number(port), '127.0.0.1');
`;

/**
 * A free port below the default ephemeral ranges (Linux 32768, macOS and
 * Windows 49152). The route command frees its port whenever it stops, and a
 * port from `listen(0)` could then go to a listener in a concurrent test
 * file before the restarted command binds it again.
 */
async function freeRoutePort() {
  for (;;) {
    const port = 10_000 + Math.floor(Math.random() * 22_000);
    const server = createServer();
    const error = await new Promise<NodeJS.ErrnoException | undefined>(
      (resolve) => {
        server.once('error', resolve);
        server.listen(port, '127.0.0.1', () => resolve(undefined));
      },
    );
    if (error) {
      if (error.code === 'EADDRINUSE') continue;
      throw error;
    }
    await new Promise<void>((resolve, reject) =>
      server.close((closeError) =>
        closeError ? reject(closeError) : resolve(),
      ),
    );
    return port;
  }
}

export async function fakeRoute(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'tsugimori-route-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const records = join(directory, 'records');
  const port = await freeRoutePort();
  const config = (mode = 'ready', label = 'fake'): WebRouteConfig => ({
    command: [
      process.execPath,
      '--eval',
      script,
      String(port),
      records,
      mode,
      label,
    ],
    socks5: `127.0.0.1:${port}`,
  });
  return {
    config,
    records: async () =>
      (
        await readFile(records, 'utf8').catch(
          (error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT') return '';
            throw error;
          },
        )
      )
        .trim()
        .split('\n')
        .filter(Boolean),
  };
}

export function browserProxyRequest(proxy: string, line: string, host: string) {
  const { hostname, port } = new URL(proxy);
  const socket = connect({ host: hostname, port: Number(port) });
  socket.setTimeout(3_000, () =>
    socket.destroy(new Error('Proxy request timed out')),
  );
  socket.once('connect', () =>
    socket.write(`${line}\r\nHost: ${host}\r\nConnection: close\r\n\r\n`),
  );
  return text(socket);
}
