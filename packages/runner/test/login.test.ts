import type { RunnerMessage } from '@tsugimori/core/runner-protocol';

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
  });
  const prompt = async () => {
    for (let i = 0; i < 400; i++) {
      const found = sent.find((message) => message.type === 'login.prompt');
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
  assert.equal(result.error?.code, 'login_invalid');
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
