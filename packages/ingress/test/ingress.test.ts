import type {
  IngressConfig,
  IngressProvider,
  IngressProviderContext,
} from '@tsugimori/plugin-sdk';
import type { TestContext } from 'node:test';

import { ingressIdentityHeader } from '@tsugimori/plugin-sdk';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, IncomingMessage, request } from 'node:http';
import { Socket } from 'node:net';
import { Readable } from 'node:stream';
import { test } from 'node:test';

import { reverseProxyProvider } from '../../../plugins/ingress-reverse-proxy/src/index.ts';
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

test('reverse proxy publishes restricted endpoints only with a configured identity header', async (t) => {
  const port = await listen(
    t,
    createServer((req, res) => {
      res.end(JSON.stringify({ email: req.headers['x-auth-request-email'] }));
    }),
  );
  const backend = reverseProxyProvider();
  const f = await fixture(
    t,
    {
      provider: 'reverse-proxy',
      owner: { email: 'owner@example.test' },
      endpoints: { web: { hostname: 'web.example.test' } },
    },
    backend,
  );
  assert.equal(
    await f.service.publish({
      name: 'web',
      port,
      audience: 'restricted',
      signal: f.signal,
    }),
    undefined,
  );
  assert.equal(
    f.service.status().find(({ name }) => name === 'web')?.reasonCode,
    'audience_unsupported',
  );
  assert.match(
    f.service.status().find(({ name }) => name === 'preview')?.reason ?? '',
    /hostname pattern/,
  );
  const headers = {
    host: 'web.example.test',
    'x-auth-request-email': 'owner@example.test',
  };
  const url = `http://127.0.0.1:${f.router}`;
  assert.equal((await fetchOrigin(url, { headers })).status, 404);
  await f.service.configure(
    {
      ...f.ctx,
      config: {
        ...f.ctx.config,
        'reverse-proxy': {
          restricted: { identityHeader: 'X-Auth-Request-Email' },
        },
      },
    },
    backend,
    'en',
  );
  assert.equal(
    (
      await fetchOrigin(url, {
        headers: { ...headers, 'x-auth-request-email': 'other@example.test' },
      })
    ).status,
    403,
  );
  assert.equal(
    (await fetchOrigin(url, { headers: { host: headers.host } })).status,
    403,
  );
  const allowed = await fetchOrigin(url, { headers });
  assert.equal(allowed.status, 200);
  assert.deepEqual(await allowed.json(), {});
});
