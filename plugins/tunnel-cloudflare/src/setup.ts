import type {
  CheckItem,
  IngressConfig,
  IngressProviderContext,
  SetupContext,
  SetupStep,
} from '@tsugimori/plugin-sdk';

import {
  ingressHostnamePattern,
  IngressProviderError,
  linkPart,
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

const apiTokens = 'https://dash.cloudflare.com/profile/api-tokens';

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
    token: `Enter a Cloudflare API token with Cloudflare Tunnel Edit, DNS Edit, Zone Read, and Access: Apps and Policies Edit permissions. Add Access: Service Tokens Read if an allow list uses a service token. Create one at ${linkPart(apiTokens)}`,
    tokenInvalid: `The Cloudflare API token is invalid or revoked. Create a new one at ${linkPart(apiTokens)} and run /setup login ingress with it.`,
    domain:
      'Enter the domain your endpoints live under (for example example.com).',
    domainInvalid: 'Enter a valid DNS domain.',
    noZone: 'No Cloudflare zone matches the endpoint hostnames or domain.',
    tunnel: 'Choose a healthy Cloudflare Tunnel.',
    noTunnel: 'No usable Cloudflare Tunnel found.',
  },
  'zh-TW': {
    token: `請輸入具備 Cloudflare Tunnel Edit、DNS Edit、Zone Read 與 Access: Apps and Policies Edit 權限的 Cloudflare API 權杖。如果允許清單使用服務權杖，也需要 Access: Service Tokens Read 權限。可在此建立：${linkPart(apiTokens)}`,
    tokenInvalid: `Cloudflare API 權杖無效或已撤銷。請在 ${linkPart(apiTokens)} 建立新權杖，再用它執行 /setup login ingress。`,
    domain: '請輸入入口端點所在的網域（例如 example.com）。',
    domainInvalid: '請輸入有效的 DNS 網域名稱。',
    noZone: '找不到符合端點主機名稱或網域的 Cloudflare DNS 區域。',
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
      'Cloudflare ingress settings are incomplete. Run /setup add ingress.',
      'Cloudflare 入口設定不完整。請執行 /setup add ingress。',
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
        'Cloudflare 傳回無效的清單。',
      );
    items.push(...data.result.map(record));
    const pages = record(data.result_info).total_pages;
    if (typeof pages !== 'number' || pages <= page) return items;
  }
  throw new IngressProviderError(
    'cloudflare_response',
    'Cloudflare returned too many pages.',
    'Cloudflare 傳回過多頁的清單。',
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
  if (remoteManagement(tunnel) === false)
    throw new IngressProviderError(
      'cloudflare_local_tunnel',
      'This tunnel uses a local configuration file. Migrate it to remote management at https://one.dash.cloudflare.com/ → Networks → Tunnels → select the tunnel → Migrate.',
      '這條 tunnel 是用本機設定檔管理的，tsugimori 沒辦法改它的路由。請到 Cloudflare 把它遷移成遠端管理：https://one.dash.cloudflare.com/ → Networks → Tunnels → 選這條 tunnel → Migrate',
    );
  if (!remoteManagement(tunnel))
    throw new IngressProviderError(
      'cloudflare_config',
      'Cloudflare did not identify the tunnel as remotely managed.',
      'Cloudflare 未確認這條 tunnel 採遠端管理。',
    );
  return tunnel;
}

function remoteManagement(tunnel: Record<string, unknown>) {
  if (tunnel.remote_config === false || tunnel.config_src === 'local')
    return false;
  if (tunnel.remote_config === true || tunnel.config_src === 'cloudflare')
    return true;
}

function configured(settings: IngressConfig['cloudflare']) {
  return Boolean(settings?.accountId && settings.zoneId && settings.tunnelId);
}

function requirePermissions(checks: readonly CheckItem[], locale: Locale) {
  const failures = checks
    .filter(({ status }) => status === 'fail')
    .map(({ detail, localized }) =>
      locale === 'zh-TW' ? (localized?.[locale]?.detail ?? detail) : detail,
    );
  if (failures.length) throw new SetupError([...new Set(failures)].join(' '));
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
    title: 'Verify the Cloudflare API token and configured permissions',
    localized: { 'zh-TW': '驗證 Cloudflare API 權杖與現有設定的權限' },
    asks: [
      {
        text: 'Cloudflare API token',
        localized: { 'zh-TW': 'Cloudflare API 權杖' },
        secret: true,
      },
    ],
    saves: {
      text: 'saves the API token in the ingress provider’s private home after verification',
      localized: {
        'zh-TW': '驗證通過後，將 API 權杖儲存至入口提供者的私有目錄',
      },
    },
    async run(ctx) {
      const locale = ctx.locale ?? 'en';
      const m = messages[locale];
      const token = (await ctx.prompt({ text: m.token, secret: true })).trim();
      if (!/^[!-~]+$/.test(token)) throw new SetupError(m.tokenInvalid);
      const ingress = ctx.ingress!;
      const current = ingress.cloudflare;
      const tokenEnv =
        current?.tokenEnv && envName.test(current.tokenEnv)
          ? current.tokenEnv
          : defaultCloudflareTokenEnv;
      const api = cloudflareApi(token, ctx.fetch);
      try {
        await verifyToken(api, ctx.signal);
        if (configured(current)) {
          const settings = cloudflareSettings(current);
          const [checks, edit] = await Promise.all([
            probePermissions(api, settings, ingress, ctx.signal),
            tunnelEdit(api, settings, ctx.signal),
          ]);
          requirePermissions([...checks, edit], locale);
        }
      } catch (error) {
        ctx.signal.throwIfAborted();
        throw setupError(error, locale);
      }
      ctx.writeCredential(tokenEnv, token);
      if (!configured(current))
        ctx.writeConfig({ ingress: { cloudflare: { ...current, tokenEnv } } });
    },
  },
  {
    id: 'cloudflare-tunnel',
    title: 'Find the DNS zone and tunnel if settings are incomplete',
    localized: { 'zh-TW': '設定不完整時尋找 DNS 區域與 tunnel' },
    asks: [
      {
        text: 'Domain if no endpoint hostname is configured',
        localized: { 'zh-TW': '未設定端點主機名稱時輸入網域' },
      },
      {
        text: 'Choose a tunnel if several are healthy',
        localized: { 'zh-TW': '有多條運作正常的 tunnel 時選擇一條' },
      },
    ],
    saves: {
      text: 'saves the Cloudflare account, zone, and tunnel for first-time setup',
      localized: {
        'zh-TW': '初次設定時儲存 Cloudflare 帳戶、DNS 區域與 tunnel',
      },
    },
    async run(ctx) {
      const ingress = ctx.ingress!;
      const current = ingress.cloudflare;
      if (configured(current)) return;
      const locale = ctx.locale ?? 'en';
      const m = messages[locale];
      const token = cloudflareToken(ctx.credential, current?.tokenEnv);
      if (!token) throw new SetupError(m.tokenInvalid);
      const api = cloudflareApi(token, ctx.fetch);
      try {
        const zone = await setupZone(ctx, api, ingress);
        if (!zone) throw new SetupError(m.noZone);
        requirePermissions(
          await probePermissions(api, zone, ingress, ctx.signal),
          locale,
        );
        const tunnelId =
          current?.tunnelId ?? (await chooseTunnel(ctx, api, zone.accountId));
        await remoteTunnel(api, { ...zone, tunnelId }, ctx.signal);
        requirePermissions(
          [await tunnelEdit(api, { ...zone, tunnelId }, ctx.signal)],
          locale,
        );
        ctx.writeConfig({
          ingress: {
            cloudflare: { ...current, ...zone, tunnelId },
          },
        });
      } catch (error) {
        ctx.signal.throwIfAborted();
        throw setupError(error, locale);
      }
    },
  },
];

async function setupZone(ctx: SetupContext, api: Api, ingress: IngressConfig) {
  const { accountId, zoneId } = ingress.cloudflare ?? {};
  if (zoneId && accountId) return { zoneId, accountId };
  if (zoneId) {
    const data = await api('/zones/' + zoneId, 'GET', undefined, ctx.signal);
    const id = record(record(data.result).account).id;
    if (typeof id === 'string' && cloudflareId.test(id))
      return { zoneId, accountId: id };
    return;
  }
  const hostnames = [
    ingress.endpoints?.webhooks?.hostname,
    ...Object.values(ingress.endpoints ?? {}).map(({ hostname }) => hostname),
  ].filter((hostname): hostname is string => Boolean(hostname));
  const m = messages[ctx.locale ?? 'en'];
  if (!hostnames.length) {
    const domain = (await ctx.prompt({ text: m.domain })).trim().toLowerCase();
    if (!ingressHostnamePattern.test(domain))
      throw new SetupError(m.domainInvalid);
    hostnames.push(domain);
  }
  for (const hostname of new Set(
    hostnames.map((host) => host.toLowerCase().replace(/^pv-\*\./, '')),
  )) {
    const zone = await discoverZone(api, hostname, ctx.signal);
    if (zone) return zone;
  }
}

async function chooseTunnel(ctx: SetupContext, api: Api, accountId: string) {
  const { signal } = ctx;
  const choices = [];
  const tunnels = await list(
    api,
    `/accounts/${accountId}/cfd_tunnel`,
    new URLSearchParams({ is_deleted: 'false' }),
    signal,
  );
  for (const tunnel of tunnels) {
    const { id, name, status, deleted_at } = tunnel;
    if (
      typeof id !== 'string' ||
      !cloudflareTunnelId.test(id) ||
      typeof name !== 'string' ||
      status !== 'healthy' ||
      deleted_at
    )
      continue;
    const remote =
      remoteManagement(tunnel) ??
      remoteManagement(
        record(
          (
            await api(
              tunnelPath({ accountId, tunnelId: id }),
              'GET',
              undefined,
              signal,
            )
          ).result,
        ),
      );
    if (remote)
      choices.push({
        value: id,
        label: name.replace(/\s+/gu, ' ').slice(0, 100),
      });
  }
  const m = messages[ctx.locale ?? 'en'];
  if (!choices.length) throw new SetupError(m.noTunnel);
  if (choices.length === 1) return choices[0]!.value;
  const selection = (await ctx.prompt({ text: m.tunnel, choices }))
    .trim()
    .toLowerCase();
  const selected = choices.find(
    ({ value }) => value.toLowerCase() === selection,
  );
  if (!selected) throw new SetupError(m.noTunnel);
  return selected.value;
}

async function checked(
  id: string,
  title: string,
  run: () => Promise<unknown>,
): Promise<CheckItem> {
  try {
    await run();
    return {
      id,
      title,
      status: 'ok',
      detail: `Cloudflare permission ${title} verified.`,
      localized: {
        'zh-TW': { title, detail: `已驗證 Cloudflare 的 ${title} 權限。` },
      },
    };
  } catch (error) {
    const reason = error instanceof IngressProviderError ? error : undefined;
    const zh = `無法驗證 Cloudflare 的 ${title} 權限。`;
    return {
      id,
      title,
      status: 'fail',
      detail:
        `Could not verify Cloudflare permission ${title}.` +
        (reason ? ' ' + reason.message : ''),
      localized: {
        'zh-TW': {
          title,
          hint: zh,
          detail: zh + (reason ? ' ' + (reason.zh ?? reason.message) : ''),
        },
      },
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
      error.code !== 'cloudflare_token' &&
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
