import type {
  CheckItem,
  IngressConfig,
  IngressProviderContext,
  SetupStep,
} from '@tsugimori/plugin-sdk';

import {
  ingressHostnamePattern,
  IngressProviderError,
  serviceTokenPattern,
  SetupError,
} from '@tsugimori/plugin-sdk';

import {
  cloudflareApi,
  CloudflareApiError,
  cloudflareId,
  cloudflareToken,
  cloudflareTunnelId,
  defaultCloudflareTokenEnv,
  record,
} from './api.ts';

const envName = /^[A-Za-z_][A-Za-z0-9_]*$/;
export type Api = ReturnType<typeof cloudflareApi>;
type Locale = 'en' | 'zh-TW';
export interface CloudflareSettings {
  accessTeam?: string;
  accountId: string;
  tokenEnv: string;
  tunnelId: string;
  zoneId: string;
}
const messages = {
  en: {
    token:
      'Enter a Cloudflare API token with Cloudflare Tunnel Edit, DNS Edit, Zone Read, and Access: Apps and Policies Edit permissions. Add Access: Service Tokens Read if an allow list uses a service token.',
    tokenInvalid: 'Cloudflare did not verify the API token.',
    hostname:
      'Enter the public webhook hostname (for example hooks.example.com).',
    hostnameInvalid: 'Enter a valid DNS hostname.',
    noZone: 'No Cloudflare zone matches that hostname.',
    tunnel: 'Choose a healthy Cloudflare Tunnel.',
    noTunnel: 'No usable Cloudflare Tunnel found.',
  },
  'zh-TW': {
    token:
      '請輸入具備 Cloudflare Tunnel Edit、DNS Edit、Zone Read 與 Access: Apps and Policies Edit 權限的 Cloudflare API 權杖。',
    tokenInvalid: 'Cloudflare 無法驗證這個 API 權杖。',
    hostname: '請輸入完整的 Webhook 網域名稱（例如 hooks.example.com）。',
    hostnameInvalid: '請輸入有效的 DNS 網域名稱。',
    noZone: '找不到符合這個網域名稱的 Cloudflare DNS 區域。',
    tunnel: '請選擇一條運作正常的 Cloudflare Tunnel。',
    noTunnel: '找不到可用的 Cloudflare Tunnel',
  },
};

export function cloudflareSettings(value: unknown): CloudflareSettings {
  const {
    accountId,
    accessTeam,
    tokenEnv = defaultCloudflareTokenEnv,
    tunnelId,
    zoneId,
  } = record(value);
  if (
    typeof accountId !== 'string' ||
    !cloudflareId.test(accountId) ||
    typeof zoneId !== 'string' ||
    !cloudflareId.test(zoneId) ||
    typeof tunnelId !== 'string' ||
    !cloudflareTunnelId.test(tunnelId) ||
    typeof tokenEnv !== 'string' ||
    !envName.test(tokenEnv)
  )
    throw new IngressProviderError(
      'cloudflare_config',
      'Cloudflare ingress settings are incomplete. Run /ingress setup.',
      'Cloudflare 入口設定不完整。請執行 /ingress setup。',
    );
  const team =
    typeof accessTeam === 'string'
      ? accessTeam.replace(/\.cloudflareaccess\.com$/, '')
      : undefined;
  return { accountId, zoneId, tunnelId, tokenEnv, accessTeam: team };
}

async function verifyToken(api: Api, signal: AbortSignal) {
  const data = await api('/user/tokens/verify', 'GET', undefined, signal);
  if (record(data.result).status !== 'active')
    throw new IngressProviderError(
      'cloudflare_token',
      messages.en.tokenInvalid,
      messages['zh-TW'].tokenInvalid,
    );
}

export async function list(
  api: Api,
  path: string,
  query: URLSearchParams,
  signal: AbortSignal,
) {
  const items: Record<string, unknown>[] = [];
  for (let page = 1; page <= 1000; page++) {
    query.set('page', String(page));
    const data = await api(path + '?' + query, 'GET', undefined, signal);
    if (!Array.isArray(data.result))
      throw new IngressProviderError(
        'cloudflare_response',
        'Cloudflare returned an invalid listing.',
      );
    items.push(...data.result.map(record));
    const pages = record(data.result_info).total_pages;
    if (typeof pages !== 'number' || pages <= page) return items;
  }
  throw new IngressProviderError(
    'cloudflare_response',
    'Cloudflare returned too many pages.',
  );
}

async function discoverZone(api: Api, hostname: string, signal: AbortSignal) {
  const parts = hostname.split('.');
  for (let offset = 0; offset < parts.length - 1; offset++) {
    const name = parts.slice(offset).join('.');
    const zones = await list(
      api,
      '/zones',
      new URLSearchParams({ name }),
      signal,
    );
    const zone = zones.find((item) => item.name === name);
    const accountId = record(zone?.account).id;
    const zoneId = zone?.id;
    if (
      typeof accountId === 'string' &&
      cloudflareId.test(accountId) &&
      typeof zoneId === 'string' &&
      cloudflareId.test(zoneId)
    )
      return { zoneId, accountId };
  }
}

export function tunnelPath({
  accountId,
  tunnelId,
}: Pick<CloudflareSettings, 'accountId' | 'tunnelId'>) {
  return `/accounts/${accountId}/cfd_tunnel/${tunnelId}`;
}

export async function remoteTunnel(
  api: Api,
  settings: Pick<CloudflareSettings, 'accountId' | 'tunnelId'>,
  signal: AbortSignal,
) {
  const data = await api(tunnelPath(settings), 'GET', undefined, signal);
  const tunnel = record(data.result);
  if (tunnel.remote_config === false || tunnel.config_src === 'local')
    throw new IngressProviderError(
      'cloudflare_local_tunnel',
      'This tunnel uses a local configuration file. Migrate it to remote management at https://one.dash.cloudflare.com/ → Networks → Tunnels → select the tunnel → Migrate.',
      '這條 tunnel 是用本機設定檔管理的，tsugimori 沒辦法改它的路由。請到 Cloudflare 把它遷移成遠端管理：https://one.dash.cloudflare.com/ → Networks → Tunnels → 選這條 tunnel → Migrate',
    );
  if (tunnel.remote_config !== true && tunnel.config_src !== 'cloudflare')
    throw new IngressProviderError(
      'cloudflare_config',
      'Cloudflare did not identify the tunnel as remotely managed.',
      'Cloudflare 未確認這條 tunnel 採遠端管理。',
    );
  return tunnel;
}

function setupError(error: unknown, locale: Locale) {
  if (error instanceof IngressProviderError)
    return new SetupError(
      locale === 'zh-TW' ? (error.zh ?? error.message) : error.message,
    );
  return error;
}

export const setupSteps: SetupStep[] = [
  {
    id: 'cloudflare-token',
    title: 'Verify the Cloudflare API token',
    localized: { 'zh-TW': '驗證 Cloudflare API 權杖' },
    asks: [
      {
        text: 'Cloudflare API token',
        localized: { 'zh-TW': 'Cloudflare API 權杖' },
        secret: true,
      },
    ],
    saves: {
      text: 'saves the verified API token in the ingress provider’s private home',
      localized: {
        'zh-TW': '將通過驗證的 API 權杖儲存至 入口提供者的私有目錄',
      },
    },
    async run(ctx) {
      const locale = ctx.locale ?? 'en';
      const m = messages[locale];
      const token = (await ctx.prompt({ text: m.token, secret: true })).trim();
      if (!/^[!-~]+$/.test(token)) throw new SetupError(m.tokenInvalid);
      const current = ctx.ingress?.cloudflare?.tokenEnv;
      const tokenEnv =
        typeof current === 'string' && envName.test(current)
          ? current
          : defaultCloudflareTokenEnv;
      try {
        await verifyToken(cloudflareApi(token, ctx.fetch), ctx.signal);
      } catch (error) {
        ctx.signal.throwIfAborted();
        throw setupError(error, locale);
      }
      ctx.writeCredential(tokenEnv, token);
      ctx.writeConfig({
        ingress: { cloudflare: { ...ctx.ingress?.cloudflare, tokenEnv } },
      });
    },
  },
  {
    id: 'cloudflare-hostname',
    title: 'Choose the public hostname',
    localized: { 'zh-TW': '選擇公開的網域名稱' },
    asks: [
      { text: 'Public hostname', localized: { 'zh-TW': '公開的網域名稱' } },
    ],
    async run(ctx) {
      const m = messages[ctx.locale ?? 'en'];
      const hostname = (await ctx.prompt({ text: m.hostname }))
        .trim()
        .toLowerCase();
      if (
        typeof hostname !== 'string' ||
        !ingressHostnamePattern.test(hostname)
      )
        throw new SetupError(m.hostnameInvalid);
      ctx.writeConfig({
        ingress: {
          endpoints: {
            ...ctx.ingress?.endpoints,
            webhooks: { ...ctx.ingress?.endpoints?.webhooks, hostname },
          },
        },
      });
    },
  },
  {
    id: 'cloudflare-tunnel',
    title: 'Discover the DNS zone and choose a remotely managed tunnel',
    localized: { 'zh-TW': '尋找 DNS 區域並選擇遠端管理的 tunnel' },
    asks: [
      {
        text: 'Choose a tunnel if several are healthy',
        localized: { 'zh-TW': '有多條運作正常的 tunnel 時選擇一條' },
      },
    ],
    retryFrom: 'cloudflare-hostname',
    async run(ctx) {
      const locale = ctx.locale ?? 'en';
      const m = messages[locale];
      const hostname = ctx.ingress?.endpoints?.webhooks?.hostname;
      const { tokenEnv } = record(ctx.ingress?.cloudflare);
      if (
        typeof hostname !== 'string' ||
        !ingressHostnamePattern.test(hostname)
      )
        throw new SetupError(m.hostnameInvalid);
      const token = cloudflareToken(
        ctx.credential,
        typeof tokenEnv === 'string' ? tokenEnv : undefined,
      );
      if (!token) throw new SetupError(m.tokenInvalid);
      const api = cloudflareApi(token, ctx.fetch);
      try {
        let zone: Awaited<ReturnType<typeof discoverZone>>;
        try {
          zone = await discoverZone(api, hostname, ctx.signal);
        } catch (error) {
          if (
            !(error instanceof CloudflareApiError) ||
            ![401, 403].includes(error.status)
          )
            throw error;
          const { accountId, zoneId } = ctx.ingress?.cloudflare ?? {};
          if (!accountId || !zoneId)
            throw new SetupError(
              'Could not verify Cloudflare permission Zone Read.',
            );
          zone = { accountId, zoneId };
        }
        if (!zone) throw new SetupError(m.noZone);
        const permissionChecks = await probePermissions(
          api,
          zone,
          ctx.ingress!,
          ctx.signal,
        );
        const tunnelRead = permissionChecks.find(
          ({ id }) => id === 'cloudflare-tunnel',
        );
        const tunnels = (
          tunnelRead?.status === 'fail'
            ? []
            : await list(
                api,
                `/accounts/${zone.accountId}/cfd_tunnel`,
                new URLSearchParams({ is_deleted: 'false' }),
                ctx.signal,
              )
        ).filter(
          ({ id, name, status, deleted_at }) =>
            typeof id === 'string' &&
            cloudflareTunnelId.test(id) &&
            typeof name === 'string' &&
            status === 'healthy' &&
            !deleted_at,
        );
        const candidate = tunnels[0]?.id;
        if (typeof candidate === 'string')
          permissionChecks.push(
            await tunnelEdit(api, { ...zone, tunnelId: candidate }, ctx.signal),
          );
        const missing = [
          ...new Set(
            permissionChecks
              .filter(({ status }) => status === 'fail')
              .map(({ detail }) => detail),
          ),
        ];
        if (missing.length) throw new SetupError(missing.join(' '));
        if (!tunnels.length) throw new SetupError(m.noTunnel);
        const choices = tunnels.map(({ id, name }) => ({
          value: id as string,
          label: String(name).replace(/\s+/gu, ' ').slice(0, 100),
        }));
        const tunnelId =
          choices.length === 1
            ? choices[0]!.value
            : (await ctx.prompt({ text: m.tunnel, choices }))
                .trim()
                .toLowerCase();
        if (
          !choices.some(
            ({ value }) => value.toLowerCase() === tunnelId.toLowerCase(),
          )
        )
          throw new SetupError(m.noTunnel);
        await remoteTunnel(api, { ...zone, tunnelId }, ctx.signal);
        const edit = await tunnelEdit(api, { ...zone, tunnelId }, ctx.signal);
        if (edit.status === 'fail') throw new SetupError(edit.detail);
        ctx.writeConfig({
          ingress: {
            cloudflare: { ...ctx.ingress?.cloudflare, ...zone, tunnelId },
          },
        });
      } catch (error) {
        ctx.signal.throwIfAborted();
        throw setupError(error, locale);
      }
    },
  },
];

async function checked(
  id: string,
  title: string,
  run: () => Promise<unknown>,
): Promise<CheckItem> {
  try {
    await run();
    return { id, title, status: 'ok', detail: title + ' verified.' };
  } catch {
    return {
      id,
      title,
      status: 'fail',
      detail: 'Could not verify Cloudflare permission ' + title + '.',
    };
  }
}

// Invalid requests reach permission checks without changing existing objects.
async function canEdit(
  api: Api,
  path: string,
  method: string,
  body: object,
  signal: AbortSignal,
) {
  try {
    await api(path, method, body, signal);
  } catch (error) {
    if (
      error instanceof CloudflareApiError &&
      [400, 422].includes(error.status)
    )
      return;
    throw error;
  }
}

export function tunnelEdit(
  api: Api,
  settings: Pick<CloudflareSettings, 'accountId' | 'tunnelId'>,
  signal: AbortSignal,
) {
  return checked('cloudflare-tunnel-edit', 'Cloudflare Tunnel Edit', () =>
    canEdit(
      api,
      tunnelPath(settings) + '/configurations',
      'PUT',
      { config: false },
      signal,
    ),
  );
}

export async function probePermissions(
  api: Api,
  { accountId, zoneId }: Pick<CloudflareSettings, 'accountId' | 'zoneId'>,
  config: Readonly<IngressConfig>,
  signal: AbortSignal,
) {
  const account = '/accounts/' + accountId;
  const checks = [
    checked('cloudflare-zone-read', 'Zone Read', () =>
      api('/zones/' + zoneId, 'GET', undefined, signal),
    ),
    checked('cloudflare-tunnel', 'Cloudflare Tunnel Edit', () =>
      api(account + '/cfd_tunnel?is_deleted=false', 'GET', undefined, signal),
    ),
    checked('cloudflare-dns-edit', 'DNS Edit', () =>
      canEdit(
        api,
        '/zones/' + zoneId + '/dns_records',
        'POST',
        { type: false },
        signal,
      ),
    ),
    checked('cloudflare-access-edit', 'Access: Apps and Policies Edit', () =>
      canEdit(api, account + '/access/apps', 'POST', { type: false }, signal),
    ),
  ];
  const restricted = Object.entries(config.endpoints ?? {}).filter(
    ([name]) =>
      name !== 'webhooks' &&
      (name !== 'preview' || Boolean(config.cloudflare?.previewDomain)),
  );
  if (config.cloudflare?.previewDomain && !config.endpoints?.preview)
    restricted.push(['preview', {}]);
  if (
    restricted.some(([, { allow }]) =>
      (allow ?? ['owner']).some(
        (id) =>
          serviceTokenPattern.test(id) ||
          (id === 'owner' && config.owner?.serviceToken),
      ),
    )
  )
    checks.push(
      checked(
        'cloudflare-service-tokens-read',
        'Access: Service Tokens Read',
        () =>
          api(
            account + '/access/service_tokens?per_page=5',
            'GET',
            undefined,
            signal,
          ),
      ),
    );
  return Promise.all(checks);
}

export async function context(ctx: IngressProviderContext) {
  const configured = ctx.config.cloudflare;
  const token = cloudflareToken(ctx.credential, configured?.tokenEnv);
  if (!token)
    throw new IngressProviderError(
      'cloudflare_token',
      messages.en.tokenInvalid,
      messages['zh-TW'].tokenInvalid,
    );
  const api = cloudflareApi(token, ctx.fetch);
  let accountId: unknown = configured?.accountId;
  const zoneId = configured?.zoneId;
  if (!accountId && zoneId && cloudflareId.test(zoneId)) {
    const data = await api('/zones/' + zoneId, 'GET', undefined, ctx.signal);
    accountId = record(record(data.result).account).id;
  }
  return { settings: cloudflareSettings({ ...configured, accountId }), api };
}
