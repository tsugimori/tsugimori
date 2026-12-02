import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { test } from 'node:test';

import type { PublicWebNetwork } from '../src/public-web.ts';

import { readWebBody, requestPublicWeb } from '../src/public-web.ts';

const source = 'https://public.example.test/start?signature=secret';
const ipv4 = '93.184.216.34';
const ipv6 = '2606:4700::1111';
const otherIpv6 = '2606:4700::1001';
const options = {
  accept: '*/*',
  connectTimeoutMs: 10,
  kind: 'Web file',
  parentSignal: new AbortController().signal,
  source,
  timeoutMs: 5_000,
};

function response(
  headers: Record<string, string> = {},
  statusCode = 200,
  body: AsyncIterable<Uint8Array> | Uint8Array[] = [],
) {
  return Object.assign(Readable.from(body), { headers, statusCode });
}

function connectionError(code: string) {
  return Object.assign(new Error(`Failed to connect to ${source}`), { code });
}

function waitForAbort(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    signal.throwIfAborted();
    signal.addEventListener('abort', () => reject(signal.reason), {
      once: true,
    });
  });
}

test('public web tries the next address when the connection deadline expires', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const attempted: string[] = [];
  const started = Promise.withResolvers<AbortSignal>();
  const io: PublicWebNetwork = {
    resolve: async () => [ipv4, ipv6],
    async connect(_url, address, { signal }) {
      attempted.push(address);
      if (address === ipv4) {
        started.resolve(signal);
        return waitForAbort(signal);
      }
      return response();
    },
  };
  const request = requestPublicWeb(
    { ...options, io },
    async (_, __, status) => status,
  );
  const first = await started.promise;
  t.mock.timers.tick(options.connectTimeoutMs - 1);
  assert.equal(first.aborted, false);
  assert.deepEqual(attempted, [ipv4]);
  t.mock.timers.tick(1);
  assert.equal(await request, 200);
  assert.equal(first.aborted, true);
  assert.deepEqual(attempted, [ipv4, ipv6]);
});

test('public web falls back after connection refusal on each redirect hop', async () => {
  const attempted: [string, string][] = [];
  const io: PublicWebNetwork = {
    resolve: async (host) =>
      host === 'public.example.test' ? [ipv4, ipv6] : [otherIpv6, ipv4],
    async connect(url, address) {
      attempted.push([url.hostname, address]);
      if (address === ipv4 && url.hostname === 'cdn.example.test')
        return response();
      if (address === ipv6)
        return response({ location: 'https://cdn.example.test/file' }, 302);
      throw connectionError('ECONNREFUSED');
    },
  };
  const result = await requestPublicWeb(
    { ...options, io },
    async (_, url) => url.href,
  );
  assert.equal(result, 'https://cdn.example.test/file');
  assert.deepEqual(attempted, [
    ['public.example.test', ipv4],
    ['public.example.test', ipv6],
    ['cdn.example.test', otherIpv6],
    ['cdn.example.test', ipv4],
  ]);
});

test('public web alternates address families, starting with the first result', async () => {
  const attempted: string[] = [];
  const io: PublicWebNetwork = {
    resolve: async () => [ipv6, otherIpv6, ipv4],
    async connect(_url, address) {
      attempted.push(address);
      if (address === ipv6) throw connectionError('EHOSTUNREACH');
      if (address === ipv4) throw connectionError('ENETUNREACH');
      return response();
    },
  };
  await requestPublicWeb({ ...options, io }, async () => {});
  assert.deepEqual(attempted, [ipv6, ipv4, otherIpv6]);
});

test('public web clears the connect deadline before response headers', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const connected = Promise.withResolvers<AbortSignal>();
  const headers = Promise.withResolvers<ReturnType<typeof response>>();
  const io: PublicWebNetwork = {
    resolve: async () => [ipv4],
    async connect(_url, _address, { signal, onConnected }) {
      onConnected();
      connected.resolve(signal);
      return headers.promise;
    },
  };
  const request = requestPublicWeb(
    { ...options, io },
    async (_, __, status) => status,
  );
  const signal = await connected.promise;
  t.mock.timers.tick(options.connectTimeoutMs);
  assert.equal(signal.aborted, false);
  headers.resolve(response());
  assert.equal(await request, 200);
});

test('public web does not retry a connection reset after response headers', async () => {
  let connections = 0;
  async function* body() {
    yield Buffer.from('partial response');
    throw connectionError('ECONNRESET');
  }
  const reply = response({}, 200, body());
  const io: PublicWebNetwork = {
    resolve: async () => [ipv4, ipv6],
    async connect() {
      connections++;
      return reply;
    },
  };
  await assert.rejects(
    requestPublicWeb({ ...options, io }, (response) =>
      readWebBody(response, 1024),
    ),
    { message: 'Web file download failed' },
  );
  assert.equal(connections, 1);
  assert.ok(reply.destroyed);
});

test('public web rejects mixed public and blocked DNS answers before connecting', async () => {
  const connect = test.mock.fn(async () => response());
  const io: PublicWebNetwork = {
    connect,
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

test('public web reports only the safe error from the last connection attempt', async () => {
  for (const [first, last, message] of [
    ['ECONNRESET', 'ETIMEDOUT', 'Web file download timed out'],
    ['ETIMEDOUT', 'ECONNREFUSED', 'Web file download failed (ECONNREFUSED)'],
  ] as const) {
    const io: PublicWebNetwork = {
      resolve: async () => [ipv4, ipv6],
      async connect(_url, address) {
        throw connectionError(address === ipv4 ? first : last);
      },
    };
    await assert.rejects(
      requestPublicWeb({ ...options, io }, async () => {}),
      { message },
    );
  }
});

test('public web stops fallback on caller cancellation', async () => {
  const controller = new AbortController();
  const started = Promise.withResolvers<void>();
  const connect = test.mock.fn(
    async (
      _url: URL,
      _address: string,
      { signal }: { signal: AbortSignal },
    ) => {
      started.resolve();
      return waitForAbort(signal);
    },
  );
  const io: PublicWebNetwork = { connect, resolve: async () => [ipv4, ipv6] };
  const request = requestPublicWeb(
    { ...options, io, parentSignal: controller.signal },
    async () => {},
  );
  await started.promise;
  const reason = new Error('Cancelled');
  controller.abort(reason);
  await assert.rejects(request, (error) => error === reason);
  assert.equal(connect.mock.callCount(), 1);
});

test('public web stops fallback at the overall request deadline', async () => {
  const connect = test.mock.fn<PublicWebNetwork['connect']>(
    async (_url, address, { signal }) => {
      if (address === ipv4) throw connectionError('ECONNREFUSED');
      return waitForAbort(signal);
    },
  );
  const io: PublicWebNetwork = {
    connect,
    resolve: async () => [ipv4, ipv6, otherIpv6],
  };
  await assert.rejects(
    requestPublicWeb(
      { ...options, io, connectTimeoutMs: 5_000, timeoutMs: 20 },
      async () => {},
    ),
    { message: 'Web file download timed out' },
  );
  assert.deepEqual(
    connect.mock.calls.map(({ arguments: [, address] }) => address),
    [ipv4, ipv6],
  );
});

test('public web retries every address in later rounds after all fail', async () => {
  const attempted: string[] = [];
  const io: PublicWebNetwork = {
    resolve: async () => [ipv6, ipv4],
    async connect(_url, address) {
      attempted.push(address);
      if (attempted.length <= 3) throw connectionError('ETIMEDOUT');
      return response();
    },
  };
  assert.equal(
    await requestPublicWeb({ ...options, io }, async (_, __, status) => status),
    200,
  );
  assert.deepEqual(attempted, [ipv6, ipv4, ipv6, ipv4]);
});

test('public web gives up after three rounds of failed connections', async () => {
  const connect = test.mock.fn<PublicWebNetwork['connect']>(async () => {
    throw connectionError('ECONNREFUSED');
  });
  const io: PublicWebNetwork = { connect, resolve: async () => [ipv4, ipv6] };
  await assert.rejects(
    requestPublicWeb({ ...options, io }, async () => {}),
    {
      message: 'Web file download failed (ECONNREFUSED)',
    },
  );
  assert.equal(connect.mock.callCount(), 6);
});
