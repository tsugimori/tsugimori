import type {
  IngressConfig,
  IngressEndpoint,
  IngressProviderContext,
  SetupContext,
} from '@tsugimori/plugin-sdk';
import type { TestContext } from 'node:test';

import { IngressProviderError } from '@tsugimori/plugin-sdk';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { cloudflareApi } from '../src/api.ts';
import { cloudflareProvider } from '../src/provider.ts';
import { probePermissions, tunnelEdit } from '../src/setup.ts';

const accountId = 'a'.repeat(32);
const zoneId = 'b'.repeat(32);
const tunnelId = '12345678-1234-1234-1234-123456789012';
const appId = 'abcd1234-1234-1234-1234-123456789012';
const dnsId = 'c'.repeat(32);
const serviceId = 'deadbeef-1234-1234-1234-123456789012';
const clientId = 'd'.repeat(32) + '.access';
const host = 'app.example.test';
const account = '/accounts/' + accountId;
const tunnel = account + '/cfd_tunnel/' + tunnelId;
const dns = '/zones/' + zoneId + '/dns_records';
const apps = account + '/access/apps';
// Request bodies the fake Cloudflare API reads.
type Body = {
  config?: { ingress: Record<string, unknown>[] } | false;
  type?: unknown;
} & Record<string, unknown>;

async function fixture(
  t: TestContext,
  appConflict = false,
  previewDomain?: string,
) {
  const workspace = await mkdtemp(
    join(tmpdir(), 'tsugimori-ingress-cloudflare-'),
  );
  t.after(() => rm(workspace, { force: true, recursive: true }));
  const key = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = {
    ...key.publicKey.export({ format: 'jwk' }),
    kid: 'test-key',
    alg: 'RS256',
  };
  const mutations: { method: string; path: string }[] = [];
  let failure:
    | ((method: string, path: string, body?: Body) => Response | undefined)
    | undefined;
  // Applies the request, then loses the response like a timeout after Cloudflare committed it.
  let drop: ((method: string, path: string) => boolean) | undefined;
  let invalidDnsResponse = false;
  const unrelatedRule = {
    hostname: 'unrelated.example.test',
    service: 'http://127.0.0.1:6000',
  };
  const fallback = { service: 'http_status:404' };
  let rules: Record<string, unknown>[] = [unrelatedRule, fallback];
  let records: Record<string, unknown>[] = previewDomain
    ? [
        {
          id: dnsId,
          name: 'pv-orphan.' + previewDomain,
          comment: 'tsugimori',
          type: 'CNAME',
          content: tunnelId + '.cfargotunnel.com',
          proxied: true,
        },
      ]
    : [];
  let applications: Record<string, unknown>[] = appConflict
    ? [
        {
          id: appId,
          domain: '*.example.test',
          name: 'Other application',
          aud: 'other',
        },
      ]
    : [];
  const success = (result: unknown) => Response.json({ success: true, result });
  const context: IngressProviderContext = {
    config: {
      provider: 'cloudflare',
      owner: { email: 'owner@example.test', serviceToken: clientId },
      endpoints: {
        web: { hostname: host, allow: ['owner', 'viewer@example.test'] },
      },
      cloudflare: {
        accountId,
        zoneId,
        tunnelId,
        accessTeam: 'test-team',
        previewDomain,
      },
    },
    signal: new AbortController().signal,
    workspace,
    listen: '127.0.0.1:8788',
    credential: () => 'fake-api-token',
    runCommand: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
    fetch: async (input, init) => {
      const url = new URL(String(input));
      if (url.hostname === 'test-team.cloudflareaccess.com')
        return Response.json({ keys: [jwk] });
      assert.equal(url.hostname, 'api.cloudflare.com');
      assert.equal(
        new Headers(init?.headers).get('authorization'),
        'Bearer fake-api-token',
      );
      const path = url.pathname.slice('/client/v4'.length);
      const method = init?.method ?? 'GET';
      const body = (init?.body ? JSON.parse(String(init.body)) : {}) as Body;
      if (method !== 'GET') mutations.push({ method, path });
      const rejected = failure?.(method, path, body);
      if (rejected) return rejected;
      const response = respond(path, method, body);
      if (drop?.(method, path)) throw new TypeError('fetch failed');
      return response;
    },
  };
  function respond(path: string, method: string, body: Body) {
    if (path === tunnel)
      return success({ remote_config: true, status: 'healthy' });
    if (path === tunnel + '/configurations') {
      if (method === 'PUT' && body.config) rules = body.config.ingress;
      return success({ config: { ingress: rules } });
    }
    if (path === dns && method === 'GET') return success(records);
    if (path === dns && method === 'POST') {
      const item = { ...body, id: dnsId };
      records.push(item);
      return success(invalidDnsResponse ? {} : item);
    }
    if (path.startsWith(dns + '/') && method === 'DELETE') {
      records = records.filter(({ id }) => dns + '/' + id !== path);
      return success({});
    }
    if (path === apps && method === 'GET') return success(applications);
    if (
      (path === apps && method === 'POST') ||
      (path === apps + '/' + appId && method === 'PUT')
    ) {
      const app = { ...body, id: appId, aud: 'expected' };
      applications = [app];
      return success(app);
    }
    if (path === apps + '/' + appId && method === 'DELETE') {
      applications = [];
      return success({});
    }
    if (path === account + '/access/service_tokens')
      return success([{ id: serviceId, client_id: clientId }]);
    return assert.fail('Unexpected Cloudflare API path ' + path);
  }
  const provider = cloudflareProvider();
  await provider.start(context);
  t.after(() => provider.stop());
  const endpoint: IngressEndpoint = {
    name: 'web',
    hostname: host,
    audience: 'restricted',
    allow: ['owner', 'viewer@example.test'],
    signal: context.signal,
  };
  const jwt = (
    claims: Record<string, unknown> = {},
    privateKey = key.privateKey,
  ) => {
    const encode = (value: object) =>
      Buffer.from(JSON.stringify(value)).toString('base64url');
    const token =
      encode({ alg: 'RS256', kid: 'test-key' }) +
      '.' +
      encode({
        aud: ['expected'],
        iss: 'https://test-team.cloudflareaccess.com',
        exp: Math.floor(Date.now() / 1000) + 60,
        email: 'owner@example.test',
        sub: 'owner',
        ...claims,
      });
    return (
      token +
      '.' +
      sign('RSA-SHA256', Buffer.from(token), privateKey).toString('base64url')
    );
  };
  return {
    provider,
    context,
    endpoint,
    mutations,
    jwt,
    unrelatedRule,
    fallback,
    apps: () => applications,
    rules: () => rules,
    dns: () => records,
    loseDns: () => {
      records = [];
    },
    setApps: (next: Record<string, unknown>[]) => {
      applications = next;
    },
    setRules: (next: Record<string, unknown>[]) => {
      rules = next;
    },
    setDns: (next: Record<string, unknown>[]) => {
      records = next;
    },
    drop: (next: typeof drop) => {
      drop = next;
    },
    invalidateDnsResponse: () => {
      invalidDnsResponse = true;
    },
    fail: (reject: typeof failure) => {
      failure = reject;
    },
  };
}

test('Cloudflare manages marked Access policies, tunnel rules and DNS', async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await f.provider.ensure(f.endpoint), {
    url: 'https://' + host,
  });
  const app = f.apps()[0]!;
  assert.match(String(app.name), /^tsugimori ingress /);
  assert.deepEqual(app.policies, [
    {
      name: 'tsugimori service tokens',
      decision: 'non_identity',
      include: [{ service_token: { token_id: serviceId } }],
      precedence: 1,
    },
    {
      name: 'tsugimori emails',
      decision: 'allow',
      include: [
        { email: { email: 'owner@example.test' } },
        { email: { email: 'viewer@example.test' } },
      ],
      precedence: 2,
    },
  ]);
  assert.deepEqual(f.rules(), [
    f.unrelatedRule,
    { hostname: host, service: 'http://127.0.0.1:8788' },
    f.fallback,
  ]);
  assert.match(String(f.dns()[0]?.comment), /^tsugimori ingress /);
  const count = f.mutations.length;
  await f.provider.ensure(f.endpoint);
  assert.equal(f.mutations.length, count);
  await f.provider.ensure({ ...f.endpoint, allow: ['invite@example.test'] });
  assert.deepEqual(f.apps()[0]?.policies, [
    {
      name: 'tsugimori emails',
      decision: 'allow',
      include: [{ email: { email: 'invite@example.test' } }],
      precedence: 1,
    },
  ]);
  await f.provider.remove(f.endpoint);
  assert.deepEqual(f.rules(), [f.unrelatedRule, f.fallback]);
  assert.deepEqual(f.dns(), []);
  assert.equal(f.apps().length, 1);
  await f.provider.remove(f.endpoint, { unconfigured: true });
  assert.deepEqual(f.apps(), []);
});

const service = 'http://127.0.0.1:8788';
const ownRule = { hostname: host, service };
const objectsFile = (workspace: string) =>
  join(workspace, 'data', 'ingress', 'cloudflare', 'home', 'objects.json');

async function restart(
  f: Awaited<ReturnType<typeof fixture>>,
  context = f.context,
) {
  await f.provider.stop();
  await f.provider.start(context);
}

test('Cloudflare claims its own rule without a record and adds the missing DNS', async (t) => {
  const f = await fixture(t);
  f.setRules([f.unrelatedRule, ownRule, f.fallback]);
  await restart(f);
  const offset = f.mutations.length;
  assert.deepEqual(await f.provider.ensure(f.endpoint), {
    url: 'https://' + host,
  });
  assert.deepEqual(f.rules(), [f.unrelatedRule, ownRule, f.fallback]);
  assert.equal(f.dns()[0]?.content, tunnelId + '.cfargotunnel.com');
  assert.deepEqual(
    f.mutations.slice(offset).filter(({ path }) => !path.startsWith(apps)),
    [{ method: 'POST', path: dns }],
  );
  const saved = JSON.parse(
    await readFile(objectsFile(f.context.workspace), 'utf8'),
  );
  assert.deepEqual(Object.keys(saved).sort(), ['apps', 'marker']);
});

test('Cloudflare claims DNS carrying its marker and restores the missing rule', async (t) => {
  const f = await fixture(t);
  await f.provider.ensure(f.endpoint);
  f.setRules([f.unrelatedRule, f.fallback]);
  const offset = f.mutations.length;
  await f.provider.ensure(f.endpoint);
  assert.deepEqual(f.rules(), [f.unrelatedRule, ownRule, f.fallback]);
  assert.deepEqual(f.mutations.slice(offset), [
    { method: 'PUT', path: tunnel + '/configurations' },
  ]);
});

test('Cloudflare treats rules and DNS of others as conflicts without writing', async (t) => {
  const f = await fixture(t);
  await f.provider.ensure(f.endpoint);
  const marked = structuredClone(f.dns());
  const cases: [string, () => void][] = [
    [
      'rule_conflict',
      () => {
        f.setRules([
          f.unrelatedRule,
          { hostname: host, service: 'http://127.0.0.1:6000' },
          f.fallback,
        ]);
        f.setDns(structuredClone(marked));
      },
    ],
    [
      'dns_conflict',
      () => {
        f.setRules([f.unrelatedRule, ownRule, f.fallback]);
        f.setDns([{ ...marked[0], comment: 'someone else' }]);
      },
    ],
    [
      'dns_conflict',
      () => {
        f.setRules([f.unrelatedRule, ownRule, f.fallback]);
        f.setDns([
          {
            ...marked[0],
            content: '87654321-1234-1234-1234-123456789012.cfargotunnel.com',
          },
        ]);
      },
    ],
  ];
  for (const [code, arrange] of cases) {
    arrange();
    const rules = structuredClone(f.rules());
    const records = structuredClone(f.dns());
    const offset = f.mutations.length;
    await assert.rejects(
      f.provider.ensure(f.endpoint),
      (error) => error instanceof IngressProviderError && error.code === code,
    );
    assert.deepEqual(f.mutations.slice(offset), []);
    assert.deepEqual(f.rules(), rules);
    assert.deepEqual(f.dns(), records);
  }
  // A listener change makes the earlier rule point elsewhere.
  f.setRules([f.unrelatedRule, ownRule, f.fallback]);
  f.setDns(structuredClone(marked));
  await restart(f, { ...f.context, listen: '127.0.0.1:8790' });
  const offset = f.mutations.length;
  await assert.rejects(
    f.provider.ensure(f.endpoint),
    (error) =>
      error instanceof IngressProviderError && error.code === 'rule_conflict',
  );
  assert.deepEqual(f.mutations.slice(offset), []);
});

test('Cloudflare recovers on the next ensure after a rule write times out but applied', async (t) => {
  const f = await fixture(t);
  f.drop(
    (method, path) => method === 'PUT' && path === tunnel + '/configurations',
  );
  await assert.rejects(
    f.provider.ensure(f.endpoint),
    (error) =>
      error instanceof IngressProviderError &&
      error.code === 'cloudflare_unreachable',
  );
  assert.deepEqual(f.rules(), [f.unrelatedRule, ownRule, f.fallback]);
  f.drop(undefined);
  assert.deepEqual(await f.provider.ensure(f.endpoint), {
    url: 'https://' + host,
  });
  assert.equal(f.dns().length, 1);
  assert.deepEqual(
    f.mutations.filter(({ method }) => method === 'DELETE'),
    [],
  );
});

test('Cloudflare keeps what it wrote when a later write fails', async (t) => {
  const f = await fixture(t);
  f.fail((method, path) =>
    method === 'POST' && path === dns
      ? Response.json(
          {
            success: false,
            errors: [{ code: 10429, message: 'Rate limited' }],
          },
          { status: 429, headers: { 'Retry-After': '120' } },
        )
      : undefined,
  );
  await assert.rejects(
    f.provider.ensure(f.endpoint),
    (error) =>
      error instanceof IngressProviderError &&
      error.apiCode === 10429 &&
      error.retryAfterMs === 120_000,
  );
  assert.deepEqual(f.rules(), [f.unrelatedRule, ownRule, f.fallback]);
  assert.deepEqual(f.dns(), []);
  f.fail(undefined);
  await f.provider.ensure(f.endpoint);
  assert.equal(f.dns().length, 1);
  assert.deepEqual(
    f.mutations.filter(({ method }) => method === 'DELETE'),
    [],
  );
});

const rejectedByCloudflare = () =>
  Response.json(
    { success: false, errors: [{ code: 12130, message: 'Invalid request' }] },
    { status: 400 },
  );
const accessCreate = (method: string, path: string) =>
  method === 'POST' && path === apps;

test('Cloudflare writes no rule or DNS when a new publication cannot create Access', async (t) => {
  const f = await fixture(t);
  f.fail((method, path) =>
    accessCreate(method, path) ? rejectedByCloudflare() : undefined,
  );
  await assert.rejects(f.provider.ensure(f.endpoint), IngressProviderError);
  assert.deepEqual(f.rules(), [f.unrelatedRule, f.fallback]);
  assert.deepEqual(f.dns(), []);
  assert.deepEqual(
    f.mutations.filter(({ path }) => !path.startsWith(apps)),
    [],
  );
});

test('Cloudflare withdraws its rule and DNS while no Access application covers them and rebuilds after Access recovers', async (t) => {
  const f = await fixture(t);
  await f.provider.ensure(f.endpoint);
  f.setApps([]);
  f.fail((method, path) =>
    accessCreate(method, path) ? rejectedByCloudflare() : undefined,
  );
  await assert.rejects(
    f.provider.ensure(f.endpoint),
    (error) => error instanceof IngressProviderError && error.apiCode === 12130,
  );
  assert.deepEqual(f.rules(), [f.unrelatedRule, f.fallback]);
  assert.deepEqual(f.dns(), []);
  f.fail(undefined);
  const offset = f.mutations.length;
  assert.deepEqual(await f.provider.ensure(f.endpoint), {
    url: 'https://' + host,
  });
  assert.deepEqual(f.mutations.slice(offset), [
    { method: 'POST', path: apps },
    { method: 'PUT', path: tunnel + '/configurations' },
    { method: 'POST', path: dns },
  ]);
  assert.deepEqual(f.rules(), [f.unrelatedRule, ownRule, f.fallback]);
  assert.equal(f.dns().length, 1);
});

test('Cloudflare logs a failed withdrawal and still reports the Access error', async (t) => {
  const f = await fixture(t);
  await f.provider.ensure(f.endpoint);
  const logged: string[] = [];
  f.context.logError = (event) => logged.push(event);
  f.setApps([]);
  f.fail((method, path) =>
    accessCreate(method, path)
      ? rejectedByCloudflare()
      : method === 'PUT' && path === tunnel + '/configurations'
        ? Response.json(
            { success: false, errors: [{ code: 1000, message: 'Busy' }] },
            { status: 500 },
          )
        : undefined,
  );
  await assert.rejects(
    f.provider.ensure(f.endpoint),
    (error) => error instanceof IngressProviderError && error.apiCode === 12130,
  );
  assert.deepEqual(logged, ['cloudflare.unprotected_route_cleanup_failed']);
});

test('Cloudflare keeps its rule and DNS when updating a covering Access application fails', async (t) => {
  const f = await fixture(t);
  await f.provider.ensure(f.endpoint);
  const rules = structuredClone(f.rules());
  const records = structuredClone(f.dns());
  f.fail((method, path) =>
    method === 'PUT' && path === apps + '/' + appId
      ? rejectedByCloudflare()
      : undefined,
  );
  await assert.rejects(
    f.provider.ensure({ ...f.endpoint, allow: ['invite@example.test'] }),
    IngressProviderError,
  );
  assert.deepEqual(f.rules(), rules);
  assert.deepEqual(f.dns(), records);
  assert.deepEqual(
    f.mutations.filter(({ method }) => method === 'DELETE'),
    [],
  );
});

test('Cloudflare keeps its rule and DNS when an Access create times out but applied, then claims it', async (t) => {
  const f = await fixture(t);
  await f.provider.ensure(f.endpoint);
  const rules = structuredClone(f.rules());
  const records = structuredClone(f.dns());
  f.setApps([]);
  f.drop(accessCreate);
  await assert.rejects(
    f.provider.ensure(f.endpoint),
    (error) =>
      error instanceof IngressProviderError &&
      error.code === 'cloudflare_unreachable',
  );
  assert.equal(f.apps().length, 1);
  assert.deepEqual(f.rules(), rules);
  assert.deepEqual(f.dns(), records);
  f.drop(undefined);
  const offset = f.mutations.length;
  assert.deepEqual(await f.provider.ensure(f.endpoint), {
    url: 'https://' + host,
  });
  assert.deepEqual(f.mutations.slice(offset), []);
  assert.deepEqual(
    f.mutations.filter(({ method }) => method === 'DELETE'),
    [],
  );
});

test('Cloudflare stop and restart keep the publication; removing it from the config deletes it', async (t) => {
  const f = await fixture(t);
  await f.provider.ensure(f.endpoint);
  const rules = structuredClone(f.rules());
  const records = structuredClone(f.dns());
  const offset = f.mutations.length;
  await restart(f);
  assert.deepEqual(f.mutations.slice(offset), []);
  await f.provider.ensure(f.endpoint);
  assert.deepEqual(f.mutations.slice(offset), []);
  assert.deepEqual(f.rules(), rules);
  assert.deepEqual(f.dns(), records);
  assert.equal(f.apps().length, 1);
  const foreign = {
    hostname: 'gone.example.test',
    service: 'http://127.0.0.1:6000',
  };
  f.setRules([foreign, ...f.rules()]);
  await restart(f, {
    ...f.context,
    config: { ...f.context.config, endpoints: {} },
  });
  assert.deepEqual(f.rules(), [foreign, f.unrelatedRule, f.fallback]);
  assert.deepEqual(f.dns(), []);
  assert.deepEqual(f.apps(), []);
});

test('Cloudflare treats DNS under a lost marker as a conflict but still claims the rule', async (t) => {
  const f = await fixture(t);
  await f.provider.ensure(f.endpoint);
  await f.provider.stop();
  await rm(objectsFile(f.context.workspace));
  f.setRules([f.unrelatedRule, ownRule, f.fallback]);
  const offset = f.mutations.length;
  await f.provider.start(f.context);
  assert.deepEqual(f.mutations.slice(offset), []);
  await assert.rejects(
    f.provider.ensure(f.endpoint),
    (error) =>
      error instanceof IngressProviderError && error.code === 'dns_conflict',
  );
  assert.deepEqual(f.mutations.slice(offset), []);
  f.loseDns();
  await assert.rejects(
    f.provider.ensure(f.endpoint),
    (error) =>
      error instanceof IngressProviderError &&
      error.code === 'access_app_conflict',
  );
  assert.deepEqual(f.mutations.slice(offset), []);
});

test('Cloudflare route checks use the same ownership test as ensure', async (t) => {
  const f = await fixture(t);
  f.fail((method, path, body) => {
    if (body?.type === false || body?.config === false)
      return Response.json({ success: false }, { status: 400 });
    if (path === '/zones/' + zoneId || path === account + '/cfd_tunnel')
      return Response.json({ success: true, result: {} });
  });
  const route = async () =>
    (await f.provider.checks(f.context)).find(
      ({ id }) => id === 'cloudflare-route-web',
    );
  assert.equal((await route())?.status, 'info');
  await f.provider.ensure(f.endpoint);
  assert.equal((await route())?.detail, 'Tunnel rule and DNS verified.');
  assert.equal((await route())?.status, 'ok');
  const marked = structuredClone(f.dns());
  f.setDns([]);
  assert.equal((await route())?.status, 'fail');
  assert.equal(
    (await route())?.detail,
    'DNS record differs from the publication.',
  );
  f.setDns(marked);
  f.setRules([
    f.unrelatedRule,
    { hostname: host, service: 'http://127.0.0.1:6000' },
    f.fallback,
  ]);
  assert.equal(
    (await route())?.detail,
    'Tunnel rule differs from the publication.',
  );
});

test('Cloudflare refuses overlapping unmanaged Access applications without mutations', async (t) => {
  const f = await fixture(t, true);
  await assert.rejects(
    f.provider.ensure(f.endpoint),
    (error) =>
      error instanceof IngressProviderError &&
      error.code === 'access_app_conflict',
  );
  assert.deepEqual(f.mutations, []);
  assert.equal(f.apps()[0]?.name, 'Other application');
});

test('Cloudflare verifies Access JWT audience, signature, expiry and token identity', async (t) => {
  const f = await fixture(t);
  await f.provider.ensure(f.endpoint);
  const verify = (jwt: string) => {
    const req = new IncomingMessage(new Socket());
    req.headers['cf-access-jwt-assertion'] = jwt;
    return f.provider.verify!(req, f.endpoint);
  };
  assert.deepEqual(await verify(f.jwt()), {
    email: 'owner@example.test',
    sub: 'owner',
  });
  assert.deepEqual(
    await verify(
      f.jwt({
        aud: 'expected',
        common_name: clientId,
        email: undefined,
        sub: '',
      }),
    ),
    { serviceToken: clientId },
  );
  const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
  for (const invalid of [
    f.jwt({ aud: 'unrelated' }),
    f.jwt({ exp: 1 }),
    f.jwt({ iss: 'https://different.cloudflareaccess.com' }),
    f.jwt({}, other.privateKey),
    f.jwt({ common_name: clientId }),
  ])
    assert.equal(await verify(invalid), undefined);
});

test('Cloudflare permission probes name the verified permission in both locales', async () => {
  const fetch: typeof globalThis.fetch = async () =>
    Response.json({ success: true, result: {} });
  const api = cloudflareApi('fake-api-token', fetch);
  const [zone] = await probePermissions(
    api,
    { accountId, zoneId },
    { provider: 'cloudflare' },
    new AbortController().signal,
  );
  assert.deepEqual(zone, {
    id: 'cloudflare-zone-read',
    title: 'Zone Read',
    status: 'ok',
    detail: 'Cloudflare permission Zone Read verified.',
    localized: {
      'zh-TW': {
        title: 'Zone Read',
        detail: '已驗證 Cloudflare 的 Zone Read 權限。',
      },
    },
  });
});

test('Cloudflare permission probes report every missing permission', async () => {
  const fetch: typeof globalThis.fetch = async () =>
    Response.json(
      { success: false, errors: [{ code: 10000 }] },
      { status: 403 },
    );
  const api = cloudflareApi('fake-api-token', fetch);
  const signal = new AbortController().signal;
  const settings = { accountId, zoneId, tunnelId };
  const reports = await probePermissions(
    api,
    settings,
    {
      provider: 'cloudflare',
      endpoints: { web: { allow: [clientId] } },
    },
    signal,
  );
  assert.deepEqual(
    reports.map(({ title, status }) => [title, status]),
    [
      ['Zone Read', 'fail'],
      ['Cloudflare Tunnel Edit', 'fail'],
      ['DNS Edit', 'fail'],
      ['Access: Apps and Policies Edit', 'fail'],
      ['Access: Service Tokens Read', 'fail'],
    ],
  );
  assert.equal((await tunnelEdit(api, settings, signal)).status, 'fail');
});

test('named previews share one Access app and reconcile orphaned DNS', async (t) => {
  const domain = 'preview.example.test';
  const f = await fixture(t, false, domain);
  assert.deepEqual(f.dns(), []);
  for (const id of ['first', 'second']) {
    const endpoint = {
      ...f.endpoint,
      name: 'preview.' + id,
      hostname: 'pv-' + id + '.' + domain,
    };
    await f.provider.ensure(endpoint);
    assert.equal(f.apps()[0]?.domain, 'pv-*.' + domain);
    assert.equal(f.dns()[0]?.name, endpoint.hostname);
    await f.provider.remove(endpoint);
    assert.deepEqual(f.dns(), []);
  }
  assert.equal(
    f.mutations.filter(({ method, path }) => method === 'POST' && path === apps)
      .length,
    1,
  );
  assert.equal(f.apps().length, 1);
});

for (const scenario of ['configured', 'hostname', 'domain'] as const)
  test(`Cloudflare guided setup with ${scenario} settings`, async () => {
    const provider = cloudflareProvider();
    const credentials = new Map<string, string>();
    const prompts: { secret?: boolean; text: string }[] = [];
    let config: IngressConfig = {
      provider: 'cloudflare',
      ...(scenario === 'hostname'
        ? { endpoints: { web: { hostname: host } } }
        : {}),
      ...(scenario === 'configured'
        ? { cloudflare: { accountId, zoneId, tunnelId } }
        : {}),
    };
    const initialEndpoints = config.endpoints;
    const zoneQueries: (string | null)[] = [];
    const edits: string[] = [];
    const other = '87654321-1234-1234-1234-123456789012';
    const ok = (result: unknown) => Response.json({ success: true, result });
    const ctx: SetupContext = {
      arch: 'x64',
      platform: 'linux',
      workspace: '/fake',
      runtimeDir: '/fake/runtime',
      entry: { id: 'ingress', kind: 'cloudflare' },
      signal: new AbortController().signal,
      get ingress() {
        return config;
      },
      fetch: async (input, init) => {
        const url = new URL(String(input));
        const path = url.pathname.slice('/client/v4'.length);
        if (path === '/user/tokens/verify') return ok({ status: 'active' });
        if (path === '/zones') {
          const name = url.searchParams.get('name');
          zoneQueries.push(name);
          return ok(
            name === 'example.test'
              ? [{ name, id: zoneId, account: { id: accountId } }]
              : [],
          );
        }
        if (path === '/zones/' + zoneId) return ok({ id: zoneId });
        if (path === account + '/cfd_tunnel')
          return ok([
            {
              id: tunnelId,
              name: 'First',
              status: 'healthy',
              remote_config: scenario !== 'hostname',
            },
            {
              id: other,
              name: 'Second',
              status: 'healthy',
              remote_config: true,
            },
          ]);
        if (path === account + '/cfd_tunnel/' + other)
          return ok({ remote_config: true, status: 'healthy' });
        if (init?.method === 'PUT' || init?.method === 'POST') {
          if (init.method === 'PUT') edits.push(path);
          assert.ok(
            [
              dns,
              apps,
              tunnel + '/configurations',
              account + '/cfd_tunnel/' + other + '/configurations',
            ].includes(path),
          );
          return Response.json({ success: false }, { status: 400 });
        }
        assert.fail('Unexpected setup API path ' + path);
      },
      credential: (name) => credentials.get(name),
      async prompt({ text, secret, choices }) {
        prompts.push({ text, secret });
        if (secret) return 'fake-setup-token';
        if (choices) {
          assert.deepEqual(
            choices.map(({ value }) => value),
            [tunnelId, other],
          );
          return other;
        }
        assert.match(text, /domain your endpoints live under/);
        return 'example.test';
      },
      async install() {},
      record() {},
      recordCredential() {},
      async runCheck() {
        assert.fail('Unexpected check');
      },
      async runCommand() {
        assert.fail('Unexpected command');
      },
      async show() {},
      stageLogin() {},
      async testTurn() {},
      writeConfig: (patch) => {
        config = { ...config, ...patch.ingress };
      },
      writeCredential: (name, value) => {
        credentials.set(name, value);
      },
    };
    for (const step of provider.setupSteps) await step.run(ctx);
    assert.deepEqual(
      prompts.map(({ secret }) => Boolean(secret)),
      scenario === 'domain' ? [true, false, false] : [true],
    );
    assert.deepEqual([...credentials.keys()], ['CLOUDFLARE_API_TOKEN']);
    assert.deepEqual(config.cloudflare, {
      ...(scenario !== 'configured'
        ? { tokenEnv: 'CLOUDFLARE_API_TOKEN' }
        : {}),
      zoneId,
      accountId,
      tunnelId: scenario === 'configured' ? tunnelId : other,
    });
    assert.deepEqual(edits, [
      account +
        '/cfd_tunnel/' +
        config.cloudflare?.tunnelId +
        '/configurations',
    ]);
    assert.deepEqual(
      zoneQueries,
      scenario === 'configured'
        ? []
        : scenario === 'hostname'
          ? [host, 'example.test']
          : ['example.test'],
    );
    assert.deepEqual(config.endpoints, initialEndpoints);
  });

test('an unreachable Cloudflare API keeps the network error as the cause', async () => {
  const drop = new TypeError('fetch failed', {
    cause: new Error('connect ECONNREFUSED 104.16.0.1:443'),
  });
  const api = cloudflareApi('fake-api-token', async () => {
    throw drop;
  });
  await assert.rejects(api('/user/tokens/verify'), (error: unknown) => {
    assert.ok(error instanceof IngressProviderError);
    assert.equal(error.code, 'cloudflare_unreachable');
    assert.equal(error.cause, drop);
    return true;
  });
});
