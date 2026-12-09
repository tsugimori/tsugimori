import type {
  PluginLifecycleContext,
  Publication,
} from '@tsugimori/plugin-sdk';

import { browserDisplaySize, untilAborted } from '@tsugimori/plugin-sdk';
import { readdirSync, rmSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import type { HandoffOptions } from './config.ts';

import { withChild } from './child.ts';
import { loopback } from './config.ts';
import { selkiesExecutable, viewerPort } from './install.ts';
import { ProcessRegistry } from './processes.ts';
import { startViewProxy, viewerUser } from './view-proxy.ts';
import { randomPassword, viewerSecret } from './viewer-secret.ts';

/** How long the supervisor waits before restarting a stopped process. */
export interface RestartBackoff {
  /** The first wait, which doubles after each failed restart. */
  readonly initialMs: number;
  /** The longest wait. */
  readonly maxMs: number;
}

export const defaultRestartBackoff: RestartBackoff = Object.freeze({
  initialMs: 250,
  maxMs: 5_000,
});

function shellQuote(path: string) {
  return "'" + path.replaceAll("'", "'\\''") + "'";
}

const selkiesFlags = [
  '--addr',
  loopback,
  '--mode',
  'websockets',
  '--enable-https',
  'false',
  '--audio-enabled',
  'false',
  '--microphone-enabled',
  'false',
  '--webcam-enabled',
  'false',
  '--file-transfers',
  'none',
  '--gamepad-enabled',
  'false',
  '--printing-enabled',
  'false',
  '--enable-resize',
  'false',
  '--manual-width',
  String(browserDisplaySize.width),
  '--manual-height',
  String(browserDisplaySize.height),
] as const;

interface HandoffSession {
  abort: AbortController;
  signal: AbortSignal;
  viewer?: {
    publication: Promise<Publication | undefined>;
    signal: AbortSignal;
  };
}

export class Supervisor {
  readonly #controller = new AbortController();
  readonly #initial = Promise.withResolvers<void>();
  readonly #lockPath: string;
  readonly #processes: ProcessRegistry;
  readonly #ctx: PluginLifecycleContext;
  readonly #ports = new Set<number>();
  readonly #ownerChanged: () => void;
  readonly #work: Promise<void>;
  #monitor?: NodeJS.Timeout;
  #connected = false;
  #controlReady = false;
  #viewerSignal?: AbortSignal;
  #session?: HandoffSession;
  readonly #backoff: RestartBackoff;
  readonly options: HandoffOptions;

  constructor(
    ctx: PluginLifecycleContext,
    options: HandoffOptions,
    ownerChanged: () => void,
    backoff = defaultRestartBackoff,
  ) {
    this.#backoff = backoff;
    this.#ctx = ctx;
    this.options = options;
    this.#ownerChanged = ownerChanged;
    this.#lockPath = join(ctx.runtimeDir, 'owner.lock');
    this.#processes = new ProcessRegistry(ctx.runtimeDir, ctx);
    this.#work = this.#start(this.#controller.signal).finally(
      this.#initial.resolve,
    );
  }

  get started() {
    return this.#initial.promise;
  }

  #url(name: 'handoff.control' | 'handoff.viewer') {
    return this.#ctx
      .getService('ingress')
      ?.status()
      .find((item) => item.name === name && item.state === 'published')?.url;
  }

  controlUrl() {
    if (this.#controlReady && !this.#controller.signal.aborted)
      return this.#url('handoff.control');
  }

  viewerUrl() {
    if (this.#viewerSignal && !this.#viewerSignal.aborted)
      return this.#url('handoff.viewer');
  }

  available() {
    if (!this.#controlReady || this.#controller.signal.aborted) return false;
    if (this.options.exposure === 'always') return Boolean(this.controlUrl());
    return (
      this.#ctx
        .getService('ingress')
        ?.status()
        .some(
          ({ name, state }) =>
            name === 'handoff.control' &&
            (state === 'ready' || state === 'published'),
        ) ?? false
    );
  }

  async #publish(
    name: 'handoff.control' | 'handoff.viewer',
    port: number,
    signal: AbortSignal,
  ) {
    return this.#ctx.getService('ingress')?.publish({
      name,
      port,
      audience: 'restricted',
      defaultAllow: ['owner'],
      signal,
    });
  }

  #publishViewer(session: HandoffSession) {
    const signal = this.#viewerSignal;
    const viewer = this.options.viewer;
    if (!signal || signal.aborted || !viewer || session.signal.aborted) return;
    if (session.viewer?.signal !== signal)
      session.viewer = {
        signal,
        publication: this.#publish(
          'handoff.viewer',
          viewer.port,
          AbortSignal.any([signal, session.signal]),
        ),
      };
    return session.viewer.publication;
  }

  async begin(signal: AbortSignal) {
    if (!this.available() || signal.aborted) return;
    if (this.options.exposure === 'always') {
      const url = this.controlUrl();
      if (url) return { url, async end() {} };
      return;
    }
    if (this.#session) return;
    const abort = new AbortController();
    const lifetime = AbortSignal.any([
      signal,
      abort.signal,
      this.#controller.signal,
      AbortSignal.timeout(15 * 60_000),
    ]);
    const session: HandoffSession = { abort, signal: lifetime };
    this.#session = session;
    let control: Publication | undefined;
    let ending: Promise<void> | undefined;
    const end = () => {
      if (ending) return ending;
      if (this.#session === session) this.#session = undefined;
      ending = Promise.allSettled([
        control?.close(),
        session.viewer?.publication.then((viewer) => viewer?.close()),
      ]).then(() => {});
      abort.abort();
      return ending;
    };
    lifetime.addEventListener('abort', () => void end(), { once: true });
    try {
      control = await this.#publish(
        'handoff.control',
        this.options.controlPort,
        lifetime,
      );
      if (control) await this.#publishViewer(session);
      if (!control || lifetime.aborted || control.closed.aborted) {
        await end();
        return;
      }
      control.closed.addEventListener('abort', () => void end(), {
        once: true,
        signal: lifetime,
      });
      return { url: control.url, end };
    } catch (error) {
      await end();
      throw error;
    }
  }

  ownsPort(port: number) {
    return this.#ports.has(port);
  }

  readonly ownerActive = () => {
    if (!this.#monitor) return false;
    let connected = true;
    try {
      // One file per connected control client; the owner holds control until the last one leaves.
      connected = readdirSync(this.#lockPath).length > 0;
    } catch (error) {
      // Keep the browser unavailable to the agent if the lock cannot be read.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') connected = false;
    }
    if (this.#connected !== connected) {
      this.#connected = connected;
      this.#ownerChanged();
    }
    return this.#connected;
  };

  async stop() {
    this.#controller.abort();
    await this.#work;
  }

  #env(): NodeJS.ProcessEnv {
    return {
      DISPLAY: this.options.display,
      PATH: process.env.PATH,
      HOME: process.env.HOME,
    };
  }

  async #supervise(
    name: string,
    signal: AbortSignal,
    run: (ready: () => void) => Promise<void>,
  ) {
    let state: 'ready' | 'unavailable' | undefined;
    const { initialMs, maxMs } = this.#backoff;
    let backoff = initialMs;
    while (!signal.aborted) {
      let started: number | undefined;
      try {
        await run(() => {
          started = performance.now();
          state = 'ready';
          this.#ctx.warn('selkies.ready', name + ' is ready.');
        });
      } catch (error) {
        // The error names the process and why it stopped; child output is never forwarded.
        if (!signal.aborted)
          this.#ctx.logError('selkies.process_failed', error);
      }
      if (signal.aborted) break;
      if (state !== 'unavailable')
        this.#ctx.warn(
          'selkies.unavailable',
          name + ' stopped or could not start. Retrying.',
        );
      state = 'unavailable';
      this.#initial.resolve();
      if (started !== undefined && performance.now() - started >= 30_000)
        backoff = initialMs;
      await delay(backoff, undefined, { signal, ref: false }).catch(() => {});
      backoff = Math.min(backoff * 2, maxMs);
    }
    if (state === 'ready')
      this.#ctx.warn('selkies.stopped', name + ' stopped.');
  }

  async #start(signal: AbortSignal) {
    // A gateway that exited without its normal stop leaves Xvfb and Selkies holding the display and ports.
    try {
      await mkdir(this.#ctx.runtimeDir, { recursive: true, mode: 0o700 });
      await this.#processes.stopLeftovers();
    } catch (error) {
      this.#ctx.logError('selkies.leftover_stop_failed', error);
    }
    if (signal.aborted) return;
    if (!this.options.xvfb) {
      await this.#streams(signal);
      return;
    }
    const [display, screen = '0'] = this.options.display.split('.');
    await this.#supervise('Xvfb', signal, (ready) =>
      withChild(
        [
          'Xvfb',
          display!,
          '-screen',
          screen,
          `${browserDisplaySize.width}x${browserDisplaySize.height}x24`,
          '-nolisten',
          'tcp',
          '-displayfd',
          '3',
        ],
        this.#env(),
        { fd: 3, text: '\n', timeoutMs: 5_000 },
        this.#processes,
        signal,
        (active) => {
          ready();
          return this.#streams(active);
        },
      ),
    );
  }

  async #streams(signal: AbortSignal) {
    const controlReady = Promise.withResolvers<void>();
    const control = this.#supervise('Control stream', signal, (ready) =>
      this.#control(signal, () => {
        ready();
        controlReady.resolve();
        this.#initial.resolve();
      }),
    );
    const viewer = this.options.viewer;
    const view =
      viewer &&
      (async () => {
        await untilAborted(signal, () => controlReady.promise).catch(() => {});
        await this.#supervise('Viewer', signal, (ready) =>
          this.#viewer(viewer.port, signal, ready),
        );
      })();
    await Promise.all([control, view]);
  }

  #selkies(
    port: number,
    flags: string[],
    env: NodeJS.ProcessEnv,
    signal: AbortSignal,
    run: (active: AbortSignal) => Promise<void>,
  ) {
    return withChild(
      [
        selkiesExecutable(this.#ctx.runtimeDir),
        '--port',
        String(port),
        ...selkiesFlags,
        ...flags,
      ],
      { ...this.#env(), ...env },
      {
        fd: 2,
        text: `Selkies server running on http://${loopback}:${port}\n`,
        timeoutMs: 12_000,
      },
      this.#processes,
      signal,
      async (active) => {
        this.#ports.add(port);
        try {
          await run(active);
        } finally {
          this.#ports.delete(port);
        }
      },
    );
  }

  async #control(signal: AbortSignal, ready: () => void) {
    await mkdir(this.#ctx.runtimeDir, { recursive: true, mode: 0o700 });
    signal.throwIfAborted();
    rmSync(this.#lockPath, { force: true, recursive: true });
    this.#monitor = setInterval(this.ownerActive, 100).unref();
    const lock = shellQuote(this.#lockPath);
    try {
      await this.#selkies(
        this.options.controlPort,
        [
          '--enable-basic-auth',
          'false',
          '--run-after-connect',
          `mkdir -p -m 700 -- ${lock} && mktemp -- ${lock}/client.XXXXXX >/dev/null`,
          '--run-after-disconnect',
          `for client in ${lock}/client.*; do rm -f -- "$client"; break; done`,
        ],
        {},
        signal,
        async (active) => {
          this.#controlReady = true;
          let publication: Publication | undefined;
          try {
            if (this.options.exposure === 'always')
              publication = await this.#publish(
                'handoff.control',
                this.options.controlPort,
                active,
              );
            ready();
            await untilAborted(active, () => new Promise<void>(() => {}));
          } finally {
            this.#controlReady = false;
            this.#session?.abort.abort();
            await publication?.close();
          }
        },
      );
    } finally {
      clearInterval(this.#monitor);
      this.#monitor = undefined;
      rmSync(this.#lockPath, { force: true, recursive: true });
      if (this.#connected) {
        this.#connected = false;
        this.#ownerChanged();
      }
    }
  }

  async #viewer(port: number, signal: AbortSignal, ready: () => void) {
    const password = await viewerSecret(this.#ctx.runtimeDir);
    const internalPort = await viewerPort(port);
    await this.#selkies(
      internalPort,
      [
        '--enable-basic-auth',
        'true',
        '--basic-auth-user',
        viewerUser,
        '--enable-clipboard',
        'false',
      ],
      {
        SELKIES_BASIC_AUTH_PASSWORD: randomPassword(),
        SELKIES_BASIC_AUTH_VIEWONLY_PASSWORD: password,
      },
      signal,
      async (active) => {
        const proxy = await startViewProxy(port, internalPort, password);
        this.#ports.add(port);
        try {
          active.throwIfAborted();
          this.#viewerSignal = active;
          if (this.options.exposure === 'always')
            await this.#publish('handoff.viewer', port, active);
          else if (this.#session) await this.#publishViewer(this.#session);
          ready();
          await untilAborted(active, () => new Promise<void>(() => {}));
        } finally {
          this.#viewerSignal = undefined;
          await proxy.close();
          this.#ports.delete(port);
        }
      },
    );
  }
}
