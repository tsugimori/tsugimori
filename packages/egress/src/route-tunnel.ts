import type { WebRouteConfig } from '@tsugimori/config';
import type { BrowserSite } from '@tsugimori/plugin-sdk';
import type { WebRoute } from '@tsugimori/plugin-sdk';
import type { ChildProcess } from 'node:child_process';

import {
  errorDetail,
  parseWebhookListen,
  ToolFailure,
  untilAborted,
} from '@tsugimori/plugin-sdk';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { connect } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';

import { connectSocks5 } from './socks5.ts';

const routeIdleMs = 10 * 60_000;
const startTimeoutMs = 15_000;
const pollMs = 200;
const killDelayMs = 5_000;
const failureWindowMs = 5 * 60_000;
const maxStartFailures = 3;
const maxOutputBytes = 4_096;

export class RouteUnavailable extends ToolFailure {
  readonly route: string;

  constructor(route: string, options?: ErrorOptions) {
    super(`Browser route "${route}" is unavailable`, options);
    this.route = route;
  }
}

type StopReason =
  'config_changed' | 'exit' | 'idle' | 'shutdown' | 'start_failed';

type Logger = (entry: {
  bytes?: number;
  code?: number | null;
  error?: string;
  event: string;
  level: 'error' | 'info';
  reason?: StopReason | 'connection';
  route: string;
  site?: string;
  taskId?: string;
}) => void;

interface TunnelRun {
  child?: ChildProcess;
  controller: AbortController;
  done: PromiseWithResolvers<void>;
  /** Why the start failed, such as a spawn or startup timeout error. */
  error?: unknown;
  killTimer?: NodeJS.Timeout;
  output: Buffer;
  ready: Promise<void>;
  readyToConnect: boolean;
  reason?: StopReason;
  releaseEndpoint?: () => void;
}

async function acceptsConnections(
  endpoint: { host: string; port: number },
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const socket = connect(endpoint);
  try {
    await once(socket, 'connect', { signal });
    return true;
  } catch {
    signal.throwIfAborted();
    return false;
  } finally {
    socket.destroy();
  }
}

class RouteTunnel implements WebRoute {
  readonly config: WebRouteConfig;
  readonly name: string;
  readonly #endpoint;
  readonly #idleMs: number;
  readonly #log: Logger;
  readonly #reserveEndpoint: () => (() => void) | undefined;
  #failures: number[] = [];
  #idle?: NodeJS.Timeout;
  #retired = false;
  #run?: TunnelRun;
  #users = 0;

  constructor(
    name: string,
    config: WebRouteConfig,
    log: Logger,
    idleMs: number,
    reserveEndpoint: () => (() => void) | undefined,
  ) {
    this.name = name;
    this.config = config;
    this.#endpoint = parseWebhookListen(config.socks5)!;
    this.#log = log;
    this.#idleMs = idleMs;
    this.#reserveEndpoint = reserveEndpoint;
  }

  async connect(
    addresses: readonly [string, ...string[]],
    port: number,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    clearTimeout(this.#idle);
    this.#users++;
    let opened = false;
    try {
      while (this.#run?.reason) {
        const { promise } = this.#run.done;
        await untilAborted(signal, () => promise);
      }
      if (this.#retired) throw new RouteUnavailable(this.name);
      const run = this.#run ?? this.#start();
      const active = AbortSignal.any([signal, run.controller.signal]);
      await untilAborted(active, () => run.ready);
      const socket = await connectSocks5(
        this.#endpoint,
        addresses,
        port,
        active,
      );
      if (active.aborted) {
        socket.destroy();
        active.throwIfAborted();
      }
      const stopping = run.controller.signal;
      const destroy = () => socket.destroy();
      stopping.addEventListener('abort', destroy, { once: true });
      socket.once('close', () => {
        stopping.removeEventListener('abort', destroy);
        this.#release();
      });
      opened = true;
      return socket;
    } catch (error) {
      signal.throwIfAborted();
      throw new RouteUnavailable(this.name, { cause: error });
    } finally {
      if (!opened) this.#release();
    }
  }

  #release() {
    this.#users--;
    if (this.#run) this.#scheduleIdle(this.#run);
  }

  #scheduleIdle(run: TunnelRun) {
    if (this.#users || !run.readyToConnect || run.reason) return;
    clearTimeout(this.#idle);
    this.#idle = setTimeout(() => void this.stop('idle'), this.#idleMs).unref();
  }

  #start() {
    const cutoff = Date.now() - failureWindowMs;
    this.#failures = this.#failures.filter((time) => time > cutoff);
    if (this.#failures.length >= maxStartFailures)
      throw new RouteUnavailable(this.name);
    const ready = Promise.withResolvers<void>();
    const run: TunnelRun = {
      controller: new AbortController(),
      done: Promise.withResolvers<void>(),
      output: Buffer.alloc(0),
      ready: ready.promise,
      readyToConnect: false,
    };
    this.#run = run;
    void ready.promise.catch(() => {});
    void this.#launch(run).then(ready.resolve, (error: unknown) => {
      if (!run.reason) {
        run.error ??= error;
        this.#failures.push(Date.now());
        void this.stop('start_failed');
      }
      ready.reject(new RouteUnavailable(this.name));
    });
    return run;
  }

  async #launch(run: TunnelRun) {
    const signal = AbortSignal.any([
      run.controller.signal,
      AbortSignal.timeout(startTimeoutMs),
    ]);
    run.releaseEndpoint = this.#reserveEndpoint();
    if (
      !run.releaseEndpoint ||
      (await acceptsConnections(this.#endpoint, signal))
    )
      throw new Error('Browser route endpoint is already in use');
    signal.throwIfAborted();
    const [executable, ...args] = this.config.command;
    const child = spawn(executable, args, {
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    run.child = child;
    const capture = (chunk: Buffer) => {
      const tail = chunk.subarray(-maxOutputBytes);
      const keep = Math.min(run.output.length, maxOutputBytes - tail.length);
      run.output = Buffer.concat([
        run.output.subarray(run.output.length - keep),
        tail,
      ]);
    };
    child.stdout.on('data', capture);
    child.stderr.on('data', capture);
    child.on('error', (error) => {
      if (child.pid) return;
      run.error ??= error;
      this.#finish(run, null);
    });
    child.once('exit', (code) => this.#finish(run, code));
    while (!(await acceptsConnections(this.#endpoint, signal)))
      await delay(pollMs, undefined, { signal });
    signal.throwIfAborted();
    run.readyToConnect = true;
    this.#log({
      level: 'info',
      event: 'browser.route_started',
      route: this.name,
      reason: 'connection',
      code: null,
    });
    this.#scheduleIdle(run);
  }

  #finish(run: TunnelRun, code: number | null) {
    if (this.#run !== run) return;
    if (!run.reason && !run.readyToConnect) this.#failures.push(Date.now());
    const reason = run.reason ?? (run.readyToConnect ? 'exit' : 'start_failed');
    run.reason = reason;
    this.#run = undefined;
    clearTimeout(this.#idle);
    clearTimeout(run.killTimer);
    run.controller.abort();
    run.child?.stdout?.destroy();
    run.child?.stderr?.destroy();
    run.releaseEndpoint?.();
    run.done.resolve();
    // Command output can repeat argv or credentials. Log the captured size only.
    // Spawn and timeout errors name the executable but not its arguments.
    this.#log({
      level: run.error === undefined ? 'info' : 'error',
      event: 'browser.route_stopped',
      route: this.name,
      reason,
      code,
      bytes: run.output.length,
      ...(run.error !== undefined && { error: errorDetail(run.error) }),
    });
  }

  stop(reason: StopReason) {
    if (reason === 'config_changed' || reason === 'shutdown')
      this.#retired = true;
    const run = this.#run;
    if (!run) return;
    if (!run.reason) {
      run.reason = reason;
      clearTimeout(this.#idle);
      run.controller.abort();
      if (run.child) {
        run.child.kill('SIGTERM');
        run.killTimer = setTimeout(
          () => run.child?.kill('SIGKILL'),
          killDelayMs,
        );
      } else this.#finish(run, null);
    }
    return run.done.promise;
  }
}

export class RouteTunnels {
  readonly #idleMs: number;
  readonly #log: Logger;
  readonly #tunnels = new Map<string, RouteTunnel>();
  readonly #endpoints = new Set<string>();
  readonly #overrides = new Map<string, string>();
  readonly #refreshListeners = new Set<() => void>();
  #retiring = Promise.resolve();
  #closed = false;

  constructor(log: Logger, idleMs = routeIdleMs) {
    this.#log = log;
    this.#idleMs = idleMs;
  }

  configure(routes: Readonly<Record<string, WebRouteConfig>> = {}) {
    if (this.#closed) return this.#retiring;
    const stopping = [];
    for (const [name, tunnel] of this.#tunnels) {
      if (
        Object.hasOwn(routes, name) &&
        isDeepStrictEqual(routes[name], tunnel.config)
      )
        continue;
      this.#tunnels.delete(name);
      stopping.push(tunnel.stop('config_changed'));
    }
    if (stopping.length)
      this.#retiring = Promise.all([this.#retiring, ...stopping]).then(
        () => {},
      );
    for (const [name, config] of Object.entries(routes)) {
      if (this.#tunnels.has(name)) continue;
      const { host, port } = parseWebhookListen(config.socks5)!;
      const endpoint = `${host}:${port}`;
      this.#tunnels.set(
        name,
        new RouteTunnel(name, config, this.#log, this.#idleMs, () => {
          if (this.#endpoints.has(endpoint)) return;
          this.#endpoints.add(endpoint);
          return () => this.#endpoints.delete(endpoint);
        }),
      );
    }
    this.refresh();
    return this.#retiring;
  }

  onRefresh(listener: () => void) {
    this.#refreshListeners.add(listener);
    return () => {
      this.#refreshListeners.delete(listener);
    };
  }

  refresh() {
    for (const listener of [...this.#refreshListeners]) {
      try {
        listener();
      } catch {
        // A subscriber failure must not interrupt route updates.
      }
    }
  }

  names() {
    return [...this.#tunnels.keys()];
  }

  has(name: string) {
    return this.#tunnels.has(name);
  }

  siteRoute(site?: BrowserSite) {
    return site
      ? (this.#overrides.get(site.match) ?? site.route ?? 'direct')
      : 'direct';
  }

  setSiteRoute(site: BrowserSite, route: string, taskId?: string) {
    const previous = this.siteRoute(site);
    this.#overrides.set(site.match, route);
    if (route === previous) return false;
    this.#log({
      level: 'info',
      event: 'browser.route_set',
      route,
      site: site.match,
      taskId,
    });
    this.refresh();
    return true;
  }

  route(name: string): WebRoute | undefined {
    if (name === 'direct') return;
    return {
      name,
      connect: async (addresses, port, signal) => {
        let retiring: Promise<void>;
        do {
          retiring = this.#retiring;
          await untilAborted(signal, () => retiring);
        } while (retiring !== this.#retiring);
        const tunnel = this.#tunnels.get(name);
        if (!tunnel || this.#closed) throw new RouteUnavailable(name);
        return tunnel.connect(addresses, port, signal);
      },
    };
  }

  close() {
    if (!this.#closed) {
      this.#closed = true;
      const stopping = [...this.#tunnels.values()].map((tunnel) =>
        tunnel.stop('shutdown'),
      );
      this.#tunnels.clear();
      this.#refreshListeners.clear();
      this.#retiring = Promise.all([this.#retiring, ...stopping]).then(
        () => {},
      );
    }
    return this.#retiring;
  }
}
