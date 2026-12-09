import type { AddressInfo } from 'node:net';
import type { TestContext } from 'node:test';

import { Gateway, PluginRegistry } from '@tsugimori/core';
import { LineAdapter } from '@tsugimori/platform-line';
import { SqliteStore } from '@tsugimori/storage-sqlite';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import type {
  AgentConnector,
  WebhookRoute,
} from '../../plugin-sdk/src/index.ts';

const secret = 'fake-channel-secret';
const owner = 'U' + '1'.repeat(32);
const member = 'U' + '2'.repeat(32);
const groupId = 'C' + '3'.repeat(32);
const adapterId = 'line-test';
const models = Array.from({ length: 24 }, (_, index) => `model-${index}`);

interface Delivery {
  id: string;
  items?: { action: { data: string; label: string } }[];
  replyToken?: string;
  text: string;
}

async function fixture(
  t: TestContext,
  locale = 'en',
  run?: AgentConnector['run'],
) {
  const workspace = await mkdtemp(join(tmpdir(), 'tsugimori-line-buttons-'));
  const store = new SqliteStore(':memory:');
  const approved = Promise.withResolvers<boolean | object>();
  const deliveries: Delivery[] = [];
  const batches: Delivery[][] = [];
  const routes = new Map<string, WebhookRoute>();
  const server = createServer((request, response) => {
    const route = routes.get(request.url ?? '');
    if (route) route(request, response);
    else response.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;

  const mockApi: typeof fetch = async (url, init) => {
    const { hostname, pathname } = new URL(String(url));
    assert.equal(hostname, 'api.line.me');
    if (pathname === '/v2/bot/info')
      return Response.json({
        userId: 'bot',
        basicId: '@bot',
        displayName: 'Bot',
      });
    if (pathname.includes('/member/') || pathname.includes('/profile/'))
      return Response.json({ displayName: 'LINE user' });
    if (pathname.endsWith('/loading/start')) return Response.json({});
    assert.match(pathname, /^\/v2\/bot\/message\/(reply|push)$/);
    const { messages, replyToken } = JSON.parse(String(init?.body));
    if (replyToken) assert.equal(pathname, '/v2/bot/message/reply');
    const batch: Delivery[] = messages.map(
      (
        message: {
          quickReply?: { items: Delivery['items'] };
          text?: string;
          type: string;
        },
        index: number,
      ): Delivery => ({
        id: String(deliveries.length + index + 1),
        text: message.text ?? `[${message.type}]`,
        items: message.quickReply?.items,
        replyToken,
      }),
    );
    deliveries.push(...batch);
    batches.push(batch);
    return Response.json({ sentMessages: batch.map(({ id }) => ({ id })) });
  };
  const registry = new PluginRegistry([
    {
      name: 'line',
      adapters: {
        line: ({ id }) => {
          const adapter = new LineAdapter({ fetch: mockApi }, id, {
            ingress: {
              onStatus() {},
              async register(path, route) {
                routes.set(path, route);
                return async () => {
                  routes.delete(path);
                };
              },
              status: () => ({ state: 'unconfigured' }),
              url: () => undefined,
            },
            mediaHost: {
              checkAvailable: () =>
                assert.fail('Unexpected hosted media check'),
              publish: async () =>
                assert.fail('Unexpected hosted media publication'),
            },
            postbackDirectory: join(workspace, 'line'),
            secret,
            token: 'fake-access-token',
          });
          // Messages to one chat need no pause between them here.
          adapter.capabilities.outboundRate = { minIntervalMs: 0 };
          return adapter;
        },
      },
    },
    {
      name: 'demo',
      agents: {
        demo: ({ id }) => ({
          id,
          kind: 'demo',
          loop: 'external',
          listModels: () => models,
          run:
            run ??
            async function* (_request, io) {
              approved.resolve(
                await io.requestApproval({
                  action: 'test.line',
                  resource: { type: 'global' },
                }),
              );
              yield { type: 'text.final', text: 'Finished' };
            },
        }),
      },
    },
  ]);
  const gateway = new Gateway({ registry, store, workspace, log: () => {} });
  t.after(async () => {
    try {
      await gateway.stop();
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      });
      store.close();
      await rm(workspace, { force: true, recursive: true });
    }
  });
  await writeFile(
    join(workspace, 'tsugimori.json'),
    JSON.stringify({
      owner: { [adapterId]: owner },
      locale,
      platforms: [{ id: adapterId, kind: 'line' }],
      agents: [{ id: 'demo', kind: 'demo' }],
    }),
  );
  await gateway.start();
  const path = `/line/${adapterId}/`;
  await wait(() => routes.has(path) || undefined, t.signal);
  let eventId = 0;
  async function post(userId: string, event: object) {
    const replyToken = 'token-' + ++eventId;
    const body = JSON.stringify({
      events: [
        {
          ...event,
          source: { type: 'group', groupId, userId },
          webhookEventId: 'event-' + eventId,
          replyToken,
        },
      ],
    });
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST',
      body,
      headers: {
        'x-line-signature': createHmac('sha256', secret)
          .update(body)
          .digest('base64'),
      },
    });
    await response.arrayBuffer();
    assert.equal(response.status, 200);
    return replyToken;
  }
  return {
    approved: approved.promise,
    batches,
    deliveries,
    gateway,
    store,
    delivery: (predicate: (delivery: Delivery) => boolean) =>
      wait(() => deliveries.find(predicate), t.signal),
    say: (text: string) =>
      post(owner, {
        type: 'message',
        message: {
          type: 'text',
          id: 'source-' + (eventId + 1),
          text,
          mention: { mentionees: [{ isSelf: true }] },
        },
      }),
    press: (data: string, userId = owner) =>
      post(userId, { type: 'postback', postback: { data } }),
  };
}

async function wait<T>(read: () => T | undefined, signal: AbortSignal) {
  let value: T | undefined;
  while ((value = read()) === undefined) await delay(5, undefined, { signal });
  return value;
}

test(
  'LINE fits seven queued texts, a sticker, and the final answer in one ordered reply',
  { timeout: 8000 },
  async (t) => {
    const moreText = [
      '>',
      ...Array.from({ length: 5 }, (_, i) => `${i + 3} ${'x'.repeat(820)}`),
    ];
    const f = await fixture(t, 'zh-TW', async function* (request) {
      const send = request.tools.find(({ name }) => name === 'send.message')!;
      const sticker = request.tools.find(
        ({ name }) => name === 'send.sticker',
      )!;
      assert.match(
        send.description,
        /temporary status.*never delivered as a chat message.*separate message first/,
      );
      assert.equal(
        request.tools.some(({ name }) => name === 'send.progress'),
        false,
      );
      yield { type: 'text.delta', text: '收到' };
      assert.deepEqual(await send.run({ text: '收到' }), { queued: true });
      const results = await Promise.all([
        sticker.run(
          { fileId: '2', packageId: '446' },
          undefined,
          'sticker-call',
        ),
        ...moreText.map((text) => send.run({ text })),
      ]);
      assert.deepEqual(
        results,
        Array.from({ length: 7 }, () => ({ queued: true })),
      );
      yield { type: 'text.final', text: '台北今天晴朗。' };
    });
    const token = await f.say('先回我「收到」，再查今天台北的天氣告訴我');
    const chat = { adapterId, chatId: groupId };
    const task = await wait(() => f.store.listChatTasks(chat)[0], t.signal);
    await f.gateway.idle();
    const expected = [
      '收到',
      '[sticker]',
      [...moreText, '台北今天晴朗。'].join('\n\n'),
    ];
    assert.deepEqual(
      f.batches.map((batch) => batch.map(({ text }) => text)),
      [expected],
    );
    assert.deepEqual(
      f.batches.map((batch) => [
        ...new Set(batch.map(({ replyToken }) => replyToken)),
      ]),
      [[token]],
    );
    assert.equal(f.store.getTask(task.id)?.status, 'sent');
    const ids = f.deliveries.map(({ id }) => id);
    assert.deepEqual(
      ids.map((id) => f.store.getMessage(chat, id)?.text),
      expected,
    );
    assert.deepEqual(
      f.store.getTaskExecution(task.id)?.outcome.delivery?.parts,
      ids.map((messageId) => ({ messageId, ok: true })),
    );
    const execution = await f.gateway.admin.task(task.id);
    assert.deepEqual(
      execution?.events
        .filter((event) => event.kind === 'delivery')
        .map(({ data }) => [data.messageId, data.text, data.metered]),
      f.deliveries.map(({ id, text, replyToken }) => [
        id,
        text,
        replyToken ? undefined : true,
      ]),
    );
    const receipt = f.store
      .taskToolCalls([task.id])
      .find(({ name }) => name === 'send.sticker');
    assert.equal(receipt?.status, 'ok');
    assert.deepEqual(JSON.parse(receipt.result!), {
      messageId: ids[1],
      messageIds: [ids[1]],
    });
  },
);

test(
  'LINE approval buttons round-trip through core with group authorization',
  { timeout: 8000 },
  async (t) => {
    const f = await fixture(t);
    const originalToken = await f.say('Request approval');
    const prompt = await f.delivery(({ items }) => !!items);
    assert.equal(prompt.replyToken, originalToken);
    assert.deepEqual(
      prompt.items?.map(({ action }) => action.label),
      ['Approve', 'Deny'],
    );
    const approval = await wait(
      () =>
        f.store
          .listApprovals()
          .find(({ promptMessageId }) => !!promptMessageId),
      t.signal,
    );
    assert.equal(approval.promptMessageId, prompt.id);
    const data = prompt.items![0]!.action.data;

    const memberToken = await f.press(data, member);
    assert.equal(
      (await f.delivery(({ replyToken }) => replyToken === memberToken)).text,
      'Approval is unavailable.',
    );
    assert.equal(f.store.getApproval(approval.id)?.status, 'pending');

    const ownerToken = await f.press(data);
    assert.equal(
      (await f.delivery(({ replyToken }) => replyToken === ownerToken)).text,
      '✅ Approved',
    );
    assert.equal(await f.approved, true);
    await f.gateway.idle();
    assert.equal(f.store.getApproval(approval.id)?.status, 'approved');
    assert.equal(f.store.getApproval(approval.id)?.decidedBy, owner);
  },
);

test(
  'LINE uses the quick reply token for each submenu, next page, and final result',
  { timeout: 8000 },
  async (t) => {
    const f = await fixture(t, 'zh-TW');
    const helpToken = await f.say('/help');
    const help = await f.delivery(({ replyToken }) => replyToken === helpToken);
    assert.equal(help.items, undefined);
    assert.match(help.text, /^\/help · 查看可用指令$/m);
    assert.match(help.text, /^\/ingress · /m);
    const sourceToken = await f.say('/model');
    const providers = await f.delivery(
      ({ replyToken, items }) => replyToken === sourceToken && !!items,
    );
    assert.deepEqual(
      providers.items?.map(({ action }) => action.label),
      ['demo', 'default'],
    );
    const providerToken = await f.press(providers.items![0]!.action.data);
    const first = await f.delivery(
      ({ text, items }) => text.includes('第 1 頁，共 3 頁') && !!items,
    );
    assert.equal(first.replyToken, providerToken);
    assert.equal(first.items?.length, 12);
    assert.equal(first.items?.[0]?.action.label, 'model-0');
    assert.match(first.text, /model-9 · model-10/);
    const next = first.items!.at(-1)!.action;
    assert.equal(next.label, '下一頁');
    const nextToken = await f.press(next.data);
    const second = await f.delivery(({ items }) => items?.length === 13);
    assert.equal(second.replyToken, nextToken);
    assert.equal(second.items?.[0]?.action.label, 'model-11');
    assert.match(second.text, /model-20 · model-21/);
    const nextAgain = second.items!.at(-1)!.action;
    assert.equal(nextAgain.label, '下一頁');
    const nextAgainToken = await f.press(nextAgain.data);
    const third = await f.delivery(
      ({ text, items }) => text.includes('第 3 頁，共 3 頁') && !!items,
    );
    assert.equal(third.replyToken, nextAgainToken);
    assert.equal(third.items?.[0]?.action.label, 'model-22');

    const selectToken = await f.press(third.items![0]!.action.data);
    const selected = await f.delivery(
      ({ replyToken }) => replyToken === selectToken,
    );
    assert.equal(selected.text, '已將模型設為 model-22。');
    await f.gateway.idle();
    assert.deepEqual(f.deliveries, [
      help,
      providers,
      first,
      second,
      third,
      selected,
    ]);
  },
);
