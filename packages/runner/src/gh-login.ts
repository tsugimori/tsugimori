import type {
  RunnerMessage,
  RunnerTool,
} from '@tsugimori/core/runner-protocol';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';

import { ghDeviceCodeMs } from '@tsugimori/core/runner-protocol';
import { randomUUID } from 'node:crypto';

import type { Backend } from './backends.ts';

import { errorDetail } from './redact.ts';

type Send = (message: RunnerMessage) => void;
type LoginResult = Extract<RunnerMessage, { type: 'login.result' }>;

export interface GhLoginDeps {
  /** The runner's backend, where the login runs and writes `hosts.yml`. */
  backend: Backend;
  /** Variables for every job (`runner.env` and the stored Claude secrets). */
  env(): Promise<Record<string, string>>;
  /** Time past the device code's validity before `gh` is stopped; 5 s. */
  expiryMarginMs?: number;
  log(level: 'error' | 'info' | 'warn', event: string, fields: object): void;
  /** The tools that are logged in, for the check after `gh` exits. */
  loggedInTools(): Promise<RunnerTool[]>;
  now?: () => number;
  /** How often the watcher of a lead's `gh auth login` checks; 5 s. */
  pollMs?: number;
  /** How long the device code stays valid; `ghDeviceCodeMs`. */
  timeoutMs?: number;
}

/** What the loop hands each `start`. */
export interface GhLoginContext {
  /** The backends of active isolated jobs, where a lead may log in too. */
  jobBackends(): Backend[];
  /** Checks the logged-in tools again and reports them when they changed. */
  reportTools(): Promise<void>;
  send: Send;
}

/**
 * Any `gh auth login` process, by its command line; the `sh -c` wrapper
 * that runs `pgrep` starts with `sh`, and `pgrep` with `pgrep`, so neither
 * matches.
 */
const anyGhLogin = `pgrep -f '^([^ ]*/)?gh auth login' >/dev/null`;

const deviceUrl = 'https://github.com/login/device';
const userCodePattern = /one-time code: ([A-Z0-9]{4}-[A-Z0-9]{4})/u;
/** A link in the output; only `deviceUrl` is relayed. */
const urlPattern = /https:\/\/[^\s"'<>]+/gu;

class GhLoginError extends Error {
  readonly code: string;
  readonly detail: string | undefined;
  constructor(code: string, message: string, detail?: string) {
    super(message);
    this.code = code;
    this.detail = detail;
  }
}

interface RunningLogin {
  cancelled: boolean;
  id: string;
  /** Stops `gh` itself, also inside a container, once it runs. */
  stop?: () => void;
}

function plain(text: string) {
  return text.replace(/\x1b\[[0-9;]*[A-Za-z]/gu, '');
}

/**
 * The runner side of a `gh` login relayed through the owner's DM: runs
 * `gh auth login --web` where jobs run and relays GitHub's device code and
 * link, then `gh` waits until the owner authorizes it. One login at a time,
 * and none while another `gh auth login` waits on the runner, such as one a
 * lead started in its job; the runner then watches it and reports the tools
 * once it ends. The runner never starts a `gh` login by itself.
 */
export class GhLogin {
  readonly #deps: GhLoginDeps;
  #login: RunningLogin | undefined;
  #watching = false;

  constructor(deps: GhLoginDeps) {
    this.#deps = deps;
  }

  get #timeoutMs() {
    return this.#deps.timeoutMs ?? ghDeviceCodeMs;
  }

  /** How long a login, or the watch of a lead's, may run at most. */
  get #maxMs() {
    return this.#timeoutMs + (this.#deps.expiryMarginMs ?? 5_000);
  }

  #now() {
    return (this.#deps.now ?? Date.now)();
  }

  /**
   * Starts the device flow and resolves once `gh` runs; the prompt and the
   * result go to the gateway through `context.send`. Throws `login_running`
   * while a login runs, without starting `gh`.
   */
  async start(context: GhLoginContext) {
    if (this.#login)
      throw new GhLoginError('login_running', 'A gh login is already running');
    const login: RunningLogin = { id: randomUUID(), cancelled: false };
    this.#login = login;
    try {
      if (await this.#ghLoginWaits(context)) {
        this.#watch(context);
        throw new GhLoginError(
          'login_running',
          'A gh auth login already waits for authorization on the runner',
        );
      }
      const env = Object.fromEntries(
        Object.entries(await this.#deps.env()).filter(
          ([name]) => name !== 'GH_TOKEN' && name !== 'GITHUB_TOKEN',
        ),
      );
      // Cancelled before `gh` started: it is not started at all.
      if (login.cancelled) {
        this.#login = undefined;
        this.#deps.log('info', 'runner.gh_login_cancelled', {
          detail: 'cancelled before gh started',
        });
        context.send({
          type: 'login.result',
          tool: 'gh',
          loginId: login.id,
          ok: false,
          error: {
            code: 'login_cancelled',
            message: 'The gh login was cancelled before gh started',
          },
        });
        return;
      }
      const pidFile = `/tmp/tsugimori-gh-login-${login.id}.pid`;
      // `exec` keeps the shell's PID for `gh`, so it can be stopped by the
      // PID file: `podman exec` and `docker exec` do not pass a signal on.
      // `env -u` drops the tokens also where the backend adds the runner's
      // own environment (`host`).
      const child = await this.#deps.backend.interactive(
        `echo $$ > ${pidFile} && exec env -u GH_TOKEN -u GITHUB_TOKEN gh auth login --hostname github.com --git-protocol ssh --web --skip-ssh-key`,
        {
          env: {
            ...env,
            BROWSER: 'false',
            NO_COLOR: '1',
            GH_NO_UPDATE_NOTIFIER: '1',
          },
        },
      );
      login.stop = () => {
        child.kill('SIGTERM');
        void this.#deps.backend
          .exec(`kill -TERM "$(cat ${pidFile} 2>/dev/null)" 2>/dev/null; true`)
          .catch(() => {});
      };
      const removePidFile = () =>
        this.#deps.backend.exec(`rm -f ${pidFile}`).then(
          () => {},
          () => {},
        );
      void this.#run(login, child, context).finally(removePidFile);
    } catch (error) {
      this.#login = undefined;
      throw error;
    }
    if (login.cancelled) login.stop?.();
  }

  /** Stops the running login; its result is `login_cancelled`. */
  cancel() {
    const login = this.#login;
    if (!login) throw new GhLoginError('no_login', 'No gh login is running');
    login.cancelled = true;
    login.stop?.();
  }

  /**
   * Whether any `gh auth login` runs where jobs run: in the runner's backend
   * and in each isolated job's container. A check that cannot run is logged
   * and counts as none.
   */
  async #ghLoginWaits(context: GhLoginContext) {
    const backends = [
      ...new Set([this.#deps.backend, ...context.jobBackends()]),
    ];
    const found = await Promise.all(
      backends.map(async (backend) => {
        try {
          const result = await backend.exec(anyGhLogin, { timeoutMs: 30_000 });
          if (result.code === 0) return true;
          if (result.code !== 1)
            this.#deps.log('warn', 'runner.gh_login_check_failed', {
              detail: `pgrep exited with ${result.code}: ${result.stderr.trim()}`,
            });
        } catch (error) {
          this.#deps.log('warn', 'runner.gh_login_check_failed', {
            detail: errorDetail(error),
          });
        }
        return false;
      }),
    );
    return found.includes(true);
  }

  /**
   * Waits until no `gh auth login` runs any more, at most as long as its
   * device code stays valid, then reports the tools. One watcher at a time.
   */
  #watch(context: GhLoginContext) {
    if (this.#watching) return;
    this.#watching = true;
    const deadline = this.#now() + this.#maxMs;
    const pollMs = this.#deps.pollMs ?? 5_000;
    void (async () => {
      try {
        while (this.#now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, pollMs));
          if (!(await this.#ghLoginWaits(context))) break;
        }
        await context.reportTools();
      } catch (error) {
        this.#deps.log('error', 'runner.gh_login_watch_failed', {
          detail: errorDetail(error),
        });
      } finally {
        this.#watching = false;
      }
    })();
  }

  async #run(
    login: RunningLogin,
    child: ChildProcessWithoutNullStreams,
    context: GhLoginContext,
  ) {
    let result: LoginResult;
    let userCode: string | undefined;
    try {
      const outcome = await this.#follow(login, child, context, (code) => {
        userCode = code;
      });
      const tools = await this.#deps.loggedInTools();
      if (!tools.includes('gh'))
        throw new GhLoginError(
          'login_check',
          'gh auth status still fails after the login',
        );
      result = {
        type: 'login.result',
        tool: 'gh',
        loginId: login.id,
        ok: true,
        ...(outcome.account && { account: outcome.account }),
      };
      this.#deps.log('info', 'runner.gh_login_done', {});
    } catch (error) {
      let detail =
        error instanceof GhLoginError ? error.detail : errorDetail(error);
      // The one-time code is useless once the login ended; still left out.
      if (detail && userCode)
        detail = detail.replaceAll(userCode, '[one-time code]');
      this.#deps.log('error', 'runner.gh_login_failed', {
        detail: errorDetail(error),
        ...(detail && { output: detail }),
      });
      result = {
        type: 'login.result',
        tool: 'gh',
        loginId: login.id,
        ok: false,
        error: {
          code: error instanceof GhLoginError ? error.code : 'login_failed',
          message: error instanceof Error ? error.message : String(error),
          ...(detail && { detail }),
        },
      };
    } finally {
      this.#login = undefined;
    }
    context.send(result);
    await context.reportTools().catch((error: unknown) =>
      this.#deps.log('error', 'runner.tools_report_failed', {
        detail: errorDetail(error),
      }),
    );
  }

  /** Relays the device code and waits for `gh` to exit. */
  async #follow(
    login: RunningLogin,
    child: ChildProcessWithoutNullStreams,
    context: GhLoginContext,
    onCode: (code: string) => void,
  ) {
    child.stdin.on('error', () => {});
    let output = '';
    let prompted = false;
    let expired = false;
    const exited = new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code) => resolve(code));
    });
    const timer = setTimeout(() => {
      expired = true;
      login.stop?.();
    }, this.#maxMs);
    const onData = (chunk: Buffer) => {
      output = (output + chunk.toString('utf8')).slice(-16_384);
      if (prompted) return;
      const text = plain(output);
      const userCode = userCodePattern.exec(text)?.[1];
      const url = [...text.matchAll(urlPattern)].some(
        ([link]) => link === deviceUrl,
      );
      if (!userCode || !url) return;
      prompted = true;
      onCode(userCode);
      context.send({
        type: 'login.prompt',
        tool: 'gh',
        loginId: login.id,
        needsCode: false,
        url: deviceUrl,
        userCode,
        expiresAt: this.#now() + this.#timeoutMs,
      });
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    try {
      const code = await exited;
      const tail = plain(output).trim().slice(-3000);
      if (login.cancelled)
        throw new GhLoginError('login_cancelled', 'The gh login was cancelled');
      if (expired || (code !== 0 && /expired/iu.test(tail)))
        throw new GhLoginError(
          'login_expired',
          'The gh device code expired before it was authorized',
          tail,
        );
      if (code !== 0)
        throw new GhLoginError(
          'login_failed',
          prompted
            ? `gh auth login exited with ${code}`
            : `gh auth login exited with ${code} before showing a device code`,
          tail,
        );
      const account = /Logged in as ([A-Za-z0-9-]+)/u.exec(tail)?.[1];
      return { ...(account && { account }) };
    } finally {
      clearTimeout(timer);
    }
  }
}
