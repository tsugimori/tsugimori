import type { PlatformAdapter } from '@tsugimori/plugin-sdk';

import { approvalCallbackId } from '@tsugimori/auth';
import { PushWithheld } from '@tsugimori/plugin-sdk';
import { SqliteStore } from '@tsugimori/storage-sqlite';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';

import { Gateway, type Logger, PluginRegistry } from '../src/index.ts';
import { pushApprovalAction } from '../src/push-approvals.ts';
import {
  chat,
  createPlatform,
  fixture,
  inbound,
  until,
} from './fixtures/gateway.ts';

type SendOptions = Parameters<PlatformAdapter['send']>[1];

/** A metered fake platform that withholds every push to the work chat. */
async function withholding(
  t: Parameters<typeof fixture>[0],
  mode: 'ask' | 'never',
  locale: 'en' | 'zh-TW' = 'en',
) {
  const f = await fixture(
    t,
    async function* () {
      yield { type: 'text.final', text: 'Late answer' };
    },
    true,
    { locale, outboundPush: 'metered' },
  );
  // The owner's direct message receives the approval card.
  await f.platform.emit(inbound('owner-dm', 'Register', { chatId: 'owner' }));
  await f.gateway.idle();
  const calls: { options: SendOptions; text: string }[] = [];
  const send = f.platform.platform.send.bind(f.platform.platform);
  f.platform.platform.send = (message, options) => {
    calls.push({ options, text: message.text });
    if (message.chatId === chat.chatId && !options?.approvedPush)
      return Promise.reject(
        new PushWithheld({
          mode,
          parts: [],
          reason: 'reply-token-expired',
          remaining: options?.parts ?? [{ text: message.text }],
        }),
      );
    return send(message, options);
  };
  return { ...f, calls };
}

test('push ask sends a one-time approval card and pushes after approval', async (t) => {
  const f = await withholding(t, 'ask');
  const before = f.platform.sent.length;
  await f.platform.emit(inbound('late', 'question'));
  await f.gateway.idle();
  await until(t, () => f.platform.sent.length > before);
  const card = f.platform.sent.at(-1)!;
  assert.equal(card.chatId, 'owner');
  assert.equal(card.approval, true);
  assert.match(card.text, /Push this message\?/);
  assert.match(card.text, /Reason: the reply token expired/);
  assert.match(card.text, /Length: 11 characters/);
  assert.match(card.text, /Late answer/);
  assert.deepEqual(
    card.buttons?.map(({ label }) => label),
    ['Approve', 'Deny'],
  );
  // Nothing reached the work chat before approval.
  assert.ok(!f.platform.sent.some(({ chatId }) => chatId === chat.chatId));
  const approval = f.store
    .listApprovals()
    .find(({ action }) => action === pushApprovalAction);
  assert.ok(approval);
  assert.equal(approval.promptMessageId, card.messageId);
  assert.deepEqual(approval.resource, { type: 'chat', ...chat });
  assert.ok(
    f.logs.some(
      (entry) =>
        entry.event === 'outbound.push_withheld' &&
        entry.pushMode === 'ask' &&
        entry.reason === 'reply-token-expired' &&
        entry.textLength === 11,
    ),
  );

  await f.platform.emit({
    type: 'callback',
    callbackId: approvalCallbackId(approval.id, 'approve'),
    chatId: 'owner',
    messageId: card.messageId,
    queryId: 'query-1',
    userId: 'owner',
  });
  await f.gateway.idle();
  await until(t, () =>
    f.platform.sent.some(({ chatId }) => chatId === chat.chatId),
  );
  const pushed = f.platform.sent.filter(({ chatId }) => chatId === chat.chatId);
  assert.deepEqual(
    pushed.map(({ text }) => text),
    ['Late answer'],
  );
  const pushCall = f.calls.findLast(
    ({ options }) => options?.approvedPush === true && options.parts,
  );
  assert.deepEqual(pushCall?.options?.parts, [{ text: 'Late answer' }]);
  assert.equal(f.store.getApproval(approval.id)?.status, 'approved');

  // The approval covered only that delivery: a second card for the same chat
  // is needed for the next withheld reply.
  const cards = f.platform.sent.filter(({ approval }) => approval).length;
  await f.platform.emit(inbound('late-2', 'question'));
  await f.gateway.idle();
  await until(
    t,
    () => f.platform.sent.filter(({ approval }) => approval).length > cards,
  );
  assert.equal(
    f.platform.sent.filter(({ chatId }) => chatId === chat.chatId).length,
    1,
  );
});

test('push ask drops the message when the owner denies it', async (t) => {
  const f = await withholding(t, 'ask', 'zh-TW');
  await f.platform.emit(inbound('late', 'question'));
  await f.gateway.idle();
  await until(t, () => f.platform.sent.some(({ approval }) => approval));
  const card = f.platform.sent.find(({ approval }) => approval)!;
  assert.match(card.text, /要推播這則訊息嗎？/);
  assert.match(card.text, /原因：回覆權杖已過期/);
  const approval = f.store
    .listApprovals()
    .find(({ action }) => action === pushApprovalAction)!;
  await f.platform.emit({
    type: 'callback',
    callbackId: approvalCallbackId(approval.id, 'deny'),
    chatId: 'owner',
    messageId: card.messageId,
    queryId: 'query-1',
    userId: 'owner',
  });
  await f.gateway.idle();
  assert.equal(f.store.getApproval(approval.id)?.status, 'denied');
  assert.ok(!f.platform.sent.some(({ chatId }) => chatId === chat.chatId));
  assert.ok(
    !f.calls.some(({ options }) => options?.approvedPush && options.parts),
  );
  assert.ok(f.logs.some(({ event }) => event === 'outbound.push_denied'));
});

test('push never drops the message without a card and logs it in full', async (t) => {
  const f = await withholding(t, 'never');
  const before = f.platform.sent.length;
  await f.platform.emit(inbound('late', 'question'));
  await f.gateway.idle();
  assert.equal(f.platform.sent.length, before);
  assert.ok(
    !f.store
      .listApprovals()
      .some(({ action }) => action === pushApprovalAction),
  );
  const entry = f.logs.find(({ event }) => event === 'outbound.push_withheld');
  assert.deepEqual(
    entry && {
      adapterId: entry.adapterId,
      chatId: entry.chatId,
      pushMode: entry.pushMode,
      reason: entry.reason,
      textLength: entry.textLength,
      deliveredParts: entry.deliveredParts,
    },
    {
      adapterId: f.adapterId,
      chatId: chat.chatId,
      pushMode: 'never',
      reason: 'reply-token-expired',
      textLength: 11,
      deliveredParts: 0,
    },
  );
  assert.ok(
    f.trace.recent.some(
      ({ name, attrs }) =>
        name === 'outbound.push_withheld' && attrs.textLength === 11,
    ),
  );
});

test('a pending push ask survives a restart: the text is pushed and lost media are recorded', async (t) => {
  const f = await fixture(
    t,
    async function* () {
      yield { type: 'text.final', text: 'Late answer' };
    },
    true,
    { durable: true, outboundPush: 'metered' },
  );
  await f.platform.emit(inbound('owner-dm', 'Register', { chatId: 'owner' }));
  await f.gateway.idle();
  const send = f.platform.platform.send.bind(f.platform.platform);
  f.platform.platform.send = (message, options) => {
    if (message.chatId === chat.chatId && !options?.approvedPush)
      return Promise.reject(
        new PushWithheld({
          mode: 'ask',
          parts: [],
          reason: 'no-reply-token',
          remaining: [
            ...(options?.parts ?? [{ text: message.text }]),
            { media: { id: 'sticker-1', queued: true } },
          ],
        }),
      );
    return send(message, options);
  };
  await f.platform.emit(inbound('late', 'question'));
  await f.gateway.idle();
  await until(t, () => f.platform.sent.some(({ approval }) => approval));
  const card = f.platform.sent.find(({ approval }) => approval)!;
  const approval = f.store
    .listApprovals()
    .find(({ action }) => action === pushApprovalAction)!;
  assert.equal(approval.continuation?.kind, 'push');
  assert.deepEqual(
    approval.continuation.kind === 'push' && approval.continuation.parts,
    [{ text: 'Late answer' }, { mediaId: 'sticker-1' }],
  );

  // A restart loses the held media handles but not the stored text.
  await f.gateway.stop();
  await f.configure(false);
  const store = new SqliteStore(f.dbPath);
  const platform = createPlatform('restarted', undefined, 'metered');
  const logs: Parameters<Logger>[0][] = [];
  const gateway = new Gateway({
    log: (entry) => logs.push(entry),
    registry: new PluginRegistry([
      { name: 'test', adapters: { fake: () => platform.platform } },
    ]),
    store,
    workspace: join(f.path, '..'),
  });
  t.after(async () => {
    await gateway.stop();
    store.close();
  });
  await gateway.start();
  const calls: SendOptions[] = [];
  const restartedSend = platform.platform.send.bind(platform.platform);
  platform.platform.send = (message, options) => {
    calls.push(options);
    return restartedSend(message, options);
  };
  assert.equal(store.getApproval(approval.id)?.status, 'pending');
  await platform.emit({
    type: 'callback',
    callbackId: approvalCallbackId(approval.id, 'approve'),
    chatId: 'owner',
    messageId: card.messageId,
    queryId: 'query-1',
    userId: 'owner',
  });
  await gateway.idle();
  await until(t, () =>
    platform.sent.some(({ text }) => text.includes('1 media were lost')),
  );
  assert.deepEqual(
    platform.sent
      .filter(({ chatId }) => chatId === chat.chatId)
      .map(({ text }) => text),
    ['Late answer'],
  );
  assert.deepEqual(
    calls.find((options) => options?.approvedPush && options.parts)?.parts,
    [{ text: 'Late answer' }],
  );
  const lost = logs.find(({ event }) => event === 'outbound.push_media_lost');
  assert.equal(lost?.level, 'error');
  assert.deepEqual(lost?.mediaIds, ['sticker-1']);
  const notice = platform.sent.find(({ text }) =>
    text.includes('1 media were lost'),
  );
  assert.equal(notice?.chatId, 'owner');
});
