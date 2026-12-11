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

test('an approval summary is its description on one line, or a schedule’s time, destination and content', (t) => {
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

  const schedule = {
    address: chat,
    content: 'Leave for dinner\nat 18:30',
    deliveryKey: 'delivery',
    dueAt: Date.UTC(2026, 11, 10, 10, 30),
    id: 'schedule',
    kind: 'message' as const,
    operation: 'create' as const,
    reasons: ['delivery' as const],
    recipients: [],
    reuseGrant: false,
    target: chat,
    timezone: 'UTC',
  };
  const scheduled = (locale: 'en' | 'zh-TW', hideScheduleDestination = false) =>
    approvalSummary({
      chat,
      hideScheduleDestination,
      locale,
      request: { action: 'schedule.create', resource: { type: 'global' } },
      schedule,
      store,
      workspace: '/workspace',
    })!;
  assert.equal(
    scheduled('en'),
    'Dec 10, 2026 10:30 in Family: “Leave for dinner at 18:30”',
  );
  assert.equal(
    scheduled('zh-TW'),
    '2026年12月10日 10:30在「Family」：「Leave for dinner at 18:30」',
  );
  assert.match(scheduled('en', true), / in Another chat: /);
  assert.doesNotMatch(scheduled('en', true), /Family/);
});

test('a request without a description is summarized by the reason its arguments give', (t) => {
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  const summary = (description: string | undefined, reason: unknown) =>
    approvalSummary({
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
