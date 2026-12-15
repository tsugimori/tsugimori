import type { RunnerMessage } from '@tsugimori/core/runner-protocol';
import type { AnthropicProbeFetch } from '@tsugimori/plugin-sdk';

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import type { Backend } from '../src/backends.ts';
import type { AgentStatus } from '../src/loop.ts';

import { readClaudeSecrets } from '../src/claude-auth.ts';
import { runnerPaths } from '../src/config.ts';
import { ClaudeLogin } from '../src/login.ts';

const url =
  'https://claude.com/cai/oauth/authorize?code=true&client_id=abc&state=xyz';

/** A `claude auth login` stand-in: prints the link, reads the code, checks it. */
const fakeLogin = `printf 'Opening browser\\n${url}\\nPaste code here: '
read code
[ "$code" = "good-code-123" ] && echo "Login successful" && exit 0
echo "OAuth error: invalid code" >&2
exit 1`;

async function fixture(
  status: AgentStatus = { login: 'ok', account: 'me@example.com' },
  timeoutMs?: number,
  fetch?: AnthropicProbeFetch,
  model?: string,
) {
  const paths = runnerPaths(
    join(await mkdtemp(join(tmpdir(), 'tsugimori-login-')), 'runner'),
  );
  const scripts: string[] = [];
  const backend = {
    interactive: async (script: string) => {
      scripts.push(script);
      return spawn('sh', ['-c', fakeLogin], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    },
  } as unknown as Backend;
  const sent: RunnerMessage[] = [];
  const logs: { event: string; fields: object }[] = [];
  const secrets: string[] = [];
  const login = new ClaudeLogin({
    agentStatus: async () => status,
    backend,
    log: (_level, event, fields) => logs.push({ event, fields }),
    paths,
    secret: (value) => secrets.push(value),
    ...(timeoutMs && { timeoutMs }),
    ...(fetch && { fetch }),
    ...(model && { model }),
  });
  const prompt = async (index = 0) => {
    for (let i = 0; i < 400; i++) {
      const found = sent.filter((message) => message.type === 'login.prompt')[
        index
      ];
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('no prompt');
  };
  return { backend, login, logs, paths, prompt, scripts, secrets, sent };
}

test('a token login stores the token after the owner replies', async () => {
  const f = await fixture();
  const done = f.login.start('token', (message) => f.sent.push(message));
  const prompt = await f.prompt();
  assert.equal(prompt.url, '');
  assert.equal(prompt.needsCode, true);
  assert.equal(prompt.userCode, 'token');
  await assert.rejects(
    f.login.start('token', () => {}),
    /already running/u,
  );
  await assert.rejects(f.login.answer('other', 'x'), /No login is waiting/u);
  const token = `sk-ant-oat01-${'a'.repeat(40)}`;
  await f.login.answer(prompt.loginId, token);
  await done;
  assert.deepEqual(await readClaudeSecrets(f.paths), { token });
  assert.deepEqual(f.secrets, [token]);
  assert.deepEqual(f.sent.at(-1), {
    type: 'login.result',
    loginId: prompt.loginId,
    ok: true,
    account: 'me@example.com',
  });
});

test('a malformed API key is refused and nothing is stored', async () => {
  const f = await fixture();
  const done = f.login.start('api-key', (message) => f.sent.push(message));
  const prompt = await f.prompt();
  assert.equal(prompt.userCode, 'API key');
  await f.login.answer(prompt.loginId, 'not-a-key');
  await done;
  assert.deepEqual(await readClaudeSecrets(f.paths), {});
  const result = f.sent.at(-1) as Extract<
    RunnerMessage,
    { type: 'login.result' }
  >;
  assert.equal(result.ok, false);
  assert.equal(result.error?.code, 'key_invalid');
  assert.match(result.error?.message ?? '', /starts with sk-ant-/u);
});

const fakeKey = (prefix: string) => `sk-ant-${prefix}-${'k'.repeat(30)}`;
const workspaceMissing = JSON.stringify({
  type: 'error',
  error: {
    type: 'invalid_request_error',
    message:
      'This API key is not scoped to a workspace, so this request must include the anthropic-workspace-id header with the ID of the workspace to use.',
  },
});

/** A probe transport answering in order, recording the workspace header. */
function probes(responses: (Error | { body?: string; status: number })[]) {
  const workspaces: (string | undefined)[] = [];
  const models: string[] = [];
  const fetch: AnthropicProbeFetch = async (url, init) => {
    assert.equal(url, 'https://api.anthropic.com/v1/messages/count_tokens');
    workspaces.push(init.headers['anthropic-workspace-id']);
    models.push((JSON.parse(init.body) as { model: string }).model);
    const next = responses.shift();
    if (!next) throw new Error('unexpected probe');
    if (next instanceof Error) throw next;
    return { status: next.status, text: async () => next.body ?? '{}' };
  };
  return { fetch, models, workspaces };
}

for (const prefix of ['api03', 'usr01', 'xyz01'])
  test(`an sk-ant-${prefix} API key is verified and stored without a workspace`, async () => {
    const p = probes([{ status: 200 }]);
    const f = await fixture(undefined, undefined, p.fetch);
    const done = f.login.start('api-key', (message) => f.sent.push(message));
    const prompt = await f.prompt();
    assert.equal(prompt.userCode, 'API key');
    await f.login.answer(prompt.loginId, fakeKey(prefix));
    await done;
    assert.deepEqual(p.workspaces, [undefined]);
    assert.deepEqual(p.models, ['claude-opus-5-5']);
    assert.deepEqual(await readClaudeSecrets(f.paths), {
      apiKey: fakeKey(prefix),
    });
    assert.equal(
      f.sent.filter((message) => message.type === 'login.prompt').length,
      1,
    );
    assert.equal((f.sent.at(-1) as { ok: boolean }).ok, true);
  });

test('an organization-wide API key asks for the workspace until one works', async () => {
  const p = probes([
    { status: 400, body: workspaceMissing },
    {
      status: 404,
      body: JSON.stringify({
        type: 'error',
        error: { type: 'not_found_error', message: 'Workspace 42 not found.' },
      }),
    },
    { status: 200 },
  ]);
  const f = await fixture(undefined, undefined, p.fetch);
  const done = f.login.start('api-key', (message) => f.sent.push(message));
  const key = await f.prompt(0);
  await f.login.answer(key.loginId, fakeKey('usr01'));
  const first = await f.prompt(1);
  assert.equal(first.userCode, 'workspace ID');
  await f.login.answer(first.loginId, 'not-a-workspace');
  const again = await f.prompt(2);
  assert.equal(again.userCode, 'workspace ID');
  await f.login.answer(again.loginId, 'wrkspc_other');
  const notFound = await f.prompt(3);
  assert.equal(notFound.userCode, 'workspace ID (not found)');
  await f.login.answer(notFound.loginId, 'wrkspc_fake01');
  await done;
  assert.deepEqual(p.workspaces, [undefined, 'wrkspc_other', 'wrkspc_fake01']);
  assert.deepEqual(await readClaudeSecrets(f.paths), {
    apiKey: fakeKey('usr01'),
    workspaceId: 'wrkspc_fake01',
  });
  assert.equal((f.sent.at(-1) as { ok: boolean }).ok, true);
});

test('the owner can cancel at the workspace question and nothing is stored', async () => {
  const p = probes([{ status: 400, body: workspaceMissing }]);
  const f = await fixture(undefined, undefined, p.fetch);
  const done = f.login.start('api-key', (message) => f.sent.push(message));
  const key = await f.prompt(0);
  await f.login.answer(key.loginId, fakeKey('usr01'));
  const workspace = await f.prompt(1);
  await f.login.answer(workspace.loginId, 'cancel');
  await done;
  assert.deepEqual(await readClaudeSecrets(f.paths), {});
  assert.equal(
    (f.sent.at(-1) as { error?: { code: string } }).error?.code,
    'login_cancelled',
  );
});

test('an API key the probe refuses or cannot check is not stored', async () => {
  const cases: [
    Error | { body?: string; status: number },
    string,
    string | undefined,
  ][] = [
    [{ status: 401 }, 'key_rejected', undefined],
    [
      {
        status: 403,
        body: JSON.stringify({
          type: 'error',
          error: { type: 'permission_error', message: 'Role cannot call.' },
        }),
      },
      'key_forbidden',
      'Role cannot call.',
    ],
    [{ status: 429 }, 'key_unverified', '429'],
    [{ status: 500 }, 'key_unverified', '500'],
    [
      new TypeError('fetch failed', {
        cause: Object.assign(new Error('down'), { code: 'ECONNRESET' }),
      }),
      'key_unverified',
      'ECONNRESET',
    ],
  ];
  for (const [response, code, detail] of cases) {
    const f = await fixture(undefined, undefined, probes([response]).fetch);
    const done = f.login.start('api-key', (message) => f.sent.push(message));
    const prompt = await f.prompt();
    await f.login.answer(prompt.loginId, fakeKey('api03'));
    await done;
    assert.deepEqual(await readClaudeSecrets(f.paths), {});
    const result = f.sent.at(-1) as Extract<
      RunnerMessage,
      { type: 'login.result' }
    >;
    assert.equal(result.ok, false);
    assert.equal(result.error?.code, code);
    if (detail) assert.equal(result.error?.detail, detail);
  }
});

test('a browser login relays the link and passes the code to claude', async () => {
  const f = await fixture();
  const done = f.login.start('login', (message) => f.sent.push(message));
  const prompt = await f.prompt();
  assert.equal(f.scripts[0], 'claude auth login');
  assert.equal(prompt.url, url);
  await f.login.answer(prompt.loginId, 'good-code-123');
  await done;
  assert.equal((f.sent.at(-1) as { ok: boolean }).ok, true);
});

test('a rejected browser code reports the output of claude', async () => {
  const f = await fixture();
  const done = f.login.start('login', (message) => f.sent.push(message));
  const prompt = await f.prompt();
  await f.login.answer(prompt.loginId, 'wrong-code-456');
  await done;
  const result = f.sent.at(-1) as Extract<
    RunnerMessage,
    { type: 'login.result' }
  >;
  assert.equal(result.ok, false);
  assert.match(result.error?.detail ?? '', /invalid code/u);
  assert.equal(f.logs.at(-1)?.event, 'runner.login_failed');
});

test('a login without an answer times out', async () => {
  const f = await fixture(undefined, 200);
  await f.login.start('token', (message) => f.sent.push(message));
  const result = f.sent.at(-1) as Extract<
    RunnerMessage,
    { type: 'login.result' }
  >;
  assert.equal(result.error?.code, 'login_timeout');
});

test('a login that leaves Claude logged out fails', async () => {
  const f = await fixture({ login: 'missing' });
  const done = f.login.start('token', (message) => f.sent.push(message));
  const prompt = await f.prompt();
  await f.login.answer(prompt.loginId, `sk-ant-oat01-${'b'.repeat(40)}`);
  await done;
  assert.equal(
    (f.sent.at(-1) as { error?: { code: string } }).error?.code,
    'login_check',
  );
});

test('the key check uses the runner model and names a model the API does not know', async () => {
  const used = probes([{ status: 200 }]);
  const ok = await fixture(
    undefined,
    undefined,
    used.fetch,
    'claude-sonnet-fake-1',
  );
  const done = ok.login.start('api-key', (message) => ok.sent.push(message));
  await ok.login.answer((await ok.prompt()).loginId, fakeKey('api03'));
  await done;
  assert.deepEqual(used.models, ['claude-sonnet-fake-1']);

  const missing = probes([
    {
      status: 404,
      body: JSON.stringify({
        type: 'error',
        error: {
          type: 'not_found_error',
          message: 'model: claude-sonnet-fake-1',
        },
      }),
    },
  ]);
  const f = await fixture(
    undefined,
    undefined,
    missing.fetch,
    'claude-sonnet-fake-1',
  );
  const failed = f.login.start('api-key', (message) => f.sent.push(message));
  await f.login.answer((await f.prompt()).loginId, fakeKey('api03'));
  await failed;
  assert.deepEqual(await readClaudeSecrets(f.paths), {});
  const result = f.sent.at(-1) as Extract<
    RunnerMessage,
    { type: 'login.result' }
  >;
  assert.equal(result.error?.code, 'model_not_found');
  assert.equal(result.error?.detail, 'claude-sonnet-fake-1');
});

test('each key check goes to the runner log and the login result, without the key', async () => {
  const p = probes([
    {
      status: 400,
      body: JSON.stringify({
        type: 'error',
        error: {
          type: 'invalid_request_error',
          message: 'Choose a workspace.',
        },
      }),
    },
    { status: 200 },
  ]);
  const f = await fixture(undefined, undefined, p.fetch);
  const done = f.login.start('api-key', (message) => f.sent.push(message));
  const key = fakeKey('usr01');
  await f.login.answer((await f.prompt(0)).loginId, key);
  await f.login.answer((await f.prompt(1)).loginId, 'wrkspc_fake01');
  await done;
  const expected = [
    {
      result: 'workspace',
      status: 400,
      errorType: 'invalid_request_error',
      errorMessage: 'Choose a workspace.',
      model: 'claude-opus-5-5',
      workspaceHeader: false,
    },
    {
      result: 'ok',
      status: 200,
      errorType: null,
      errorMessage: null,
      model: 'claude-opus-5-5',
      workspaceHeader: true,
    },
  ];
  assert.deepEqual(
    f.logs
      .filter(({ event }) => event === 'runner.key_check')
      .map(({ fields }) => fields),
    expected,
  );
  const result = f.sent.at(-1) as Extract<
    RunnerMessage,
    { type: 'login.result' }
  >;
  assert.equal(result.ok, true);
  assert.deepEqual(result.checks, expected);
  assert.ok(!JSON.stringify([f.logs, f.sent]).includes(key));
});

test('a 400 that names no workspace is unverified with the API message', async () => {
  const p = probes([
    {
      status: 400,
      body: JSON.stringify({
        type: 'error',
        error: {
          type: 'invalid_request_error',
          message: 'messages: field required',
        },
      }),
    },
  ]);
  const f = await fixture(undefined, undefined, p.fetch);
  const done = f.login.start('api-key', (message) => f.sent.push(message));
  await f.login.answer((await f.prompt()).loginId, fakeKey('usr01'));
  await done;
  const result = f.sent.at(-1) as Extract<
    RunnerMessage,
    { type: 'login.result' }
  >;
  assert.equal(result.error?.code, 'key_unverified');
  assert.equal(result.error?.detail, '400');
  assert.equal(result.error?.message, 'messages: field required');
  assert.equal(
    f.sent.filter((message) => message.type === 'login.prompt').length,
    1,
  );
  assert.deepEqual(await readClaudeSecrets(f.paths), {});
});
