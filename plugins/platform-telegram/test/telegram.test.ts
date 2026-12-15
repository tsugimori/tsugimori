import type {
  AdapterCursor,
  InboundEvent,
  PlatformInstanceConfig,
} from '@tsugimori/plugin-sdk';

import { SendFailure } from '@tsugimori/plugin-sdk';
import { checkAdapterContract } from '@tsugimori/plugin-sdk/contract-test';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { splitText, TelegramAdapter } from '../src/index.ts';
import { telegramChecks } from '../src/setup.ts';

function ok(result: unknown) {
  return Response.json({ ok: true, result });
}

function longPoll(init?: RequestInit): Promise<Response> {
  const signal = init?.signal;
  return new Promise((_, reject) => {
    if (signal?.aborted) reject(signal.reason);
    else
      signal?.addEventListener('abort', () => reject(signal.reason), {
        once: true,
      });
  });
}

const chat = { id: -1001, title: 'forum', type: 'supergroup' };
const address = { chat, is_topic_message: true, message_thread_id: 17 };
const me = { id: 42, username: 'ExampleBot', first_name: 'Example Bot' };
const from = { id: 79, first_name: 'Example sender' };

test(
  'long polling maps Telegram updates and resumes the bot-scoped cursor',
  { timeout: 4_000 },
  async (t) => {
    const polls: Record<string, unknown>[] = [];
    const resumed = Promise.withResolvers<void>();
    const received = Promise.withResolvers<void>();
    const updates = [
      {
        update_id: 10,
        message: {
          ...address,
          from: { ...from, username: 'ExampleUser' },
          message_id: 21,
          caption: '😀 @EXAMPLEBOT',
          caption_entities: [{ type: 'mention', offset: 3, length: 11 }],
          via_bot: { id: 90 },
          reply_to_message: { message_id: 9, from: { id: 88 } },
        },
      },
      {
        update_id: 11,
        edited_message: {
          ...address,
          from,
          message_id: 21,
          text: 'edited',
          entities: [{ type: 'text_mention', user: me }],
        },
      },
      {
        update_id: 12,
        message: {
          chat: { id: 79, type: 'private' },
          from,
          message_id: 22,
          text: 'answer',
          reply_to_message: { message_id: 10, from: me },
        },
      },
      {
        update_id: 13,
        callback_query: {
          from: { ...from, username: 'example_sender' },
          id: 'query-1',
          data: 'approval:once:test-id',
          message: { ...address, message_id: 23 },
        },
      },
    ];
    const fakeFetch: typeof fetch = (input, init) => {
      if (String(input).endsWith('/getMe')) return Promise.resolve(ok(me));
      assert.ok(String(input).endsWith('/getUpdates'));
      assert.ok(typeof init?.body === 'string');
      polls.push(JSON.parse(init.body));
      if (polls.length === 1) return Promise.resolve(ok(updates));
      if (polls.length === 2) received.resolve();
      if (polls.length === 3) resumed.resolve();
      return longPoll(init);
    };
    const adapter = new TelegramAdapter({ fetch: fakeFetch }, 'tg', '1:fake');
    t.after(() => adapter.stop());
    assert.equal(await adapter.contactLink(), undefined);
    const events: InboundEvent[] = [];
    let cursor: AdapterCursor | undefined;
    const context = {
      emit(event: InboundEvent) {
        events.push(event);
        return Promise.resolve();
      },
      loadCursor(stream: string) {
        assert.equal(stream, '42');
        return cursor;
      },
      saveCursor(stream: string, value: AdapterCursor) {
        assert.equal(stream, '42');
        cursor = value;
      },
    };
    const ready = Promise.withResolvers<void>();
    await adapter.start({ ...context, ready: ready.promise });
    assert.deepEqual(adapter.botIdentity, {
      id: '42',
      username: 'examplebot',
      displayName: 'Example Bot',
    });
    assert.equal(await adapter.contactLink(), 'https://t.me/examplebot');
    assert.equal(polls.length, 0);
    ready.resolve();
    await received.promise;
    assert.deepEqual(polls[0], {
      timeout: 50,
      allowed_updates: ['message', 'edited_message', 'callback_query'],
    });
    assert.equal(polls[1]?.offset, 14);
    assert.deepEqual(
      events.map((event) => [
        event.type,
        event.chatId,
        event.type === 'chat-migrated' ? undefined : event.threadId,
      ]),
      [
        ['message', '-1001', '17'],
        ['message', '-1001', '17'],
        ['message', '79', undefined],
        ['callback', '-1001', '17'],
      ],
    );
    const [first, edit, reply, callback] = events;
    assert.equal(first?.type, 'message');
    assert.equal(first.chatKind, 'supergroup');
    assert.equal(first.userId, '79');
    assert.equal(first.userUsername, 'ExampleUser');
    assert.equal(first.text, '😀 @EXAMPLEBOT');
    assert.equal(first.replyTo?.id, '9');
    assert.equal(first.mentionsBot, true);
    assert.deepEqual(first.raw, updates[0]?.message);
    assert.equal(edit?.type, 'message');
    assert.equal(edit.edited, true);
    assert.equal(edit.userUsername, null);
    assert.equal(edit.text, 'edited');
    assert.deepEqual(edit.raw, updates[1]?.edited_message);
    assert.equal(edit.mentionsBot, true);
    assert.equal(reply?.type, 'message');
    assert.equal(reply.chatKind, 'dm');
    assert.equal(reply.repliesToBot, true);
    assert.equal(reply.mentionsBot, false);
    assert.equal(callback?.type, 'callback');
    assert.equal(callback.callbackId, 'approval:once:test-id');
    assert.equal(callback.queryId, 'query-1');
    assert.deepEqual(callback.raw, updates[3]?.callback_query);
    assert.equal(callback.userUsername, 'example_sender');
    assert.equal(callback.userDisplay, 'Example sender');
    assert.equal(adapter.capabilities.deleteEvents, false);
    // Topics use the group's allowlist and settings unless they set their own.
    assert.equal(adapter.capabilities.threadsFollowParent, true);
    await adapter.stop();
    await adapter.start(context);
    await resumed.promise;
    assert.equal(polls[2]?.offset, 14);
    assert.equal(events.length, 4);
  },
);

test('replaces and clears status reactions through the Bot API', async (t) => {
  const bodies: unknown[] = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const method = String(input).split('/').at(-1);
    if (method === 'getMe') return ok(me);
    if (method === 'getUpdates') return longPoll(init);
    assert.equal(method, 'setMessageReaction');
    assert.ok(typeof init?.body === 'string');
    bodies.push(JSON.parse(init.body));
    return ok(true);
  };
  const adapter = new TelegramAdapter({ fetch: fakeFetch }, 'tg', '1:fake');
  await adapter.start({ emit: async () => {} });
  t.after(() => adapter.stop());
  const message = { chatId: '-1001', messageId: '23' };
  for (const status of [
    'queued',
    'pending',
    'approved',
    'denied',
    'none',
  ] as const)
    await adapter.setStatusReaction(
      message,
      status,
      AbortSignal.timeout(1_000),
    );
  assert.deepEqual(bodies, [
    {
      chat_id: '-1001',
      message_id: 23,
      reaction: [{ type: 'emoji', emoji: '😴' }],
    },
    {
      chat_id: '-1001',
      message_id: 23,
      reaction: [{ type: 'emoji', emoji: '👀' }],
    },
    {
      chat_id: '-1001',
      message_id: 23,
      reaction: [{ type: 'emoji', emoji: '👍' }],
    },
    {
      chat_id: '-1001',
      message_id: 23,
      reaction: [{ type: 'emoji', emoji: '👎' }],
    },
    { chat_id: '-1001', message_id: 23, reaction: [] },
  ]);
});

test(
  'sends plain-text reply parts with receipts and retries only known rejections',
  { timeout: 4_000 },
  async (t) => {
    const sent: Record<string, unknown>[] = [];
    let uncertain = false;
    const fakeFetch: typeof fetch = async (input, init) => {
      const method = String(input).split('/').at(-1);
      if (method === 'getMe') return ok(me);
      if (method === 'getUpdates') return longPoll(init);
      assert.equal(method, 'sendMessage');
      assert.ok(typeof init?.body === 'string');
      sent.push(JSON.parse(init.body));
      if (sent.length === 1)
        return Response.json(
          {
            ok: false,
            error_code: 429,
            parameters: { retry_after: 0 },
          },
          { status: 429 },
        );
      if (uncertain && sent.length === 5)
        throw new TypeError('ambiguous fake network failure');
      return ok({ message_id: sent.length });
    };
    const adapter = new TelegramAdapter({ fetch: fakeFetch }, 'tg', '1:fake');
    t.after(() => adapter.stop());
    await adapter.start({ emit: () => Promise.resolve() });
    const first = 'markdown **unchanged**' + 'a'.repeat(3_980) + '\n\n';
    const remainder = 'b'.repeat(110);
    const message = {
      chatId: '-1001',
      threadId: '17',
      replyTo: '21',
      text: first + remainder,
    };
    const receipt = await adapter.send({
      ...message,
      buttons: [{ id: 'approval:once:test-id', label: 'Approve' }],
    });
    assert.equal(receipt.messageId, '2');
    assert.deepEqual(
      receipt.parts?.map((part) => part.text),
      [first, remainder],
    );
    assert.deepEqual(sent[1], sent[0]);
    assert.deepEqual(sent[1], {
      chat_id: '-1001',
      message_thread_id: 17,
      text: first,
      reply_parameters: { message_id: 21, allow_sending_without_reply: true },
      reply_markup: {
        inline_keyboard: [
          [{ callback_data: 'approval:once:test-id', text: 'Approve' }],
        ],
      },
    });
    assert.equal(sent[2]?.reply_markup, undefined);
    assert.equal(sent[2]?.message_thread_id, 17);
    assert.deepEqual(splitText('z'.repeat(4095) + '😀'), [
      'z'.repeat(4095),
      '😀',
    ]);
    uncertain = true;
    await assert.rejects(adapter.send(message), (error) => {
      assert.ok(error instanceof SendFailure);
      assert.equal(error.deliveryUnknown, true);
      assert.deepEqual(
        error.parts.map((part) => part.messageId),
        ['4'],
      );
      return true;
    });
    assert.equal(sent.length, 5);
  },
);

test(
  'retries a rejected Markdown chunk once with stripped text and no entities',
  { timeout: 4_000 },
  async (t) => {
    const sent: Record<string, unknown>[] = [];
    const warnings: string[] = [];
    const rejected = (description: string) =>
      Response.json(
        { ok: false, error_code: 400, description },
        { status: 400 },
      );
    const fakeFetch: typeof fetch = async (input, init) => {
      const method = String(input).split('/').at(-1);
      if (method === 'getMe') return ok(me);
      if (method === 'getUpdates') return longPoll(init);
      assert.equal(method, 'sendMessage');
      assert.ok(typeof init?.body === 'string');
      const body = JSON.parse(init.body);
      sent.push(body);
      assert.equal(body.parse_mode, undefined);
      if (body.text === 'Other 400')
        return rejected('Bad Request: chat not found');
      if (body.entities || body.text === 'Second failure')
        return rejected("Bad Request: can't parse entities: bad offset");
      return ok({ message_id: sent.length });
    };
    const adapter = new TelegramAdapter({ fetch: fakeFetch }, 'tg', '1:fake');
    t.after(() => adapter.stop());
    const errors: unknown[] = [];
    await adapter.start({
      emit: () => Promise.resolve(),
      logError: (event, error) => {
        warnings.push(event);
        errors.push(error);
      },
    });
    const first = 'x'.repeat(4094) + '\n\n';
    const message = {
      chatId: '-1001',
      format: 'markdown',
      replyTo: '21',
      threadId: '17',
    } as const;
    const receipt = await adapter.send({
      ...message,
      text: first + '**70%** [weather](https://example.test)',
    });
    assert.deepEqual(
      receipt.parts?.map(({ messageId, text }) => ({ messageId, text })),
      [
        { messageId: '1', text: first },
        { messageId: '3', text: '70% weather' },
      ],
    );
    assert.deepEqual(sent[1]?.entities, [
      { type: 'bold', offset: 0, length: 3 },
      { type: 'text_link', offset: 4, length: 7, url: 'https://example.test' },
    ]);
    assert.deepEqual(sent[2], {
      chat_id: '-1001',
      message_thread_id: 17,
      reply_parameters: { message_id: 21, allow_sending_without_reply: true },
      text: '70% weather',
    });
    assert.deepEqual(warnings, ['telegram.entities_rejected']);
    assert.ok(errors[0] instanceof Error);
    assert.match(errors[0].message, /can't parse entities: bad offset/);
    for (const text of ['**Other 400**', '**Second failure**']) {
      await assert.rejects(adapter.send({ ...message, text }), (error) => {
        assert.ok(error instanceof SendFailure);
        assert.equal(error.deliveryUnknown, false);
        assert.deepEqual(error.parts, []);
        return true;
      });
    }
    assert.deepEqual(
      sent.slice(3).map(({ text, entities }) => [text, Boolean(entities)]),
      [
        ['Other 400', true],
        ['Second failure', true],
        ['Second failure', false],
      ],
    );
    assert.deepEqual(warnings, [
      'telegram.entities_rejected',
      'telegram.entities_rejected',
    ]);
  },
);

test('retries only the rejected message part once after a chat migration', async (t) => {
  const sent: Record<string, unknown>[] = [];
  const events: InboundEvent[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const method = String(input).split('/').at(-1);
    if (method === 'getMe') return ok(me);
    if (method === 'getUpdates') return longPoll(init);
    assert.equal(method, 'sendMessage');
    assert.equal(typeof init?.body, 'string');
    sent.push(JSON.parse(String(init?.body)));
    if (sent.length === 1) return ok({ message_id: 17 });
    return Response.json(
      {
        ok: false,
        error_code: 400,
        parameters: { migrate_to_chat_id: sent.length === 2 ? -10077 : -10078 },
      },
      { status: 400 },
    );
  };
  const adapter = new TelegramAdapter({ fetch }, 'tg', '1:fake');
  t.after(() => adapter.stop());
  await adapter.start({
    emit(event) {
      events.push(event);
      return Promise.resolve();
    },
  });
  const first = 'x'.repeat(4094) + '\n\n';
  await assert.rejects(
    adapter.send({
      chatId: '-77',
      replyTo: '10',
      text: first + 'Remaining text',
    }),
    (error) => {
      assert.ok(error instanceof SendFailure);
      assert.equal(error.deliveryUnknown, false);
      assert.deepEqual(
        error.parts.map(({ messageId, text }) => [messageId, text]),
        [['17', first]],
      );
      return true;
    },
  );
  assert.deepEqual(
    sent.map(({ chat_id, text }) => [chat_id, text]),
    [
      ['-77', first],
      ['-77', 'Remaining text'],
      ['-10077', 'Remaining text'],
    ],
  );
  assert.equal(sent[2]?.reply_parameters, undefined);
  assert.deepEqual(events, [
    { type: 'chat-migrated', chatId: '-77', newChatId: '-10077' },
  ]);
});

test(
  'renders native IDs as current @usernames or UTF-16 text mentions',
  { timeout: 4_000 },
  async (t) => {
    const sent: Record<string, unknown>[] = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const method = String(input).split('/').at(-1);
      if (method === 'getMe') return ok(me);
      if (method === 'getUpdates') return longPoll(init);
      assert.equal(method, 'sendMessage');
      assert.ok(typeof init?.body === 'string');
      sent.push(JSON.parse(init.body));
      return ok({ message_id: sent.length });
    };
    const adapter = new TelegramAdapter({ fetch: fakeFetch }, 'tg', '1:fake');
    t.after(() => adapter.stop());
    let username: string | null = null;
    await adapter.start({
      emit: () => Promise.resolve(),
      getUser: (userId) =>
        userId === '79' ? { display: 'First 👋', username } : undefined,
    });
    const first = '😀 **literal** @example_user [other](https://example.com) ';
    const name = 'First 👋';
    const padding = 'x'.repeat(4094 - first.length - name.length);
    const receipt = await adapter.send({
      chatId: '-1001',
      text:
        first +
        '[First 👋](tg://user?id=79)' +
        padding +
        '[第二位 😀](tg://user?id=80)!',
      mentions: ['79', '81'],
    });
    assert.deepEqual(
      [...sent],
      [
        {
          chat_id: '-1001',
          text: first + name + padding,
          entities: [
            {
              type: 'text_mention',
              offset: first.length,
              length: name.length,
              user: { id: 79 },
            },
          ],
        },
        {
          chat_id: '-1001',
          text: '第二位 😀!\n\nuser 81',
          entities: [
            { type: 'text_mention', offset: 0, length: 6, user: { id: 80 } },
            { type: 'text_mention', offset: 9, length: 7, user: { id: 81 } },
          ],
        },
      ],
    );
    assert.deepEqual(
      receipt.parts?.map(({ text }) => text),
      sent.map(({ text }) => text),
    );
    sent.length = 0;
    username = 'current_user';
    await adapter.send({
      chatId: '-1001',
      text: '請[原稿](tg://user?id=79)記得喝水。',
    });
    await adapter.send({ chatId: '-1001', text: '提醒', mentions: ['79'] });
    assert.deepEqual(
      [...sent],
      [
        { chat_id: '-1001', text: '請 @current_user 記得喝水。' },
        { chat_id: '-1001', text: '提醒\n\n@current_user' },
      ],
    );
    sent.length = 0;
    const prefix = '提醒😀 ';
    const reminder = prefix + '月光 👋，記得喝水。\n**原樣送出**';
    await adapter.send({
      chatId: '-1001',
      text: reminder,
      entities: [
        { type: 'mention', offset: 5, length: 5, userId: '1234567890123' },
      ],
    });
    const header = '🔔 需要你同意：排程提醒\n內容：\n';
    await adapter.send({
      chatId: '-1001',
      text: header + reminder,
      entities: [
        { type: 'pre', offset: header.length, length: reminder.length },
      ],
    });
    assert.deepEqual(
      [...sent],
      [
        {
          chat_id: '-1001',
          text: reminder,
          entities: [
            {
              type: 'text_mention',
              offset: 5,
              length: 5,
              user: { id: 1234567890123 },
            },
          ],
        },
        {
          chat_id: '-1001',
          text: header + reminder,
          entities: [
            { type: 'pre', offset: header.length, length: reminder.length },
          ],
        },
      ],
    );
    sent.length = 0;
    username = 'renamed_user';
    const reminderWithBoth = '😀 月光 👋，請提醒 小林。';
    await adapter.send({
      chatId: '-1001',
      text: reminderWithBoth,
      entities: [
        { type: 'mention', offset: 3, length: 5, userId: '79' },
        {
          type: 'mention',
          offset: reminderWithBoth.indexOf('小林'),
          length: 2,
          userId: '80',
        },
      ],
    });
    const delivered = '😀 @renamed_user，請提醒 小林。';
    assert.deepEqual(
      [...sent],
      [
        {
          chat_id: '-1001',
          text: delivered,
          entities: [
            {
              type: 'text_mention',
              offset: delivered.indexOf('小林'),
              length: 2,
              user: { id: 80 },
            },
          ],
        },
      ],
    );
    const recipientLine = '🔔 對象：';
    const prompt = recipientLine + '@月光\n內容：\n';
    const approvalWithMention = await adapter.send({
      approval: true,
      chatId: '-1001',
      text: prompt + reminder,
      entities: [
        {
          type: 'mention',
          offset: recipientLine.length,
          length: 3,
          userId: '79',
        },
        { type: 'pre', offset: prompt.length, length: reminder.length },
      ],
    });
    const renderedPrompt = recipientLine + '@renamed_user\n內容：\n';
    const pre = {
      type: 'pre',
      offset: renderedPrompt.length,
      length: reminder.length,
    };
    assert.deepEqual(approvalWithMention.approvalEntities, [pre]);
    assert.deepEqual(sent.at(-1), {
      chat_id: '-1001',
      text: renderedPrompt + reminder,
      entities: [pre],
    });
    sent.length = 0;
    const long = '🌙'.repeat(2200) + '\n記得喝水';
    const approval = await adapter.send({
      approval: true,
      buttons: [{ id: 'approval:once:example', label: '同意' }],
      chatId: '-1001',
      entities: [{ type: 'pre', offset: header.length, length: long.length }],
      text: header + long,
    });
    assert.equal(approval.messageId, String(sent.length));
    assert.ok(sent.length > 1);
    assert.equal(sent.map(({ text }) => text).join(''), header + long);
    assert.equal(sent[0]?.reply_markup, undefined);
    assert.ok(sent.at(-1)?.reply_markup);
    assert.equal(
      sent
        .slice(1)
        .map(({ text, entities }) => {
          assert.deepEqual(entities, [
            { type: 'pre', offset: 0, length: (text as string).length },
          ]);
          return text;
        })
        .join(''),
      long,
    );
  },
);

for (const multipart of [false, true]) {
  test(
    multipart
      ? 'delivers the Telegram task tail after two short 429s'
      : 'retries a single-chunk Telegram task reply when retry_after is missing',
    async (t) => {
      const first = 'a'.repeat(4096);
      const tail = 'Conclusion';
      const calls: { at: number; text: string }[] = [];
      let tailAttempts = 0;
      const adapter = new TelegramAdapter(
        {
          fetch: async (input, init) => {
            const method = String(input).split('/').at(-1);
            if (method === 'getMe') return ok(me);
            if (method === 'getUpdates') return longPoll(init);
            assert.equal(method, 'sendMessage');
            const { text } = JSON.parse(String(init?.body));
            calls.push({ at: performance.now(), text });
            if (text === tail && ++tailAttempts <= (multipart ? 2 : 1)) {
              return Response.json(
                {
                  ok: false,
                  error_code: 429,
                  ...(multipart && { parameters: { retry_after: 0 } }),
                },
                { status: 429 },
              );
            }
            return ok({ message_id: calls.length });
          },
        },
        'tg',
        '1:fake',
      );
      t.after(() => adapter.stop());
      await adapter.start({ emit: () => Promise.resolve() });
      const receipt = await adapter.send(
        { chatId: '-1001', text: multipart ? first + tail : tail },
        {
          deadline: performance.now() + 3_000,
          signal: AbortSignal.timeout(3_000),
        },
      );
      assert.deepEqual(
        calls.map(({ text }) => text),
        multipart ? [first, tail, tail, tail] : [tail, tail],
      );
      assert.deepEqual(
        receipt.parts?.map(({ messageId, text }) => [messageId, text]),
        multipart
          ? [
              ['1', first],
              ['4', tail],
            ]
          : [['2', tail]],
      );
      if (!multipart) assert.ok(calls[1]!.at - calls[0]!.at >= 249);
    },
  );
}

for (const outcome of ['retry', 'abort', 'deadline'] as const) {
  test(
    `a throttled Telegram tail handles ${outcome} without replaying the first chunk`,
    { timeout: 15_000 },
    async (t) => {
      const calls: { at: number; text: string }[] = [];
      const rejected = Promise.withResolvers<void>();
      const adapter = new TelegramAdapter(
        {
          fetch: async (input, init) => {
            const method = String(input).split('/').at(-1);
            if (method === 'getMe') return ok(me);
            if (method === 'getUpdates') return longPoll(init);
            assert.equal(method, 'sendMessage');
            calls.push({
              at: performance.now(),
              text: JSON.parse(String(init?.body)).text,
            });
            if (calls.length === 2) {
              rejected.resolve();
              return Response.json(
                {
                  ok: false,
                  error_code: 429,
                  parameters: { retry_after: 1 },
                },
                { status: 429 },
              );
            }
            return ok({ message_id: calls.length });
          },
        },
        'tg',
        '1:fake',
      );
      t.after(() => adapter.stop());
      await adapter.start({ emit: () => Promise.resolve() });
      const caller = new AbortController();
      const first = 'a'.repeat(4096);
      const tail = 'b'.repeat(904);
      const sending = adapter.send(
        { chatId: '-1001', text: first + tail },
        {
          // The 1 s retry never fits 0.5 s and always fits 4 s, even under load.
          deadline: performance.now() + (outcome === 'deadline' ? 500 : 4_000),
          signal: caller.signal,
        },
      );
      if (outcome === 'abort') {
        await rejected.promise;
        caller.abort();
      }
      if (outcome !== 'retry') {
        await assert.rejects(sending, (error) => {
          assert.ok(error instanceof SendFailure);
          assert.equal(error.deliveryUnknown, false);
          assert.deepEqual(
            error.parts.map(({ text }) => text),
            [first],
          );
          return true;
        });
        assert.deepEqual(
          calls.map(({ text }) => text),
          [first, tail],
        );
      } else {
        const receipt = await sending;
        assert.deepEqual(
          receipt.parts?.map(({ text }) => text),
          [first, tail],
        );
        assert.deepEqual(
          calls.map(({ text }) => text),
          [first, tail, tail],
        );
        assert.ok(calls[2]!.at - calls[1]!.at >= 999);
      }
    },
  );
}

test('edits and deletes a bot progress message using its native chat and message ID', async (t) => {
  const calls: [string, unknown][] = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const method = String(input).split('/').at(-1)!;
    if (method === 'getMe') return ok(me);
    if (method === 'getUpdates') return longPoll(init);
    calls.push([method, JSON.parse(String(init?.body))]);
    if (method === 'editMessageText')
      return Response.json(
        {
          ok: false,
          error_code: 400,
          description: 'Bad Request: message is not modified',
        },
        { status: 400 },
      );
    assert.equal(method, 'deleteMessage');
    return ok(true);
  };
  const adapter = new TelegramAdapter({ fetch: fakeFetch }, 'tg', '1:fake');
  t.after(() => adapter.stop());
  await adapter.start({ emit: () => Promise.resolve() });
  const target = { chatId: '-1001', threadId: '17', messageId: '50' };
  const signal = AbortSignal.timeout(1_000);
  await adapter.editMessage(target, { text: '**Working**' }, signal);
  await adapter.deleteMessage(target, signal);
  assert.deepEqual(calls, [
    [
      'editMessageText',
      { chat_id: '-1001', message_id: 50, text: '**Working**' },
    ],
    ['deleteMessage', { chat_id: '-1001', message_id: 50 }],
  ]);
});

test('edits a Markdown message with entities instead of its syntax', async (t) => {
  const calls: Record<string, unknown>[] = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const method = String(input).split('/').at(-1);
    if (method === 'getMe') return ok(me);
    if (method === 'getUpdates') return longPoll(init);
    assert.equal(method, 'editMessageText');
    calls.push(JSON.parse(String(init?.body)));
    return ok(true);
  };
  const adapter = new TelegramAdapter({ fetch: fakeFetch }, 'tg', '1:fake');
  t.after(() => adapter.stop());
  await adapter.start({ emit: () => Promise.resolve() });
  await adapter.editMessage(
    { chatId: '-1001', messageId: '50' },
    { format: 'markdown', text: 'job `b9b707ac` · runner' },
    AbortSignal.timeout(1_000),
  );
  assert.deepEqual(calls, [
    {
      chat_id: '-1001',
      message_id: 50,
      text: 'job b9b707ac · runner',
      entities: [{ type: 'code', offset: 4, length: 8 }],
    },
  ]);
});

test('edits a choice message with formatted text and a replacement keyboard', async (t) => {
  const edits: Record<string, unknown>[] = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const method = String(input).split('/').at(-1);
    if (method === 'getMe') return ok(me);
    if (method === 'getUpdates') return longPoll(init);
    assert.equal(method, 'editMessageText');
    assert.ok(typeof init?.body === 'string');
    edits.push(JSON.parse(init.body));
    return edits.length === 1
      ? ok(true)
      : Response.json(
          {
            ok: false,
            error_code: 400,
            description: 'Bad Request: message is not modified',
          },
          { status: 400 },
        );
  };
  const adapter = new TelegramAdapter({ fetch: fakeFetch }, 'tg', '1:fake');
  t.after(() => adapter.stop());
  await adapter.start({ emit: () => Promise.resolve() });
  const update = {
    chatId: '-1001',
    threadId: '17',
    messageId: '50',
    text: '**Pick** a model',
    format: 'markdown' as const,
    buttons: [
      { id: 'choice:one', label: 'One' },
      { id: 'choice:two', label: 'Two' },
      { id: 'choice:long', label: 'A model with a very long name' },
    ],
  };
  await adapter.updateChoices(update);
  await adapter.updateChoices(update);
  assert.equal(edits.length, 2);
  assert.deepEqual(edits[0], {
    chat_id: '-1001',
    message_id: 50,
    text: 'Pick a model',
    entities: [{ type: 'bold', offset: 0, length: 4 }],
    reply_markup: {
      inline_keyboard: [
        [
          { text: 'One', callback_data: 'choice:one' },
          { text: 'Two', callback_data: 'choice:two' },
        ],
        [
          {
            text: 'A model with a very long name',
            callback_data: 'choice:long',
          },
        ],
      ],
    },
  });
  assert.deepEqual(edits[1], edits[0]);
  await assert.rejects(
    adapter.updateChoices({ ...update, text: '🌙'.repeat(2_049) }),
    /must fit in one message/,
  );
  assert.equal(edits.length, 2);
});

test(
  'typing refreshes until cancelled and approval feedback answers before editing',
  { timeout: 4_000 },
  async (t) => {
    const calls: [string, Record<string, unknown>][] = [];
    const refreshed = Promise.withResolvers<void>();
    const fakeFetch: typeof fetch = async (input, init) => {
      const method = String(input).split('/').at(-1);
      assert.ok(method);
      if (method === 'getMe') return ok(me);
      if (method === 'getUpdates') return longPoll(init);
      assert.ok(typeof init?.body === 'string');
      calls.push([method, JSON.parse(init.body)]);
      if (calls.length === 2) refreshed.resolve();
      return ok(true);
    };
    const adapter = new TelegramAdapter(
      { fetch: fakeFetch, typingIntervalMs: 20 },
      'tg',
      '2:fake',
    );
    t.after(() => adapter.stop());
    await adapter.start({ emit: () => Promise.resolve() });
    const activity = new AbortController();
    adapter.typing({ chatId: '-1001', threadId: '17' }, activity.signal);
    assert.equal(calls[0]?.[0], 'sendChatAction');
    await Promise.race([refreshed.promise, delay(200)]);
    activity.abort();
    await adapter.respondToApproval({
      chatId: '-1001',
      messageId: '50',
      queryId: 'unauthorized',
      notice: '這項審核已無法處理。',
    });
    await adapter.respondToApproval({
      chatId: '-1001',
      messageId: '50',
      queryId: 'approved',
      decision: 'approve',
      decisionText: '✅ 已同意',
      notice: '✅ 已同意',
      prompt: '🔔 同意\n你好😀',
      pre: { offset: 6, length: 4 },
      entities: [
        { type: 'mention', offset: 3, length: 2, userId: '79' },
        { type: 'pre', offset: 6, length: 4 },
      ],
    });
    await adapter.respondToApproval({
      chatId: '-1001',
      messageId: '51',
      decision: 'expired',
      decisionText: '⌛ 已逾時',
      notice: '已逾時',
      prompt: '🔔 需要你同意',
    });
    await adapter.respondToApproval({
      chatId: '-1001',
      messageId: '51',
      decision: 'expired',
      queryId: 'late',
      notice: '已逾時',
    });
    await delay(30);
    assert.deepEqual(
      calls.map(([method]) => method),
      [
        'sendChatAction',
        'sendChatAction',
        'answerCallbackQuery',
        'answerCallbackQuery',
        'editMessageText',
        'editMessageText',
        'answerCallbackQuery',
      ],
    );
    assert.deepEqual(calls[0]?.[1], {
      chat_id: '-1001',
      message_thread_id: 17,
      action: 'typing',
    });
    assert.deepEqual(calls[2]?.[1], {
      callback_query_id: 'unauthorized',
      text: '這項審核已無法處理。',
    });
    assert.deepEqual(calls[4]?.[1], {
      chat_id: '-1001',
      message_id: 50,
      text: '🔔 同意\n你好😀\n\n✅ 已同意',
      entities: [
        { type: 'text_mention', offset: 3, length: 2, user: { id: 79 } },
        { type: 'pre', offset: 6, length: 4 },
      ],
      reply_markup: { inline_keyboard: [] },
    });
    assert.deepEqual(calls[5]?.[1], {
      chat_id: '-1001',
      message_id: 51,
      text: '🔔 需要你同意\n\n⌛ 已逾時',
      reply_markup: { inline_keyboard: [] },
    });
    assert.deepEqual(calls[6]?.[1], {
      callback_query_id: 'late',
      text: '已逾時',
    });
  },
);

test(
  'backs off after a polling network error and saves only processed updates',
  { timeout: 4_000 },
  async (t) => {
    const saved = Promise.withResolvers<number>();
    const logged: string[] = [];
    const errors: unknown[] = [];
    let polls = 0;
    const fakeFetch: typeof fetch = async (input, init) => {
      if (String(input).endsWith('/getMe')) return ok(me);
      if (++polls === 1) throw new TypeError('simulated reset');
      if (polls === 2)
        return ok([
          {
            update_id: 5,
            message: {
              chat: { id: 79, type: 'private' },
              from,
              message_id: 13,
              text: 'received',
            },
          },
        ]);
      return longPoll(init);
    };
    const adapter = new TelegramAdapter({ fetch: fakeFetch }, 'tg', '3:fake');
    t.after(() => adapter.stop());
    let delivered = false;
    await adapter.start({
      emit: async () => {
        delivered = true;
      },
      saveCursor(_stream, cursor) {
        assert.equal(delivered, true);
        saved.resolve(cursor.offset);
      },
      logError: (event, error) => {
        logged.push(event);
        errors.push(error);
      },
    });
    assert.equal(await saved.promise, 6);
    assert.deepEqual(logged, ['telegram.poll_retry']);
    // The network failure stays attached so the log shows why the call failed.
    assert.ok(errors[0] instanceof Error);
    assert.ok(errors[0].cause instanceof TypeError);
    assert.equal(errors[0].cause.message, 'simulated reset');
  },
);

const priceTable = '| Item | Cost |\n| --- | --- |\n| **Plan** | $400-600K |';
const tableReply = {
  chatId: '-1001',
  format: 'markdown',
  replyTo: '21',
  text: priceTable,
  threadId: '17',
} as const;

async function tableAdapter(
  t: TestContext,
  richMessages = false,
  post?: (method: string, count: number) => Promise<Response>,
) {
  const calls: { body: Record<string, unknown>; method: string }[] = [];
  const warnings: { error?: unknown; event: string; reason?: string }[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const method = new URL(String(input)).pathname.split('/').at(-1)!;
    switch (method) {
      case 'getMe':
        return ok(me);
      case 'getUpdates':
        return longPoll(init);
      default:
        assert.equal(typeof init?.body, 'string');
        calls.push({ method, body: JSON.parse(String(init?.body)) });
        return post?.(method, calls.length) ?? ok({ message_id: calls.length });
    }
  };
  const adapter = new TelegramAdapter({ fetch }, 'tg', '1:fake', {
    richMessages,
  });
  t.after(() => adapter.stop());
  await adapter.start({
    emit: async () => {},
    getUser: (id) =>
      id === '79' ? { display: null, username: 'example_user' } : undefined,
    logError: (event, error) => warnings.push({ event, error }),
    logWarning: (event, reason) => warnings.push({ event, reason }),
  });
  return { adapter, calls, warnings };
}

test('Telegram without rich messages sends tables as formatted bullet groups', async (t) => {
  const { adapter, calls } = await tableAdapter(t);
  assert.equal(adapter.capabilities.richText, false);
  assert.match(
    adapter.agentGuidance,
    /^Telegram shows Markdown tables as bullet lists;/u,
  );
  assert.match(adapter.agentGuidance, /\[Name\]\(tg:\/\/user\?id=ID\)/u);
  assert.match(
    adapter.agentGuidance,
    /Write every URL as a Markdown link \[text\]\(URL\) or as <URL>, never as bare text/u,
  );
  const receipt = await adapter.send(tableReply);
  assert.deepEqual(calls, [
    {
      method: 'sendMessage',
      body: {
        chat_id: '-1001',
        message_thread_id: 17,
        reply_parameters: { message_id: 21, allow_sending_without_reply: true },
        text: 'Plan\n• Cost: $400-600K',
        entities: [{ type: 'bold', offset: 0, length: 4 }],
      },
    },
  ]);
  assert.equal(receipt.messageId, '1');
});

test('Telegram sends native tables with explicit blocks, thread and reply parameters', async (t) => {
  const { adapter, calls } = await tableAdapter(t, true);
  assert.equal(adapter.capabilities.richText, true);
  assert.match(
    adapter.agentGuidance,
    /^Telegram renders Markdown tables natively;/u,
  );
  const receipt = await adapter.send(tableReply);
  // A table's formatting is not reported, so the gateway records it as
  // `not reported` rather than as a message without formatting.
  assert.equal(receipt.parts?.length, 1);
  assert.equal(receipt.parts[0]!.entities, undefined);
  assert.deepEqual(calls, [
    {
      method: 'sendRichMessage',
      body: {
        chat_id: '-1001',
        message_thread_id: 17,
        reply_parameters: { message_id: 21, allow_sending_without_reply: true },
        rich_message: {
          blocks: [
            {
              type: 'table',
              cells: [
                [
                  {
                    text: 'Item',
                    is_header: true,
                    align: 'left',
                    valign: 'top',
                  },
                  {
                    text: 'Cost',
                    is_header: true,
                    align: 'left',
                    valign: 'top',
                  },
                ],
                [
                  {
                    text: { type: 'bold', text: 'Plan' },
                    align: 'left',
                    valign: 'top',
                  },
                  { text: '$400-600K', align: 'left', valign: 'top' },
                ],
              ],
              is_bordered: true,
            },
          ],
        },
      },
    },
  ]);
  assert.deepEqual(receipt, {
    messageId: '1',
    parts: [
      {
        messageId: '1',
        text: 'Item\tCost\nPlan\t$400-600K',
        raw: { message_id: 1 },
      },
    ],
  });
});

test('assembles rich paragraphs, lists, headings, quotes, code and inline mentions', async (t) => {
  const { adapter, calls } = await tableAdapter(t, true);
  await adapter.send({
    ...tableReply,
    mentions: ['79', '81'],
    text: [
      '## Heading',
      '*intro* and ~~old~~',
      '- [link](https://example.test)',
      '  2. nested',
      '> Quote',
      '```ts',
      'const cost = "$400-600K";',
      '```',
      '| Item | Owner |',
      '| --- | --- |',
      '| `key` | [Alex](tg://user?id=79) and [Pat](tg://user?id=80) |',
    ].join('\n'),
  });
  assert.equal(calls[0]?.method, 'sendRichMessage');
  assert.deepEqual(calls[0]?.body.rich_message, {
    blocks: [
      { type: 'heading', size: 2, text: 'Heading' },
      {
        type: 'paragraph',
        text: [
          { type: 'italic', text: 'intro' },
          ' and ',
          { type: 'strikethrough', text: 'old' },
        ],
      },
      {
        type: 'list',
        items: [
          {
            blocks: [
              {
                type: 'paragraph',
                text: {
                  type: 'url',
                  text: 'link',
                  url: 'https://example.test',
                },
              },
              {
                type: 'list',
                items: [
                  {
                    type: '1',
                    value: 2,
                    blocks: [{ type: 'paragraph', text: 'nested' }],
                  },
                ],
              },
            ],
          },
        ],
      },
      { type: 'blockquote', blocks: [{ type: 'paragraph', text: 'Quote' }] },
      { type: 'pre', text: 'const cost = "$400-600K";', language: 'ts' },
      {
        type: 'table',
        is_bordered: true,
        cells: [
          [
            { text: 'Item', is_header: true, align: 'left', valign: 'top' },
            { text: 'Owner', is_header: true, align: 'left', valign: 'top' },
          ],
          [
            {
              text: { type: 'code', text: 'key' },
              align: 'left',
              valign: 'top',
            },
            {
              text: [
                {
                  type: 'mention',
                  text: '@example_user',
                  username: 'example_user',
                },
                ' and ',
                { type: 'text_mention', text: 'Pat', user: { id: 80 } },
              ],
              align: 'left',
              valign: 'top',
            },
          ],
        ],
      },
      {
        type: 'paragraph',
        text: { type: 'text_mention', text: 'user 81', user: { id: 81 } },
      },
    ],
  });
});

test('keeps non-table, approval, and button messages on sendMessage with rich messages enabled', async (t) => {
  const { adapter, calls } = await tableAdapter(t, true);
  const buttons = [{ label: 'Approve', id: 'approval:once:1' }];
  await adapter.send({ ...tableReply, text: 'Hello **world**' });
  await adapter.send({ ...tableReply, text: '```\n' + priceTable + '\n```' });
  await adapter.send({ ...tableReply, approval: true, buttons });
  await adapter.send({ ...tableReply, buttons });
  assert.deepEqual(
    calls.map(({ method }) => method),
    Array(4).fill('sendMessage'),
  );
  assert.deepEqual(
    calls.map(({ body }) => body.text),
    ['Hello world', priceTable, priceTable, 'Plan\n• Cost: $400-600K'],
  );
  for (const { body } of calls.slice(2))
    assert.deepEqual(body.reply_markup, {
      inline_keyboard: [
        [{ text: 'Approve', callback_data: 'approval:once:1' }],
      ],
    });
});

test('sends rich text with mention links and adds recipients', async (t) => {
  const { adapter, calls } = await tableAdapter(t, true);
  await adapter.send({
    ...tableReply,
    text: priceTable.replace('**Plan**', '[Alex](tg://user?id=79)'),
  });
  await adapter.send({ ...tableReply, mentions: ['79'] });
  assert.deepEqual(
    calls.map(({ method }) => method),
    ['sendRichMessage', 'sendRichMessage'],
  );
  assert.match(
    JSON.stringify(calls[0]?.body),
    /"type":"mention","text":"@example_user"/,
  );
  assert.match(
    JSON.stringify(calls[1]?.body),
    /"type":"mention","text":"@example_user"/,
  );
});

test('falls back to bullets for rich limits and logs only the reason', async (t) => {
  const { adapter, calls, warnings } = await tableAdapter(t, true);
  const row = (f: (index: number) => string) =>
    '| ' + Array.from({ length: 21 }, (_, i) => f(i)).join(' | ') + ' |';
  const wide = [
    row((i) => 'Col' + i),
    row(() => '---'),
    row((i) => 'value' + i),
  ].join('\n');
  const cases = [
    { text: wide, reason: 'table_columns', start: 'value0\n• Col1: value1' },
    {
      text: priceTable + '\n\n' + 'a'.repeat(32_768),
      reason: 'character_limit',
      start: 'Plan\n• Cost: $400-600K',
    },
    {
      text: priceTable + '\n' + '| x | y |\n'.repeat(498),
      reason: 'block_limit',
      start: 'Plan\n• Cost: $400-600K',
    },
    {
      text: priceTable + '\n\n' + '> '.repeat(17) + 'deep',
      reason: 'nesting_limit',
      start: 'Plan\n• Cost: $400-600K',
    },
    {
      text: priceTable
        .split('\n')
        .map((line) => '> '.repeat(22) + line)
        .join('\n'),
      reason: 'nesting_limit',
      start: 'Plan\n• Cost: $400-600K',
    },
  ];
  for (const { text, reason, start } of cases) {
    const first = calls.length;
    await adapter.send({ ...tableReply, text });
    assert.ok(
      calls.slice(first).every(({ method }) => method === 'sendMessage'),
    );
    assert.ok(String(calls[first]?.body.text).startsWith(start));
    assert.deepEqual(warnings.at(-1), {
      event: 'telegram.rich_fallback',
      reason,
    });
  }
  assert.equal(warnings.length, cases.length);
});

test('falls back to bullets after a rich 400 and preserves the send receipt', async (t) => {
  const { adapter, calls, warnings } = await tableAdapter(
    t,
    true,
    async (method) =>
      method === 'sendRichMessage'
        ? Response.json(
            {
              ok: false,
              error_code: 400,
              description: 'Rejected message content',
            },
            { status: 400 },
          )
        : ok({ message_id: 68 }),
  );
  const receipt = await adapter.send(tableReply);
  assert.deepEqual(
    calls.map(({ method }) => method),
    ['sendRichMessage', 'sendMessage'],
  );
  assert.deepEqual(calls[1]?.body, {
    chat_id: '-1001',
    message_thread_id: 17,
    reply_parameters: { message_id: 21, allow_sending_without_reply: true },
    text: 'Plan\n• Cost: $400-600K',
    entities: [{ type: 'bold', offset: 0, length: 4 }],
  });
  assert.equal(receipt.messageId, '68');
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0]?.event, 'telegram.rich_fallback');
  assert.ok(warnings[0]?.error instanceof Error);
  assert.match(warnings[0].error.message, /Rejected message content/);
});

test('does not send another message after an uncertain rich delivery', async (t) => {
  for (const status of [null, 503]) {
    const { adapter, calls, warnings } = await tableAdapter(
      t,
      true,
      async () => {
        if (status === null) throw new Error('Connection closed');
        return Response.json({ ok: false }, { status });
      },
    );
    await assert.rejects(
      adapter.send(tableReply),
      (error) => error instanceof SendFailure && error.deliveryUnknown,
    );
    assert.deepEqual(
      calls.map(({ method }) => method),
      ['sendRichMessage'],
    );
    assert.deepEqual(warnings, []);
  }
});

test('retries a rate-limited rich message as a rich message', async (t) => {
  const { adapter, calls, warnings } = await tableAdapter(
    t,
    true,
    async (_method, count) =>
      count === 1
        ? Response.json(
            { ok: false, error_code: 429, parameters: { retry_after: 0 } },
            { status: 429 },
          )
        : ok({ message_id: 79 }),
  );
  assert.equal((await adapter.send(tableReply)).messageId, '79');
  assert.deepEqual(
    calls.map(({ method }) => method),
    ['sendRichMessage', 'sendRichMessage'],
  );
  assert.deepEqual(warnings, []);
});

test('sends reactions, stickers and media to the current Telegram topic', async (t) => {
  const calls: { body: unknown; method: string }[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const method = new URL(String(input)).pathname.split('/').at(-1)!;
    if (method === 'getMe') return ok(me);
    if (method === 'getUpdates') return longPoll(init);
    const { body } = init ?? {};
    calls.push({
      method,
      body: typeof body === 'string' ? JSON.parse(body) : body,
    });
    return ok(
      method === 'setMessageReaction'
        ? true
        : { message_id: 30 + calls.length },
    );
  };
  const adapter = new TelegramAdapter({ fetch }, 'tg', '1:fake');
  await adapter.start({ emit: async () => {} });
  t.after(() => adapter.stop());
  const signal = AbortSignal.timeout(3000);
  const dest = { chatId: '-1001', threadId: '17', replyTo: '23' };
  await adapter.sendReaction({ ...dest, messageId: '23', emoji: '👍' }, signal);
  await assert.rejects(
    adapter.sendReaction({ ...dest, messageId: '23', emoji: '🐱' }, signal),
    /does not support/,
  );
  assert.equal(
    (await adapter.sendSticker({ ...dest, fileId: 'CAAC_file-ID' }, signal))
      .messageId,
    '32',
  );
  assert.throws(
    () =>
      adapter.sendSticker(
        { ...dest, fileId: 'https://example.test/sticker' },
        signal,
      ),
    /file ID/,
  );
  const upload = {
    ...dest,
    file: {
      bytes: Buffer.from('file bytes'),
      name: 'test.png',
      mime: 'image/png',
    },
    preview: () => assert.fail('Telegram uploads need no preview'),
  };
  assert.equal(
    (
      await adapter.sendImage(
        {
          ...upload,
          caption: '**Photo** & reply',
          format: 'markdown',
          sourceUrl: 'https://images.example.test/test.png',
        },
        signal,
      )
    ).messageId,
    '33',
  );
  assert.equal((await adapter.sendFile(upload, signal)).messageId, '34');
  assert.equal(
    (
      await adapter.sendFile(
        {
          ...upload,
          file: { ...upload.file, mime: 'video/mp4', name: 'test.mp4' },
        },
        signal,
      )
    ).messageId,
    '35',
  );
  for (const [mime, name, messageId] of [
    ['audio/ogg', 'speech.ogg', '36'],
    ['audio/mp4', 'track.m4a', '37'],
  ] as const) {
    const receipt = await adapter.sendAudio(
      { ...upload, file: { ...upload.file, mime, name } },
      signal,
    );
    assert.equal(receipt.messageId, messageId);
    assert.equal(receipt.parts[0]?.text, '[audio]');
  }
  const large = {
    ...upload,
    file: { ...upload.file, bytes: Buffer.alloc(10 * 1024 ** 2 + 1) },
  };
  assert.throws(() => adapter.sendImage(large, signal), /10 MB size limit/);
  assert.deepEqual(
    calls.map(({ method }) => method),
    [
      'setMessageReaction',
      'sendSticker',
      'sendPhoto',
      'sendDocument',
      'sendVideo',
      'sendVoice',
      'sendAudio',
    ],
  );
  assert.deepEqual(calls[0]?.body, {
    chat_id: dest.chatId,
    message_id: 23,
    reaction: [{ type: 'emoji', emoji: '👍' }],
  });
  const reply = { message_id: 23, allow_sending_without_reply: true };
  assert.deepEqual(calls[1]?.body, {
    chat_id: dest.chatId,
    message_thread_id: 17,
    reply_parameters: reply,
    sticker: 'CAAC_file-ID',
  });
  const fields = [
    ['photo', 'test.png', 'image/png'],
    ['document', 'test.png', 'image/png'],
    ['video', 'test.mp4', 'video/mp4'],
    ['voice', 'speech.ogg', 'audio/ogg'],
    ['audio', 'track.m4a', 'audio/mp4'],
  ] as const;
  for (const [i, [field, name, mime]] of fields.entries()) {
    const form = calls[i + 2]?.body;
    assert.ok(form instanceof FormData);
    assert.equal(form.get('chat_id'), dest.chatId);
    assert.equal(form.get('message_thread_id'), '17');
    assert.deepEqual(JSON.parse(String(form.get('reply_parameters'))), reply);
    const file = form.get(field);
    assert.ok(file instanceof File);
    assert.equal(file.name, name);
    assert.equal(file.type, mime);
    assert.equal(await file.text(), 'file bytes');
    if (field === 'photo') {
      assert.equal(form.get('caption'), 'Photo & reply');
      assert.deepEqual(JSON.parse(String(form.get('caption_entities'))), [
        { type: 'bold', offset: 0, length: 5 },
      ]);
    }
  }
});

test('an approval photo carries the card and buttons, and the decision edits its caption', async (t) => {
  const calls: { body: unknown; method: string }[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const method = new URL(String(input)).pathname.split('/').at(-1)!;
    if (method === 'getMe') return ok(me);
    if (method === 'getUpdates') return longPoll(init);
    const { body } = init ?? {};
    calls.push({
      method,
      body: typeof body === 'string' ? JSON.parse(body) : body,
    });
    return ok(method === 'sendPhoto' ? { message_id: 40 } : true);
  };
  const adapter = new TelegramAdapter({ fetch }, 'tg', '1:fake');
  await adapter.start({ emit: async () => {} });
  t.after(() => adapter.stop());
  assert.equal(adapter.capabilities.images?.buttons, true);
  const prompt = '🔔 Approve\nhttps://x.com · Click · Post';
  const receipt = await adapter.sendImage(
    {
      chatId: '-1001',
      threadId: '17',
      replyTo: '23',
      approval: true,
      buttons: [
        { id: 'approval:once:a', label: 'Approve' },
        { id: 'approval:deny:a', label: 'Deny' },
      ],
      caption: prompt,
      entities: [{ type: 'pre', offset: 11, length: 10 }],
      parseTextMentions: false,
      file: {
        bytes: Buffer.from('jpeg bytes'),
        name: 'approval.jpg',
        mime: 'image/jpeg',
      },
      preview: () => assert.fail('Telegram uploads need no preview'),
    },
    AbortSignal.timeout(3000),
  );
  assert.ok(!('queued' in receipt));
  assert.equal(receipt.messageId, '40');
  assert.equal(receipt.parts?.[0]?.text, prompt);
  assert.deepEqual(receipt.approvalEntities, [
    { type: 'pre', offset: 11, length: 10 },
  ]);
  const form = calls[0]?.body;
  assert.ok(form instanceof FormData);
  assert.equal(calls[0]?.method, 'sendPhoto');
  assert.equal(form.get('caption'), prompt);
  assert.deepEqual(JSON.parse(String(form.get('reply_markup'))), {
    inline_keyboard: [
      [
        { text: 'Approve', callback_data: 'approval:once:a' },
        { text: 'Deny', callback_data: 'approval:deny:a' },
      ],
    ],
  });
  assert.ok(form.get('photo') instanceof File);

  await adapter.respondToApproval({
    chatId: '-1001',
    messageId: '40',
    queryId: 'approved',
    decision: 'approve',
    decisionText: '✅ Approved',
    notice: '✅ Approved',
    image: true,
    prompt,
    entities: [{ type: 'pre', offset: 11, length: 10 }],
  });
  // A caption is limited to 1024 characters, so a long prompt is shortened.
  await adapter.respondToApproval({
    chatId: '-1001',
    messageId: '41',
    decision: 'expired',
    decisionText: '⌛ Expired',
    notice: 'Expired',
    image: true,
    prompt: 'x'.repeat(2000),
  });
  assert.deepEqual(
    calls.slice(1).map(({ method }) => method),
    ['answerCallbackQuery', 'editMessageCaption', 'editMessageCaption'],
  );
  assert.deepEqual(calls[2]?.body, {
    chat_id: '-1001',
    message_id: 40,
    caption: prompt + '\n\n✅ Approved',
    caption_entities: [{ type: 'pre', offset: 11, length: 10 }],
    reply_markup: { inline_keyboard: [] },
  });
  const expired = calls[3]?.body as { caption: string };
  assert.equal(expired.caption.length, 1024);
  assert.ok(expired.caption.endsWith('\n\n⌛ Expired'));
});

test('Telegram sends an album with a caption and retries rejected entities as plain text', async (t) => {
  const forms: FormData[] = [];
  const warnings: string[] = [];
  const updates: string[] = [];
  const adapter = new TelegramAdapter(
    {
      async fetch(input, init) {
        const method = String(input).split('/').at(-1);
        if (method === 'getMe') return ok(me);
        if (method === 'getUpdates') return longPoll(init);
        if (
          method === 'editMessageText' ||
          method === 'editMessageCaption' ||
          method === 'deleteMessage'
        ) {
          const body = JSON.parse(String(init?.body));
          assert.equal(body.chat_id, '-1001');
          updates.push(method);
          if (method === 'editMessageText')
            return Response.json(
              {
                ok: false,
                error_code: 400,
                description:
                  'Bad Request: there is no text in the message to edit',
              },
              { status: 400 },
            );
          if (method === 'editMessageCaption') {
            assert.equal(body.message_id, 41);
            assert.equal(body.caption, 'Updated caption');
          } else assert.equal(body.message_id, 43);
          return ok(true);
        }
        assert.equal(method, 'sendMediaGroup');
        assert.ok(init?.body instanceof FormData);
        forms.push(init.body);
        if (forms.length === 1)
          return Response.json(
            {
              ok: false,
              error_code: 400,
              description: "Bad Request: can't parse entities",
            },
            { status: 400 },
          );
        return ok(
          [41, 42, 43].map((message_id) => ({
            message_id,
            media_group_id: 'album-7',
          })),
        );
      },
    },
    'tg',
    '1:fake',
  );
  await adapter.start({
    emit: async () => {},
    logError: (event) => warnings.push(event),
  });
  t.after(() => adapter.stop());
  const names = ['first.png', 'second.png', 'third.png'];
  const receipt = await adapter.sendImageGroup(
    {
      chatId: '-1001',
      threadId: '17',
      replyTo: '23',
      caption: '**Which one?**',
      format: 'markdown',
      images: names.map((name) => ({
        file: { bytes: Buffer.from(name), name, mime: 'image/png' },
        preview: () => assert.fail('Unexpected preview'),
      })),
    },
    AbortSignal.timeout(3_000),
  );
  assert.equal(receipt.messageId, '41');
  assert.deepEqual(
    receipt.parts.map(({ messageId, albumId, text }) => [
      messageId,
      albumId,
      text,
    ]),
    [
      ['41', 'album-7', 'Which one?'],
      ['42', 'album-7', '[image]'],
      ['43', 'album-7', '[image]'],
    ],
  );
  assert.deepEqual(warnings, ['telegram.entities_rejected']);
  assert.equal(forms.length, 2);
  for (const [attempt, form] of forms.entries()) {
    assert.equal(form.get('message_thread_id'), '17');
    assert.deepEqual(JSON.parse(String(form.get('reply_parameters'))), {
      message_id: 23,
      allow_sending_without_reply: true,
    });
    assert.deepEqual(
      JSON.parse(String(form.get('media'))),
      names.map((_, index) => ({
        type: 'photo',
        media: `attach://photo${index}`,
        ...(index === 0 && {
          caption: 'Which one?',
          ...(attempt === 0 && {
            caption_entities: [{ type: 'bold', offset: 0, length: 10 }],
          }),
        }),
      })),
    );
    for (const [index, name] of names.entries()) {
      const file = form.get(`photo${index}`);
      assert.ok(file instanceof File);
      assert.equal(file.name, name);
      assert.equal(await file.text(), name);
    }
  }
  const signal = AbortSignal.timeout(3_000);
  await adapter.editMessage(
    { chatId: '-1001', messageId: receipt.messageId },
    { text: 'Updated caption' },
    signal,
  );
  await adapter.deleteMessage(
    { chatId: '-1001', messageId: receipt.parts[2]!.messageId },
    signal,
  );
  assert.deepEqual(updates, [
    'editMessageText',
    'editMessageCaption',
    'deleteMessage',
  ]);
});

test('Telegram media retries a group migration and returns the new native destination', async (t) => {
  const forms: FormData[] = [];
  const events: InboundEvent[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const method = new URL(String(input)).pathname.split('/').at(-1)!;
    if (method === 'getMe') return ok(me);
    if (method === 'getUpdates') return longPoll(init);
    assert.equal(method, 'sendDocument');
    assert.ok(init?.body instanceof FormData);
    forms.push(init.body);
    if (forms.length === 1)
      return Response.json({
        ok: false,
        error_code: 400,
        parameters: { migrate_to_chat_id: -2002 },
      });
    return ok({ message_id: 3 });
  };
  const adapter = new TelegramAdapter({ fetch }, 'tg', '1:fake');
  await adapter.start({
    emit: async (event) => {
      events.push(event);
    },
  });
  t.after(() => adapter.stop());
  const result = await adapter.sendFile(
    {
      chatId: '-1001',
      replyTo: '3',
      threadId: '7',
      file: { name: 'note.txt', bytes: Buffer.from('note') },
      preview: () => assert.fail('unexpected preview'),
    },
    AbortSignal.timeout(3000),
  );
  assert.deepEqual(events, [
    { type: 'chat-migrated', chatId: '-1001', newChatId: '-2002' },
  ]);
  assert.equal(forms[0]?.get('chat_id'), '-1001');
  assert.equal(forms[1]?.get('chat_id'), '-2002');
  assert.equal(forms[1]?.has('message_thread_id'), false);
  assert.equal(forms[1]?.has('reply_parameters'), false);
  assert.equal(result.parts?.[0]?.chatId, '-2002');
  assert.equal(result.messageId, '3');
});

test('Telegram retrieves file references and types for a sticker set', async (t) => {
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const method = new URL(String(input)).pathname.split('/').at(-1)!;
    if (method === 'getMe') return ok(me);
    if (method === 'getUpdates') return longPoll(init);
    assert.equal(method, 'getStickerSet');
    assert.deepEqual(JSON.parse(String(init?.body)), { name: 'example' });
    return ok({
      stickers: [
        { file_id: 'static', file_unique_id: 'one', emoji: '🥰' },
        {
          file_id: 'tgs',
          file_unique_id: 'two',
          is_animated: true,
          thumbnail: { file_id: 'thumb' },
        },
        { file_id: 'webm', file_unique_id: 'three', is_video: true },
      ],
    });
  };
  const adapter = new TelegramAdapter({ fetch }, 'tg', '1:fake');
  await adapter.start({ emit: async () => {} });
  t.after(() => adapter.stop());
  const stickers = await adapter.getStickerSet(
    'example',
    AbortSignal.timeout(3000),
  );
  assert.deepEqual(
    stickers.map(({ fileId, uniqueId, stickerFormat }) => [
      fileId,
      uniqueId,
      stickerFormat,
    ]),
    [
      ['static', 'one', 'static'],
      ['tgs', 'two', 'lottie'],
      ['webm', 'three', 'video'],
    ],
  );
  assert.equal(stickers[0]?.emoji, '🥰');
  assert.equal(stickers[1]?.thumbnail?.fileId, 'thumb');
});

test(
  'Telegram conforms to the platform contract',
  { timeout: 5000 },
  async () => {
    const chatId = '79';
    const upload = (name: string, mime: string) => ({
      chatId,
      file: { name, bytes: Buffer.from('fixture'), mime },
      preview: () => assert.fail('Unexpected Telegram preview'),
    });
    await checkAdapterContract({
      message: { chatId, text: 'Contract message' },
      media: {
        images: upload('test.png', 'image/png'),
        files: upload('test.txt', 'text/plain'),
        audio: upload('test.m4a', 'audio/mp4'),
      },
      oversizedError: /size limit/i,
      startupError: /getMe|token|unauthorized/i,
      create(scenario) {
        let startupCalls = 0;
        let deliveryCount = 0;
        let typingCalls = 0;
        let firstPoll = true;
        const typed = Promise.withResolvers<void>();
        const received = Promise.withResolvers<void>();
        const startup = Promise.withResolvers<void>();
        const adapter = new TelegramAdapter(
          {
            typingIntervalMs: 20,
            async fetch(input, init) {
              const method = String(input).split('/').at(-1);
              switch (method) {
                case 'getMe':
                  startupCalls++;
                  if (scenario === 'pending') {
                    startup.resolve();
                    return longPoll(init);
                  }
                  if (scenario === 'failed')
                    return Response.json(
                      {
                        ok: false,
                        error_code: 401,
                        description: 'Unauthorized',
                      },
                      { status: 401 },
                    );
                  return ok(me);
                case 'getUpdates':
                  if (firstPoll) {
                    firstPoll = false;
                    return ok([
                      {
                        update_id: 1,
                        message: {
                          ...address,
                          from,
                          message_id: 21,
                          text: 'hello',
                        },
                      },
                      {
                        update_id: 2,
                        message: {
                          ...address,
                          from: me,
                          message_id: 22,
                          text: 'echo',
                        },
                      },
                    ]);
                  }
                  received.resolve();
                  return longPoll(init);
                case 'sendChatAction':
                  typingCalls++;
                  typed.resolve();
                  return ok(true);
                case 'sendMessage':
                case 'sendDocument':
                case 'sendPhoto':
                case 'sendAudio':
                  return ok({ message_id: ++deliveryCount });
                case 'sendMediaGroup': {
                  assert.ok(init?.body instanceof FormData);
                  const images = JSON.parse(
                    String(init.body.get('media')),
                  ) as unknown[];
                  return ok(
                    images.map(() => ({
                      message_id: ++deliveryCount,
                      media_group_id: 'contract-album',
                    })),
                  );
                }
                default:
                  assert.fail('Unexpected Telegram method: ' + method);
              }
            },
          },
          'tg',
          '1:fake',
        );
        return {
          adapter,
          startupCalls: () => startupCalls,
          startupEntered: startup.promise,
          deliveryCount: () => deliveryCount,
          async receive() {
            await received.promise;
            return {
              messageId: '21',
              ownEcho: { disposition: 'emitted', messageId: '22' },
            };
          },
          typing: {
            calls: () => typingCalls,
            waitForCall: () => typed.promise,
            tick: () => delay(50),
          },
        };
      },
    });
  },
);

test('the accepted bot token check carries zh-TW text', async () => {
  const checks = await telegramChecks({
    arch: process.arch,
    platform: process.platform,
    runtimeDir: '/tmp/runtime/platform-telegram',
    workspace: '/tmp/work',
    entry: {
      id: 'tg',
      kind: 'telegram',
      tokenEnv: 'TELEGRAM_TOKEN',
    } as PlatformInstanceConfig,
    credential: (key) => (key === 'TELEGRAM_TOKEN' ? '1:fake' : undefined),
    fetch: async () => ok(me),
    runCommand: () => assert.fail('No command expected'),
  });
  assert.deepEqual(checks, [
    {
      id: 'telegram-token',
      title: 'Telegram bot token',
      capabilities: ['platform'],
      status: 'ok',
      detail: 'Telegram accepted the bot token.',
      localized: {
        'zh-TW': {
          title: 'Telegram 機器人權杖',
          detail: 'Telegram 已接受機器人權杖。',
        },
      },
    },
  ]);
});

test('an approval card sends a collapsed section with its buttons and keeps it when the decision edits the card', async (t) => {
  const calls: { body: unknown; method: string }[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const method = new URL(String(input)).pathname.split('/').at(-1)!;
    if (method === 'getMe') return ok(me);
    if (method === 'getUpdates') return longPoll(init);
    const { body } = init ?? {};
    calls.push({
      method,
      body: typeof body === 'string' ? JSON.parse(body) : body,
    });
    return ok(
      method === 'sendMessage'
        ? { message_id: 50, chat: { id: -1001 }, text: '' }
        : true,
    );
  };
  const adapter = new TelegramAdapter({ fetch }, 'tg', '1:fake');
  await adapter.start({ emit: async () => {} });
  t.after(() => adapter.stop());
  assert.equal(adapter.capabilities.collapsibleText, true);
  const prompt =
    'Card\nChange 1\nBefore: a\n\nContext\nChange 1\nOld paragraph.';
  const quote = {
    type: 'expandableQuote' as const,
    offset: prompt.indexOf('Change 1\nOld'),
    length: 'Change 1\nOld paragraph.'.length,
  };
  const receipt = await adapter.send({
    chatId: '-1001',
    approval: true,
    parseTextMentions: false,
    text: prompt,
    entities: [quote],
    buttons: [
      { id: 'approval:once:a', label: 'Approve' },
      { id: 'approval:deny:a', label: 'Deny' },
    ],
  });
  const telegramQuote = {
    type: 'expandable_blockquote',
    offset: quote.offset,
    length: quote.length,
  };
  assert.deepEqual(calls[0], {
    method: 'sendMessage',
    body: {
      chat_id: '-1001',
      text: prompt,
      entities: [telegramQuote],
      reply_markup: {
        inline_keyboard: [
          [
            { text: 'Approve', callback_data: 'approval:once:a' },
            { text: 'Deny', callback_data: 'approval:deny:a' },
          ],
        ],
      },
    },
  });
  assert.deepEqual(receipt.approvalEntities, [
    { type: 'expandableQuote', offset: quote.offset, length: quote.length },
  ]);

  await adapter.respondToApproval({
    chatId: '-1001',
    messageId: '50',
    decision: 'approve',
    decisionText: '✅ Approved',
    notice: '✅ Approved',
    prompt,
    entities: receipt.approvalEntities,
  });
  const edit = calls.at(-1)!;
  assert.equal(edit.method, 'editMessageText');
  assert.deepEqual((edit.body as { entities: unknown }).entities, [
    telegramQuote,
  ]);
});

test('links supergroup and forum topic messages but not private chats or basic groups', () => {
  const adapter = new TelegramAdapter(
    { fetch: () => Promise.reject(new Error('unexpected request')) },
    'tg',
    '1:fake',
  );
  const link = adapter.messageLink.bind(adapter);
  assert.equal(
    link({ chatId: '-1001234567890', messageId: '55' }),
    'https://t.me/c/1234567890/55',
  );
  assert.equal(
    link({ chatId: '-1001234567890', messageId: '55', threadId: '17' }),
    'https://t.me/c/1234567890/17/55',
  );
  assert.equal(
    link({ chatId: '-1001234567890', threadId: '17' }),
    'https://t.me/c/1234567890/17',
  );
  assert.equal(link({ chatId: '-1001234567890' }), undefined);
  assert.equal(link({ chatId: '79', messageId: '55' }), undefined);
  assert.equal(link({ chatId: '-4012345678', messageId: '55' }), undefined);
  assert.equal(link({ chatId: '-1001234567890', messageId: '5a' }), undefined);
});

test('sends link_preview_options.is_disabled on every part only when linkPreview is false', async (t) => {
  const sent: Record<string, unknown>[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const method = String(input).split('/').at(-1);
    if (method === 'getMe') return ok(me);
    if (method === 'getUpdates') return longPoll(init);
    assert.equal(method, 'sendMessage');
    sent.push(JSON.parse(String(init?.body)));
    return ok({ message_id: sent.length });
  };
  const adapter = new TelegramAdapter({ fetch }, 'tg', '1:fake');
  t.after(() => adapter.stop());
  await adapter.start({ emit: () => Promise.resolve() });
  const long = 'x'.repeat(4094) + '\n\nhttps://example.com';
  await adapter.send({ chatId: '-77', text: long, linkPreview: false });
  assert.equal(sent.length, 2);
  for (const body of sent)
    assert.deepEqual(body.link_preview_options, { is_disabled: true });
  sent.length = 0;
  await adapter.send({ chatId: '-77', text: 'https://example.com' });
  await adapter.send({
    chatId: '-77',
    text: 'https://example.com',
    linkPreview: true,
  });
  assert.equal(sent.length, 2);
  for (const body of sent) assert.equal('link_preview_options' in body, false);
});

test('a table without link previews skips the rich message and disables previews', async (t) => {
  const { adapter, calls } = await tableAdapter(t, true);
  await adapter.send({ ...tableReply, linkPreview: false });
  assert.ok(calls.length > 0);
  for (const { method, body } of calls) {
    assert.equal(method, 'sendMessage');
    assert.deepEqual(body.link_preview_options, { is_disabled: true });
  }
});
