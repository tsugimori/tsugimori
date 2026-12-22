import type {
  AdapterContext,
  InboundMessage,
  PlatformInboundEvent,
  PluginInstanceConfig,
  SetupContext,
  WebhookIngress,
  WebhookRoute,
  WebhookStatus,
} from '@tsugimori/plugin-sdk';
import type { AddressInfo } from 'node:net';
import type { TestContext } from 'node:test';

import {
  chatSetupText,
  HostProgramMissing,
  imageDimensions,
  plainSetupText,
  PlatformStartError,
  PushWithheld,
  SendFailure,
  SetupError,
  sniffImageMime,
} from '@tsugimori/plugin-sdk';
import { checkAdapterContract } from '@tsugimori/plugin-sdk/contract-test';
import { HostedMedia } from '@tsugimori/plugin-sdk/hosted-media';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { createServer, get, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { LineApiError, type LineMessage } from '../src/api.ts';
import { defaultPreview } from '../src/default-preview.ts';
import line, { LineAdapter } from '../src/index.ts';

const secret = 'test-secret';
const token = 'test-access-token';
const userId = 'U' + '1'.repeat(32);
const groupId = 'C' + '2'.repeat(32);
const roomId = 'R' + '3'.repeat(32);
const bot = {
  userId: 'U' + '4'.repeat(32),
  basicId: '@test-bot',
  displayName: 'Test Bot',
};

interface ApiCall {
  body?: {
    chatId?: string;
    endpoint?: string;
    messages?: LineMessage[];
    replyToken?: string;
    to?: string;
  };
  headers: Headers;
  method?: string;
  path: string;
}

function fakeApi(
  override?: (
    call: ApiCall,
    signal?: AbortSignal | null,
  ) => Response | undefined | Promise<Response | undefined>,
  expectedToken = token,
) {
  const calls: ApiCall[] = [];
  let id = 0;
  const fetch: typeof globalThis.fetch = async (url, init) => {
    const { hostname, pathname: path } = new URL(String(url));
    assert.equal(hostname, 'api.line.me');
    const headers = new Headers(init?.headers);
    assert.equal(headers.get('Authorization'), `Bearer ${expectedToken}`);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const call = { path, headers, body, method: init?.method };
    calls.push(call);
    const result = await override?.(call, init?.signal);
    if (result) return result;
    if (path === '/v2/bot/info') return Response.json(bot);
    if (path.includes('/profile/') || path.includes('/member/'))
      return Response.json({ displayName: 'Test User' });
    if (path.endsWith('/loading/start')) return Response.json({});
    if (path.endsWith('/reply') || path.endsWith('/push'))
      return Response.json({
        sentMessages: body.messages.map(() => ({ id: String(++id) })),
      });
    assert.fail(`Unexpected LINE API path ${path}`);
  };
  return { calls, fetch };
}

function listen(server: Server, address: { host: string; port: number }) {
  return new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(address, () => {
      server.off('error', reject);
      resolve();
    });
  });
}

async function tempDirectory(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'tsugimori-line-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function closeServer(server: Server) {
  if (!server.listening) return;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
    server.closeAllConnections();
  });
}

async function fakeIngress(t: TestContext) {
  const routes = new Map<string, { prefix: boolean; route: WebhookRoute }>();
  const server = createServer((req, res) => {
    const path = req.url?.split('?', 1)[0]?.replace(/\/$/, '') ?? '';
    const exact = routes.get(path);
    const prefix = [...routes]
      .filter(([base, value]) => value.prefix && path.startsWith(base + '/'))
      .sort(([a], [b]) => b.length - a.length)[0];
    const route = exact?.route ?? prefix?.[1].route;
    if (route) route(req, res);
    else res.writeHead(404).end();
  });
  await listen(server, { host: '127.0.0.1', port: 0 });
  t.after(() => closeServer(server));
  return {
    ingress: {
      async register(path, route, _signal, { prefix = false } = {}) {
        const key = path.replace(/\/$/, '');
        routes.set(key, { prefix, route });
        return async () => {
          routes.delete(key);
        };
      },
      url: () => undefined,
      status: () => ({ state: 'unconfigured' }),
      onStatus() {},
    } satisfies WebhookIngress,
    port: (server.address() as AddressInfo).port,
  };
}

const unusedMediaHost = {
  checkAvailable: () => assert.fail('Unexpected hosted media check'),
  publish: async () => assert.fail('Unexpected hosted media publication'),
};

function publicIngress(baseUrl: string): WebhookIngress {
  return {
    register: async () => assert.fail('Unexpected registration'),
    onStatus() {},
    status: () => ({ state: 'ok', baseUrl }),
    url: (path) => baseUrl + path,
  };
}

function message(
  id: string,
  source: object = { type: 'user', userId },
  fields: object = {},
) {
  return {
    type: 'message',
    webhookEventId: 'event-' + id,
    deliveryContext: { isRedelivery: false },
    replyToken: 'token-' + id,
    source,
    message: {
      id,
      type: 'text',
      text: 'hello',
      quoteToken: 'quote-' + id,
      ...fields,
    },
  };
}

function unsend(
  messageId: string,
  source: object = { type: 'user', userId },
  fields: object = {},
) {
  return {
    type: 'unsend',
    mode: 'active',
    webhookEventId: 'unsend-' + messageId,
    deliveryContext: { isRedelivery: false },
    source,
    unsend: { messageId },
    ...fields,
  };
}

function postback(
  id: string,
  data: string,
  source: object = { type: 'group', groupId, userId },
) {
  return {
    type: 'postback',
    webhookEventId: 'event-' + id,
    replyToken: 'token-' + id,
    source,
    postback: { data },
  };
}

async function waitFor(predicate: () => boolean) {
  const deadline = Date.now() + 3000;
  while (!predicate()) {
    assert.ok(
      Date.now() < deadline,
      'Timed out waiting for LINE to handle the event',
    );
    await delay(5);
  }
}

async function post(
  base: string,
  events: unknown[],
  {
    path = '/line/main/',
    mode = 'valid',
    raw,
  }: { mode?: 'bad' | 'missing' | 'valid'; path?: string; raw?: string } = {},
) {
  const body = raw ?? JSON.stringify({ events });
  const signature = createHmac('sha256', secret).update(body).digest('base64');
  const response = await fetch(base + path, {
    method: 'POST',
    body,
    headers:
      mode === 'missing'
        ? {}
        : {
            'x-line-signature':
              mode === 'bad' ? 'a'.repeat(signature.length) : signature,
          },
  });
  await response.arrayBuffer();
  return response.status;
}
async function fixture(
  t: TestContext,
  api = fakeApi(),
  options: {
    emit?: AdapterContext['emit'];
    mediaDirectory?: string;
    now?: number;
    publicMedia?: boolean;
    push?: 'auto' | 'ask' | 'never';
    replyTokenTtlMs?: number;
  } = {},
) {
  const { ingress, port } = await fakeIngress(t);
  if (options.publicMedia) {
    Object.assign(ingress, publicIngress('https://hooks.example.test'), {
      register: ingress.register,
    });
  }
  let now = options.now ?? 1000;
  const mediaDirectory = options.mediaDirectory ?? (await tempDirectory(t));
  const mediaHost = new HostedMedia({
    directory: mediaDirectory,
    eventPrefix: 'line',
    ingress,
    now: () => now,
    path: '/line/main/media/',
  });
  const adapter = new LineAdapter(
    { fetch: api.fetch, now: () => now },
    'main',
    {
      ingress,
      mediaHost,
      postbackDirectory: mediaDirectory,
      secret,
      token,
      push: options.push,
      replyTokenTtlMs: options.replyTokenTtlMs,
    },
  );
  t.after(() => adapter.stop());
  const events: InboundMessage[] = [];
  const callbacks: Extract<PlatformInboundEvent, { type: 'callback' }>[] = [];
  const deletions: Extract<PlatformInboundEvent, { type: 'delete' }>[] = [];
  const warnings: string[] = [];
  const errors: { error: unknown; event: string }[] = [];
  const debug: string[] = [];
  const info: Parameters<NonNullable<AdapterContext['logInfo']>>[] = [];
  await mediaHost.start(new AbortController().signal, {
    logInfo: (...event) => info.push(event),
  });
  t.after(() => mediaHost.stop());
  await adapter.start({
    async emit(event) {
      if (event.type === 'callback') callbacks.push(event);
      else if (event.type === 'delete') deletions.push(event);
      else {
        assert.equal(event.type, 'message');
        events.push(event);
      }
      await options.emit?.(event);
    },
    logDebug: (event) => debug.push(event),
    logError: (event, error) => errors.push({ event, error }),
    logInfo: (...event) => info.push(event),
    logWarning: (event) => warnings.push(event),
  });
  const base = `http://127.0.0.1:${port}`;
  return {
    adapter,
    api,
    base,
    debug,
    callbacks,
    deletions,
    errors,
    info,
    events,
    mediaDirectory,
    post: (events: unknown[], options?: Parameters<typeof post>[2]) =>
      post(base, events, options),
    warnings,
    advance(ms: number) {
      now += ms;
    },
    waitFor: (count: number) => waitFor(() => events.length >= count),
  };
}

test('webhook validates the raw signature and body, and acknowledges before emit finishes', async (t) => {
  const emitted = Promise.withResolvers<void>();
  const f = await fixture(t, fakeApi(), { emit: () => emitted.promise });
  t.after(() => emitted.resolve());
  assert.deepEqual(f.adapter.botIdentity, {
    id: bot.userId,
    username: 'test-bot',
    displayName: bot.displayName,
  });
  assert.equal(
    await f.adapter.contactLink(),
    'https://line.me/R/ti/p/%40test-bot',
  );
  const event = message(
    'm1',
    { type: 'user', userId },
    { text: '嗨 👋\nhello' },
  );
  for (const mode of ['bad', 'missing'] as const)
    assert.equal(await f.post([event], { mode }), 401);
  assert.equal(await f.post([], { mode: 'bad', raw: '{' }), 401);
  assert.equal(await f.post([], { raw: '{' }), 400);
  assert.equal(await f.post([], { raw: 'x'.repeat(1024 * 1024 + 1) }), 413);
  assert.equal(f.events.length, 0);
  assert.equal(
    await f.post([], { raw: JSON.stringify({ events: [event] }, null, 2) }),
    200,
  );
  await f.waitFor(1);
  assert.equal(f.events[0]?.text, '嗨 👋\nhello');
  assert.equal(await f.post([]), 200);
});

test('accepts the three webhook paths with query strings and rejects other routes', async (t) => {
  const f = await fixture(t);
  const paths = ['/line/main', '/line/main/', '/line/main/webhook'];
  for (const [index, path] of paths.entries()) {
    assert.equal(await f.post([], { path }), 200);
    assert.equal(
      await f.post([message(String(index))], { path: path + '?source=line' }),
      200,
    );
    const get = await fetch(f.base + path);
    assert.equal(get.status, 404);
    await get.arrayBuffer();
  }
  await f.waitFor(paths.length);
  for (const path of [
    '/line/other',
    '/line/other/',
    '/line/other/webhook',
    '/line/main//',
    '/line/main/webhook/',
    '/line/main/extra?path=/line/main/',
  ])
    assert.equal(await f.post([], { path }), 404);
});

test('redeliveries dedupe and group, room, DM, media, mentions and profiles map to inbound events', async (t) => {
  const f = await fixture(
    t,
    fakeApi((call) =>
      call.path.includes('/room/')
        ? Response.json({}, { status: 404 })
        : undefined,
    ),
  );
  const group = { type: 'group', groupId, userId };
  const groupMessage = message('mg', group, {
    mention: { mentionees: [{ isSelf: false }, { isSelf: true }] },
  });
  const redelivery = {
    ...groupMessage,
    deliveryContext: { isRedelivery: true },
  };
  assert.equal(
    await f.post([redelivery, groupMessage, message('mg2', group)]),
    200,
  );
  assert.equal(
    await f.post([
      message('md'),
      message('mr', { type: 'room', roomId, userId }, { type: 'image' }),
      message('missing', { type: 'group', groupId }),
      { type: 'join', webhookEventId: 'join' },
      { ...message('standby'), mode: 'standby' },
    ]),
    200,
  );
  await f.waitFor(4);
  assert.deepEqual(
    f.events.find(({ messageId }) => messageId === 'mg')?.raw,
    redelivery,
  );
  assert.deepEqual(
    [...f.events]
      .sort((a, b) => a.messageId.localeCompare(b.messageId))
      .map(
        ({
          chatId,
          chatKind,
          messageId,
          mentionsBot,
          text,
          userDisplay,
          userId: sender,
        }) => [
          messageId,
          chatId,
          chatKind,
          sender,
          text,
          mentionsBot,
          userDisplay,
        ],
      ),
    [
      ['md', userId, 'dm', userId, 'hello', false, 'Test User'],
      ['mg', groupId, 'group', userId, 'hello', true, 'Test User'],
      ['mg2', groupId, 'group', userId, 'hello', false, 'Test User'],
      ['mr', roomId, 'group', userId, '[image]', false, undefined],
    ],
  );
  assert.deepEqual(f.warnings, ['line.message_missing_user']);
  assert.ok(f.debug.includes('line.event_ignored'));
  assert.ok(f.debug.includes('line.profile_unavailable'));
  assert.equal(
    f.api.calls.filter(
      ({ path }) => path === `/v2/bot/group/${groupId}/member/${userId}`,
    ).length,
    1,
  );
  assert.ok(
    f.api.calls.some(({ path }) => path === `/v2/bot/profile/${userId}`),
  );
  assert.ok(
    f.api.calls.some(
      ({ path }) => path === `/v2/bot/room/${roomId}/member/${userId}`,
    ),
  );
});

test('unsend events map to deletions after the withdrawn message is emitted', async (t) => {
  const profile = Promise.withResolvers<void>();
  const order: string[] = [];
  const f = await fixture(
    t,
    fakeApi(async ({ path }) => {
      if (path.startsWith('/v2/bot/group/')) await profile.promise;
      return undefined;
    }),
    {
      emit: (event) => {
        order.push(`${event.type}:${'messageId' in event && event.messageId}`);
        return Promise.resolve();
      },
    },
  );
  const group = { type: 'group', groupId, userId };
  assert.equal(
    await f.post([
      message('mg', group),
      unsend('mg', group),
      unsend('md'),
      unsend('standby', undefined, { mode: 'standby' }),
      unsend('incomplete', { type: 'group', groupId }),
      { ...unsend('empty'), unsend: {} },
    ]),
    200,
  );
  await waitFor(() => f.deletions.length === 1);
  profile.resolve();
  await waitFor(() => f.deletions.length === 2);
  assert.deepEqual(order, ['delete:md', 'message:mg', 'delete:mg']);
  assert.deepEqual(f.deletions, [
    { chatId: userId, messageId: 'md', type: 'delete' },
    { chatId: groupId, messageId: 'mg', type: 'delete' },
  ]);
  assert.deepEqual(f.warnings, [
    'line.unsend_incomplete',
    'line.unsend_incomplete',
  ]);
  assert.ok(f.debug.includes('line.standby_unsend_ignored'));
});

test('quick replies attach to the last text part and preserve LINE label and data limits', async (t) => {
  const f = await fixture(t);
  const label = '✅'.repeat(18) + '👋🏽 extra';
  const longLabel = 'a'.repeat(299) + '👋';
  const longId = 'x'.repeat(271);
  const buttons = [
    { id: 'approval:once:example', label: 'Approve' },
    { id: 'choice:emoji', label },
    { id: longId, label: longLabel },
    ...Array.from({ length: 10 }, (_, i) => ({
      id: String(i),
      label: `Option ${i}`,
    })),
  ];
  const text = 'x'.repeat(5000) + 'tail';
  const receipt = await f.adapter.send({ chatId: groupId, text, buttons });
  const messages = f.api.calls.at(-1)?.body?.messages;
  assert.equal(messages?.length, 2);
  assert.deepEqual(messages?.[0], { type: 'text', text: text.slice(0, 5000) });
  const last = messages?.[1];
  assert.equal(last?.type, 'text');
  assert.equal(last.text, 'tail');
  const items = last.quickReply?.items;
  assert.equal(items?.length, 13);
  const [approve, emoji, long] = items;
  assert.match(
    approve!.action.data,
    /^tsm:[a-f0-9]{24}:approval:once:example$/,
  );
  assert.deepEqual(approve, {
    type: 'action',
    action: {
      type: 'postback',
      data: approve!.action.data,
      label: 'Approve',
      displayText: 'Approve',
    },
  });
  assert.equal(emoji!.action.label, '✅'.repeat(18) + '…');
  assert.equal(emoji!.action.displayText, label);
  assert.equal(long!.action.data.length, 300);
  assert.ok(long!.action.data.endsWith(longId));
  assert.equal(long!.action.label, 'a'.repeat(19) + '…');
  assert.equal(long!.action.displayText, 'a'.repeat(299) + '…');
  assert.equal(receipt.messageId, '2');
  assert.deepEqual(
    receipt.parts?.map(({ messageId }) => messageId),
    ['1', '2'],
  );

  const callCount = f.api.calls.length;
  await assert.rejects(
    f.adapter.send({
      chatId: groupId,
      text,
      buttons: [...buttons, buttons[0]!],
    }),
    (error: unknown) =>
      error instanceof SendFailure &&
      error.cause instanceof Error &&
      error.cause.message === 'LINE supports up to 13 quick replies',
  );
  await assert.rejects(
    f.adapter.send({
      chatId: groupId,
      text,
      buttons: [{ id: longId + 'x', label }],
    }),
    (error: unknown) =>
      error instanceof SendFailure &&
      error.cause instanceof Error &&
      error.cause.message === 'Invalid LINE postback data length',
  );
  assert.equal(f.api.calls.length, callCount);
});

test('only issued LINE postbacks from the prompt chat map to callback events across restarts', async (t) => {
  const first = await fixture(t);
  const { messageId } = await first.adapter.send({
    chatId: groupId,
    text: 'Choose',
    buttons: [{ id: 'choice:one', label: 'One' }],
  });
  const payload = first.api.calls.at(-1)?.body?.messages?.[0];
  assert.equal(payload?.type, 'text');
  const data = payload.quickReply?.items[0]?.action.data;
  assert.ok(data);
  await first.adapter.stop();
  const f = await fixture(t, fakeApi(), {
    mediaDirectory: first.mediaDirectory,
  });
  const allowed = postback('allowed', data);
  await f.post([
    postback('foreign', 'action=external'),
    postback('unsent', data.replace(/[a-f0-9]{24}/, 'f'.repeat(24))),
    postback('altered', data.replace('one', 'two')),
    postback('wrong-chat', data, { type: 'room', roomId, userId }),
    { ...postback('standby', data), mode: 'standby' },
    postback('anonymous', data, { type: 'group', groupId }),
    allowed,
    allowed,
  ]);
  await waitFor(() => f.callbacks.length > 0);
  assert.deepEqual(f.callbacks, [
    {
      type: 'callback',
      chatId: groupId,
      callbackId: 'choice:one',
      messageId,
      queryId: 'event-allowed',
      userId,
      userDisplay: 'Test User',
    },
  ]);
  assert.equal(
    f.debug.filter((name) => name === 'line.postback_ignored').length,
    4,
  );
  assert.equal(f.events.length, 0);
});

test('LINE approval feedback falls back to push for a rejected postback reply token', async (t) => {
  const f = await fixture(
    t,
    fakeApi(({ path }) =>
      path.endsWith('/reply')
        ? Response.json({ message: 'Invalid reply token' }, { status: 400 })
        : undefined,
    ),
  );
  const { messageId } = await f.adapter.send({
    chatId: groupId,
    text: 'Choose',
    buttons: [{ id: 'approval:deny:example', label: 'Deny' }],
  });
  const payload = f.api.calls.at(-1)?.body?.messages?.[0];
  assert.equal(payload?.type, 'text');
  const data = payload.quickReply?.items[0]?.action.data;
  assert.ok(data);
  await f.post([postback('decline', data)]);
  await waitFor(() => f.callbacks.length > 0);
  const response = await f.adapter.respondToApproval({
    chatId: groupId,
    messageId,
    queryId: f.callbacks[0]?.queryId,
    decision: 'deny',
    decisionText: '❌ Denied',
    notice: '❌ Denied',
    prompt: 'Choose',
  });
  const messages = [{ type: 'text', text: '❌ Denied' }];
  assert.deepEqual(
    f.api.calls.slice(-2).map(({ body }) => body),
    [
      { messages, replyToken: 'token-decline' },
      { messages, to: groupId },
    ],
  );
  // The decision is a new message, which the gateway records as the bot's.
  assert.equal(response?.sent?.length, 1);
  assert.ok(response?.sent?.[0]?.messageId);
});

test('one concurrent send can use the latest reply token and quoted bot messages map to native IDs', async (t) => {
  const f = await fixture(t);
  await f.post([message('inbound')]);
  await f.waitFor(1);
  const first = {
    chatId: userId,
    replyTo: 'inbound',
    text: 'approve or deny',
    approval: true,
  };
  const [receipt] = await Promise.all([
    f.adapter.send(first),
    f.adapter.send(first),
  ]);
  const replies = f.api.calls.filter(({ path }) => path.endsWith('/reply'));
  const pushes = f.api.calls.filter(({ path }) => path.endsWith('/push'));
  assert.equal(replies.length, 1);
  assert.equal(pushes.length, 1);
  assert.equal(replies[0]?.headers.get('X-Line-Retry-Key'), null);
  assert.equal(replies[0]?.body?.replyToken, 'token-inbound');
  assert.deepEqual(replies[0]?.body?.messages, [
    { type: 'text', text: first.text, quoteToken: 'quote-inbound' },
  ]);
  assert.match(
    pushes[0]?.headers.get('X-Line-Retry-Key') ?? '',
    /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/,
  );

  await f.post([
    message(
      'answer',
      { type: 'user', userId },
      { quotedMessageId: receipt.messageId, text: 'approve' },
    ),
    message(
      'other',
      { type: 'group', groupId, userId },
      { quotedMessageId: receipt.messageId },
    ),
  ]);
  await f.waitFor(3);
  const answer = f.events.find(({ messageId }) => messageId === 'answer');
  assert.equal(answer?.replyTo?.id, receipt.messageId);
  // The gateway tells a reply to the bot from its stored outbound messages.
  for (const event of f.events) assert.equal(event.repliesToBot, undefined);
});

test('expires reply tokens by source and falls back for an invalid token only', async (t) => {
  const api = fakeApi(({ body, path }) => {
    if (!path.endsWith('/reply')) return;
    if (body?.replyToken === 'token-old') return;
    return Response.json(
      {
        message:
          body?.replyToken === 'token-invalid'
            ? 'Invalid reply token'
            : 'Invalid message object',
      },
      { status: 400 },
    );
  });
  const f = await fixture(t, api, { replyTokenTtlMs: 10 });
  await f.post([message('old'), message('new')]);
  await f.waitFor(2);
  const send = (replyTo: string) =>
    f.adapter.send({ chatId: userId, text: replyTo, replyTo });
  await send('old');
  f.advance(10);
  await send('new');
  await f.post([message('invalid')]);
  await f.waitFor(3);
  await send('invalid');
  await f.post([message('bad-message')]);
  await f.waitFor(4);
  await assert.rejects(
    send('bad-message'),
    (error) => error instanceof SendFailure && !error.deliveryUnknown,
  );
  assert.deepEqual(
    api.calls
      .filter(({ path }) => path.includes('/message/'))
      .map(({ path, body }) => {
        const first = body?.messages?.[0];
        return [
          path.split('/').at(-1),
          body?.replyToken,
          first?.type === 'text' ? first.quoteToken : undefined,
        ];
      }),
    [
      ['reply', 'token-old', 'quote-old'],
      ['push', undefined, 'quote-new'],
      ['reply', 'token-invalid', 'quote-invalid'],
      ['push', undefined, 'quote-invalid'],
      ['reply', 'token-bad-message', 'quote-bad-message'],
    ],
  );
});

test('keeps a merged task reply within one five-message reply-token request', async (t) => {
  const f = await fixture(t);
  await f.post([message('source')]);
  await f.waitFor(1);
  const text = Array.from({ length: 6 }, () => 'x'.repeat(3900)).join('\n\n');
  const receipt = await f.adapter.send(
    { chatId: userId, replyTo: 'source', text },
    { singleReply: true },
  );
  const deliveries = f.api.calls.filter(({ path }) =>
    path.includes('/message/'),
  );
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0]?.path, '/v2/bot/message/reply');
  assert.equal(deliveries[0]?.body?.messages?.length, 5);
  assert.equal(receipt.parts?.map(({ text }) => text).join(''), text);
});

for (const overflow of [false, true]) {
  test(`LINE preserves ordered media, quotes, and quick replies when text ${overflow ? 'needs merging' : 'fits separately'}`, async (t) => {
    const f = await fixture(t);
    const target = { chatId: userId, replyTo: 'source' };
    await f.post([message('source')]);
    await f.waitFor(1);
    const signal = AbortSignal.timeout(3000);
    const sticker = f.adapter.searchStickers('apology bow', 1)[0]!;
    const first = await f.adapter.sendSticker(
      { ...target, ...sticker },
      signal,
    );
    const second = await f.adapter.sendSticker(
      { ...target, ...sticker },
      signal,
    );
    const receipt = await f.adapter.send(
      {
        ...target,
        text: 'Final',
        buttons: [{ id: 'choice:one', label: 'One' }],
      },
      {
        parts: [
          { text: 'First' },
          ...(overflow ? [{ text: 'More first' }] : []),
          { media: first },
          { text: 'Middle' },
          ...(overflow ? [{ text: 'More middle' }] : []),
          { media: second },
          ...(overflow ? [{ text: 'Before final' }] : []),
          { text: 'Final' },
        ],
        singleReply: true,
        signal,
      },
    );
    const deliveries = f.api.calls.filter(({ path }) =>
      path.includes('/message/'),
    );
    assert.deepEqual(
      deliveries.map(({ path }) => path),
      ['/v2/bot/message/reply'],
    );
    const messages = deliveries[0]?.body?.messages;
    const final = messages?.at(-1);
    assert.equal(final?.type, 'text');
    assert.equal(final.quickReply?.items[0]?.action.label, 'One');
    const stickerMessage = {
      type: 'sticker',
      stickerId: sticker.fileId,
      packageId: sticker.packageId,
    };
    assert.deepEqual(messages, [
      {
        type: 'text',
        text: overflow ? 'First\n\nMore first' : 'First',
        quoteToken: 'quote-source',
      },
      stickerMessage,
      { type: 'text', text: overflow ? 'Middle\n\nMore middle' : 'Middle' },
      stickerMessage,
      {
        type: 'text',
        text: overflow ? 'Before final\n\nFinal' : 'Final',
        quickReply: final.quickReply,
      },
    ]);
    assert.deepEqual(
      receipt.parts.map(({ mediaId }) => mediaId),
      [undefined, first.id, undefined, second.id, undefined],
    );
    assert.equal(receipt.messageId, receipt.parts[4]?.messageId);
  });
}

test('LINE merges seven ordered texts into one bubble', async (t) => {
  const f = await fixture(t);
  await f.post([message('source')]);
  await f.waitFor(1);
  const texts = ['1', '2', '3', '4', '5', '6', '7'];
  const text = texts.join('\n\n');
  const receipt = await f.adapter.send(
    { chatId: userId, replyTo: 'source', text: '7' },
    { parts: texts.map((text) => ({ text })), singleReply: true },
  );
  const deliveries = f.api.calls.filter(({ path }) =>
    path.includes('/message/'),
  );
  assert.deepEqual(
    deliveries.map(({ path }) => path),
    ['/v2/bot/message/reply'],
  );
  assert.deepEqual(deliveries[0]?.body?.messages, [
    { type: 'text', text, quoteToken: 'quote-source' },
  ]);
  assert.deepEqual(
    receipt.parts.map(({ text }) => text),
    [text],
  );
});

test('LINE prefers paragraph breaks and falls back to line breaks when splitting joined text', async (t) => {
  const f = await fixture(t);
  await f.post([message('source')]);
  await f.waitFor(1);
  const first = 'a'.repeat(3_600);
  const line = 'b'.repeat(850) + '\n';
  const rest = 'c'.repeat(4_500);
  const tail = ['Three', 'Four', 'Five', 'Final'];
  const texts = [first, line + rest, ...tail];
  const receipt = await f.adapter.send(
    { chatId: userId, replyTo: 'source', text: 'Final' },
    { parts: texts.map((text) => ({ text })), singleReply: true },
  );
  const deliveries = f.api.calls.filter(({ path }) =>
    path.includes('/message/'),
  );
  assert.deepEqual(
    deliveries.map(({ path }) => path),
    ['/v2/bot/message/reply'],
  );
  const expected = [first + '\n\n', line, [rest, ...tail].join('\n\n')];
  assert.deepEqual(
    deliveries[0]?.body?.messages,
    expected.map((text, index) => ({
      type: 'text',
      text,
      ...(index === 0 && { quoteToken: 'quote-source' }),
    })),
  );
  assert.deepEqual(
    receipt.parts.map(({ text }) => text),
    expected,
  );
});

test('LINE replies with the first five ordered media and pushes the remainder', async (t) => {
  const f = await fixture(t);
  const target = { chatId: userId, replyTo: 'source' };
  await f.post([message('source')]);
  await f.waitFor(1);
  const signal = AbortSignal.timeout(3000);
  const sticker = f.adapter.searchStickers('apology bow', 1)[0]!;
  const media = await Promise.all(
    Array.from({ length: 7 }, () =>
      f.adapter.sendSticker({ ...target, ...sticker }, signal),
    ),
  );
  const receipt = await f.adapter.send(
    { ...target, text: '' },
    { parts: media.map((media) => ({ media })), singleReply: true, signal },
  );
  const deliveries = f.api.calls.filter(({ path }) =>
    path.includes('/message/'),
  );
  assert.deepEqual(
    deliveries.map(({ path, body }) => [
      path,
      body?.messages?.map(({ type }) => type),
    ]),
    [
      ['/v2/bot/message/reply', Array(5).fill('sticker')],
      ['/v2/bot/message/push', Array(2).fill('sticker')],
    ],
  );
  assert.deepEqual(
    receipt.parts.map(({ mediaId, metered }) => [mediaId, Boolean(metered)]),
    media.map(({ id }, i) => [id, i >= 5]),
  );
});

test('LINE splits joined text within the UTF-16 limit and pushes remaining parts', async (t) => {
  const f = await fixture(t);
  await f.post([message('source')]);
  await f.waitFor(1);
  const full = '😀'.repeat(2500);
  const first = '😀'.repeat(2498) + 'a';
  const tail = 'b'.repeat(4998);
  const texts = [first, 'B', full + tail, 'C', full, 'Final'];
  const receipt = await f.adapter.send(
    { chatId: userId, replyTo: 'source', text: texts.join('\n\n') },
    { parts: texts.map((text) => ({ text })), singleReply: true },
  );
  const deliveries = f.api.calls.filter(({ path }) =>
    path.includes('/message/'),
  );
  assert.deepEqual(
    deliveries.map(({ path, body }) => [path, body?.messages?.length]),
    [
      ['/v2/bot/message/reply', 5],
      ['/v2/bot/message/push', 2],
    ],
  );
  assert.deepEqual(
    receipt.parts.map(({ text }) => text),
    [first + '\n\n', 'B\n\n', full, tail + '\n\n', 'C\n\n', full, '\n\nFinal'],
  );
  assert.equal(receipt.parts.at(-1)?.metered, true);
});

test('LINE sends all merged text before media and records metered overflow', async (t) => {
  const f = await fixture(t);
  const target = { chatId: userId, replyTo: 'source' };
  await f.post([message('source')]);
  await f.waitFor(1);
  const signal = AbortSignal.timeout(3000);
  const sticker = f.adapter.searchStickers('apology bow', 1)[0]!;
  const media = await Promise.all(
    Array.from({ length: 4 }, () =>
      f.adapter.sendSticker({ ...target, ...sticker }, signal),
    ),
  );
  const text = 'a'.repeat(4_000) + '\n\n' + 'b'.repeat(1_100) + ' END';
  const receipt = await f.adapter.send(
    { ...target, text },
    { media, singleReply: true, signal },
  );
  const deliveries = f.api.calls.filter(({ path }) =>
    path.includes('/message/'),
  );
  assert.deepEqual(
    deliveries.map(({ path, body }) => [
      path,
      body?.messages?.map(({ type }) => type),
    ]),
    [
      [
        '/v2/bot/message/reply',
        ['text', 'text', 'sticker', 'sticker', 'sticker'],
      ],
      ['/v2/bot/message/push', ['sticker']],
    ],
  );
  assert.equal(
    receipt.parts
      ?.slice(0, 2)
      .map((part) => part.text)
      .join(''),
    text,
  );
  assert.deepEqual(
    receipt.parts?.flatMap(({ mediaId }) => (mediaId ? [mediaId] : [])),
    media.map(({ id }) => id),
  );
  assert.deepEqual(
    receipt.parts
      ?.filter(({ metered }) => metered)
      .map(({ mediaId }) => mediaId),
    [media[3]!.id],
  );

  await f.post([message('long')]);
  await f.waitFor(2);
  const long = 'x'.repeat(24_999) + '😀THE END';
  const longReceipt = await f.adapter.send(
    { ...target, replyTo: 'long', text: long },
    { singleReply: true, signal },
  );
  assert.equal(longReceipt.parts?.map((part) => part.text).join(''), long);
  assert.equal(longReceipt.parts?.length, 6);
  assert.equal(longReceipt.parts?.at(-1)?.text, '😀THE END');
  assert.equal(longReceipt.parts?.at(-1)?.metered, true);
});

for (const fits of [true, false]) {
  test(`LINE retries only the rejected overflow push if its cooldown fits (${fits})`, async (t) => {
    let pushed = 0;
    const api = fakeApi(({ path }) => {
      if (path.endsWith('/push') && ++pushed >= 2 && pushed <= 3)
        return Response.json(
          {},
          { status: 429, headers: { 'Retry-After': '1' } },
        );
    });
    const f = await fixture(t, api);
    await f.post([message('source')]);
    await f.waitFor(1);
    const prefix = 'x'.repeat(50_000);
    const tail = 'Conclusion';
    const joinedTail = '\n\n' + tail;
    const budget = fits ? 3_000 : 500;
    const start = performance.now();
    const sending = f.adapter.send(
      { chatId: userId, replyTo: 'source', text: prefix + joinedTail },
      {
        deadline: start + budget,
        parts: [{ text: prefix }, { text: tail }],
        singleReply: true,
        signal: AbortSignal.timeout(budget),
      },
    );
    const received = [];
    if (fits) {
      received.push(...(await sending).parts!);
      assert.ok(performance.now() - start >= 1_998);
    } else {
      await assert.rejects(sending, (error) => {
        assert.ok(error instanceof SendFailure);
        assert.equal(error.retryAfterMs, 1_000);
        received.push(...error.parts);
        return true;
      });
    }
    const [reply, accepted, rejected, ...retries] = api.calls.filter(
      ({ path }) => path.includes('/message/'),
    );
    assert.equal(reply?.path, '/v2/bot/message/reply');
    assert.equal(reply?.body?.replyToken, 'token-source');
    assert.equal(accepted?.body?.messages?.length, 5);
    assert.deepEqual(rejected?.body?.messages, [
      { type: 'text', text: joinedTail },
    ]);
    const key = rejected?.headers.get('X-Line-Retry-Key');
    assert.ok(key);
    assert.notEqual(accepted?.headers.get('X-Line-Retry-Key'), key);
    assert.equal(retries.length, fits ? 2 : 0);
    for (const retry of retries) {
      assert.equal(retry.path, '/v2/bot/message/push');
      assert.equal(retry.headers.get('X-Line-Retry-Key'), key);
      assert.deepEqual(retry.body, rejected?.body);
    }
    assert.deepEqual(
      received.map(({ messageId }) => messageId),
      Array.from({ length: fits ? 11 : 10 }, (_, i) => String(i + 1)),
    );
    assert.equal(
      received.map(({ text }) => text).join(''),
      fits ? prefix + joinedTail : prefix,
    );
    assert.ok(received.slice(5).every(({ metered }) => metered));
  });
}

for (const expires of [false, true]) {
  test(`a throttled LINE task reply keeps its exact token and expiry with a newer message (expires: ${expires})`, async (t) => {
    let attempts = 0;
    const api = fakeApi(({ path }) => {
      if (path.endsWith('/reply') && ++attempts === 1)
        return Response.json(
          {},
          { status: 429, headers: { 'Retry-After': '1' } },
        );
    });
    const f = await fixture(t, api, { replyTokenTtlMs: 10 });
    const target = { chatId: userId, replyTo: 'source' };
    await f.post([message('source')]);
    await f.waitFor(1);
    const signal = AbortSignal.timeout(3000);
    const sticker = f.adapter.searchStickers('apology bow', 1)[0]!;
    const media = await f.adapter.sendSticker(
      { ...target, ...sticker },
      signal,
    );
    assert.ok('queued' in media);
    const send = () =>
      f.adapter.send(
        { ...target, text: 'Merged reply' },
        {
          parts: [{ media }, { text: 'Separate reply' }],
          singleReply: true,
          signal,
        },
      );
    f.advance(5);
    await assert.rejects(
      send,
      (error) =>
        error instanceof SendFailure &&
        !error.deliveryUnknown &&
        error.retryAfterMs === 1_000,
    );
    await f.post([message('follow-up')]);
    await f.waitFor(2);
    if (expires) f.advance(5);
    const receipt = await send();
    assert.deepEqual(
      receipt.parts?.map(({ text }) => text),
      ['[sticker]', 'Separate reply'],
    );
    assert.equal(receipt.parts?.[0]?.mediaId, media.id);
    await f.adapter.send({
      ...target,
      replyTo: 'follow-up',
      text: 'Follow-up',
    });
    assert.deepEqual(
      api.calls
        .filter(({ path }) => path.includes('/message/'))
        .map(({ path, body }) => [path, body?.replyToken]),
      [
        ['/v2/bot/message/reply', 'token-source'],
        expires
          ? ['/v2/bot/message/push', undefined]
          : ['/v2/bot/message/reply', 'token-source'],
        ['/v2/bot/message/reply', 'token-follow-up'],
      ],
    );
  });
}

test('splits into UTF-16-safe batches, returns every part, and uses plain text for Markdown', async (t) => {
  const f = await fixture(t);
  const content = 'x'.repeat(4999) + '😀'.repeat(12_501);
  const receipt = await f.adapter.send({ chatId: roomId, text: content });
  const pushes = f.api.calls.filter(({ path }) => path.endsWith('/push'));
  assert.equal(pushes.length, 2);
  assert.deepEqual(
    pushes.map(({ body }) => body?.messages?.length),
    [5, 2],
  );
  assert.notEqual(
    pushes[0]?.headers.get('X-Line-Retry-Key'),
    pushes[1]?.headers.get('X-Line-Retry-Key'),
  );
  assert.equal(receipt.parts?.map(({ text }) => text).join(''), content);
  for (const { text } of receipt.parts ?? []) {
    assert.ok(text.length <= 5000);
    assert.ok(text.isWellFormed());
  }
  const formatted = await f.adapter.send({
    chatId: userId,
    format: 'markdown',
    text: '# Heading\n**bold** and `x * y`\n\n```ts\nconst x = "*";\n```\n[Docs](https://example.org)',
  });
  assert.equal(
    formatted.parts?.[0]?.text,
    'Heading\nbold and x * y\n\nconst x = "*";\nDocs (https://example.org)',
  );
  // LINE text carries no formatting, and the part says so for the record.
  assert.deepEqual(formatted.parts?.[0]?.entities, []);
  const pairing = await f.adapter.send({
    chatId: userId,
    format: 'markdown',
    text: '請在 24 小時內傳送這一行：\n`/setup pair demo_pairing1234`\nhttps://example.test/new-bot',
  });
  assert.equal(
    pairing.parts?.[0]?.text.split('\n')[1],
    '/setup pair demo_pairing1234',
  );
});

test('sends Markdown tables as titles and bullets with link URLs', async (t) => {
  const f = await fixture(t);
  await f.adapter.send({
    chatId: userId,
    format: 'markdown',
    text: [
      '| Project | Status | Reference |',
      '| --- | --- | --- |',
      '| **Launch** | **Ready** | [Docs](https://example.org) |',
    ].join('\n'),
  });
  const push = f.api.calls.find(({ path }) => path.endsWith('/push'));
  assert.deepEqual(push?.body?.messages, [
    {
      type: 'text',
      text: 'Launch\n• Status: Ready\n• Reference: Docs (https://example.org)',
    },
  ]);
});

test('exposes rate limits and records already sent parts on ambiguous network failure', async (t) => {
  let count = 0;
  const f = await fixture(
    t,
    fakeApi(({ path }) => {
      if (!path.endsWith('/push')) return;
      count++;
      if (count === 1)
        return Response.json(
          {},
          { status: 429, headers: { 'Retry-After': '3' } },
        );
      if (count === 3) throw new TypeError('Simulated connection drop');
    }),
  );
  await assert.rejects(
    f.adapter.send({ chatId: groupId, text: 'hello' }),
    (error) => {
      assert.ok(error instanceof SendFailure);
      assert.equal(error.deliveryUnknown, false);
      assert.equal(error.retryAfterMs, 3000);
      return true;
    },
  );
  await assert.rejects(
    f.adapter.send({ chatId: groupId, text: 'x'.repeat(26_000) }),
    (error) => {
      assert.ok(error instanceof SendFailure);
      assert.equal(error.deliveryUnknown, true);
      assert.equal(error.parts.length, 5);
      return true;
    },
  );
  assert.equal(count, 3);
});

test('retries a push server error with the same UUID and recognizes prior acceptance', async (t) => {
  const keys: (string | null)[] = [];
  const f = await fixture(
    t,
    fakeApi(({ path, headers }) => {
      if (!path.endsWith('/push')) return;
      keys.push(headers.get('X-Line-Retry-Key'));
      if (keys.length === 1) return Response.json({}, { status: 503 });
      return Response.json(
        { sentMessages: [{ id: '90071992547409930' }] },
        {
          status: 409,
          headers: { 'X-Line-Accepted-Request-Id': 'original' },
        },
      );
    }),
  );
  const receipt = await f.adapter.send({ chatId: userId, text: 'one push' });
  assert.equal(receipt.messageId, '90071992547409930');
  assert.equal(keys.length, 2);
  assert.ok(keys[0]);
  assert.equal(keys[1], keys[0]);
});

test('typing calls the loading endpoint in direct messages only and logs failures', async (t) => {
  const f = await fixture(
    t,
    fakeApi(({ path }) =>
      path.endsWith('/loading/start')
        ? Response.json({ message: 'Invalid chatId' }, { status: 400 })
        : undefined,
    ),
  );
  const signal = new AbortController().signal;
  for (const chatId of [userId, groupId, roomId])
    f.adapter.typing({ chatId }, signal);
  await waitFor(() =>
    f.api.calls.some(({ path }) => path.endsWith('/loading/start')),
  );
  const loading = f.api.calls.filter(({ path }) =>
    path.endsWith('/loading/start'),
  );
  assert.equal(loading.length, 1);
  assert.equal(loading[0]?.body?.chatId, userId);
  await waitFor(() => f.errors.length > 0);
  assert.equal(f.errors[0]?.event, 'line.typing_failed');
  const error = f.errors[0]?.error;
  assert.ok(error instanceof LineApiError);
  // The log keeps the reason LINE gave, not only the status.
  assert.match(error.message, /HTTP 400: .*Invalid chatId/);
});

test('LINE logs the full error when an inbound event cannot be delivered', async (t) => {
  const failure = new Error('Gateway rejected the event', {
    cause: new Error('database is locked'),
  });
  const f = await fixture(t, fakeApi(), {
    emit: () => Promise.reject(failure),
  });
  const event = message('m-fail', { type: 'user', userId }, { text: 'hi' });
  assert.equal(await f.post([event]), 200);
  await waitFor(() => f.errors.length > 0);
  assert.deepEqual(f.errors, [
    { event: 'line.event_emit_failed', error: failure },
  ]);
});

test('LINE keeps the network failure as the cause of an API error', async (t) => {
  const drop = new TypeError('Simulated connection drop');
  const f = await fixture(
    t,
    fakeApi(({ path }) => {
      if (path.endsWith('/push')) throw drop;
      return undefined;
    }),
  );
  await assert.rejects(
    f.adapter.send({ chatId: groupId, text: 'hello' }),
    (error) => {
      assert.ok(error instanceof SendFailure);
      assert.ok(error.cause instanceof LineApiError);
      assert.equal(error.cause.cause, drop);
      return true;
    },
  );
});

test('LINE instances share a listener and keep routes, credentials, and event state separate across reloads', async (t) => {
  const { ingress, port } = await fakeIngress(t);
  const host = '127.0.0.1';
  const address = `${host}:${port}`;
  const otherSecret = 'test-second-secret';
  const otherToken = 'test-second-access-token';
  const firstApi = fakeApi();
  const otherApi = fakeApi(undefined, otherToken);
  const first = new LineAdapter(firstApi, 'main', {
    secret,
    token,
    ingress,
    mediaHost: unusedMediaHost,
    postbackDirectory: await tempDirectory(t),
  });
  const other = new LineAdapter(otherApi, 'other:bot', {
    secret: otherSecret,
    token: otherToken,
    ingress,
    mediaHost: unusedMediaHost,
    postbackDirectory: await tempDirectory(t),
  });
  t.after(async () => {
    await Promise.all([first.stop(), other.stop()]);
  });
  const firstEvents: string[] = [];
  const otherEvents: string[] = [];
  const context = (events: string[]): AdapterContext => ({
    async emit(event) {
      assert.equal(event.type, 'message');
      events.push(event.messageId);
    },
  });
  await Promise.all([
    first.start(context(firstEvents)),
    other.start(context(otherEvents)),
  ]);
  const post = async (path: string, key: string, id: string) => {
    const body = JSON.stringify({ events: [message(id)] });
    const signature = createHmac('sha256', key).update(body).digest('base64');
    const response = await fetch(`http://${address}${path}`, {
      method: 'POST',
      body,
      headers: { 'x-line-signature': signature },
    });
    await response.arrayBuffer();
    return response.status;
  };
  assert.equal(await post('/line/other%3Abot/webhook', secret, 'initial'), 401);
  assert.equal(await post('/line/main/', otherSecret, 'initial'), 401);
  assert.equal(await post('/line/main/', secret, 'initial'), 200);
  assert.equal(
    await post('/line/other%3Abot?query=1', otherSecret, 'initial'),
    200,
  );
  await waitFor(() => firstEvents.length === 1 && otherEvents.length === 1);
  await Promise.all(
    [first, other].map((adapter) =>
      adapter.send({ chatId: userId, text: 'reply', replyTo: 'initial' }),
    ),
  );
  assert.equal(firstApi.calls.at(-1)?.body?.replyToken, 'token-initial');
  assert.equal(otherApi.calls.at(-1)?.body?.replyToken, 'token-initial');

  await first.stop();
  assert.equal(await post('/line/main/', secret, 'while-stopped'), 404);
  assert.equal(
    await post('/line/other%3Abot/', otherSecret, 'while-stopped'),
    200,
  );
  await first.start(context(firstEvents));
  assert.equal(await post('/line/main/', secret, 'after-reload'), 200);
  await waitFor(() => firstEvents.length === 2 && otherEvents.length === 2);
  assert.deepEqual(firstEvents, ['initial', 'after-reload']);
  assert.deepEqual(otherEvents, ['initial', 'while-stopped']);
  await Promise.all([first.stop(), other.stop()]);
  assert.equal(await post('/line/other%3Abot/', otherSecret, 'stopped'), 404);
});

test('LINE reports ingress bind failures and honors startup cancellation', async (t) => {
  const { ingress } = await fakeIngress(t);
  const api = fakeApi();
  const ctx: AdapterContext = { async emit() {} };
  const options = {
    secret,
    token,
    ingress,
    mediaHost: unusedMediaHost,
    postbackDirectory: await tempDirectory(t),
  };
  const busy = new LineAdapter(api, 'busy', {
    ...options,
    ingress: {
      ...ingress,
      async register() {
        throw Object.assign(new Error('busy'), { code: 'EADDRINUSE' });
      },
    },
  });
  await assert.rejects(
    busy.start(ctx),
    (error) =>
      error instanceof PlatformStartError &&
      /already in use/.test(error.message),
  );
  const controller = new AbortController();
  const entered = Promise.withResolvers<void>();
  const cancelled = new LineAdapter(
    {
      fetch: async (_input, init) => {
        const signal = init?.signal;
        assert.ok(signal);
        entered.resolve();
        return new Promise<Response>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), {
            once: true,
          });
        });
      },
    },
    'cancelled',
    options,
  );
  t.after(() => cancelled.stop());
  const starting = cancelled.start({ ...ctx, signal: controller.signal });
  await entered.promise;
  controller.abort();
  await assert.rejects(starting, { name: 'AbortError' });
});

test('setup saves the chosen push mode and rejects other answers', async () => {
  const step = line.setupSteps?.find(({ id }) => id === 'push');
  assert.ok(step);
  for (const answer of ['auto', 'ask', 'never', 'maybe']) {
    let patch: Parameters<SetupContext['writeConfig']>[0] | undefined;
    const prompts: Parameters<SetupContext['prompt']>[0][] = [];
    const context: Pick<
      SetupContext,
      'entry' | 'locale' | 'prompt' | 'writeConfig'
    > = {
      entry: { id: 'main', kind: 'line' },
      locale: 'zh-TW',
      prompt: async (options) => {
        prompts.push(options);
        return answer;
      },
      writeConfig: (value) => {
        patch = value;
      },
    };
    const run = Promise.resolve(step.run(context as SetupContext));
    if (answer === 'maybe') {
      await assert.rejects(run, SetupError);
      continue;
    }
    await run;
    assert.deepEqual(patch, { entry: { push: answer } });
    assert.deepEqual(
      prompts[0]?.choices?.map(({ value }) => value),
      ['auto', 'ask', 'never'],
    );
    assert.match(prompts[0]!.text, /推播/);
  }
  const schema = line.configSchema as {
    properties: Record<string, unknown>;
  };
  assert.deepEqual(schema.properties.push, {
    type: 'string',
    enum: ['auto', 'ask', 'never'],
    default: 'auto',
  });
});

test('push auto pushes when a reply token expired, is missing, or was rejected', async (t) => {
  const api = fakeApi(({ body, path }) =>
    path.endsWith('/reply') && body?.replyToken === 'token-invalid'
      ? Response.json({ message: 'Invalid reply token' }, { status: 400 })
      : undefined,
  );
  const f = await fixture(t, api, { push: 'auto', replyTokenTtlMs: 10 });
  await f.post([message('old')]);
  await f.waitFor(1);
  f.advance(10);
  const expired = await f.adapter.send({
    chatId: userId,
    replyTo: 'old',
    text: 'expired',
  });
  assert.equal(expired.parts?.[0]?.metered, true);
  await f.adapter.send({ chatId: userId, text: 'no token' });
  await f.post([message('invalid')]);
  await f.waitFor(2);
  await f.adapter.send({ chatId: userId, replyTo: 'invalid', text: 'x' });
  assert.deepEqual(
    api.calls
      .filter(({ path }) => path.includes('/message/'))
      .map(({ path, body }) => [path.split('/').at(-1), body?.replyToken]),
    [
      ['push', undefined],
      ['push', undefined],
      ['reply', 'token-invalid'],
      ['push', undefined],
    ],
  );
});

for (const mode of ['ask', 'never'] as const) {
  test(`push ${mode} withholds pushes for expired, missing, rejected, and overflowing replies`, async (t) => {
    const api = fakeApi(({ body, path }) =>
      path.endsWith('/reply') && body?.replyToken === 'token-invalid'
        ? Response.json({ message: 'Invalid reply token' }, { status: 400 })
        : undefined,
    );
    const f = await fixture(t, api, { push: mode, replyTokenTtlMs: 10 });
    await f.post([message('old')]);
    await f.waitFor(1);
    f.advance(10);
    const withheld = async (
      send: Promise<unknown>,
      reason: PushWithheld['reason'],
      remaining: number,
      delivered = 0,
    ) => {
      const error = await send.then(
        () => assert.fail('Expected the push to be withheld'),
        (error: unknown) => error,
      );
      assert.ok(error instanceof PushWithheld);
      assert.equal(error.mode, mode);
      assert.equal(error.reason, reason);
      assert.equal(error.deliveryUnknown, false);
      assert.equal(error.remaining.length, remaining);
      assert.equal(error.parts.length, delivered);
      return error;
    };
    // An expired token does not push without approval.
    const expired = await withheld(
      f.adapter.send({ chatId: userId, replyTo: 'old', text: 'expired' }),
      'reply-token-expired',
      1,
    );
    assert.deepEqual(expired.remaining, [{ text: 'expired' }]);
    assert.equal(expired.textLength, 'expired'.length);
    await withheld(
      f.adapter.send({ chatId: userId, text: 'no token' }),
      'no-reply-token',
      1,
    );
    await f.post([message('invalid')]);
    await f.waitFor(2);
    await withheld(
      f.adapter.send({ chatId: userId, replyTo: 'invalid', text: 'rejected' }),
      'reply-failed',
      1,
    );
    assert.equal(f.errors.at(-1)?.event, 'line.reply_failed');
    await f.post([message('long')]);
    await f.waitFor(3);
    const long = 'a'.repeat(5000 * 5 + 10);
    const overflow = await withheld(
      f.adapter.send({ chatId: userId, replyTo: 'long', text: long }),
      'reply-limit',
      1,
      5,
    );
    assert.equal(overflow.textLength, 10);
    assert.ok(!api.calls.some(({ path }) => path.endsWith('/push')));

    // Approval covers exactly the withheld content.
    const receipt = await f.adapter.send(
      { chatId: userId, replyTo: 'old', text: 'expired' },
      { approvedPush: true, parts: expired.remaining },
    );
    assert.equal(receipt.parts?.[0]?.metered, true);
    const pushes = api.calls.filter(({ path }) => path.endsWith('/push'));
    assert.deepEqual(
      pushes.map(({ body }) =>
        body?.messages?.map((m) => m.type === 'text' && m.text),
      ),
      [['expired']],
    );
  });

  test(`push ${mode} keeps queued media for the approved push`, async (t) => {
    const f = await fixture(t, fakeApi(), { push: mode });
    const media = await f.adapter.sendSticker(
      { chatId: userId, fileId: '52002734' },
      new AbortController().signal,
    );
    assert.ok('queued' in media);
    const error = await f.adapter
      .send({ chatId: userId, text: '' }, { media: [media] })
      .catch((error: unknown) => error);
    assert.ok(error instanceof PushWithheld);
    assert.deepEqual(error.remaining, [{ media }]);
    const receipt = await f.adapter.send(
      { chatId: userId, text: '' },
      { approvedPush: true, media: [media], parts: error.remaining },
    );
    assert.equal(receipt.parts?.[0]?.mediaId, media.id);
  });

  test(`push ${mode} still pushes approval cards`, async (t) => {
    const api = fakeApi();
    const f = await fixture(t, api, { push: mode });
    const receipt = await f.adapter.send({
      chatId: userId,
      text: 'Approve this?',
      approval: true,
    });
    assert.equal(receipt.parts?.[0]?.metered, true);
    assert.deepEqual(
      api.calls
        .filter(({ path }) => path.includes('/message/'))
        .map(({ path }) => path.split('/').at(-1)),
      ['push'],
    );
  });

  test(`push ${mode} drops approval feedback that cannot use a reply token`, async (t) => {
    const f = await fixture(t, fakeApi(), { push: mode });
    await f.adapter.respondToApproval({
      chatId: groupId,
      messageId: 'card',
      decision: 'deny',
      decisionText: '❌ Denied',
      notice: '❌ Denied',
    });
    assert.ok(!f.api.calls.some(({ path }) => path.endsWith('/push')));
    assert.deepEqual(f.warnings, ['line.push_withheld']);
  });

  test(`push ${mode} answers a typed denial with its reply token`, async (t) => {
    const f = await fixture(t, fakeApi(), { push: mode });
    await f.post([message('typed-deny')]);
    await f.waitFor(1);
    const response = await f.adapter.respondToApproval({
      chatId: userId,
      messageId: 'card',
      decision: 'deny',
      decisionText: '❌ 已拒絕',
      notice: '❌ 已拒絕',
      replyTo: 'typed-deny',
    });
    assert.deepEqual(
      f.api.calls
        .filter(({ path }) => /\/(?:reply|push)$/u.test(path))
        .map(({ body }) => body),
      [
        {
          messages: [{ type: 'text', text: '❌ 已拒絕' }],
          replyToken: 'token-typed-deny',
        },
      ],
    );
    assert.equal(response?.sent?.length, 1);
    assert.deepEqual(f.warnings, []);
  });
}

test('push auto still pushes the feedback of a typed denial', async (t) => {
  const f = await fixture(t);
  await f.post([message('typed-deny')]);
  await f.waitFor(1);
  await f.adapter.respondToApproval({
    chatId: userId,
    messageId: 'card',
    decision: 'deny',
    decisionText: '❌ 已拒絕',
    notice: '❌ 已拒絕',
    replyTo: 'typed-deny',
  });
  assert.deepEqual(
    f.api.calls
      .filter(({ path }) => /\/(?:reply|push)$/u.test(path))
      .map(({ body }) => body),
    [{ messages: [{ type: 'text', text: '❌ 已拒絕' }], to: userId }],
  );
});

test('setup hides credentials, validates the token, and confirms the bot', async () => {
  const api = fakeApi();
  const entry: PluginInstanceConfig = { id: 'main', kind: 'line' };
  const outputs: string[] = [];
  const prompts: Parameters<SetupContext['prompt']>[0][] = [];
  const writes = new Map<string, string>();
  let patch: Parameters<SetupContext['writeConfig']>[0] | undefined;
  const context: SetupContext = {
    entry,
    arch: process.arch,
    platform: process.platform,
    workspace: '/unused',
    runtimeDir: '/runtime/platform-line',
    fetch: api.fetch,
    signal: new AbortController().signal,
    runCheck: async () => assert.fail('Unexpected check'),
    runCommand: async () => assert.fail('Unexpected command'),
    record() {},
    recordCredential: () => assert.fail('Unexpected external credential'),
    stageLogin: () => assert.fail('Unexpected login staging'),
    testTurn: async () => assert.fail('Unexpected test turn'),
    install: async () => assert.fail('Unexpected install'),
    credential: (name) => writes.get(name),
    async prompt(options) {
      prompts.push(options);
      return [secret, token, 'yes'][(prompts.length - 1) % 3]!;
    },
    async show(text) {
      outputs.push(text);
    },
    writeCredential(key, value) {
      writes.set(key, value);
    },
    writeConfig(value) {
      patch = value;
    },
  };
  const setup = line.setupSteps?.[0];
  assert.ok(setup);
  assert.deepEqual(
    line.setupSteps?.map(({ id }) => id),
    ['credentials', 'push'],
  );
  assert.deepEqual(line.credentialNames?.(entry), [
    'LINE_CHANNEL_SECRET',
    'LINE_CHANNEL_ACCESS_TOKEN',
  ]);
  const rejected = fakeApi(() =>
    Response.json({ message: token }, { status: 401 }),
  );
  await assert.rejects(
    async () =>
      setup.run({
        ...context,
        fetch: rejected.fetch,
        prompt: async ({ text }) => (text.includes('secret') ? secret : token),
      }),
    (error) => error instanceof SetupError && !error.message.includes(token),
  );
  assert.equal(writes.size, 0);
  await setup.run(context);
  assert.deepEqual(
    prompts.map(({ secret }) => !!secret),
    [true, true, false],
  );
  assert.match(prompts[2]!.text, /Test Bot/);
  assert.deepEqual(
    prompts[2]?.choices?.map(({ value }) => value),
    ['yes', 'no'],
  );
  assert.deepEqual([...writes.values()], [secret, token]);
  assert.deepEqual(line.credentialNames?.({ ...entry, ...patch?.entry }), [
    ...writes.keys(),
  ]);
  assert.ok(!outputs.join(' ').includes(secret));
  assert.ok(!outputs.join(' ').includes(token));
  const checks = await line.checks?.({
    ...context,
    entry: { ...entry, ...patch?.entry },
    webhookIngress: {
      ...publicIngress('https://hooks.example.com'),
      status: () => ({
        state: 'failed',
        reason: 'Public route is unavailable.',
      }),
    },
  });
  assert.deepEqual(
    checks?.find(({ id }) => id === 'line-token'),
    {
      id: 'line-token',
      title: 'LINE channel access token',
      capabilities: ['platform'],
      status: 'ok',
      detail: 'LINE accepted the channel access token.',
      localized: {
        'zh-TW': {
          title: 'LINE 頻道存取權杖',
          detail: 'LINE 已接受頻道存取權杖。',
        },
      },
    },
  );
  assert.equal(checks?.find(({ id }) => id === 'line-webhook')?.status, 'fail');
  assert.equal(
    checks?.find(({ id }) => id === 'line-webhook')?.detail,
    'Public route is unavailable.',
  );
  const checking = {
    ...publicIngress('https://hooks.example.com'),
    status: () => ({ state: 'checking' as const }),
  };
  const startup = await line.checks?.({
    ...context,
    entry: { ...entry, ...patch?.entry },
    startup: true,
    webhookIngress: checking,
  });
  assert.equal(
    startup?.find(({ id }) => id === 'line-webhook'),
    undefined,
    'startup skips the endpoint check while the ingress probe is pending',
  );
  const manual = await line.checks?.({
    ...context,
    entry: { ...entry, ...patch?.entry },
    webhookIngress: checking,
  });
  assert.equal(manual?.find(({ id }) => id === 'line-webhook')?.status, 'fail');
});

test('the LINE adapter points the LINE webhook at its URL once the ingress base URL is known', async (t) => {
  const endpointPath = '/v2/bot/channel/webhook/endpoint';
  const base = 'https://hooks.example.test';
  const expected = `${base}/line/line-5d1dc2/`;
  for (const scenario of [
    { current: `${base}/line/5d1dc2/`, methods: ['GET', 'PUT'] },
    { current: undefined, methods: ['GET', 'PUT'] },
    { current: expected, methods: ['GET'] },
    { current: `${base}/line/5d1dc2/`, methods: ['GET', 'PUT'], fails: true },
  ]) {
    const { ingress } = await fakeIngress(t);
    let status: WebhookStatus = { state: 'checking' };
    const listeners = new Set<() => void>();
    Object.assign(ingress, {
      status: () => status,
      onStatus(listener: () => void, signal: AbortSignal) {
        listeners.add(listener);
        signal.addEventListener('abort', () => listeners.delete(listener));
      },
    });
    let current = scenario.current;
    const api = fakeApi(({ body, method, path }) => {
      if (path !== endpointPath) return;
      if (method === 'GET')
        return current === undefined
          ? Response.json({}, { status: 404 })
          : Response.json({ endpoint: current, active: true });
      assert.equal(method, 'PUT');
      assert.deepEqual(body, { endpoint: expected });
      if (scenario.fails)
        return Response.json({ message: 'Invalid webhook' }, { status: 400 });
      current = expected;
      return Response.json({});
    });
    const adapter = new LineAdapter(api, 'line-5d1dc2', {
      secret,
      token,
      ingress,
      mediaHost: unusedMediaHost,
      postbackDirectory: await tempDirectory(t),
    });
    t.after(() => adapter.stop());
    const infos: (string | undefined)[] = [];
    const warnings: string[] = [];
    const errors: [string, unknown][] = [];
    await adapter.start({
      async emit() {},
      logInfo: (event, fields) => infos.push(`${event} ${fields?.reason}`),
      logWarning: (event, reason) => warnings.push(`${event} ${reason}`),
      logError: (event, error) => errors.push([event, error]),
    });
    assert.equal(await adapter.webhookEndpointSettled(), undefined);
    const endpointCalls = () =>
      api.calls.filter(({ path }) => path === endpointPath);
    assert.deepEqual(endpointCalls(), [], 'Unknown base URL: nothing to set');

    status = { state: 'ok', baseUrl: base };
    for (const listener of listeners) listener();
    assert.equal(
      await adapter.webhookEndpointSettled(),
      scenario.methods.includes('PUT') && !scenario.fails
        ? scenario.current
        : undefined,
      'The adapter reports the endpoint it replaced',
    );
    assert.deepEqual(
      endpointCalls().map(({ method }) => method ?? 'GET'),
      scenario.methods,
    );
    assert.deepEqual(warnings, [], 'An earlier URL on the base URL is ours');
    if (scenario.fails) {
      assert.deepEqual(infos, []);
      assert.equal(errors[0]?.[0], 'line.webhook_endpoint_failed');
      assert.ok(errors[0]?.[1] instanceof Error);
    } else {
      assert.deepEqual(errors, []);
      assert.deepEqual(
        infos,
        scenario.methods.includes('PUT')
          ? [
              `line.webhook_endpoint_updated old: ${scenario.current ?? '(none)'}; new: ${expected}`,
            ]
          : [],
      );
      // A later status change reads the endpoint again but leaves a match.
      const before = endpointCalls().length;
      for (const listener of listeners) listener();
      await adapter.webhookEndpointSettled();
      assert.deepEqual(
        endpointCalls()
          .slice(before)
          .map(({ method }) => method ?? 'GET'),
        ['GET'],
      );
      // Something else takes the endpoint over; the next change repairs it.
      const foreign = 'https://other.example.test/line/line-5d1dc2/';
      current = foreign;
      for (const listener of listeners) listener();
      assert.equal(await adapter.webhookEndpointSettled(), foreign);
      assert.deepEqual(
        endpointCalls()
          .slice(before + 1)
          .map(({ method }) => method ?? 'GET'),
        ['GET', 'PUT'],
      );
      assert.equal(current, expected);
      assert.deepEqual(warnings, [
        `line.webhook_endpoint_updated old: ${foreign}; new: ${expected}`,
      ]);
      assert.equal(infos.length, scenario.methods.includes('PUT') ? 1 : 0);
    }
    await adapter.stop();
    assert.equal(listeners.size, 0, 'Stopping ends the subscription');
  }
});

test('LINE completion sets the endpoint without asking, then tests it', async () => {
  const endpoint = 'https://webhooks.example.com/teams/line/main/';
  const endpointPath = '/v2/bot/channel/webhook/endpoint';
  const testPath = '/v2/bot/channel/webhook/test';
  const completion = line.setupComplete;
  assert.ok(completion);
  assert.deepEqual(completion.asks, []);
  for (const scenario of [
    {
      current: endpoint,
      active: true,
      methods: ['GET', 'POST'],
      testSuccess: true,
      summary: /已接上.*LINE 測試通過/,
      reminder: false,
    },
    {
      current: endpoint,
      active: false,
      methods: ['GET', 'POST'],
      testSuccess: true,
      summary: /已接上.*LINE 測試通過/,
      reminder: true,
    },
    {
      // The started adapter replaced the old endpoint before completion read it.
      current: endpoint,
      active: true,
      adapterReplaced: 'https://old.example.com/',
      methods: ['GET', 'POST'],
      testSuccess: true,
      summary:
        /LINE 測試通過）\n已取代原本的網址：https:\/\/old\.example\.com\//,
      reminder: false,
    },
    {
      current: 'https://old.example.com/',
      methods: ['GET', 'PUT', 'POST'],
      testSuccess: true,
      summary:
        /LINE 測試通過）\n已取代原本的網址：https:\/\/old\.example\.com\//,
      reminder: true,
    },
    {
      current: 'https://old.example.com/',
      methods: ['GET', 'PUT'],
      saveFails: true,
      testSuccess: false,
      summary: /LINE 無法儲存 Webhook 網址/,
      reminder: false,
    },
    {
      current: undefined,
      methods: ['GET', 'PUT', 'POST'],
      testSuccess: true,
      summary: /已接上.*LINE 測試通過/,
      reminder: true,
    },
    {
      current: '',
      methods: ['GET', 'PUT', 'POST'],
      testSuccess: false,
      summary: /測試未通過/,
      reminder: false,
    },
  ]) {
    const api = fakeApi(({ body, method, path }) => {
      if (method === 'GET') {
        assert.equal(path, endpointPath);
        return scenario.current !== undefined
          ? Response.json({
              endpoint: scenario.current,
              active: scenario.active,
            })
          : Response.json({}, { status: 404 });
      }
      assert.deepEqual(body, { endpoint });
      if (method === 'PUT') {
        assert.equal(path, endpointPath);
        return scenario.saveFails
          ? Response.json({ message: 'Invalid webhook' }, { status: 400 })
          : Response.json({});
      }
      assert.equal(path, testPath);
      return Response.json({ success: scenario.testSuccess });
    });
    const errors: [string, unknown][] = [];
    let settled = false;
    const adapter =
      'adapterReplaced' in scenario
        ? Object.assign(
            new LineAdapter(api, 'main', {
              secret,
              token,
              ingress: publicIngress('https://webhooks.example.com/teams'),
              mediaHost: unusedMediaHost,
              postbackDirectory: '/unused',
            }),
            {
              async webhookEndpointSettled() {
                await new Promise((done) => setTimeout(done, 20));
                settled = true;
                return scenario.adapterReplaced;
              },
            },
          )
        : undefined;
    const fetch: typeof api.fetch = async (...args) => {
      if (adapter) assert.ok(settled, 'Completion waits for the adapter sync');
      return api.fetch(...args);
    };
    const summary = await completion.run({
      adapter,
      logError: (event, error) => errors.push([event, error]),
      arch: process.arch,
      platform: process.platform,
      workspace: '/unused',
      runtimeDir: '/runtime/platform-line',
      entry: { id: 'main', kind: 'line' },
      webhookIngress: publicIngress('https://webhooks.example.com/teams'),
      locale: 'zh-TW',
      fetch,
      signal: AbortSignal.timeout(2000),
      runCommand: async () => assert.fail('Unexpected command'),
      credential: () => token,
      prompt: async () => assert.fail('The endpoint is set without asking'),
    });
    assert.match(plainSetupText(summary), scenario.summary);
    // Chat links exactly the webhook URL.
    if (scenario.testSuccess)
      assert.ok(chatSetupText(summary).text.includes(`<${endpoint}>`));
    assert.deepEqual(
      errors.map(([event]) => event),
      scenario.saveFails ? ['line.webhook_endpoint_failed'] : [],
    );
    if (scenario.saveFails)
      assert.ok(errors[0]?.[1] instanceof Error, 'The full error is logged');
    if (scenario.testSuccess)
      assert.ok(
        plainSetupText(summary).includes(endpoint + ' （LINE 測試通過）'),
      );
    assert.equal(
      plainSetupText(summary).includes('Use webhook'),
      scenario.reminder,
    );
    if (!scenario.testSuccess) {
      assert.doesNotMatch(summary, /已接上/);
      assert.match(summary, /已儲存.*\/ingress check/);
    }
    assert.deepEqual(
      api.calls.map(({ method }) => method),
      scenario.methods,
    );
  }
});

const tinyPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jL1sAAAAASUVORK5CYII=',
  'base64',
);
const webPng = Buffer.concat([
  tinyPng,
  Buffer.alloc(3 * 1024 ** 2 - tinyPng.length),
]);
const imageUrl = 'https://images.example.test/picture?signature=test';

test('LINE queues validated stickers, replies with final text and pushes overflow', async (t) => {
  const f = await fixture(t);
  assert.equal(f.adapter.capabilities.reactions, undefined);
  assert.equal(f.adapter.capabilities.files?.mp4Only, true);
  const sticker = f.adapter.searchStickers('apology bow', 1)[0];
  assert.ok(sticker?.packageId);
  assert.match(sticker.description, /apology/);
  assert.equal(f.adapter.searchStickers('1993', 1)[0]?.fileId, '1993');
  const signal = AbortSignal.timeout(3000);
  const destination = { chatId: userId, replyTo: '71' };
  await f.post([message('71')]);
  await f.waitFor(1);
  await assert.rejects(
    f.adapter.sendSticker({ ...destination, fileId: '1234567' }, signal),
    /official sendable stickers/,
  );
  await assert.rejects(
    f.adapter.sendSticker(
      { ...destination, ...sticker, packageId: '1' },
      signal,
    ),
    /official sendable stickers/,
  );
  const queued = await Promise.all(
    Array.from({ length: 5 }, () =>
      f.adapter.sendSticker(
        {
          ...destination,
          fileId: sticker.fileId,
          packageId: sticker.packageId,
        },
        signal,
      ),
    ),
  );
  assert.ok(
    f.api.calls.every(
      ({ path }) => !path.endsWith('/reply') && !path.endsWith('/push'),
    ),
  );
  const to = { chatId: groupId, replyTo: '71', text: '' };
  await assert.rejects(
    f.adapter.send(to, { media: [queued[0]!] }),
    (error: unknown) =>
      error instanceof SendFailure &&
      /different reply/.test(String(error.cause)),
  );
  const receipt = await f.adapter.send(
    { ...destination, text: 'Here are your stickers' },
    { media: queued },
  );
  const requests = f.api.calls.filter(
    ({ path }) => path.endsWith('/reply') || path.endsWith('/push'),
  );
  assert.deepEqual(
    requests.map(({ path }) => path),
    ['/v2/bot/message/reply', '/v2/bot/message/push'],
  );
  assert.equal(requests[0]?.body?.replyToken, 'token-71');
  assert.deepEqual(
    requests.map(({ body }) => body?.messages?.map(({ type }) => type)),
    [['text', 'sticker', 'sticker', 'sticker', 'sticker'], ['sticker']],
  );
  assert.deepEqual(requests[1]?.body?.messages?.[0], {
    type: 'sticker',
    stickerId: sticker.fileId,
    packageId: sticker.packageId,
  });
  assert.deepEqual(
    receipt.parts
      .slice(1)
      .map(({ mediaId, messageId }) => [mediaId, messageId]),
    queued.map(({ id }, i) => [id, String(i + 2)]),
  );
});

test('LINE media-only delivery serves repeated and concurrent GETs and HEAD', async (t) => {
  const f = await fixture(t, fakeApi(), { publicMedia: true });
  await f.post([message('72')]);
  await f.waitFor(1);
  const signal = AbortSignal.timeout(3000);
  const destination = { chatId: userId, replyTo: '72' };
  const large = {
    ...destination,
    file: { name: 'large.png', bytes: Buffer.alloc(10 * 1024 ** 2 + 1) },
    preview: () => assert.fail('unexpected preview'),
  };
  await assert.rejects(f.adapter.sendImage(large, signal), /10 MB size limit/);
  await assert.rejects(
    f.adapter.sendFile(
      { ...large, file: { ...large.file, bytes: tinyPng } },
      signal,
    ),
    /MP4 video files only/,
  );
  const queued = await f.adapter.sendImage(
    { ...large, file: { name: 'small.png', bytes: tinyPng } },
    signal,
  );
  const mp4 = Buffer.from('0000ftypmp42synthetic test video');
  const video = await f.adapter.sendFile(
    {
      ...destination,
      file: { name: 'clip.mp4', bytes: mp4 },
      async preview() {
        return { bytes: tinyPng, mime: 'image/png' };
      },
    },
    signal,
  );
  const receipt = await f.adapter.send(
    { ...destination, text: '' },
    { media: [queued, video] },
  );
  assert.equal(receipt.messageId, '1');
  assert.equal(receipt.parts[0]?.mediaId, queued.id);
  const reply = f.api.calls.find(({ path }) => path.endsWith('/reply'));
  const [sent, sentVideo] = reply?.body?.messages ?? [];
  assert.equal(sent?.type, 'image');
  assert.equal(sentVideo?.type, 'video');
  assert.match(
    sent.originalContentUrl,
    /^https:\/\/hooks\.example\.test\/line\/main\/media\/[A-Za-z0-9_-]{32}$/,
  );
  assert.notEqual(sent.previewImageUrl, sent.originalContentUrl);
  const path = new URL(sent.originalContentUrl).pathname;
  const previewPath = new URL(sent.previewImageUrl).pathname;
  const fetchLocal = (pathname: string, method = 'GET') =>
    fetch(f.base + pathname, { method });
  const verify = async (response: Response, maxAge: number, body = tinyPng) => {
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'image/png');
    assert.equal(
      response.headers.get('content-length'),
      String(tinyPng.length),
    );
    assert.equal(
      response.headers.get('cache-control'),
      `public, max-age=${maxAge}, immutable`,
    );
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), body);
  };
  const maxAge = 14 * 24 * 60 * 60;
  const responses = await Promise.all([
    fetchLocal(path),
    fetchLocal(path),
    fetchLocal(previewPath, 'HEAD'),
  ]);
  await verify(responses[0]!, maxAge);
  await verify(responses[1]!, maxAge);
  await verify(responses[2]!, maxAge, Buffer.alloc(0));
  f.advance(601_500);
  await verify(await fetchLocal(path), maxAge - 602);
  await verify(await fetchLocal(previewPath), maxAge - 602);
  const videoResponse = await fetchLocal(
    new URL(sentVideo.originalContentUrl).pathname,
  );
  assert.equal(videoResponse.headers.get('content-type'), 'video/mp4');
  assert.deepEqual(Buffer.from(await videoResponse.arrayBuffer()), mp4);
  await waitFor(() => f.info.length >= 6);
  assert.deepEqual(
    f.info.sort((a, b) =>
      String(a[1]?.method).localeCompare(String(b[1]?.method)),
    ),
    [
      ...Array.from({ length: 5 }, () => [
        'line.media_served',
        { method: 'GET' },
      ]),
      ['line.media_served', { method: 'HEAD' }],
    ],
  );

  for (const invalid of [
    '/line/main/media/' + 'a'.repeat(32),
    path + '.json',
    path + '/',
  ]) {
    assert.equal((await fetchLocal(invalid)).status, 404);
  }
  const traversalStatus = await new Promise<number | undefined>(
    (resolve, reject) => {
      const url = new URL(f.base);
      get(
        url,
        { path: path.replace('/media/', '/media/extra/../') },
        (response) => {
          response.resume().on('end', () => resolve(response.statusCode));
        },
      ).on('error', reject);
    },
  );
  assert.equal(traversalStatus, 404);
  assert.equal((await fetchLocal(path, 'POST')).status, 404);
  f.advance(maxAge * 1000);
  const expired = await fetchLocal(path);
  assert.equal(expired.status, 404);
  assert.equal(expired.headers.get('cache-control'), 'no-store');
  assert.deepEqual(f.info.slice(6), [
    ...Array.from({ length: 4 }, () => [
      'line.media_miss',
      { reason: 'unknown' },
    ]),
    ['line.media_miss', { reason: 'method' }],
    ['line.media_miss', { reason: 'expired' }],
  ]);
});

test('LINE queues AAC audio and hosts it with the original duration and retention', async (t) => {
  const f = await fixture(t, fakeApi(), { publicMedia: true });
  const destination = { chatId: userId, replyTo: '73' };
  await f.post([message('73')]);
  await f.waitFor(1);
  const signal = AbortSignal.timeout(3000);
  const bytes = Buffer.from('0000ftypM4A synthetic encoded audio');
  const upload = {
    ...destination,
    file: { name: 'speech.m4a', bytes, mime: 'audio/mp4' },
    audioDurationMs: 250,
    preview: () => assert.fail('LINE audio needs no preview'),
  };
  const { maxBytes } = f.adapter.capabilities.audio!;
  assert.equal(maxBytes, 20 * 1024 ** 2);
  await assert.rejects(
    f.adapter.sendAudio({ ...upload, audioDurationMs: 0 }, signal),
    /positive duration/,
  );
  await assert.rejects(
    f.adapter.sendAudio(
      {
        ...upload,
        file: { ...upload.file, bytes: Buffer.alloc(maxBytes + 1) },
      },
      signal,
    ),
    /20 MB size limit/,
  );
  const queued = await f.adapter.sendAudio(upload, signal);
  assert.equal(
    f.api.calls.find(({ path }) => path.endsWith('/reply')),
    undefined,
  );
  const receipt = await f.adapter.send(
    { ...destination, text: '' },
    { media: [queued], signal },
  );
  const reply = f.api.calls.find(({ path }) => path.endsWith('/reply'));
  assert.equal(reply?.body?.replyToken, 'token-73');
  const [audio] = reply?.body?.messages ?? [];
  assert.equal(audio?.type, 'audio');
  const { originalContentUrl } = audio;
  // The receipt names the hosted file, so /forgot can delete it.
  assert.deepEqual(receipt.parts, [
    {
      messageId: '1',
      mediaId: queued.id,
      text: '[audio]',
      hostedMedia: [originalContentUrl],
    },
  ]);
  assert.match(
    originalContentUrl,
    /^https:\/\/hooks\.example\.test\/line\/main\/media\/[A-Za-z0-9_-]{32}$/,
  );
  assert.deepEqual(audio, { type: 'audio', originalContentUrl, duration: 250 });
  const href = f.base + new URL(originalContentUrl).pathname;
  const response = await fetch(href);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'audio/mp4');
  assert.equal(
    response.headers.get('cache-control'),
    'public, max-age=1209600, immutable',
  );
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  f.advance(14 * 24 * 60 * 60_000);
  assert.equal((await fetch(href)).status, 404);
});

test('LINE uses eligible web image URLs and hosts the remaining image parts', async (t) => {
  const maxLengthUrl = imageUrl.padEnd(2000, 'a');
  for (const { bytes, directParts, label, makePreview, sourceUrl } of [
    {
      label: 'HTTPS JPEG at both direct preview limits',
      bytes: Buffer.concat([
        Buffer.from('ffd8ff', 'hex'),
        Buffer.alloc(1024 ** 2 - 3),
      ]),
      sourceUrl: maxLengthUrl,
      directParts: 2,
    },
    {
      label: '3 MiB PNG',
      bytes: webPng,
      sourceUrl: imageUrl,
      directParts: 1,
      makePreview: true,
    },
    {
      label: 'HTTP PNG',
      bytes: tinyPng,
      sourceUrl: imageUrl.replace('https:', 'http:'),
      directParts: 0,
    },
    {
      label: 'URL over the length limit',
      bytes: tinyPng,
      sourceUrl: maxLengthUrl + 'a',
      directParts: 0,
    },
    {
      label: 'GIF',
      bytes: Buffer.from('GIF89a'),
      sourceUrl: imageUrl,
      directParts: 0,
      makePreview: true,
    },
    {
      label: 'WebP',
      bytes: Buffer.from('RIFF\0\0\0\0WEBP'),
      sourceUrl: imageUrl,
      directParts: 0,
      makePreview: true,
    },
    { label: 'workspace PNG', bytes: tinyPng, directParts: 0 },
  ]) {
    await t.test(label, async (t) => {
      const f = await fixture(t, fakeApi(), { publicMedia: directParts < 2 });
      const destination = { chatId: userId };
      let previews = 0;
      const queued = await f.adapter.sendImage(
        {
          ...destination,
          file: { name: 'image', bytes },
          sourceUrl,
          async preview(maxBytes) {
            assert.equal(maxBytes, 1024 ** 2);
            previews++;
            return { bytes: tinyPng, mime: 'image/png' };
          },
        },
        AbortSignal.timeout(3000),
      );
      await f.adapter.send({ ...destination, text: '' }, { media: [queued] });
      const sent = f.api.calls.at(-1)?.body?.messages?.[0];
      assert.equal(sent?.type, 'image');
      for (const [i, url] of [
        sent.originalContentUrl,
        sent.previewImageUrl,
      ].entries()) {
        if (i < directParts) assert.equal(url, sourceUrl);
        else {
          assert.match(
            url,
            /^https:\/\/hooks\.example\.test\/line\/main\/media\//,
          );
          const response = await fetch(f.base + new URL(url).pathname);
          assert.equal(response.status, 200);
          assert.deepEqual(Buffer.from(await response.arrayBuffer()), tinyPng);
        }
      }
      assert.equal(previews, makePreview ? 1 : 0);
      assert.equal(
        (await readdir(f.mediaDirectory)).length,
        (2 - directParts) * 2,
      );
      assert.deepEqual(
        f.info.filter(([event]) => event === 'line.media_direct'),
        directParts
          ? [
              [
                'line.media_direct',
                { original: true, preview: directParts === 2 },
              ],
            ]
          : [],
      );
    });
  }
});

test('LINE releases the hosted preview when a mixed image send fails', async (t) => {
  const api = fakeApi(({ path }) =>
    path.endsWith('/push') ? Response.json({}, { status: 400 }) : undefined,
  );
  const f = await fixture(t, api, { publicMedia: true });
  const destination = { chatId: userId };
  const queued = await f.adapter.sendImage(
    {
      ...destination,
      file: { name: 'picture.png', bytes: webPng },
      sourceUrl: imageUrl,
      async preview() {
        return { bytes: tinyPng, mime: 'image/png' };
      },
    },
    AbortSignal.timeout(3000),
  );
  await assert.rejects(
    f.adapter.send({ ...destination, text: '' }, { media: [queued] }),
    (error) => error instanceof SendFailure && !error.deliveryUnknown,
  );
  const sent = api.calls.at(-1)?.body?.messages?.[0];
  assert.equal(sent?.type, 'image');
  assert.equal(sent.originalContentUrl, imageUrl);
  const preview = await fetch(f.base + new URL(sent.previewImageUrl).pathname);
  assert.equal(preview.status, 404);
  assert.deepEqual(await readdir(f.mediaDirectory), []);
});

test('LINE bundles a valid default preview JPEG under 1 MB', () => {
  assert.equal(sniffImageMime(defaultPreview.bytes), 'image/jpeg');
  assert.deepEqual(imageDimensions(defaultPreview.bytes), {
    subtype: 'jpeg',
    width: 240,
    height: 240,
  });
  assert.ok(defaultPreview.bytes.byteLength < 64 * 1024);
});

/** Hosted preview bytes of each queued image or video, in send order. */
async function sentPreviews(
  f: Awaited<ReturnType<typeof fixture>>,
  media: Parameters<LineAdapter['send']>[1] & {},
) {
  const destination = { chatId: userId };
  await f.adapter.send({ ...destination, text: '' }, media);
  return Promise.all(
    (f.api.calls.at(-1)?.body?.messages ?? []).map(async (sent) => {
      const { previewImageUrl } = sent as { previewImageUrl: string };
      const response = await fetch(f.base + new URL(previewImageUrl).pathname);
      return Buffer.from(await response.arrayBuffer());
    }),
  );
}

test('LINE sends videos and large images with the default preview when host ffmpeg is missing', async (t) => {
  const f = await fixture(t, fakeApi(), { publicMedia: true });
  const signal = AbortSignal.timeout(3000);
  const upload = (name: string, bytes: Buffer, sourceUrl?: string) => ({
    chatId: userId,
    file: { name, bytes },
    ...(sourceUrl && { sourceUrl }),
    async preview(): Promise<never> {
      throw new HostProgramMissing('ffmpeg');
    },
  });
  const video = await f.adapter.sendFile(
    upload('clip.mp4', Buffer.from('0000ftypmp42synthetic test video')),
    signal,
  );
  const image = await f.adapter.sendImage(
    upload(
      'large.jpg',
      Buffer.concat([Buffer.from('ffd8ff', 'hex'), Buffer.alloc(1024 ** 2)]),
    ),
    signal,
  );
  assert.equal(video.missingProgram, 'ffmpeg');
  assert.equal(image.missingProgram, 'ffmpeg');
  assert.deepEqual(await sentPreviews(f, { media: [video, image] }), [
    defaultPreview.bytes,
    defaultPreview.bytes,
  ]);
  for (const bytes of [Buffer.from('GIF89a'), Buffer.from('RIFF\0\0\0\0WEBP')])
    await assert.rejects(
      f.adapter.sendImage(upload('web', bytes, imageUrl), signal),
      (error) =>
        error instanceof HostProgramMissing && error.program === 'ffmpeg',
    );
});

test('LINE uses the preview it prepares when host ffmpeg works', async (t) => {
  const f = await fixture(t, fakeApi(), { publicMedia: true });
  const jpeg = Buffer.from('ffd8ff synthetic preview');
  const video = await f.adapter.sendFile(
    {
      chatId: userId,
      file: {
        name: 'clip.mp4',
        bytes: Buffer.from('0000ftypmp42synthetic test video'),
      },
      async preview() {
        return { bytes: jpeg, mime: 'image/jpeg' };
      },
    },
    AbortSignal.timeout(3000),
  );
  assert.equal(video.missingProgram, undefined);
  assert.deepEqual(await sentPreviews(f, { media: [video] }), [jpeg]);
});

async function sendSmallImage(adapter: LineAdapter, bytes = tinyPng) {
  const destination = { chatId: userId };
  const queued = await adapter.sendImage(
    {
      ...destination,
      file: { name: 'small.png', bytes },
      preview: () => assert.fail('unexpected preview'),
    },
    AbortSignal.timeout(3000),
  );
  return adapter.send({ ...destination, text: '' }, { media: [queued] });
}

function sentMediaPaths(api: ReturnType<typeof fakeApi>) {
  const sent = api.calls.at(-1)?.body?.messages?.[0];
  assert.equal(sent?.type, 'image');
  return [sent.originalContentUrl, sent.previewImageUrl].map(
    (url) => new URL(url).pathname,
  );
}

test('LINE media is released only when send failure confirms non-delivery', async (t) => {
  for (const [status, deliveryUnknown] of [
    [400, false],
    [200, true],
  ] as const) {
    const api = fakeApi(({ path }) =>
      path.endsWith('/push') ? Response.json({}, { status }) : undefined,
    );
    const f = await fixture(t, api, { publicMedia: true });
    await assert.rejects(
      sendSmallImage(f.adapter),
      (error) =>
        error instanceof SendFailure &&
        error.deliveryUnknown === deliveryUnknown,
    );
    assert.equal(
      (await readdir(f.mediaDirectory)).length,
      deliveryUnknown ? 4 : 0,
    );
    for (const path of sentMediaPaths(api)) {
      assert.equal(
        (await fetch(f.base + path, { method: 'HEAD' })).status,
        deliveryUnknown ? 200 : 404,
      );
    }
  }
});

test('LINE conforms to the platform contract', { timeout: 5000 }, async (t) => {
  const chatId = userId;
  const upload = (name: string, bytes: Uint8Array, mime: string) => ({
    chatId,
    file: { name, bytes, mime },
    async preview() {
      return { bytes: tinyPng, mime: 'image/png' };
    },
  });
  await checkAdapterContract({
    message: { chatId, text: 'Contract message' },
    media: {
      images: upload('test.png', tinyPng, 'image/png'),
      files: upload(
        'test.mp4',
        Buffer.from('0000ftypmp42synthetic'),
        'video/mp4',
      ),
      audio: {
        ...upload(
          'test.m4a',
          Buffer.from('0000ftypM4A synthetic'),
          'audio/mp4',
        ),
        audioDurationMs: 1000,
      },
    },
    oversizedError: /size limit/i,
    startupError: /LINE.*token/i,
    async create(scenario) {
      const { ingress, port } = await fakeIngress(t);
      const { status, url } = publicIngress('https://hooks.example.test');
      Object.assign(ingress, { status, url });
      const directory = await tempDirectory(t);
      const mediaHost = new HostedMedia({
        directory,
        ingress,
        path: '/line/main/media/',
      });
      if (scenario === 'normal') {
        await mediaHost.start(new AbortController().signal, {});
        t.after(() => mediaHost.stop());
      }
      let startupCalls = 0;
      let typingCalls = 0;
      const typing = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      const api = fakeApi(({ path }, signal) => {
        if (path.endsWith('/loading/start')) {
          typingCalls++;
          typing.resolve();
        }
        if (path !== '/v2/bot/info') return;
        startupCalls++;
        if (scenario === 'failed') return Response.json({}, { status: 401 });
        if (scenario === 'pending') {
          assert.ok(signal);
          entered.resolve();
          return new Promise<Response>((_resolve, reject) => {
            signal.throwIfAborted();
            signal.addEventListener('abort', () => reject(signal.reason), {
              once: true,
            });
          });
        }
      });
      return {
        adapter: new LineAdapter(api, 'main', {
          ingress,
          mediaHost,
          postbackDirectory: directory,
          secret,
          token,
        }),
        startupCalls: () => startupCalls,
        startupEntered: entered.promise,
        deliveryCount: () =>
          api.calls.filter(({ path }) => /\/(push|reply)$/.test(path)).length,
        async receive(events) {
          const status = await post('http://127.0.0.1:' + port, [
            message('normal'),
            message('echo', { type: 'group', groupId, userId: bot.userId }),
            unsend('normal'),
          ]);
          assert.equal(status, 200);
          await waitFor(() => events.length === 3);
          return {
            messageId: 'normal',
            ownEcho: { disposition: 'emitted', messageId: 'echo' },
          };
        },
        typing: {
          calls: () => typingCalls,
          waitForCall: () => typing.promise,
          tick: () => delay(25),
        },
      };
    },
  });
});

test('LINE ignores linkPreview and sends the same request either way', async (t) => {
  const f = await fixture(t);
  const text = 'Rate https://example.com';
  await f.adapter.send({ chatId: groupId, text });
  const plain = f.api.calls.at(-1);
  await f.adapter.send({ chatId: groupId, text, linkPreview: false });
  const off = f.api.calls.at(-1);
  assert.equal(off?.path, plain?.path);
  assert.deepEqual(off?.body, plain?.body);
});
