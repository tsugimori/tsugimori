import type {
  RunnerMessage,
  RunnerTool,
} from '@tsugimori/core/runner-protocol';

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { test } from 'node:test';

import type { Backend } from '../src/backends.ts';

import { GhLogin, type GhLoginContext } from '../src/gh-login.ts';
import { until } from './helpers.ts';

type LoginResult = Extract<RunnerMessage, { type: 'login.result' }>;
type LoginPrompt = Extract<RunnerMessage, { type: 'login.prompt' }>;

/** What gh 2.106.1 prints without a TTY, stdout and stderr mixed. */
const deviceOutput = `printf '! Failed to copy one-time code to clipboard\\n  No clipboard utilities available.\\n' >&2
printf '! First copy your one-time code: 42A2-C06A\\n'
printf 'Open this URL to continue in your web browser: https://github.com/login/device\\n' >&2`;

/** `gh auth login` stand-ins after the device code: the way each one ends. */
const ends = {
  authorized: `${deviceOutput}\nsleep 0.1\nprintf '✓ Authentication complete.\\n✓ Logged in as octocat\\n' >&2\nexit 0`,
  // `exec`, so a SIGTERM reaches the process that holds the pipes.
  waits: `${deviceOutput}\nexec sleep 30`,
  expired: `${deviceOutput}\nsleep 0.1\necho 'failed to authenticate via web browser: the device code has expired' >&2\nexit 1`,
  noCode: `echo 'error connecting to github.com' >&2\nexit 1`,
  // Still asking GitHub for a device code.
  beforeCode: `exec sleep 30`,
};

function fixture({
  end = 'authorized' as keyof typeof ends,
  leadLogin = false,
  loggedIn = ['gh'] as RunnerTool[],
  timeoutMs = undefined as number | undefined,
} = {}) {
  const state = { leadLogin, loggedIn };
  const execs: string[] = [];
  const interactive: { env: Record<string, string>; script: string }[] = [];
  const backend = {
    exec: async (script: string) => {
      execs.push(script);
      return {
        code: script.startsWith('pgrep') ? (state.leadLogin ? 0 : 1) : 0,
        stdout: '',
        stderr: '',
      };
    },
    interactive: async (
      script: string,
      options: { env: Record<string, string> },
    ) => {
      interactive.push({ script, env: options.env });
      return spawn('sh', ['-c', ends[end]], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    },
  } as unknown as Backend;
  const sent: RunnerMessage[] = [];
  const logs: { event: string; fields: object }[] = [];
  let reports = 0;
  const login = new GhLogin({
    backend,
    env: async () => ({
      RUNNER_VALUE: 'kept',
      GH_TOKEN: 'ghp_runnerenvtoken',
      GITHUB_TOKEN: 'ghp_runnerenvtoken2',
    }),
    log: (_level, event, fields) => logs.push({ event, fields }),
    loggedInTools: async () => state.loggedIn,
    pollMs: 20,
    expiryMarginMs: 0,
    ...(timeoutMs && { timeoutMs }),
  });
  const context: GhLoginContext = {
    send: (message) => sent.push(message),
    jobBackends: () => [],
    reportTools: async () => {
      reports += 1;
    },
  };
  const result = async () => {
    await until(() => sent.some((message) => message.type === 'login.result'));
    return sent.find(
      (message) => message.type === 'login.result',
    ) as LoginResult;
  };
  const prompt = async () => {
    await until(() => sent.some((message) => message.type === 'login.prompt'));
    return sent.find(
      (message) => message.type === 'login.prompt',
    ) as LoginPrompt;
  };
  return {
    context,
    execs,
    interactive,
    login,
    logs,
    prompt,
    reports: () => reports,
    result,
    sent,
    state,
  };
}

test('a gh login relays the device code and link, then checks gh auth status', async () => {
  const f = fixture();
  const before = Date.now();
  await f.login.start(f.context);
  const prompt = await f.prompt();
  assert.equal(prompt.tool, 'gh');
  assert.equal(prompt.needsCode, false);
  assert.equal(prompt.url, 'https://github.com/login/device');
  assert.equal(prompt.userCode, '42A2-C06A');
  assert.ok(prompt.expiresAt >= before + 15 * 60_000);
  const result = await f.result();
  assert.deepEqual(result, {
    type: 'login.result',
    tool: 'gh',
    loginId: prompt.loginId,
    ok: true,
    account: 'octocat',
  });
  assert.match(
    f.interactive[0]!.script,
    /exec env -u GH_TOKEN -u GITHUB_TOKEN gh auth login --hostname github\.com --git-protocol ssh --web --skip-ssh-key$/u,
  );
  // The runner's own tokens would make gh refuse to log in.
  assert.deepEqual(f.interactive[0]!.env, {
    RUNNER_VALUE: 'kept',
    BROWSER: 'false',
    NO_COLOR: '1',
    GH_NO_UPDATE_NOTIFIER: '1',
  });
  assert.equal(f.logs.at(-1)?.event, 'runner.gh_login_done');
  // The code never reaches the log.
  assert.doesNotMatch(JSON.stringify(f.logs), /42A2-C06A/u);
  await until(() => f.reports() === 1);
});

test('a gh login that leaves gh logged out fails the check', async () => {
  const f = fixture({ loggedIn: [] });
  await f.login.start(f.context);
  const result = await f.result();
  assert.equal(result.ok, false);
  assert.equal(result.error?.code, 'login_check');
  await until(() => f.reports() === 1);
});

test('one gh login runs at a time; cancel kills it and frees the lock', async () => {
  const f = fixture({ end: 'waits' });
  await f.login.start(f.context);
  await f.prompt();
  await assert.rejects(f.login.start(f.context), {
    code: 'login_running',
    message: 'A gh login is already running',
  });
  f.login.cancel();
  const result = await f.result();
  assert.equal(result.ok, false);
  assert.equal(result.error?.code, 'login_cancelled');
  // gh itself is stopped through its PID file, also inside a container.
  assert.ok(f.execs.some((script) => /^kill -TERM "\$\(cat /u.test(script)));
  assert.throws(() => f.login.cancel(), { code: 'no_login' });
  f.sent.length = 0;
  await f.login.start(f.context);
  await f.prompt();
  f.login.cancel();
  assert.equal((await f.result()).error?.code, 'login_cancelled');
});

test('a gh login cancelled before gh starts never starts gh and ends as cancelled', async () => {
  const f = fixture();
  const starting = f.login.start(f.context);
  // The cancel arrives while the runner still checks for other logins.
  f.login.cancel();
  await starting;
  const result = await f.result();
  assert.equal(result.ok, false);
  assert.equal(result.error?.code, 'login_cancelled');
  assert.equal(f.interactive.length, 0);
  assert.ok(!f.sent.some((message) => message.type === 'login.prompt'));
  // The lock is free again.
  assert.throws(() => f.login.cancel(), { code: 'no_login' });
});

test('a gh login cancelled after gh started but before its code stops gh and sends no code', async () => {
  const f = fixture({ end: 'beforeCode' });
  await f.login.start(f.context);
  assert.equal(f.interactive.length, 1);
  f.login.cancel();
  const result = await f.result();
  assert.equal(result.ok, false);
  assert.equal(result.error?.code, 'login_cancelled');
  assert.ok(!f.sent.some((message) => message.type === 'login.prompt'));
  assert.ok(f.execs.some((script) => /^kill -TERM "\$\(cat /u.test(script)));
});

test('a gh auth login a lead started refuses the login and is watched', async () => {
  const f = fixture({ leadLogin: true });
  await assert.rejects(f.login.start(f.context), {
    code: 'login_running',
    message: 'A gh auth login already waits for authorization on the runner',
  });
  assert.equal(f.interactive.length, 0);
  assert.ok(f.execs.includes(`pgrep -f '^([^ ]*/)?gh auth login' >/dev/null`));
  // A second refusal starts no second watcher.
  await assert.rejects(f.login.start(f.context), { code: 'login_running' });
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(f.reports(), 0);
  f.state.leadLogin = false;
  await until(() => f.reports() === 1);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(f.reports(), 1);
  // The lock was released: the owner's login runs now.
  await f.login.start(f.context);
  assert.equal((await f.result()).ok, true);
});

test('a gh login in an isolated job container is found too', async () => {
  const f = fixture();
  let leadLogin = true;
  const jobBackend = {
    exec: async (script: string) => ({
      code: script.startsWith('pgrep') && leadLogin ? 0 : 1,
      stdout: '',
      stderr: '',
    }),
  } as unknown as Backend;
  await assert.rejects(
    f.login.start({ ...f.context, jobBackends: () => [jobBackend] }),
    { code: 'login_running' },
  );
  assert.equal(f.interactive.length, 0);
  leadLogin = false;
  await until(() => f.reports() === 1);
});

test('a gh device code that runs out ends the login as expired', async () => {
  const f = fixture({ end: 'waits', timeoutMs: 200 });
  await f.login.start(f.context);
  const result = await f.result();
  assert.equal(result.error?.code, 'login_expired');
  // The detail keeps gh's output but not the one-time code.
  assert.match(result.error?.detail ?? '', /github\.com\/login\/device/u);
  assert.doesNotMatch(result.error?.detail ?? '', /42A2-C06A/u);
});

test('gh reporting an expired code ends the login as expired', async () => {
  const f = fixture({ end: 'expired' });
  await f.login.start(f.context);
  const result = await f.result();
  assert.equal(result.error?.code, 'login_expired');
  assert.equal(f.logs.at(-1)?.event, 'runner.gh_login_failed');
});

test('gh exiting before it shows a device code says so', async () => {
  const f = fixture({ end: 'noCode' });
  await f.login.start(f.context);
  const result = await f.result();
  assert.equal(result.error?.code, 'login_failed');
  assert.match(result.error?.message ?? '', /before showing a device code/u);
  assert.match(result.error?.detail ?? '', /error connecting to github\.com/u);
  assert.ok(!f.sent.some((message) => message.type === 'login.prompt'));
});
