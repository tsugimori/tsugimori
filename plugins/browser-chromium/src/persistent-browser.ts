import type { TcpEgressProxy } from '@tsugimori/egress';
import type { BrowserSite, DisplayHandoffService } from '@tsugimori/plugin-sdk';
import type { WebRouteResolver, WebRoutesService } from '@tsugimori/plugin-sdk';
import type { BrowserContext, Page } from 'playwright-core';

import { siteFor, siteForHostname, startEgressProxy } from '@tsugimori/egress';
import {
  browserDisplaySize,
  ToolFailure,
  untilAborted,
} from '@tsugimori/plugin-sdk';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import type { BrowserEgressTab, BrowserEgressTask } from './browser-egress.ts';
import type { BrowserTiming } from './browser-timing.ts';

import { BrowserEgress, trackBrowserSecret } from './browser-egress.ts';
import {
  browserPageKind,
  withBrowserRouteFailures,
} from './browser-network.ts';
import { BrowserPopups, mainPageId } from './browser-popups.ts';
import { headedBrowserMissing, headedBrowserPath } from './browser-session.ts';
import { defaultBrowserTiming } from './browser-timing.ts';
import {
  chromiumLaunchCause,
  releaseStaleProfileLock,
} from './profile-lock.ts';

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

export const webHandoffTimeoutMs = 15 * 60_000;

const signInInterrupted =
  'The owner took over the browser during sign-in. Check the page and call again.';
const parkedTabMs = 30 * 60_000;
export const browserSubmissionTimeoutMs = 15_000;

interface HeadedBrowser {
  context: BrowserContext;
  errors: typeof import('playwright-core').errors;
  proxy?: TcpEgressProxy;
}

interface PersistentBrowserRouting {
  routes: Pick<
    WebRoutesService,
    'onRefresh' | 'route' | 'setSiteRoute' | 'siteRoute'
  >;
  sites(): readonly BrowserSite[];
}

async function launchHeadedBrowser(
  directory: string,
  display: string,
  signal: AbortSignal,
  ownerAccess: () => boolean,
  resolveRoute: WebRouteResolver,
  warn: (event: string, reason: string) => void = () => {},
): Promise<HeadedBrowser> {
  const profile = join(directory, 'profile');
  await mkdir(profile, { recursive: true, mode: 0o700 });
  const lock = await releaseStaleProfileLock(profile);
  if (lock.state === 'held')
    throw new ToolFailure(
      `The logged-in browser profile is in use by Chromium process ${lock.lock.pid} on this host. Stop that process, then try again.`,
    );
  if (lock.state === 'released')
    warn(
      'web.profile_lock_released',
      `Removed a stale Chromium profile lock of process ${lock.lock.pid} on ${lock.lock.host}.`,
    );
  const { chromium, errors } = await import('playwright-core');
  const proxy = await startEgressProxy(signal, {
    kind: browserPageKind,
    shared: true,
    resolveRoute,
  });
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
        // Without a window manager Chromium opens a small window; fill the display.
        '--window-position=0,0',
        `--window-size=${browserDisplaySize.width},${browserDisplaySize.height}`,
      ],
      chromiumSandbox: true,
      // The same browser cache as the anonymous browser, not Playwright's
      // per-user default.
      executablePath: headedBrowserPath(directory),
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
    signal.throwIfAborted();
    return { context, errors, proxy };
  } catch (error) {
    await context?.close().catch(() => {});
    proxy.close();
    signal.throwIfAborted();
    // Name Chromium's own cause; only a missing build needs setup.
    throw new ToolFailure(
      (await headedBrowserMissing(directory).catch(() => false))
        ? 'Chromium for logged-in browsing is not installed. Run tsugimori setup --yes as the gateway service user.'
        : `Headed Chromium could not start on DISPLAY=${display}: ${chromiumLaunchCause(error)}`,
      { cause: error },
    );
  }
}

interface BrowserTab {
  closing?: Promise<void>;
  current?: Page;
  egress: BrowserEgressTab;
  page?: Promise<Page>;
  popups?: BrowserPopups;
}

/** The page the agent acts on: a selected popup or the tab's own page. */
function activePage(tab: BrowserTab) {
  return tab.current && (tab.popups?.active() ?? tab.current);
}

interface TaskTab {
  active: boolean;
  browserTab: BrowserTab;
  conversation?: string;
  done?: Promise<void>;
  leaseHolder?: AbortSignal;
  redactions?: Set<string>;
  stop(): void;
}

interface ParkedTab {
  browserTab: BrowserTab;
  expiry: NodeJS.Timeout;
  redactions?: Set<string>;
}

export class PersistentBrowser {
  readonly display: string;
  readonly #directory: string;
  readonly #launch: typeof launchHeadedBrowser;
  readonly #warn?: (event: string, reason: string) => void;
  readonly #controller = new AbortController();
  readonly #egress: BrowserEgress;
  readonly #tasks = new Map<AbortSignal, TaskTab>();
  readonly #parked = new Map<string, ParkedTab>();
  readonly #leases = new Map<string, AbortSignal>();
  readonly #leaseWatches = new WeakSet<AbortSignal>();
  readonly #routing?: PersistentBrowserRouting;
  readonly timing: BrowserTiming;
  #changed = Promise.withResolvers<void>();
  #handoff?: DisplayHandoffService;
  #handoffActive = false;
  #unsubscribeOwner?: () => void;
  #owner = new AbortController();
  #proxy?: HeadedBrowser['proxy'];
  #ready?: Promise<HeadedBrowser>;

  constructor(
    directory: string,
    display: string,
    launch = launchHeadedBrowser,
    routing?: PersistentBrowserRouting,
    handoff?: DisplayHandoffService,
    timing: BrowserTiming = defaultBrowserTiming,
    warn?: (event: string, reason: string) => void,
  ) {
    this.display = display;
    this.#warn = warn;
    this.timing = timing;
    this.#directory = directory;
    this.#launch = launch;
    this.#routing = routing;
    this.#egress = new BrowserEgress(
      this.#controller.signal,
      this.#ownerAccess,
      this.routeName,
    );
    const unsubscribe = routing?.routes.onRefresh(() =>
      this.#proxy?.refreshRoutes(),
    );
    if (unsubscribe)
      this.#controller.signal.addEventListener('abort', unsubscribe, {
        once: true,
      });
    this.setHandoff(handoff);
  }

  setHandoff(handoff?: DisplayHandoffService) {
    if (this.#handoff === handoff) return;
    this.#unsubscribeOwner?.();
    this.#handoff = handoff;
    this.#unsubscribeOwner = handoff?.onOwnerChange(this.#refreshOwner);
    this.#refreshOwner();
  }

  start() {
    const signal = this.#controller.signal;
    signal.throwIfAborted();
    return (this.#ready ??= this.#launch(
      this.#directory,
      this.display,
      signal,
      this.#ownerAccess,
      this.resolveRoute,
      this.#warn,
    )
      .then(async (browser) => {
        try {
          await this.#egress.install(browser.context);
        } catch (error) {
          await browser.context.close().catch(() => {});
          throw error;
        }
        this.#proxy = browser.proxy;
        this.#proxy?.refreshRoutes();
        browser.context.once('close', () => {
          this.#proxy = undefined;
          this.#ready = undefined;
        });
        return browser;
      })
      .catch((error: unknown) => {
        this.#ready = undefined;
        throw error;
      }));
  }

  readonly routeName = (hostname: string) => {
    if (!this.#routing) return 'direct';
    const site = siteForHostname(hostname, this.#routing.sites());
    return this.#routing.routes.siteRoute(site);
  };

  readonly resolveRoute: WebRouteResolver = (hostname) =>
    this.#routing?.routes.route(this.routeName(hostname));

  setRoute(site: BrowserSite, route: string, taskId?: string) {
    return this.#routing?.routes.setSiteRoute(site, route, taskId) ?? false;
  }

  #notify() {
    this.#changed.resolve();
    this.#changed = Promise.withResolvers<void>();
  }

  readonly #ownerAccess = () => {
    this.#refreshOwner();
    return this.#owner.signal.aborted;
  };

  readonly #refreshOwner = () => {
    const active = Boolean(
      this.#handoff?.display === this.display && this.#handoff.ownerActive(),
    );
    if (active === this.#owner.signal.aborted) return;
    if (active) this.#owner.abort(new BrowserOwnerBusy());
    else this.#owner = new AbortController();
    this.#notify();
  };

  #openPage(tab: BrowserTab, context: BrowserContext) {
    let popups: BrowserPopups | undefined;
    const forget = () => {
      void popups?.dispose();
      if (tab.page === opening) {
        tab.page = undefined;
        tab.current = undefined;
        tab.egress.secrets.length = 0;
        tab.popups = undefined;
      }
    };
    const opening = context.newPage().then(async (page) => {
      popups = new BrowserPopups(page, {
        guard: (popup) => this.#egress.add(popup, tab.egress),
        hold: (popup) => this.#egress.hold(popup),
        isInternal: isInternalBrowserUrl,
        log: (entry) => tab.egress.audit?.popup?.(entry),
        ownerAccess: this.#ownerAccess,
        takeDeferredNavigation: (popup) =>
          this.#egress.takeDeferredNavigation(popup),
      });
      page.once('close', forget);
      const closeInternal = (url: string) => {
        if (isInternalBrowserUrl(url) && !this.#ownerAccess())
          void page.close().catch(() => {});
      };
      page.on('framenavigated', (frame) => closeInternal(frame.url()));
      closeInternal(page.url());
      try {
        await this.#egress.add(page, tab.egress);
      } catch (error) {
        await page.close().catch(() => {});
        throw error;
      }
      if (tab.page === opening) {
        tab.current = page;
        tab.popups = popups;
      }
      return page;
    });
    void opening.catch(forget);
    return opening;
  }

  #closePage(tab: BrowserTab) {
    if (tab.page) {
      const page = tab.page;
      const popups = tab.popups;
      tab.page = undefined;
      tab.current = undefined;
      tab.popups = undefined;
      tab.closing = page
        .then(async (page) => {
          await Promise.all([popups?.dispose(), page.close()]);
        })
        .catch(() => {})
        .finally(() => {
          tab.egress.secrets.length = 0;
        });
    }
    return tab.closing;
  }

  #taskTab(task: AbortSignal) {
    let tab = this.#tasks.get(task);
    if (!tab) {
      const stop = () => void this.closeTask(task);
      tab = {
        active: false,
        browserTab: { egress: { secrets: [], sites: () => [] } },
        stop,
      };
      this.#tasks.set(task, tab);
      task.addEventListener('abort', stop, { once: true });
    }
    return tab;
  }

  /**
   * Register a task's tab. Without a conversation, the tab neither resumes a
   * parked tab nor parks when the task ends. A tab with a `leaseHolder` takes
   * the sites that allow one task at a time on that holder's behalf, so a
   * second tab of the same task does not wait for the task's own lease.
   */
  registerTask(
    task: AbortSignal,
    conversation: string | undefined,
    redactions: Set<string>,
    audit?: BrowserEgressTask,
    leaseHolder?: AbortSignal,
  ) {
    if (task.aborted || this.#controller.signal.aborted) return;
    const tab = this.#taskTab(task);
    tab.conversation = conversation;
    tab.leaseHolder = leaseHolder;
    tab.redactions = redactions;
    tab.browserTab.egress.audit = audit;
    for (const secret of (conversation === undefined
      ? undefined
      : this.#parked.get(conversation)
    )?.redactions ?? [])
      redactions.add(secret);
  }

  #adopt(tab: TaskTab) {
    if (tab.conversation === undefined || tab.browserTab.page) return false;
    const parked = this.#parked.get(tab.conversation);
    if (!parked?.browserTab.current) return false;
    clearTimeout(parked.expiry);
    this.#parked.delete(tab.conversation);
    parked.browserTab.egress.audit = tab.browserTab.egress.audit;
    tab.browserTab = parked.browserTab;
    for (const secret of parked.redactions ?? []) tab.redactions?.add(secret);
    return true;
  }

  use<T>(
    task: AbortSignal,
    site: BrowserSite,
    signal: AbortSignal,
    read: (
      page: Page,
      errors: HeadedBrowser['errors'],
      signal: AbortSignal,
      adopted: boolean,
      checkNavigation: () => void,
    ) => Promise<T>,
    resumeSite?: (page: Page) => BrowserSite | undefined,
    sites = () => [site] as readonly BrowserSite[],
  ) {
    return this.#use(task, site, signal, read, { resumeSite, sites });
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
      checkNavigation: () => void,
      errors: HeadedBrowser['errors'],
    ) => Promise<T>,
    options?: { noRetryOnTakeover: boolean },
  ) {
    const findSite = (page: Page | undefined) => {
      if (!page) throw new CurrentBrowserTabUnavailable();
      const url = URL.parse(page.url());
      const site = url?.protocol === 'https:' && siteFor(url, sites);
      if (!site)
        throw new CurrentBrowserTabUnavailable(
          'The current tab must be on a configured HTTPS browser site',
        );
      return site;
    };
    return this.#use(
      task,
      findSite,
      signal,
      (page, errors, operation, _adopted, checkNavigation) => {
        const site = findSite(page);
        return read(
          page,
          new URL(page.url()).origin,
          site,
          operation,
          checkNavigation,
          errors,
        );
      },
      { ...options, sites: () => sites },
    );
  }

  hasTab(task: AbortSignal) {
    if (task.aborted || this.#controller.signal.aborted) return false;
    const tab = this.#tasks.get(task);
    return Boolean(
      tab?.browserTab.current ||
      (tab?.conversation !== undefined &&
        this.#parked.get(tab.conversation)?.browserTab.current),
    );
  }

  openTabCount(task: AbortSignal) {
    const tab = this.#tasks.get(task)?.browserTab;
    return tab?.current ? 1 + (tab.popups?.size ?? 0) : 0;
  }

  #popups(task: AbortSignal) {
    const tab = this.#tasks.get(task);
    if (!tab || task.aborted) throw new CurrentBrowserTabUnavailable();
    if (!tab.active) this.#adopt(tab);
    const popups = tab.browserTab.current && tab.browserTab.popups;
    if (!popups) throw new CurrentBrowserTabUnavailable();
    return popups;
  }

  /** The page the task acts on, if its tab is open. */
  activePage(task: AbortSignal) {
    const tab = this.#tasks.get(task)?.browserTab;
    return tab && activePage(tab);
  }

  /** Act on a popup, or on the tab's own page with `main`, from now on. */
  selectPage(task: AbortSignal, id: string) {
    this.#popups(task).select(id);
  }

  closePopups(task: AbortSignal, ids: readonly string[]) {
    return this.#popups(task).close(ids);
  }

  /** Count popups that open while `run` executes as opened by the agent. */
  withAgentGesture<T>(task: AbortSignal, run: () => Promise<T>) {
    const popups = this.#tasks.get(task)?.browserTab.popups;
    return popups ? popups.gesture(run) : run();
  }

  /** The open popups and the popups closed since the last call. */
  takePopupReport(task: AbortSignal) {
    const popups = this.#tasks.get(task)?.browserTab.popups;
    return {
      activePage: popups?.activeId() ?? mainPageId,
      closed: popups?.takeClosed() ?? [],
      popups: popups?.list() ?? [],
    };
  }

  async handoff(
    task: AbortSignal,
    signal: AbortSignal,
    notify: (signal: AbortSignal) => Promise<void>,
    timeoutMs = webHandoffTimeoutMs,
  ) {
    const call = AbortSignal.any([task, signal, this.#controller.signal]);
    const deadline = AbortSignal.timeout(timeoutMs);
    const wait = AbortSignal.any([call, deadline]);
    const tab = this.#tasks.get(task);
    let owner: AbortSignal | undefined;
    try {
      while (this.#handoffActive || tab?.active) {
        const changed = this.#changed.promise;
        await untilAborted(wait, () => changed);
      }
      wait.throwIfAborted();
      if (tab) this.#adopt(tab);
      const page = tab && activePage(tab.browserTab);
      if (!tab || !page) throw new CurrentBrowserTabUnavailable();
      this.#handoffActive = true;
      tab.active = true;
      try {
        this.#refreshOwner();
        owner = this.#owner.signal;
        await untilAborted(wait, () => page.bringToFront());
        await untilAborted(wait, () => notify(wait));
        for (;;) {
          wait.throwIfAborted();
          this.#refreshOwner();
          if (owner.aborted && !this.#owner.signal.aborted) break;
          const changed = this.#changed.promise;
          await untilAborted(wait, () => changed);
        }
        // A popup the owner closed returns the agent to its opener page.
        const current = activePage(tab.browserTab);
        try {
          if (current) {
            const title = await untilAborted(wait, () => current.title());
            if (activePage(tab.browserTab) === current)
              return { returned: true, url: current.url(), title };
          }
        } catch (error) {
          wait.throwIfAborted();
          if (activePage(tab.browserTab) === current) throw error;
        }
        return { returned: true, tabClosed: true };
      } finally {
        this.#handoffActive = false;
        tab.active = false;
        this.#notify();
      }
    } catch (error) {
      call.throwIfAborted();
      if (deadline.aborted)
        throw new ToolFailure(
          owner?.aborted
            ? 'The owner still has the browser after 15 minutes'
            : 'The owner did not take over within 15 minutes',
        );
      throw error;
    }
  }

  ownerTakeoverSignal() {
    this.#refreshOwner();
    return this.#owner.signal;
  }

  checkOwnerLock(signal: AbortSignal) {
    const owner = this.ownerTakeoverSignal();
    signal.throwIfAborted();
    owner.throwIfAborted();
  }

  /** Return and clear the frames removed from the task's tab since the last call. */
  takeRemovedFrames(task: AbortSignal) {
    const egress = this.#tasks.get(task)?.browserTab.egress;
    return egress?.removedFrames?.splice(0) ?? [];
  }

  trackSecret(task: AbortSignal, value: string, site: string, totp: boolean) {
    const tab = this.#tasks.get(task);
    if (value && tab) {
      tab.redactions?.add(value);
      trackBrowserSecret(tab.browserTab.egress, value, site, totp);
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
      adopted: boolean,
      checkNavigation: () => void,
    ) => Promise<T>,
    options: {
      noRetryOnTakeover?: boolean;
      resumeSite?: (page: Page) => BrowserSite | undefined;
      sites: () => readonly BrowserSite[];
    },
  ): Promise<T> {
    const call = AbortSignal.any([task, signal, this.#controller.signal]);
    call.throwIfAborted();
    if (!this.#tasks.has(task) && typeof requestedSite === 'function')
      requestedSite(undefined);
    const tab = this.#taskTab(task);
    let adopted = false;
    for (;;) {
      this.#refreshOwner();
      const owner = this.#owner.signal;
      let reading = false;
      try {
        call.throwIfAborted();
        if (owner.aborted || tab.active) {
          const changed = this.#changed.promise;
          await untilAborted(call, () => changed);
          continue;
        }
        // Check the parked page's lease before taking it out of the pool.
        const parkedTab =
          !tab.browserTab.page && tab.conversation !== undefined
            ? this.#parked.get(tab.conversation)?.browserTab
            : undefined;
        const parked = parkedTab?.current;
        const current =
          activePage(tab.browserTab) ?? (parkedTab && activePage(parkedTab));
        const site =
          typeof requestedSite === 'function'
            ? requestedSite(current)
            : ((adopted || parked) &&
                current &&
                options?.resumeSite?.(current)) ||
              requestedSite;
        const lease = site.concurrent === false ? site.match : undefined;
        const holder = lease && this.#leases.get(lease);
        const leaseHolder = tab.leaseHolder ?? task;
        if (holder && holder !== leaseHolder) {
          const changed = this.#changed.promise;
          await untilAborted(call, () => changed);
          continue;
        }
        adopted ||= this.#adopt(tab);
        const browserTab = tab.browserTab;
        browserTab.egress.sites = options.sites;
        tab.active = true;
        if (lease) {
          this.#leases.set(lease, leaseHolder);
          if (leaseHolder !== task) this.#releaseWith(leaseHolder);
        }
        const operation = AbortSignal.any([call, owner]);
        try {
          await untilAborted(operation, async () => browserTab.closing);
          const { context, errors } = await untilAborted(operation, () =>
            this.start(),
          );
          // Check the file again after an asynchronous launch or tab cleanup.
          this.#refreshOwner();
          const page = await untilAborted(operation, async () => {
            if (typeof requestedSite !== 'function') {
              if (!browserTab.page) adopted = false;
              const main = await (browserTab.page ??= this.#openPage(
                browserTab,
                context,
              ));
              return activePage(browserTab) ?? main;
            }
            const page = activePage(browserTab);
            if (!page) throw new CurrentBrowserTabUnavailable();
            return page;
          });
          this.#refreshOwner();
          const done = browserTab.popups?.use(page);
          const result = await untilAborted(operation, async () => {
            reading = true;
            const checkBlocked = this.#egress.blockedNavigationCheck(page);
            try {
              return await (this.#routing
                ? withBrowserRouteFailures(page, this.routeName, (checkRoute) =>
                    read(page, errors, operation, adopted, () => {
                      checkBlocked();
                      checkRoute();
                    }),
                  )
                : read(page, errors, operation, adopted, checkBlocked));
            } finally {
              done?.();
              checkBlocked();
            }
          });
          this.#refreshOwner();
          operation.throwIfAborted();
          return result;
        } finally {
          this.#refreshOwner();
          if (call.aborted && !task.aborted && !owner.aborted)
            void this.#closePage(browserTab);
          tab.active = false;
          this.#notify();
        }
      } catch (error) {
        this.#refreshOwner();
        if (
          owner.aborted &&
          reading &&
          options?.noRetryOnTakeover &&
          !task.aborted
        )
          throw new ToolFailure(signInInterrupted);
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

  /**
   * Release the leases a holder took through another tab once the holder
   * ends, even if it never had a tab of its own to close.
   */
  #releaseWith(holder: AbortSignal) {
    if (this.#leaseWatches.has(holder)) return;
    this.#leaseWatches.add(holder);
    holder.addEventListener(
      'abort',
      () => {
        for (const [site, current] of this.#leases)
          if (current === holder) this.#leases.delete(site);
        this.#notify();
      },
      { once: true },
    );
  }

  closeTask(task: AbortSignal) {
    const tab = this.#tasks.get(task);
    if (!tab) return;
    if (tab.done) return tab.done;
    task.removeEventListener('abort', tab.stop);
    for (const [site, holder] of this.#leases)
      if (holder === task) this.#leases.delete(site);
    const { browserTab, conversation, redactions } = tab;
    if (
      conversation !== undefined &&
      browserTab.current &&
      !this.#controller.signal.aborted
    ) {
      const previous = this.#parked.get(conversation);
      if (previous) clearTimeout(previous.expiry);
      const expiry = setTimeout(() => {
        this.#parked.delete(conversation);
        void this.#closePage(browserTab);
      }, parkedTabMs).unref();
      this.#parked.set(conversation, { browserTab, expiry, redactions });
      tab.done = Promise.resolve(
        previous && this.#closePage(previous.browserTab),
      );
    } else {
      tab.done = Promise.resolve(this.#closePage(browserTab));
    }
    this.#notify();
    return (tab.done = tab.done.finally(() => this.#tasks.delete(task)));
  }

  async close() {
    this.#unsubscribeOwner?.();
    this.#controller.abort();
    const parked = [...this.#parked.values()];
    this.#parked.clear();
    for (const { expiry } of parked) clearTimeout(expiry);
    const browser = await this.#ready?.catch(() => undefined);
    await browser?.context.close().catch(() => {});
    await Promise.all([
      ...[...this.#tasks.keys()].map((task) => this.closeTask(task)),
      ...parked.map(({ browserTab }) => this.#closePage(browserTab)),
    ]);
  }
}
