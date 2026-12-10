import assert from 'node:assert/strict';
import { test } from 'node:test';

import { SqliteStore } from '../src/index.ts';

const chat = { adapterId: 'a', chatId: 'room' };

test('standing grant records keep the latest per scope and subject, scoped to the chat', (t) => {
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  const grant = (
    scope: typeof chat | null,
    subject: string,
    grantedAt: number,
  ) =>
    store.recordStandingGrant({
      kind: 'egress',
      scope,
      subject,
      grantedBy: { adapterId: 'a', userId: 'owner-' + grantedAt },
      grantedAt,
    });
  grant(chat, 'example.com', 1);
  grant(chat, 'example.com', 2);
  grant(null, 'example.com', 3);
  grant({ adapterId: 'a', chatId: 'other' }, 'private.example', 4);
  assert.deepEqual(
    store
      .listStandingGrantRecords([null, chat])
      .map(({ scope, subject, grantedAt, grantedBy }) => [
        scope?.chatId ?? null,
        subject,
        grantedAt,
        grantedBy.userId,
      ])
      .sort((a, b) => Number(a[2]) - Number(b[2])),
    [
      ['room', 'example.com', 2, 'owner-2'],
      [null, 'example.com', 3, 'owner-3'],
    ],
  );
  assert.deepEqual(store.listStandingGrantRecords([]), []);
});

test('chat members list senders with their message counts, most recent first', (t) => {
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  for (const [messageId, userId] of [
    ['1', 'mom'],
    ['2', 'dad'],
    ['3', 'mom'],
  ] as const)
    store.recordInbound(
      { ...chat, kind: 'group', title: null },
      { adapterId: 'a', userId, display: userId.toUpperCase() },
      {
        ...chat,
        messageId,
        direction: 'inbound',
        userId,
        text: messageId,
        threadId: null,
        replyTo: null,
        raw: null,
      },
    );
  assert.deepEqual(
    store
      .adminChatMembers(chat)
      .map(({ userId, display, messages }) => [userId, display, messages]),
    [
      ['mom', 'MOM', 2],
      ['dad', 'DAD', 1],
    ],
  );
});

test('chat schedules add the latest ended ones on request', (t) => {
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  const schedule = (id: string, status: 'active' | 'done' | 'failed') =>
    assert.ok(
      store.createSchedule(
        {
          ...chat,
          id,
          action: { kind: 'message', text: id },
          address: { chatId: chat.chatId },
          target: { chatId: chat.chatId },
          createdBy: 'mom',
          deliveryApprovedBy: null,
          mentions: [],
          missed: 'latest',
          nextDueAt: status === 'active' ? 10 : null,
          status,
          timezone: 'UTC',
          trigger: { kind: 'once', at: 10 },
        },
        20,
      ),
    );
  schedule('live', 'active');
  schedule('ended-1', 'done');
  schedule('ended-2', 'failed');
  assert.deepEqual(
    store.adminChatSchedules(chat).map(({ id }) => id),
    ['live'],
  );
  assert.equal(store.adminChatSchedules(chat, 1).length, 2);
  assert.equal(store.adminChatSchedules(chat, 5).length, 3);
  assert.deepEqual([...store.adminScheduleApprovals(['live'])], []);
  assert.deepEqual([...store.adminScheduleApprovals([])], []);
});
