import type { REST } from '@discordjs/rest';
import type { SessionInfo } from '@discordjs/ws';

import { WebSocketManager, WebSocketShardEvents } from '@discordjs/ws';

import { discordError } from './rest.ts';

/**
 * Gateway intents the adapter asks for: GUILDS (channels and threads),
 * GUILD_MESSAGES, DIRECT_MESSAGES and MESSAGE_CONTENT, the only privileged
 * one. Interactions need no intent.
 */
export const gatewayIntents = (1 << 0) | (1 << 9) | (1 << 12) | (1 << 15);

/** Without any gateway event for this long, the adapter opens a new connection. */
export const gatewayIdleReconnectMs = 4 * 60 * 60 * 1_000;

/** Close codes after which Discord refuses the same connection again. */
export const fatalCloseCodes: ReadonlySet<number> = new Set([
  4004, 4010, 4011, 4012, 4013, 4014,
]);

export interface GatewayDispatch {
  d: unknown;
  t: string;
}

export interface GatewayHandlers {
  /** The socket closed with this code. The connection recovers by itself unless the code is fatal. */
  closed(code: number): void;
  dispatch(event: GatewayDispatch): void;
  /** The connection could not be opened, such as when the gateway URL request failed. */
  failed(error: unknown): void;
  /** A recoverable problem worth recording. */
  warn(event: string, error: unknown): void;
}

export interface GatewayConnection {
  close(): Promise<void>;
}

/**
 * Opens one gateway connection and returns at once; events, closes and
 * failures arrive through the handlers. Resuming after a dropped socket is the
 * connection's own job.
 */
export type GatewayConnector = (options: {
  handlers: GatewayHandlers;
  intents: number;
  rest: REST;
  token: string;
}) => GatewayConnection;

export const discordGateway: GatewayConnector = ({
  handlers,
  intents,
  rest,
  token,
}) => {
  // The package's default session store is shared by the whole process, so
  // each connection keeps its own.
  const sessions = new Map<number, SessionInfo>();
  const manager = new WebSocketManager({
    token,
    intents,
    rest,
    retrieveSessionInfo: (shard) => sessions.get(shard) ?? null,
    updateSessionInfo: (shard, info) => {
      if (info) sessions.set(shard, info);
      else sessions.delete(shard);
    },
  });
  manager.on(WebSocketShardEvents.Dispatch, (payload) =>
    handlers.dispatch({ t: payload.t, d: payload.d }),
  );
  manager.on(WebSocketShardEvents.Closed, (code) => handlers.closed(code));
  manager.on(WebSocketShardEvents.Error, (error) =>
    handlers.warn('discord.gateway_error', error),
  );
  manager.on(WebSocketShardEvents.SocketError, (error) =>
    handlers.warn('discord.gateway_socket_error', error),
  );
  manager
    .connect()
    .catch((error: unknown) =>
      handlers.failed(discordError('GET /gateway/bot', error)),
    );
  return {
    async close() {
      await manager.destroy({ code: 1000, reason: 'Adapter closed' });
    },
  };
};
