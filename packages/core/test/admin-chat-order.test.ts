import type { ChatRef } from '@tsugimori/plugin-sdk';

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { fixture } from './fixtures/gateway.ts';

test('the console chat list sorts by the shown last activity across platforms', async (t) => {
  const f = await fixture(t, async function* () {
    yield { type: 'text.final', text: 'ok' };
  });
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  const record = (ref: ChatRef, messageId: string, at: number) => {
    f.store.ensureChat({ ...ref, kind: 'group', title: null }, true);
    now = at;
    f.store.recordOutbound({
      ...ref,
      direction: 'outbound',
      messageId,
      userId: null,
      replyTo: null,
      threadId: null,
      text: messageId,
      raw: null,
    });
  };
  const line = { adapterId: 'line-a', chatId: 'old' };
  const lineNew = { adapterId: 'line-a', chatId: 'new' };
  const teams = { adapterId: 'teams-b', chatId: 'room' };
  const telegram = { adapterId: 'telegram-c', chatId: 'busy' };
  const imported = { adapterId: 'telegram-c', chatId: 'imported' };
  const quiet = { adapterId: 'aaa-d', chatId: 'quiet' };
  record(line, 'l1', 1_000);
  record(lineNew, 'l2', 3_000);
  record(teams, 't1', 4_000);
  record(telegram, 'g1', 5_000);
  // A chat imported last, so with the highest seq, but with older messages.
  record(imported, 'i1', 500);
  f.store.ensureChat({ ...quiet, kind: 'group', title: null }, true);
  now = 6_000;

  const chats = f.gateway.admin.chats();
  assert.deepEqual(
    chats.map(({ adapterId, chatId, lastActivity }) => [
      `${adapterId}/${chatId}`,
      lastActivity,
    ]),
    [
      ['telegram-c/busy', 5_000],
      ['teams-b/room', 4_000],
      ['line-a/new', 3_000],
      ['line-a/old', 1_000],
      ['telegram-c/imported', 500],
      ['aaa-d/quiet', null],
    ],
  );
});
