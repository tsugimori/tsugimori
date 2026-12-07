import type { RunnerMessage } from '@tsugimori/core/runner-protocol';

import { randomUUID } from 'node:crypto';

import type { Backend } from './backends.ts';
import type { RunnerPaths } from './config.ts';
import type { AgentStatus } from './loop.ts';

import { readClaudeSecrets, writeClaudeSecrets } from './claude-auth.ts';
import { errorDetail } from './redact.ts';

type Method = 'api-key' | 'login' | 'token';
type Send = (message: RunnerMessage) => void;

export interface ClaudeLoginDeps {
  /** Login state after a successful login, for the account and a final check. */
  agentStatus(): Promise<AgentStatus>;
  backend: Backend;
  log(level: 'error' | 'info' | 'warn', event: string, fields: object): void;
  now?: () => number;
  paths: RunnerPaths;
  /** Adds a value to the runner's redactor. */
  secret(value: string): void;
  timeoutMs?: number;
}

/** The `claude auth login` link, as the gateway agent plugin accepts it. */
const authorizeUrl =
  /https:\/\/(?:claude\.com\/cai|claude\.ai|platform\.claude\.com|console\.anthropic\.com)\/oauth\/authorize\?[^\s"'<>]+(?=[\s"'<>])/gu;

const patterns = {
  'api-key': /^sk-ant-api[0-9A-Za-z_-]{20,}$/u,
  token: /^sk-ant-oat[0-9A-Za-z_-]{20,}$/u,
  login: /^[A-Za-z0-9._#-]{8,512}$/u,
};

/** A login link must not carry a code or token itself. */
function safeUrl(url: string) {
  return [...new URL(url).searchParams].every(([key, value]) =>
    key === 'code' ? value === 'true' : !/code$|token/iu.test(key),
  );
}

class LoginError extends Error {
  readonly code: string;
  readonly detail: string | undefined;
  constructor(code: string, message: string, detail?: string) {
    super(message);
    this.code = code;
    this.detail = detail;
  }
}

/**
 * The runner side of a Claude login relayed through the owner's DM (§11.2).
 * `token` and `api-key` ask for the value and store it in the runner's
 * secrets; `login` runs `claude auth login` where jobs run and passes the
 * pasted code to it. One login runs at a time; it ends after ten minutes.
 */
export class ClaudeLogin {
  readonly #deps: ClaudeLoginDeps;
  #running = false;
  #pending:
    | { id: string; reject(error: Error): void; resolve(code: string): void }
    | undefined;

  constructor(deps: ClaudeLoginDeps) {
    this.#deps = deps;
  }

  get #timeoutMs() {
    return this.#deps.timeoutMs ?? 10 * 60_000;
  }

  async answer(loginId: string, code: string) {
    const pending = this.#pending;
    if (!pending || pending.id !== loginId)
      throw new LoginError('no_login', 'No login is waiting for this code');
    this.#deps.secret(code.trim());
    pending.resolve(code.trim());
  }

  /** Resolves once the login ends; the result goes to the gateway. */
  async start(method: Method, send: Send) {
    if (this.#running)
      throw new LoginError(
        'login_running',
        'A Claude login is already running',
      );
    this.#running = true;
    const loginId = randomUUID();
    let result: Extract<RunnerMessage, { type: 'login.result' }>;
    try {
      if (method === 'login') await this.#browser(loginId, send);
      else await this.#secret(loginId, method, send);
      const status = await this.#deps.agentStatus();
      if (status.login !== 'ok')
        throw new LoginError(
          'login_check',
          `Claude login is still ${status.login} after the login`,
        );
      result = {
        type: 'login.result',
        loginId,
        ok: true,
        ...(status.account && { account: status.account }),
      };
      this.#deps.log('info', 'runner.login_done', { method });
    } catch (error) {
      const detail =
        error instanceof LoginError ? error.detail : errorDetail(error);
      this.#deps.log('error', 'runner.login_failed', {
        method,
        detail: errorDetail(error),
        ...(detail && { output: detail }),
      });
      result = {
        type: 'login.result',
        loginId,
        ok: false,
        error: {
          code: error instanceof LoginError ? error.code : 'login_failed',
          message: error instanceof Error ? error.message : String(error),
          ...(detail && { detail }),
        },
      };
    } finally {
      this.#pending = undefined;
      this.#running = false;
    }
    send(result);
  }

  /** Waits for the owner's answer to the prompt sent for `loginId`. */
  #code(loginId: string, signal: AbortSignal) {
    return new Promise<string>((resolve, reject) => {
      const timeout = () =>
        reject(new LoginError('login_timeout', 'No code arrived in time'));
      if (signal.aborted) return timeout();
      signal.addEventListener('abort', timeout, { once: true });
      this.#pending = { id: loginId, resolve, reject };
    });
  }

  #prompt(loginId: string, send: Send, url: string, userCode?: string) {
    send({
      type: 'login.prompt',
      tool: 'claude',
      loginId,
      needsCode: true,
      url,
      expiresAt: (this.#deps.now ?? Date.now)() + this.#timeoutMs,
      ...(userCode && { userCode }),
    });
  }

  async #secret(loginId: string, method: 'api-key' | 'token', send: Send) {
    const signal = AbortSignal.timeout(this.#timeoutMs);
    const pending = this.#code(loginId, signal);
    this.#prompt(loginId, send, '', method === 'token' ? 'token' : 'API key');
    const value = await pending;
    if (!patterns[method].test(value))
      throw new LoginError(
        'login_invalid',
        method === 'token'
          ? 'That is not a Claude setup token (sk-ant-oat…)'
          : 'That is not an Anthropic API key (sk-ant-api…)',
      );
    const secrets = await readClaudeSecrets(this.#deps.paths);
    await writeClaudeSecrets(this.#deps.paths, {
      ...secrets,
      ...(method === 'token' ? { token: value } : { apiKey: value }),
    });
  }

  async #browser(loginId: string, send: Send) {
    const signal = AbortSignal.timeout(this.#timeoutMs);
    const child = await this.#deps.backend.interactive('claude auth login', {
      env: {
        NO_COLOR: '1',
        BROWSER: 'false',
        DISABLE_AUTOUPDATER: '1',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      },
    });
    child.stdin.on('error', () => {});
    let output = '';
    let prompted = false;
    let invalid = false;
    const exited = new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code) => resolve(code));
    });
    const kill = () => child.kill('SIGTERM');
    signal.addEventListener('abort', kill, { once: true });
    const onData = (chunk: Buffer) => {
      output = (output + chunk.toString('utf8')).slice(-16_384);
      if (prompted) return;
      const plain = output.replace(/\x1b\[[0-9;]*m/gu, '');
      for (const [url] of plain.matchAll(authorizeUrl)) {
        if (!safeUrl(url)) continue;
        prompted = true;
        void this.#code(loginId, signal).then(
          (code) => {
            if (!patterns.login.test(code)) {
              invalid = true;
              kill();
              return;
            }
            child.stdin.write(`${code}\n`);
          },
          () => kill(),
        );
        this.#prompt(loginId, send, url);
        break;
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    try {
      const code = await exited;
      const tail = output
        .replace(/\x1b\[[0-9;]*m/gu, '')
        .trim()
        .slice(-3000);
      if (invalid)
        throw new LoginError(
          'login_invalid',
          'That is not a Claude authorization code',
        );
      if (signal.aborted)
        throw new LoginError('login_timeout', 'The login timed out', tail);
      if (code !== 0)
        throw new LoginError(
          'login_failed',
          prompted
            ? `claude auth login exited with ${code}`
            : `claude auth login exited with ${code} before showing a link`,
          tail,
        );
    } finally {
      signal.removeEventListener('abort', kill);
      this.#pending?.reject(new Error('The login ended'));
    }
  }
}
