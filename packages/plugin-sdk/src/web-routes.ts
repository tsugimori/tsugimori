import type { Socket } from 'node:net';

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
  /** Subscribe to route changes and return a function that unsubscribes. */
  onRefresh(listener: () => void): () => void;
  /** Resolve the current route for a hostname. Undefined selects direct egress. */
  resolve: WebRouteResolver;
}
