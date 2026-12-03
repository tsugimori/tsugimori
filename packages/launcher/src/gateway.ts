import type { ChildProcess } from 'node:child_process';

import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import type { GatewayRequests, LauncherHello } from './protocol.ts';

import { connectToGateway } from './protocol.ts';

interface GatewayChild {
  child: ChildProcess;
  exited: Promise<string>;
  ipc: ReturnType<typeof connectToGateway>;
  started: number;
  stopping: boolean;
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
  onExit?: (reason: string) => void;

  constructor(
    slot: string,
    workspace: string,
    hello: LauncherHello,
    handlers: Parameters<typeof connectToGateway>[2],
  ) {
    this.#slot = slot;
    this.#workspace = workspace;
    this.#hello = hello;
    this.#handlers = handlers;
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
    const ended = Promise.withResolvers<string>();
    const running: GatewayChild = {
      child,
      ipc,
      exited: ended.promise,
      started: Date.now(),
      stopping: false,
    };
    this.#running = running;
    const finish = (reason: string) => {
      if (this.#running !== running) return;
      this.#running = undefined;
      ipc.close();
      ended.resolve(reason);
      if (!running.stopping) {
        if (Date.now() - running.started >= 10 * 60_000) this.#backoff = 1_000;
        this.onExit?.(reason);
      }
    };
    child.once('error', (error) => finish(error.message));
    child.once('exit', (code, signal) =>
      finish('gateway exited with ' + (code ?? signal)),
    );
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
    running.stopping = true;
    running.child.kill('SIGTERM');
    const kill = setTimeout(() => running.child.kill('SIGKILL'), 60_000);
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
