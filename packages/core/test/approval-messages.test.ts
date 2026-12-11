import { chatSetupText } from '@tsugimori/plugin-sdk';
import { SqliteStore } from '@tsugimori/storage-sqlite';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  approvalContentLimit,
  approvalMessages,
  approvalPrompt,
  approvalSummary,
  decidedConsoleCard,
} from '../src/approval-messages.ts';
import { systemMessages } from '../src/system-messages.ts';

const chat = { adapterId: 'test', chatId: 'chat' };

test('approval cards shorten long content and return it in full for delivery before the card', (t) => {
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  const prompt = (
    description: string,
    locale: 'en' | 'zh-TW' = 'en',
    preview?: string,
  ) =>
    approvalPrompt({
      chat,
      fullContentIn: (content) =>
        content.length > 2 * approvalContentLimit ? 'messages' : 'file',
      locale,
      mentionSyntax: undefined,
      request: {
        action: 'rules.write',
        description,
        preview,
        resource: { type: 'path', path: '/workspace/rules/a.md' },
      },
      store,
      useButtons: true,
      workspace: '/workspace',
    });

  const short = 'x'.repeat(approvalContentLimit);
  const shown = prompt(short);
  assert.equal(shown.full, undefined);
  assert.ok(shown.text.endsWith('\n' + short));
  assert.doesNotMatch(shown.text, /Full content/);

  const long = 'y'.repeat(approvalContentLimit) + 'tail';
  const file = prompt(long);
  assert.deepEqual(file.full, { content: long, in: 'file' });
  assert.match(file.text, /^Full content: attached file above$/m);
  assert.ok(file.text.endsWith('y'.repeat(approvalContentLimit) + '…'));
  assert.equal(file.pre?.length, approvalContentLimit + 1);

  const huge = 'z'.repeat(2 * approvalContentLimit + 1);
  const messages = prompt(huge, 'zh-TW', 'Preview');
  assert.deepEqual(messages.full, { content: huge, in: 'messages' });
  assert.match(messages.text, /^完整內容：見上方訊息$/m);
  assert.ok(messages.text.endsWith('\nPreview'));
});

test('an applied content approval lists its paths as code and counts the rest', () => {
  const paths = ['a.md', 'b.md', 'c.md', 'd.md', 'e.md', 'f.md', 'g.md'];
  const en = approvalMessages('en').outcomes;
  const zh = approvalMessages('zh-TW').outcomes;
  assert.deepEqual(chatSetupText(en.applied(['AGENTS.md', 'SOUL.md'])), {
    format: 'markdown',
    text: 'Applied\\: `AGENTS.md`\\, `SOUL.md`\\.',
  });
  assert.equal(
    chatSetupText(en.applied(paths)).text,
    'Applied\\: `a.md`\\, `b.md`\\, `c.md`\\, `d.md`\\, `e.md` and 2 more\\.',
  );
  assert.equal(
    chatSetupText(zh.applied(['AGENTS.md', 'SOUL.md'])).text,
    '已套用：`AGENTS.md`、`SOUL.md`。',
  );
  assert.equal(
    chatSetupText(zh.applied(paths)).text,
    '已套用：`a.md`、`b.md`、`c.md`、`d.md`、`e.md`，另有 2 個。',
  );
});

test('the pending reply is short and promises nothing', () => {
  assert.equal(
    approvalMessages('en').pendingReply,
    'This needs a confirmation first; it takes effect once confirmed.',
  );
  assert.equal(
    approvalMessages('zh-TW').pendingReply,
    '這個要先確認，確認後就會生效。',
  );
});

test('a decided console card drops the reply instruction and states the result, who and when', () => {
  for (const locale of ['en', 'zh-TW'] as const) {
    const m = approvalMessages(locale);
    const sandbox = systemMessages(locale).sandbox;
    const card = ['Title', m.reply, 'Content'].join('\n');
    assert.equal(
      decidedConsoleCard(locale, card, 'approve', {
        at: '2026-12-11 09:54',
        by: 'Ann',
      }),
      `Title\nContent\n\n${m.decisions.approve} · Ann · 2026-12-11 09:54`,
    );
    assert.equal(
      decidedConsoleCard(
        locale,
        ['Run?', sandbox.reply, 'argv:', '["curl"]'].join('\n'),
        'deny',
        { at: '2026-12-11 09:55', by: 'Ann' },
      ),
      `Run?\nargv:\n["curl"]\n\n${m.decisions.deny} · Ann · 2026-12-11 09:55`,
    );
    // An expiry has no one who decided it.
    assert.equal(
      decidedConsoleCard(locale, `Title\n\n${m.reply}`, 'expired', {
        at: '2026-12-11 10:00',
      }),
      `Title\n\n${m.decisions.expired} · 2026-12-11 10:00`,
    );
  }
});

test('an approval summary is its description on one line', (t) => {
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  store.ensureChat({ ...chat, kind: 'group', title: 'Family' }, true);
  const request = {
    action: 'exec.run',
    resource: { type: 'global' as const },
  };
  const summary = (
    description?: Parameters<
      typeof approvalSummary
    >[0]['request']['description'],
  ) =>
    approvalSummary({
      cardChat: chat,
      chat,
      locale: 'en',
      request: { ...request, description },
      store,
      workspace: '/workspace',
    });
  assert.equal(summary(), undefined);
  assert.equal(summary('  '), undefined);
  assert.equal(summary('apt install\n  podman'), 'apt install podman');
  assert.equal(
    summary({ text: 'Edit rules.md', code: [{ offset: 5, length: 8 }] }),
    'Edit rules.md',
  );
  assert.equal(
    summary((path) => `Target: ${path('/workspace/AGENTS.md')}`),
    'Target: AGENTS.md',
  );
  const long = summary('x'.repeat(300))!;
  assert.equal([...long].length, 200);
  assert.ok(long.endsWith('…'));
});

test('a schedule approval is summarized as one sentence of when, where, what and how often', (t) => {
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  store.ensureChat({ ...chat, kind: 'group', title: 'Family' }, true);
  const dm = { adapterId: 'test', chatId: 'owner-dm' };
  store.ensureChat({ ...dm, kind: 'dm', title: 'Owner' }, true);
  const base = {
    address: chat,
    content: 'Leave for dinner\nat 18:30',
    deliveryKey: 'delivery',
    dueAt: Date.UTC(2026, 11, 10, 10, 30),
    id: 'schedule',
    kind: 'message' as 'agent' | 'message',
    operation: 'create' as const,
    reasons: ['delivery' as const],
    recipients: [],
    reuseGrant: false,
    target: chat,
    timezone: 'Asia/Taipei',
  };
  const summary = (
    locale: 'en' | 'zh-TW',
    schedule: Partial<typeof base> & {
      repeat?: { cron: string } | { minutes: number };
      until?: number;
    } = {},
    { cardChat = chat, hide = false } = {},
  ) =>
    approvalSummary({
      cardChat,
      chat,
      hideScheduleDestination: hide,
      locale,
      request: { action: 'schedule.create', resource: { type: 'global' } },
      schedule: { ...base, ...schedule },
      store,
      workspace: '/workspace',
    })!;

  // One-time, daily and weekly, in both locales.
  assert.equal(
    summary('zh-TW'),
    '2026年12月10日 18:30 在這個聊天室提醒「Leave for dinner at 18:30」（一次）',
  );
  assert.equal(
    summary('en'),
    'Dec 10, 2026 18:30 in this chat, remind “Leave for dinner at 18:30” (once)',
  );
  const daily = {
    content: '早安',
    dueAt: Date.UTC(2026, 11, 11, 0, 0),
    repeat: { cron: '0 8 * * *' },
  };
  assert.equal(
    summary('zh-TW', daily),
    '每天 08:00 在這個聊天室提醒「早安」（2026年12月11日 08:00 起）',
  );
  assert.equal(
    summary('en', daily),
    'at 08:00 daily in this chat, remind “早安” (from Dec 11, 2026 08:00)',
  );
  const weekly = {
    content: 'Stand-up',
    dueAt: Date.UTC(2026, 11, 14, 1, 30),
    kind: 'agent' as const,
    repeat: { cron: '30 9 * * 1' },
    until: Date.UTC(2027, 0, 31, 1, 30),
  };
  assert.equal(
    summary('zh-TW', weekly),
    '每週一 09:30 在這個聊天室執行「Stand-up」（2026年12月14日 09:30 起，到 2027年1月31日 09:30 為止）',
  );
  assert.equal(
    summary('en', weekly),
    'at 09:30 every Monday in this chat, run “Stand-up” (from Dec 14, 2026 09:30, until Jan 31, 2027 09:30)',
  );

  // A card shown in another chat names the destination, unless it is private.
  assert.equal(
    summary('zh-TW', {}, { cardChat: dm }),
    '2026年12月10日 18:30 在「Family」提醒「Leave for dinner at 18:30」（一次）',
  );
  const hidden = summary('zh-TW', {}, { cardChat: dm, hide: true });
  assert.match(hidden, /在其他聊天室提醒/);
  assert.doesNotMatch(hidden, /Family/);
});

test('a request without a description is summarized by the reason its arguments give', (t) => {
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  const summary = (description: string | undefined, reason: unknown) =>
    approvalSummary({
      cardChat: chat,
      chat,
      locale: 'zh-TW',
      reason,
      request: {
        action: 'exec.request',
        resource: { type: 'global' },
        ...(description && { description }),
      },
      store,
      workspace: '/workspace',
    });
  assert.equal(
    summary(undefined, '測試\n  連到 example.com'),
    '測試 連到 example.com',
  );
  // A description wins, and a missing or empty reason keeps no summary.
  assert.equal(summary('apt install podman', 'why'), 'apt install podman');
  assert.equal(summary(undefined, undefined), undefined);
  assert.equal(summary(undefined, '  '), undefined);
  assert.equal(summary(undefined, 42), undefined);
});

test('the chat platform card of a weekly schedule keeps its lines; only the console summary is a sentence', (t) => {
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  store.ensureChat({ ...chat, kind: 'group', title: 'Family' }, true);
  const prompt = approvalPrompt({
    chat,
    locale: 'zh-TW',
    mentionSyntax: undefined,
    now: Date.UTC(2026, 11, 11),
    request: { action: 'schedule.create', resource: { type: 'global' } },
    schedule: {
      address: chat,
      content: 'Stand-up',
      deliveryKey: 'k',
      dueAt: Date.UTC(2026, 11, 14, 1, 30),
      id: 's',
      kind: 'agent',
      operation: 'create',
      reasons: ['delivery'],
      recipients: [],
      repeat: { cron: '30 9 * * 1' },
      reuseGrant: false,
      target: chat,
      timezone: 'Asia/Taipei',
    },
    store,
    useButtons: true,
    workspace: '/workspace',
  });
  assert.equal(
    prompt.text,
    '🔔 需要你同意：排程代理任務\n對象：不提及任何人\n時間：2026年12月14日 09:30 起，週一 09:30\n位置：Family\n發起：未知使用者\n原因：會定時在群組發訊息\n內容：\nStand-up',
  );
});
