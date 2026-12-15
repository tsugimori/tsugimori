import type { PlatformStartError } from '@tsugimori/plugin-sdk';

import { SendFailure } from '@tsugimori/plugin-sdk';
import { checkAdapterContract } from '@tsugimori/plugin-sdk/contract-test';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { discordGateway } from '../src/gateway.ts';
import {
  DiscordAdapter,
  gatewayIdleReconnectMs,
  gatewayIntents,
} from '../src/index.ts';
import { createRest, DiscordError } from '../src/rest.ts';
import {
  appId,
  bot,
  botId,
  channelId,
  collector,
  dmChannelId,
  FakeClock,
  fakeFetch,
  fakeGateway,
  guildCreate,
  guildId,
  member,
  memberId,
  message,
  otherBotId,
  owner,
  ownerId,
  started,
  threadId,
  token,
} from './fixtures/discord.ts';

const upload = (name: string, mime: string) => ({
  chatId: channelId,
  file: { name, bytes: Buffer.from('fixture'), mime },
  preview: () => assert.fail('Unexpected Discord preview'),
});

test('the adapter meets the platform adapter contract', async () => {
  await checkAdapterContract({
    message: { chatId: channelId, text: 'Contract message' },
    media: {
      images: upload('test.png', 'image/png'),
      files: upload('test.txt', 'text/plain'),
    },
    oversizedError: /20 MB/u,
    startupError: /401/u,
    create(scenario) {
      let startupCalls = 0;
      let deliveries = 0;
      let typingCalls = 0;
      const typed = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      const http = fakeFetch((call, init) => {
        if (call.path === '/users/@me') {
          startupCalls++;
          if (scenario === 'failed')
            return Response.json(
              { message: '401: Unauthorized', code: 0 },
              { status: 401 },
            );
          if (scenario === 'pending') {
            entered.resolve();
            return new Promise((_, reject) =>
              init?.signal?.addEventListener('abort', () =>
                reject(init.signal!.reason),
              ),
            );
          }
        }
        if (call.method === 'POST' && call.path.endsWith('/messages'))
          deliveries++;
        if (call.path.endsWith('/typing')) {
          typingCalls++;
          typed.resolve();
        }
        return undefined;
      });
      const gateway = fakeGateway();
      const adapter = new DiscordAdapter(
        {
          fetch: http.fetch,
          connect: gateway.connect,
          clock: new FakeClock(),
          typingIntervalMs: 20,
        },
        'discord-contract',
        token,
      );
      return {
        adapter,
        deliveryCount: () => deliveries,
        startupCalls: () => startupCalls,
        startupEntered: entered.promise,
        typing: {
          calls: () => typingCalls,
          tick: () => delay(60),
          waitForCall: () => typed.promise,
        },
        async receive(events) {
          gateway.dispatch('GUILD_CREATE', guildCreate);
          gateway.dispatch('MESSAGE_CREATE', message({ id: '11' }));
          gateway.dispatch(
            'MESSAGE_CREATE',
            message({ id: '12', author: bot }),
          );
          gateway.dispatch('MESSAGE_DELETE', {
            id: '11',
            channel_id: channelId,
            guild_id: guildId,
          });
          for (let tries = 0; events.length < 2 && tries < 100; tries++)
            await delay(1);
          return {
            messageId: '11',
            ownEcho: { disposition: 'ignored', messageId: '12' },
          };
        },
      };
    },
  });
});

test('a channel mention reaches the gateway as readable text with mention offsets', async () => {
  const { adapter, gateway, events, until } = await started();
  try {
    gateway.dispatch(
      'MESSAGE_CREATE',
      message({
        content: '<@!100000000000000001> ask <@200000000000000001>',
        mentions: [
          { ...bot, member: { nick: 'Bot' } },
          { ...owner, member: { nick: null } },
        ],
      }),
    );
    await until(1);
    const event = events[0]!;
    assert.equal(event.type, 'message');
    assert.ok(event.type === 'message');
    assert.equal(event.chatId, channelId);
    assert.equal(event.threadId, undefined);
    assert.equal(event.chatKind, 'group');
    assert.equal(event.chatTitle, '#general');
    assert.equal(event.text, '@Bot ask @Owner');
    assert.equal(event.mentionsBot, true);
    assert.deepEqual(event.userMentions, [
      { offset: 0, length: 4, userId: botId },
      { offset: 9, length: 6, userId: ownerId },
    ]);
    assert.equal(event.userId, memberId);
    assert.equal(event.userDisplay, 'Member');
    assert.equal(event.botMessage, undefined);
  } finally {
    await adapter.stop();
  }
});

test('a reply carries the replied message and whether it was the bot', async () => {
  const { adapter, gateway, events, until } = await started();
  try {
    gateway.dispatch(
      'MESSAGE_CREATE',
      message({
        type: 19,
        content: 'why?',
        message_reference: { message_id: '42', channel_id: channelId },
        referenced_message: message({
          id: '42',
          author: bot,
          content: 'because <@200000000000000002>',
          mentions: [member],
        }),
      }),
    );
    await until(1);
    const event = events[0]!;
    assert.ok(event.type === 'message');
    assert.equal(event.repliesToBot, true);
    assert.deepEqual(event.replyTo, {
      id: '42',
      text: 'because @Member',
      sender: { id: botId, name: 'Tsugimori' },
    });
  } finally {
    await adapter.stop();
  }
});

test('DMs from the owner and from a member use the sender ID as the chat', async () => {
  const { adapter, gateway, events, until } = await started();
  try {
    for (const [author, id] of [
      [owner, '61'],
      [member, '62'],
    ] as const)
      gateway.dispatch(
        'MESSAGE_CREATE',
        message({
          id,
          author,
          guild_id: undefined,
          channel_id: author === owner ? dmChannelId : '400000000000000009',
        }),
      );
    await until(2);
    assert.deepEqual(
      events.map((event) =>
        event.type === 'message'
          ? [event.chatId, event.chatKind, event.userId, event.threadId]
          : [],
      ),
      [
        [ownerId, 'dm', ownerId, undefined],
        [memberId, 'dm', memberId, undefined],
      ],
    );
  } finally {
    await adapter.stop();
  }
});

test('a thread message names the parent channel as chat and the thread as threadId', async () => {
  const { adapter, gateway, http, events, until } = await started();
  try {
    // A thread the adapter learns from THREAD_CREATE.
    gateway.dispatch('THREAD_CREATE', {
      id: '400000000000000007',
      type: 11,
      guild_id: guildId,
      parent_id: channelId,
    });
    gateway.dispatch(
      'MESSAGE_CREATE',
      message({ id: '71', channel_id: '400000000000000007' }),
    );
    // A thread it has not seen, which it looks up once.
    gateway.dispatch(
      'MESSAGE_CREATE',
      message({ id: '72', channel_id: threadId }),
    );
    gateway.dispatch(
      'MESSAGE_CREATE',
      message({ id: '73', channel_id: threadId }),
    );
    gateway.dispatch('MESSAGE_CREATE', message({ id: '74' }));
    await until(4);
    const addresses = events.map((event) =>
      event.type === 'message' ? [event.chatId, event.threadId] : [],
    );
    assert.deepEqual(addresses, [
      [channelId, '400000000000000007'],
      [channelId, threadId],
      [channelId, threadId],
      [channelId, undefined],
    ]);
    assert.equal(
      http.calls.filter((call) => call.path === `/channels/${threadId}`).length,
      1,
    );
    // The gateway keys a thread's conversation as `<chat>_<thread>`.
    const key = ({
      chatId,
      threadId,
    }: {
      chatId: string;
      threadId?: string;
    }) => (threadId === undefined ? chatId : `${chatId}_${threadId}`);
    const [thread, , , parent] = events as {
      chatId: string;
      threadId?: string;
    }[];
    assert.notEqual(key(thread!), key(parent!));
    assert.equal(adapter.capabilities.threadsFollowParent, true);
  } finally {
    await adapter.stop();
  }
});

test('messages of other bots are kept and marked; the bot’s own are dropped', async () => {
  const { adapter, gateway, events, until } = await started();
  try {
    gateway.dispatch('MESSAGE_CREATE', message({ id: '81', author: bot }));
    gateway.dispatch(
      'MESSAGE_CREATE',
      message({
        id: '82',
        author: { id: otherBotId, username: 'helper', bot: true },
      }),
    );
    // A system notice, such as a member joining, is not a message.
    gateway.dispatch('MESSAGE_CREATE', message({ id: '83', type: 7 }));
    gateway.dispatch('MESSAGE_CREATE', message({ id: '84' }));
    await until(2);
    assert.deepEqual(
      events.map((event) =>
        event.type === 'message' ? [event.messageId, event.botMessage] : [],
      ),
      [
        ['82', true],
        ['84', undefined],
      ],
    );
  } finally {
    await adapter.stop();
  }
});

test('edits and deletes arrive as edited messages and delete events', async () => {
  const { adapter, gateway, events, until } = await started();
  try {
    // A link preview update has no edit time and is not an edit.
    gateway.dispatch('MESSAGE_UPDATE', message({ id: '91' }));
    gateway.dispatch(
      'MESSAGE_UPDATE',
      message({
        id: '91',
        content: 'changed',
        edited_timestamp: '2026-12-15T00:01:00.000Z',
      }),
    );
    gateway.dispatch('MESSAGE_DELETE', {
      id: '92',
      channel_id: threadId,
      guild_id: guildId,
    });
    gateway.dispatch(
      'MESSAGE_CREATE',
      message({
        id: '93',
        guild_id: undefined,
        author: owner,
        channel_id: dmChannelId,
      }),
    );
    gateway.dispatch('MESSAGE_DELETE_BULK', {
      ids: ['93'],
      channel_id: dmChannelId,
    });
    await until(4);
    assert.deepEqual(
      events.map((event) =>
        event.type === 'message'
          ? [event.type, event.messageId, event.text, event.edited]
          : [
              event.type,
              event.chatId,
              'threadId' in event ? event.threadId : undefined,
            ],
      ),
      [
        ['message', '91', 'changed', true],
        ['delete', channelId, threadId],
        ['message', '93', 'hello', undefined],
        ['delete', ownerId, undefined],
      ],
    );
  } finally {
    await adapter.stop();
  }
});

test('attachments re-read the message for a fresh URL when the CDN link expired', async () => {
  const fresh = 'https://cdn.discordapp.com/attachments/1/2/new.png?ex=2';
  const { adapter, gateway, http, events, until } = await started({
    route(call) {
      if (
        call.path.startsWith('https://cdn.discordapp.com/') &&
        !call.path.includes('new.png')
      )
        return new Response('expired', { status: 403 });
      if (call.path === fresh)
        return new Response('image-bytes', {
          headers: { 'content-type': 'image/png' },
        });
      if (call.path === `/channels/${channelId}/messages/95`)
        return Response.json(
          message({
            id: '95',
            attachments: [{ id: '96', filename: 'a.png', url: fresh }],
          }),
        );
      return undefined;
    },
  });
  try {
    gateway.dispatch(
      'MESSAGE_CREATE',
      message({
        id: '95',
        attachments: [
          {
            id: '96',
            filename: 'a.png',
            content_type: 'image/png',
            size: 11,
            width: 2,
            height: 3,
            url: 'https://cdn.discordapp.com/attachments/1/2/a.png?ex=1',
          },
        ],
      }),
    );
    await until(1);
    const event = events[0]!;
    assert.ok(event.type === 'message');
    const [attachment] = event.attachments!;
    assert.equal(attachment!.kind, 'image');
    assert.equal(attachment!.size, 11);
    assert.equal(attachment!.mime, 'image/png');
    const content = await adapter.downloadAttachment(
      attachment!,
      AbortSignal.timeout(2_000),
    );
    assert.equal(Buffer.from(content.bytes).toString(), 'image-bytes');
    assert.equal(content.mime, 'image/png');
    assert.deepEqual(
      http.calls.slice(-3).map((call) => call.path),
      [
        'https://cdn.discordapp.com/attachments/1/2/a.png?ex=1',
        `/channels/${channelId}/messages/95`,
        fresh,
      ],
    );
  } finally {
    await adapter.stop();
  }
});

test('long replies split into messages of at most 2,000 characters that mention only users', async () => {
  const { adapter, http } = await started();
  try {
    const paragraph = 'word '.repeat(150).trim();
    const text =
      Array.from({ length: 6 }, () => paragraph).join('\n\n') +
      '\n\n@everyone [Ann](discord://user?id=200000000000000002)';
    const receipt = await adapter.send({
      chatId: channelId,
      text,
      format: 'markdown',
      replyTo: '77',
    });
    const posts = http.calls.filter(
      (call) =>
        call.method === 'POST' &&
        call.path === `/channels/${channelId}/messages`,
    );
    assert.ok(posts.length >= 3);
    assert.equal(receipt.parts?.length, posts.length);
    assert.equal(receipt.messageId, receipt.parts![0]!.messageId);
    for (const [index, post] of posts.entries()) {
      const body = post.body as Record<string, unknown>;
      assert.ok((body.content as string).length <= 2_000);
      assert.deepEqual(body.allowed_mentions, { parse: ['users'] });
      assert.deepEqual(
        body.message_reference,
        index === 0
          ? { message_id: '77', fail_if_not_exists: false }
          : undefined,
      );
    }
    assert.match(
      (posts.at(-1)!.body as { content: string }).content,
      /@everyone <@200000000000000002>$/u,
    );
    assert.equal(
      posts
        .map((post) => (post.body as { content: string }).content)
        .join('\n\n'),
      receipt.parts!.map((part) => part.text).join('\n\n'),
    );
  } finally {
    await adapter.stop();
  }
});

test('buttons become action rows and threads post to the thread channel', async () => {
  const { adapter, http } = await started();
  try {
    const buttons = Array.from({ length: 7 }, (_, index) => ({
      id: `choice:${index}`,
      label: `Option ${index}`,
    }));
    await adapter.send({
      chatId: channelId,
      threadId,
      text: 'Pick one',
      buttons,
    });
    const post = http.calls.at(-1)!;
    assert.equal(post.path, `/channels/${threadId}/messages`);
    const rows = (post.body as { components: { components: unknown[] }[] })
      .components;
    assert.deepEqual(
      rows.map((row) => row.components.length),
      [5, 2],
    );
    assert.deepEqual(rows[0]!.components[0], {
      type: 2,
      style: 2,
      label: 'Option 0',
      custom_id: 'choice:0',
    });
    assert.equal(adapter.capabilities.maxInlineButtons, 25);
  } finally {
    await adapter.stop();
  }
});

test('a DM to a user the adapter has not seen opens the DM channel', async () => {
  const { adapter, http } = await started();
  try {
    await adapter.send({ chatId: ownerId, text: 'hi' });
    await adapter.send({ chatId: ownerId, text: 'again' });
    assert.deepEqual(
      http.calls.slice(-4).map((call) => `${call.method} ${call.path}`),
      [
        `GET /channels/${ownerId}`,
        'POST /users/@me/channels',
        `POST /channels/${dmChannelId}/messages`,
        `POST /channels/${dmChannelId}/messages`,
      ],
    );
  } finally {
    await adapter.stop();
  }
});

test('send failures tell the gateway whether delivery is known and when to retry', async () => {
  let status = 429;
  const { adapter } = await started({
    route(call) {
      if (call.method === 'POST' && call.path.endsWith('/messages'))
        return status === 429
          ? Response.json(
              {
                message: 'You are being rate limited.',
                retry_after: 2.5,
                global: false,
              },
              { status },
            )
          : new Response('upstream', { status });
      return undefined;
    },
  });
  try {
    const limited = await adapter.send({ chatId: channelId, text: 'x' }).then(
      () => assert.fail('Expected a failure'),
      (error: unknown) => error,
    );
    assert.ok(limited instanceof SendFailure);
    assert.equal(limited.deliveryUnknown, false);
    assert.equal(limited.retryAfterMs, 2_500);
    assert.equal(limited.parts.length, 0);
    status = 502;
    const failed = await adapter.send({ chatId: channelId, text: 'x' }).then(
      () => assert.fail('Expected a failure'),
      (error: unknown) => error,
    );
    assert.ok(failed instanceof SendFailure);
    assert.equal(failed.deliveryUnknown, true);
  } finally {
    await adapter.stop();
  }
});

test('edit, delete and typing target the thread channel', async () => {
  const { adapter, http } = await started({ typingIntervalMs: 60_000 });
  try {
    const target = { chatId: channelId, threadId, messageId: '31' };
    await adapter.editMessage(
      target,
      { text: '**done**', format: 'markdown' },
      AbortSignal.timeout(2_000),
    );
    await adapter.deleteMessage(target);
    const task = new AbortController();
    adapter.typing(target, task.signal);
    for (
      let tries = 0;
      !http.calls.some((call) => call.path.endsWith('/typing')) && tries < 100;
      tries++
    )
      await delay(1);
    task.abort();
    assert.deepEqual(
      http.calls.slice(-3).map((call) => [call.method, call.path, call.body]),
      [
        [
          'PATCH',
          `/channels/${threadId}/messages/31`,
          { content: '**done**', allowed_mentions: { parse: ['users'] } },
        ],
        ['DELETE', `/channels/${threadId}/messages/31`, undefined],
        ['POST', `/channels/${threadId}/typing`, undefined],
      ],
    );
  } finally {
    await adapter.stop();
  }
});

test('a button press is acknowledged before the gateway hears of it, and the card is edited through the interaction', async () => {
  const order: string[] = [];
  const acked = Promise.withResolvers<void>();
  const { adapter, gateway, http, events, until } = await started({
    async route(call) {
      if (call.path.startsWith('/interactions/')) {
        order.push('ack');
        await acked.promise;
        return new Response(null, { status: 204 });
      }
      return undefined;
    },
  });
  try {
    gateway.dispatch('INTERACTION_CREATE', {
      id: '600000000000000001',
      application_id: appId,
      type: 3,
      token: 'interaction-token',
      channel_id: threadId,
      guild_id: guildId,
      member: { user: owner, nick: 'Boss' },
      message: { id: '601' },
      data: { custom_id: 'approve:1', component_type: 2 },
    });
    await delay(5);
    assert.deepEqual(order, ['ack']);
    assert.equal(
      events.length,
      0,
      'The callback waited for the acknowledgement',
    );
    acked.resolve();
    await until(1);
    const ack = http.calls.find((call) =>
      call.path.startsWith('/interactions/'),
    )!;
    assert.equal(
      ack.path,
      '/interactions/600000000000000001/interaction-token/callback',
    );
    assert.deepEqual(ack.body, { type: 6 });
    assert.deepEqual(events[0], {
      type: 'callback',
      chatId: channelId,
      threadId,
      messageId: '601',
      callbackId: 'approve:1',
      queryId: `${appId}/interaction-token`,
      userId: ownerId,
      userDisplay: 'Boss',
      userUsername: 'owner',
    });

    await adapter.respondToApproval({
      chatId: channelId,
      threadId,
      messageId: '601',
      queryId: `${appId}/interaction-token`,
      prompt: 'Run ls',
      decisionText: 'Approved by Owner',
      notice: 'Only the owner can approve.',
    });
    const edit = http.calls.find((call) => call.method === 'PATCH')!;
    assert.equal(
      edit.path,
      `/webhooks/${appId}/interaction-token/messages/@original`,
    );
    assert.deepEqual(edit.body, {
      content: 'Run ls\n\nApproved by Owner',
      allowed_mentions: { parse: ['users'] },
      components: [],
    });
    const notice = http.calls.find(
      (call) =>
        call.method === 'POST' &&
        call.path === `/webhooks/${appId}/interaction-token`,
    )!;
    assert.deepEqual(notice.body, {
      content: 'Only the owner can approve.',
      allowed_mentions: { parse: [] },
      flags: 64,
    });
  } finally {
    await adapter.stop();
  }
});

test('an expired or cancelled card is edited in the thread channel', async () => {
  const { adapter, http } = await started();
  try {
    await adapter.respondToApproval({
      chatId: channelId,
      threadId,
      messageId: '602',
      prompt: 'Run ls',
      pre: { offset: 4, length: 2 },
      decision: 'expired',
      decisionText: 'Expired',
      notice: '',
    });
    const edit = http.calls.at(-1)!;
    assert.equal(edit.method, 'PATCH');
    assert.equal(edit.path, `/channels/${threadId}/messages/602`);
    assert.deepEqual(edit.body, {
      content: 'Run \n```\nls\n```\n\nExpired',
      allowed_mentions: { parse: ['users'] },
      components: [],
    });
  } finally {
    await adapter.stop();
  }
});

test('status reactions in a thread replace the previous one on the thread channel', async () => {
  const { adapter, http } = await started();
  try {
    const source = { chatId: channelId, threadId, messageId: '701' };
    const signal = AbortSignal.timeout(2_000);
    await adapter.setStatusReaction(source, 'queued', signal);
    await adapter.setStatusReaction(source, 'approved', signal);
    await adapter.setStatusReaction(source, 'none', signal);
    const base = `/channels/${threadId}/messages/701/reactions`;
    assert.deepEqual(
      http.calls.slice(-4).map((call) => `${call.method} ${call.path}`),
      [
        `PUT ${base}/${encodeURIComponent('⏳')}/@me`,
        `PUT ${base}/${encodeURIComponent('👍')}/@me`,
        `DELETE ${base}/${encodeURIComponent('⏳')}/@me`,
        `DELETE ${base}/${encodeURIComponent('👍')}/@me`,
      ],
    );
  } finally {
    await adapter.stop();
  }
});

for (const [code, id, hint] of [
  [4004, 'discord-token', /Reset Token/u],
  [4014, 'discord-intents', /Message Content Intent/u],
  [4013, 'discord-intents', /Message Content Intent/u],
] as const)
  test(`close code ${code} fails startup with a fix and does not reconnect`, async () => {
    const http = fakeFetch();
    const gateway = fakeGateway({ ready: false });
    const clock = new FakeClock();
    const adapter = new DiscordAdapter(
      { fetch: http.fetch, connect: gateway.connect, clock },
      'discord-test',
      token,
    );
    const starting = adapter.start(collector().context);
    for (let tries = 0; !gateway.connections.length && tries < 100; tries++)
      await delay(1);
    gateway.connections[0]!.handlers.closed(code);
    const error = (await starting.then(
      () => assert.fail('Expected a startup failure'),
      (failure: unknown) => failure,
    )) as PlatformStartError;
    assert.equal(error.constructor.name, 'PlatformStartError');
    assert.ok('failure' in error.options);
    const { failure } = error.options;
    assert.equal(failure.id, id);
    assert.equal(failure.status, 'fail');
    assert.match(failure.fix!.hint!, hint);
    assert.match(failure.localized!['zh-TW']!.hint!, hint);
    assert.match(failure.localized!['zh-TW']!.title, /\S/u);
    clock.advance(gatewayIdleReconnectMs * 2);
    await delay(5);
    assert.equal(gateway.connections.length, 1);
    assert.equal(gateway.connections[0]!.closed, true);
    await adapter.stop();
  });

test('a refused token at startup reports the token failure', async () => {
  const http = fakeFetch((call) =>
    call.path === '/users/@me'
      ? Response.json(
          { message: '401: Unauthorized', code: 0 },
          { status: 401 },
        )
      : undefined,
  );
  const gateway = fakeGateway();
  const adapter = new DiscordAdapter(
    { fetch: http.fetch, connect: gateway.connect, clock: new FakeClock() },
    'discord-test',
    token,
  );
  const error = (await adapter.start(collector().context).then(
    () => assert.fail('Expected a startup failure'),
    (failure: unknown) => failure,
  )) as PlatformStartError;
  assert.ok('failure' in error.options);
  assert.equal(error.options.failure.id, 'discord-token');
  assert.equal(gateway.connections.length, 0);
});

test('the gateway reconnects after 4 hours without an event', async () => {
  assert.equal(gatewayIdleReconnectMs, 4 * 60 * 60 * 1_000);
  // GUILDS, GUILD_MESSAGES, DIRECT_MESSAGES and MESSAGE_CONTENT.
  assert.equal(gatewayIntents, 1 | 512 | 4096 | 32768);
  const clock = new FakeClock();
  const { adapter, gateway } = await started({ clock });
  try {
    clock.advance(3 * 60 * 60 * 1_000);
    gateway.dispatch('MESSAGE_CREATE', message({ id: '801' }));
    clock.advance(3 * 60 * 60 * 1_000);
    await delay(5);
    assert.equal(
      gateway.connections.length,
      1,
      'An event within 4 hours keeps the connection',
    );
    clock.advance(60 * 60 * 1_000);
    for (let tries = 0; gateway.connections.length < 2 && tries < 100; tries++)
      await delay(1);
    assert.equal(gateway.connections.length, 2);
    assert.equal(gateway.connections[0]!.closed, true);
    assert.equal(gateway.connections[1]!.closed, false);
    await delay(5);
    assert.equal(clock.pending, 1, 'The new connection is watched again');
  } finally {
    await adapter.stop();
  }
  assert.equal(gateway.connections[1]!.closed, true);
});

test('the real gateway connection asks for the gateway URL through the given fetch', async () => {
  const http = fakeFetch((call) =>
    call.path === '/gateway/bot'
      ? Response.json(
          { message: '401: Unauthorized', code: 0 },
          { status: 401 },
        )
      : undefined,
  );
  const failed = Promise.withResolvers<unknown>();
  const connection = discordGateway({
    rest: createRest(http.fetch, token),
    token,
    intents: gatewayIntents,
    handlers: {
      dispatch: () => assert.fail('Unexpected gateway event'),
      closed: () => assert.fail('Unexpected close'),
      failed: (error) => failed.resolve(error),
      warn() {},
    },
  });
  const error = await failed.promise;
  await connection.close();
  assert.ok(error instanceof DiscordError);
  assert.equal(error.status, 401);
  assert.deepEqual(
    http.calls.map((call) => `${call.method} ${call.path}`),
    ['GET /gateway/bot'],
  );
});
