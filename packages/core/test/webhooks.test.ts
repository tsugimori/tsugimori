import type {
  MediaHost,
  OutboundMessage,
  PlatformFactory,
  PluginDefinition,
} from '@tsugimori/plugin-sdk';
import type { TestContext } from 'node:test';

import { loadConfig, loadSettings, updateSettings } from '@tsugimori/config';
import { namedCredentialStore } from '@tsugimori/plugin-sdk';
import { HostedMedia } from '@tsugimori/plugin-sdk/hosted-media';
import { SqliteStore } from '@tsugimori/storage-sqlite';
import assert from 'node:assert/strict';
import { randomInt } from 'node:crypto';
import { mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import type { Logger } from '../src/hooks.ts';

import cloudflare from '../../../plugins/tunnel-cloudflare/src/index.ts';
import { Gateway, PluginRegistry } from '../src/index.ts';
import { GuidedSetup } from '../src/setup.ts';
import { probePath, WebhookListener } from '../src/webhook-listener.ts';
import { Webhooks } from '../src/webhooks.ts';

// The gateway binds these addresses itself, so the test closes the port again
// before it is used. A port from the ephemeral range (Linux 32768–60999,
// macOS and Windows 49152–65535) can be taken meanwhile by any outgoing
// loopback connection or port-0 listener on a busy host, so pick one below it.
// A port is handed out once per file, so two addresses of a test never match.
const testPorts = { first: 20_000, last: 32_767 };
const handedOut = new Set<number>();

async function freeAddress() {
  for (let attempt = 0; attempt < 100; attempt++) {
    const port =
      testPorts.first + randomInt(testPorts.last - testPorts.first + 1);
    if (handedOut.has(port)) continue;
    const server = createServer();
    const bound = await new Promise<boolean>((resolve) => {
      server.once('error', () => resolve(false));
      server.listen(port, '127.0.0.1', () => resolve(true));
    });
    if (!bound) continue;
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    handedOut.add(port);
    return '127.0.0.1:' + port;
  }
  throw new Error('No free test port below the ephemeral range');
}

const publicUrl = 'https://hooks.example.com';
const fixtureIngress: PluginDefinition = {
  name: 'fixture-ingress',
  ingressProviders: [
    {
      id: 'cloudflare',
      audiences: () => ['public'],
      async start() {},
      async stop() {},
      async checks() {
        return [];
      },
      async ensure({ hostname }) {
        assert.ok(hostname);
        return { url: 'https://' + hostname };
      },
      async remove() {},
      setupSteps: [
        { id: 'test', title: 'Configure ingress', asks: [], run() {} },
      ],
    },
  ],
};

function ingressConfig(listen: string, webhookListen: string) {
  return {
    provider: 'cloudflare',
    listen,
    webhookListen,
    endpoints: { webhooks: { hostname: new URL(publicUrl).hostname } },
  };
}

function forward(
  address: string,
  input: Parameters<typeof fetch>[0],
  init?: RequestInit,
) {
  const url = new URL(String(input));
  return new Promise<Response>((resolve, reject) => {
    const req = request(
      'http://' + address + url.pathname + url.search,
      {
        method: init?.method,
        signal: init?.signal ?? undefined,
        headers: { connection: 'close', host: url.host },
      },
      (res) => {
        const headers = Object.entries(res.headers).flatMap(([name, value]) =>
          (Array.isArray(value) ? value : [value]).flatMap((item) =>
            item === undefined ? [] : [[name, item] as [string, string]],
          ),
        );
        if (init?.method === 'HEAD') res.resume();
        resolve(
          new Response(
            init?.method === 'HEAD'
              ? null
              : (Readable.toWeb(res) as ReadableStream),
            { status: res.statusCode, headers },
          ),
        );
      },
    );
    req.on('error', reject);
    req.end();
  });
}

test('webhook listener starts lazily, routes exact paths, and closes when idle', async (t) => {
  const listen = await freeAddress();
  const listener = new WebhookListener();
  t.after(() => listener.stop());
  await listener.configure(listen);
  assert.equal(listener.isListening(), false);
  const signal = new AbortController().signal;
  const route: Parameters<WebhookListener['register']>[1] = (_req, res) => {
    res.writeHead(200).end('route');
  };
  const first = await listener.register('/example/one/', route, signal);
  await assert.rejects(
    listener.register('/example/one', route, signal),
    /already registered/,
  );
  const second = await listener.register('/example/two/', route, signal);
  const request = (path: string) => fetch('http://' + listen + path);
  for (const path of ['/example/one', '/example/one/?q=1', '/example/two/']) {
    const response = await request(path);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'route');
  }
  for (const path of [
    '/example/one/other',
    '/unknown',
    probePath + 'not-pending',
  ]) {
    const response = await request(path);
    assert.equal(response.status, 404);
    assert.equal(await response.text(), '');
  }
  await first();
  await first();
  assert.equal((await request('/example/one')).status, 404);
  assert.equal(listener.isListening(), true);
  await second();
  assert.equal(listener.isListening(), false);
});

test('ingress probes require the pending nonce, classify failures, and release the listener', async (t) => {
  const listen = await freeAddress();
  const registry = new PluginRegistry([fixtureIngress]);
  let response: typeof fetch = async () => new Response('other body');
  let timeout = new AbortController().signal;
  const logs: string[] = [];
  const router = await freeAddress();
  const workspace = await workspaceWith(t, {
    ingress: ingressConfig(router, listen),
  });
  const ingress = new Webhooks({
    registry,
    workspace,
    timeout: () => timeout,
    fetch: (...args) => response(...args),
    log: ({ event }) => logs.push(event),
  });
  t.after(() => ingress.stop());
  await ingress.configure(await loadConfig(workspace, registry));
  assert.equal(ingress.status().state, 'checking');
  assert.equal((await ingress.check()).reasonCode, 'wrong_target');
  for (const status of [404, 302]) {
    response = async (_url, init) => {
      assert.equal(init?.redirect, 'manual');
      return new Response('wrong', { status });
    };
    assert.match(
      (await ingress.check()).reason ?? '',
      new RegExp('HTTP ' + status),
    );
  }
  response = async () => {
    throw new Error('connect failed');
  };
  assert.equal((await ingress.check()).reasonCode, 'unreachable');
  const timedOut = new AbortController();
  timeout = timedOut.signal;
  response = async () => {
    timedOut.abort(new DOMException('Timed out', 'TimeoutError'));
    return new Promise<Response>(() => {});
  };
  assert.match((await ingress.check()).reason ?? '', /timeout/);
  timeout = new AbortController().signal;
  let publicProbe = '';
  response = async (input, init) => {
    publicProbe = String(input);
    const nonce = new URL(publicProbe).pathname.split('/').at(-1)!;
    assert.equal(Buffer.from(nonce, 'base64url').length, 32);
    const result = await forward(router, input, init);
    assert.equal(result.headers.get('content-type'), 'text/plain');
    assert.equal((await forward(router, input, init)).status, 404);
    return result;
  };
  assert.equal((await ingress.check(true)).state, 'ok');
  assert.equal(logs.at(-1), 'ingress.webhook_probe_ok');
  assert.equal(ingress.url('/example/one/'), undefined);
  const release = await ingress.register(
    '/example/one/',
    (_req, res) => res.end(),
    new AbortController().signal,
  );
  assert.equal(ingress.url('/example/one/'), publicUrl + '/example/one/');
  assert.equal((await forward(router, publicProbe)).status, 404);
  await release();
  await ingress.stop();
  await assert.rejects(fetch('http://' + listen + probePath + 'closed'));
});

test('a config reload read before a verified ingress save does not undo it', async (t) => {
  const listen = await freeAddress();
  const router = await freeAddress();
  const registry = new PluginRegistry([fixtureIngress]);
  const withoutHostname = {
    provider: 'cloudflare',
    listen: router,
    webhookListen: listen,
  };
  const workspace = await workspaceWith(t, { ingress: withoutHostname });
  const ingress = new Webhooks({
    registry,
    workspace,
    fetch: (input, init) => forward(router, input, init),
  });
  t.after(() => ingress.stop());
  const stale = await loadConfig(workspace, registry);
  await ingress.configure(stale);
  assert.equal(ingress.status().state, 'unconfigured');
  // A reload notes the saves before it reads the file, then setup saves the
  // verified hostname before the reload applies what it read.
  const verifiedSaves = ingress.verifiedSaves;
  const candidate = ingressConfig(router, listen);
  await ingress.verifySetup(candidate, stale, new AbortController().signal, {
    webhookOnly: true,
    save: (verified) =>
      updateSettings(workspace, registry, (current) => {
        current.ingress = verified;
      }),
  });
  assert.equal(ingress.status().state, 'ok');
  await ingress.configure(stale, true, verifiedSaves);
  assert.equal(ingress.status().state, 'ok');
  // The reload the save triggers reads the saved hostname and keeps the probe.
  await ingress.configure(
    await loadConfig(workspace, registry),
    true,
    ingress.verifiedSaves,
  );
  assert.equal(ingress.status().state, 'ok');
  // Without a save in between, a reload applies what it read, such as a
  // hostname removed by hand.
  await updateSettings(workspace, registry, (current) => {
    current.ingress = withoutHostname;
  });
  await ingress.configure(
    await loadConfig(workspace, registry),
    true,
    ingress.verifiedSaves,
  );
  assert.equal(ingress.status().state, 'unconfigured');
});

test('the overview reports when the provider checks were last refreshed', async (t) => {
  const listen = await freeAddress();
  const router = await freeAddress();
  const registry = new PluginRegistry([fixtureIngress]);
  const workspace = await workspaceWith(t, {
    ingress: ingressConfig(router, listen),
  });
  let now = Date.UTC(2026, 11, 10, 7);
  const ingress = new Webhooks({
    registry,
    workspace,
    now: () => now,
    fetch: (input, init) => forward(router, input, init),
  });
  t.after(() => ingress.stop());
  assert.equal(ingress.overview().checksAt, undefined);
  await ingress.configure(await loadConfig(workspace, registry));
  await ingress.ingressChecks();
  assert.deepEqual(ingress.overview().checks, []);
  assert.equal(ingress.overview().checksAt, '2026-12-10T07:00:00.000Z');
  now += 60_000;
  await ingress.ingressChecks();
  assert.equal(ingress.overview().checksAt, '2026-12-10T07:01:00.000Z');
});

test('pending probe nonces expire after 60 seconds and the listener caps concurrent probes', async (t) => {
  const listen = await freeAddress();
  let now = 0;
  const listener = new WebhookListener({ now: () => now });
  t.after(() => listener.stop());
  await listener.configure(listen);
  const ready = Promise.withResolvers<void>();
  const request = Promise.withResolvers<void>();
  const signal = new AbortController().signal;
  let requests = 0;
  const fake: typeof fetch = async (input, init) => {
    if (++requests === 4) ready.resolve();
    await request.promise;
    return forward(listen, input, init);
  };
  const probes = Array.from({ length: 4 }, () =>
    listener.probe(publicUrl, fake, signal),
  );
  await ready.promise;
  await assert.rejects(
    listener.probe(publicUrl, fake, signal),
    /another probe/,
  );
  now = 60_000;
  request.resolve();
  for (const result of await Promise.all(probes))
    assert.deepEqual(result, { ok: false, status: 404 });
  assert.equal(listener.isListening(), false);
});

async function workspaceWith(t: TestContext, config: object) {
  const workspace = await mkdtemp(join(tmpdir(), 'tsugimori-webhooks-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  await writeFile(join(workspace, 'tsugimori.json'), JSON.stringify(config));
  return workspace;
}

test('gateway starts without an ingress provider and reports ingress as unconfigured', async (t) => {
  const listen = await freeAddress();
  const workspace = await workspaceWith(t, {
    ingress: { listen, webhookListen: listen },
  });
  const store = new SqliteStore(':memory:');
  const gateway = new Gateway({
    registry: new PluginRegistry([fixtureIngress]),
    store,
    workspace,
    log: () => {},
    setup: { fetch: async () => assert.fail('Unexpected webhook probe') },
  });
  t.after(async () => {
    await gateway.stop();
    store.close();
  });
  await gateway.start();
  const { publications, probe } = gateway.admin.overview(Date.now()).ingress;
  assert.equal(probe.state, 'unconfigured');
  assert.equal(
    publications.find(({ name }) => name === 'webhooks')?.state,
    'unconfigured',
  );
  await assert.rejects(fetch('http://' + listen + probePath + 'unconfigured'));
});

test('owner ingress setup and LINE prompt require a successful public probe', async (t) => {
  const listen = await freeAddress();
  const router = await freeAddress();
  const workspace = await workspaceWith(t, {
    locale: 'zh-TW',
    owner: { 'chat-main': 'owner' },
    ingress: { listen: router, webhookListen: listen },
    platforms: [{ id: 'chat-main', kind: 'chat' }],
  });
  const store = new SqliteStore(':memory:');
  const sent: (OutboundMessage & { id: string })[] = [];
  const started =
    Promise.withResolvers<
      Parameters<Awaited<ReturnType<PlatformFactory>>['start']>[0]
    >();
  const makeLine: PlatformFactory = ({ id }) => ({
    id,
    kind: 'line',
    capabilities: {},
    async start() {},
    async stop() {},
    async send() {
      assert.fail('Unexpected LINE send');
    },
  });
  makeLine.requires = ['webhook'];
  const registry = new PluginRegistry([
    fixtureIngress,
    {
      name: 'chat',
      adapters: {
        chat: ({ id }) => ({
          id,
          kind: 'chat',
          capabilities: { inlineButtons: true },
          async respondToApproval() {},
          async start(ctx) {
            started.resolve(ctx);
          },
          async stop() {},
          async send(outbound) {
            const id = String(sent.length + 1);
            sent.push({ ...outbound, id });
            return { messageId: id };
          },
        }),
      },
    },
    {
      name: 'line',
      adapters: { line: makeLine },
      setupSteps: [
        { id: 'channel', title: 'Configure LINE', asks: [], run() {} },
      ],
    },
  ]);
  let routed = false;
  const gateway = new Gateway({
    registry,
    store,
    workspace,
    log: () => {},
    setup: {
      runCommand: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      fetch: (url, init) =>
        routed
          ? forward(router, url, init)
          : Promise.resolve(new Response(null, { status: 404 })),
    },
  });
  t.after(async () => {
    await gateway.stop();
    store.close();
  });
  await gateway.start();
  const { emit } = await started.promise;
  let id = 0;
  const receive = (text: string, replyTo?: string, userId = 'owner') =>
    emit({
      type: 'message',
      userId,
      chatId: 'owner',
      chatKind: 'dm',
      messageId: 'in-' + ++id,
      text,
      replyTo: replyTo ? { id: replyTo } : undefined,
    });
  await receive('/setup add ingress cloudflare', undefined, 'other');
  assert.equal(sent.length, 0);
  await receive('/webhook');
  assert.equal(sent.length, 0);
  await receive('/setup login ingress');
  assert.match(sent.at(-1)?.text ?? '', /尚未設定入口.*\/setup add ingress/);
  await receive('/ingress setup');
  assert.match(sent.at(-1)?.text ?? '', /設定入口請用.*\/setup add ingress/);
  await receive('/setup add ingress');
  assert.ok(
    sent
      .at(-1)
      ?.buttons?.flat()
      .some(({ label }) => label === 'Cloudflare Tunnel'),
  );
  const find = async (predicate: (value: (typeof sent)[number]) => boolean) => {
    const signal = AbortSignal.timeout(3000);
    for (;;) {
      const value = sent.find(predicate);
      if (value) return value;
      await delay(5, undefined, { signal });
    }
  };
  await receive('/setup add ingress cloudflare');
  await find(({ text }) => text.includes('入口服務已設定'));
  const key = JSON.stringify(['add', 'platform', 'line-new']);
  const setup = async () => {
    const previous = sent.length;
    await receive('/setup add platform line --id line-new');
    const prompt = await find(
      ({ id, text }) =>
        Number(id) > previous && text.includes('公開的 Webhook 網域名稱'),
    );
    await receive(new URL(publicUrl).hostname, prompt.id);
  };
  await setup();
  await find(({ text }) => text.includes('HTTP 404'));
  assert.equal(
    (await loadSettings(workspace, registry)).ingress?.endpoints,
    undefined,
  );
  assert.equal(store.getSetupRun(key), undefined);
  routed = true;
  await setup();
  const attached = await find(({ text }) => text.includes('已接上'));
  assert.equal(attached.format, 'markdown');
  assert.match(attached.text, /^`line-new` 已接上。/);
  assert.equal(
    (await loadSettings(workspace, registry)).ingress?.endpoints?.webhooks
      ?.hostname,
    new URL(publicUrl).hostname,
  );
  assert.equal(gateway.admin.overview(Date.now()).ingress.probe.state, 'ok');
  await receive('/ingress check');
  assert.match(sent.at(-1)?.text ?? '', /webhooks.*published/);
  assert.equal(store.getSetupRun(key)?.status, 'complete');
  const before = sent.length;
  await receive('/setup login ingress');
  await find(
    ({ id, text }) =>
      Number(id) > before && text.includes('公開 Webhook 探測通過'),
  );
});

test('Cloudflare setup rotates credentials in place and restores publications after verification fails', async (t) => {
  const router = await freeAddress();
  const listener = await freeAddress();
  const accountId = 'a'.repeat(32);
  const zoneId = 'b'.repeat(32);
  const tunnelId = '12345678-1234-1234-1234-123456789012';
  const account = '/accounts/' + accountId;
  const tunnel = account + '/cfd_tunnel/' + tunnelId;
  const dnsPath = '/zones/' + zoneId + '/dns_records';
  const appsPath = account + '/access/apps';
  const registry = new PluginRegistry([cloudflare()]);
  const workspace = await workspaceWith(t, {
    locale: 'zh-TW',
    ingress: {
      ...ingressConfig(router, listener),
      cloudflare: {
        accountId,
        zoneId,
        tunnelId,
        accessTeam: 'example-team',
        previewDomain: 'previews.example.com',
      },
      owner: { email: 'owner@example.com' },
      endpoints: {
        webhooks: { hostname: new URL(publicUrl).hostname },
        web: { hostname: 'web.example.com' },
        'handoff.control': { hostname: 'control.example.com' },
      },
    },
  });
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  const credentials = namedCredentialStore(workspace, 'ingress', 'cloudflare');
  const tokenName = 'CLOUDFLARE_API_TOKEN';
  const original = 'fixture-original-secret';
  const rotated = 'fixture-replacement-secret';
  const invalid = 'fixture-invalid-secret';
  const limited = 'fixture-rate-limited-secret';
  await credentials.save({ [tokenName]: original });
  const records: Record<string, unknown>[] = [];
  const apps: Record<string, unknown>[] = [];
  let rules: Record<string, unknown>[] = [{ service: 'http_status:404' }];
  const calls: { method: string; path: string; token: string }[] = [];
  const logs: Parameters<Logger>[0][] = [];
  const success = (result: unknown) => Response.json({ success: true, result });
  const apiError = (status: number, code: number, message: string) =>
    Response.json(
      { success: false, errors: [{ code, message }] },
      { status, headers: { 'Retry-After': '90' } },
    );
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.origin === publicUrl) return forward(router, input, init);
    assert.equal(url.hostname, 'api.cloudflare.com');
    const token = new Headers(init?.headers)
      .get('authorization')!
      .slice('Bearer '.length);
    const path = url.pathname.slice('/client/v4'.length);
    const method = init?.method ?? 'GET';
    const body = init?.body && JSON.parse(String(init.body));
    calls.push({ token, path, method });
    if (path === '/user/tokens/verify')
      return token === invalid
        ? apiError(401, 1000, 'Invalid API Token ' + token)
        : success({ status: 'active' });
    if (path === '/zones/' + zoneId) return success({ id: zoneId });
    if (path === account + '/cfd_tunnel') return success([]);
    if (path === tunnel)
      return success({ remote_config: true, status: 'healthy' });
    if (path === tunnel + '/configurations') {
      if (method === 'PUT') {
        if (body.config === false) return apiError(400, 100, 'Invalid config');
        rules = body.config.ingress;
      }
      return success({ config: { ingress: rules } });
    }
    if (path === dnsPath) {
      if (method === 'POST') {
        if (body.type === false) return apiError(400, 100, 'Invalid record');
        const record = {
          ...body,
          id: String(records.length + 1).padStart(32, '0'),
        };
        records.push(record);
        return success(record);
      }
      const hostname = url.searchParams.get('name.exact');
      if (
        token === limited &&
        ['web.example.com', 'control.example.com'].includes(hostname ?? '')
      )
        return apiError(429, 10429, 'Rate limited ' + token);
      return success(records.filter(({ name }) => name === hostname));
    }
    if (path === appsPath) {
      if (method === 'POST') {
        if (body.type === false) return apiError(400, 100, 'Invalid app');
        const app = {
          ...body,
          id:
            'abcd1234-1234-1234-1234-' +
            String(apps.length + 1).padStart(12, '0'),
          aud: 'expected',
        };
        apps.push(app);
        return success(app);
      }
      return success(apps);
    }
    if (method === 'DELETE') return success({});
    assert.fail('Unexpected Cloudflare API path ' + path);
  };
  const log: Logger = (entry) => logs.push(entry);
  const webhooks = new Webhooks({ registry, workspace, fetch, log });
  t.after(() => webhooks.stop());
  await webhooks.configure(await loadConfig(workspace, registry));
  const signal = new AbortController().signal;
  const handles = await Promise.all(
    ['web', 'handoff.control', 'preview.live'].map((name) =>
      webhooks.publications.publish({
        name,
        audience: 'restricted',
        signal,
        port: 8787,
      }),
    ),
  );
  assert.ok(handles.every(Boolean));
  assert.equal((await webhooks.check()).state, 'ok');
  const configured = (await loadSettings(workspace, registry)).ingress;
  const remote = () => structuredClone({ rules, records, apps });
  const published = remote();
  const offset = calls.length;
  const prompts: string[] = [];
  const setup = new GuidedSetup({
    registry,
    workspace,
    store,
    webhooks,
    fetch,
  });
  const run = (token: string) =>
    setup.run(
      { category: 'ingress', kind: 'cloudflare', mode: 'add' },
      {
        signal,
        async show() {},
        async prompt({ text, secret }) {
          assert.equal(secret, true);
          prompts.push(text);
          return token;
        },
      },
    );

  await run(rotated);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0]!, /Access: Service Tokens Read/);
  assert.deepEqual(await credentials.read(), { [tokenName]: rotated });
  assert.deepEqual(
    (await loadSettings(workspace, registry)).ingress,
    configured,
  );
  assert.equal(
    logs.filter(({ event }) => event === 'ingress.publish_ok').length,
    4,
  );

  const invalidOffset = calls.length;
  await assert.rejects(run(invalid), (error: Error) => {
    assert.match(error.message, /1000: Invalid API Token/);
    assert.match(error.message, /API 權杖無效或已撤銷/);
    assert.ok(!error.message.includes(invalid));
    return true;
  });
  assert.deepEqual(calls.slice(invalidOffset), [
    { token: invalid, path: '/user/tokens/verify', method: 'GET' },
  ]);
  assert.deepEqual(await credentials.read(), { [tokenName]: rotated });

  await assert.rejects(run(limited), (error: Error) => {
    assert.match(
      error.message,
      /web · Cloudflare API 錯誤 10429: Rate limited/,
    );
    assert.match(
      error.message,
      /handoff.control · Cloudflare API 錯誤 10429: Rate limited/,
    );
    assert.match(error.message, /已還原先前的入口設定與憑證/);
    assert.ok(!error.message.includes(limited));
    return true;
  });
  assert.deepEqual(await credentials.read(), { [tokenName]: rotated });
  assert.deepEqual(
    (await loadSettings(workspace, registry)).ingress,
    configured,
  );
  assert.equal(webhooks.status().state, 'ok');
  for (const name of ['webhooks', 'web', 'handoff.control', 'preview.live'])
    assert.equal(
      webhooks.publications.status().find((entry) => entry.name === name)
        ?.state,
      'published',
    );
  assert.ok(handles.every((handle) => !handle?.closed.aborted));
  assert.deepEqual(remote(), published);
  assert.ok(!calls.slice(offset).some(({ method }) => method === 'DELETE'));
  const failures = logs.filter(
    ({ event }) => event === 'ingress.publish_failed',
  );
  assert.deepEqual(
    failures.map(({ endpoint, provider, reasonCode, code }) => [
      endpoint,
      provider,
      reasonCode,
      code,
    ]),
    [
      ['web', 'cloudflare', 'cloudflare_api', 10429],
      ['handoff.control', 'cloudflare', 'cloudflare_api', 10429],
    ],
  );
  assert.ok(failures.every(({ error }) => error?.startsWith('Rate limited')));
  for (const token of [original, rotated, invalid, limited])
    assert.ok(!JSON.stringify(logs).includes(token));
});

test('webhook ingress keeps descendant routes scoped to their registered prefix', async (t) => {
  const listen = await freeAddress();
  const listener = new WebhookListener();
  t.after(() => listener.stop());
  await listener.configure(listen);
  const signal = AbortSignal.timeout(5000);
  const release = await listener.register(
    '/line/main/',
    (_req, res) => {
      res.writeHead(200).end('prefix');
    },
    signal,
    { prefix: true },
  );
  await listener.register(
    '/line/main/webhook',
    (_req, res) => {
      res.writeHead(200).end('exact');
    },
    signal,
  );
  const request = (path: string) => fetch('http://' + listen + path);
  assert.equal(
    await (await request('/line/main/media/token')).text(),
    'prefix',
  );
  assert.equal(await (await request('/line/main/webhook')).text(), 'exact');
  assert.equal((await request('/line/main-other/media/token')).status, 404);
  assert.deepEqual(listener.paths(), ['/line/main', '/line/main/webhook']);
  await release();
  assert.equal((await request('/line/main/media/token')).status, 404);
});

test('hosted media enforces TTL, byte and file caps across restarts', async (t) => {
  const listen = await freeAddress();
  const router = await freeAddress();
  const registry = new PluginRegistry([fixtureIngress]);
  const workspace = await workspaceWith(t, {
    ingress: ingressConfig(router, listen),
  });
  const ingress = new Webhooks({
    registry,
    workspace,
    fetch: (url, init) => forward(router, url, init),
  });
  t.after(() => ingress.stop());
  await ingress.configure(await loadConfig(workspace, registry));
  const signal = new AbortController().signal;
  const directory = join(workspace, 'data', 'media', 'one');
  const path = '/media/one/';
  let now = 1000;
  const makeHost = (instancePath = path, storage = directory) =>
    new HostedMedia({
      workspace,
      directory: storage,
      ingress,
      path: instancePath,
      maxBytes: 8,
      maxEntries: 2,
      now: () => now,
    });
  const host = makeHost();
  t.after(() => host.stop());
  await host.start(signal, {});
  await assert.rejects(
    host.publish(Buffer.from('aaa'), { mime: 'image/png' }),
    /Configure the public webhook URL/,
  );
  assert.equal((await ingress.check()).state, 'ok');
  const read = (url: string, method = 'GET') =>
    forward(router, url, { method });
  const publish = (bytes: string, ttlMs = 4000) =>
    host.publish(Buffer.from(bytes), { mime: 'image/png', ttlMs });
  const expired = await publish('abc', 1000);
  assert.equal(expired.expires, 2000);
  const live = await publish('def');
  assert.match(live.url, /\/media\/one\/[A-Za-z0-9_-]{32}$/);
  const [get, head] = await Promise.all([
    read(live.url),
    read(live.url, 'HEAD'),
  ]);
  assert.equal(get.status, 200);
  assert.equal(get.headers.get('content-type'), 'image/png');
  assert.equal(get.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(
    get.headers.get('cache-control'),
    'public, max-age=4, immutable',
  );
  assert.equal(await get.text(), 'def');
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), '3');
  assert.equal(await head.text(), '');
  for (const url of [live.url + '/', live.url + '.json', publicUrl + path])
    assert.equal((await read(url)).status, 404);
  assert.equal((await read(live.url, 'POST')).status, 404);
  const cancelled = new Error('Cancel publish');
  await assert.rejects(
    host.publish(
      Buffer.from('abc'),
      { mime: 'image/png' },
      AbortSignal.abort(cancelled),
    ),
    cancelled,
  );
  await assert.rejects(publish('123456789'), /storage size limit/);
  await assert.rejects(publish('', 0), /TTL/);
  await assert.rejects(
    host.publish(Buffer.from('abc'), { mime: 'image/png\ninvalid' }),
    /MIME type/,
  );

  now = 2000;
  const miss = await read(expired.url);
  assert.equal(miss.status, 404);
  assert.equal(miss.headers.get('cache-control'), 'no-store');
  await host.stop();
  const restarted = makeHost();
  t.after(() => restarted.stop());
  await restarted.start(signal, {});
  assert.equal((await readdir(directory)).length, 2);
  assert.equal(
    (await read(live.url, 'HEAD')).headers.get('cache-control'),
    'public, max-age=3, immutable',
  );
  const jpeg = { mime: 'image/jpeg' };
  const full = await restarted.publish(Buffer.from('123456'), jpeg);
  assert.equal(
    (await read(live.url)).status,
    404,
    'Byte limit evicts the oldest file',
  );
  const [first, second] = await Promise.all([
    restarted.publish(Buffer.from('1'), jpeg),
    restarted.publish(Buffer.from('2'), jpeg),
  ]);
  assert.equal(
    (await read(full.url)).status,
    404,
    'File count limit evicts the oldest file',
  );
  assert.equal(await (await read(first.url)).text(), '1');
  assert.equal(await (await read(second.url)).text(), '2');
  assert.equal((await readdir(directory)).length, 4);
  await first.release();
  await first.release();
  assert.equal((await read(first.url)).status, 404);
  // Forgetting a message removes its files by URL; unknown URLs are skipped.
  const forgotten = await restarted.publish(Buffer.from('3'), jpeg);
  assert.equal(
    await restarted.remove([forgotten.url, first.url, 'not a url']),
    1,
  );
  assert.equal((await read(forgotten.url)).status, 404);
  assert.equal((await readdir(directory)).length, 2);

  const other = makeHost(
    '/media/two/',
    join(workspace, 'data', 'media', 'two'),
  );
  t.after(() => other.stop());
  await other.start(signal, {});
  assert.equal((await read(second.url.replace('/one/', '/two/'))).status, 404);
  const token = new URL(second.url).pathname.split('/').at(-1)!;
  await rm(join(directory, token));
  const outside = join(workspace, 'outside');
  await writeFile(outside, 'private');
  await symlink(outside, join(directory, token));
  assert.equal((await read(second.url)).status, 404);
  const linked = join(workspace, 'linked');
  await symlink(directory, linked);
  await assert.rejects(
    makeHost('/media/linked/', join(linked, 'other')).start(signal, {}),
    /storage operation failed/,
  );
});

test('gateway provisions instance media hosts in each adapter directory', async (t) => {
  const listen = await freeAddress();
  const router = await freeAddress();
  const workspace = await workspaceWith(t, {});
  const config = {
    platforms: [
      { id: 'line-main', kind: 'line' },
      { id: 'example-other', kind: 'example' },
      { id: 'plain-main', kind: 'plain' },
    ],
    ingress: ingressConfig(router, listen),
  };

  const hosts = new Map<string, MediaHost>();
  const make: PlatformFactory = ({ id, kind }, { mediaHost }) => {
    if (kind === 'plain') assert.equal(mediaHost, undefined);
    else {
      assert.ok(mediaHost);
      hosts.set(id, mediaHost);
    }
    return {
      id,
      kind,
      capabilities: {},
      async start() {},
      async stop() {},
      async send() {
        return { messageId: '1' };
      },
    };
  };
  make.requires = ['media-host'];
  const plain: PlatformFactory = (...args) => make(...args);
  const registry = new PluginRegistry([
    fixtureIngress,
    { name: 'fixture', adapters: { line: make, example: make, plain } },
  ]);
  assert.equal(registry.requiresWebhook('example'), true);
  const store = new SqliteStore(':memory:');
  const gateway = new Gateway({
    registry,
    store,
    workspace,
    log: () => {},
    setup: {
      runCommand: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      fetch: (url, init) => forward(router, url, init),
    },
  });
  t.after(async () => {
    await gateway.stop();
    store.close();
  });
  await gateway.start();
  const save = (value: object) =>
    writeFile(join(workspace, 'tsugimori.json'), JSON.stringify(value));
  const until = async (predicate: () => boolean) => {
    const signal = AbortSignal.timeout(4000);
    while (!predicate()) await delay(10, undefined, { signal });
  };
  await save(config);
  await until(
    () =>
      gateway.webhookInfo('example-other').attached &&
      gateway.webhookInfo('line-main').attached &&
      gateway.webhookInfo().status.state === 'ok',
  );
  const line = await hosts
    .get('line-main')!
    .publish(Buffer.from('line publication'), { mime: 'audio/mp4' });
  assert.match(line.url, /\/media\/adapter-line-main\//);
  const token = new URL(line.url).pathname.split('/').at(-1)!;
  assert.deepEqual(
    (
      await readdir(join(workspace, 'data', 'adapters', 'line-main', 'media'))
    ).sort(),
    [token, token + '.json'],
  );
  const { url } = await hosts
    .get('example-other')!
    .publish(Buffer.from('new publication'), { mime: 'audio/mp4' });
  assert.match(url, /\/media\/adapter-example-other\//);
  assert.equal(await (await forward(router, url)).text(), 'new publication');

  await save({
    ...config,
    platforms: config.platforms.filter(({ id }) => id !== 'example-other'),
  });
  await until(
    () => !gateway.webhookInfo().paths.includes('/media/adapter-example-other'),
  );
  assert.equal((await forward(router, url)).status, 404);
  await save(config);
  await until(() => gateway.webhookInfo('example-other').attached);
  assert.equal(await (await forward(router, url)).text(), 'new publication');
});
