import type { RunnerMessage } from '@tsugimori/core/runner-protocol';
import type {
  AnthropicProbeFetch,
  AnthropicProbeRecord,
} from '@tsugimori/plugin-sdk';

import { claudeSecretQuestions } from '@tsugimori/core/runner-protocol';
import {
  anthropicKeyPattern,
  anthropicProbeModel,
  anthropicWorkspacePattern,
  probeAnthropicKey,
} from '@tsugimori/plugin-sdk';
import { randomUUID } from 'node:crypto';
import { request as httpsRequest } from 'node:https';

import type { Backend } from './backends.ts';
import type { RunnerPaths } from './config.ts';
import type { AgentStatus } from './loop.ts';

import {
  clearClaudeSecrets,
  readClaudeSecrets,
  writeClaudeSecrets,
} from './claude-auth.ts';
import { proxyAgent, proxySettings } from './proxy.ts';
import { errorDetail } from './redact.ts';

type Method = 'api-key' | 'login' | 'token';
type Send = (message: RunnerMessage) => void;

export interface ClaudeLoginDeps {
  /** Login state after a successful login, for the account and a final check. */
  agentStatus(): Promise<AgentStatus>;
  backend: Backend;
  /** The transport of the API key check; by default HTTPS through the runner's proxy. */
  fetch?: AnthropicProbeFetch;
  log(level: 'error' | 'info' | 'warn', event: string, fields: object): void;
  /** The runner's `agent.model`, the model of the API key check when it is an API model ID. */
  model?: null | string;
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
  'api-key': anthropicKeyPattern,
  token: /^sk-ant-oat[0-9A-Za-z_-]{20,}$/u,
  login: /^[A-Za-z0-9._#-]{8,512}$/u,
};

/** HTTPS through the runner's proxy settings, as the gateway connection goes. */
const proxiedFetch: AnthropicProbeFetch = (url, init) =>
  new Promise((resolve, reject) => {
    const target = new URL(url);
    const request = httpsRequest(
      target,
      {
        method: init.method,
        headers: {
          ...init.headers,
          'content-length': Buffer.byteLength(init.body),
        },
        agent: proxyAgent(target, proxySettings()),
        signal: init.signal,
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('error', reject);
        response.on('end', () =>
          resolve({
            status: response.statusCode ?? 0,
            text: async () => Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    request.on('error', reject);
    request.end(init.body);
  });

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
  /** The API key checks of the running login, sent with its result. */
  #checks: AnthropicProbeRecord[] = [];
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

  /**
   * Removes the runner's own API key or setup token, so a gateway-host
   * runner's jobs follow the gateway's login again (`/setup login <runner>
   * gateway`).
   */
  async clear() {
    if (this.#running)
      throw new LoginError(
        'login_running',
        'A Claude login is already running',
      );
    await clearClaudeSecrets(this.#deps.paths);
    this.#deps.log('info', 'runner.login_cleared', { source: 'gateway' });
  }

  /** Resolves once the login ends; the result goes to the gateway. */
  async start(method: Method, send: Send) {
    if (this.#running)
      throw new LoginError(
        'login_running',
        'A Claude login is already running',
      );
    this.#running = true;
    this.#checks = [];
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
    send(this.#checks.length ? { ...result, checks: this.#checks } : result);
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
    const ask = (question: string) => {
      const pending = this.#code(loginId, signal);
      this.#prompt(loginId, send, '', question);
      return pending;
    };
    const value = await ask(claudeSecretQuestions[method]);
    if (!patterns[method].test(value))
      throw method === 'token'
        ? new LoginError(
            'login_invalid',
            'That is not a Claude setup token (sk-ant-oat…)',
          )
        : new LoginError(
            'key_invalid',
            'That is not an Anthropic API key (it starts with sk-ant-)',
          );
    const workspaceId =
      method === 'api-key'
        ? await this.#verifyKey(value, ask, signal)
        : undefined;
    const secrets = await readClaudeSecrets(this.#deps.paths);
    await writeClaudeSecrets(this.#deps.paths, {
      ...secrets,
      ...(method === 'token'
        ? { token: value }
        : { apiKey: value, workspaceId }),
    });
  }

  /**
   * Checks an API key with a free token count, as gateway setup does, and
   * returns the workspace ID an organization-wide key needs. The owner can
   * answer the workspace question with `cancel`.
   */
  async #verifyKey(
    key: string,
    ask: (question: string) => Promise<string>,
    signal: AbortSignal,
  ) {
    let workspaceId: string | undefined;
    for (;;) {
      const probe = await probeAnthropicKey(
        this.#deps.fetch ?? proxiedFetch,
        key,
        { model: anthropicProbeModel(this.#deps.model), signal, workspaceId },
      ).catch((error: unknown) => {
        if (signal.aborted)
          throw new LoginError('login_timeout', 'No code arrived in time');
        throw error;
      });
      this.#checks.push(probe.record);
      this.#deps.log('info', 'runner.key_check', probe.record);
      switch (probe.result) {
        case 'ok':
          return workspaceId;
        case 'rejected':
          throw new LoginError(
            'key_rejected',
            'Claude did not accept the API key',
            probe.message,
          );
        case 'forbidden':
          throw new LoginError(
            'key_forbidden',
            'The API key has no permission to call Claude',
            probe.message,
          );
        case 'model_not_found':
          throw new LoginError(
            'model_not_found',
            `The API does not know the model ID ${probe.model} of the key check: ${probe.message}`,
            probe.model,
          );
        case 'unverified':
          // The owner sees the status and the API's own words.
          throw new LoginError('key_unverified', probe.message, probe.status);
      }
      let question: string =
        probe.result === 'workspace'
          ? claudeSecretQuestions.workspace
          : claudeSecretQuestions.workspaceNotFound;
      for (;;) {
        const answer = await ask(question);
        if (/^cancel$/iu.test(answer))
          throw new LoginError('login_cancelled', 'The login was cancelled');
        if (anthropicWorkspacePattern.test(answer)) {
          workspaceId = answer;
          break;
        }
        question = claudeSecretQuestions.workspace;
      }
    }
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
