import type {
  Audience,
  CheckItem,
  IngressEndpoint,
  IngressProvider,
  IngressProviderContext,
} from '@tsugimori/plugin-sdk';

import {
  credentialStore,
  ingressEmailPattern,
  ingressHostnamePattern,
  IngressProviderError,
  serviceTokenPattern,
} from '@tsugimori/plugin-sdk';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import type { Api, CloudflareSettings } from './setup.ts';

import { createAccessVerifier } from './access.ts';
import {
  cloudflareId,
  cloudflareTunnelId,
  defaultCloudflareTokenEnv,
  record,
} from './api.ts';
import { openQuickTunnel } from './quick.ts';
import {
  context,
  list,
  probePermissions,
  remoteTunnel,
  setupSteps,
  tunnelEdit,
  tunnelPath,
} from './setup.ts';

interface ManagedRoute {
  dnsId?: string;
  name: string;
  service: string;
  tunnelId: string;
  zoneId: string;
}

interface ManagedApp {
  accountId: string;
  id: string;
  name: string;
}

interface Ownership {
  apps: Record<string, ManagedApp>;
  marker: string;
  routes: Record<string, ManagedRoute>;
}

function objectStore(workspace: string) {
  return credentialStore<Ownership>(
    workspace,
    join(workspace, 'data', 'ingress', 'cloudflare', 'home'),
    {
      filename: 'objects.json',
      maxBytes: 1_000_000,
      validate(value) {
        const state = record(value);
        if (
          typeof state.marker !== 'string' ||
          !cloudflareTunnelId.test(state.marker) ||
          !state.routes ||
          typeof state.routes !== 'object' ||
          Array.isArray(state.routes) ||
          !state.apps ||
          typeof state.apps !== 'object' ||
          Array.isArray(state.apps) ||
          !Object.entries(record(state.routes)).every(([host, route]) => {
            const { name, service, tunnelId, zoneId, dnsId } = record(route);
            return (
              ingressHostnamePattern.test(host) &&
              typeof name === 'string' &&
              typeof service === 'string' &&
              typeof tunnelId === 'string' &&
              cloudflareTunnelId.test(tunnelId) &&
              typeof zoneId === 'string' &&
              cloudflareId.test(zoneId) &&
              (dnsId === undefined ||
                (typeof dnsId === 'string' && cloudflareId.test(dnsId)))
            );
          }) ||
          !Object.entries(record(state.apps)).every(([domain, app]) => {
            const { accountId, id, name } = record(app);
            return (
              ingressHostnamePattern.test(
                domain.replace(/^pv-\*\./, 'pv-example.'),
              ) &&
              typeof accountId === 'string' &&
              cloudflareId.test(accountId) &&
              typeof id === 'string' &&
              cloudflareTunnelId.test(id) &&
              typeof name === 'string'
            );
          })
        )
          throw new Error('Invalid Cloudflare ingress ownership file');
        return value as Ownership;
      },
    },
  );
}

function applicationName(marker: string, domain: string) {
  const suffix = createHash('sha256').update(domain).digest('hex').slice(0, 24);
  return `tsugimori ingress ${marker} ${suffix}`;
}

function applicationPath(accountId: string) {
  return '/accounts/' + accountId + '/access/apps';
}

function exactRule(row: Record<string, unknown>, host: string) {
  return (
    typeof row.hostname === 'string' &&
    row.hostname.toLowerCase() === host &&
    !row.path
  );
}

function managedRule(
  row: Record<string, unknown>,
  host: string,
  route: ManagedRoute,
) {
  const { originRequest, ...fields } = row;
  return (
    !Object.keys(record(originRequest)).length &&
    isDeepStrictEqual(fields, { hostname: host, service: route.service })
  );
}

function domainMatches(pattern: string, hostname: string) {
  return (
    pattern === hostname ||
    (pattern.includes('*') &&
      new RegExp(
        '^' +
          pattern
            .split('*')
            .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
            .join('[^.]*') +
          '$',
        'i',
      ).test(hostname))
  );
}

function covers(
  app: Record<string, unknown>,
  domain: string,
  hostname: string,
) {
  const destinations = Array.isArray(app.destinations)
    ? app.destinations.map((destination) => record(destination).uri)
    : [];
  const selfHosted = Array.isArray(app.self_hosted_domains)
    ? app.self_hosted_domains
    : [];
  return [app.domain, ...selfHosted, ...destinations].some((entry) => {
    if (typeof entry !== 'string') return false;
    const pattern = entry
      .replace(/^https?:\/\//, '')
      .split('/', 1)[0]!
      .toLowerCase();
    return (
      domainMatches(pattern, hostname) ||
      domainMatches(pattern, domain) ||
      (domain.includes('*') && domainMatches(domain, pattern))
    );
  });
}

async function readRules(
  api: Api,
  settings: CloudflareSettings,
  signal: AbortSignal,
) {
  const path = tunnelPath(settings) + '/configurations';
  const response = await api(path, 'GET', undefined, signal);
  const config = record(record(response.result).config);
  const rows = config.ingress;
  if (
    rows !== undefined &&
    (!Array.isArray(rows) ||
      rows.some((row) => typeof record(row).service !== 'string'))
  )
    throw new IngressProviderError(
      'cloudflare_response',
      'Cloudflare returned invalid tunnel ingress rules.',
    );
  return { path, config, rules: Array.isArray(rows) ? rows.map(record) : [] };
}

function withRule(
  rules: readonly Record<string, unknown>[],
  hostname: string,
  service: string,
) {
  const remaining = rules.filter((rule) => !exactRule(rule, hostname));
  const earlier = remaining.findIndex(
    (rule) =>
      !rule.hostname ||
      (typeof rule.hostname === 'string' &&
        domainMatches(rule.hostname.toLowerCase(), hostname)),
  );
  remaining.splice(earlier < 0 ? remaining.length : earlier, 0, {
    hostname,
    service,
  });
  if (!remaining.some((rule) => !rule.hostname && !rule.path))
    remaining.push({ service: 'http_status:404' });
  return remaining;
}

async function accessPolicies(
  api: Api,
  settings: CloudflareSettings,
  ctx: IngressProviderContext,
  { allow, signal }: IngressEndpoint,
) {
  const account = '/accounts/' + settings.accountId;
  const emails = new Set(
    allow
      .filter((id) => ingressEmailPattern.test(id))
      .map((id) => id.toLowerCase()),
  );
  const clients = new Set(allow.filter((id) => serviceTokenPattern.test(id)));
  const owner = ctx.config.owner;
  if (allow.includes('owner')) {
    if (owner?.email) emails.add(owner.email.toLowerCase());
    if (owner?.serviceToken) clients.add(owner.serviceToken);
    if (owner?.sub) {
      const users = await list(
        api,
        account + '/access/users',
        new URLSearchParams(),
        signal,
      );
      const match = users.find(
        (user) => user.id === owner.sub || user.uid === owner.sub,
      );
      const addresses = Array.isArray(match?.emails)
        ? match.emails.map((item) => record(item))
        : [];
      const address =
        match?.email ??
        addresses.find(({ primary }) => primary)?.value ??
        addresses[0]?.value;
      if (typeof address !== 'string' || !ingressEmailPattern.test(address))
        throw new IngressProviderError(
          'owner_sub_unknown',
          'Cloudflare Access could not resolve the owner subject to an email address.',
        );
      emails.add(address.toLowerCase());
    }
  }
  const policies = [];
  if (clients.size) {
    const tokens = await list(
      api,
      account + '/access/service_tokens',
      new URLSearchParams(),
      signal,
    );
    const include = [...clients].sort().map((client) => {
      const token = tokens.find(({ client_id }) => client_id === client);
      if (
        typeof token?.id !== 'string' ||
        !/^[a-f0-9-]{32,36}$/i.test(token.id)
      )
        throw new IngressProviderError(
          'service_token_missing',
          'An allowed Cloudflare Access service token could not be resolved.',
        );
      return { service_token: { token_id: token.id } };
    });
    policies.push({
      name: 'tsugimori service tokens',
      decision: 'non_identity',
      include,
    });
  }
  if (emails.size)
    policies.push({
      name: 'tsugimori emails',
      decision: 'allow',
      include: [...emails].sort().map((email) => ({ email: { email } })),
    });
  if (!policies.length)
    throw new IngressProviderError(
      'empty_policy',
      'The endpoint has no identities Cloudflare Access can allow.',
    );
  return policies.map((policy, index) => ({
    ...policy,
    precedence: index + 1,
  }));
}

function policyFields(value: unknown) {
  if (!Array.isArray(value)) return;
  return value.map((row: unknown) => {
    const { name, decision, include, precedence, require, exclude } =
      record(row);
    return {
      name,
      decision,
      include,
      precedence,
      ...(Array.isArray(require) && require.length ? { require } : {}),
      ...(Array.isArray(exclude) && exclude.length ? { exclude } : {}),
    };
  });
}

export function cloudflareProvider(): IngressProvider {
  let ctx: IngressProviderContext | undefined;
  let state: Ownership | undefined;
  let store: ReturnType<typeof objectStore> | undefined;
  let verifier: ReturnType<typeof createAccessVerifier> | undefined;
  const audiences = new Map<string, string>();
  const links = new Map<string, Awaited<ReturnType<typeof openQuickTunnel>>>();
  const active = new Map<string, IngressEndpoint>();

  async function ownership() {
    if (!ctx) throw new Error('Cloudflare ingress has stopped');
    store ??= objectStore(ctx.workspace);
    if (!state) {
      state = await store.read();
      if (!state) {
        state = { marker: randomUUID(), apps: {}, routes: {} };
        await store.save(state);
      }
    }
    return state;
  }

  async function ensureAccess(
    settings: CloudflareSettings,
    api: Api,
    endpoint: IngressEndpoint,
    hostname: string,
    domain: string,
  ) {
    const current = await ownership();
    const path = applicationPath(settings.accountId);
    const apps = await list(api, path, new URLSearchParams(), endpoint.signal);
    const name = applicationName(current.marker, domain);
    const known = current.apps[domain];
    const covering = apps.filter((app) => covers(app, domain, hostname));
    if (
      covering.some(
        (app) => app.name !== name || (known && app.id !== known.id),
      ) ||
      covering.length > 1
    )
      throw new IngressProviderError(
        'access_app_conflict',
        `An unmanaged Cloudflare Access application covers ${domain}.`,
      );
    const existing = covering[0];
    const policies = await accessPolicies(api, settings, ctx!, endpoint);
    const wanted = {
      name,
      domain,
      type: 'self_hosted',
      policies,
      options_preflight_bypass: false,
    };
    const existingId = existing?.id;
    if (
      existing &&
      (typeof existingId !== 'string' || !cloudflareTunnelId.test(existingId))
    )
      throw new IngressProviderError(
        'cloudflare_response',
        'Cloudflare returned an invalid Access app identifier.',
      );
    const update =
      !existing ||
      existing.domain !== domain ||
      existing.type !== 'self_hosted' ||
      existing.options_preflight_bypass === true ||
      !isDeepStrictEqual(policyFields(existing.policies), policies);
    const result = update
      ? record(
          (
            await api(
              existing ? path + '/' + existingId : path,
              existing ? 'PUT' : 'POST',
              wanted,
              endpoint.signal,
            )
          ).result,
        )
      : existing;
    const id = result.id ?? existingId;
    const aud = result.aud ?? existing?.aud;
    if (
      typeof id !== 'string' ||
      !cloudflareTunnelId.test(id) ||
      typeof aud !== 'string' ||
      !aud
    )
      throw new IngressProviderError(
        'cloudflare_response',
        'Cloudflare returned an invalid Access app identity.',
      );
    current.apps[domain] = { accountId: settings.accountId, id, name };
    await store!.save(current);
    return aud;
  }

  async function removeRoute(
    hostname: string,
    settings: CloudflareSettings,
    api: Api,
    signal: AbortSignal,
  ) {
    const current = await ownership();
    const managed = current.routes[hostname];
    if (
      !managed ||
      managed.tunnelId !== settings.tunnelId ||
      managed.zoneId !== settings.zoneId
    )
      return;
    const { path, config, rules } = await readRules(api, settings, signal);
    const remaining = rules.filter(
      (rule) => !managedRule(rule, hostname, managed),
    );
    if (remaining.length !== rules.length)
      await api(
        path,
        'PUT',
        { config: { ...config, ingress: remaining } },
        signal,
      );
    const dnsPath = '/zones/' + managed.zoneId + '/dns_records';
    const rows = await dnsRows(api, dnsPath, hostname, signal);
    for (const row of rows) {
      if (
        row.comment === 'tsugimori ingress ' + current.marker &&
        typeof row.id === 'string' &&
        cloudflareId.test(row.id) &&
        (managed.dnsId === undefined || row.id === managed.dnsId)
      )
        await api(dnsPath + '/' + row.id, 'DELETE', undefined, signal);
    }
    delete current.routes[hostname];
    await store!.save(current);
  }

  async function removeApp(
    domain: string,
    settings: CloudflareSettings,
    api: Api,
    signal: AbortSignal,
  ) {
    const current = await ownership();
    const managed = current.apps[domain];
    if (!managed || managed.accountId !== settings.accountId) return;
    const path = applicationPath(managed.accountId);
    const apps = await list(api, path, new URLSearchParams(), signal);
    if (
      apps.some(
        (app) =>
          app.id === managed.id &&
          app.name === managed.name &&
          app.name === applicationName(current.marker, domain),
      )
    )
      await api(path + '/' + managed.id, 'DELETE', undefined, signal);
    delete current.apps[domain];
    await store!.save(current);
  }

  async function reconcile(
    settings: CloudflareSettings,
    api: Api,
    context: IngressProviderContext,
  ) {
    const current = await ownership();
    const { config, signal } = context;
    const names = new Set(
      Object.values(config.endpoints ?? {}).map((value) => value.hostname),
    );
    const previewDomain = config.cloudflare?.previewDomain;
    if (previewDomain) names.add(`pv-*.${previewDomain}`);
    for (const host of Object.keys(current.routes))
      if (current.routes[host]?.name.startsWith('preview.') || !names.has(host))
        await removeRoute(host, settings, api, signal);
    for (const domain of Object.keys(current.apps))
      if (!names.has(domain)) await removeApp(domain, settings, api, signal);
    if (!previewDomain) return;
    const path = '/zones/' + settings.zoneId + '/dns_records';
    const old = await list(
      api,
      path,
      new URLSearchParams({
        type: 'CNAME',
        'comment.exact': 'tsugimori',
      }),
      signal,
    );
    for (const row of old) {
      if (
        typeof row.name === 'string' &&
        domainMatches(`pv-*.${previewDomain}`, row.name) &&
        row.comment === 'tsugimori' &&
        dnsMatches(row, settings.tunnelId) &&
        typeof row.id === 'string' &&
        cloudflareId.test(row.id)
      )
        await api(path + '/' + row.id, 'DELETE', undefined, signal);
    }
  }

  return {
    id: 'cloudflare',
    setupSteps,
    credentialNames: (config) => [
      config.cloudflare?.tokenEnv ?? defaultCloudflareTokenEnv,
    ],
    audiences(config) {
      const supported: Audience[] = ['public', 'link'];
      if (config.cloudflare?.accessTeam) supported.push('restricted');
      return supported;
    },
    async start(contextValue) {
      ctx = contextValue;
      verifier = createAccessVerifier({ fetch: ctx.fetch });
      if (!ctx.config.cloudflare) return;
      try {
        const { settings, api } = await context(ctx);
        await reconcile(settings, api, ctx);
      } catch {
        ctx.log?.(
          'Cloudflare ingress could not reconcile managed publications.',
        );
      }
    },
    async stop() {
      await Promise.allSettled([...links.values()].map((link) => link.close()));
      links.clear();
      audiences.clear();
      active.clear();
      ctx = undefined;
      store = undefined;
      state = undefined;
      verifier = undefined;
    },
    async openLink(endpoint) {
      if (!ctx) throw new Error('Cloudflare ingress has stopped');
      const link = await openQuickTunnel(ctx.listen, endpoint.signal);
      links.set(endpoint.name, link);
      return { closed: link.closed, url: link.url };
    },
    async closeLink(endpoint) {
      const link = links.get(endpoint.name);
      links.delete(endpoint.name);
      await link?.close();
    },
    async ensure(endpoint) {
      if (!ctx || !endpoint.hostname)
        throw new Error('Cloudflare endpoint is not configured');
      const { settings, api } = await context(ctx);
      const { name, hostname, signal } = endpoint;
      const current = await ownership();
      const tunnel = await remoteTunnel(api, settings, signal);
      if (tunnel.status !== 'healthy')
        throw new IngressProviderError(
          'tunnel_unhealthy',
          'The Cloudflare Tunnel is not healthy.',
        );
      const { path, config, rules } = await readRules(api, settings, signal);
      const dnsPath = '/zones/' + settings.zoneId + '/dns_records';
      const rows = await dnsRows(api, dnsPath, hostname, signal);
      const marker = 'tsugimori ingress ' + current.marker;
      const [dns] = rows;
      const service = 'http://' + ctx.listen;
      const managed = current.routes[hostname];
      const existing = rules.filter((rule) => exactRule(rule, hostname));
      const previousService =
        'http://' + (ctx.config.webhookListen ?? '127.0.0.1:8789');
      const legacy =
        name === 'webhooks' &&
        dns?.comment === 'tsugimori webhook' &&
        dnsMatches(dns, settings.tunnelId) &&
        existing.length === 1 &&
        existing[0]?.service === previousService &&
        Object.keys(existing[0]).every(
          (key) =>
            ['hostname', 'service'].includes(key) ||
            (key === 'originRequest' &&
              !Object.keys(record(existing[0]?.originRequest)).length),
        );
      if (
        existing.length &&
        !legacy &&
        (!managed ||
          managed.tunnelId !== settings.tunnelId ||
          existing.length !== 1 ||
          !managedRule(existing[0]!, hostname, managed))
      )
        throw new IngressProviderError(
          'rule_conflict',
          `An unmanaged tunnel rule already uses ${hostname}.`,
        );
      if (
        rows.length &&
        (rows.length !== 1 ||
          !dns ||
          (!legacy && dns.comment !== marker) ||
          (managed?.dnsId && managed.dnsId !== dns.id) ||
          typeof dns.id !== 'string' ||
          !cloudflareId.test(dns.id))
      )
        throw new IngressProviderError(
          'dns_conflict',
          `An unmanaged DNS record already uses ${hostname}.`,
        );
      let aud: string | undefined;
      if (endpoint.audience === 'restricted') {
        if (!settings.accessTeam)
          throw new IngressProviderError(
            'access_team',
            'Configure the Cloudflare Access team domain.',
          );
        const preview =
          name.startsWith('preview.') && ctx.config.cloudflare?.previewDomain;
        aud = await ensureAccess(
          settings,
          api,
          endpoint,
          hostname,
          preview ? `pv-*.${preview}` : hostname,
        );
      } else {
        const apps = await list(
          api,
          applicationPath(settings.accountId),
          new URLSearchParams(),
          signal,
        );
        if (apps.some((app) => covers(app, hostname, hostname)))
          throw new IngressProviderError(
            'access_app_conflict',
            `A Cloudflare Access application covers ${hostname} and requires authentication.`,
          );
      }
      const next = withRule(rules, hostname, service);
      const owned: ManagedRoute = {
        name,
        service,
        tunnelId: settings.tunnelId,
        zoneId: settings.zoneId,
        dnsId: managed?.dnsId,
      };
      try {
        current.routes[hostname] = owned;
        await store!.save(current);
        if (!isDeepStrictEqual(next, rules)) {
          await api(
            path,
            'PUT',
            { config: { ...config, ingress: next } },
            signal,
          );
        }
        if (
          !dns ||
          dns.comment !== marker ||
          !dnsMatches(dns, settings.tunnelId)
        ) {
          const fields = {
            type: 'CNAME',
            name: hostname,
            content: settings.tunnelId.toLowerCase() + '.cfargotunnel.com',
            proxied: true,
            ttl: 1,
            comment: marker,
          };
          const response = await api(
            dns ? dnsPath + '/' + dns.id : dnsPath,
            dns ? 'PATCH' : 'POST',
            fields,
            signal,
          );
          const id = record(response.result).id ?? dns?.id;
          if (typeof id !== 'string' || !cloudflareId.test(id))
            throw new IngressProviderError(
              'cloudflare_response',
              'Cloudflare returned an invalid DNS record identifier.',
            );
          owned.dnsId = id;
        } else {
          owned.dnsId = dns.id as string;
        }
        await store!.save(current);
      } catch (error) {
        await removeRoute(
          hostname,
          settings,
          api,
          AbortSignal.timeout(20_000),
        ).catch(() => {});
        throw error;
      }
      if (aud) audiences.set(name, aud);
      else audiences.delete(name);
      active.set(name, endpoint);
      return { url: 'https://' + hostname };
    },
    async remove(endpoint, options) {
      audiences.delete(endpoint.name);
      active.delete(endpoint.name);
      if (!ctx || !endpoint.hostname) return;
      const { settings, api } = await context(ctx);
      await removeRoute(endpoint.hostname, settings, api, endpoint.signal);
      if (options?.unconfigured) {
        const preview =
          endpoint.name.startsWith('preview.') &&
          ctx.config.cloudflare?.previewDomain;
        await removeApp(
          preview ? `pv-*.${preview}` : endpoint.hostname,
          settings,
          api,
          endpoint.signal,
        );
      }
    },
    async verify(req, endpoint) {
      const jwt = req.headers['cf-access-jwt-assertion'];
      const aud = audiences.get(endpoint.name);
      const team = ctx?.config.cloudflare?.accessTeam?.replace(
        /\.cloudflareaccess\.com$/,
        '',
      );
      if (typeof jwt === 'string' && aud && team)
        return verifier?.(jwt, team, aud);
    },
    async checks(contextValue) {
      const items: CheckItem[] = [];
      try {
        const available =
          (await contextValue.runCommand(['cloudflared', '--version']))
            .exitCode === 0;
        if (!available) throw new Error('Quick Tunnels unavailable');
        items.push({
          id: 'cloudflared',
          title: 'Cloudflare Tunnel CLI',
          status: 'ok',
          detail: 'cloudflared is available.',
        });
      } catch {
        items.push({
          id: 'cloudflared',
          title: 'Cloudflare Tunnel CLI',
          status: 'warn',
          detail: 'cloudflared is unavailable. Quick previews cannot open.',
        });
      }
      if (
        !Object.values(contextValue.config.endpoints ?? {}).some(
          ({ hostname }) => hostname,
        ) &&
        !contextValue.config.cloudflare?.previewDomain
      )
        return items;
      const { settings, api } = await context(contextValue);
      const { signal } = contextValue;
      items.push(
        ...(await probePermissions(api, settings, contextValue.config, signal)),
      );
      items.push(await tunnelEdit(api, settings, signal));
      const ownershipFile = await objectStore(contextValue.workspace).read();
      const { rules } = await readRules(api, settings, signal);
      const hosts = new Map(
        [...active.values()].map(({ name, hostname }) => [hostname!, name]),
      );
      for (const [name, endpoint] of Object.entries(
        contextValue.config.endpoints ?? {},
      )) {
        if (endpoint.hostname && !endpoint.hostname.includes('*'))
          hosts.set(endpoint.hostname, name);
      }
      const apps = await list(
        api,
        applicationPath(settings.accountId),
        new URLSearchParams(),
        signal,
      );
      for (const [host, name] of hosts) {
        const owned = ownershipFile?.routes[host];
        const matches = rules.filter((rule) => exactRule(rule, host));
        const rows = await dnsRows(
          api,
          '/zones/' + settings.zoneId + '/dns_records',
          host,
          signal,
        );
        const routesClean = owned
          ? matches.length === 1 && managedRule(matches[0]!, host, owned)
          : !matches.length;
        const [dns] = rows;
        const dnsClean = owned
          ? rows.length === 1 &&
            dns &&
            dns.id === owned.dnsId &&
            dns.comment === 'tsugimori ingress ' + ownershipFile?.marker &&
            dnsMatches(dns, settings.tunnelId)
          : !rows.length;
        const wildcard =
          name.startsWith('preview.') &&
          contextValue.config.cloudflare?.previewDomain;
        const domain = wildcard ? `pv-*.${wildcard}` : host;
        const app = ownershipFile?.apps[domain];
        const conflict = apps.some(
          (row) =>
            covers(row, domain, host) &&
            (!app || row.id !== app.id || row.name !== app.name),
        );
        items.push({
          id: 'cloudflare-route-' + name,
          title: name + ' Cloudflare route',
          status:
            conflict || !routesClean || !dnsClean
              ? 'fail'
              : owned
                ? 'ok'
                : 'info',
          detail:
            [
              conflict &&
                'An unmanaged Cloudflare Access application covers the hostname.',
              !routesClean && 'Tunnel rule differs from the publication.',
              !dnsClean && 'DNS record differs from the publication.',
            ]
              .filter(Boolean)
              .join(' ') ||
            (owned ? 'Tunnel rule and DNS verified.' : 'Awaiting publication.'),
        });
      }
      const domain = contextValue.config.cloudflare?.previewDomain;
      if (domain) {
        const wildcard = `pv-*.${domain}`;
        const app = ownershipFile?.apps[wildcard];
        const conflict = apps.some(
          (row) =>
            covers(row, wildcard, 'pv-example.' + domain) &&
            (!app || row.id !== app.id || row.name !== app.name),
        );
        if (conflict)
          items.push({
            id: 'cloudflare-preview-access',
            title: 'Named preview Cloudflare Access',
            status: 'fail',
            detail:
              'An unmanaged Cloudflare Access application covers the preview hostname pattern.',
          });
      }
      return items;
    },
  };
}

function dnsRows(
  api: Api,
  path: string,
  hostname: string,
  signal: AbortSignal,
) {
  return list(
    api,
    path,
    new URLSearchParams({ 'name.exact': hostname }),
    signal,
  ).then((rows) =>
    rows.filter(
      ({ name }) => typeof name === 'string' && name.toLowerCase() === hostname,
    ),
  );
}

function dnsMatches(row: Record<string, unknown>, tunnelId: string) {
  return (
    row.type === 'CNAME' &&
    row.proxied === true &&
    typeof row.content === 'string' &&
    row.content.toLowerCase().replace(/\.$/, '') ===
      tunnelId.toLowerCase() + '.cfargotunnel.com'
  );
}
