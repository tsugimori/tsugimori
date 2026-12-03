import type { WebRouteResolver } from '@tsugimori/plugin-sdk';

import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { coversSandboxDomain } from '../src/domain.ts';
import { startEgressProxy } from '../src/proxy.ts';
import { connectSocks5 } from '../src/socks5.ts';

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

async function proxyClient(
  t: TestContext,
  request: string,
  route?: WebRouteResolver,
) {
  const proxy = await startEgressProxy(t.signal, {
    kind: 'Browser page',
    resolveRoute: route,
  });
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

for (const outcome of ['fallback', 'refused', 'closed'] as const) {
  test(
    `routed browser CONNECT sends pinned IP literals to SOCKS5 on ${outcome}`,
    { timeout: 4_000 },
    async (t) => {
      const greetings: string[] = [];
      const requests: string[] = [];
      const endpoint = {
        host: '127.0.0.1',
        port: await listen(
          t,
          net.createServer((socket) => {
            if (outcome === 'closed') return socket.end();
            socket.once('data', (greeting) => {
              greetings.push(greeting.toString('hex'));
              socket.write(Buffer.from([5]));
              void setImmediate().then(() => socket.write(Buffer.from([0])));
              socket.once('data', (request) => {
                requests.push(request.toString('hex'));
                if (outcome === 'refused' || request[3] === 4)
                  return socket.end(
                    Buffer.from([5, 5, 0, 1, 0, 0, 0, 0, 0, 0]),
                  );
                // A server may send application data with its CONNECT reply.
                socket.end(
                  Buffer.concat([
                    Buffer.from([5, 0, 0, 3, 3, 97, 98, 99, 0, 80]),
                    Buffer.from('hello'),
                  ]),
                );
              });
            });
          }),
        ),
      };
      const dialed: net.TcpNetConnectOpts[] = [];
      mockUpstream(t, (options) => {
        dialed.push(options);
        assert.deepEqual(options, endpoint);
        return new net.Socket().connect(options);
      });
      const response = await text(
        await proxyClient(
          t,
          `CONNECT ${host}:443 HTTP/1.1\r\nHost: ${host}\r\n\r\n`,
          () => ({
            name: 'tpe',
            connect: (addresses, port, signal) =>
              connectSocks5(endpoint, addresses, port, signal),
          }),
        ),
      );
      if (outcome === 'fallback') {
        assert.equal(
          response,
          'HTTP/1.1 200 Connection Established\r\n\r\nhello',
        );
        assert.deepEqual(requests, [
          '050100042606470000000000000000000000111101bb',
          '050100015db8d82201bb',
        ]);
      } else {
        assert.match(response, /^HTTP\/1\.1 502 Bad Gateway\r\n/);
        assert.equal(dialed.length, 9);
      }
      assert.ok(dialed.length > 0);
      assert.deepEqual(
        greetings,
        Array(outcome === 'closed' ? 0 : dialed.length).fill('050100'),
      );
    },
  );
}

test('routed browser proxy blocks private targets before using the route', async (t) => {
  const route = () => ({
    name: 'tpe',
    connect: async () => assert.fail('Private target reached the route'),
  });
  for (const line of [
    'CONNECT 127.0.0.1:443 HTTP/1.1',
    'GET http://[::1]/ HTTP/1.1',
    'GET http://169.254.169.254/ HTTP/1.1',
  ])
    assert.equal(
      await text(
        await proxyClient(t, `${line}\r\nHost: blocked\r\n\r\n`, route),
      ),
      '',
    );
});

test(
  'sandbox proxy checks HTTP and CONNECT domains and pins only public addresses',
  { timeout: 5_000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'tsugimori-proxy-test-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const socketPath = join(directory, 'proxy.sock');
    const resolved: string[] = [];
    const dialed: string[] = [];
    const denied: string[] = [];
    const lookup = t.mock.method(dns, 'lookup', async (name: string) => {
      resolved.push(name);
      return name === 'private.example.test'
        ? [
            { address: ipv4, family: 4 },
            { address: '127.0.0.1', family: 4 },
          ]
        : [{ address: ipv4, family: 4 }];
    });
    const dial = t.mock.method(
      net,
      'connect',
      ({ host, port }: net.TcpNetConnectOpts) => {
        dialed.push(host!);
        return new net.Socket().connect({ host: '127.0.0.1', port });
      },
    );
    syncBuiltinESMExports();
    t.after(() => {
      lookup.mock.restore();
      dial.mock.restore();
      syncBuiltinESMExports();
    });
    const httpPort = await listen(
      t,
      createServer((incoming, outgoing) => outgoing.end(incoming.headers.host)),
    );
    const tcpPort = await listen(
      t,
      net.createServer((socket) =>
        socket.once('data', (bytes) => socket.end(bytes)),
      ),
    );
    const domains = ['exact.test', '*.example.test'];
    const proxy = await startEgressProxy(t.signal, {
      kind: 'Sandbox egress',
      allowlist: {
        socketPath,
        allows: (host) =>
          domains.some((domain) => coversSandboxDomain(domain, host)),
        deny: (host) => denied.push(host),
      },
    });
    t.after(proxy.close);
    const send = (line: string, body = '') => {
      const socket = new net.Socket().connect(socketPath);
      t.after(() => void socket.destroy());
      socket.once('connect', () =>
        socket.write(
          `${line} HTTP/1.1\r\nHost: unrelated.test\r\nConnection: close\r\n\r\n${body}`,
        ),
      );
      return text(socket);
    };
    for (const host of [
      'exact.test',
      'example.test',
      'deep.sub.example.test',
    ]) {
      const response = await send(`GET http://${host}:${httpPort}/`);
      assert.match(response, /^HTTP\/1\.1 200 OK/);
      assert.ok(response.includes(`${host}:${httpPort}`));
    }
    assert.equal(
      await send(`CONNECT sub.example.test:${tcpPort}`, 'ping'),
      'HTTP/1.1 200 Connection Established\r\n\r\nping',
    );
    for (const host of [
      'sub.exact.test',
      'notexample.test',
      'private.example.test',
    ]) {
      assert.match(
        await send(`GET http://${host}:${httpPort}/`),
        /^HTTP\/1\.1 403 Forbidden/,
      );
      assert.equal(await send(`CONNECT ${host}:${tcpPort}`), '');
    }
    assert.deepEqual(resolved, [
      'exact.test',
      'example.test',
      'deep.sub.example.test',
      'sub.example.test',
      'private.example.test',
      'private.example.test',
    ]);
    assert.deepEqual(dialed, Array(4).fill(ipv4));
    assert.deepEqual(denied, [
      'sub.exact.test',
      'sub.exact.test',
      'notexample.test',
      'notexample.test',
      'private.example.test',
      'private.example.test',
    ]);
  },
);
