import type {
  AgentRequest,
  InboundMessage,
  OutboundMessage,
  PlatformAdapter,
} from '@tsugimori/plugin-sdk';
import type { BotNoticeKind } from '@tsugimori/storage';

import { renderContextLine } from '@tsugimori/plugin-sdk';
import { Tracer } from '@tsugimori/trace';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import type { HookRunner } from '../src/hooks.ts';

import { mapEvent } from '../../../plugins/platform-line/src/updates.ts';
import { ChatChoices } from '../src/chat-choices.ts';
import { Outbound } from '../src/outbound.ts';
import { systemMessages } from '../src/system-messages.ts';
import { TaskProgress } from '../src/task-progress.ts';
import {
  adapterId,
  chat,
  fixture,
  inbound,
  migratedStore,
  until,
} from './fixtures/gateway.ts';

const en = systemMessages('en').botNotices;
const zh = systemMessages('zh-TW').botNotices;

async function unit(t: TestContext) {
  const store = await migratedStore();
  const trace = new Tracer(store, { ringSize: 50 });
  t.after(async () => {
    await trace.flush();
    store.close();
  });
  const outbound = new Outbound({
    hooks: { emit: async () => {} } as unknown as HookRunner,
    log: () => {},
    redact: (text) => text,
    store,
    trace,
  });
  const sent: OutboundMessage[] = [];
  const edits: string[] = [];
  const adapter: PlatformAdapter = {
    id: adapterId,
    kind: 'fake',
    capabilities: {
      outboundRate: { minIntervalMs: 0, editIntervalMs: 0 },
    },
    async start() {},
    async stop() {},
    async send(message) {
      sent.push(message);
      return { messageId: `sent-${sent.length}` };
    },
    async editMessage(_target, { text }) {
      edits.push(text);
    },
    async deleteMessage() {},
  };
  const notice = (messageId: string) =>
    store.getReplyTarget(chat, messageId)?.metadata?.botNotice &&
    store.getReplyTarget(chat, messageId);
  return { adapter, edits, notice, outbound, sent, store, trace };
}

/** A LINE group message from `member` quoting `quotedMessageId`. */
function line(
  id: string,
  quotedMessageId: string,
  message: Record<string, unknown> = {},
): InboundMessage {
  const mapped = mapEvent(
    {
      type: 'message',
      source: { type: 'group', groupId: chat.chatId, userId: 'member' },
      message: {
        id,
        type: 'text',
        text: 'What did that say?',
        quotedMessageId,
        ...message,
      },
    },
    { emit: async () => undefined },
  );
  assert.ok(mapped);
  return mapped.inbound as InboundMessage;
}

async function group(t: TestContext, locale: 'en' | 'zh-TW' = 'en') {
  const requests: AgentRequest[] = [];
  const f = await fixture(
    t,
    async function* (request) {
      requests.push(request);
      yield { type: 'text.final', text: 'Agent reply' };
    },
    true,
    { locale },
  );
  await f.platform.emit(
    inbound('allow', '/allowlist add', { chatKind: 'group' }),
  );
  await f.gateway.idle();
  const decision = (messageId: string) =>
    f.gateway.admin
      .chat(chat)
      ?.messages.find(({ trigger }) => trigger?.messageId === messageId)
      ?.trigger?.reason;
  /** A notice recorded before the gateway or adapter restarted. */
  const notice = (
    messageId: string,
    kind: BotNoticeKind,
    text: string | null = null,
  ) =>
    f.store.recordBotNotice({ ...chat, messageId, kind, text, updatedAt: 1 });
  /** The reply target the agent saw for `messageId`. */
  const replyTo = (messageId: string) => {
    for (const request of requests) {
      const block = request.context.find(
        ({ message }) => message?.id === messageId,
      );
      if (block)
        return JSON.parse(renderContextLine(block)).replyTo as Record<
          string,
          unknown
        >;
    }
  };
  return { ...f, decision, notice, replyTo, requests };
}

test('a progress message keeps only the framework status text, and the newest one', async (t) => {
  const u = await unit(t);
  const progress = new TaskProgress(
    { log: () => {}, outbound: u.outbound, redact: (text) => text },
    u.adapter,
    { chatId: chat.chatId },
    'task',
    new AbortController().signal,
    new AbortController().signal,
    () => {},
  );
  progress.note('Thinking… 1s');
  await until(t, () => u.notice('sent-1') !== undefined);
  let target = u.notice('sent-1')!;
  assert.deepEqual(target.metadata?.botNotice, {
    kind: 'progress-status',
    saved: true,
  });
  assert.equal(target.text, 'Thinking… 1s');
  // An edit of the status keeps the new text.
  progress.note('Preparing exec.run… 2s');
  await until(t, () => u.notice('sent-1')?.text === 'Preparing exec.run… 2s');
  // The agent's own line can carry anything, so only the kind stays.
  await progress.update(
    'Reading the token in secrets.env',
    AbortSignal.timeout(1000),
  );
  await until(
    t,
    () => u.notice('sent-1')?.metadata?.botNotice?.kind === 'progress',
  );
  target = u.notice('sent-1')!;
  assert.equal(target.text, '');
  assert.equal(target.metadata?.botNotice?.saved, false);
  assert.ok(u.edits.some((text) => text.includes('secrets.env')));
});

test('notices are written after the send returns', async (t) => {
  const u = await unit(t);
  await u.outbound.sendNotice(
    u.adapter,
    { chatId: chat.chatId, text: 'No setup is in progress.' },
    'setup-notice',
  );
  // The send resolves before the write, which runs on its own.
  assert.equal(u.notice('sent-1'), undefined);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(u.notice('sent-1')?.text, 'No setup is in progress.');
});

test('a setup secret prompt and LINE approval results keep only their kind', async (t) => {
  const u = await unit(t);
  const ids = await u.outbound.sendSecret(u.adapter, {
    chatId: chat.chatId,
    text: 'Send the bot token: https://login.example/?code=123456',
  });
  assert.deepEqual(ids, [{ chatId: chat.chatId, messageId: 'sent-1' }]);
  u.adapter.respondToApproval = async () => ({
    sent: [{ messageId: 'decision' }],
  });
  await u.outbound.respondToApproval(u.adapter, {
    chatId: chat.chatId,
    messageId: 'card',
    notice: '✅ Approved with token abc',
  });
  await new Promise((resolve) => setImmediate(resolve));
  const secret = u.notice('sent-1')!;
  assert.equal(secret.metadata?.botNotice?.kind, 'setup-secret');
  assert.equal(secret.text, '');
  const decision = u.notice('decision')!;
  assert.equal(decision.metadata?.botNotice?.kind, 'choice-feedback');
  assert.equal(decision.text, '');
  // The store never keeps text for a kind outside the text kinds.
  u.store.recordBotNotice({
    ...chat,
    messageId: 'menu',
    kind: 'menu',
    text: 'Pick a model for alice@example.com',
    updatedAt: 1,
  });
  assert.equal(u.notice('menu')?.text, '');
  assert.equal(u.notice('menu')?.metadata?.botNotice?.saved, false);
});

test('pruning records clears notice text but keeps the notice', async (t) => {
  const u = await unit(t);
  u.store.recordBotNotice({
    ...chat,
    messageId: 'status',
    kind: 'progress-status',
    text: 'Thinking… 3s',
    updatedAt: 1,
  });
  u.store.pruneRecords(0);
  const target = u.notice('status')!;
  assert.equal(target.metadata?.botNotice?.kind, 'progress-status');
  assert.equal(target.metadata?.botNotice?.saved, false);
});

test('LINE quotes of progress messages, menus and setup prompts reply to the bot after a restart', async (t) => {
  const f = await group(t);
  f.notice('progress', 'progress');
  f.notice('menu', 'menu');
  f.notice('secret', 'setup-secret');
  f.notice('decision', 'choice-feedback');
  for (const id of ['progress', 'menu', 'secret', 'decision'])
    await f.platform.emit(line(`quote-${id}`, id));
  await f.gateway.idle();
  for (const [id, kind] of [
    ['progress', 'progress'],
    ['menu', 'menu'],
    ['secret', 'setup-secret'],
    ['decision', 'choice-feedback'],
  ] as const) {
    assert.equal(f.decision(`quote-${id}`), 'reply-to-bot', id);
    const replyTo = f.replyTo(`quote-${id}`);
    assert.equal(replyTo?.text, undefined, id);
    assert.deepEqual(replyTo?.systemMessage, {
      kind,
      description: en.kinds[kind],
      notSaved: en.notSaved,
    });
  }
  assert.equal(f.requests.length, 4);
  // History, the console's message list and the agent's context hold no notice.
  const listed = f.gateway.admin.chat(chat)!.messages;
  for (const id of ['progress', 'menu', 'secret', 'decision']) {
    assert.equal(f.store.getMessage(chat, id), undefined);
    assert.ok(!listed.some(({ messageId }) => messageId === id));
    assert.ok(
      !f.requests.some((request) =>
        request.context.some(({ message }) => message?.id === id),
      ),
    );
  }
  // The console shows the description and the platform ID on the reply.
  const reply = listed.find(({ messageId }) => messageId === 'quote-menu');
  assert.equal(reply?.replyTo, 'menu');
  assert.deepEqual(reply?.replySystemMessage, {
    kind: 'menu',
    description: en.kinds.menu,
    notSaved: en.notSaved,
  });
});

test('a quote of a kept status gives its text, and an edit shows the newest', async (t) => {
  const f = await group(t);
  f.notice('status', 'progress-status', 'Thinking… 1s');
  f.notice('status', 'progress-status', 'Preparing web.fetch… 4s');
  await f.platform.emit(line('quote-status', 'status'));
  await f.gateway.idle();
  assert.equal(f.decision('quote-status'), 'reply-to-bot');
  assert.deepEqual(f.replyTo('quote-status'), {
    id: 'status',
    text: 'Preparing web.fetch… 4s',
    systemMessage: {
      kind: 'progress-status',
      description: en.kinds['progress-status'],
    },
  });
  const listed = f.gateway.admin.chat(chat)!.messages;
  assert.deepEqual(
    listed.find(({ messageId }) => messageId === 'quote-status')
      ?.replySystemMessage,
    {
      kind: 'progress-status',
      description: en.kinds['progress-status'],
      text: 'Preparing web.fetch… 4s',
    },
  );
});

test('a quoted notice that tags someone else still replies to the bot', async (t) => {
  const f = await group(t);
  f.notice('menu', 'menu');
  const event = line('tag', 'menu', {
    text: '@Alice look',
    mention: { mentionees: [{ type: 'user', userId: 'alice', isSelf: false }] },
  });
  assert.equal(event.addressedToOther, true);
  await f.platform.emit(event);
  await f.gateway.idle();
  assert.equal(f.decision('tag'), 'reply-to-bot');
});

test('a Telegram quote of a kind without kept text drops the platform copy', async (t) => {
  const f = await group(t);
  f.notice('progress', 'progress');
  f.notice('status', 'progress-status', 'Thinking… 2s');
  // Telegram flags the reply and copies the quoted text and raw message.
  const telegram = (id: string, quoted: string, text: string) =>
    inbound(id, 'Explain that', {
      chatKind: 'group',
      userId: 'member',
      repliesToBot: true,
      replyTo: { id: quoted, text, quote: text },
      raw: { reply_to_message: { text } },
    });
  await f.platform.emit(
    telegram('to-progress', 'progress', 'Reading secrets.env token=abc'),
  );
  await f.platform.emit(telegram('to-status', 'status', 'Thinking… 9s'));
  await f.gateway.idle();
  assert.equal(f.decision('to-progress'), 'reply-to-bot');
  assert.equal(f.decision('to-status'), 'reply-to-bot');
  assert.deepEqual(f.replyTo('to-progress'), {
    id: 'progress',
    systemMessage: {
      kind: 'progress',
      description: en.kinds.progress,
      notSaved: en.notSaved,
    },
  });
  const stored = f.store.getMessage(chat, 'to-progress')!;
  assert.doesNotMatch(JSON.stringify(stored), /secrets\.env|token=abc/);
  // A kept kind gives the stored text, with the sender's quote.
  assert.deepEqual(f.replyTo('to-status'), {
    id: 'status',
    text: 'Thinking… 2s',
    quote: 'Thinking… 9s',
    systemMessage: {
      kind: 'progress-status',
      description: en.kinds['progress-status'],
    },
  });
});

test('the kind description and the not-saved notice follow the locale', async (t) => {
  const f = await group(t, 'zh-TW');
  f.notice('secret', 'setup-secret');
  await f.platform.emit(line('quote', 'secret'));
  await f.gateway.idle();
  assert.equal(f.decision('quote'), 'reply-to-bot');
  assert.deepEqual(f.replyTo('quote')?.systemMessage, {
    kind: 'setup-secret',
    description: zh.kinds['setup-secret'],
    notSaved: zh.notSaved,
  });
  assert.notEqual(zh.notSaved, en.notSaved);
});

test('a menu sent outside the chat history is recorded as a menu notice', async (t) => {
  const u = await unit(t);
  u.adapter.capabilities.inlineButtons = true;
  u.adapter.respondToApproval = async () => {};
  const choices = new ChatChoices({
    isOwner: () => true,
    locale: () => 'en',
    log: () => {},
    outbound: u.outbound,
    redact: (text) => text,
    trace: u.trace,
  });
  await choices.send(
    u.adapter,
    { chatId: chat.chatId, text: 'Remove alice@example.com?' },
    'owner',
    [{ value: 'yes', label: 'Yes' }],
    async () => {},
  );
  await until(t, () => u.notice('sent-1') !== undefined);
  const menu = u.notice('sent-1')!;
  assert.equal(menu.metadata?.botNotice?.kind, 'menu');
  assert.equal(menu.text, '');
  assert.equal(u.store.getMessage(chat, 'sent-1'), undefined);
  await choices.stop();
});

test('quotes of members and of other chats still do not reach the bot', async (t) => {
  const f = await group(t);
  f.store.recordBotNotice({
    adapterId: chat.adapterId,
    chatId: 'other-room',
    messageId: 'elsewhere',
    kind: 'menu',
    text: null,
    updatedAt: 1,
  });
  await f.platform.emit(
    inbound('member-said', 'Lunch?', { chatKind: 'group', userId: 'alice' }),
  );
  await f.platform.emit(line('quote-member', 'member-said'));
  await f.platform.emit(line('quote-elsewhere', 'elsewhere'));
  await f.gateway.idle();
  assert.equal(f.decision('quote-member'), 'not-addressed');
  assert.equal(f.decision('quote-elsewhere'), 'not-addressed');
  assert.equal(f.requests.length, 0);
});

test('the owner quoting a notice in a DM still triggers as dm-owner', async (t) => {
  const f = await group(t);
  f.notice('menu', 'menu');
  await f.platform.emit(
    inbound('owner-dm', 'And this?', { replyTo: { id: 'menu' } }),
  );
  await f.gateway.idle();
  assert.equal(f.decision('owner-dm'), 'dm-owner');
});
