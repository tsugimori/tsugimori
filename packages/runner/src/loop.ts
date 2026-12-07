import type {
  GatewayMessage,
  RunnerCapabilities,
  RunnerJobEvent,
  RunnerMessage,
  RunnerQueuedReason,
} from '@tsugimori/core/runner-protocol';

import {
  runnerPaths as gatewayPaths,
  parseFrame,
  runnerCloseCodes,
  runnerDiffChunkBytes,
  runnerFrameBytes,
  runnerProtocol,
} from '@tsugimori/core/runner-protocol';
import { readdir, readFile, rm, statfs } from 'node:fs/promises';
import { arch, availableParallelism, hostname, platform } from 'node:os';
import { WebSocket } from 'ws';

import type { Backend } from './backends.ts';
import type { RunnerConfig, RunnerPaths } from './config.ts';
import type { DriverDeps } from './driver-claude.ts';
import type { GitContext } from './git.ts';
import type { RunnerLocale } from './messages.ts';
import type { Redactor } from './redact.ts';

import { run } from './backends.ts';
import { ClaudeJob, isFinalState } from './driver-claude.ts';
import {
  branchDiff,
  dropWorktree,
  fetchMirror,
  pruneSalvage,
  rebaseForMerge,
} from './git.ts';
import { runnerMessages } from './messages.ts';
import { Outbox } from './outbox.ts';
import { proxyAgent, proxySettings } from './proxy.ts';
import { errorDetail, logLine } from './redact.ts';

export const loopLimits = {
  backoffStartMs: 1_000,
  backoffMaxMs: 60_000,
  backoffResetAfterMs: 10 * 60_000,
  pollMs: 1_000,
  resourceCheckMs: 60_000,
  idleStopMs: 30 * 60_000,
  /** Finished job directories and salvage refs are kept this long. */
  keepFinishedMs: 14 * 24 * 60 * 60_000,
};

export interface AgentStatus {
  account?: string;
  login: RunnerCapabilities['agents'][number]['login'];
  version?: string;
}

export interface LoopDeps {
  /** Login state of Claude Code for jobs; checked before a job starts. */
  agentStatus(): Promise<AgentStatus>;
  backend: Backend;
  backendErrors: RunnerCapabilities['backendErrors'];
  claudeConfigDir?: string;
  config: RunnerConfig;
  gatewayHost?: RunnerCapabilities['gatewayHost'];
  git: GitContext;
  /** Variables for every job: `runner.env` and the stored Claude secrets. */
  jobEnv(): Promise<Record<string, string>>;
  /** Handles `login.start` and `login.answer` (§11.2). */
  login?: {
    answer(loginId: string, code: string): Promise<void>;
    start(
      method: 'api-key' | 'login' | 'token',
      send: (message: RunnerMessage) => void,
    ): Promise<void>;
  };
  mcpHelper: string;
  now?: () => number;
  /** Called with `welcome.update` once no job runs; returns whether it exits for the update. */
  onUpdate?(update: { required: boolean; sha: string }): Promise<void>;
  paths: RunnerPaths;
  redactor: Redactor;
  sha: string;
  sshPublicKey: string;
  version: string;
}

type Outgoing = RunnerMessage;

/** Jittered exponential backoff: 1 s doubling to 60 s, ±20 %. */
export function backoffDelay(attempt: number, random = Math.random) {
  const base = Math.min(
    loopLimits.backoffMaxMs,
    loopLimits.backoffStartMs * 2 ** attempt,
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
  readonly #outbox: Outbox;
  readonly #jobs = new Map<string, ClaudeJob>();
  readonly #handled = new Map<string, Promise<void>>();
  #socket?: WebSocket;
  #ready = false;
  #stopped = false;
  #exit?: (code: number) => void;
  #timers: NodeJS.Timeout[] = [];
  #lastCapacity = '';
  #lastActiveAt: number;
  #containerStopped = false;
  #update?: { required: boolean; sha: string };
  #blocked?: RunnerQueuedReason;
  #lastPing = 0;
  locale: RunnerLocale = 'en';

  constructor(deps: LoopDeps) {
    this.#deps = deps;
    this.#outbox = new Outbox(deps.paths.outbox);
    this.#lastActiveAt = this.#now();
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
      git: this.#deps.git,
      jobsDir: this.#deps.paths.jobs,
      mcpHelper: this.#deps.mcpHelper,
      model: config.agent.model,
      log: (level, event, fields) => this.#log(level, event, fields),
      emit: (event) => this.#emit(event),
      onFinal: () => void this.#capacity(true),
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
    await this.#outbox.pending();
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
    const agent = await this.#deps.agentStatus();
    return {
      os: platform(),
      arch: arch(),
      hostname: hostname(),
      backend: this.#deps.backend.kind,
      backendErrors: this.#deps.backendErrors,
      agents: [{ kind: 'claude', ...agent }],
      maxJobs: config.maxJobs,
      git: config.git,
      sshPublicKey: this.#deps.sshPublicKey,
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

  /** Starts queued jobs unless a runner gate (resources, login, update) holds them. */
  async #startQueued() {
    const queued = [...this.#jobs.values()].filter(
      (job) => job.meta.state === 'queued',
    );
    if (!queued.length) return;
    let reason: RunnerQueuedReason | undefined = this.#blocked;
    if (!reason && this.#update)
      reason = { code: 'updating', detail: this.#update.sha };
    if (!reason) {
      const agent = await this.#deps.agentStatus();
      if (agent.login === 'missing' || agent.login === 'expired')
        reason = { code: 'agent_login', detail: `claude login ${agent.login}` };
    }
    for (const job of queued) {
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

  async #dispatch(message: Extract<GatewayMessage, { type: 'job.dispatch' }>) {
    if (!this.#jobs.has(message.jobId)) {
      const env = await this.#deps.jobEnv();
      const job = new ClaudeJob(
        this.#driverDeps(env),
        ClaudeJob.newMeta(message, this.#slot()),
      );
      await job.save();
      this.#jobs.set(job.id, job);
      await this.#emit({ type: 'job.accepted', jobId: job.id });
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
    if (!mirror)
      throw Object.assign(new Error('The job has no branch yet'), {
        code: 'no_branch',
      });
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

  /**
   * `job.merge`: checks that `sha` is the job branch head, rebases it onto
   * the fetched base and runs the repository's check and commitlint (§12).
   */
  async #merge(message: Extract<GatewayMessage, { type: 'job.merge' }>) {
    const job = this.#job(message.jobId);
    const reply = (ok: boolean, output: string, code?: string) => {
      this.#send({
        type: 'merge.result',
        requestId: message.requestId,
        ok,
        output: output.slice(-64 * 1024),
        ...(code && { code }),
      });
    };
    const mirror = await fetchMirror(this.#deps.git, job.meta.dispatch.repo);
    const branch = job.meta.dispatch.branch;
    const resolved = await run(
      'git',
      ['rev-parse', '-q', '--verify', `refs/remotes/origin/${branch}`],
      {
        cwd: mirror,
        env: this.#deps.git.env,
      },
    );
    const head = resolved.code === 0 ? resolved.stdout.trim() : '';
    if (head !== message.sha) {
      reply(
        false,
        `origin/${branch} is at ${head || 'nothing'}, not the reviewed ${message.sha}`,
        'sha_mismatch',
      );
      return;
    }
    const { conflict, tree } = await rebaseForMerge(this.#deps.git, {
      base: message.base,
      jobId: job.id,
      mirror,
      sha: message.sha,
    });
    try {
      if (conflict) {
        reply(false, conflict, 'not_fast_forward');
        return;
      }
      const script = [
        'set -e',
        'if [ -f package.json ] && node -e "process.exit(require(\'./package.json\').scripts?.check ? 0 : 1)"; then',
        '  corepack pnpm install --frozen-lockfile',
        '  corepack pnpm check',
        'fi',
        `if ls commitlint.config.* .commitlintrc* >/dev/null 2>&1; then npx --no-install commitlint --from refs/remotes/origin/${message.base} --to HEAD; fi`,
      ].join('\n');
      const env = await this.#deps.jobEnv();
      const result = await this.#deps.backend.exec(script, {
        cwd: tree,
        env: { ...env, TMPDIR: '/tmp' },
        timeoutMs: 30 * 60_000,
      });
      reply(
        result.code === 0,
        `${result.stdout}\n${result.stderr}`.trim(),
        result.code === 0 ? undefined : 'check_failed',
      );
    } finally {
      await dropWorktree(this.#deps.git, mirror, tree).catch((error: unknown) =>
        this.#log('warn', 'runner.cleanup_failed', {
          jobId: job.id,
          detail: errorDetail(error),
        }),
      );
    }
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
    await this.#capacity(true);
    await this.#maybeUpdate();
  }

  async #maybeUpdate() {
    if (!this.#update || !this.#deps.onUpdate) return;
    if (this.#activeJobs().some((job) => job.meta.state !== 'queued')) return;
    await this.#deps.onUpdate(this.#update);
  }

  async #message(text: string) {
    const message = parseFrame<GatewayMessage>(text);
    if (!message) return this.#log('warn', 'runner.bad_frame');
    switch (message.type) {
      case 'welcome':
        return this.#welcome(message);
      case 'ack':
        return this.#outbox.ack(message.jobId, message.seq);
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
      case 'job.diff':
        return this.#command(message, () => this.#diff(message));
      case 'job.merge':
        return this.#command(message, () => this.#merge(message));
      case 'login.start':
        return this.#command(message, async () => {
          if (!this.#deps.login)
            throw Object.assign(
              new Error('This runner shares the gateway host login'),
              { code: 'login_shared' },
            );
          this.#send({ type: 'done', requestId: message.requestId });
          await this.#deps.login.start(message.method, (reply) =>
            this.#send(reply),
          );
          void this.#startQueued();
        });
      case 'login.answer':
        return this.#command(message, async () => {
          if (!this.#deps.login)
            throw Object.assign(new Error('No login is running'), {
              code: 'no_login',
            });
          await this.#deps.login.answer(message.loginId, message.code);
          this.#send({ type: 'done', requestId: message.requestId });
        });
      default:
        this.#log('warn', 'runner.unknown_message', {
          kind: (message as { type: string }).type,
        });
    }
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
          socket.send(
            JSON.stringify({
              type: 'hello',
              protocol: runnerProtocol,
              sha: this.#deps.sha,
              version: this.#deps.version,
              capabilities: await this.capabilities(),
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
      now - this.#lastActiveAt > loopLimits.idleStopMs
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
        (await job.age()) > loopLimits.keepFinishedMs
      ) {
        await rm(job.dir, { recursive: true, force: true });
        this.#jobs.delete(job.id);
      }
    }
    await pruneSalvage(
      this.#deps.git,
      [...mirrors],
      loopLimits.keepFinishedMs,
      now,
    );
  }

  /**
   * Runs until revoked (exit 0) or stopped. Resolves with the process exit
   * code: 0 after revocation, `runnerUpdateExitCode` after an update.
   */
  async run(print: (text: string) => void, cleanup: string) {
    await this.load();
    this.#every(loopLimits.pollMs, async () => {
      await Promise.all(this.#activeJobs().map((job) => job.poll()));
    });
    this.#every(loopLimits.resourceCheckMs, async () => {
      await this.#capacity();
      await this.#maybeUpdate();
    });
    this.#every(60 * 60_000, () => this.#housekeeping());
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
        if (closed.connectedMs > loopLimits.backoffResetAfterMs) attempt = 0;
        const delay = backoffDelay(attempt);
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
    for (const timer of this.#timers) clearInterval(timer);
    this.#timers = [];
    this.#socket?.close(1001, 'stopping');
    this.#exit?.(code);
  }
}

export type { RunnerJobEvent };
