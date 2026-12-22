import type {
  GatewayMessage,
  GitIdentity,
  RunnerCapabilities,
  RunnerClaudeAuth,
  RunnerJobActivity,
  RunnerJobEvent,
  RunnerMessage,
  RunnerQueuedReason,
} from '@tsugimori/core/runner-protocol';

import {
  runnerPaths as gatewayPaths,
  parseFrame,
  runnerActivityCommandChars,
  runnerCloseCodes,
  runnerDiffChunkBytes,
  runnerFrameBytes,
  runnerProtocol,
  runnerUpdateExitCode,
} from '@tsugimori/core/runner-protocol';
import { readdir, readFile, rm, statfs } from 'node:fs/promises';
import { arch, availableParallelism, hostname, platform } from 'node:os';
import { WebSocket } from 'ws';

import type { Backend } from './backends.ts';
import type { ClaudeCliFollower } from './claude-version.ts';
import type { RunnerConfig, RunnerPaths } from './config.ts';
import type { DriverDeps } from './driver-claude.ts';
import type { GhLogin } from './gh-login.ts';
import type { GitContext } from './git.ts';
import type { RunnerLocale } from './messages.ts';
import type { Redactor } from './redact.ts';

import { shellQuote } from './backends.ts';
import { readHostIdentity } from './commit-identity.ts';
import { readRunnerConfig, writeRunnerConfig } from './config.ts';
import { ClaudeJob, isFinalState } from './driver-claude.ts';
import { DirectRuns } from './exec.ts';
import { branchDiff, pruneSalvage } from './git.ts';
import { runnerMessages } from './messages.ts';
import { Outbox } from './outbox.ts';
import { proxyAgent, proxySettings } from './proxy.ts';
import { errorDetail, logLine } from './redact.ts';

/**
 * Characters of a background task's command that `activity` carries. Kept
 * whole, then `…`, so the status message clips it as it did the longer text.
 */
export const runnerBackgroundCommandChars = 60;

function clipBackgroundCommand(chars: string[]) {
  return chars.length > runnerBackgroundCommandChars
    ? `${chars.slice(0, runnerBackgroundCommandChars).join('').trimEnd()}…`
    : chars.join('');
}

export interface LoopLimits {
  backoffMaxMs: number;
  backoffResetAfterMs: number;
  backoffStartMs: number;
  idleStopMs: number;
  keepFinishedMs: number;
  pollMs: number;
  resourceCheckMs: number;
}

export const loopLimits: Readonly<LoopLimits> = {
  backoffStartMs: 1_000,
  backoffMaxMs: 60_000,
  backoffResetAfterMs: 10 * 60_000,
  pollMs: 1_000,
  resourceCheckMs: 60_000,
  idleStopMs: 30 * 60_000,
  /** Finished job directories and salvage refs are kept this long. */
  keepFinishedMs: 14 * 24 * 60 * 60_000,
};

export type AgentStatus = Omit<RunnerCapabilities['agents'][number], 'kind'>;

export interface LoopDeps {
  /** Login state of Claude Code for jobs; checked before a job starts. */
  agentStatus(): Promise<AgentStatus>;
  backend: Backend;
  backendErrors: RunnerCapabilities['backendErrors'];
  /**
   * Follows the gateway's Claude CLI version (`welcome.claudeCli`,
   * `claude.cli`); container backends only. Absent, the version is ignored:
   * a host runner's jobs run `claude` from the PATH.
   */
  claudeCli?: ClaudeCliFollower;
  claudeConfigDir?: string;
  config: RunnerConfig;
  gatewayHost?: RunnerCapabilities['gatewayHost'];
  /**
   * Handles `login.start` and `login.cancel` with `tool: 'gh'`; absent when
   * `gh` is not installed where jobs run.
   */
  ghLogin?: Pick<GhLogin, 'cancel' | 'start'>;
  git: GitContext;
  /** The machine's global git identity; `readHostIdentity` by default. */
  hostIdentity?(): Promise<GitIdentity>;
  /** Variables for every job: `runner.env` and the stored Claude secrets. */
  jobEnv(): Promise<Record<string, string>>;
  /**
   * `jobEnv` with the Claude login it carries, read once for each new job;
   * `jobEnv` alone when absent.
   */
  jobSetup?(): Promise<{
    env: Record<string, string>;
    login?: RunnerClaudeAuth;
  }>;
  /** The lead's git environment for a job's repository (`gitEnv`). */
  leadGitEnv: DriverDeps['leadGitEnv'];
  /** Overrides of `loopLimits`, which apply where a value is not given. */
  limits?: Partial<LoopLimits>;
  /** The tools that are logged in, checked for each `hello`. */
  loggedInTools(): Promise<RunnerCapabilities['loggedInTools']>;
  /** Handles `login.start` and `login.answer` (§11.2). */
  login?: {
    answer(loginId: string, code: string): Promise<void>;
    /** Drops the runner's own login (`login.start` with `gateway`). */
    clear(): Promise<void>;
    start(
      method: 'api-key' | 'login' | 'token',
      send: (message: RunnerMessage) => void,
    ): Promise<void>;
  };
  mcpHelper: string;
  now?: () => number;
  /**
   * Called with `welcome.update` at once, also while jobs run: their agents
   * run detached and survive the restart. `exit` stops the runner with
   * `runnerUpdateExitCode` once no job is in a runner step; `report` goes to
   * the gateway.
   */
  onUpdate?(update: {
    required: boolean;
    sha: string;
  }): Promise<{ exit: boolean; report?: RunnerMessage }>;
  /** Called after each `welcome`; a returned report goes to the gateway. */
  onWelcome?(): Promise<RunnerMessage | undefined>;
  paths: RunnerPaths;
  redactor: Redactor;
  sha: string;
  sshPublicKey: string;
  /** `gh` and `glab` where jobs run, for `/status`. */
  tools: RunnerCapabilities['tools'];
  version: string;
}

type Outgoing = RunnerMessage;

/** Jittered exponential backoff: 1 s doubling to 60 s, ±20 %. */
export function backoffDelay(
  attempt: number,
  random = Math.random,
  limits: Pick<LoopLimits, 'backoffMaxMs' | 'backoffStartMs'> = loopLimits,
) {
  const base = Math.min(
    limits.backoffMaxMs,
    limits.backoffStartMs * 2 ** attempt,
  );
  return Math.round(base * (0.8 + random() * 0.4));
}

export function socketUrl(gatewayUrl: string) {
  const url = new URL(gatewayUrl);
  if (url.protocol === 'https:') url.protocol = 'wss:';
  if (url.protocol === 'http:') url.protocol = 'ws:';
  if (!url.pathname.endsWith(gatewayPaths.socket))
    url.pathname = url.pathname.replace(/\/+$/, '') + gatewayPaths.socket;
  return url;
}

async function memAvailableBytes() {
  try {
    const text = await readFile('/proc/meminfo', 'utf8');
    const kib = /^MemAvailable:\s+(\d+)\s+kB/m.exec(text)?.[1];
    return kib ? Number(kib) * 1024 : 0;
  } catch {
    return 0;
  }
}

/**
 * The runner process: one WebSocket to the gateway, jobs driven by
 * `ClaudeJob`, events through the outbox.
 */
export class RunnerLoop {
  readonly #deps: LoopDeps;
  readonly #limits: LoopLimits;
  readonly #outbox: Outbox;
  readonly #jobs = new Map<string, ClaudeJob>();
  readonly #handled = new Map<string, Promise<void>>();
  /** Direct runs (`runner.exec`), outside the lead job slots. */
  readonly #directRuns: DirectRuns;
  #socket?: WebSocket;
  #ready = false;
  #stopped = false;
  #exit?: (code: number) => void;
  #timers: NodeJS.Timeout[] = [];
  #lastCapacity = '';
  /** The agents as last reported to the gateway, as JSON. */
  #agentsSent = '';
  /** The logged-in tools as last reported to the gateway, as JSON. */
  #toolsSent = '';
  /**
   * Each job's `GH_TOKEN` from the gateway (`ghToken`), in memory only: a
   * restarted runner gets them again with `welcome.ghTokens`.
   */
  readonly #ghTokens = new Map<string, string>();
  #lastActiveAt: number;
  #containerStopped = false;
  #update?: { required: boolean; sha: string };
  #updating = false;
  /** Set once an update is ready: new jobs wait while running steps end. */
  #restarting = false;
  #blocked?: RunnerQueuedReason;
  #lastPing = 0;
  locale: RunnerLocale = 'en';

  constructor(deps: LoopDeps) {
    this.#deps = deps;
    this.#limits = { ...loopLimits, ...deps.limits };
    this.#outbox = new Outbox(deps.paths.outbox);
    this.#lastActiveAt = this.#now();
    // A direct run uses a query job's environment: the image, `runner.env`
    // and the lead's ssh command with the work key and `known_hosts`.
    this.#directRuns = new DirectRuns({
      backend: deps.backend,
      env: () => deps.jobEnv(),
      pidDir: deps.paths.jobs,
      redact: (text) => deps.redactor.redact(text),
      sshCommand: () => deps.leadGitEnv(null).GIT_SSH_COMMAND ?? 'ssh',
    });
    // A switched or failed Claude CLI version changes `version` or
    // `cliError` in the agents report.
    deps.claudeCli?.onChange(() => {
      void this.#reportAgents().catch((error: unknown) =>
        this.#log('error', 'runner.agents_report_failed', {
          detail: errorDetail(error),
        }),
      );
    });
  }

  #now() {
    return (this.#deps.now ?? Date.now)();
  }

  #log(
    level: 'error' | 'info' | 'warn',
    event: string,
    fields: Record<string, unknown> = {},
  ) {
    const redact = this.#deps.redactor.redact;
    logLine(redact, level, event, fields);
    if (level !== 'info' && this.#ready) {
      const { detail, ...rest } = fields;
      this.#send({
        type: 'log',
        level,
        event: event.replace(/^runner\./, ''),
        fields: Object.fromEntries(
          Object.entries(rest).filter(
            (entry): entry is [string, boolean | null | number | string] =>
              ['boolean', 'number', 'string'].includes(typeof entry[1]) ||
              entry[1] === null,
          ),
        ),
        ...(typeof detail === 'string' && { detail: redact(detail) }),
      });
    }
  }

  #send(message: Outgoing) {
    const socket = this.#socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    const text = this.#deps.redactor.redact(JSON.stringify(message));
    if (Buffer.byteLength(text) > runnerFrameBytes) {
      logLine(this.#deps.redactor.redact, 'error', 'runner.frame_too_large', {
        kind: message.type,
      });
      return false;
    }
    socket.send(text);
    return true;
  }

  get jobs() {
    return this.#jobs;
  }

  #driverDeps(env: Record<string, string>): DriverDeps {
    const { config } = this.#deps;
    return {
      backend: this.#deps.backend,
      env,
      frameworkIdentity: () => config.git,
      git: this.#deps.git,
      hostIdentity: this.#deps.hostIdentity ?? (() => readHostIdentity()),
      jobSecrets: (jobId): Record<string, string> => {
        const token = this.#ghTokens.get(jobId);
        return token ? { GH_TOKEN: token } : {};
      },
      jobsDir: this.#deps.paths.jobs,
      leadGitEnv: this.#deps.leadGitEnv,
      mcpHelper: this.#deps.mcpHelper,
      model: config.agent.model,
      log: (level, event, fields) => this.#log(level, event, fields),
      emit: (event) => this.#emit(event),
      onFinal: (jobId) => {
        this.#ghTokens.delete(jobId);
        void this.#capacity(true);
      },
      ...(this.#deps.claudeConfigDir && {
        claudeConfigDir: this.#deps.claudeConfigDir,
      }),
      ...(this.#deps.now && { now: this.#deps.now }),
    };
  }

  async #emit(event: Parameters<DriverDeps['emit']>[0]) {
    const stored = await this.#outbox.append(event);
    if (this.#ready) this.#send(stored);
  }

  /** Loads jobs from `jobs/*\/meta.json` and the outbox sequence numbers. */
  async load() {
    await this.#outbox.restore();
    let ids: string[] = [];
    try {
      ids = await readdir(this.#deps.paths.jobs);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const env = await this.#deps.jobEnv();
    for (const id of ids) {
      try {
        const job = await ClaudeJob.load(this.#driverDeps(env), id);
        this.#jobs.set(id, job);
      } catch (error) {
        this.#log('error', 'runner.job_load_failed', {
          jobId: id,
          detail: errorDetail(error),
        });
      }
    }
  }

  async #inventory() {
    const pending = await this.#outbox.pending();
    const unacked = new Set(pending.map((event) => event.jobId));
    const jobs: Extract<RunnerMessage, { type: 'hello' }>['jobs'] = [];
    for (const job of this.#jobs.values()) {
      const { meta } = job;
      if (isFinalState(meta.state) && !unacked.has(job.id)) continue;
      jobs.push({
        jobId: job.id,
        state: meta.state,
        seq: this.#outbox.seq(job.id),
        branch: meta.dispatch.branch,
        ...(meta.sessionId && { sessionId: meta.sessionId }),
        ...(meta.state === 'queued' && meta.reason && { reason: meta.reason }),
      });
    }
    return jobs;
  }

  async capabilities(): Promise<RunnerCapabilities> {
    const { config } = this.#deps;
    const proxy = proxySettings();
    const [agents, loggedInTools] = await Promise.all([
      this.#agents(),
      this.#deps.loggedInTools(),
    ]);
    return {
      os: platform(),
      arch: arch(),
      hostname: hostname(),
      backend: this.#deps.backend.kind,
      backendErrors: this.#deps.backendErrors,
      agents,
      maxJobs: config.maxJobs,
      git: config.git,
      sshPublicKey: this.#deps.sshPublicKey,
      tools: this.#deps.tools,
      loggedInTools,
      proxy: {
        https: Boolean(proxy.https),
        ...(proxy.noProxy && { noProxy: proxy.noProxy }),
      },
      ...(this.#deps.gatewayHost && { gatewayHost: this.#deps.gatewayHost }),
    };
  }

  #activeJobs() {
    return [...this.#jobs.values()].filter(
      (job) => !isFinalState(job.meta.state),
    );
  }

  async #resources() {
    const { config, paths } = this.#deps;
    let diskFreeBytes = 0;
    try {
      const fs = await statfs(paths.root);
      diskFreeBytes = fs.bavail * fs.bsize;
    } catch (error) {
      this.#log('warn', 'runner.statfs_failed', { detail: errorDetail(error) });
    }
    const memory = await memAvailableBytes();
    const resources = {
      cpus: availableParallelism(),
      diskFreeBytes,
      memAvailableBytes: memory,
    };
    const short: string[] = [];
    if (diskFreeBytes < config.resources.minDiskMiB * 1024 * 1024)
      short.push(
        `disk ${Math.floor(diskFreeBytes / 1024 / 1024)} MiB free < ${config.resources.minDiskMiB} MiB`,
      );
    if (memory < config.resources.minMemoryMiB * 1024 * 1024)
      short.push(
        `memory ${Math.floor(memory / 1024 / 1024)} MiB available < ${config.resources.minMemoryMiB} MiB`,
      );
    return { resources, blocked: short.length ? short.join(', ') : undefined };
  }

  /** Sends `capacity` when free slots or the resource gate changed (or when forced). */
  async #capacity(force = false) {
    const { config } = this.#deps;
    const { resources, blocked } = await this.#resources();
    this.#blocked = blocked
      ? { code: 'resources', detail: blocked }
      : undefined;
    const free = Math.max(0, config.maxJobs - this.#activeJobs().length);
    const key = `${free}|${blocked ?? ''}`;
    if (!force && key === this.#lastCapacity) return;
    this.#lastCapacity = key;
    this.#send({
      type: 'capacity',
      free: blocked ? 0 : free,
      maxJobs: config.maxJobs,
      resources,
      ...(blocked && { blocked: { code: 'resources', detail: blocked } }),
    });
    void this.#startQueued();
  }

  /**
   * Sends what each running job's lead is doing (`activity`), so the gateway
   * can show and report a job without new output. Not stored: the next one
   * replaces it.
   */
  reportActivity() {
    if (!this.#ready) return;
    const now = this.#now();
    const redact = this.#deps.redactor.redact;
    const jobs = this.#activeJobs().flatMap((job) => {
      const reported = job.activity(now);
      if (!reported) return [];
      const { command, subagents, ...rest } = reported;
      const activity: RunnerJobActivity = rest;
      // Redacted before it is clipped, so no part of a secret is left.
      const clip = (text: string) => {
        const chars = [...redact(text)];
        return chars.length > runnerActivityCommandChars
          ? `${chars.slice(0, runnerActivityCommandChars - 1).join('')}…`
          : chars.join('');
      };
      if (command)
        activity.command = {
          runningMs: command.runningMs,
          text: command.background
            ? clipBackgroundCommand([...redact(command.text)])
            : clip(command.text),
        };
      if (subagents)
        activity.subagents = subagents.map(
          ({ output, quietMs, title, tool }) => ({
            title: clip(title),
            quietMs,
            ...(tool && { tool: clip(tool) }),
            ...(output && { output: clip(output) }),
          }),
        );
      return [activity];
    });
    if (jobs.length) this.#send({ type: 'activity', jobs });
  }

  /**
   * Whether a turn of a job in the shared container runs: the container is
   * then not recreated for a new image (`BackendSetup.turnRunning`).
   */
  turnRunning() {
    return this.#activeJobs().some(
      (job) => !job.meta.dispatch.isolated && job.turnRuns,
    );
  }

  /**
   * Whether the pending update holds new jobs: a required one (the protocol
   * changed) always, any other only once it is ready and the runner waits
   * for the steps in progress to end before it restarts.
   */
  #updateHolds(update: { required: boolean; sha: string }) {
    return update.required || this.#restarting;
  }

  /**
   * Starts queued jobs unless a runner gate (resources, update, login) holds
   * them. A job stays queued while it prepares its worktree; it is already
   * starting (`busy`), so a gate that closed meanwhile neither reports it as
   * held nor stops it.
   */
  async #startQueued() {
    const queued = [...this.#jobs.values()].filter(
      (job) => job.meta.state === 'queued' && !job.busy,
    );
    if (!queued.length) return;
    let reason: RunnerQueuedReason | undefined = this.#blocked;
    let login: RunnerQueuedReason | undefined;
    if (!reason) {
      const agent = await this.#deps.agentStatus();
      if (agent.login === 'missing' || agent.login === 'expired')
        login = { code: 'agent_login', detail: `claude login ${agent.login}` };
    }
    // Decided after the await, with no await before the jobs start, so an
    // update that began meanwhile is seen.
    const update = this.#update;
    if (!reason && update && this.#updateHolds(update)) {
      reason = { code: 'updating', detail: update.sha };
      void this.#maybeUpdate();
    }
    reason ??= login;
    for (const job of queued) {
      // Checked again: another pass may have started it during an await.
      if (job.busy || job.meta.state !== 'queued') continue;
      if (reason) await job.queue(reason);
      else {
        this.#lastActiveAt = this.#now();
        this.#containerStopped = false;
        void job.start();
      }
    }
  }

  #slot() {
    const used = new Set(this.#activeJobs().map((job) => job.meta.slot));
    for (let slot = 0; ; slot += 1) if (!used.has(slot)) return slot;
  }

  /** Keeps a job's `ghToken` in memory and redacts it everywhere. */
  #keepGhToken(jobId: string, token: string | undefined) {
    if (!token) return;
    this.#deps.redactor.add(token);
    this.#ghTokens.set(jobId, token);
  }

  async #dispatch(message: Extract<GatewayMessage, { type: 'job.dispatch' }>) {
    this.#keepGhToken(message.jobId, message.ghToken);
    if (!this.#jobs.has(message.jobId)) {
      const { env, login } = this.#deps.jobSetup
        ? await this.#deps.jobSetup()
        : { env: await this.#deps.jobEnv() };
      const job = new ClaudeJob(
        this.#driverDeps(env),
        ClaudeJob.newMeta(message, this.#slot()),
      );
      await job.save();
      this.#jobs.set(job.id, job);
      if (login)
        this.#log('info', 'runner.job_login', { jobId: job.id, ...login });
      await this.#emit({
        type: 'job.accepted',
        jobId: job.id,
        ...(login && { login }),
      });
    }
    this.#send({ type: 'done', requestId: message.requestId });
    await this.#capacity(true);
  }

  #job(jobId: string) {
    const job = this.#jobs.get(jobId);
    if (!job)
      throw Object.assign(new Error(`Unknown job ${jobId}`), {
        code: 'unknown_job',
      });
    return job;
  }

  async #diff(message: Extract<GatewayMessage, { type: 'job.diff' }>) {
    const job = this.#job(message.jobId);
    const { dispatch, mirror } = job.meta;
    if (!mirror || dispatch.branch === null)
      throw Object.assign(
        new Error(
          dispatch.branch === null
            ? 'A query job has no branch'
            : 'The job has no branch yet',
        ),
        { code: 'no_branch' },
      );
    const text = await branchDiff(this.#deps.git, {
      base: dispatch.base,
      branch: dispatch.branch,
      mirror,
      ...(message.path && { path: message.path }),
    });
    const bytes = Buffer.from(text, 'utf8');
    const offset = Math.max(0, message.offset ?? 0);
    const end = Math.min(bytes.length, offset + runnerDiffChunkBytes);
    this.#send({
      type: 'diff.chunk',
      requestId: message.requestId,
      text: bytes.subarray(offset, end).toString('utf8'),
      ...(end < bytes.length && { nextOffset: end }),
    });
  }

  /** Runs a gateway command once per `requestId` and answers it. */
  #command(
    message: Extract<GatewayMessage, { requestId: string }>,
    work: () => Promise<void>,
  ) {
    if (this.#handled.has(message.requestId)) return;
    const run = work().catch((error: unknown) => {
      const code = (error as { code?: unknown }).code;
      this.#log('error', 'runner.command_failed', {
        kind: message.type,
        detail: errorDetail(error),
      });
      this.#send({
        type: 'error',
        requestId: message.requestId,
        code: typeof code === 'string' ? code : 'failed',
        message: error instanceof Error ? error.message : String(error),
        detail: errorDetail(error),
      });
    });
    this.#handled.set(message.requestId, run);
    if (this.#handled.size > 1000) {
      const [first] = this.#handled.keys();
      if (first) this.#handled.delete(first);
    }
  }

  async #welcome(message: Extract<GatewayMessage, { type: 'welcome' }>) {
    this.locale = message.locale;
    this.#ready = true;
    for (const { ghToken, jobId } of message.ghTokens ?? []) {
      const job = this.#jobs.get(jobId);
      if (job && !isFinalState(job.meta.state))
        this.#keepGhToken(jobId, ghToken);
    }
    for (const { jobId, reason } of message.reconcile.cancel) {
      const job = this.#jobs.get(jobId);
      if (!job) continue;
      this.#log('info', 'runner.reconcile_cancel', { jobId, reason });
      if (!isFinalState(job.meta.state)) await job.cancel('superseded');
    }
    for (const event of await this.#outbox.pending()) this.#send(event);
    // Jobs the gateway no longer knows are dropped from the outbox.
    for (const { jobId } of message.reconcile.cancel) {
      const seq = this.#outbox.seq(jobId);
      if (seq) await this.#outbox.ack(jobId, seq);
    }
    this.#update = message.update;
    if (message.claudeCli) this.#followClaudeCli(message.claudeCli);
    const report = await this.#deps.onWelcome?.();
    if (report) this.#send(report);
    await this.#capacity(true);
    void this.#maybeUpdate();
  }

  /**
   * Updates without waiting for running jobs (§16): their agents run detached
   * and survive the restart, and the next runner process follows them on.
   * New jobs keep starting while a remote runner builds the new revision;
   * once it is ready, they wait only until no job is in a runner step, such
   * as preparing its worktree or starting a turn, and the runner restarts.
   */
  async #maybeUpdate() {
    const update = this.#update;
    if (!update || !this.#deps.onUpdate || this.#updating) return;
    this.#updating = true;
    try {
      const { exit, report } = await this.#deps.onUpdate(update);
      if (report) this.#send(report);
      if (exit) {
        this.#restarting = true;
        while (!this.#stopped && this.#activeJobs().some((job) => job.busy))
          await new Promise((resolve) => setTimeout(resolve, 50));
        return this.stop(runnerUpdateExitCode);
      }
      if (this.#update === update) this.#update = undefined;
      void this.#startQueued();
    } catch (error) {
      this.#log('error', 'runner.update_failed', {
        sha: update.sha,
        detail: errorDetail(error),
      });
      if (this.#update === update) this.#update = undefined;
      void this.#startQueued();
    } finally {
      this.#updating = false;
    }
  }

  /** Starts following the gateway's Claude CLI version, without waiting. */
  #followClaudeCli(version: string) {
    void this.#deps.claudeCli?.follow(version).catch((error: unknown) =>
      this.#log('error', 'runner.claude_cli_follow_failed', {
        version,
        detail: errorDetail(error),
      }),
    );
  }

  async #message(text: string) {
    const message = parseFrame<GatewayMessage>(text);
    if (!message) return this.#log('warn', 'runner.bad_frame');
    switch (message.type) {
      case 'welcome':
        return this.#welcome(message);
      case 'ack':
        return this.#outbox.ack(message.jobId, message.seq);
      case 'agents.check':
        return this.#reportAgents();
      case 'claude.cli':
        return this.#followClaudeCli(message.version);
      case 'job.dispatch':
        return this.#command(message, () => this.#dispatch(message));
      case 'job.reply':
        return this.#command(message, async () => {
          await this.#job(message.jobId).reply(
            message.questionId,
            message.text,
          );
          this.#send({ type: 'done', requestId: message.requestId });
        });
      case 'job.cancel':
        return this.#command(message, async () => {
          const job = this.#jobs.get(message.jobId);
          this.#send({ type: 'done', requestId: message.requestId });
          if (job) await job.cancel(message.reason);
        });
      case 'job.supplement':
        return this.#command(message, async () => {
          const job = this.#jobs.get(message.jobId);
          if (!job)
            throw Object.assign(new Error('The job has ended'), {
              code: 'job_finished',
            });
          await job.supplement(message.supplementId, message.text);
          this.#send({ type: 'done', requestId: message.requestId });
        });
      case 'job.pause':
        // A job this runner does not have is not running here: ignored too.
        return this.#command(message, async () => {
          await this.#jobs.get(message.jobId)?.pause(message.reason);
          this.#send({ type: 'done', requestId: message.requestId });
        });
      case 'job.diff':
        return this.#command(message, () => this.#diff(message));
      case 'runner.exec':
        return this.#command(message, async () => {
          const result = await this.#directRuns.run(message);
          this.#send({
            type: 'exec.result',
            requestId: message.requestId,
            ...result,
          });
        });
      case 'login.start':
        if (message.tool === 'gh')
          return this.#command(message, () => this.#ghLoginStart(message));
        return this.#command(message, async () => {
          const { login } = this.#deps;
          if (!login)
            throw Object.assign(new Error('This runner has no Claude login'), {
              code: 'no_login',
            });
          const shared = Boolean(this.#deps.config.local);
          // A browser login here would replace the gateway's own login file.
          if (message.method === 'login' && shared)
            throw Object.assign(
              new Error('This runner shares the gateway host login'),
              { code: 'login_shared' },
            );
          if (message.method === 'gateway') {
            if (!shared)
              throw Object.assign(
                new Error(
                  'Only a runner on the gateway host can follow the gateway login',
                ),
                { code: 'login_not_shared' },
              );
            await login.clear();
            this.#send({ type: 'done', requestId: message.requestId });
            void this.#startQueued();
            await this.#reportAgents();
            return;
          }
          this.#send({ type: 'done', requestId: message.requestId });
          await login.start(message.method, (reply) => this.#send(reply));
          void this.#startQueued();
          await this.#reportAgents();
        });
      case 'login.cancel':
        return this.#command(message, async () => {
          if (!this.#deps.ghLogin)
            throw Object.assign(new Error('No gh login is running'), {
              code: 'no_login',
            });
          this.#deps.ghLogin.cancel();
          this.#send({ type: 'done', requestId: message.requestId });
        });
      case 'pr.find':
        return this.#command(message, () => this.#findPrs(message));
      case 'login.answer':
        return this.#command(message, async () => {
          if (!this.#deps.login)
            throw Object.assign(new Error('No login is running'), {
              code: 'no_login',
            });
          await this.#deps.login.answer(message.loginId, message.code);
          this.#send({ type: 'done', requestId: message.requestId });
        });
      case 'runner.git':
        return this.#command(message, async () => {
          await this.#setGitIdentity(message.git);
          this.#send({ type: 'done', requestId: message.requestId });
        });
      default:
        this.#log('warn', 'runner.unknown_message', {
          kind: (message as { type: string }).type,
        });
    }
  }

  /**
   * Starts a relayed `gh` device flow; `done` goes out once `gh` runs, and
   * the prompt and the result follow from `GhLogin`.
   */
  async #ghLoginStart(
    message: Extract<GatewayMessage, { type: 'login.start' }>,
  ) {
    if (message.method !== 'login')
      throw Object.assign(
        new Error(
          `gh logs in with the device flow only, not ${message.method}`,
        ),
        { code: 'bad_method' },
      );
    if (!this.#deps.ghLogin)
      throw Object.assign(
        new Error('gh is not installed where this runner runs jobs'),
        { code: 'no_gh' },
      );
    await this.#deps.ghLogin.start({
      send: (reply) => this.#send(reply),
      jobBackends: () =>
        this.#activeJobs()
          .filter((job) => job.meta.dispatch.isolated)
          .map((job) => job.backend),
      reportTools: () => this.#reportTools(),
    });
    this.#send({ type: 'done', requestId: message.requestId });
  }

  /**
   * Lists the pull requests of a branch in any state with the runner's own
   * `gh` login, in the runner's backend with the jobs' environment.
   */
  async #findPrs(message: Extract<GatewayMessage, { type: 'pr.find' }>) {
    const script = [
      'gh pr list',
      `--repo ${shellQuote(message.repo)}`,
      `--head ${shellQuote(message.branch)}`,
      '--state all --json url,state --limit 10',
    ].join(' ');
    // `#command` sends the error with its `stderr` as detail, redacted.
    const fail = (text: string, stderr: string, cause?: unknown) =>
      Object.assign(new Error(text, { cause }), {
        code: 'pr_find_failed',
        stderr,
      });
    const result = await this.#deps.backend.exec(script, {
      env: await this.#deps.jobEnv(),
      timeoutMs: 30_000,
    });
    if (result.code !== 0)
      throw fail(
        `gh pr list exited with ${result.code}`,
        result.stderr.trim() || result.stdout.trim(),
      );
    let prs: { state: string; url: string }[];
    try {
      prs = (JSON.parse(result.stdout) as { state: unknown; url: unknown }[])
        .filter(
          (pr) => typeof pr.url === 'string' && typeof pr.state === 'string',
        )
        .map((pr) => ({ url: pr.url as string, state: pr.state as string }));
    } catch (error) {
      throw fail('gh pr list did not return JSON', result.stdout, error);
    }
    this.#send({ type: 'pr.found', requestId: message.requestId, prs });
  }

  /**
   * Changes the runner's own git identity in `runner.json` and for jobs that
   * start from now on; running jobs keep the identity they started with.
   */
  async #setGitIdentity(git: GitIdentity) {
    const name = git.name.trim();
    const email = git.email.trim();
    if (!name || !email || /[<>\n]/.test(name + email))
      throw Object.assign(
        new Error('A git identity needs a name and an email'),
        {
          code: 'bad_git_identity',
        },
      );
    const { paths, config } = this.#deps;
    const stored = await readRunnerConfig(paths);
    await writeRunnerConfig(paths, { ...stored, git: { name, email } });
    config.git = { name, email };
    this.#log('info', 'runner.git_identity_changed', {});
  }

  #connect(): Promise<{ code: number; connectedMs: number; reason: string }> {
    const { config } = this.#deps;
    const url = socketUrl(config.gateway.url);
    const agent = proxyAgent(url, proxySettings());
    const socket = new WebSocket(url, {
      headers: { Authorization: `Bearer ${config.gateway.token}` },
      maxPayload: runnerFrameBytes,
      perMessageDeflate: true,
      handshakeTimeout: 30_000,
      ...(agent && { agent }),
    });
    this.#socket = socket;
    const openedAt = { at: 0 };
    return new Promise((resolve) => {
      let watchdog: NodeJS.Timeout | undefined;
      socket.on('open', async () => {
        openedAt.at = this.#now();
        this.#lastPing = this.#now();
        watchdog = setInterval(() => {
          // The gateway pings every 30 s; three missed pings mean it is gone.
          if (this.#now() - this.#lastPing > 90_000) socket.terminate();
        }, 10_000);
        try {
          const capabilities = await this.capabilities();
          this.#agentsSent = JSON.stringify(capabilities.agents);
          this.#toolsSent = JSON.stringify(capabilities.loggedInTools);
          socket.send(
            JSON.stringify({
              type: 'hello',
              protocol: runnerProtocol,
              sha: this.#deps.sha,
              version: this.#deps.version,
              capabilities,
              jobs: await this.#inventory(),
            } satisfies Outgoing),
          );
        } catch (error) {
          this.#log('error', 'runner.hello_failed', {
            detail: errorDetail(error),
          });
          socket.terminate();
        }
      });
      socket.on('ping', () => {
        this.#lastPing = this.#now();
      });
      socket.on('message', (data) => {
        this.#lastPing = this.#now();
        void this.#message(data.toString()).catch((error: unknown) =>
          this.#log('error', 'runner.message_failed', {
            detail: errorDetail(error),
          }),
        );
      });
      socket.on('unexpected-response', (_request, response) => {
        resolve({
          code: response.statusCode ?? 0,
          reason: `HTTP ${response.statusCode}`,
          connectedMs: 0,
        });
        socket.terminate();
      });
      socket.on('error', (error) => {
        this.#log('warn', 'runner.socket_error', {
          detail: errorDetail(error),
        });
      });
      socket.on('close', (code, reason) => {
        clearInterval(watchdog);
        this.#ready = false;
        resolve({
          code,
          reason: reason.toString() || String(code),
          connectedMs: openedAt.at ? this.#now() - openedAt.at : 0,
        });
      });
    });
  }

  /**
   * Tells the gateway when the agent's login state changed since the last
   * report, such as a new login with a later expiry; checked hourly, after a
   * relayed login and when the gateway's own login changed (`agents.check`).
   */
  async #reportAgents() {
    if (!this.#ready) return;
    const agents = await this.#agents();
    const text = JSON.stringify(agents);
    if (text === this.#agentsSent) return;
    this.#agentsSent = text;
    this.#send({ type: 'agents', agents });
  }

  /** The agents with their login state and Claude CLI version. */
  async #agents(): Promise<RunnerCapabilities['agents']> {
    const status = await this.#deps.agentStatus();
    const cliError = this.#deps.claudeCli?.error();
    return [{ kind: 'claude', ...status, ...(cliError && { cliError }) }];
  }

  /**
   * Tells the gateway when the logged-in tools changed since the last
   * report, such as after a `gh` login; checked hourly and after each `gh`
   * login ends, also one a lead ran itself.
   */
  async #reportTools() {
    if (!this.#ready) return;
    const loggedInTools = await this.#deps.loggedInTools();
    const text = JSON.stringify(loggedInTools);
    if (text === this.#toolsSent) return;
    this.#toolsSent = text;
    this.#send({ type: 'tools', loggedInTools });
  }

  #every(ms: number, work: () => Promise<void> | void) {
    const timer = setInterval(() => {
      void Promise.resolve(work()).catch((error: unknown) =>
        this.#log('error', 'runner.timer_failed', {
          detail: errorDetail(error),
        }),
      );
    }, ms);
    timer.unref?.();
    this.#timers.push(timer);
  }

  async #housekeeping() {
    const now = this.#now();
    if (this.#activeJobs().length) this.#lastActiveAt = now;
    else if (
      !this.#containerStopped &&
      now - this.#lastActiveAt > this.#limits.idleStopMs
    ) {
      this.#containerStopped = true;
      await this.#deps.backend.stop();
    }
    const pending = new Set(
      (await this.#outbox.pending()).map((event) => event.jobId),
    );
    const mirrors = new Set<string>();
    for (const job of [...this.#jobs.values()]) {
      if (job.meta.mirror) mirrors.add(job.meta.mirror);
      if (
        isFinalState(job.meta.state) &&
        !pending.has(job.id) &&
        (await job.age()) > this.#limits.keepFinishedMs
      ) {
        await rm(job.dir, { recursive: true, force: true });
        await this.#outbox.forget(job.id);
        this.#jobs.delete(job.id);
      }
    }
    await pruneSalvage(
      this.#deps.git,
      [...mirrors],
      this.#limits.keepFinishedMs,
      now,
    );
  }

  /**
   * Runs until revoked (exit 0) or stopped. Resolves with the process exit
   * code: 0 after revocation, `runnerUpdateExitCode` after an update.
   */
  async run(print: (text: string) => void, cleanup: string) {
    await this.load();
    this.#every(this.#limits.pollMs, async () => {
      await Promise.all(this.#activeJobs().map((job) => job.poll()));
      // A prepared Claude CLI version switches once the last turn ended.
      await this.#deps.claudeCli?.settle();
    });
    this.#every(this.#limits.resourceCheckMs, async () => {
      this.reportActivity();
      await this.#capacity();
      await this.#maybeUpdate();
    });
    this.#every(60 * 60_000, async () => {
      await this.#housekeeping();
      // A failed image build is tried again.
      await this.#deps.claudeCli?.settle(true);
      await this.#reportAgents();
      await this.#reportTools();
    });
    const exit = new Promise<number>((resolve) => (this.#exit = resolve));
    void (async () => {
      let attempt = 0;
      while (!this.#stopped) {
        print(
          runnerMessages(this.locale).connecting(
            socketUrl(this.#deps.config.gateway.url).origin,
          ),
        );
        const closed = await this.#connect().catch((error: unknown) => ({
          code: 0,
          reason: error instanceof Error ? error.message : String(error),
          connectedMs: 0,
        }));
        if (this.#stopped) break;
        if (closed.code === runnerCloseCodes.revoked || closed.code === 401) {
          print(runnerMessages(this.locale).revoked(cleanup));
          this.#log('warn', 'runner.revoked', { reason: closed.reason });
          return this.stop(0);
        }
        if (closed.connectedMs > this.#limits.backoffResetAfterMs) attempt = 0;
        const delay = backoffDelay(attempt, Math.random, this.#limits);
        attempt += 1;
        print(
          runnerMessages(this.locale).reconnecting(
            Math.round(delay / 1000),
            closed.reason,
          ),
        );
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    })();
    return exit;
  }

  stop(code = 0) {
    this.#stopped = true;
    // Direct runs do not hold an update back: each ends with an error, sent
    // before the socket closes.
    const reason =
      code === runnerUpdateExitCode ? 'the runner is updating' : 'stopping';
    for (const requestId of this.#directRuns.abortAll(reason))
      this.#send({
        type: 'error',
        requestId,
        code: 'runner_stopping',
        message: `The runner stopped the direct run: ${reason}`,
      });
    for (const timer of this.#timers) clearInterval(timer);
    this.#timers = [];
    this.#socket?.close(1001, 'stopping');
    this.#exit?.(code);
  }
}

export type { RunnerJobEvent };
