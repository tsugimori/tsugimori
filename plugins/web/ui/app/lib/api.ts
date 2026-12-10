/** A failed console API request, with what the error view shows and copies. */
export class ApiError extends Error {
  /** The server's error key, such as `notFound` or `forbidden`. */
  readonly key: string;
  readonly path: string;
  /** HTTP status; 0 when the request did not reach the server. */
  readonly status: number;
  readonly at: number;
  readonly body: unknown;
  readonly detail?: string;

  constructor(
    path: string,
    status: number,
    key: string,
    body: unknown = null,
    detail?: string,
  ) {
    super(`${status || 'network'} ${path}: ${key}`);
    this.key = key;
    this.path = path;
    this.status = status;
    this.at = Date.now();
    this.body = body;
    this.detail = detail;
  }
}

async function request<T>(path: string, init: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, init);
  } catch (error) {
    if (init.signal?.aborted) throw error;
    throw new ApiError(path, 0, 'network');
  }
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const failure = (body ?? {}) as { detail?: string; error?: string };
    throw new ApiError(
      path,
      response.status,
      failure.error ?? 'internal',
      body,
      failure.detail,
    );
  }
  return body as T;
}

/** GETs a console API path such as `/api/develop`. */
export function getJson<T>(path: string, signal?: AbortSignal) {
  return request<T>(path, { signal });
}

/** POSTs a JSON body to a console write API. */
export function postJson<T = { ok: true }>(path: string, body: unknown) {
  return request<T>(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}
