import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { text } from 'node:stream/consumers';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { startBrowserProxy } from '../src/browser-network.ts';

const host = 'public.example.test';
const ipv6 = '2606:4700::1111';
const otherIpv6 = '2606:4700::1001';
const ipv4 = '93.184.216.34';

function mockUpstream(
  t: TestContext,
  connect: (options: net.TcpNetConnectOpts) => net.Socket,
) {
  const lookup = t.mock.method(dns, 'lookup', async () => [
    { address: ipv6, family: 6 },
    { address: otherIpv6, family: 6 },
    { address: ipv4, family: 4 },
  ]);
  const dial = t.mock.method(net, 'connect', connect);
  syncBuiltinESMExports();
  t.after(() => {
    lookup.mock.restore();
    dial.mock.restore();
    syncBuiltinESMExports();
  });
}

async function listen(t: TestContext, server: net.Server) {
  server.listen(0, '127.0.0.1');
  t.after(() => void server.close());
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return address.port;
}

async function proxyClient(t: TestContext, request: string) {
  const proxy = await startBrowserProxy(new AbortController().signal);
  t.after(proxy.close);
  const { hostname, port } = new URL(proxy.url);
  const client = new net.Socket().connect({
    host: hostname,
    port: Number(port),
  });
  t.after(() => void client.destroy());
  client.once('connect', () => client.write(request));
  return client;
}

async function proxyRequest(t: TestContext, request: string) {
  return text(await proxyClient(t, request));
}

function refuse(socket: net.Socket) {
  process.nextTick(() =>
    socket.destroy(
      Object.assign(new Error('Refused'), { code: 'ECONNREFUSED' }),
    ),
  );
  return socket;
}

for (const outcome of ['stagger', 'refusal', 'all fail'] as const) {
  test(
    `browser proxy CONNECT races TCP attempts on ${outcome}`,
    { timeout: 3_000 },
    async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const port = await listen(
        t,
        net.createServer((socket) =>
          socket.once('data', (data) => socket.end(data)),
        ),
      );
      const attempted: (string | undefined)[] = [];
      const started = Promise.withResolvers<void>();
      const first = new net.Socket();
      const second = new net.Socket();
      mockUpstream(t, ({ host, port }) => {
        attempted.push(host);
        if (attempted.length === 1) {
          started.resolve();
          return outcome === 'stagger' ? first : refuse(first);
        }
        if (host === ipv4 && outcome === 'stagger') return second;
        if (host === ipv4 && outcome !== 'all fail')
          return new net.Socket().connect({ host: '127.0.0.1', port });
        return refuse(new net.Socket());
      });
      const authority = `${host}:${port}`;
      const client = await proxyClient(
        t,
        `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\nping`,
      );
      const response = text(client);
      if (outcome === 'stagger') {
        let received = '';
        client.on('data', (chunk) => (received += chunk.toString()));
        await started.promise;
        t.mock.timers.tick(249);
        assert.deepEqual(attempted, [ipv6]);
        assert.equal(first.destroyed, false);
        t.mock.timers.tick(1);
        assert.deepEqual(attempted, [ipv6, ipv4]);
        await setImmediate();
        assert.equal(received, '');
        assert.equal(first.destroyed, false);
        second.connect({ host: '127.0.0.1', port });
      }
      if (outcome === 'all fail') {
        assert.equal(await response, '');
        assert.deepEqual(attempted, [
          ...[ipv6, ipv4, otherIpv6],
          ...[ipv6, ipv4, otherIpv6],
          ...[ipv6, ipv4, otherIpv6],
        ]);
      } else {
        assert.equal(
          await response,
          'HTTP/1.1 200 Connection Established\r\n\r\nping',
        );
        assert.deepEqual(attempted, [ipv6, ipv4]);
        assert.ok(first.destroyed);
      }
    },
  );
}

for (const [method, length] of [
  ['POST', 'content-length'],
  ['DELETE', 'chunked'],
]) {
  test(
    `browser proxy forwards a plain HTTP ${method} with ${length} after public address fallback`,
    { timeout: 3_000 },
    async (t) => {
      const port = await listen(
        t,
        createServer((incoming, outgoing) => {
          void text(incoming).then((body) => outgoing.end(body));
        }),
      );
      const attempted: (string | undefined)[] = [];
      mockUpstream(t, ({ host, port }) => {
        attempted.push(host);
        return host === ipv4
          ? new net.Socket().connect({ host: '127.0.0.1', port })
          : refuse(new net.Socket());
      });
      const authority = `${host}:${port}`;
      const content =
        length === 'content-length'
          ? 'Content-Length: 4\r\n\r\nping'
          : 'Transfer-Encoding: chunked\r\n\r\n4\r\nping\r\n0\r\n\r\n';
      const response = await proxyRequest(
        t,
        `${method} http://${authority}/ HTTP/1.1\r\nHost: ${authority}\r\nConnection: close\r\n${content}`,
      );
      assert.match(response, /^HTTP\/1\.1 200 OK\r\n/);
      assert.match(response, /\r\n\r\nping$/);
      assert.deepEqual(attempted, [ipv6, ipv4]);
    },
  );
}

test(
  'browser proxy does not retry HTTP after TCP connect',
  { timeout: 3_000 },
  async (t) => {
    const port = await listen(
      t,
      net.createServer((socket) => socket.end()),
    );
    const attempted: (string | undefined)[] = [];
    mockUpstream(t, ({ host, port }) => {
      attempted.push(host);
      return new net.Socket().connect({ host: '127.0.0.1', port });
    });
    const authority = `${host}:${port}`;
    const response = await proxyRequest(
      t,
      `GET http://${authority}/ HTTP/1.1\r\nHost: ${authority}\r\n\r\n`,
    );
    assert.equal(response, '');
    assert.deepEqual(attempted, [ipv6]);
  },
);

test('browser proxy rejects a plain HTTP POST to a private address', async (t) => {
  const response = await proxyRequest(
    t,
    'POST http://127.0.0.1:80/ HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\nContent-Length: 4\r\n\r\nping',
  );
  assert.equal(response, '');
});
