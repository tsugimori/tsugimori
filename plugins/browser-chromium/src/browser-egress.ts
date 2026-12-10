import type { BrowserSite, ToolDefinition } from '@tsugimori/plugin-sdk';
import type { BrowserEgressAudit } from '@tsugimori/plugin-sdk';
import type {
  BrowserContext,
  CDPSession,
  Frame,
  Page,
  Request,
  Route,
  WebSocketRoute,
} from 'playwright-core';

import { siteFor } from '@tsugimori/egress';
import {
  errorDetail,
  splitToolResult,
  ToolFailure,
  toolResultWithImages,
} from '@tsugimori/plugin-sdk';
import { setTimeout } from 'node:timers/promises';

import {
  parseBrowserSocketUrl,
  routeBrowserRead,
  routeBrowserSocket,
} from './browser-network.ts';

export interface BrowserEgressTask {
  audit(
    row: BrowserEgressAudit,
  ): ((update: Partial<BrowserEgressAudit>) => void) | undefined;
  /** Record an embedded frame whose traffic could not be checked. */
  frameUnchecked?(
    outcome: UncheckedFrameOutcome,
    target: string,
    reason: string,
  ): void;
  notify(host: string, site: string): void;
  /** Record a popup that opened or closed in the task's tab. */
  popup?(entry: BrowserPopupLog): void;
}

export interface BrowserPopupLog {
  /** Redacted full error detail when a step failed. */
  error?: string;
  event: 'closed' | 'opened';
  id: string;
  reason: string;
  url: string;
}

/** A popup's first navigation, refused until the popup's guards attach. */
export interface DeferredNavigation {
  method: string;
  url: string;
}

type UpdateAudit = NonNullable<ReturnType<BrowserEgressTask['audit']>>;
type MatchedSecret = { secret: BrowserSecret; tab: BrowserEgressTab };

interface BrowserSecret {
  site: string;
  totp: boolean;
  variants: string[];
}

/**
 * What happened to a frame whose traffic could not be checked: its element was
 * removed, it was navigated to about:blank, its tab was closed, or it had
 * already detached on its own.
 */
export type UncheckedFrameOutcome =
  'removed' | 'blanked' | 'tab_closed' | 'detached';

export interface BrowserEgressTab {
  audit?: BrowserEgressTask;
  /** Redacted origins of removed frames that the next tool result reports. */
  removedFrames?: string[];
  secrets: BrowserSecret[];
  sites(): readonly BrowserSite[];
}

// How long a refused popup navigation waits for its popup to be reported.
const deferredNavigationMs = 60_000;

// Playwright's only signal that a frame shares its parent's renderer, and so
// its requests already pause in the page's Fetch session.
const inProcessFrameError =
  "This frame does not have a separate CDP session, it is a part of the parent frame's session";

// Chromium briefly keeps a new popup's target on a frame that is not yet its
// active page, and refuses the navigation history until the swap ends.
const inactivePageError = 'Not attached to an active page';
const inactivePageRetryMs = 25;
const inactivePageWaitMs = 2_000;

export function isInProcessFrame(error: unknown) {
  return error instanceof Error && error.message.includes(inProcessFrameError);
}

function frameOrigin(address: string) {
  const url = URL.parse(address);
  if (!url) return 'unknown';
  return url.origin === 'null' ? url.protocol : url.origin;
}

function frameTarget(address: string) {
  const url = URL.parse(address);
  if (!url) return 'unknown';
  return url.protocol === 'https:' || url.protocol === 'http:'
    ? url.host + url.pathname
    : url.protocol;
}

export function removedFrameNote(locale: 'en' | 'zh-TW', origin: string) {
  return locale === 'zh-TW'
    ? `已移除一個內嵌框架，因為無法檢查它的網路流量：${origin}`
    : `An embedded frame was removed because its network traffic could not be checked: ${origin}`;
}

/** Add notes about removed frames to the next result of a browser tool. */
export function withRemovedFrameNotes(
  tool: ToolDefinition,
  takeRemovedFrames: () => readonly string[] | undefined,
  locale: () => 'en' | 'zh-TW',
): ToolDefinition {
  return {
    ...tool,
    async run(args, ctx) {
      const notes = () =>
        [...new Set(takeRemovedFrames())].map((origin) =>
          removedFrameNote(locale(), origin),
        );
      let value;
      try {
        value = await tool.run(args, ctx);
      } catch (error) {
        // A failed removal closes the tab, which usually fails this call.
        const pending = notes();
        if (!pending.length) throw error;
        const message = error instanceof Error ? error.message : String(error);
        throw new ToolFailure([message, ...pending].join('\n'), {
          cause: error,
        });
      }
      const pending = notes();
      if (!pending.length) return value;
      const { images, result } = splitToolResult(value);
      const noted =
        result && typeof result === 'object' && !Array.isArray(result)
          ? { ...result, notes: pending }
          : { result, notes: pending };
      return images.length ? toolResultWithImages(noted, images) : noted;
    },
  };
}

export function browserSecretVariants(value: string) {
  const uri = encodeURIComponent(value.toWellFormed());
  const form = new URLSearchParams({ value }).toString().slice(6);
  const encoded = Buffer.from(value);
  const base64 = encoded.toString('base64');
  const lowerHex = (text: string) =>
    text.replace(/%[a-f\d]{2}/gi, (escape) => escape.toLowerCase());
  return new Set([
    value,
    uri,
    lowerHex(uri),
    form,
    lowerHex(form),
    form.replaceAll('+', '%20'),
    JSON.stringify(value).slice(1, -1),
    base64,
    base64.replace(/=+$/u, ''),
    encoded.toString('base64url'),
  ]);
}

export function trackBrowserSecret(
  tab: BrowserEgressTab,
  value: string,
  site: string,
  totp: boolean,
) {
  const variants = [...browserSecretVariants(value)];
  if (
    !tab.secrets.some(
      (secret) =>
        secret.variants[0] === value &&
        secret.site === site &&
        secret.totp === totp,
    )
  )
    tab.secrets.push({ site, totp, variants });
}

function requestPage(request: Request) {
  try {
    return request.frame().page();
  } catch {
    // A request can arrive before Chromium has associated it with a frame.
  }
}

function requestOrigin(request: Request) {
  const { origin, referer } = request.headers();
  return publicOrigin(origin) ?? publicOrigin(referer);
}

function publicOrigin(value: string | undefined) {
  const url = value && URL.parse(value);
  if (url && (url.protocol === 'https:' || url.protocol === 'http:'))
    return url;
}

function redactMetadata(value: string, secrets: readonly BrowserSecret[]) {
  for (const variant of secrets
    .flatMap((secret) => secret.variants)
    .sort((a, b) => b.length - a.length))
    if (variant) value = value.replaceAll(variant, '[redacted]');
  return value;
}

export class BrowserEgress {
  readonly #pages = new Map<Page, BrowserEgressTab>();
  readonly #socketUpdates = new WeakMap<
    Page,
    Map<string, (UpdateAudit | undefined)[]>
  >();
  readonly #blockedRequests = new WeakMap<Page, Map<string, number>>();
  readonly #blockedNavigations = new WeakMap<Page, { hostname?: string }>();
  readonly #requests = new WeakMap<Request, UpdateAudit>();
  readonly #held = new WeakMap<Page, Promise<boolean>>();
  readonly #deferred = new Map<string, DeferredNavigation & { at: number }>();
  readonly #signal: AbortSignal;
  readonly #ownerAccess: () => boolean;
  readonly #routeName: (hostname: string) => string;

  constructor(
    signal: AbortSignal,
    ownerAccess: () => boolean,
    routeName: (hostname: string) => string = () => 'direct',
  ) {
    this.#signal = signal;
    this.#ownerAccess = ownerAccess;
    this.#routeName = routeName;
  }

  async install(context: BrowserContext) {
    await context.route('**/*', this.#route);
    await context.routeWebSocket('**/*', (socket) => this.#socket(socket));
    context.on('request', (request) => {
      if (request.redirectedFrom()) this.#auditRedirect(request);
    });
    context.on('requestfinished', (request) => {
      const update = this.#requests.get(request);
      if (!update) return;
      void Promise.all([request.response(), request.sizes()]).then(
        ([response, sizes]) =>
          update({
            status: response?.status() ?? null,
            responseBytes: sizes.responseBodySize,
          }),
        () => {},
      );
    });
    context.on('response', (response) =>
      this.#requests.get(response.request())?.({ status: response.status() }),
    );
  }

  async add(page: Page, tab: BrowserEgressTab) {
    this.#pages.set(page, tab);
    page.once('close', () => this.#pages.delete(page));
    await page.routeWebSocket('**/*', (socket) => this.#socket(socket, page));
    const session = await page.context().newCDPSession(page);
    const { frameTree } = await session.send('Page.getFrameTree');
    await this.#intercept(session, page, frameTree.frame.id);
    await this.#socketResponses(session, page);
    const attached = new WeakSet<Frame>();
    page.on('framenavigated', (frame) => {
      if (!frame.parentFrame() || attached.has(frame)) return;
      // Out-of-process frames have a separate Fetch session. In-process frames
      // have none, and their requests already pause in the page session.
      let claimed = false;
      void page
        .context()
        .newCDPSession(frame)
        .then(async (session) => {
          if (attached.has(frame)) return void session.detach().catch(() => {});
          attached.add(frame);
          claimed = true;
          try {
            await this.#intercept(session, page);
          } catch (error) {
            void session.detach().catch(() => {});
            throw error;
          }
        })
        .catch(async (error: unknown) => {
          // Another attach for this frame already succeeded or failed.
          if (isInProcessFrame(error) || (!claimed && attached.has(frame)))
            return;
          attached.add(frame);
          await this.#removeFrame(page, frame, error);
        })
        .catch(() => {});
    });
    page.on('framedetached', (frame) => attached.delete(frame));
  }

  /**
   * Hold the page's requests until the returned function is called: `true`
   * lets them continue through the guards and `false` aborts them.
   */
  hold(page: Page) {
    const { promise, resolve } = Promise.withResolvers<boolean>();
    this.#held.set(page, promise);
    return (guarded: boolean) => {
      if (this.#held.get(page) === promise) this.#held.delete(page);
      resolve(guarded);
    };
  }

  /**
   * Return and clear the popup's first navigation, refused before the popup
   * existed. Chromium keeps the refused address as the error page's entry.
   */
  async takeDeferredNavigation(
    page: Page,
  ): Promise<DeferredNavigation | undefined> {
    if (!this.#deferred.size) return;
    const session = await page.context().newCDPSession(page);
    try {
      const { currentIndex, entries } = await this.#navigationHistory(
        page,
        session,
      );
      const url = entries[currentIndex]?.url;
      const deferred = url === undefined ? undefined : this.#deferred.get(url);
      if (!deferred) return;
      this.#deferred.delete(url!);
      return { method: deferred.method, url: deferred.url };
    } finally {
      void session.detach().catch(() => {});
    }
  }

  async #navigationHistory(page: Page, session: CDPSession) {
    const deadline = Date.now() + inactivePageWaitMs;
    for (;;)
      try {
        return await session.send('Page.getNavigationHistory');
      } catch (error) {
        if (
          !(error instanceof Error) ||
          !error.message.includes(inactivePageError) ||
          page.isClosed() ||
          Date.now() >= deadline
        )
          throw error;
        await setTimeout(inactivePageRetryMs, undefined, {
          signal: this.#signal,
        });
      }
  }

  // Playwright reports a popup only after its first navigation commits, so
  // that request cannot wait for the popup's guards. It is the only navigation
  // without a page: refuse it and remember it, so the popup can repeat it
  // once its guards are attached.
  #deferPopupNavigation(request: Request) {
    if (this.#ownerAccess() || !request.isNavigationRequest()) return false;
    const now = Date.now();
    for (const [url, { at }] of this.#deferred)
      if (at < now - deferredNavigationMs) this.#deferred.delete(url);
    this.#deferred.set(request.url(), {
      at: now,
      method: request.method(),
      url: request.url(),
    });
    return true;
  }

  // Fail closed for a frame whose traffic cannot be checked: remove it from
  // its parent, or navigate it to about:blank, so the rest of the page keeps
  // working. Close the tab only when both fail.
  async #removeFrame(page: Page, frame: Frame, error: unknown) {
    if (page.isClosed()) return;
    const tab = this.#pages.get(page);
    const address = frame.url();
    // Redact before a failed removal closes the tab and drops its secrets.
    const origin = this.#redact(frameOrigin(address));
    const target = this.#redact(frameTarget(address));
    const hostname = URL.parse(address)?.hostname ?? '';
    const pageOrigin = publicOrigin(page.url());
    const redactedPageOrigin = pageOrigin
      ? this.#redact(pageOrigin.origin)
      : null;
    const errors = [`attach: ${errorDetail(error)}`];
    const outcome = await this.#stopFrame(page, frame, errors);
    const reason = this.#redact(errors.join('\n'));
    if (!tab) return;
    tab.audit?.frameUnchecked?.(outcome, target, reason);
    if (outcome === 'detached') return;
    // Show the frame in the task's request audit next to blocked requests.
    tab.audit?.audit({
      destination: target,
      flag: 'red',
      method: 'FRAME',
      origin: redactedPageOrigin,
      responseBytes: null,
      route: this.#routeName(hostname),
      status: null,
    });
    (tab.removedFrames ??= []).push(origin);
  }

  async #stopFrame(
    page: Page,
    frame: Frame,
    errors: string[],
  ): Promise<UncheckedFrameOutcome> {
    const steps: [UncheckedFrameOutcome, () => Promise<unknown>][] = [
      [
        'removed',
        async () => {
          const element = await frame.frameElement();
          try {
            await element.evaluate((node) => (node as Element).remove());
          } finally {
            void element.dispose().catch(() => {});
          }
        },
      ],
      [
        'blanked',
        () =>
          frame.goto('about:blank', { timeout: 5_000, waitUntil: 'commit' }),
      ],
      ['tab_closed', () => page.close()],
    ];
    for (const [outcome, step] of steps) {
      if (frame.isDetached()) return 'detached';
      try {
        await step();
        return outcome;
      } catch (error) {
        errors.push(`${outcome}: ${errorDetail(error)}`);
      }
    }
    return frame.isDetached() ? 'detached' : 'tab_closed';
  }

  blockedNavigationCheck(page: Page) {
    const blocked: { hostname?: string } = {};
    this.#blockedNavigations.set(page, blocked);
    return () => {
      if (blocked.hostname)
        throw new ToolFailure(
          `Navigation to ${blocked.hostname} was blocked in the logged-in browser. To continue, use web.request_site to ask the owner to allow it.`,
        );
    };
  }

  #refuseNavigation(page: Page, url: URL, tab: BrowserEgressTab) {
    if (siteFor(url, tab.sites())) return false;
    const blocked = this.#blockedNavigations.get(page);
    if (blocked) blocked.hostname ??= this.#redact(url.hostname);
    return true;
  }

  async #intercept(session: CDPSession, page: Page, mainFrameId?: string) {
    // Playwright routes only the initial request. Inspect every Chromium pause
    // because cross-origin redirects can start a new interception chain.
    session.on('Fetch.requestPaused', (event) => {
      void (async () => {
        if (!this.#ownerAccess()) {
          const {
            method,
            postData,
            postDataEntries,
            url: address,
          } = event.request;
          const url = publicOrigin(address);
          const tab = this.#pages.get(page);
          const payload = postDataEntries?.length
            ? Buffer.concat(
                postDataEntries.map(({ bytes }) =>
                  Buffer.from(bytes ?? '', 'base64'),
                ),
              ).toString()
            : postData;
          const blocked = url && this.#match(url, address, payload, page);
          const refused =
            url &&
            tab &&
            event.resourceType === 'Document' &&
            event.frameId === mainFrameId &&
            this.#refuseNavigation(page, url, tab);
          if (url && (blocked || refused)) {
            if (blocked || (method !== 'GET' && method !== 'HEAD')) {
              this.#rememberBlocked(page, method, address);
              this.#audit(url, method, page, blocked);
            }
            await session.send('Fetch.failRequest', {
              errorReason: 'BlockedByClient',
              requestId: event.requestId,
            });
            return;
          }
        }
        await session.send('Fetch.continueRequest', {
          requestId: event.requestId,
        });
      })().catch(() => {});
    });
    await session.send('Fetch.enable', {
      patterns: [{ urlPattern: '*', requestStage: 'Request' }],
    });
  }

  async #socketResponses(session: CDPSession, page: Page) {
    const connected = new Map<string, UpdateAudit>();
    session.on('Network.webSocketCreated', ({ requestId, url }) => {
      const sockets = this.#socketUpdates.get(page);
      const pending = sockets?.get(url);
      const update = pending?.shift();
      if (!pending?.length) sockets?.delete(url);
      if (update) connected.set(requestId, update);
    });
    session.on(
      'Network.webSocketHandshakeResponseReceived',
      ({ requestId, response }) => {
        connected.get(requestId)?.({
          responseBytes: 0,
          status: response.status,
        });
        connected.delete(requestId);
      },
    );
    session.on('Network.webSocketClosed', ({ requestId }) =>
      connected.delete(requestId),
    );
    await session.send('Network.enable');
  }

  #source(page?: Page, secretTab?: BrowserEgressTab, originHint?: URL) {
    const tab = (page && this.#pages.get(page)) ?? secretTab;
    if (tab)
      return { tab, origin: publicOrigin(page?.url()) ?? this.#tabOrigin(tab) };
    const origin = publicOrigin(page?.url()) ?? originHint;
    // Popups and workers can request a URL before Playwright exposes a frame.
    // Use the request's origin to attribute it when it identifies a single tab.
    const candidates = [...this.#pages].filter(
      ([page]) => !origin || publicOrigin(page.url())?.origin === origin.origin,
    );
    if (candidates.length === 1) {
      const [page, tab] = candidates[0]!;
      return { origin: origin ?? publicOrigin(page.url()), tab };
    }
    return {};
  }

  #tabOrigin(tab: BrowserEgressTab) {
    for (const [page, candidate] of this.#pages)
      if (tab === candidate) return publicOrigin(page.url());
  }

  #match(
    url: URL,
    address: string,
    payload?: string,
    page?: Page,
  ): MatchedSecret | undefined {
    if (this.#ownerAccess()) return;
    const source = page && this.#pages.get(page);
    for (const tab of source ? [source] : this.#pages.values()) {
      const site = siteFor(url, tab.sites())?.match;
      for (const secret of tab.secrets) {
        if (
          secret.site === site ||
          (!secret.totp && [...secret.variants[0]!].length < 6)
        )
          continue;
        if (
          secret.variants.some(
            (value) =>
              value &&
              ((!secret.totp && address.includes(value)) ||
                payload?.includes(value)),
          )
        )
          return { secret, tab };
      }
    }
  }

  #redact(value: string) {
    const secrets = [...this.#pages.values()].flatMap((tab) => tab.secrets);
    return redactMetadata(value, secrets);
  }

  #notify(audit: BrowserEgressTask, url: URL, blocked: MatchedSecret) {
    audit.notify(this.#redact(url.host), this.#redact(blocked.secret.site));
  }

  #audit(
    url: URL,
    method: string,
    page?: Page,
    blocked?: MatchedSecret,
    originHint?: URL,
  ) {
    const { origin, tab } = this.#source(page, blocked?.tab, originHint);
    const audit = tab?.audit ?? blocked?.tab.audit;
    if (!audit) return;
    const sites = tab?.sites() ?? [];
    const update = audit.audit({
      destination: this.#redact(url.host + url.pathname),
      flag: blocked
        ? 'red'
        : siteFor(url, sites) || origin?.host === url.host
          ? 'none'
          : 'yellow',
      method,
      origin: origin ? this.#redact(origin.origin) : null,
      responseBytes: blocked ? 0 : null,
      route: this.#routeName(url.hostname),
      status: null,
    });
    if (blocked) this.#notify(audit, url, blocked);
    return { audit, update };
  }

  #rememberBlocked(page: Page, method: string, address: string) {
    const blocked =
      this.#blockedRequests.get(page) ?? new Map<string, number>();
    this.#blockedRequests.set(page, blocked);
    const now = Date.now();
    for (const [key, expires] of blocked)
      if (expires < now) blocked.delete(key);
    blocked.set(JSON.stringify([method, address]), now + 1_000);
  }

  #wasBlocked(page: Page | undefined, method: string, address: string) {
    const blocked = page && this.#blockedRequests.get(page);
    const key = JSON.stringify([method, address]);
    const expires = blocked?.get(key);
    if (expires === undefined) return false;
    blocked?.delete(key);
    return expires >= Date.now();
  }

  #auditRedirect(request: Request) {
    const method = request.method();
    const url = publicOrigin(request.url());
    if (!url || method === 'GET' || method === 'HEAD') return;
    const page = requestPage(request);
    if (this.#wasBlocked(page, method, request.url())) return;
    const update = this.#audit(
      url,
      method,
      page,
      undefined,
      requestOrigin(request),
    )?.update;
    if (update) this.#requests.set(request, update);
  }

  readonly #route = async (route: Route) => {
    const request = route.request();
    const page = requestPage(request);
    if (!page && this.#deferPopupNavigation(request))
      return route.abort('blockedbyclient').catch(() => {});
    const held = page && this.#held.get(page);
    if (held && !(await held)) return route.abort().catch(() => {});
    const url = publicOrigin(request.url());
    if (!url) return routeBrowserRead(route, this.#signal);
    const method = request.method();
    const blocked = this.#match(
      url,
      request.url(),
      request.postDataBuffer()?.toString(),
      page,
    );
    const tab = page && this.#pages.get(page);
    const refused =
      !this.#ownerAccess() &&
      page &&
      tab &&
      request.isNavigationRequest() &&
      request.frame() === page.mainFrame() &&
      this.#refuseNavigation(page, url, tab);
    const denied = blocked || refused;
    if (
      (blocked || (method !== 'GET' && method !== 'HEAD')) &&
      !(denied && this.#wasBlocked(page, method, request.url()))
    ) {
      const update = this.#audit(
        url,
        method,
        page,
        blocked,
        requestOrigin(request),
      )?.update;
      if (update && !denied) this.#requests.set(request, update);
    }
    if (denied) return route.abort().catch(() => {});
    return this.#ownerAccess()
      ? route.continue().catch(() => {})
      : routeBrowserRead(route, this.#signal);
  };

  async #socket(socket: WebSocketRoute, page?: Page) {
    let url: URL;
    try {
      url = parseBrowserSocketUrl(socket.url());
    } catch {
      return socket.close().catch(() => {});
    }
    const blocked = this.#match(url, socket.url(), undefined, page);
    const row = this.#audit(url, 'WS', page, blocked);
    if (blocked) return socket.close().catch(() => {});
    const server = await routeBrowserSocket(socket, this.#signal);
    if (!server) return;
    if (page) {
      const sockets = this.#socketUpdates.get(page) ?? new Map();
      this.#socketUpdates.set(page, sockets);
      const pending = sockets.get(socket.url()) ?? [];
      pending.push(row?.update);
      sockets.set(socket.url(), pending);
    }
    let closed = false;
    socket.onMessage((frame) => {
      if (closed) return;
      const blocked = this.#match(url, socket.url(), frame.toString(), page);
      if (!blocked) return server.send(frame);
      closed = true;
      void socket.close().catch(() => {});
      void server.close().catch(() => {});
      const audit =
        this.#source(page, blocked.tab).tab?.audit ?? blocked.tab.audit;
      if (audit && audit === row?.audit) {
        row.update?.({ flag: 'red' });
        this.#notify(audit, url, blocked);
      } else {
        this.#audit(url, 'WS', page, blocked);
      }
    });
  }
}
