import type { ApprovalRecord, ScheduleRecord } from '@tsugimori/storage';

import { SqliteStore } from '@tsugimori/storage-sqlite';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  migrateScheduleApprovalSummaries,
  scheduleSummaryMigration,
} from '../src/schedule-summary-migration.ts';

const chat = { adapterId: 'test', chatId: 'family' };
const now = Date.UTC(2026, 11, 11, 0, 0);
const oldSummary = '2026年12月11日 18:30在「Family」：「該出門了」';

function schedule(
  id: string,
  fields: Partial<ScheduleRecord> = {},
): ScheduleRecord {
  return {
    ...chat,
    id,
    action: { kind: 'message', text: '該出門了' },
    address: { chatId: chat.chatId },
    createdBy: 'dad',
    deliveryApprovedBy: null,
    mentions: [],
    missed: 'latest',
    nextDueAt: Date.UTC(2026, 11, 11, 10, 30),
    status: 'active',
    target: { chatId: chat.chatId },
    timezone: 'Asia/Taipei',
    trigger: { kind: 'once', at: Date.UTC(2026, 11, 11, 10, 30) },
    ...fields,
  };
}

function setup(t: { after: (fn: () => void) => void }) {
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  store.ensureChat({ ...chat, kind: 'group', title: 'Family' }, true);
  store.createTask({
    ...chat,
    id: 'task',
    createdAt: now,
    sourceMessageId: 'hello',
    status: 'sent',
    startedAt: now,
    finishedAt: now,
    agentId: null,
    model: null,
  });
  const approval = (
    id: string,
    fields: Partial<ApprovalRecord> & { schedule?: ScheduleRecord } = {},
  ) => {
    const { schedule: change, ...rest } = fields;
    store.createApproval({
      ...chat,
      id,
      taskId: 'task',
      action: 'schedule.create',
      resource: { type: 'chat', ...chat },
      requester: 'dad',
      approverId: null,
      continuation: change
        ? { kind: 'schedule', change: { schedule: change } }
        : null,
      expiresAt: now + 3_600_000,
      requestedAt: now - 60_000,
      promptMessageId: null,
      promptFormat: null,
      status: 'pending',
      summary: oldSummary,
      decidedBy: null,
      decidedAt: null,
      ...rest,
    });
  };
  const run = () =>
    migrateScheduleApprovalSummaries({
      locale: 'zh-TW',
      log: () => {},
      now,
      redact: (text) => text,
      store,
    });
  return { approval, run, store };
}

test('pending schedule approvals get the sentence once; decided ones keep the text their card showed', (t) => {
  const { approval, run, store } = setup(t);
  approval('once', { schedule: schedule('s-once') });
  approval('daily', {
    schedule: schedule('s-daily', {
      action: { kind: 'message', text: '早安' },
      nextDueAt: Date.UTC(2026, 11, 12, 0, 0),
      trigger: {
        kind: 'cron',
        expr: '0 8 * * *',
        firstDueAt: Date.UTC(2026, 11, 12, 0, 0),
      },
    }),
  });
  approval('approved', {
    schedule: schedule('s-approved'),
    status: 'approved',
    decidedBy: 'owner',
    decidedAt: now - 1_000,
  });
  approval('denied', {
    schedule: schedule('s-denied'),
    status: 'denied',
    decidedBy: 'owner',
    decidedAt: now - 1_000,
  });
  approval('exec', {
    action: 'exec.request',
    summary: 'curl wiki.example.tw',
  });

  run();
  const summary = (id: string) => store.getApproval(id)?.summary;
  assert.equal(
    summary('once'),
    '2026年12月11日 18:30 在這個聊天室提醒「該出門了」（一次）',
  );
  assert.equal(
    summary('daily'),
    '每天 08:00 在這個聊天室提醒「早安」（2026年12月12日 08:00 起）',
  );
  assert.equal(summary('approved'), oldSummary);
  assert.equal(summary('denied'), oldSummary);
  assert.equal(summary('exec'), 'curl wiki.example.tw');
  assert.ok(store.dataMigrationApplied(scheduleSummaryMigration));
  // The store itself never rewrites a decided approval's summary.
  assert.equal(store.setPendingApprovalSummary('denied', 'rewritten'), false);
  assert.equal(summary('denied'), oldSummary);

  // Recorded, so a later start leaves every summary alone.
  approval('later', { schedule: schedule('s-later') });
  run();
  assert.equal(summary('later'), oldSummary);
});
