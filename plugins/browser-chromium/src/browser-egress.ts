import type { BrowserSite } from '@tsugimori/plugin-sdk';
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
import { ToolFailure } from '@tsugimori/plugin-sdk';

import {
  parseBrowserSocketUrl,
  routeBrowserRead,
  routeBrowserSocket,
} from './browser-network.ts';

export interface BrowserEgressTask {
  audit(
    row: BrowserEgressAudit,
  ): ((update: Partial<BrowserEgressAudit>) => void) | undefined;
  notify(host: string, site: string): void;
}

type UpdateAudit = NonNullable<ReturnType<BrowserEgressTask['audit']>>;
type MatchedSecret = { secret: BrowserSecret; tab: BrowserEgressTab };

interface BrowserSecret {
  site: string;
  totp: boolean;
  variants: string[];
}

export interface BrowserEgressTab {
  audit?: BrowserEgressTask;
  secrets: BrowserSecret[];
  sites(): readonly BrowserSite[];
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
      // Out-of-process frames have a separate Fetch session.
      void page
        .context()
        .newCDPSession(frame)
        .then(async (session) => {
          if (attached.has(frame)) return session.detach();
          attached.add(frame);
          await this.#intercept(session, page);
        })
        .catch(() => {});
    });
    page.on('framedetached', (frame) => attached.delete(frame));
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
