import type { Browser, BrowserServer } from 'playwright-core';

import { startEgressProxy } from '@tsugimori/egress';
import { ToolFailure, untilAborted } from '@tsugimori/plugin-sdk';
import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { isAbsolute, join, relative } from 'node:path';

import type { BrowserTiming } from './browser-timing.ts';

import { browserPageKind } from './browser-network.ts';
import { defaultBrowserTiming } from './browser-timing.ts';

const maxBrowsers = 2;
const browserLifetimeMs = 10 * 60_000;
const require = createRequire(import.meta.url);

export const chromiumUnavailable =
  'Chromium headless shell is missing or inaccessible. Run tsugimori setup --yes as the gateway service user.';

export function browserCache(runtimeDir: string) {
  return join(runtimeDir, 'chromium');
}

/**
 * The path of a browser build of the pinned Playwright release in the
 * plugin's browser cache, `runtime/browser-chromium/chromium`, where setup,
 * gateway startup, and self-update install it. Playwright's registry names
 * the build's directory; without `runtimeDir` the registry's own location
 * applies.
 */
export function browserExecutable(
  name: 'chromium' | 'chromium-headless-shell',
  runtimeDir?: string,
) {
  const { registry, registryDirectory } =
    require('playwright-core/lib/coreBundle').registry as {
      registry: {
        findExecutable(
          name: string,
        ): { executablePath(): string | undefined } | undefined;
      };
      registryDirectory: string;
    };
  const executable = registry.findExecutable(name)?.executablePath();
  if (!runtimeDir || !executable) return executable;
  const path = relative(registryDirectory, executable);
  if (isAbsolute(path) || path.startsWith('..'))
    throw new Error('Unexpected browser cache path');
  return join(browserCache(runtimeDir), path);
}

/** The full Chromium build that the headed, logged-in browser launches. */
export function headedBrowserPath(runtimeDir: string) {
  const path = browserExecutable('chromium', runtimeDir);
  if (!path) throw new Error('Playwright has no Chromium build for this host');
  return path;
}

export async function headedBrowserMissing(runtimeDir: string) {
  return access(headedBrowserPath(runtimeDir), constants.X_OK).then(
    () => false,
    () => true,
  );
}

async function loadBrowserRuntime(runtimeDir?: string) {
  let playwright: typeof import('playwright-core');
  let shellPath: string | undefined;
  try {
    playwright = await import('playwright-core');
    // The public chromium.executablePath() points to the headed browser.
    shellPath = browserExecutable('chromium-headless-shell', runtimeDir);
  } catch (error) {
    throw new ToolFailure(
      'playwright-core could not be loaded. Reinstall the gateway app dependencies to use web.browse.',
      { cause: error },
    );
  }
  if (!shellPath) throw new ToolFailure(chromiumUnavailable);
  await access(shellPath, constants.X_OK).catch((error: unknown) => {
    throw new ToolFailure(chromiumUnavailable, { cause: error });
  });
  return { ...playwright, shellPath };
}

export async function browserStartupWarning(runtimeDir?: string) {
  try {
    await loadBrowserRuntime(runtimeDir);
  } catch (error) {
    if (!(error instanceof ToolFailure)) throw error;
    return error.message;
  }
}

interface RunningBrowser {
  browser: Browser;
  close(): Promise<void>;
  errors: typeof import('playwright-core').errors;
}

export async function launchBrowser(
  signal: AbortSignal,
  runtimeDir?: string,
  timeout = 8_000,
): Promise<RunningBrowser> {
  const { chromium, errors, shellPath } = await untilAborted(signal, () =>
    loadBrowserRuntime(runtimeDir),
  );
  const proxy = await startEgressProxy(signal, { kind: browserPageKind });
  let server: BrowserServer | undefined;
  let killed: Promise<void> | undefined;
  const stop = () => {
    if (server) killed ??= server.kill().catch(() => {});
  };
  signal.addEventListener('abort', stop, { once: true });
  const close = async () => {
    signal.removeEventListener('abort', stop);
    proxy.close();
    stop();
    await killed;
  };
  try {
    signal.throwIfAborted();
    server = await chromium.launchServer({
      args: [
        '--disable-blink-features=AutomationControlled',
        '--disable-quic',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
        '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
      ],
      chromiumSandbox: true,
      env: { LANG: 'C.UTF-8', PATH: process.env.PATH },
      executablePath: shellPath,
      host: '127.0.0.1',
      proxy: { bypass: '<-loopback>', server: proxy.url },
      timeout,
    });
    signal.throwIfAborted();
    const browser = await chromium.connect(server.wsEndpoint(), {
      timeout: Math.min(5_000, timeout),
    });
    signal.throwIfAborted();
    return { browser, close, errors };
  } catch (error) {
    await close();
    throw error;
  }
}

type BrowserLauncher = typeof launchBrowser;
const slots = new Set<BrowserSlot>();
let slotsChanged = Promise.withResolvers<void>();

function notifySlots() {
  slotsChanged.resolve();
  slotsChanged = Promise.withResolvers<void>();
}

class BrowserSlot {
  readonly #controller = new AbortController();
  readonly #task: AbortSignal;
  readonly ready: Promise<RunningBrowser>;
  #closing?: Promise<void>;
  #timer?: NodeJS.Timeout;
  #launched = false;
  users = 0;

  constructor(task: AbortSignal, launch: BrowserLauncher) {
    this.#task = task;
    this.ready = this.#start(launch);
    task.addEventListener('abort', this.#stop, { once: true });
    void this.ready.catch((error: unknown) => {
      void this.close(error);
    });
  }

  get signal() {
    return this.#controller.signal;
  }

  readonly #stop = () => {
    void this.close();
  };

  async #start(launch: BrowserLauncher) {
    while (slots.size >= maxBrowsers) {
      const changed = slotsChanged.promise;
      const idle = [...slots].find(
        (slot) => !slot.users && !slot.signal.aborted,
      );
      if (idle) void idle.close();
      await untilAborted(this.signal, () => changed);
    }
    this.signal.throwIfAborted();
    slots.add(this);
    this.#timer = setTimeout(
      () => void this.close(new ToolFailure('Browser session expired')),
      browserLifetimeMs,
    ).unref();
    const runtime = await launch(this.signal);
    this.#launched = true;
    runtime.browser.once('disconnected', this.#stop);
    return runtime;
  }

  release() {
    this.users--;
    if (!this.users && !this.#launched) void this.close();
    else if (!this.users) notifySlots();
  }

  close(reason = this.#task.reason): Promise<void> {
    if (this.#closing) return this.#closing;
    this.#task.removeEventListener('abort', this.#stop);
    clearTimeout(this.#timer);
    this.#closing = this.ready
      .then(
        (runtime) => runtime.close(),
        () => {},
      )
      .catch(() => {})
      .finally(() => {
        if (slots.delete(this)) notifySlots();
      });
    this.#controller.abort(reason);
    return this.#closing;
  }
}

export class TaskBrowserSession {
  readonly #task: AbortSignal;
  readonly #controller = new AbortController();
  readonly #launch: BrowserLauncher;
  readonly timing: BrowserTiming;
  #slot?: BrowserSlot;

  constructor(
    task: AbortSignal,
    launch = launchBrowser,
    timing: BrowserTiming = defaultBrowserTiming,
  ) {
    this.timing = timing;
    this.#task = AbortSignal.any([task, this.#controller.signal]);
    this.#launch = launch;
  }

  async use<T>(
    signal: AbortSignal,
    read: (runtime: RunningBrowser, lifetime: AbortSignal) => Promise<T>,
  ) {
    signal.throwIfAborted();
    this.#task.throwIfAborted();
    if (this.#slot?.signal.aborted) {
      const closing = this.#slot;
      await untilAborted(signal, () => closing.close());
      this.#task.throwIfAborted();
      if (this.#slot === closing) this.#slot = undefined;
    }
    if (!this.#slot) this.#slot = new BrowserSlot(this.#task, this.#launch);
    const slot = this.#slot;
    slot.users++;
    const call = AbortSignal.any([signal, slot.signal]);
    try {
      const runtime = await untilAborted(call, () => slot.ready);
      return await untilAborted(call, () => read(runtime, slot.signal));
    } finally {
      slot.release();
    }
  }

  async close() {
    this.#controller.abort();
    await this.#slot?.close();
  }
}
