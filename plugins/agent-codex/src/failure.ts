import { AgentFailure } from '@tsugimori/plugin-sdk';

import { asRecord, reasoningEffortError, RpcError } from './app-server.ts';

const errorCodes: Readonly<Record<string, string>> = {
  accountOnHold: 'account_on_hold',
  apiKeySpendLimitExceeded: 'billing_error',
  badRequest: 'invalid_request',
  bioPolicy: 'refusal',
  cloudCredentialError: 'cloud_credential_error',
  contextWindowExceeded: 'invalid_request',
  cyberPolicy: 'refusal',
  flexUnavailable: 'overloaded',
  inferenceHookDenied: 'verification_required',
  internalServerError: 'server_error',
  invalidPrompt: 'invalid_request',
  maxOutputTokens: 'max_output_tokens',
  misalignmentPolicyViolation: 'refusal',
  modelNotFound: 'model_not_found',
  oauthOrgNotAllowed: 'oauth_org_not_allowed',
  organizationSpendLimitExceeded: 'billing_error',
  other: 'unknown',
  policyCapacityUnavailable: 'overloaded',
  projectSpendLimitExceeded: 'billing_error',
  rateLimitExceeded: 'rate_limit',
  refusal: 'refusal',
  sandboxError: 'sandbox_error',
  serverOverloaded: 'overloaded',
  sessionBudgetExceeded: 'billing_error',
  threadRollbackFailed: 'invalid_request',
  tooManyDenials: 'permission_denied',
  unauthorized: 'authentication_failed',
  usageLimitExceeded: 'rate_limit',
  verificationRequired: 'verification_required',
};

function httpCode(status: unknown) {
  if (typeof status !== 'number') return;
  if (status === 401) return 'authentication_failed';
  if (status === 402) return 'billing_error';
  if (status === 403) return 'verification_required';
  if (status === 404) return 'model_not_found';
  if (status === 429) return 'rate_limit';
  if (status === 503 || status === 529) return 'overloaded';
  if (status >= 500) return 'server_error';
  if (status >= 400 && status !== 408) return 'invalid_request';
}

function failureCode(error: Record<string, unknown>) {
  const info = error.codexErrorInfo;
  const tag = typeof info === 'string' ? info : Object.keys(asRecord(info))[0];
  if (!tag) return httpCode(error.httpStatusCode);
  if (Object.hasOwn(errorCodes, tag)) return errorCodes[tag];
  const details = asRecord(asRecord(info)[tag]);
  const status = httpCode(details.httpStatusCode ?? error.httpStatusCode);
  switch (tag) {
    case 'httpConnectionFailed':
    case 'responseStreamConnectionFailed':
    case 'responseStreamDisconnected':
    case 'responseTooManyFailedAttempts':
      return status ?? 'network';
  }
  return status;
}

function retryAfter(error: Record<string, unknown>) {
  const info = asRecord(error.codexErrorInfo);
  const retryAfterMs =
    error.retryAfterMs ?? asRecord(Object.values(info)[0]).retryAfterMs;
  return typeof retryAfterMs === 'number' ? retryAfterMs : undefined;
}

export function codexTurnFailure(turn: Record<string, unknown>) {
  const error = asRecord(turn.error);
  const detail =
    reasoningEffortError(error.message) ??
    reasoningEffortError(error.additionalDetails);
  if (turn.status === 'interrupted')
    return new AgentFailure('interrupted', 'Codex turn interrupted');
  const code = failureCode(error) ?? (detail ? 'invalid_request' : 'unknown');
  return new AgentFailure(
    code,
    detail ?? `Codex turn failed (${code})`,
    { retryAfterMs: retryAfter(error) },
    // The raw Codex error keeps its message and details for the task trace.
    Object.keys(error).length ? { cause: turn.error } : undefined,
  );
}

export function codexRpcFailure(error: RpcError) {
  const code =
    failureCode(error.data) ??
    (error.data.reason === 'serverShuttingDown'
      ? 'network'
      : error.code === -32600 || error.code === -32602
        ? 'invalid_request'
        : error.code === -32603
          ? 'server_error'
          : 'rpc_error');
  return new AgentFailure(
    code,
    error.message,
    { retryAfterMs: retryAfter(error.data) },
    { cause: error },
  );
}
