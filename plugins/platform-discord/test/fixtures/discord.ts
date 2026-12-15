import type {
  AdapterContext,
  PlatformInboundEvent,
} from '@tsugimori/plugin-sdk';

import type { GatewayHandlers } from '../../src/gateway.ts';
import type { Clock, GatewayConnector } from '../../src/index.ts';

import { DiscordAdapter } from '../../src/index.ts';

// Built at run time so the source holds nothing shaped like a real bot token.
export const token = ['test'.repeat(6), 'test-x', 'test'.repeat(9)].join('.');
export const botId = '100000000000000001';
export const appId = '100000000000000002';
export const ownerId = '200000000000000001';
export const memberId = '200000000000000002';
export const otherBotId = '200000000000000003';
export const guildId = '300000000000000001';
export const channelId = '400000000000000001';
export const threadId = '400000000000000002';
export const dmChannelId = '400000000000000003';

export const bot = {
  id: botId,
  username: 'tsugimori',
  global_name: 'Tsugimori',
  bot: true,
};
export const owner = { id: ownerId, username: 'owner', global_name: 'Owner' };
export const member = {
  id: memberId,
  username: 'member',
  global_name: 'Member',
};

export interface Call {
  body: unknown;
  form?: FormData;
  method: string;
  /** The API path, such as `/channels/1/messages`, or the full URL for other hosts. */
  path: string;
}

type Route = (
  call: Call,
  init?: RequestInit,
) => Response | Promise<Response | undefined> | undefined;

/** A fake fetch that records every request and answers from `route`. */
export function fakeFetch(route: Route = () => undefined) {
  const calls: Call[] = [];
  let nextId = 900000000000000000n;
  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    init?.signal?.throwIfAborted();
    const url = String(input instanceof Request ? input.url : input);
    const api = /^https:\/\/discord\.com\/api\/v10(\/.*)$/u.exec(url);
    const method = init?.method ?? 'GET';
    const form = init?.body instanceof FormData ? init.body : undefined;
    const raw = form ? form.get('payload_json') : init?.body;
    const call: Call = {
      method,
      path: api ? api[1]! : url,
      body: typeof raw === 'string' ? JSON.parse(raw) : undefined,
      ...(form && { form }),
    };
    calls.push(call);
    const answer = await route(call, init);
    if (answer) return answer;
    if (call.path === '/users/@me') return Response.json(bot);
    if (call.path === '/applications/@me') return Response.json({ id: appId });
    if (method === 'GET' && call.path.startsWith('/channels/')) {
      const id = call.path.split('/')[2];
      if (id === threadId)
        return Response.json({
          id,
          type: 11,
          guild_id: guildId,
          parent_id: channelId,
          name: 'thread',
        });
      if (id === channelId)
        return Response.json({
          id,
          type: 0,
          guild_id: guildId,
          name: 'general',
        });
      return Response.json(
        { message: 'Unknown Channel', code: 10003 },
        { status: 404 },
      );
    }
    if (method === 'POST' && call.path === '/users/@me/channels')
      return Response.json({
        id: dmChannelId,
        type: 1,
        recipients: [
          { id: (call.body as { recipient_id: string }).recipient_id },
        ],
      });
    if (method === 'POST' && call.path.endsWith('/messages'))
      return Response.json({ id: String(nextId++) });
    if (method === 'PATCH') return Response.json({ id: '1' });
    return new Response(null, { status: 204 });
  };
  return { fetch, calls };
}

export class FakeClock implements Clock {
  time = 1_000_000;
  #timers = new Map<number, { at: number; callback: () => void }>();
  #next = 0;

  now() {
    return this.time;
  }

  setTimeout(callback: () => void, ms: number) {
    const id = ++this.#next;
    this.#timers.set(id, { at: this.time + ms, callback });
    return id;
  }

  clearTimeout(handle: unknown) {
    this.#timers.delete(handle as number);
  }

  get pending() {
    return this.#timers.size;
  }

  advance(ms: number) {
    const end = this.time + ms;
    for (;;) {
      const due = [...this.#timers.entries()]
        .filter(([, timer]) => timer.at <= end)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      this.#timers.delete(due[0]);
      this.time = due[1].at;
      due[1].callback();
    }
    this.time = end;
  }
}

export interface FakeConnection {
  close(): Promise<void>;
  closed: boolean;
  handlers: GatewayHandlers;
}

/** A fake gateway: each connection says READY unless `ready` is false. */
export function fakeGateway({ ready = true }: { ready?: boolean } = {}) {
  const connections: FakeConnection[] = [];
  const connect: GatewayConnector = ({ handlers }) => {
    const connection: FakeConnection = {
      handlers,
      closed: false,
      async close() {
        connection.closed = true;
      },
    };
    connections.push(connection);
    if (ready)
      queueMicrotask(() =>
        handlers.dispatch({
          t: 'READY',
          d: { user: bot, application: { id: appId } },
        }),
      );
    return connection;
  };
  return {
    connect,
    connections,
    dispatch(t: string, d: unknown) {
      connections.at(-1)!.handlers.dispatch({ t, d });
    },
  };
}

/** Collects emitted events and lets a test wait for the next ones. */
export function collector() {
  const events: PlatformInboundEvent[] = [];
  const waiters: { count: number; resolve: () => void }[] = [];
  const context: AdapterContext = {
    async emit(event) {
      events.push(event);
      for (const waiter of [...waiters])
        if (events.length >= waiter.count) {
          waiters.splice(waiters.indexOf(waiter), 1);
          waiter.resolve();
        }
    },
    logError() {},
    logWarning() {},
    logDebug() {},
  };
  return {
    context,
    events,
    /** Resolves once `count` events in total were emitted. */
    async until(count: number) {
      if (events.length >= count) return;
      const { promise, resolve } = Promise.withResolvers<void>();
      waiters.push({ count, resolve });
      await promise;
    },
  };
}

export const guildCreate = {
  id: guildId,
  name: 'Guild',
  channels: [{ id: channelId, type: 0, name: 'general' }],
  threads: [] as unknown[],
};

export async function started(
  options: {
    clock?: FakeClock;
    route?: Route;
    typingIntervalMs?: number;
  } = {},
) {
  const http = fakeFetch(options.route);
  const gateway = fakeGateway();
  const collected = collector();
  const adapter = new DiscordAdapter(
    {
      fetch: http.fetch,
      connect: gateway.connect,
      clock: options.clock ?? new FakeClock(),
      typingIntervalMs: options.typingIntervalMs ?? 20,
    },
    'discord-test',
    token,
  );
  await adapter.start(collected.context);
  gateway.dispatch('GUILD_CREATE', guildCreate);
  return { adapter, gateway, http, ...collected };
}

export function message(fields: Record<string, unknown> = {}) {
  return {
    id: '500000000000000001',
    channel_id: channelId,
    guild_id: guildId,
    author: member,
    content: 'hello',
    type: 0,
    timestamp: '2026-12-15T00:00:00.000Z',
    edited_timestamp: null,
    mentions: [],
    attachments: [],
    ...fields,
  };
}
