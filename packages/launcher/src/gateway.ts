import type { ChildProcess } from 'node:child_process';

import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import type { GatewayRequests, LauncherHello } from './protocol.ts';

import { connectToGateway } from './protocol.ts';

/** How a gateway process ended, logged by the launcher for every exit. */
export interface GatewayExit {
  code: number | null;
  /** Set when the process could not be started or signalled. */
  error?: string;
  /** Whether the gateway ignored SIGTERM past the grace period and was killed. */
  killed: boolean;
  pid?: number;
  /** Whether the launcher asked the gateway to stop. */
  planned: boolean;
  signal: NodeJS.Signals | null;
  /** Time from the stop request to the exit, for a planned stop. */
  stopMs?: number;
  uptimeMs: number;
}

export function exitReason({ code, signal, error }: GatewayExit) {
  return error ?? 'gateway exited with ' + (code ?? signal);
}

interface GatewayChild {
  child: ChildProcess;
  exited: Promise<GatewayExit>;
  ipc: ReturnType<typeof connectToGateway>;
  killed: boolean;
  started: number;
  stopRequested?: number;
}

export class Gateway {
  #running?: GatewayChild;
  #stderr = '';
  readonly #controller = new AbortController();
  #backoff = 1_000;
  #restart?: AbortController;
  readonly #slot: string;
  readonly #workspace: string;
  readonly #hello: LauncherHello;
  readonly #handlers: Parameters<typeof connectToGateway>[2];
  readonly #stopGraceMs: number;
  /** Called for every exit, planned or not. */
  onExit?: (exit: GatewayExit) => void;

  constructor(
    slot: string,
    workspace: string,
    hello: LauncherHello,
    handlers: Parameters<typeof connectToGateway>[2],
    stopGraceMs = 60_000,
  ) {
    this.#slot = slot;
    this.#workspace = workspace;
    this.#hello = hello;
    this.#handlers = handlers;
    this.#stopGraceMs = stopGraceMs;
  }

  get logs() {
    return this.#stderr;
  }

  get current() {
    return this.#running;
  }

  start() {
    this.#controller.signal.throwIfAborted();
    this.#restart?.abort();
    if (this.#running) return this.#running;
    const child = spawn(
      process.execPath,
      [
        join(this.#slot, 'packages/cli/dist/index.js'),
        'start',
        this.#workspace,
      ],
      {
        cwd: this.#slot,
        env: {
          ...process.env,
          NODE_OPTIONS: [process.env.NODE_OPTIONS, '--conditions=production']
            .filter(Boolean)
            .join(' '),
        },
        stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
      },
    );
    this.#stderr = '';
    const ipc = connectToGateway(child, this.#hello, this.#handlers, (text) => {
      this.#stderr = Buffer.from(this.#stderr + text)
        .subarray(-2_500)
        .toString();
    });
    const ended = Promise.withResolvers<GatewayExit>();
    const running: GatewayChild = {
      child,
      ipc,
      exited: ended.promise,
      killed: false,
      started: Date.now(),
    };
    this.#running = running;
    const finish = (
      code: number | null,
      signal: NodeJS.Signals | null,
      error?: Error,
    ) => {
      if (this.#running !== running) return;
      this.#running = undefined;
      ipc.close();
      const now = Date.now();
      const planned = running.stopRequested !== undefined;
      const exit: GatewayExit = {
        pid: child.pid,
        code,
        signal,
        ...(error ? { error: error.message } : {}),
        planned,
        uptimeMs: now - running.started,
        ...(planned ? { stopMs: now - running.stopRequested! } : {}),
        killed: running.killed,
      };
      if (!planned && exit.uptimeMs >= 10 * 60_000) this.#backoff = 1_000;
      ended.resolve(exit);
      this.onExit?.(exit);
    };
    child.once('error', (error) => finish(null, null, error));
    child.once('exit', (code, signal) => finish(code, signal));
    return running;
  }

  restartAfterExit() {
    if (this.#controller.signal.aborted || this.#running) return;
    this.#restart?.abort();
    const restart = new AbortController();
    this.#restart = restart;
    const wait = this.#backoff;
    this.#backoff = Math.min(wait * 2, 60_000);
    void delay(wait, undefined, { signal: restart.signal }).then(
      () => {
        if (!restart.signal.aborted) this.start();
      },
      () => {},
    );
  }

  request<K extends keyof GatewayRequests>(
    type: K,
    body: GatewayRequests[K][0],
    signal?: AbortSignal,
  ): Promise<GatewayRequests[K][1]> {
    const running = this.#running;
    if (!running) return Promise.reject(new Error('Gateway is not running'));
    return running.ipc.request(type, body, signal);
  }

  async stop() {
    this.#restart?.abort();
    const running = this.#running;
    if (!running) return;
    running.stopRequested ??= Date.now();
    running.child.kill('SIGTERM');
    const kill = setTimeout(() => {
      running.killed = true;
      running.child.kill('SIGKILL');
    }, this.#stopGraceMs);
    try {
      await running.exited;
    } finally {
      clearTimeout(kill);
    }
  }

  shutdown() {
    this.#controller.abort();
    return this.stop();
  }
}
