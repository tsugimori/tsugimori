import { IngressProviderError } from '@tsugimori/plugin-sdk';

export const defaultCloudflareTokenEnv = 'CLOUDFLARE_API_TOKEN';
export const cloudflareId = /^[\da-f]{32}$/i;
export const cloudflareTunnelId =
  /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function record(value: unknown) {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function cloudflareToken(
  credential: (name: string) => string | undefined,
  name = defaultCloudflareTokenEnv,
) {
  return credential(name);
}

export function cloudflareApi(
  token: string,
  fetch: typeof globalThis.fetch = globalThis.fetch,
) {
  return async (
    path: string,
    method = 'GET',
    body?: object,
    signal?: AbortSignal,
  ) => {
    const timeout = AbortSignal.timeout(8_000);
    let response: Response;
    try {
      response = await fetch('https://api.cloudflare.com/client/v4' + path, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: body ? JSON.stringify(body) : undefined,
        redirect: 'error',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (error) {
      signal?.throwIfAborted();
      throw new IngressProviderError(
        'cloudflare_unreachable',
        'Could not reach the Cloudflare API.',
        '無法連線到 Cloudflare API。',
        { cause: error },
      );
    }
    if (method === 'DELETE' && response.status === 404) return {};
    const retryAfterMs =
      response.status === 429
        ? retryDelay(response.headers.get('Retry-After'))
        : undefined;
    let data: Record<string, unknown>;
    try {
      data = record(await response.json());
    } catch {
      throw new CloudflareApiError(response.status, undefined, retryAfterMs);
    }
    if (!response.ok || data.success !== true) {
      const first = record(
        Array.isArray(data.errors) ? data.errors[0] : undefined,
      );
      const code = typeof first.code === 'number' ? first.code : undefined;
      const message =
        typeof first.message === 'string'
          ? first.message
              .replaceAll(token, '[redacted]')
              .replace(/\s+/gu, ' ')
              .trim()
          : undefined;
      throw new CloudflareApiError(
        response.status,
        code,
        retryAfterMs,
        message,
      );
    }
    return data;
  };
}

function retryDelay(header: string | null) {
  if (!header?.trim()) return;
  const value = header.trim();
  const delay = /^\d+$/.test(value)
    ? Number(value) * 1000
    : Date.parse(value) - Date.now();
  if (Number.isFinite(delay))
    return Math.min(8.64e15 - Date.now(), Math.max(0, delay));
}

export class CloudflareApiError extends IngressProviderError {
  readonly status: number;

  constructor(
    status: number,
    apiCode?: number,
    retryAfterMs?: number,
    apiMessage?: string,
  ) {
    const code = apiCode ?? status;
    const detail =
      (apiCode === undefined ? 'HTTP ' + status : String(apiCode)) +
      (apiMessage ? ': ' + apiMessage : '');
    const invalid = [401, 1000, 9109].includes(code) || status === 401;
    super(
      invalid ? 'cloudflare_token' : 'cloudflare_api',
      `Cloudflare API error ${detail}.` +
        (invalid
          ? ' The API token is invalid or revoked. Run /setup login ingress with a new token.'
          : ''),
      `Cloudflare API 錯誤 ${detail}。` +
        (invalid
          ? ' API 權杖無效或已撤銷。請使用新權杖執行 /setup login ingress。'
          : ''),
      { apiCode: code, apiMessage, retryAfterMs },
    );
    this.status = status;
  }
}
