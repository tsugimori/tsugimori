import type { ApprovalRecord, ScheduleSummaryParts } from '@tsugimori/storage';
import type { TestContext } from 'node:test';

import { SqliteStore } from '@tsugimori/storage-sqlite';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { scheduleSummaryText } from '../src/approval-messages.ts';

const chat = { adapterId: 'test', chatId: 'family' };
// 2026-12-10 15:00 in Taipei.
const now = Date.UTC(2026, 11, 10, 7, 0);
const day = 86_400_000;
const parts: ScheduleSummaryParts = {
  content: '該出門了',
  dueAt: Date.UTC(2026, 11, 10, 10, 30),
  kind: 'message',
  place: { kind: 'here' },
};
const sentence = '12月10日 18:30 在這個聊天室提醒「該出門了」（一次）';

function setup(t: TestContext) {
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  let locale: 'en' | 'zh-TW' = 'zh-TW';
  let timezone = 'Asia/Taipei';
  // As the gateway sets it, reading the workspace settings when an approval ends.
  store.setScheduleSummaryWording((summary, endedAt) =>
    scheduleSummaryText(summary, {
      absolute: true,
      locale,
      now: endedAt,
      timezone,
    }),
  );
  store.ensureChat({ ...chat, kind: 'group', title: 'Family' }, true);
  store.createTask({
    ...chat,
    id: 'task',
    agentId: 'agent',
    createdAt: now,
    sourceMessageId: 'hello',
    status: 'sent',
    startedAt: now,
    finishedAt: now,
    model: null,
  });
  const approval = (id: string, fields: Partial<ApprovalRecord> = {}) =>
    store.createApproval({
      ...chat,
      id,
      taskId: 'task',
      action: 'schedule.create',
      resource: { type: 'chat', ...chat },
      requester: 'dad',
      approverId: null,
      continuation: null,
      expiresAt: now + day,
      requestedAt: now - 60_000,
      promptMessageId: `card-${id}`,
      promptFormat: null,
      status: 'pending',
      scheduleSummary: parts,
      decidedBy: null,
      decidedAt: null,
      ...fields,
    });
  const summary = (id: string) => store.getApproval(id)?.summary;
  const change = () => {
    locale = 'en';
    timezone = 'UTC';
  };
  return { approval, change, store, summary };
}

test('each way a schedule approval ends writes its sentence with dates once', async (t) => {
  for (const [name, end] of [
    [
      'approved',
      (store: SqliteStore, id: string) =>
        store.decideApproval(id, {
          decidedAt: now,
          decidedBy: 'owner',
          status: 'approved',
        }),
    ],
    [
      'denied in the chat or the console',
      (store: SqliteStore, id: string) =>
        store.decideApproval(id, {
          decidedAt: now,
          decidedBy: 'owner',
          decidedVia: 'console',
          status: 'denied',
        }),
    ],
    [
      'withdrawn',
      (store: SqliteStore, id: string) => store.cancelApproval(id, now),
    ],
    [
      'withdrawn with its source message',
      (store: SqliteStore) => store.cancelChatApprovals(chat, now, 'hello'),
    ],
    [
      'expired by the card sweep',
      (store: SqliteStore) => store.expireApprovals(now + 2 * day, ['test']),
    ],
    [
      'expired by action',
      (store: SqliteStore) =>
        store.expirePendingApprovals('schedule.create', now),
    ],
    [
      'cancelled with its agent instance',
      (store: SqliteStore) =>
        store.deleteInstanceData({ category: 'agent', id: 'agent' }, [], now),
    ],
  ] as const) {
    await t.test(name, (t) => {
      const { approval, change, store, summary } = setup(t);
      approval('schedule');
      assert.equal(summary('schedule'), null);
      end(store, 'schedule');
      const ended = store.getApproval('schedule')!;
      assert.notEqual(ended.status, 'pending');
      assert.equal(summary('schedule'), sentence);
      // Later days, another locale or time zone leave it as written.
      change();
      store.cancelApproval('schedule', now + 5 * day);
      assert.equal(summary('schedule'), sentence);
    });
  }
});

test('the written sentence names the year when it differs from the year it ended in', (t) => {
  const { approval, store, summary } = setup(t);
  approval('next-year', {
    scheduleSummary: { ...parts, dueAt: Date.UTC(2027, 0, 2, 1, 0) },
  });
  store.cancelApproval('next-year', now);
  assert.equal(
    summary('next-year'),
    '2027年1月2日 09:00 在這個聊天室提醒「該出門了」（一次）',
  );
});

test('other approvals keep their summary when they end', (t) => {
  const { approval, store, summary } = setup(t);
  approval('exec', {
    action: 'exec.request',
    scheduleSummary: null,
    summary: 'curl wiki.example.tw',
  });
  store.decideApproval('exec', {
    decidedAt: now,
    decidedBy: 'owner',
    status: 'denied',
  });
  assert.equal(summary('exec'), 'curl wiki.example.tw');
  approval('older', { scheduleSummary: null, summary: null });
  store.cancelApproval('older', now);
  assert.equal(summary('older'), null);
});
