/**
 * Anthropic API key checks shared by the gateway's Claude agent setup and the
 * runner's relayed Claude login. The format check is only a coarse filter: a
 * key is verified with one free token-counting request.
 */

/** Any `sk-ant-` key; the sub-prefix (`api`, `usr`, …) is not listed. */
export const anthropicKeyPattern = /^sk-ant-[0-9A-Za-z_-]{20,}$/u;
/** A workspace ID as Claude Console shows it. */
export const anthropicWorkspacePattern = /^wrkspc_[A-Za-z0-9]+$/u;

/**
 * The `ANTHROPIC_CUSTOM_HEADERS` value that makes the Claude CLI send
 * `anthropic-workspace-id` with every request, or undefined without one.
 */
export function anthropicWorkspaceHeaders(workspaceId?: string) {
  return workspaceId ? `anthropic-workspace-id: ${workspaceId}` : undefined;
}

/** A minimal fetch, so the runner can supply its own proxied transport. */
export type AnthropicProbeFetch = (
  url: string,
  init: {
    body: string;
    headers: Record<string, string>;
    method: 'POST';
    signal?: AbortSignal;
  },
) => Promise<{ status: number; text(): Promise<string> }>;

/**
 * How a key answered the probe: `ok`; `workspace` when an organization-wide
 * key needs a workspace ID; `workspace_not_found` when the given workspace is
 * out of the key's reach or malformed; `model_not_found` (404 for the model
 * ID the check used, `model` names it); `rejected` (401); `forbidden` (403,
 * the key's role or scope cannot call Claude); `unverified` for a network
 * error, 429, 5xx or any other answer, with the status or error code.
 */
export type AnthropicKeyProbe =
  | { message: string; model: string; result: 'model_not_found' }
  | { message: string; result: 'forbidden' }
  | { result: 'ok' }
  | { message: string; result: 'rejected' }
  | { message: string; result: 'unverified'; status: string }
  | { message: string; result: 'workspace' }
  | { message: string; result: 'workspace_not_found' };

/**
 * What one check sent and got back, for the trace and the log: the HTTP
 * status (or the transport error code), the API error type and message with
 * any key removed, the model, whether the workspace header went along, and
 * the branch the answer took (`result`). It holds no key.
 */
export type AnthropicProbeRecord = {
  errorMessage: null | string;
  errorType: null | string;
  model: string;
  result: AnthropicKeyProbe['result'];
  status: number | string;
  workspaceHeader: boolean;
};

/** Removes the probed key, and any other `sk-ant-` key, from API text. */
function withoutKeys(text: string, key: string) {
  return text
    .split(key)
    .join('[redacted]')
    .replace(/sk-ant-[0-9A-Za-z_-]+/gu, '[redacted]');
}

export const anthropicProbeUrl =
  'https://api.anthropic.com/v1/messages/count_tokens';
/** The model of the check when the agent names none. */
export const anthropicProbeDefaultModel = 'claude-opus-5-5';

/**
 * The model the check counts tokens for: the agent's configured model when it
 * is an API model ID (`claude-…`, a context suffix such as `[1m]` removed),
 * else {@link anthropicProbeDefaultModel}. CLI aliases such as `opus` and
 * `default` are not API model IDs.
 */
export function anthropicProbeModel(configured?: null | string) {
  const id = configured?.trim().replace(/\[[^\]]*\]$/u, '');
  return id && /^claude-[0-9A-Za-z.-]+$/u.test(id)
    ? id
    : anthropicProbeDefaultModel;
}

function apiError(text: string) {
  try {
    const body = JSON.parse(text) as {
      error?: { message?: unknown; type?: unknown };
    };
    if (typeof body.error?.message === 'string')
      return {
        message: body.error.message.slice(0, 500),
        type: typeof body.error.type === 'string' ? body.error.type : '',
      };
  } catch {
    // Not JSON: fall back to the raw text.
  }
  return { message: text.trim().slice(0, 500), type: '' };
}

function transportCode(error: unknown) {
  for (let value = error, depth = 0; value && depth < 5; depth += 1) {
    if (
      value instanceof Error &&
      'code' in value &&
      typeof value.code === 'string'
    )
      return value.code;
    value = value instanceof Error ? value.cause : undefined;
  }
  return error instanceof Error && error.name === 'TimeoutError'
    ? 'timeout'
    : 'network';
}

/**
 * Verifies a key with `POST /v1/messages/count_tokens`, which is free and
 * needs the same Messages permission as a chat turn, so a 403 here means the
 * chat would be refused too. Only setup calls it, never a chat turn.
 */
export async function probeAnthropicKey(
  fetch: AnthropicProbeFetch,
  key: string,
  {
    model = anthropicProbeDefaultModel,
    signal,
    workspaceId,
  }: { model?: string; signal?: AbortSignal; workspaceId?: string } = {},
): Promise<AnthropicKeyProbe & { record: AnthropicProbeRecord }> {
  const answer = await askAnthropic(fetch, key, model, workspaceId, signal);
  const message =
    'message' in answer.probe
      ? withoutKeys(answer.probe.message, key)
      : undefined;
  return {
    ...answer.probe,
    ...(message !== undefined && { message }),
    record: {
      result: answer.probe.result,
      status: answer.status,
      errorType: answer.errorType || null,
      errorMessage: message ?? null,
      model,
      workspaceHeader: Boolean(workspaceId),
    },
  } as AnthropicKeyProbe & { record: AnthropicProbeRecord };
}

async function askAnthropic(
  fetch: AnthropicProbeFetch,
  key: string,
  model: string,
  workspaceId: string | undefined,
  signal: AbortSignal | undefined,
): Promise<{
  errorType: string;
  probe: AnthropicKeyProbe;
  status: number | string;
}> {
  let status: number;
  let text: string;
  try {
    const response = await fetch(anthropicProbeUrl, {
      method: 'POST',
      headers: {
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
        'x-api-key': key,
        ...(workspaceId && { 'anthropic-workspace-id': workspaceId }),
      },
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: 'hi' }],
      }),
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(20_000)])
        : AbortSignal.timeout(20_000),
    });
    status = response.status;
    text = await response.text();
  } catch (error) {
    signal?.throwIfAborted();
    const code = transportCode(error);
    return {
      status: code,
      errorType: '',
      probe: {
        result: 'unverified',
        status: code,
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
  const { message, type } = apiError(text);
  const answer = (probe: AnthropicKeyProbe) => ({
    status,
    errorType: status >= 200 && status < 300 ? '' : type,
    probe,
  });
  if (status >= 200 && status < 300) return answer({ result: 'ok' });
  const aboutWorkspace = /anthropic-workspace-id|workspace/iu.test(message);
  if (status === 401) return answer({ result: 'rejected', message });
  if (status === 403) return answer({ result: 'forbidden', message });
  // A missing model answers 404 `not_found_error` with `model: <id>`.
  if (
    status === 404 &&
    (type === 'not_found_error' || type === '') &&
    /\bmodel\b/iu.test(message) &&
    !aboutWorkspace
  )
    return answer({ result: 'model_not_found', model, message });
  if (workspaceId && aboutWorkspace && (status === 404 || status === 400))
    return answer({ result: 'workspace_not_found', message });
  // Any 400 that names a workspace asks for one; the wording may change.
  if (!workspaceId && status === 400 && aboutWorkspace)
    return answer({ result: 'workspace', message });
  return answer({ result: 'unverified', status: String(status), message });
}
