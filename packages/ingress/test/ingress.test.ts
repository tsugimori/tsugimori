import type {
  IngressConfig,
  IngressProvider,
  IngressProviderContext,
} from '@tsugimori/plugin-sdk';
import type { TestContext } from 'node:test';

import {
  ingressIdentityHeader,
  IngressProviderError,
} from '@tsugimori/plugin-sdk';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, IncomingMessage, request } from 'node:http';
import { Socket } from 'node:net';
import { Readable } from 'node:stream';
import { test } from 'node:test';

import { Publications } from '../src/index.ts';

async function listen(t: TestContext, server = createServer()) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  if (server.listenerCount('request') || server.listenerCount('upgrade'))
    t.after(() => {
      server.close();
      server.closeAllConnections();
    });
  else await new Promise<void>((resolve) => server.close(() => resolve()));
  return address.port;
}

async function fetchOrigin(url: string, init: RequestInit = {}) {
  return new Promise<Response>((resolve, reject) => {
    const req = request(
      url,
      { headers: Object.fromEntries(new Headers(init.headers)) },
      (res) =>
        resolve(
          new Response(Readable.toWeb(res) as ReadableStream, {
            headers: Object.entries(res.headers).flatMap(([name, value]) =>
              (Array.isArray(value) ? value : [value]).flatMap((item) =>
                item === undefined ? [] : [[name, item] as [string, string]],
              ),
            ),
            status: res.statusCode,
          }),
        ),
    );
    req.on('error', reject);
    req.end();
  });
}

function provider(log: string[] = []): IngressProvider {
  return {
    id: 'test',
    audiences: () => ['public', 'link', 'restricted'],
    async start() {
      log.push('start');
    },
    async stop() {
      log.push('stop');
    },
    async ensure({ hostname, name }) {
      log.push('ensure ' + name);
      return { url: 'https://' + hostname };
    },
    async remove({ name }) {
      log.push('remove ' + name);
    },
    async verify(req) {
      const email = req.headers['x-fixture-user'];
      if (typeof email === 'string') return { email };
    },
    async checks() {
      return [];
    },
    setupSteps: [],
  };
}

async function fixture(
  t: TestContext,
  config: IngressConfig,
  backend = provider(),
) {
  const router = await listen(t);
  const signal = new AbortController().signal;
  const ctx: IngressProviderContext = {
    config,
    signal,
    listen: '127.0.0.1:' + router,
    workspace: '/unused',
    credential: () => undefined,
    runCommand: async () => assert.fail('Unexpected command'),
    fetch: async () => assert.fail('Unexpected network request'),
  };
  const service = new Publications();
  t.after(() => service.stop());
  await service.configure(ctx, backend, 'en');
  return { service, signal, ctx, router };
}

test('localizes publication and provider check fallbacks in en and zh-TW', async (t) => {
  const f = await fixture(
    t,
    {
      provider: 'test',
      endpoints: { custom: { hostname: 'custom.example.test' } },
    },
    {
      ...provider(),
      async checks() {
        throw new Error('internal detail');
      },
    },
  );
  assert.deepEqual(await f.service.providerChecks(), [
    {
      id: 'ingress-provider',
      title: 'Ingress provider',
      status: 'fail',
      detail: 'Ingress provider checks failed.',
      localized: {
        'zh-TW': { title: '入口服務', detail: '入口服務檢查失敗。' },
      },
    },
  ]);
  const custom = f.service.checks().find(({ id }) => id === 'ingress-custom');
  assert.equal(custom?.detail, 'Configured.');
  assert.deepEqual(custom?.localized, {
    'zh-TW': { title: 'custom', detail: '已設定。' },
  });
});

test('refuses unconfigured and unenforceable endpoints', async (t) => {
  const backend = {
    ...provider(),
    audiences: () => ['public', 'link'] as const,
  };
  const f = await fixture(
    t,
    {
      provider: 'test',
      endpoints: {
        empty: { hostname: 'empty.example.test', allow: [] },
        web: { hostname: 'web.example.test' },
      },
    },
    backend,
  );
  for (const [name, audience, reasonCode] of [
    ['webhooks', 'public', 'not_configured'],
    ['empty', 'public', 'empty_allow'],
    ['web', 'restricted', 'owner_missing'],
  ] as const) {
    assert.equal(
      await f.service.publish({
        name,
        audience,
        port: 12345,
        signal: f.signal,
      }),
      undefined,
    );
    assert.equal(
      f.service.status().find((item) => item.name === name)?.reasonCode,
      reasonCode,
    );
  }
  await f.service.configure(
    { ...f.ctx, config: { ...f.ctx.config, owner: { sub: 'owner' } } },
    backend,
    'en',
  );
  assert.equal(
    f.service.status().find(({ name }) => name === 'web')?.reasonCode,
    'audience_unsupported',
  );
});

test('routes by Host, verifies allow lists and signs the identity per publication', async (t) => {
  const port = await listen(
    t,
    createServer((req, res) => {
      res.end(
        JSON.stringify({
          host: req.headers.host,
          origin: req.headers.origin,
          proto: req.headers['x-forwarded-proto'],
          identity: web?.identity(req),
          signed: req.headers[ingressIdentityHeader],
          nominated: req.headers['x-hop'],
        }),
      );
    }),
  );
  const f = await fixture(t, {
    provider: 'test',
    owner: { email: 'owner@example.test' },
    endpoints: {
      web: {
        hostname: 'web.example.test',
        allow: ['owner', 'viewer@example.test'],
      },
      webhooks: { hostname: 'hooks.example.test' },
    },
  });
  const web = await f.service.publish({
    name: 'web',
    port,
    audience: 'restricted',
    signal: f.signal,
  });
  await f.service.publish({
    name: 'webhooks',
    port,
    audience: 'public',
    signal: f.signal,
  });
  assert.ok(web);
  const origin = `http://127.0.0.1:${f.router}`;
  const access = (host: string, email?: string) =>
    fetchOrigin(origin, {
      headers: {
        host,
        origin: 'https://' + host,
        connection: 'x-hop',
        'x-hop': 'strip',
        [ingressIdentityHeader]: 'forged',
        ...(email ? { 'x-fixture-user': email } : {}),
      },
    });
  assert.equal((await access('unknown.example.test')).status, 404);
  assert.equal((await access('web.example.test')).status, 403);
  const denied = await access('web.example.test', 'stranger@example.test');
  assert.equal(denied.status, 403);
  assert.equal(await denied.text(), '');
  const owner = await (
    await access('web.example.test', 'OWNER@example.test')
  ).json();
  assert.deepEqual(owner.identity, { id: 'owner', kind: 'owner' });
  assert.equal(owner.host, 'web.example.test');
  assert.equal(owner.origin, 'https://web.example.test');
  assert.equal(owner.proto, 'https');
  assert.equal(owner.nominated, undefined);
  assert.ok(owner.signed && owner.signed !== 'forged');
  const viewer = await (
    await access('web.example.test', 'viewer@example.test')
  ).json();
  assert.deepEqual(viewer.identity, {
    id: 'viewer@example.test',
    kind: 'email',
  });
  const publicRequest = await (await access('hooks.example.test')).json();
  assert.equal(publicRequest.signed, undefined);
  assert.equal(publicRequest.identity, undefined);
  const fake = new IncomingMessage(new Socket());
  fake.headers[ingressIdentityHeader] = owner.signed + 'a';
  assert.equal(web.identity(fake), undefined);
});

test('link token is redeemed once, stays out of status and authorizes HTTP and WebSockets', async (t) => {
  const server = createServer((req, res) => {
    assert.ok(!req.headers.cookie?.includes('__Host-tsugimori-preview'));
    res.end('upstream');
  });
  const seen = Promise.withResolvers<string[]>();
  server.on('upgrade', (req, socket, head) => {
    seen.resolve([req.headers.host!, req.headers.origin!]);
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n',
    );
    if (head.length) socket.write(head);
    socket.on('data', (data) => socket.write(data));
    socket.on('end', () => socket.end());
  });
  const port = await listen(t, server);
  const hostname = 'preview.example.test';
  const f = await fixture(t, {
    provider: 'test',
    endpoints: { page: { hostname } },
  });
  const link = await f.service.publish({
    name: 'page',
    port,
    audience: 'link',
    signal: f.signal,
    until: new Date(Date.now() + 60_000),
  });
  assert.ok(link);
  const origin = `http://127.0.0.1:${f.router}`;
  const token = new URL(link.url);
  const path = token.pathname + token.search;
  assert.ok(token.searchParams.has('token'));
  assert.equal(
    f.service.status().find(({ name }) => name === 'page')?.url,
    'https://' + hostname,
  );
  const redeem = await fetchOrigin(origin + path, {
    headers: { host: hostname },
    redirect: 'manual',
  });
  assert.equal(redeem.status, 303);
  assert.equal(redeem.headers.get('location'), '/');
  const cookieHeader = redeem.headers.get('set-cookie')!;
  assert.match(cookieHeader, /Secure; HttpOnly; SameSite=Lax; Path=\//);
  assert.doesNotMatch(cookieHeader, /Domain=/i);
  const cookie = cookieHeader.split(';')[0]!;
  assert.equal(
    (await fetchOrigin(origin + path, { headers: { host: hostname } })).status,
    403,
  );
  assert.equal(
    (await fetchOrigin(origin, { headers: { host: hostname } })).status,
    403,
  );
  assert.equal(
    await (
      await fetchOrigin(origin, { headers: { host: hostname, cookie } })
    ).text(),
    'upstream',
  );
  const upgraded = Promise.withResolvers<void>();
  const upgrade = request({
    hostname: '127.0.0.1',
    port: f.router,
    headers: {
      host: hostname,
      origin: 'https://' + hostname,
      cookie,
      connection: 'Upgrade',
      upgrade: 'websocket',
    },
  });
  upgrade.once('upgrade', (_req, socket) => {
    socket.once('data', (data) => {
      assert.equal(data.toString(), 'echo');
      socket.destroy();
      upgraded.resolve();
    });
    socket.write('echo');
  });
  upgrade.on('error', upgraded.reject);
  upgrade.end();
  await upgraded.promise;
  assert.deepEqual(await seen.promise, [hostname, 'https://' + hostname]);
});

test('provider switch closes publications before starting the new provider', async (t) => {
  const log: string[] = [];
  const f = await fixture(
    t,
    {
      provider: 'test',
      endpoints: { webhooks: { hostname: 'hooks.example.test' } },
    },
    provider(log),
  );
  const handle = await f.service.publish({
    name: 'webhooks',
    audience: 'public',
    signal: f.signal,
    port: 8789,
  });
  await f.service.configure(
    { ...f.ctx, config: { ...f.ctx.config, provider: 'other' } },
    { ...provider(log), id: 'other' },
    'en',
  );
  assert.equal(handle?.closed.aborted, true);
  assert.deepEqual(log, [
    'start',
    'ensure webhooks',
    'remove webhooks',
    'stop',
    'start',
    'ensure webhooks',
  ]);
});

test('stopping keeps remote publications, even when publishers close afterwards', async (t) => {
  const log: string[] = [];
  const f = await fixture(
    t,
    {
      provider: 'test',
      owner: { email: 'owner@example.test' },
      endpoints: { web: { hostname: 'web.example.test' } },
    },
    provider(log),
  );
  const handle = await f.service.publish({
    name: 'web',
    audience: 'restricted',
    signal: f.signal,
    port: 8789,
  });
  await f.service.stop();
  // The admin server closes its publication after ingress stopped.
  await handle?.close();
  assert.equal(handle?.closed.aborted, true);
  assert.deepEqual(log, ['start', 'ensure web', 'stop']);
});

test('cancelling or unconfiguring a publication removes it remotely', async (t) => {
  const removed: { name: string; unconfigured?: boolean }[] = [];
  const backend: IngressProvider = {
    ...provider(),
    async remove({ name }, options) {
      removed.push({ name, unconfigured: options?.unconfigured });
    },
  };
  const config: IngressConfig = {
    provider: 'test',
    owner: { email: 'owner@example.test' },
    endpoints: {
      web: { hostname: 'web.example.test' },
      custom: { hostname: 'custom.example.test' },
    },
  };
  const f = await fixture(t, config, backend);
  const web = await f.service.publish({
    name: 'web',
    audience: 'restricted',
    signal: f.signal,
    port: 8789,
  });
  await f.service.publish({
    name: 'custom',
    audience: 'restricted',
    signal: f.signal,
    port: 8790,
  });
  await web?.close();
  assert.deepEqual(removed, [{ name: 'web', unconfigured: undefined }]);
  await f.service.configure(
    {
      ...f.ctx,
      config: { ...config, endpoints: { web: config.endpoints!.web! } },
    },
    backend,
    'en',
  );
  assert.deepEqual(removed.at(-1), { name: 'custom', unconfigured: true });
});

test('publication retries back off, honor Retry-After, and reset after success', async (t) => {
  const operations: string[] = [];
  const backend = provider(operations);
  let failure: IngressProviderError | undefined = new IngressProviderError(
    'cloudflare_api',
    'Cloudflare API error 10429: Rate limited.',
    undefined,
    { apiCode: 10429, retryAfterMs: 45_000 },
  );
  const ensure = backend.ensure;
  backend.ensure = async (endpoint) => {
    if (!failure) return ensure(endpoint);
    operations.push('failure ' + endpoint.name);
    throw failure;
  };
  const f = await fixture(
    t,
    {
      provider: 'test',
      endpoints: { webhooks: { hostname: 'hooks.example.test' } },
    },
    backend,
  );
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
  const publish = () =>
    f.service.publish({
      name: 'webhooks',
      audience: 'public',
      signal: f.signal,
      port: 8789,
    });
  const retryAt = () =>
    f.service.status().find(({ name }) => name === 'webhooks')?.retryAt;
  assert.equal(await publish(), undefined);
  assert.equal(retryAt(), 45_000);
  t.mock.timers.tick(44_999);
  await f.service.check();
  assert.equal(operations.length, 2);
  t.mock.timers.tick(1);
  await f.service.check();
  assert.equal(retryAt(), 105_000);
  for (const delay of [
    120_000, 240_000, 480_000, 960_000, 1_800_000, 1_800_000,
  ]) {
    t.mock.timers.tick(retryAt()! - Date.now());
    await f.service.check();
    assert.equal(retryAt(), Date.now() + delay);
  }
  const previous = operations.length;
  failure = undefined;
  await f.service.check(true);
  assert.deepEqual(operations.slice(previous), ['ensure webhooks']);
  assert.equal(retryAt(), undefined);
  assert.ok(await publish());
  failure = new IngressProviderError('cloudflare_api', 'Cloudflare API error');
  await f.service.check(true);
  assert.equal(retryAt(), Date.now() + 30_000);
  assert.ok(!operations.includes('remove webhooks'));
});

test('unexpected provider errors reach the plugin error log', async (t) => {
  const backend = provider();
  const failure = new Error('fetch failed', {
    cause: new Error('getaddrinfo ENOTFOUND api.example.test'),
  });
  backend.ensure = async () => {
    throw failure;
  };
  const f = await fixture(
    t,
    {
      provider: 'test',
      endpoints: { webhooks: { hostname: 'hooks.example.test' } },
    },
    backend,
  );
  const logged: [string, unknown][] = [];
  f.ctx.logError = (event, error) => logged.push([event, error]);
  assert.equal(
    await f.service.publish({
      name: 'webhooks',
      audience: 'public',
      signal: f.signal,
      port: 8789,
    }),
    undefined,
  );
  assert.equal(
    f.service.status().find(({ name }) => name === 'webhooks')?.reasonCode,
    'ensure_failed',
  );
  assert.deepEqual(logged, [['ingress.ensure_failed', failure]]);
});

test('a request the router cannot forward returns 502 and logs why', async (t) => {
  const f = await fixture(t, {
    provider: 'test',
    endpoints: { webhooks: { hostname: 'hooks.example.test' } },
  });
  const logged: [string, unknown][] = [];
  f.ctx.logError = (event, error) => logged.push([event, error]);
  const closedPort = await listen(t, createServer());
  await f.service.publish({
    name: 'webhooks',
    port: closedPort,
    audience: 'public',
    signal: f.signal,
  });
  const response = await fetchOrigin(`http://127.0.0.1:${f.router}`, {
    headers: { host: 'hooks.example.test' },
  });
  assert.equal(response.status, 502);
  assert.deepEqual(
    logged.map(([event, error]) => [
      event,
      error instanceof Error && 'code' in error ? error.code : error,
    ]),
    [['ingress.upstream_failed', 'ECONNREFUSED']],
  );
});
