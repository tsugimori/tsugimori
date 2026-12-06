import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import { once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import net, { Socket } from 'node:net';
import { Readable } from 'node:stream';
import { test } from 'node:test';

import type { PublicWebNetwork } from '../src/public-web.ts';

import { readWebBody, requestPublicWeb } from '../src/public-web.ts';
import { connectWebSocket } from './fixtures/public-web.ts';

const source = 'https://public.example.test/start?signature=secret';
const ipv4 = '93.184.216.34';
const ipv6 = '2606:4700::1111';
const otherIpv6 = '2606:4700::1001';
const options = {
  accept: '*/*',
  kind: 'Web file',
  parentSignal: new AbortController().signal,
  source,
  timeoutMs: 15_000,
};

function response(
  headers: Record<string, string> = {},
  statusCode = 200,
  body: AsyncIterable<Uint8Array> | Uint8Array[] = [],
) {
  return Object.assign(Readable.from(body), { headers, statusCode });
}

function failConnection(code: string) {
  const socket = new Socket();
  const error = Object.assign(new Error(`Failed to connect to ${source}`), {
    code,
  });
  process.nextTick(() => socket.destroy(error));
  return socket;
}

for (const [addresses, hangs] of [
  [[ipv4, ipv6], 1],
  [[ipv4], 2],
] as const) {
  test(`public web races TCP and wins on attempt ${hangs + 1} with ${addresses.length} DNS answers`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const attempted: string[] = [];
    const pending: Socket[] = [];
    const started = Promise.withResolvers<void>();
    let winner: Socket | undefined;
    const io: PublicWebNetwork = {
      resolve: async () => addresses,
      connect(options) {
        attempted.push(options.host);
        assert.equal(options.port, 443);
        started.resolve();
        if (attempted.length > hangs)
          return (winner = connectWebSocket(options));
        const socket = new Socket();
        pending.push(socket);
        return socket;
      },
      async request(_url, socket) {
        assert.equal(socket, winner);
        assert.ok(pending.every((socket) => socket.destroyed));
        return response();
      },
    };
    const request = requestPublicWeb(
      { ...options, io },
      async (_, __, status) => status,
    );
    await started.promise;
    for (let i = 0; i < hangs; i++) {
      t.mock.timers.tick(249);
      assert.equal(attempted.length, i + 1);
      assert.ok(pending.every((socket) => !socket.destroyed));
      t.mock.timers.tick(1);
    }
    assert.equal(await request, 200);
    assert.deepEqual(
      attempted,
      hangs === 1 ? [ipv4, ipv6] : [ipv4, ipv4, ipv4],
    );
    assert.ok(winner?.destroyed);
  });
}

test('public web advances immediately on refusal on each redirect hop', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const attempted: string[] = [];
  const requested: [string, string | undefined][] = [];
  const io: PublicWebNetwork = {
    resolve: async (host) =>
      host === 'public.example.test' ? [ipv4, ipv6] : [otherIpv6, ipv4],
    connect(options) {
      attempted.push(options.host);
      if (attempted.length % 2 === 1) return failConnection('ECONNREFUSED');
      return connectWebSocket(options);
    },
    async request(url, socket) {
      requested.push([url.hostname, socket.remoteAddress]);
      return url.hostname === 'public.example.test'
        ? response({ location: 'https://cdn.example.test/file' }, 302)
        : response();
    },
  };
  const result = await requestPublicWeb(
    { ...options, io },
    async (_, url) => url.href,
  );
  assert.equal(result, 'https://cdn.example.test/file');
  assert.deepEqual(attempted, [ipv4, ipv6, otherIpv6, ipv4]);
  assert.deepEqual(requested, [
    ['public.example.test', ipv6],
    ['cdn.example.test', ipv4],
  ]);
});

test('public web alternates address families, starting with the first result', async () => {
  const attempted: string[] = [];
  const io: PublicWebNetwork = {
    resolve: async () => [ipv6, otherIpv6, ipv4],
    connect(options) {
      attempted.push(options.host);
      if (options.host === ipv6) return failConnection('EHOSTUNREACH');
      if (options.host === ipv4) return failConnection('ENETUNREACH');
      return connectWebSocket(options);
    },
    request: async () => response(),
  };
  await requestPublicWeb({ ...options, io }, async () => {});
  assert.deepEqual(attempted, [ipv6, ipv4, otherIpv6]);
});

test('public web clears the TCP deadline before response headers', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const connected = Promise.withResolvers<Socket>();
  const headers = Promise.withResolvers<ReturnType<typeof response>>();
  const connect = t.mock.fn(connectWebSocket);
  const io: PublicWebNetwork = {
    resolve: async () => [ipv4],
    connect,
    async request(_url, socket) {
      connected.resolve(socket);
      return headers.promise;
    },
  };
  const request = requestPublicWeb(
    { ...options, io },
    async (_, __, status) => status,
  );
  const socket = await connected.promise;
  t.mock.timers.tick(10_000);
  assert.equal(socket.destroyed, false);
  assert.equal(connect.mock.callCount(), 1);
  headers.resolve(response());
  assert.equal(await request, 200);
});

test('public web does not retry a connection reset after TCP connect', async () => {
  const connect = test.mock.fn(connectWebSocket);
  const io: PublicWebNetwork = {
    resolve: async () => [ipv4, ipv6],
    connect,
    async request() {
      throw Object.assign(new Error('Connection reset'), {
        code: 'ECONNRESET',
      });
    },
  };
  await assert.rejects(
    requestPublicWeb({ ...options, io }, async () => {}),
    (error: Error) => {
      assert.equal(error.message, 'Web file download failed (ECONNRESET)');
      // The short tool message keeps the connection error for the trace.
      assert.equal((error.cause as Error).message, 'Connection reset');
      return true;
    },
  );
  assert.equal(connect.mock.callCount(), 1);
  assert.ok(connect.mock.calls[0]?.result?.destroyed);
});

test(
  'public web bounds the TLS handshake on the winning TCP socket',
  { timeout: 3_000 },
  async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const handshake = Promise.withResolvers<void>();
    const server = net.createServer((socket) => {
      t.after(() => void socket.destroy());
      socket.on('data', () => handshake.resolve());
    });
    server.listen(0, '127.0.0.1');
    t.after(() => void server.close());
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');

    const lookup = t.mock.method(dns, 'lookup', async () => [
      { address: ipv4, family: 4 },
      { address: ipv6, family: 6 },
    ]);
    const dial = t.mock.method(
      net,
      'connect',
      ({ host, port }: net.TcpNetConnectOpts) => {
        assert.equal(host, ipv4);
        assert.equal(port, address.port);
        return new Socket().connect({ host: '127.0.0.1', port });
      },
    );
    syncBuiltinESMExports();
    t.after(() => {
      lookup.mock.restore();
      dial.mock.restore();
      syncBuiltinESMExports();
    });

    const url = new URL(source);
    url.port = String(address.port);
    const rejection = assert.rejects(
      requestPublicWeb({ ...options, source: url.href }, async () => {}),
      { message: 'Web file download timed out' },
    );
    await handshake.promise;
    t.mock.timers.tick(9_999);
    assert.equal(dial.mock.callCount(), 1);
    assert.equal(dial.mock.calls[0]?.result?.destroyed, false);
    t.mock.timers.tick(1);
    await rejection;
    assert.equal(dial.mock.callCount(), 1);
    assert.ok(dial.mock.calls[0]?.result?.destroyed);
  },
);

test('public web does not retry a connection reset after response headers', async () => {
  async function* body() {
    yield Buffer.from('partial response');
    throw Object.assign(new Error('Connection reset'), { code: 'ECONNRESET' });
  }
  const reply = response({}, 200, body());
  const connect = test.mock.fn(connectWebSocket);
  const io: PublicWebNetwork = {
    resolve: async () => [ipv4, ipv6],
    connect,
    request: async () => reply,
  };
  await assert.rejects(
    requestPublicWeb({ ...options, io }, (response) =>
      readWebBody(response, 1024),
    ),
    { message: 'Web file download failed' },
  );
  assert.equal(connect.mock.callCount(), 1);
  assert.ok(reply.destroyed);
});

test('public web rejects mixed public and blocked DNS answers before connecting', async () => {
  const connect = test.mock.fn(connectWebSocket);
  const io: PublicWebNetwork = {
    connect,
    request: async () => response(),
    resolve: async () => [ipv6, '192.168.0.1', ipv4],
  };
  await assert.rejects(
    requestPublicWeb({ ...options, io }, async () => {}),
    {
      message: 'Web file URL points to a blocked address',
    },
  );
  assert.equal(connect.mock.callCount(), 0);
});

test('public web reports a timeout if any attempt timed out, or the last connection error', async () => {
  for (const [first, last, message] of [
    ['ECONNRESET', 'ETIMEDOUT', 'Web file download timed out'],
    ['ETIMEDOUT', 'ECONNREFUSED', 'Web file download timed out'],
    ['ECONNRESET', 'ECONNREFUSED', 'Web file download failed (ECONNREFUSED)'],
  ] as const) {
    const io: PublicWebNetwork = {
      resolve: async () => [ipv4, ipv6],
      connect: ({ host }) => failConnection(host === ipv4 ? first : last),
      request: async () => assert.fail('No TCP connection succeeded'),
    };
    await assert.rejects(
      requestPublicWeb({ ...options, io }, async () => {}),
      { message },
    );
  }
});

test('public web destroys all hanging sockets at the 10 s TCP budget', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const started = Promise.withResolvers<void>();
  const pending: Socket[] = [];
  const io: PublicWebNetwork = {
    resolve: async () => [ipv4],
    connect({ host }) {
      assert.equal(host, ipv4);
      const socket = new Socket();
      pending.push(socket);
      started.resolve();
      return socket;
    },
    request: async () => assert.fail('No TCP connection succeeded'),
  };
  const request = requestPublicWeb({ ...options, io }, async () => {});
  const rejection = assert.rejects(request, {
    message: 'Web file download timed out',
  });
  await started.promise;
  for (let i = 0; i < 5; i++) t.mock.timers.tick(250);
  t.mock.timers.tick(8_749);
  assert.equal(pending.length, 6);
  assert.ok(pending.every((socket) => !socket.destroyed));
  t.mock.timers.tick(1);
  await rejection;
  assert.ok(pending.every((socket) => socket.destroyed));
});

test('public web destroys pending sockets and stops the race on caller abort', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const controller = new AbortController();
  const started = Promise.withResolvers<void>();
  const pending: Socket[] = [];
  const io: PublicWebNetwork = {
    resolve: async () => [ipv4, ipv6],
    connect() {
      const socket = new Socket();
      pending.push(socket);
      started.resolve();
      return socket;
    },
    request: async () => assert.fail('No TCP connection succeeded'),
  };
  const request = requestPublicWeb(
    { ...options, io, parentSignal: controller.signal },
    async () => {},
  );
  await started.promise;
  t.mock.timers.tick(250);
  const reason = new Error('Cancelled');
  controller.abort(reason);
  await assert.rejects(request, (error) => error === reason);
  t.mock.timers.tick(10_000);
  assert.equal(pending.length, 2);
  assert.ok(pending.every((socket) => socket.destroyed));
});

test('public web stops the race at the overall request deadline', async (t) => {
  const deadline = new AbortController();
  t.mock.method(AbortSignal, 'timeout', () => deadline.signal);
  const started = Promise.withResolvers<Socket>();
  const connect = t.mock.fn<PublicWebNetwork['connect']>(({ host }) => {
    if (host === ipv4) return failConnection('ECONNREFUSED');
    const socket = new Socket();
    started.resolve(socket);
    return socket;
  });
  const io: PublicWebNetwork = {
    connect,
    request: async () => assert.fail('No TCP connection succeeded'),
    resolve: async () => [ipv4, ipv6, otherIpv6],
  };
  const request = requestPublicWeb({ ...options, io }, async () => {});
  const socket = await started.promise;
  deadline.abort();
  await assert.rejects(request, { message: 'Web file download timed out' });
  assert.equal(connect.mock.callCount(), 2);
  assert.ok(socket.destroyed);
});

test('public web retries addresses in later rounds after all fail', async () => {
  const attempted: string[] = [];
  const io: PublicWebNetwork = {
    resolve: async () => [ipv6, ipv4],
    connect(options) {
      attempted.push(options.host);
      if (attempted.length <= 3) return failConnection('ETIMEDOUT');
      return connectWebSocket(options);
    },
    request: async () => response(),
  };
  assert.equal(
    await requestPublicWeb({ ...options, io }, async (_, __, status) => status),
    200,
  );
  assert.deepEqual(attempted, [ipv6, ipv4, ipv6, ipv4]);
});
