import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { AnthropicProbeFetch } from '../src/anthropic-key.ts';

import {
  anthropicKeyPattern,
  anthropicWorkspaceHeaders,
  anthropicWorkspacePattern,
  probeAnthropicKey,
} from '../src/anthropic-key.ts';

const fakeKey = (prefix: string) => `sk-ant-${prefix}-${'x'.repeat(24)}`;
const apiError = (type: string, message: string) =>
  JSON.stringify({ type: 'error', error: { type, message } });

function answering(status: number, body = '{}') {
  const calls: Parameters<AnthropicProbeFetch>[] = [];
  const fetch: AnthropicProbeFetch = async (...args) => {
    calls.push(args);
    return { status, text: async () => body };
  };
  return { calls, fetch };
}

test('the key format accepts any sk-ant- prefix and nothing else', () => {
  for (const prefix of ['api03', 'usr01', 'xyz01'])
    assert.ok(anthropicKeyPattern.test(fakeKey(prefix)), prefix);
  for (const value of ['sk-ant-short', 'sk-other-key-xxxxxxxxxxxxxxxxxxxx', ''])
    assert.ok(!anthropicKeyPattern.test(value), value);
  assert.ok(anthropicWorkspacePattern.test('wrkspc_01AbC'));
  assert.ok(!anthropicWorkspacePattern.test('wrkspc_'));
  assert.ok(!anthropicWorkspacePattern.test('ws_01'));
  assert.equal(
    anthropicWorkspaceHeaders('wrkspc_01'),
    'anthropic-workspace-id: wrkspc_01',
  );
  assert.equal(anthropicWorkspaceHeaders(undefined), undefined);
});

test('the probe counts tokens with the key and the workspace header only when given', async () => {
  const f = answering(200);
  assert.deepEqual(await probeAnthropicKey(f.fetch, fakeKey('usr01')), {
    result: 'ok',
  });
  assert.deepEqual(
    await probeAnthropicKey(f.fetch, fakeKey('usr01'), 'wrkspc_01'),
    { result: 'ok' },
  );
  const [first, second] = f.calls;
  assert.equal(
    first?.[0],
    'https://api.anthropic.com/v1/messages/count_tokens',
  );
  assert.equal(first?.[1].method, 'POST');
  assert.equal(first?.[1].headers['x-api-key'], fakeKey('usr01'));
  assert.ok(!('anthropic-workspace-id' in (first?.[1].headers ?? {})));
  assert.equal(second?.[1].headers['anthropic-workspace-id'], 'wrkspc_01');
  const body = JSON.parse(first?.[1].body ?? '{}') as {
    max_tokens?: unknown;
    messages: unknown[];
    model: string;
  };
  assert.equal(body.messages.length, 1);
  assert.equal(body.max_tokens, undefined);
});

test('the probe classifies each answer of the API', async () => {
  const missing = apiError(
    'invalid_request_error',
    'This API key is not scoped to a workspace, so this request must include the anthropic-workspace-id header with the ID of the workspace to use.',
  );
  const cases: [number, string, string | undefined, object][] = [
    [400, missing, undefined, { result: 'workspace' }],
    [
      404,
      apiError('not_found_error', 'Workspace 1234 not found.'),
      'wrkspc_01',
      { result: 'workspace_not_found', message: 'Workspace 1234 not found.' },
    ],
    [
      400,
      apiError(
        'invalid_request_error',
        'anthropic-workspace-id header must be a valid workspace ID.',
      ),
      'wrkspc_01',
      { result: 'workspace_not_found' },
    ],
    [
      401,
      apiError('authentication_error', 'invalid x-api-key'),
      undefined,
      { result: 'rejected' },
    ],
    [
      403,
      apiError('permission_error', 'The account has no permission.'),
      undefined,
      { result: 'forbidden', message: 'The account has no permission.' },
    ],
    [
      429,
      apiError('rate_limit_error', 'slow down'),
      undefined,
      { result: 'unverified', status: '429' },
    ],
    [
      529,
      apiError('overloaded_error', 'Overloaded'),
      undefined,
      { result: 'unverified', status: '529' },
    ],
    [500, 'gateway down', undefined, { result: 'unverified', status: '500' }],
  ];
  for (const [status, body, workspace, expected] of cases) {
    const probe = await probeAnthropicKey(
      answering(status, body).fetch,
      fakeKey('api03'),
      workspace,
    );
    for (const [field, value] of Object.entries(expected))
      assert.equal(
        (probe as Record<string, unknown>)[field],
        value,
        `${status} ${field}`,
      );
  }
});

test('a network error leaves the key unverified with its error code', async () => {
  const probe = await probeAnthropicKey(async () => {
    throw new TypeError('fetch failed', {
      cause: Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }),
    });
  }, fakeKey('api03'));
  assert.deepEqual(probe, {
    result: 'unverified',
    status: 'ECONNREFUSED',
    message: 'fetch failed',
  });
});
