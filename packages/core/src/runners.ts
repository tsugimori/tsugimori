import type { Config } from '@tsugimori/config';
import type {
  JobRecord,
  JobStateReason,
  RunnerJobRequest,
} from '@tsugimori/plugin-sdk';
import type { RunnerRecord, Store } from '@tsugimori/storage';
import type { Tracer } from '@tsugimori/trace';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';

import { isFinalJobStatus } from '@tsugimori/plugin-sdk';
import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import { WebSocket, WebSocketServer } from 'ws';

import type { Logger } from './hooks.ts';
import type { Jobs, RunnerSummary } from './jobs.ts';
import type {
  GatewayMessage,
  GitIdentity,
  RunnerCapabilities,
  RunnerDispatch,
  RunnerJobEvent,
  RunnerJobResultMessage,
  RunnerMessage,
  RunnerSubagentActivity,
  RunnerTool,
} from './runner-protocol.ts';

import { describeError } from './errors.ts';
import {
  jobQueueLimits,
  jobStallLimits,
  newJobRecord,
  outputTail,
  runnerJobProvider,
} from './jobs.ts';
export { runnerCleanupCommands } from './runner-protocol.ts';
import {
  minRunnerProtocol,
  parseFrame,
  runnerClaudeCliProtocol,
  runnerCloseCodes,
  runnerFrameBytes,
  runnerGhProtocol,
  runnerPaths,
  runnerPauseProtocol,
  runnerProtocol,
  runnerSupplementProtocol,
} from './runner-protocol.ts';
import { systemMessages } from './system-messages.ts';

export const runnerLimits: {
  readonly [
    K in
      | 'defaultTimeoutMs'
      | 'deadAfterMs'
      | 'failedAttemptsPerMinute'
      | 'heartbeatSec'
      | 'helloTimeoutMs'
      | 'maxTimeoutMs'
      | 'offlineNoticeMs'
      | 'pairBodyBytes'
      | 'pairingCodeHours'
      | 'queuedTotal'
      | 'reconnectGraceMs'
      | 'requestTimeoutMs'
  ]: number;
} = {
  heartbeatSec: 30,
  deadAfterMs: 90_000,
  reconnectGraceMs: 10 * 60_000,
  /** A disconnect shorter than this stays quiet in chat. */
  offlineNoticeMs: 2 * 60_000,
  defaultTimeoutMs: 6 * 60 * 60_000,
  maxTimeoutMs: 24 * 60 * 60_000,
  queuedTotal: 50,
  helloTimeoutMs: 30_000,
  /** Failed pair or auth attempts per remote address and minute. */
  failedAttemptsPerMinute: 10,
  pairingCodeHours: 24,
  requestTimeoutMs: 60_000,
  pairBodyBytes: 16 * 1024,
};

export type RunnerLimits = typeof runnerLimits;

/** The parts of the webhook ingress the hub uses. */
export interface RunnerIngress {
  register(
    path: string,
    route: (req: IncomingMessage, res: ServerResponse) => void,
    signal: AbortSignal,
  ): Promise<() => Promise<void>>;
  registerUpgrade(
    path: string,
    upgrade: (req: IncomingMessage, socket: Duplex, head: Buffer) => void,
    signal: AbortSignal,
  ): Promise<() => Promise<void>>;
}

/** Gateway-side queued reasons; the gateway dispatches these jobs itself. */
const gatewayQueued = new Set(['runner_busy', 'runner_offline']);

export class RunnerRequestError extends Error {
  readonly code: string;
  readonly detail?: string;

  constructor(code: string, message: string, detail?: string) {
    super(message);
    this.name = 'RunnerRequestError';
    this.code = code;
    if (detail !== undefined) this.detail = detail;
  }
}

export function hashRunnerSecret(secret: string) {
  return createHash('sha256').update(secret).digest('hex');
}

/** The cleanup commands printed after a runner is removed. */
interface Pending {
  chunks?: string[];
  reject(error: Error): void;
  resolve(message: RunnerMessage): void;
  timer: NodeJS.Timeout;
}

interface Connection {
  capabilities?: RunnerCapabilities;
  capacity?: Extract<RunnerMessage, { type: 'capacity' }>;
  /** The Claude CLI version last sent (`welcome.claudeCli`, `claude.cli`). */
  claudeCli?: string;
  /** Slots handed out since the last `capacity` message. */
  dispatched: number;
  lastPong: number;
  pending: Map<string, Pending>;
  /** The protocol the runner said it speaks in `hello`. */
  protocol?: number;
  ready: boolean;
  runnerId: string;
  socket: WebSocket;
}

export interface RunnerNotices {
  /** Posts that a runner connected for the first time, in the setup chat. */
  connected(runner: RunnerRecord, capabilities: RunnerCapabilities): void;
  /** Relays a login prompt to the owner's DM; the answer goes to `answer`. */
  loginPrompt(
    runner: RunnerRecord,
    prompt: Extract<RunnerMessage, { type: 'login.prompt' }>,
    answer: (code: string) => Promise<void>,
  ): void;
  loginResult(
    runner: RunnerRecord,
    result: Extract<RunnerMessage, { type: 'login.result' }>,
  ): void;
  /** Tells the chats of paused jobs that their runner is offline. */
  offline(runnerId: string, jobs: JobRecord[]): void;
  /** A connected runner reported new tool logins (`tools`). */
  toolsChanged?(
    runner: RunnerRecord,
    before: readonly RunnerTool[],
    after: readonly RunnerTool[],
  ): void;
  /** A runner reported a failed self-update. */
  updateFailed(
    runner: RunnerRecord,
    report: Extract<RunnerMessage, { type: 'runner.update' }>,
  ): void;
}

interface Dependencies {
  /** Shows a running job's new activity in its chat. */
  activity?(job: JobRecord): void;
  /**
   * The exact Claude CLI version the gateway's Claude agents run, which
   * runners follow; undefined without the Claude agent plugin.
   */
  claudeCli?(): string | undefined;
  /**
   * A note for a job's result before it is stored and its chat woken, such
   * as that the gateway continues the job once `gh` is logged in
   * (`RunnerGh.deliveryNote`).
   */
  deliveryNote?(
    job: JobRecord,
    result: RunnerJobResultMessage,
  ): string | undefined;
  /**
   * The `GH_TOKEN` a job gets, the gateway host's `gh` token, or undefined
   * when it gets none (`RunnerGh.jobToken`). Never stored or logged.
   */
  ghToken?(
    runnerId: string,
    request: RunnerJobRequest,
  ): Promise<string | undefined>;
  jobs: Jobs;
  /** Overrides for tests. */
  limits?: Partial<RunnerLimits>;
  locale(): Config['locale'];
  log: Logger;
  notices: RunnerNotices;
  now?(): number;
  /** Shows a job's state and progress lines in its chat. */
  progress(job: JobRecord, text?: string): void;
  redact(text: string): string;
  /** The gateway's deployed revision. */
  revision(): string;
  store: Store;
  trace: Tracer;
}

function remoteAddress(request: IncomingMessage) {
  const header = request.headers['cf-connecting-ip'];
  return (
    (typeof header === 'string' && header) ||
    request.socket.remoteAddress ||
    'unknown'
  );
}

/** Loopback without any proxy header: the gateway host itself, not the tunnel. */
function isLoopback(request: IncomingMessage) {
  const address = request.socket.remoteAddress ?? '';
  return (
    (address === '127.0.0.1' ||
      address === '::1' ||
      address === '::ffff:127.0.0.1') &&
    request.headers['cf-connecting-ip'] === undefined &&
    request.headers['x-forwarded-for'] === undefined
  );
}

/**
 * The gateway side of runners: pairing, the WebSocket each runner keeps open,
 * dispatching queued jobs, storing their events and recovering after a
 * disconnect or restart.
 */
export class RunnerHub {
  readonly #deps: Dependencies;
  readonly #connections = new Map<string, Connection>();
  /** Since when each running job's active clock runs. */
  readonly #runningSince = new Map<string, number>();
  /** Runners asked to log in on their own, until a login succeeds or they reconnect. */
  readonly #loginRequested = new Set<string>();
  readonly #offline = new Map<
    string,
    { grace: NodeJS.Timeout; notice?: NodeJS.Timeout; since: number }
  >();
  readonly #failures = new Map<string, number[]>();
  readonly #server = new WebSocketServer({
    noServer: true,
    perMessageDeflate: true,
    maxPayload: runnerFrameBytes,
  });
  #ticker?: NodeJS.Timeout;
  #closed = false;
  #ingress?: { ingress: RunnerIngress; signal: AbortSignal };
  #release?: () => Promise<void>;
  #routeWork = Promise.resolve();

  readonly #limits: RunnerLimits;

  constructor(deps: Dependencies) {
    this.#deps = deps;
    this.#limits = { ...runnerLimits, ...deps.limits };
  }

  #now() {
    return this.#deps.now?.() ?? Date.now();
  }

  #log(
    level: 'error' | 'info' | 'warn',
    event: string,
    fields: Omit<Parameters<Logger>[0], 'event' | 'level'> = {},
  ) {
    this.#deps.log({ level, event, ...fields });
  }

  /**
   * Starts the clock: runner jobs left unfinished by the previous process get
   * the reconnect grace period from now.
   */
  start() {
    for (const runner of this.#deps.store.listRunners())
      if (this.#deps.store.activeRunnerJobs(runner.id).length)
        this.#markOffline(runner.id);
    this.#ticker = setInterval(() => this.#tick(), 15_000).unref();
  }

  /**
   * Serves `POST /runner/pair` and the WebSocket on the webhook listener
   * while any runner is registered or pairing, so a gateway without runners
   * publishes nothing (private by default).
   */
  attach(ingress: RunnerIngress, signal: AbortSignal) {
    this.#ingress = { ingress, signal };
    return this.syncRoutes();
  }

  /** Registers or releases the routes to match the registered runners. */
  syncRoutes() {
    const work = this.#routeWork.then(async () => {
      const target = this.#ingress;
      if (!target) return;
      const wanted =
        !this.#closed &&
        !target.signal.aborted &&
        this.#deps.store.listRunners().length > 0;
      if (wanted && !this.#release) {
        const releasePair = await target.ingress.register(
          runnerPaths.pair,
          (req, res) => void this.#pair(req, res),
          target.signal,
        );
        try {
          const releaseSocket = await target.ingress.registerUpgrade(
            runnerPaths.socket,
            (req, socket, head) => this.#upgrade(req, socket, head),
            target.signal,
          );
          this.#release = async () => {
            await releasePair();
            await releaseSocket();
          };
        } catch (error) {
          await releasePair();
          throw error;
        }
      } else if (!wanted && this.#release) {
        const release = this.#release;
        this.#release = undefined;
        await release();
      }
    });
    this.#routeWork = work.catch((error: unknown) =>
      this.#log('error', 'runner.routes_failed', {
        error: describeError(error, this.#deps.redact),
      }),
    );
    return work;
  }

  close() {
    this.#closed = true;
    clearInterval(this.#ticker);
    for (const { grace, notice } of this.#offline.values()) {
      clearTimeout(grace);
      clearTimeout(notice);
    }
    this.#offline.clear();
    for (const connection of this.#connections.values()) {
      this.#flushClocks(connection.runnerId);
      connection.socket.close(runnerCloseCodes.goingAway, 'gateway stopping');
    }
    this.#connections.clear();
    this.#server.close();
    void this.syncRoutes();
  }

  // Pairing -----------------------------------------------------------------

  /** Issues a one-use pairing code; a new code replaces a pending one. */
  createPairing(
    id: string,
    {
      actor,
      local,
      setupChat,
    }: {
      actor: { adapterId: string; userId: string };
      local: boolean;
      setupChat: RunnerRecord['setupChat'];
    },
  ) {
    const code = randomBytes(12).toString('base64url');
    const existing = this.#deps.store.getRunner(id);
    const now = this.#now();
    this.#deps.store.saveRunner({
      ...(existing ?? {
        id,
        tokenHash: null,
        createdAt: now,
        pairedAt: null,
        lastConnectedAt: null,
        lastSeenAt: null,
        sha: null,
        protocol: null,
        capabilities: null,
      }),
      local,
      setupChat,
      createdByAdapterId: actor.adapterId,
      createdByUserId: actor.userId,
      pairingDigest: hashRunnerSecret(code),
      pairingExpiresAt: now + this.#limits.pairingCodeHours * 60 * 60_000,
    });
    this.#deps.trace.record('runner.pairing_code', { runnerId: id });
    void this.syncRoutes().catch(() => {});
    return code;
  }

  #limited(address: string) {
    const now = this.#now();
    const recent = (this.#failures.get(address) ?? []).filter(
      (at) => at > now - 60_000,
    );
    if (recent.length) this.#failures.set(address, recent);
    else this.#failures.delete(address);
    return recent.length >= this.#limits.failedAttemptsPerMinute;
  }

  #failed(address: string) {
    const list = this.#failures.get(address) ?? [];
    list.push(this.#now());
    this.#failures.set(address, list);
  }

  async #pair(req: IncomingMessage, res: ServerResponse) {
    const address = remoteAddress(req);
    const reply = (status: number, body?: object) => {
      res
        .writeHead(status, {
          'content-type': 'application/json',
          'cache-control': 'no-store',
        })
        .end(body ? JSON.stringify(body) : undefined);
    };
    if (req.method !== 'POST') return reply(405);
    if (this.#limited(address)) {
      this.#deps.trace.record(
        'runner.pair_rejected',
        { address, reason: 'rate_limited' },
        0,
        'error',
      );
      return reply(429, { error: 'rate_limited' });
    }
    let body: { code?: unknown; hostname?: unknown; protocol?: unknown };
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req as AsyncIterable<Buffer>) {
        size += chunk.length;
        if (size > this.#limits.pairBodyBytes)
          throw new Error('Pairing request body is too large');
        chunks.push(chunk);
      }
      body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as typeof body;
    } catch (error) {
      this.#failed(address);
      this.#deps.trace.record(
        'runner.pair_rejected',
        {
          address,
          reason: 'bad_request',
          error: describeError(error, this.#deps.redact),
        },
        0,
        'error',
      );
      return reply(400, { error: 'bad_request' });
    }
    const code = typeof body.code === 'string' ? body.code : '';
    const runner = code
      ? this.#deps.store.runnerByPairingDigest(hashRunnerSecret(code))
      : undefined;
    const expired =
      runner !== undefined && (runner.pairingExpiresAt ?? 0) <= this.#now();
    if (!runner || expired) {
      this.#failed(address);
      // Silent by decision: recorded, never posted to chat. A spent code and
      // one that never existed look the same: its digest is gone either way.
      const reason = expired ? 'expired' : 'not_found';
      this.#deps.trace.record(
        'runner.pair_rejected',
        { address, reason },
        0,
        'error',
      );
      this.#log('warn', 'runner.pair_rejected', { reason, target: address });
      return reply(401, { error: 'invalid_code' });
    }
    const token = randomBytes(32).toString('base64url');
    // Only a runner that paired over loopback may get the gateway-host mounts.
    const local = runner.local && isLoopback(req);
    this.#deps.store.saveRunner({
      ...runner,
      local,
      tokenHash: hashRunnerSecret(token),
      pairingDigest: null,
      pairingExpiresAt: null,
      pairedAt: this.#now(),
    });
    // A connection with the replaced token must not stay open.
    this.#connections
      .get(runner.id)
      ?.socket.close(runnerCloseCodes.revoked, 'token replaced');
    this.#deps.trace.record('runner.pair', {
      runnerId: runner.id,
      address,
      local,
      ...(typeof body.hostname === 'string' && {
        hostname: body.hostname.slice(0, 200),
      }),
      ...(typeof body.protocol === 'number' && { protocol: body.protocol }),
    });
    reply(200, { runnerId: runner.id, token, local });
  }

  // Connections -------------------------------------------------------------

  #upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    const address = remoteAddress(req);
    const reject = (status: 401 | 429, reason: string) => {
      this.#failed(address);
      this.#deps.trace.record(
        'runner.auth_rejected',
        { address, reason },
        0,
        'error',
      );
      this.#log('warn', 'runner.auth_rejected', { reason, target: address });
      socket.end(
        `HTTP/1.1 ${status} ${status === 401 ? 'Unauthorized' : 'Too Many Requests'}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
      );
    };
    if (this.#closed) {
      socket.end(
        'HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n',
      );
      return;
    }
    if (this.#limited(address)) return reject(429, 'rate_limited');
    const token = /^Bearer\s+(\S+)$/u.exec(
      req.headers.authorization ?? '',
    )?.[1];
    const hash = token ? hashRunnerSecret(token) : '';
    const runner = hash ? this.#deps.store.runnerByTokenHash(hash) : undefined;
    if (
      !runner?.tokenHash ||
      !timingSafeEqual(Buffer.from(runner.tokenHash), Buffer.from(hash))
    )
      return reject(401, 'unknown_token');
    this.#server.handleUpgrade(req, socket, head, (ws) =>
      this.#accept(runner.id, ws, req),
    );
  }

  #accept(runnerId: string, socket: WebSocket, req: IncomingMessage) {
    const previous = this.#connections.get(runnerId);
    if (previous) {
      this.#flushClocks(runnerId);
      previous.socket.close(runnerCloseCodes.replaced, 'replaced');
      this.#drop(previous, 'replaced');
    }
    const connection: Connection = {
      dispatched: 0,
      lastPong: this.#now(),
      pending: new Map(),
      ready: false,
      runnerId,
      socket,
    };
    this.#connections.set(runnerId, connection);
    const helloTimer = setTimeout(() => {
      if (!connection.ready) socket.close(1008, 'expected hello');
    }, this.#limits.helloTimeoutMs).unref();
    const ping = setInterval(() => {
      if (this.#now() - connection.lastPong > this.#limits.deadAfterMs) {
        this.#log('warn', 'runner.heartbeat_lost', { target: runnerId });
        socket.terminate();
        return;
      }
      socket.ping();
    }, this.#limits.heartbeatSec * 1000).unref();
    socket.on('pong', () => {
      connection.lastPong = this.#now();
      this.#touch(runnerId);
    });
    socket.on('message', (data, binary) => {
      if (binary) return;
      const text = Buffer.isBuffer(data)
        ? data.toString('utf8')
        : Array.isArray(data)
          ? Buffer.concat(data).toString('utf8')
          : Buffer.from(data).toString('utf8');
      void this.#message(connection, text).catch((error: unknown) =>
        this.#log('error', 'runner.message_failed', {
          target: runnerId,
          error: describeError(error, this.#deps.redact),
        }),
      );
    });
    socket.on('error', (error) =>
      this.#log('warn', 'runner.socket_error', {
        target: runnerId,
        error: describeError(error, this.#deps.redact),
      }),
    );
    socket.on('close', (code, reason) => {
      clearTimeout(helloTimer);
      clearInterval(ping);
      this.#deps.trace.record('runner.disconnect', {
        runnerId,
        code,
        reason: reason.toString('utf8').slice(0, 200),
      });
      if (this.#connections.get(runnerId) === connection) {
        this.#flushClocks(runnerId);
        this.#connections.delete(runnerId);
        this.#drop(connection, 'disconnected');
        if (!this.#closed) this.#markOffline(runnerId);
      }
    });
    this.#deps.trace.record('runner.connect', {
      runnerId,
      address: remoteAddress(req),
      compression: Boolean(
        req.headers['sec-websocket-extensions']?.includes('permessage-deflate'),
      ),
    });
  }

  #drop(connection: Connection, reason: string) {
    for (const [id, pending] of connection.pending) {
      clearTimeout(pending.timer);
      pending.reject(
        new RunnerRequestError(
          'runner_offline',
          `Runner ${connection.runnerId} ${reason} before it answered`,
        ),
      );
      connection.pending.delete(id);
    }
  }

  #touch(runnerId: string) {
    const runner = this.#deps.store.getRunner(runnerId);
    if (runner && this.#now() - (runner.lastSeenAt ?? 0) >= 60_000)
      this.#deps.store.saveRunner({ ...runner, lastSeenAt: this.#now() });
  }

  /** The Claude CLI version last sent to a connected runner. */
  claudeCliSent(runnerId: string) {
    return this.#connections.get(runnerId)?.claudeCli;
  }

  /**
   * Sends the gateway's Claude CLI version to each connected runner that
   * follows it and has not been sent this version yet.
   */
  claudeCliChanged() {
    const version = this.#deps.claudeCli?.();
    if (!version) return;
    for (const connection of this.#connections.values()) {
      if (
        !connection.ready ||
        (connection.protocol ?? 0) < runnerClaudeCliProtocol ||
        connection.claudeCli === version
      )
        continue;
      if (this.#send(connection, { type: 'claude.cli', version })) {
        connection.claudeCli = version;
        this.#log('info', 'runner.claude_cli_sent', {
          attrs: { runnerId: connection.runnerId, version },
        });
      }
    }
  }

  #send(connection: Connection, message: GatewayMessage) {
    if (connection.socket.readyState !== WebSocket.OPEN) return false;
    connection.socket.send(JSON.stringify(message));
    return true;
  }

  /** Sends a command and waits for its answer. */
  request<T extends RunnerMessage = RunnerMessage>(
    runnerId: string,
    message: GatewayMessage & { requestId: string },
    timeoutMs: number = this.#limits.requestTimeoutMs,
  ): Promise<T> {
    const connection = this.#connections.get(runnerId);
    if (!connection?.ready)
      return Promise.reject(
        new RunnerRequestError(
          'runner_offline',
          `Runner ${runnerId} is not connected`,
        ),
      );
    const { promise, reject, resolve } = Promise.withResolvers<T>();
    const timer = setTimeout(() => {
      connection.pending.delete(message.requestId);
      reject(
        new RunnerRequestError(
          'timeout',
          `Runner ${runnerId} did not answer ${message.type} within ${Math.round(timeoutMs / 1000)} s`,
        ),
      );
    }, timeoutMs).unref();
    connection.pending.set(message.requestId, {
      reject,
      resolve: resolve as (message: RunnerMessage) => void,
      timer,
    });
    if (!this.#send(connection, message)) {
      clearTimeout(timer);
      connection.pending.delete(message.requestId);
      reject(
        new RunnerRequestError(
          'runner_offline',
          `Runner ${runnerId} is not connected`,
        ),
      );
    }
    return promise;
  }

  async #message(connection: Connection, text: string) {
    const message = parseFrame<RunnerMessage>(text);
    if (!message) {
      this.#log('warn', 'runner.bad_frame', { target: connection.runnerId });
      return;
    }
    if (message.type === 'hello') return this.#hello(connection, message);
    if (!connection.ready) {
      this.#log('warn', 'runner.before_hello', {
        target: connection.runnerId,
        kind: message.type,
      });
      return;
    }
    switch (message.type) {
      case 'activity':
        this.#activity(connection, message);
        return;
      case 'agents':
        this.#updateAgents(connection, message.agents);
        return;
      case 'capacity':
        connection.capacity = message;
        connection.dispatched = 0;
        this.#dispatch(connection.runnerId);
        return;
      case 'done':
      case 'error':
      case 'diff.chunk':
      case 'exec.result':
      case 'pr.found': {
        const pending = connection.pending.get(message.requestId);
        if (!pending) return;
        clearTimeout(pending.timer);
        connection.pending.delete(message.requestId);
        if (message.type === 'error')
          pending.reject(
            new RunnerRequestError(
              message.code,
              message.message,
              message.detail,
            ),
          );
        else pending.resolve(message);
        return;
      }
      case 'login.prompt': {
        const runner = this.#deps.store.getRunner(connection.runnerId);
        if (runner)
          this.#deps.notices.loginPrompt(runner, message, async (code) => {
            await this.request(connection.runnerId, {
              type: 'login.answer',
              requestId: randomUUID(),
              loginId: message.loginId,
              code,
            });
          });
        return;
      }
      case 'login.result': {
        const tool = message.tool ?? 'claude';
        // After a failed login the owner retries with /setup login; no new prompt.
        if (message.ok && tool === 'claude')
          this.#loginRequested.delete(connection.runnerId);
        const runner = this.#deps.store.getRunner(connection.runnerId);
        this.#deps.trace.record(
          'runner.login',
          {
            runnerId: connection.runnerId,
            tool,
            ok: message.ok,
            ...(message.error && {
              error: message.error.detail ?? message.error.message,
            }),
          },
          0,
          message.ok ? 'ok' : 'error',
        );
        if (runner) this.#deps.notices.loginResult(runner, message);
        if (message.ok && tool === 'claude')
          this.#dispatch(connection.runnerId);
        return;
      }
      case 'tools':
        this.#updateTools(connection, message.loggedInTools);
        return;
      case 'log':
        this.#deps.trace.record(
          `runner.${message.event}`.slice(0, 100),
          {
            runnerId: connection.runnerId,
            ...message.fields,
            ...(message.detail && {
              detail: this.#deps.redact(message.detail),
            }),
          },
          0,
          message.level === 'error' ? 'error' : 'ok',
        );
        this.#log(message.level, 'runner.log', {
          target: connection.runnerId,
          kind: message.event,
          ...(message.detail && { error: this.#deps.redact(message.detail) }),
        });
        return;
      case 'runner.update': {
        this.#deps.trace.record(
          'runner.update',
          {
            runnerId: connection.runnerId,
            fromSha: message.fromSha,
            toSha: message.toSha,
            ok: message.ok,
            ...(message.error && { error: this.#deps.redact(message.error) }),
          },
          0,
          message.ok ? 'ok' : 'error',
        );
        const runner = this.#deps.store.getRunner(connection.runnerId);
        if (!message.ok && runner)
          this.#deps.notices.updateFailed(runner, message);
        return;
      }
      default:
        if (message.type.startsWith('job.'))
          return this.#jobEvent(connection, message as RunnerJobEvent);
        this.#log('warn', 'runner.unknown_message', {
          target: connection.runnerId,
          kind: message.type,
        });
    }
  }

  async #hello(
    connection: Connection,
    hello: Extract<RunnerMessage, { type: 'hello' }>,
  ) {
    const { store } = this.#deps;
    const runner = store.getRunner(connection.runnerId);
    if (!runner) {
      connection.socket.close(runnerCloseCodes.revoked, 'removed');
      return;
    }
    const firstConnect = runner.lastConnectedAt === null;
    const now = this.#now();
    // A runner that has not updated yet reports no tool logins: its tools
    // count as not logged in until it updates.
    const capabilities: RunnerCapabilities = {
      ...hello.capabilities,
      loggedInTools: Array.isArray(hello.capabilities.loggedInTools)
        ? hello.capabilities.loggedInTools
        : [],
    };
    store.saveRunner({
      ...runner,
      sha: hello.sha,
      protocol: hello.protocol,
      capabilities: capabilities as unknown as Record<string, unknown>,
      lastConnectedAt: now,
      lastSeenAt: now,
    });
    connection.capabilities = capabilities;
    connection.protocol = hello.protocol;
    const offline = this.#offline.get(runner.id);
    if (offline) {
      clearTimeout(offline.grace);
      clearTimeout(offline.notice);
      this.#offline.delete(runner.id);
    }
    const revision = this.#deps.revision();
    const compatible =
      hello.protocol >= minRunnerProtocol && hello.protocol <= runnerProtocol;
    const update = !compatible
      ? { sha: revision, required: true }
      : revision && hello.sha !== revision
        ? { sha: revision, required: false }
        : undefined;
    // Reconcile the runner's inventory with the database.
    const held = new Map(hello.jobs.map((job) => [job.jobId, job]));
    const keep: string[] = [];
    const cancel: { jobId: string; reason: string }[] = [];
    for (const item of hello.jobs) {
      const job = store.getJob(item.jobId);
      if (!job || job.runnerId !== runner.id) {
        cancel.push({ jobId: item.jobId, reason: 'unknown' });
        continue;
      }
      if (isFinalJobStatus(job.status)) {
        // A finished job keeps its outbox: its late result may still arrive.
        if (item.state === 'done' || item.state === 'failed') keep.push(job.id);
        else cancel.push({ jobId: job.id, reason: job.status });
        continue;
      }
      keep.push(job.id);
    }
    const missing = store
      .activeRunnerJobs(runner.id)
      .filter((job) => !held.has(job.id));
    for (const job of missing) {
      if (job.status === 'queued') {
        // Not on the runner yet: dispatch it (again).
        if (!job.stateReason || !gatewayQueued.has(job.stateReason.code))
          store.updateJob(job.id, {
            stateReason: { code: 'runner_offline', detail: runner.id },
          });
        continue;
      }
      await this.#deps.jobs.transition(job.id, 'interrupted', {
        reason: { code: 'missing_on_runner' },
      });
    }
    const ghTokens = await this.#keptGhTokens(runner.id, hello.protocol, keep);
    const claudeCli = this.#deps.claudeCli?.();
    connection.claudeCli = claudeCli;
    this.#send(connection, {
      type: 'welcome',
      ...(claudeCli && { claudeCli }),
      ...(ghTokens.length && { ghTokens }),
      protocol: runnerProtocol,
      minProtocol: minRunnerProtocol,
      gatewaySha: revision,
      heartbeatSec: this.#limits.heartbeatSec,
      locale: this.#deps.locale(),
      reconcile: { keep, cancel },
      ...(update && { update }),
    });
    this.#deps.trace.record('runner.hello', {
      runnerId: runner.id,
      protocol: hello.protocol,
      sha: hello.sha,
      backend: hello.capabilities.backend,
      jobs: hello.jobs.length,
      ...(update && { update: update.required ? 'required' : 'idle' }),
    });
    if (!compatible) {
      connection.socket.close(
        runnerCloseCodes.updateRequired,
        'update required',
      );
      return;
    }
    connection.ready = true;
    // Kept jobs that the runner still runs restart their active clocks.
    for (const item of hello.jobs) {
      const job = store.getJob(item.jobId);
      if (!job || isFinalJobStatus(job.status)) continue;
      if (job.status === 'running') this.#runningSince.set(job.id, now);
      if (item.state === 'queued' && job.status === 'queued')
        store.updateJob(job.id, {
          stateReason: item.reason ?? null,
        });
      this.#deps.progress(job);
    }
    if (firstConnect)
      this.#deps.notices.connected(
        store.getRunner(runner.id) ?? runner,
        capabilities,
      );
    // A new connection may be a new runner process without the old login.
    this.#loginRequested.delete(runner.id);
    if (
      hello.capabilities.agents.some(
        (agent) => agent.login === 'missing' || agent.login === 'expired',
      )
    )
      this.#autoLogin(runner.id);
  }

  /**
   * Starts the relayed login once when a runner without a Claude login comes
   * up or holds a job for it; the owner gets the link in the DM.
   */
  #autoLogin(runnerId: string) {
    const runner = this.#deps.store.getRunner(runnerId);
    if (!runner || runner.local || this.#loginRequested.has(runnerId)) return;
    this.#loginRequested.add(runnerId);
    this.#deps.trace.record('runner.login_auto', { runnerId });
    this.startLogin(runnerId).catch((error: unknown) => {
      this.#loginRequested.delete(runnerId);
      this.#log('warn', 'runner.login_auto_failed', {
        runnerId,
        error: describeError(error, this.#deps.redact),
      });
    });
  }

  /**
   * Keeps what the leads of the runner's running jobs are doing, shows it and
   * wakes a job's chat once a stall lasts `jobStallLimits.wakeAfterMs`.
   */
  #activity(
    connection: Connection,
    message: Extract<RunnerMessage, { type: 'activity' }>,
  ) {
    const { jobs, store } = this.#deps;
    if (!Array.isArray(message.jobs)) return;
    for (const item of message.jobs) {
      if (
        typeof item?.jobId !== 'string' ||
        typeof item.quietMs !== 'number' ||
        typeof item.stallId !== 'string'
      )
        continue;
      const job = store.getJob(item.jobId);
      if (job?.runnerId !== connection.runnerId || job.status !== 'running')
        continue;
      const subagents = subagentActivity(item.subagents);
      jobs.recordActivity({ ...item, subagents });
      if (item.quietMs >= jobStallLimits.showAfterMs)
        this.#deps.trace.record('runner.activity', {
          runnerId: connection.runnerId,
          jobId: job.id,
          quietMs: item.quietMs,
          stallId: item.stallId,
          turnEnded: item.turnEnded,
          ...(item.command && {
            command: this.#deps.redact(item.command.text),
            runningMs: item.command.runningMs,
          }),
          ...(item.wakeInMs !== undefined && { wakeInMs: item.wakeInMs }),
          ...(subagents && {
            subagents: subagents.map(({ quietMs, title, tool }) => ({
              title: this.#deps.redact(title),
              quietMs,
              ...(tool !== undefined && { tool: this.#deps.redact(tool) }),
            })),
          }),
        });
      this.#deps.activity?.(job);
      jobs.watchQuiet(job.id);
      void jobs.askStalled(job.id);
      void jobs.wakeStalled(job.id);
    }
  }

  /** Stores a job event once, acknowledges it and applies its effect. */
  async #jobEvent(connection: Connection, event: RunnerJobEvent) {
    const { store } = this.#deps;
    const job = store.getJob(event.jobId);
    if (!job || job.runnerId !== connection.runnerId) {
      this.#log('warn', 'runner.foreign_event', {
        target: connection.runnerId,
        jobId: event.jobId,
        kind: event.type,
      });
      this.#deps.trace.record(
        'runner.foreign_event',
        { runnerId: connection.runnerId, jobId: event.jobId, kind: event.type },
        0,
        'error',
      );
      return;
    }
    const ack = () =>
      this.#send(connection, { type: 'ack', jobId: job.id, seq: event.seq });
    if (!Number.isInteger(event.seq) || event.seq < 1) {
      this.#log('warn', 'runner.bad_seq', {
        target: connection.runnerId,
        jobId: job.id,
      });
      return;
    }
    const stored = this.#store(job, event);
    if (!stored) {
      ack();
      return;
    }
    if (event.seq > job.lastSeq)
      store.updateJob(job.id, { lastSeq: event.seq });
    await this.#apply(connection, job, event);
    ack();
  }

  #store(job: JobRecord, event: RunnerJobEvent) {
    const { jobs } = this.#deps;
    switch (event.type) {
      case 'job.progress':
        return jobs.event(job.id, 'progress', event.text, null, event.seq);
      case 'job.question':
        return jobs.event(
          job.id,
          'question',
          event.text,
          {
            questionId: event.questionId,
            ...(event.options?.length && { options: event.options }),
          },
          event.seq,
        );
      case 'job.quota':
        return jobs.event(
          job.id,
          'quota',
          event.detail,
          { resetAt: event.resetAt },
          event.seq,
        );
      case 'job.resumed':
        return jobs.event(
          job.id,
          'resumed',
          '',
          { cause: event.cause },
          event.seq,
        );
      case 'job.result':
        return jobs.event(
          job.id,
          'result',
          event.summary,
          { status: event.status, headSha: event.headSha },
          event.seq,
        );
      case 'job.supplement':
        return jobs.event(
          job.id,
          'supplement_delivered',
          '',
          { supplementId: event.supplementId, delayMs: event.delayMs },
          event.seq,
        );
      case 'job.subagent_stopped':
        return jobs.event(
          job.id,
          'subagent_stopped',
          event.reason,
          { task: this.#deps.redact(event.task) },
          event.seq,
        );
      case 'job.error':
        return jobs.event(
          job.id,
          'error',
          event.message,
          {
            code: event.code,
            ...(event.detail && {
              detail: this.#deps.redact(event.detail),
            }),
          },
          event.seq,
        );
      default:
        return jobs.event(
          job.id,
          'state',
          '',
          {
            runner: event.type,
            ...('reason' in event && { reason: event.reason }),
            // The login a gateway-host runner job runs with, never the key.
            ...('login' in event && event.login && { login: event.login }),
          },
          event.seq,
        );
    }
  }

  async #apply(connection: Connection, job: JobRecord, event: RunnerJobEvent) {
    const { jobs } = this.#deps;
    const now = this.#now();
    const pause = (id: string) => {
      const since = this.#runningSince.get(id);
      this.#runningSince.delete(id);
      return since === undefined
        ? {}
        : { activeMs: job.activeMs + now - since };
    };
    switch (event.type) {
      case 'job.accepted':
        jobs.update(job.id, { stateReason: null });
        break;
      case 'job.queued': {
        const updated = await jobs.transition(job.id, 'queued', {
          reason: event.reason,
          patch: pause(job.id),
        });
        if (updated) this.#deps.progress(updated);
        if (event.reason?.code === 'agent_login')
          this.#autoLogin(connection.runnerId);
        break;
      }
      case 'job.started': {
        const updated = await jobs.transition(job.id, 'running', {
          from: ['queued'],
          reason: null,
          patch: {
            branch: event.branch,
            baseSha: event.baseSha,
            ...(event.sessionId && { sessionId: event.sessionId }),
          },
        });
        if (updated) {
          this.#runningSince.set(job.id, now);
          this.#deps.progress(updated);
        }
        break;
      }
      case 'job.session':
        jobs.update(job.id, { sessionId: event.sessionId });
        if (event.apiKeySource !== undefined) {
          this.#deps.trace.record('job.auth', {
            jobId: job.id,
            runnerId: connection.runnerId,
            apiKeySource: event.apiKeySource,
          });
          this.#deps.log({
            level: 'info',
            event: 'job.auth',
            jobId: job.id,
            runnerId: connection.runnerId,
            attrs: { apiKeySource: event.apiKeySource },
          });
        }
        break;
      case 'job.progress':
        // A progress line is the lead's output: the stall it ends goes too.
        jobs.clearActivity(job.id);
        this.#deps.progress(job, event.text);
        break;
      case 'job.question': {
        this.#deps.trace.record('job.question', {
          jobId: job.id,
          questionId: event.questionId,
        });
        const updated = await jobs.transition(job.id, 'waiting_input', {
          from: ['running'],
          reason: null,
          patch: pause(job.id),
        });
        if (updated) this.#deps.progress(updated);
        break;
      }
      case 'job.quota': {
        const updated = await jobs.transition(job.id, 'waiting_quota', {
          from: ['running'],
          reason: { code: 'quota', detail: String(event.resetAt) },
          patch: pause(job.id),
        });
        if (updated) this.#deps.progress(updated);
        break;
      }
      case 'job.resumed': {
        const updated = await jobs.transition(job.id, 'running', {
          from: ['waiting_input', 'waiting_quota', 'queued'],
          reason: null,
        });
        if (updated) {
          this.#runningSince.set(job.id, now);
          this.#deps.progress(updated);
        }
        break;
      }
      case 'job.result': {
        await this.#result(job, event, pause(job.id));
        // The finished job freed a slot.
        if (connection.capacity) {
          connection.capacity = {
            ...connection.capacity,
            free: connection.capacity.free + 1,
          };
          this.#dispatch(connection.runnerId);
        }
        break;
      }
      case 'job.error':
        this.#log('warn', 'job.runner_error', {
          jobId: job.id,
          target: connection.runnerId,
          reason: event.code,
          error: this.#deps.redact(
            [event.message, event.detail].filter(Boolean).join('\n'),
          ),
        });
        break;
    }
  }

  async #result(
    job: JobRecord,
    event: Extract<RunnerJobEvent, { type: 'job.result' }>,
    clock: { activeMs?: number },
  ) {
    const { jobs } = this.#deps;
    const redact = this.#deps.redact;
    const notes = [
      ...(event.notes ?? []).slice(0, 10).map((note) => redact(note)),
      ...[this.#deps.deliveryNote?.(job, event)].filter(
        (note): note is string => Boolean(note),
      ),
    ];
    const result = {
      summary: redact(outputTail(event.summary)),
      diffstat: {
        ...event.diffstat,
        perFile: event.diffstat.perFile.slice(0, 200),
      },
      commits: event.commits.slice(0, 20),
      testTail: redact(outputTail(event.testTail, 8 * 1024)),
      pushed: event.pushed,
      ...(notes.length && { notes }),
      delivery: event.delivery && {
        mode: event.delivery.mode,
        ref: event.delivery.ref,
        sha: event.delivery.sha,
        ...(event.delivery.merged && { merged: true as const }),
        ...(event.delivery.url && { url: event.delivery.url }),
        ...(event.delivery.compareUrl && {
          compareUrl: event.delivery.compareUrl,
        }),
        ...(event.delivery.error && {
          error: redact(event.delivery.error),
        }),
      },
      ...(event.error && {
        error: {
          code: event.error.code,
          message: redact(event.error.message),
          ...(event.error.detail && { detail: redact(event.error.detail) }),
        },
      }),
    };
    const patch = {
      result,
      branch: event.branch,
      baseSha: event.baseSha,
      headSha: event.headSha,
      output: [result.summary, result.testTail].filter(Boolean).join('\n\n'),
      ...clock,
    };
    const current = this.#deps.store.getJob(job.id);
    if (current && isFinalJobStatus(current.status)) {
      // Late result: keep the state, store the work and wake once more.
      jobs.update(job.id, {
        ...patch,
        output: this.#deps.redact(outputTail(patch.output)),
        result: { ...result, late: true },
      });
      await jobs.wakeAgain(job.id);
      return;
    }
    const updated = await jobs.transition(job.id, event.status, {
      patch,
      reason: event.error
        ? { code: event.error.code, detail: event.error.message }
        : null,
    });
    if (updated) this.#deps.progress(updated);
  }

  // Dispatch ----------------------------------------------------------------

  #free(connection: Connection) {
    const capacity = connection.capacity;
    if (!capacity || capacity.blocked) return 0;
    return Math.max(0, capacity.free - connection.dispatched);
  }

  /** Sends the oldest gateway-queued jobs of a runner while it has free slots. */
  #dispatch(runnerId: string) {
    const connection = this.#connections.get(runnerId);
    const queued = this.#deps.store
      .activeRunnerJobs(runnerId)
      .filter(
        (job) =>
          job.status === 'queued' &&
          job.stateReason !== null &&
          gatewayQueued.has(job.stateReason.code),
      );
    if (!queued.length) return;
    if (!connection?.ready) {
      for (const job of queued) this.#queue(job, 'runner_offline');
      return;
    }
    for (const job of queued) {
      if (this.#free(connection) <= 0) {
        this.#queue(job, 'runner_busy', undefined, connection);
        continue;
      }
      const request = job.request;
      if (!request) continue;
      connection.dispatched++;
      this.#deps.jobs.update(job.id, { stateReason: null });
      const message: RunnerDispatch = {
        type: 'job.dispatch',
        requestId: randomUUID(),
        jobId: job.id,
        label: job.label,
        repo: request.repo,
        base: request.base,
        branch: request.branch,
        prompt: request.prompt,
        agent: {
          kind: request.agent,
          ...(request.model && { model: request.model }),
        },
        timeoutMs: job.timeoutMs,
        activeMs: job.activeMs,
        isolated: request.isolated,
        query: request.query,
        delivery: request.delivery,
        commitIdentity: request.commitIdentity ?? null,
        ...(request.continue && {
          continue: {
            branch: request.continue.branch,
            sessionId: request.continue.sessionId,
          },
        }),
      };
      const token = this.#jobGhToken(runnerId, connection.protocol, request);
      if (!token) {
        this.#sendDispatch(connection, runnerId, message);
        continue;
      }
      void token.then((ghToken) =>
        this.#sendDispatch(connection, runnerId, {
          ...message,
          ...(ghToken && { ghToken }),
        }),
      );
    }
  }

  #sendDispatch(
    connection: Connection,
    runnerId: string,
    message: RunnerDispatch,
  ) {
    const sent = this.#send(connection, message);
    // Whether a token went along, never the token.
    this.#deps.trace.record('job.dispatch', {
      jobId: message.jobId,
      runnerId,
      sent,
      ghToken: message.ghToken !== undefined,
    });
  }

  /**
   * The host `gh` token of a job, for a runner that keeps it in memory only
   * (`runnerGhProtocol`); undefined when no lookup is needed. A failed
   * lookup gives no token: the job goes without.
   */
  #jobGhToken(
    runnerId: string,
    protocol: number | undefined,
    request: RunnerJobRequest,
  ) {
    if (
      !this.#deps.ghToken ||
      protocol === undefined ||
      protocol < runnerGhProtocol ||
      request.query ||
      request.delivery !== 'pr'
    )
      return;
    return this.#deps.ghToken(runnerId, request).catch((error: unknown) => {
      this.#log('warn', 'runner.gh_token_failed', {
        target: runnerId,
        error: describeError(error, this.#deps.redact),
      });
      return undefined;
    });
  }

  /** `welcome.ghTokens`: the host `gh` token again for kept `pr` jobs. */
  async #keptGhTokens(
    runnerId: string,
    protocol: number,
    keep: readonly string[],
  ) {
    const tokens: { ghToken: string; jobId: string }[] = [];
    for (const jobId of keep) {
      const job = this.#deps.store.getJob(jobId);
      if (!job?.request || isFinalJobStatus(job.status)) continue;
      const ghToken = await this.#jobGhToken(runnerId, protocol, job.request);
      if (ghToken) tokens.push({ jobId, ghToken });
    }
    return tokens;
  }

  #queue(
    job: JobRecord,
    code: string,
    detail?: string,
    connection?: Connection,
  ) {
    const max = connection?.capacity?.maxJobs;
    const reason: JobStateReason = {
      code,
      ...(detail !== undefined
        ? { detail }
        : code === 'runner_busy' && max !== undefined
          ? { detail: `${max - this.#free(connection!)}/${max}` }
          : {}),
    };
    if (
      job.stateReason?.code === reason.code &&
      job.stateReason.detail === reason.detail
    )
      return;
    const updated = this.#deps.jobs.update(job.id, { stateReason: reason });
    if (updated) this.#deps.progress(updated);
  }

  /**
   * Creates a runner job, queued until its runner takes it, and dispatches it
   * when the runner has a free slot. Throws a ToolFailure at the gateway-wide
   * limit of unfinished runner jobs.
   */
  startJob(
    owner: {
      chat: { adapterId: string; chatId: string };
      taskId?: string;
      userId: string;
    },
    input: Pick<
      JobRecord,
      | 'display'
      | 'label'
      | 'request'
      | 'runnerId'
      | 'then'
      | 'ticketId'
      | 'timeoutMs'
    > & { id?: string; threadId: null | string },
  ) {
    const job = this.#deps.jobs.create(
      newJobRecord({
        ...owner.chat,
        ...input,
        provider: runnerJobProvider,
        userId: owner.userId,
        taskId: owner.taskId ?? null,
        startedAt: this.#now(),
        status: 'queued',
        stateReason: { code: 'runner_offline', detail: input.runnerId ?? '' },
      }),
      this.#limits.queuedTotal,
      (limit) => systemMessages(this.#deps.locale()).jobs.runnerLimit(limit),
    );
    this.#dispatch(job.runnerId ?? '');
    const current = this.#deps.store.getJob(job.id) ?? job;
    this.#deps.progress(current);
    return current;
  }

  // Clocks, timeouts and offline handling -----------------------------------

  #flushClocks(runnerId: string) {
    const now = this.#now();
    for (const job of this.#deps.store.activeRunnerJobs(runnerId)) {
      const since = this.#runningSince.get(job.id);
      if (since === undefined) continue;
      this.#runningSince.delete(job.id);
      this.#deps.jobs.update(job.id, { activeMs: job.activeMs + now - since });
    }
  }

  /** Active time of a job including the running interval. */
  activeMs(job: JobRecord) {
    const since = this.#runningSince.get(job.id);
    return job.activeMs + (since === undefined ? 0 : this.#now() - since);
  }

  #tick() {
    const now = this.#now();
    for (const [jobId, since] of this.#runningSince) {
      const job = this.#deps.store.getJob(jobId);
      if (!job || job.status !== 'running') {
        this.#runningSince.delete(jobId);
        continue;
      }
      if (job.activeMs + now - since < job.timeoutMs) continue;
      this.#runningSince.delete(jobId);
      void this.#timeout(job, job.activeMs + now - since);
    }
    this.wakeQueued();
  }

  /**
   * Wakes a chat once one of its runner jobs has waited in the queue for
   * `jobQueueLimits.wakeAfterMs`. The wake lists all the chat's jobs queued
   * on the same runner for the same cause that no earlier wake listed, those
   * that waited less too, so each job is listed once; a job queued after the
   * wake wakes again once it has waited as long. Runs on the clock tick.
   */
  wakeQueued() {
    if (this.#closed) return;
    const { jobs, store } = this.#deps;
    const now = this.#now();
    const active = store.activeRunnerJobs();
    const groups = new Map<string, { job: JobRecord; waitedMs: number }[]>();
    for (const job of active) {
      if (job.status !== 'queued' || jobs.queueWoken(job.id)) continue;
      const key = JSON.stringify([
        job.adapterId,
        job.chatId,
        job.runnerId ?? '',
        job.stateReason?.code ?? null,
      ]);
      const group = groups.get(key) ?? [];
      group.push({ job, waitedMs: Math.max(0, now - jobs.queuedSince(job)) });
      groups.set(key, group);
    }
    for (const queued of groups.values()) {
      if (
        !queued.some(({ waitedMs }) => waitedMs >= jobQueueLimits.wakeAfterMs)
      )
        continue;
      queued.sort((a, b) => b.waitedMs - a.waitedMs);
      const [{ job: first }] = queued as [(typeof queued)[number]];
      const runnerId = first.runnerId ?? '';
      const holders = active
        .filter(
          (job) => job.status !== 'queued' && (job.runnerId ?? '') === runnerId,
        )
        .map((job) => ({
          activeMs: this.activeMs(job),
          status: job.status,
          ...(job.adapterId === first.adapterId &&
            job.chatId === first.chatId && { job }),
        }));
      // The reason of the job that waited longest names the cause; the
      // others share its code, and a detail such as `1/2` only moves.
      void jobs.wakeQueued({
        holders,
        queued,
        reason: first.stateReason,
        runnerId,
      });
    }
  }

  async #timeout(job: JobRecord, activeMs: number) {
    const connection = this.#connections.get(job.runnerId ?? '');
    if (connection)
      this.#send(connection, {
        type: 'job.cancel',
        requestId: randomUUID(),
        jobId: job.id,
        reason: 'timeout',
      });
    const updated = await this.#deps.jobs.transition(job.id, 'timed_out', {
      reason: { code: 'timeout' },
      patch: { activeMs },
    });
    if (updated) this.#deps.progress(updated);
  }

  #markOffline(runnerId: string) {
    if (this.#offline.has(runnerId) || this.#closed) return;
    const since = this.#now();
    for (const job of this.#deps.store.activeRunnerJobs(runnerId))
      this.#deps.progress(job);
    const notice = setTimeout(() => {
      const jobs = this.#deps.store.activeRunnerJobs(runnerId);
      if (jobs.length && !this.#connections.get(runnerId)?.ready)
        this.#deps.notices.offline(runnerId, jobs);
    }, this.#limits.offlineNoticeMs).unref();
    const grace = setTimeout(
      () => void this.#graceExpired(runnerId),
      this.#limits.reconnectGraceMs,
    ).unref();
    this.#offline.set(runnerId, { grace, notice, since });
  }

  async #graceExpired(runnerId: string) {
    this.#offline.delete(runnerId);
    if (this.#connections.get(runnerId)?.ready) return;
    for (const job of this.#deps.store.activeRunnerJobs(runnerId)) {
      // Jobs that never reached the runner keep waiting for it.
      if (
        job.status === 'queued' &&
        job.stateReason &&
        gatewayQueued.has(job.stateReason.code)
      )
        continue;
      const updated = await this.#deps.jobs.transition(job.id, 'interrupted', {
        reason: {
          code: 'runner_offline',
          detail: `runner ${runnerId} was offline for more than ${this.#limits.reconnectGraceMs / 60_000} minutes`,
        },
      });
      if (updated) this.#deps.progress(updated);
    }
  }

  // Control -----------------------------------------------------------------

  connected(runnerId: string) {
    return this.#connections.get(runnerId)?.ready === true;
  }

  offlineSince(runnerId: string) {
    return this.#offline.get(runnerId)?.since;
  }

  capabilities(runnerId: string) {
    return (
      this.#connections.get(runnerId)?.capabilities ??
      (this.#deps.store.getRunner(runnerId)?.capabilities as
        RunnerCapabilities | null | undefined) ??
      undefined
    );
  }

  /** Runners with their connection state, for `/status` and `job.list`. */
  summaries(): RunnerSummary[] {
    return this.#deps.store.listRunners().map((runner) => {
      const connection = this.#connections.get(runner.id);
      const capabilities = this.capabilities(runner.id);
      return {
        id: runner.id,
        connected: connection?.ready === true,
        backend: capabilities?.backend ?? null,
        free: connection ? this.#free(connection) : 0,
        maxJobs: capabilities?.maxJobs ?? 0,
        agents: (capabilities?.agents ?? []).map(
          (agent) => `${agent.kind} ${agent.login}`,
        ),
        revision: runner.sha,
        tools: (capabilities?.tools ?? []).map(
          (tool) =>
            `${tool} ${capabilities!.loggedInTools.includes(tool) ? 'logged in' : 'not logged in'}`,
        ),
      };
    });
  }

  /** Slots in use and the limit, from the last `capacity`. */
  load(runnerId: string) {
    const connection = this.#connections.get(runnerId);
    const max =
      connection?.capacity?.maxJobs ?? this.capabilities(runnerId)?.maxJobs;
    return max === undefined
      ? undefined
      : { used: max - (connection ? this.#free(connection) : max), max };
  }

  /** Cancels a runner job: stops it on the runner, then records it cancelled. */
  async cancel(
    job: JobRecord,
    {
      wake,
      reason = 'user',
    }: { reason?: 'runner_removed' | 'superseded' | 'user'; wake: boolean },
  ) {
    const connection = this.#connections.get(job.runnerId ?? '');
    if (connection?.ready && !gatewayQueuedJob(job))
      this.request(job.runnerId!, {
        type: 'job.cancel',
        requestId: randomUUID(),
        jobId: job.id,
        reason,
      }).catch((error: unknown) =>
        // The reconcile on the next connect cancels it if this did not arrive.
        this.#log('warn', 'job.cancel_failed', {
          jobId: job.id,
          error: describeError(error, this.#deps.redact),
        }),
      );
    const since = this.#runningSince.get(job.id);
    this.#runningSince.delete(job.id);
    const updated = await this.#deps.jobs.transition(job.id, 'cancelled', {
      reason: { code: reason },
      silent: !wake,
      ...(since !== undefined && {
        patch: { activeMs: job.activeMs + this.#now() - since },
      }),
    });
    if (updated) this.#deps.progress(updated);
    return updated !== undefined;
  }

  /**
   * Pauses a running job at its lead's next safe point; the runner then
   * reports a question and the job waits for an answer with its branch and
   * working tree kept. Says why when it could not ask the runner.
   */
  async pause(
    job: JobRecord,
    reason: string,
  ): Promise<'needs_update' | 'not_running' | 'offline' | 'paused'> {
    if (job.status !== 'running') return 'not_running';
    const runner = this.#deps.store.getRunner(job.runnerId ?? '');
    if (runner?.protocol != null && runner.protocol < runnerPauseProtocol)
      return 'needs_update';
    if (!this.#connections.get(job.runnerId ?? '')?.ready) return 'offline';
    await this.request(job.runnerId!, {
      type: 'job.pause',
      requestId: randomUUID(),
      jobId: job.id,
      reason,
    });
    return 'paused';
  }

  /**
   * Hands the lead of an unfinished job a supplement without stopping it
   * (`job.supplement`). A job still queued on the gateway gets it in the
   * prompt it is dispatched with. Says why when it could not be handed over:
   * the job has ended, the runner is offline or too old.
   */
  async supplement(
    job: JobRecord,
    { supplementId, text }: { supplementId: string; text: string },
  ): Promise<'finished' | 'needs_update' | 'offline' | 'prompt' | 'sent'> {
    if (isFinalJobStatus(job.status)) return 'finished';
    if (gatewayQueuedJob(job) && job.request) {
      this.#deps.jobs.update(job.id, {
        request: {
          ...job.request,
          prompt: `${job.request.prompt}\n\n## Supplement\n\n${text}`,
        },
      });
      return 'prompt';
    }
    const runner = this.#deps.store.getRunner(job.runnerId ?? '');
    if (runner?.protocol != null && runner.protocol < runnerSupplementProtocol)
      return 'needs_update';
    if (!this.#connections.get(job.runnerId ?? '')?.ready) return 'offline';
    try {
      await this.request(job.runnerId!, {
        type: 'job.supplement',
        requestId: randomUUID(),
        jobId: job.id,
        supplementId,
        text,
      });
    } catch (error) {
      if (error instanceof RunnerRequestError && error.code === 'job_finished')
        return 'finished';
      throw error;
    }
    return 'sent';
  }

  /** Answers a job's open question; the runner resumes the agent with it. */
  async reply(
    job: JobRecord,
    {
      by,
      questionId,
      text,
    }: { by: 'lead' | 'owner'; questionId: string; text: string },
  ) {
    await this.request(job.runnerId!, {
      type: 'job.reply',
      requestId: randomUUID(),
      jobId: job.id,
      questionId,
      text,
      by,
    });
  }

  /** Removes a runner: cancels its jobs, revokes the token, closes the socket. */
  async remove(runnerId: string) {
    const jobs = this.#deps.store.activeRunnerJobs(runnerId);
    for (const job of jobs)
      await this.cancel(job, { wake: true, reason: 'runner_removed' });
    const runner = this.#deps.store.getRunner(runnerId);
    this.#deps.store.deleteRunner(runnerId);
    const offline = this.#offline.get(runnerId);
    if (offline) {
      clearTimeout(offline.grace);
      clearTimeout(offline.notice);
      this.#offline.delete(runnerId);
    }
    this.#connections
      .get(runnerId)
      ?.socket.close(runnerCloseCodes.revoked, 'removed');
    this.#deps.trace.record('runner.removed', {
      runnerId,
      cancelled: jobs.length,
    });
    await this.syncRoutes().catch(() => {});
    return { cancelled: jobs.length, runner };
  }

  /**
   * Changes a connected runner's own git identity (`/runner git`); jobs that
   * start afterwards commit with it. The stored capabilities follow.
   */
  async setGitIdentity(runnerId: string, git: GitIdentity) {
    await this.request(runnerId, {
      type: 'runner.git',
      requestId: randomUUID(),
      git,
    });
    const connection = this.#connections.get(runnerId);
    if (connection?.capabilities)
      connection.capabilities = { ...connection.capabilities, git };
    const runner = this.#deps.store.getRunner(runnerId);
    if (runner?.capabilities)
      this.#deps.store.saveRunner({
        ...runner,
        capabilities: { ...runner.capabilities, git },
      });
    this.#deps.trace.record('runner.git_identity', { runnerId });
  }

  /** Keeps a connected runner's new tool logins, in memory and stored. */
  #updateTools(connection: Connection, loggedInTools: RunnerTool[]) {
    if (!Array.isArray(loggedInTools) || !connection.capabilities) return;
    const before = connection.capabilities.loggedInTools;
    connection.capabilities = { ...connection.capabilities, loggedInTools };
    const runner = this.#deps.store.getRunner(connection.runnerId);
    if (runner?.capabilities)
      this.#deps.store.saveRunner({
        ...runner,
        capabilities: { ...runner.capabilities, loggedInTools },
      });
    this.#deps.trace.record('runner.tools', {
      runnerId: connection.runnerId,
      loggedIn: loggedInTools.join(','),
    });
    if (runner)
      this.#deps.notices.toolsChanged?.(runner, before, loggedInTools);
  }

  /** Keeps a connected runner's new agent login state, in memory and stored. */
  #updateAgents(connection: Connection, agents: RunnerCapabilities['agents']) {
    if (!Array.isArray(agents) || !connection.capabilities) return;
    connection.capabilities = { ...connection.capabilities, agents };
    const runner = this.#deps.store.getRunner(connection.runnerId);
    if (runner?.capabilities)
      this.#deps.store.saveRunner({
        ...runner,
        capabilities: { ...runner.capabilities, agents },
      });
    this.#deps.trace.record('runner.agents', {
      runnerId: connection.runnerId,
      logins: agents.map(({ login }) => login).join(','),
      // Which login a gateway-host runner's jobs use; never the key.
      auth: agents
        .map(({ auth }) =>
          auth ? `${auth.source}:${auth.prefix ?? auth.type}` : '',
        )
        .join(','),
    });
  }

  /**
   * Asks every connected gateway-host runner to report its Claude login again,
   * after the gateway's own agent login changed; runners elsewhere keep their
   * own login and are not asked. Returns how many were asked.
   */
  checkLocalAgents() {
    let asked = 0;
    for (const connection of this.#connections.values()) {
      if (!connection.ready) continue;
      if (!this.#deps.store.getRunner(connection.runnerId)?.local) continue;
      if (this.#send(connection, { type: 'agents.check' })) asked += 1;
    }
    this.#deps.trace.record('runner.agents_check', { asked });
    return asked;
  }

  /** Asks the runner to start a login for its agent (`/setup login <runner>`). */
  async startLogin(
    runnerId: string,
    method: 'api-key' | 'gateway' | 'login' | 'token' = 'login',
  ) {
    await this.request(runnerId, {
      type: 'login.start',
      requestId: randomUUID(),
      tool: 'claude',
      method,
    });
  }

  /** The protocol of a connected runner; undefined while it is offline. */
  protocol(runnerId: string) {
    const connection = this.#connections.get(runnerId);
    return connection?.ready ? connection.protocol : undefined;
  }

  /** Asks the runner to start its `gh` device flow (`runnerGhProtocol`). */
  async startGhLogin(runnerId: string) {
    await this.request(runnerId, {
      type: 'login.start',
      requestId: randomUUID(),
      tool: 'gh',
      method: 'login',
    });
  }

  /** Asks the runner to end its running `gh` login. */
  async cancelGhLogin(runnerId: string) {
    await this.request(runnerId, {
      type: 'login.cancel',
      requestId: randomUUID(),
      tool: 'gh',
    });
  }

  /** The pull requests of `branch` in `repo` (`OWNER/REPO`), with the runner's `gh`. */
  async findPullRequests(runnerId: string, repo: string, branch: string) {
    const reply = await this.request(
      runnerId,
      {
        type: 'pr.find',
        requestId: randomUUID(),
        repo,
        branch,
      },
      60_000,
    );
    return reply.type === 'pr.found' && Array.isArray(reply.prs)
      ? reply.prs
      : [];
  }
}

function gatewayQueuedJob(job: JobRecord) {
  return (
    job.status === 'queued' &&
    job.stateReason !== null &&
    gatewayQueued.has(job.stateReason.code)
  );
}

/**
 * The well-formed entries of a runner's `subagents` report: a text title and
 * a time, with an optional text tool and output. Undefined without any.
 */
function subagentActivity(
  value: unknown,
): RunnerSubagentActivity[] | undefined {
  if (!Array.isArray(value)) return;
  const text = (item: unknown) => (typeof item === 'string' ? item : undefined);
  const subagents = value.flatMap((item: Record<string, unknown> | null) => {
    if (
      typeof item?.title !== 'string' ||
      typeof item.quietMs !== 'number' ||
      !Number.isFinite(item.quietMs)
    )
      return [];
    const tool = text(item.tool);
    const output = text(item.output);
    return [
      {
        title: item.title,
        quietMs: Math.max(0, item.quietMs),
        ...(tool !== undefined && { tool }),
        ...(output !== undefined && { output }),
      },
    ];
  });
  return subagents.length ? subagents : undefined;
}
