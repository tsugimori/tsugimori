import type { Socket } from 'node:net';

export interface BrowserSite {
  concurrent?: boolean;
  match: string;
  profile: string;
  route?: string;
}

export interface WebRoute {
  /** Connect to an IP address from the caller's vetted list. */
  connect(
    addresses: readonly [string, ...string[]],
    port: number,
    signal: AbortSignal,
  ): Promise<Socket>;
  name: string;
}

export type WebRouteResolver = (hostname: string) => WebRoute | undefined;

export interface WebRoutesService {
  has(name: string): boolean;
  names(): string[];
  /** Subscribe to route changes and return a function that unsubscribes. */
  onRefresh(listener: () => void): () => void;
  refresh(): void;
  /** Resolve the current route for a hostname. Undefined selects direct egress. */
  resolve: WebRouteResolver;
  route(name: string): WebRoute | undefined;
  setSiteRoute(site: BrowserSite, route: string, taskId?: string): boolean;
  siteRoute(site?: BrowserSite): string;
}
