import type { BrowserSite } from '@tsugimori/config';
import type { BrowserContext, Page, Request } from 'playwright-core';

import { ToolFailure } from '@tsugimori/plugin-sdk';
import { lstatSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import type { CredentialSubmission } from './browser-network.ts';

import { untilAborted } from './abort.ts';
import { routeBrowserRead, startBrowserProxy } from './browser-network.ts';

export function browserSiteFor(url: URL, sites: readonly BrowserSite[]) {
  const hostname = url.hostname.replace(/\.$/u, '');
  let match: BrowserSite | undefined;
  for (const site of sites) {
    if (
      (!match || site.match.length > match.match.length) &&
      (hostname === site.match || hostname.endsWith(`.${site.match}`))
    )
      match = site;
  }
  return match;
}

export function isInternalBrowserUrl(url: string) {
  return /^(?:chrome-extension|chrome|devtools):/iu.test(url);
}

export class CurrentBrowserTabUnavailable extends ToolFailure {
  constructor(message = 'Open a persistent browser tab with web.browse first') {
    super(message);
  }
}

export class BrowserOwnerBusy extends ToolFailure {
  constructor() {
    super(
      'Browser is in use by the owner. Try again after the owner disconnects.',
    );
  }
}

interface HeadedBrowser {
  context: BrowserContext;
  errors: typeof import('playwright-core').errors;
}

async function launchHeadedBrowser(
  directory: string,
  display: string,
  signal: AbortSignal,
  ownerAccess: () => boolean,
  credentialSubmission: (request: Request) => CredentialSubmission | undefined,
): Promise<HeadedBrowser> {
  const profile = join(directory, 'profile');
  await mkdir(profile, { recursive: true, mode: 0o700 });
  const { chromium, errors } = await import('playwright-core');
  const proxy = await startBrowserProxy(signal, ownerAccess);
  let context: BrowserContext | undefined;
  try {
    signal.throwIfAborted();
    context = await chromium.launchPersistentContext(profile, {
      // Chrome Web Store installs download a CRX. Only the owner may download.
      acceptDownloads: true,
      args: [
        '--disable-blink-features=AutomationControlled',
        '--disable-quic',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
        '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
      ],
      chromiumSandbox: true,
      env: {
        DISPLAY: display,
        HOME: process.env.HOME,
        LANG: 'zh_TW.UTF-8',
        PATH: process.env.PATH,
        XAUTHORITY: process.env.XAUTHORITY,
      },
      headless: false,
      ignoreDefaultArgs: [
        '--disable-extensions',
        '--disable-popup-blocking',
        '--enable-automation',
      ],
      locale: 'zh-TW',
      timezoneId: 'Asia/Taipei',
      proxy: { bypass: '<-loopback>', server: proxy.url },
      serviceWorkers: 'block',
      timeout: 8_000,
      viewport: null,
    });
    context.once('close', proxy.close);
    const guardDownloads = (page: Page) =>
      page.on('download', (download) => {
        if (!ownerAccess()) void download.cancel().catch(() => {});
      });
    context.pages().forEach(guardDownloads);
    context.on('page', guardDownloads);
    await context.route('**/*', (route) =>
      ownerAccess()
        ? route.continue().catch(() => {})
        : routeBrowserRead(
            route,
            signal,
            credentialSubmission(route.request()),
          ),
    );
    await context.routeWebSocket('**/*', (socket) => {
      if (ownerAccess()) socket.connectToServer();
      else void socket.close().catch(() => {});
    });
    signal.throwIfAborted();
    return { context, errors };
  } catch {
    await context?.close().catch(() => {});
    proxy.close();
    signal.throwIfAborted();
    throw new ToolFailure(
      `Headed Chromium could not start on DISPLAY=${display}. Check the X display and install Chromium for the gateway service user.`,
    );
  }
}

interface TaskTab {
  active: boolean;
  closing?: Promise<void>;
  current?: Page;
  done?: Promise<void>;
  page?: Promise<Page>;
  stop(): void;
}

export class PersistentBrowser {
  readonly display: string;
  readonly #directory: string;
  readonly #launch: typeof launchHeadedBrowser;
  readonly #controller = new AbortController();
  readonly #lockFile: string;
  readonly #lockWatcher: NodeJS.Timeout;
  readonly #submissions = new WeakMap<Page, CredentialSubmission>();
  readonly #pages = new Set<Promise<Page>>();
  readonly #tasks = new Map<AbortSignal, TaskTab>();
  readonly #leases = new Map<string, AbortSignal>();
  #changed = Promise.withResolvers<void>();
  #owner = new AbortController();
  #ready?: Promise<HeadedBrowser>;

  constructor(
    directory: string,
    display: string,
    launch = launchHeadedBrowser,
  ) {
    this.display = display;
    this.#directory = directory;
    this.#launch = launch;
    this.#lockFile = join(directory, 'owner.lock');
    // Read the current lock state even if the file was created and removed
    // between checks and a caller observed it in the meantime.
    this.#lockWatcher = setInterval(this.#refreshOwner, 100).unref();
    this.#refreshOwner();
  }

  start() {
    const signal = this.#controller.signal;
    signal.throwIfAborted();
    return (this.#ready ??= this.#launch(
      this.#directory,
      this.display,
      signal,
      () => this.#owner.signal.aborted && !this.#pages.size,
      (request) => {
        if (request.method() !== 'POST') return;
        this.#refreshOwner();
        try {
          const frame = request.frame();
          const submission = this.#submissions.get(frame.page());
          if (
            submission &&
            !submission.signal.aborted &&
            URL.parse(frame.url())?.origin === submission.origin
          )
            return submission;
        } catch {
          // Initial popup and service worker requests have no agent frame.
        }
      },
    ).then(
      (browser) => {
        browser.context.once('close', () => {
          this.#ready = undefined;
        });
        return browser;
      },
      (error: unknown) => {
        this.#ready = undefined;
        throw error;
      },
    ));
  }

  #notify() {
    this.#changed.resolve();
    this.#changed = Promise.withResolvers<void>();
  }

  readonly #refreshOwner = () => {
    let locked = true;
    try {
      locked = Boolean(lstatSync(this.#lockFile, { throwIfNoEntry: false }));
    } catch {
      // A lock we cannot inspect is also unavailable for agent use.
    }
    if (locked === this.#owner.signal.aborted) return;
    if (locked) {
      this.#owner.abort(new BrowserOwnerBusy());
      for (const tab of this.#tasks.values()) void this.#closePage(tab);
    } else this.#owner = new AbortController();
    this.#notify();
  };

  #openPage(tab: TaskTab, context: BrowserContext) {
    const forget = () => {
      if (tab.page === opening) {
        tab.page = undefined;
        tab.current = undefined;
      }
      this.#pages.delete(opening);
    };
    const opening = context.newPage().then((page) => {
      if (tab.page === opening) tab.current = page;
      page.once('close', forget);
      page.on('popup', (popup) => void popup.close().catch(() => {}));
      const closeInternal = (url: string) => {
        if (isInternalBrowserUrl(url)) void page.close().catch(() => {});
      };
      page.on('framenavigated', (frame) => closeInternal(frame.url()));
      closeInternal(page.url());
      return page;
    });
    this.#pages.add(opening);
    void opening.catch(forget);
    return opening;
  }

  #closePage(tab: TaskTab) {
    if (tab.page) {
      const page = tab.page;
      tab.page = undefined;
      tab.current = undefined;
      tab.closing = page.then((page) => page.close()).catch(() => {});
    }
    return tab.closing;
  }

  use<T>(
    task: AbortSignal,
    site: BrowserSite,
    signal: AbortSignal,
    read: (
      page: Page,
      errors: HeadedBrowser['errors'],
      signal: AbortSignal,
    ) => Promise<T>,
  ) {
    return this.#use(task, site, signal, read);
  }

  useCurrent<T>(
    task: AbortSignal,
    sites: readonly BrowserSite[],
    signal: AbortSignal,
    read: (
      page: Page,
      origin: string,
      site: BrowserSite,
      operation: AbortSignal,
    ) => Promise<T>,
  ) {
    const findSite = (page: Page | undefined) => {
      if (!page) throw new CurrentBrowserTabUnavailable();
      const url = URL.parse(page.url());
      const site = url?.protocol === 'https:' && browserSiteFor(url, sites);
      if (!site)
        throw new CurrentBrowserTabUnavailable(
          'The current tab must be on a configured HTTPS browser site',
        );
      return site;
    };
    return this.#use(task, findSite, signal, (page, _errors, operation) => {
      const site = findSite(page);
      return read(page, new URL(page.url()).origin, site, operation);
    });
  }

  async submitCredentials<T>(
    page: Page,
    origin: string,
    signal: AbortSignal,
    submit: () => Promise<T>,
  ) {
    this.#refreshOwner();
    signal.throwIfAborted();
    this.#submissions.set(page, { origin, signal });
    try {
      return await submit();
    } finally {
      this.#submissions.delete(page);
    }
  }

  async #use<T>(
    task: AbortSignal,
    requestedSite: BrowserSite | ((page: Page | undefined) => BrowserSite),
    signal: AbortSignal,
    read: (
      page: Page,
      errors: HeadedBrowser['errors'],
      signal: AbortSignal,
    ) => Promise<T>,
  ): Promise<T> {
    const call = AbortSignal.any([task, signal, this.#controller.signal]);
    call.throwIfAborted();
    let tab = this.#tasks.get(task);
    if (!tab) {
      if (typeof requestedSite === 'function') requestedSite(undefined);
      const stop = () => void this.closeTask(task);
      tab = { active: false, stop };
      this.#tasks.set(task, tab);
      task.addEventListener('abort', stop, { once: true });
    }
    for (;;) {
      this.#refreshOwner();
      const owner = this.#owner.signal;
      try {
        call.throwIfAborted();
        if (owner.aborted || tab.active) {
          const changed = this.#changed.promise;
          await untilAborted(call, () => changed);
          continue;
        }
        const site =
          typeof requestedSite === 'function'
            ? requestedSite(tab.current)
            : requestedSite;
        const lease = site.concurrent === false ? site.match : undefined;
        const holder = lease && this.#leases.get(lease);
        if (holder && holder !== task) {
          const changed = this.#changed.promise;
          await untilAborted(call, () => changed);
          continue;
        }
        tab.active = true;
        if (lease) this.#leases.set(lease, task);
        const operation = AbortSignal.any([call, owner]);
        try {
          await untilAborted(operation, async () => tab.closing);
          const { context, errors } = await untilAborted(operation, () =>
            this.start(),
          );
          // Check the file again after an asynchronous launch or tab cleanup.
          this.#refreshOwner();
          const page = await untilAborted(operation, async () => {
            if (typeof requestedSite === 'function') {
              if (!tab.current) throw new CurrentBrowserTabUnavailable();
              return tab.current;
            }
            return (tab.page ??= this.#openPage(tab, context));
          });
          this.#refreshOwner();
          return await untilAborted(operation, () =>
            read(page, errors, operation),
          );
        } finally {
          if (operation.aborted) void this.#closePage(tab);
          tab.active = false;
          this.#notify();
        }
      } catch (error) {
        if (owner.aborted && !call.aborted) continue;
        if (
          this.#owner.signal.aborted &&
          signal.aborted &&
          !task.aborted &&
          !this.#controller.signal.aborted
        )
          throw new BrowserOwnerBusy();
        throw error;
      }
    }
  }

  closeTask(task: AbortSignal) {
    const tab = this.#tasks.get(task);
    if (!tab) return;
    task.removeEventListener('abort', tab.stop);
    return (tab.done ??= Promise.resolve(this.#closePage(tab)).then(() => {
      this.#tasks.delete(task);
      for (const [site, holder] of this.#leases)
        if (holder === task) this.#leases.delete(site);
      this.#notify();
    }));
  }

  async close() {
    clearInterval(this.#lockWatcher);
    this.#controller.abort();
    const browser = await this.#ready?.catch(() => undefined);
    await browser?.context.close().catch(() => {});
    await Promise.all(
      [...this.#tasks.keys()].map((task) => this.closeTask(task)),
    );
  }
}
