import type {
  Page,
  Request,
  Response,
  Route,
  WebSocketRoute,
} from 'playwright-core';

import {
  parsePublicWebUrl,
  resolvePublicWebAddresses,
  RouteUnavailable,
  unavailableRouteHeader,
} from '@tsugimori/egress';

export const browserPageKind = 'Browser page';

export async function withBrowserRouteFailures<T>(
  page: Page,
  routeName: (hostname: string) => string,
  run: (checkRoute: () => void) => Promise<T>,
) {
  let failure: RouteUnavailable | undefined;
  const failed = (request: Request) => {
    if (request.failure()?.errorText !== 'net::ERR_TUNNEL_CONNECTION_FAILED')
      return;
    const url = URL.parse(request.url());
    const route = url && routeName(url.hostname);
    if (route && route !== 'direct') failure ??= new RouteUnavailable(route);
  };
  const response = (response: Response) => {
    if (response.status() !== 502 || !response.url().startsWith('http:'))
      return;
    const route = response.headers()[unavailableRouteHeader];
    if (route) failure ??= new RouteUnavailable(route);
  };
  const check = () => {
    if (failure) throw failure;
  };
  page.on('requestfailed', failed);
  page.on('response', response);
  try {
    return await run(check);
  } finally {
    page.off('requestfailed', failed);
    page.off('response', response);
    check();
  }
}

export async function routeBrowserRead(route: Route, signal: AbortSignal) {
  try {
    const url = parsePublicWebUrl(route.request().url(), browserPageKind);
    await resolvePublicWebAddresses(url, browserPageKind, signal);
    signal.throwIfAborted();
  } catch {
    await route.abort().catch(() => {});
    return;
  }
  await route.continue().catch(() => {});
}

export function parseBrowserSocketUrl(value: string) {
  return parsePublicWebUrl(
    value.replace(/^ws(s?):/i, 'http$1:'),
    browserPageKind,
  );
}

export async function routeBrowserSocket(
  socket: WebSocketRoute,
  signal: AbortSignal,
) {
  try {
    const url = parseBrowserSocketUrl(socket.url());
    await resolvePublicWebAddresses(url, browserPageKind, signal);
    signal.throwIfAborted();
  } catch {
    await socket.close().catch(() => {});
    return;
  }
  return socket.connectToServer();
}
