import type { PluginLifecycleContext } from '@tsugimori/plugin-sdk';

import { browserDisplaySize, untilAborted } from '@tsugimori/plugin-sdk';
import { lstatSync, rmSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import type { HandoffOptions } from './config.ts';

import { withChild } from './child.ts';
import { loopback } from './config.ts';
import { selkiesExecutable, viewerPort } from './install.ts';
import { startViewProxy, viewerUser } from './view-proxy.ts';
import { randomPassword, viewerSecret } from './viewer-secret.ts';

const initialBackoff = 250;
const maxBackoff = 5_000;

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

export class Supervisor {
  readonly #controller = new AbortController();
  readonly #initial = Promise.withResolvers<void>();
  readonly #lockPath: string;
  readonly #ctx: PluginLifecycleContext;
  readonly #ports = new Set<number>();
  readonly #ownerChanged: () => void;
  readonly #work: Promise<void>;
  #monitor?: NodeJS.Timeout;
  #connected = false;
  #controlReady = false;
  readonly options: HandoffOptions;

  constructor(
    ctx: PluginLifecycleContext,
    options: HandoffOptions,
    ownerChanged: () => void,
  ) {
    this.#ctx = ctx;
    this.options = options;
    this.#ownerChanged = ownerChanged;
    this.#lockPath = join(ctx.runtimeDir, 'owner.lock');
    this.#work = this.#start(this.#controller.signal).finally(
      this.#initial.resolve,
    );
  }

  get started() {
    return this.#initial.promise;
  }

  controlUrl() {
    if (this.#controlReady && !this.#controller.signal.aborted)
      return this.options.controlUrl;
  }

  ownsPort(port: number) {
    return this.#ports.has(port);
  }

  readonly ownerActive = () => {
    if (!this.#monitor) return false;
    let connected = true;
    try {
      connected = Boolean(lstatSync(this.#lockPath, { throwIfNoEntry: false }));
    } catch {
      // Keep the browser unavailable to the agent if the lock cannot be read.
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
    let backoff = initialBackoff;
    while (!signal.aborted) {
      let started: number | undefined;
      try {
        await run(() => {
          started = performance.now();
          state = 'ready';
          this.#ctx.warn('selkies.ready', name + ' is ready.');
        });
      } catch {
        // Report the process state without forwarding commands or diagnostics.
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
        backoff = initialBackoff;
      await delay(backoff, undefined, { signal, ref: false }).catch(() => {});
      backoff = Math.min(backoff * 2, maxBackoff);
    }
    if (state === 'ready')
      this.#ctx.warn('selkies.stopped', name + ' stopped.');
  }

  async #start(signal: AbortSignal) {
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
    rmSync(this.#lockPath, { force: true });
    this.#monitor = setInterval(this.ownerActive, 100).unref();
    const lock = shellQuote(this.#lockPath);
    try {
      await this.#selkies(
        this.options.controlPort,
        [
          '--enable-basic-auth',
          'false',
          '--run-after-connect',
          'touch -- ' + lock,
          '--run-after-disconnect',
          'rm -f -- ' + lock,
        ],
        {},
        signal,
        async (active) => {
          this.#controlReady = true;
          ready();
          try {
            await untilAborted(active, () => new Promise<void>(() => {}));
          } finally {
            this.#controlReady = false;
          }
        },
      );
    } finally {
      clearInterval(this.#monitor);
      this.#monitor = undefined;
      rmSync(this.#lockPath, { force: true });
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
          ready();
          await untilAborted(active, () => new Promise<void>(() => {}));
        } finally {
          await proxy.close();
          this.#ports.delete(port);
        }
      },
    );
  }
}
