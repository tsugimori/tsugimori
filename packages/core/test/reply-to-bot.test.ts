import type { AgentRequest, InboundMessage } from '@tsugimori/plugin-sdk';

import { renderContextLine } from '@tsugimori/plugin-sdk';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import { mapEvent } from '../../../plugins/platform-line/src/updates.ts';
import { chat, fixture, inbound } from './fixtures/gateway.ts';

const otherChat = { ...chat, chatId: 'other-room' };

async function group(t: TestContext) {
  const requests: AgentRequest[] = [];
  const f = await fixture(t, async function* (request) {
    requests.push(request);
    yield { type: 'text.final', text: 'Agent reply' };
  });
  await f.platform.emit(
    inbound('allow', '/allowlist add', { chatKind: 'group' }),
  );
  await f.gateway.idle();
  const decision = (messageId: string) =>
    f.gateway.admin
      .chat(chat)
      ?.messages.find(({ trigger }) => trigger?.messageId === messageId)
      ?.trigger?.reason;
  /** A bot message stored before the gateway or adapter restarted. */
  const botMessage = (
    messageId: string,
    text = 'Reminder: meeting at 20:00',
    at = chat,
  ) =>
    f.store.recordOutbound({
      ...at,
      messageId,
      direction: 'outbound',
      userId: null,
      replyTo: null,
      threadId: null,
      text,
      raw: null,
      metadata: { botMessage: true, forwarded: false },
    });
  return { ...f, decision, botMessage, requests };
}

/** A LINE group message from `member`, mapped by the LINE adapter. */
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
        text: 'Got it, thanks',
        quotedMessageId,
        ...message,
      },
    },
    { emit: async () => undefined },
  );
  assert.ok(mapped);
  assert.equal(mapped.inbound.type, 'message');
  return mapped.inbound as InboundMessage;
}

test('a LINE quote of a bot message stored before a restart replies to the bot', async (t) => {
  const f = await group(t);
  f.botMessage('bot-before-restart');
  const event = line('quote', 'bot-before-restart');
  assert.equal(event.repliesToBot, undefined);
  await f.platform.emit(event);
  await f.gateway.idle();
  assert.equal(f.decision('quote'), 'reply-to-bot');
  assert.equal(f.requests.length, 1);
  assert.equal(f.store.getMessage(chat, 'quote')?.metadata?.repliesToBot, true);
  const current = f.requests[0]!.context.find(
    ({ message }) => message?.id === 'quote',
  );
  assert.ok(current?.message);
  assert.equal(JSON.parse(renderContextLine(current)).repliesToYou, true);
  assert.match(f.platform.sent.at(-1)?.text ?? '', /Agent reply/);
});

test('a LINE quote of a bot message that mentions someone else replies to the bot', async (t) => {
  const f = await group(t);
  f.botMessage('bot-mention', '@Alice your turn');
  const event = line('quote-mention', 'bot-mention', {
    text: '@Alice ok',
    mention: { mentionees: [{ type: 'user', userId: 'alice', isSelf: false }] },
  });
  assert.equal(event.addressedToOther, true);
  await f.platform.emit(event);
  await f.gateway.idle();
  assert.equal(f.decision('quote-mention'), 'reply-to-bot');
  assert.equal(f.requests.length, 1);
});

test('a LINE quote of a bot image or sticker replies to the bot', async (t) => {
  const f = await group(t);
  f.botMessage('bot-image', '[image]');
  f.botMessage('bot-sticker', '[sticker]');
  await f.platform.emit(line('quote-image', 'bot-image'));
  await f.platform.emit(line('quote-sticker', 'bot-sticker'));
  await f.gateway.idle();
  assert.equal(f.decision('quote-image'), 'reply-to-bot');
  assert.equal(f.decision('quote-sticker'), 'reply-to-bot');
  assert.equal(f.requests.length, 2);
});

test('a quote of a bot message the gateway sent replies to the bot', async (t) => {
  const f = await group(t);
  await f.platform.emit(
    inbound('ask', 'Remind me', {
      chatKind: 'group',
      userId: 'member',
      mentionsBot: true,
    }),
  );
  await f.gateway.idle();
  const sent = f.platform.sent.at(-1)!;
  assert.equal(f.store.getMessage(chat, sent.messageId)?.direction, 'outbound');
  await f.platform.emit(line('follow-up', sent.messageId));
  await f.gateway.idle();
  assert.equal(f.decision('follow-up'), 'reply-to-bot');
  assert.equal(f.requests.length, 2);
});

test('a quote of another member does not trigger', async (t) => {
  const f = await group(t);
  await f.platform.emit(
    inbound('member-said', 'Lunch?', { chatKind: 'group', userId: 'alice' }),
  );
  await f.platform.emit(line('quote-member', 'member-said'));
  await f.gateway.idle();
  assert.equal(f.decision('quote-member'), 'not-addressed');
  assert.equal(
    f.store.getMessage(chat, 'quote-member')?.metadata?.repliesToBot,
    undefined,
  );
  assert.equal(f.requests.length, 0);
});

test('a quote of a bot message in another chat does not reply to the bot', async (t) => {
  const f = await group(t);
  f.botMessage('elsewhere', 'Reminder', otherChat);
  await f.platform.emit(line('quote-elsewhere', 'elsewhere'));
  await f.gateway.idle();
  assert.equal(f.decision('quote-elsewhere'), 'not-addressed');
  assert.equal(f.requests.length, 0);
});

test('the owner quoting a bot message in a DM still triggers as dm-owner', async (t) => {
  const f = await group(t);
  f.botMessage('bot-dm');
  await f.platform.emit(
    inbound('owner-dm', 'And this?', { replyTo: { id: 'bot-dm' } }),
  );
  await f.gateway.idle();
  assert.equal(f.decision('owner-dm'), 'dm-owner');
  assert.equal(f.requests.length, 1);
});

test('a platform that says who sent the quote keeps its reply-to-bot decision', async (t) => {
  const f = await group(t);
  const member = { chatKind: 'group' as const, userId: 'member' };
  await f.platform.emit(
    inbound('member-said', 'Lunch?', { chatKind: 'group', userId: 'alice' }),
  );
  // Telegram and Teams flag a reply to the bot even when the history does
  // not hold the quoted message, and leave other replies unflagged.
  await f.platform.emit(
    inbound('to-bot', 'Got it', {
      ...member,
      repliesToBot: true,
      replyTo: { id: 'not-stored' },
    }),
  );
  await f.platform.emit(
    inbound('to-member', 'Got it', {
      ...member,
      repliesToBot: false,
      replyTo: { id: 'member-said' },
    }),
  );
  await f.gateway.idle();
  assert.equal(f.decision('to-bot'), 'reply-to-bot');
  assert.equal(f.decision('to-member'), 'not-addressed');
  assert.equal(f.requests.length, 1);
});
