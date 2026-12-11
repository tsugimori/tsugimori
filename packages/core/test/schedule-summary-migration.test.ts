import type { ApprovalRecord, ScheduleRecord } from '@tsugimori/storage';

import { SqliteStore } from '@tsugimori/storage-sqlite';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { scheduleSummaryText } from '../src/approval-messages.ts';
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

test('pending schedule approvals keep summary parts once; decided ones keep the text their card showed', (t) => {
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
  const worded = (id: string, at = now) => {
    const parts = store.getApproval(id)?.scheduleSummary;
    assert.ok(parts, id);
    return scheduleSummaryText(parts, {
      locale: 'zh-TW',
      now: at,
      timezone: 'Asia/Taipei',
    });
  };
  // Pending ones keep parts in place of the sentence, worded when read.
  assert.equal(summary('once'), null);
  assert.equal(
    worded('once'),
    '今晚 18:30 在這個聊天室提醒「該出門了」（一次）',
  );
  assert.equal(
    worded('daily'),
    '每天 08:00 在這個聊天室提醒「早安」（明天 08:00 起）',
  );
  // Read a day later, the converted summary still names the right day.
  assert.equal(
    worded('daily', now + 64_800_000),
    '每天 08:00 在這個聊天室提醒「早安」（今天 08:00 起）',
  );
  // Decided ones and other kinds keep the sentence their card showed.
  assert.equal(summary('approved'), oldSummary);
  assert.equal(summary('denied'), oldSummary);
  assert.equal(store.getApproval('denied')?.scheduleSummary, null);
  assert.equal(summary('exec'), 'curl wiki.example.tw');
  assert.ok(store.dataMigrationApplied(scheduleSummaryMigration));
  // The store itself never changes a decided approval's summary.
  assert.equal(
    store.setPendingScheduleSummary('denied', {
      content: 'x',
      dueAt: now,
      kind: 'message',
      place: { kind: 'here' },
    }),
    false,
  );
  assert.equal(summary('denied'), oldSummary);

  // Recorded, so a later start leaves every summary alone.
  approval('later', { schedule: schedule('s-later') });
  run();
  assert.equal(summary('later'), oldSummary);
});
