import type { AdminEvent, AgentRequest } from '@tsugimori/plugin-sdk';
import type { ScheduleRecord, TraceSpan } from '@tsugimori/storage';

import {
  AgentFailure,
  isStableInstruction,
  renderContextLine,
} from '@tsugimori/plugin-sdk';
import { taskTraceLimit } from '@tsugimori/storage';
import { SqliteStore } from '@tsugimori/storage-sqlite';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { telegramMentionSyntax } from '../../../plugins/platform-telegram/src/message-text.ts';
import { sessionScope } from '../src/agent-run.ts';
import { Gateway, PluginRegistry } from '../src/index.ts';
import {
  humanMemoryMetadata,
  seedMemoryMessage,
} from './fixtures/gateway-helpers.ts';
import {
  adapterId,
  chat,
  createPlatform,
  fixture,
  inbound,
  until,
} from './fixtures/gateway.ts';

for (const mode of ['reload', 'restart'] as const) {
  test(
    `a pending schedule stays actionable after gateway ${mode}`,
    { timeout: 5_000 },
    async (t) => {
      t.mock.method(Date, 'now', () => Date.parse('2026-11-26T11:59:00+08:00'));
      const f = await fixture(
        t,
        async function* (request) {
          if (request.context.at(-1)?.content !== 'Schedule a reminder') return;
          const tool = request.tools.find(
            ({ name }) => name === 'schedule.create',
          );
          assert.ok(tool);
          await tool.run({
            action: { kind: 'message', text: 'Recurring reminder' },
            trigger: { kind: 'interval', at: Date.now() + 60_000, minutes: 30 },
          });
        },
        true,
        { durable: mode === 'restart' },
      );
      await f.platform.emit(
        inbound('owner-dm', 'Hello', { chatId: 'owner', mentionsBot: false }),
      );
      const topic = {
        chatKind: 'group' as const,
        chatTitle: 'Test group',
        threadId: '8',
      };
      await f.platform.emit(inbound('allow-topic', '/allowlist add', topic));
      await f.platform.emit(
        inbound('original', 'Schedule a reminder', {
          ...topic,
          mentionsBot: true,
          userId: 'member',
        }),
      );
      await until(t, () =>
        f.store.listApprovals().some(({ promptMessageId }) => promptMessageId),
      );
      const [approval] = f.store.listApprovals();
      const prompt = f.platform.sent.find(
        ({ messageId }) => messageId === approval?.promptMessageId,
      );
      assert.ok(approval && prompt?.buttons?.[0]);
      assert.equal(approval.status, 'pending');
      assert.equal(prompt.chatId, chat.chatId);
      assert.equal(prompt.threadId, topic.threadId);
      assert.match(prompt.text, /^Mentions: none$/m);
      assert.ok(
        prompt.text
          .split('\n')
          .includes('When: from today 12:00, every 30 minutes'),
      );
      assert.match(
        prompt.text,
        /^Reason: This will send recurring messages to the group\.$/m,
      );
      const scope = { ...chat, chatId: chat.chatId + '_8' };

      let store = f.store;
      let platform = f.platform;
      let gateway = f.gateway;
      try {
        if (mode === 'reload') {
          await f.reconfigure(false);
          await until(t, () => f.agentStops === 1);
        } else {
          await f.gateway.stop();
          await f.configure(false);
          store = new SqliteStore(f.dbPath);
          platform = createPlatform('restarted');
          gateway = new Gateway({
            log: () => {},
            registry: new PluginRegistry([
              { name: 'test', adapters: { fake: () => platform.platform } },
            ]),
            store,
            workspace: join(f.path, '..'),
          });
          await gateway.start();
        }
        assert.equal(store.getTask(approval.taskId)?.status, 'cancelled');
        assert.equal(store.getApproval(approval.id)?.status, 'pending');
        assert.equal(
          store.getApproval(approval.id)?.expiresAt,
          approval.expiresAt,
        );
        assert.deepEqual(store.listSchedules(scope), []);
        if (mode === 'reload') {
          await platform.emit({
            type: 'callback',
            chatId: prompt.chatId,
            threadId: prompt.threadId,
            userId: 'owner',
            callbackId: prompt.buttons[0].id,
            messageId: prompt.messageId,
          });
        } else {
          await platform.emit(
            inbound('accept-schedule', 'yes', {
              ...topic,
              replyTo: { id: prompt.messageId },
            }),
          );
        }
        const [schedule] = store.listSchedules(scope);
        assert.ok(schedule);
        assert.equal(schedule.createdBy, 'member');
        assert.equal(schedule.deliveryApprovedBy, 'owner');
        assert.equal(store.getApproval(approval.id)?.status, 'approved');
        assert.equal(
          platform.feedback.at(-1)?.pre?.length,
          'Recurring reminder'.length,
        );
        const outcome = platform.sent.at(-1);
        assert.equal(
          outcome?.text,
          `Schedule #${schedule.id.slice(0, 6)} was created. It runs from today 12:00, every 30 minutes.`,
        );
        assert.equal(outcome?.chatId, chat.chatId);
        assert.equal(outcome?.threadId, '8');
        assert.equal(outcome?.replyTo, 'original');
        await platform.emit(
          inbound('repeated-decision', 'yes', {
            ...topic,
            replyTo: { id: prompt.messageId },
          }),
        );
        assert.equal(store.listSchedules(scope).length, 1);
        assert.equal(store.listGrants().length, 1);
      } finally {
        if (gateway !== f.gateway) {
          await gateway.stop();
          store.close();
        }
      }
    },
  );
}

test(
  'schedule expiry edits the approval prompt, notifies the original topic and rejects late presses',
  { timeout: 5_000 },
  async (t) => {
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const due = now + 30_000;
    const f = await fixture(
      t,
      async function* (request) {
        if (request.context.at(-1)?.content !== 'Schedule a reminder') return;
        const tool = request.tools.find(
          ({ name }) => name === 'schedule.create',
        );
        assert.ok(tool);
        const result = await tool.run({
          action: { kind: 'message', text: 'Reminder' },
          trigger: { kind: 'interval', at: due, minutes: 30 },
        });
        assert.equal((result as { pending?: true }).pending, true);
        yield { type: 'text.final', text: 'Waiting' };
      },
      true,
      { approvalWaitMs: 1, locale: 'zh-TW', reactions: true },
    );
    await f.platform.emit(inbound('owner-dm', 'Hello', { chatId: 'owner' }));
    const topic = { chatKind: 'group' as const, threadId: '8' };
    await f.platform.emit(inbound('allow-topic', '/allowlist add', topic));
    await f.platform.emit(
      inbound('original', 'Schedule a reminder', {
        ...topic,
        mentionsBot: true,
        userId: 'member',
      }),
    );
    await until(t, () => f.platform.reactions.length === 1);
    const original = {
      chatId: chat.chatId,
      messageId: 'original',
      threadId: topic.threadId,
    };
    assert.deepEqual(f.platform.reactions, [
      { ...original, status: 'pending' },
    ]);
    const [approval] = f.store.listApprovals();
    assert.ok(approval?.continuation?.kind === 'schedule');
    const prompt = f.platform.sent.find(
      ({ messageId }) => messageId === approval.promptMessageId,
    );
    assert.ok(prompt?.buttons?.[0]);
    const ref = approval.continuation.change.schedule.id.slice(0, 6);
    assert.equal(approval.expiresAt, due);
    await f.gateway.idle();
    assert.equal(prompt.chatId, chat.chatId);
    assert.equal(prompt.threadId, topic.threadId);
    now = due;
    await until(t, () =>
      f.platform.sent.some(
        ({ text }) =>
          text ===
          `排程 #${ref} 一直沒等到確認，先幫你取消了，需要的話再跟我說一次就好`,
      ),
    );
    const notice = f.platform.sent.at(-1);
    assert.equal(notice?.chatId, chat.chatId);
    assert.equal(notice?.threadId, '8');
    assert.equal(notice?.replyTo, 'original');
    assert.deepEqual(f.platform.reactions.at(-1), {
      ...original,
      status: 'none',
    });
    assert.equal(f.store.getApproval(approval.id)?.status, 'expired');
    assert.ok(f.trace.recent.some(({ name }) => name === 'approval.expired'));
    const [edit] = f.platform.feedback;
    assert.equal(edit?.chatId, prompt.chatId);
    assert.equal(edit?.messageId, prompt.messageId);
    assert.equal(edit?.prompt, prompt.text);
    assert.equal(edit?.decisionText, '⌛ 已逾時');

    await f.platform.emit({
      type: 'callback',
      chatId: prompt.chatId,
      threadId: prompt.threadId,
      userId: 'owner',
      callbackId: prompt.buttons[0].id,
      messageId: prompt.messageId,
      queryId: 'late',
    });
    await f.gateway.idle();
    const [, late] = f.platform.feedback;
    assert.equal(late?.notice, '已逾時');
    assert.equal(late?.queryId, 'late');
    assert.equal(late?.decisionText, undefined);
    assert.equal(f.platform.sent.at(-1), notice);
    assert.deepEqual(f.store.listGrants(), []);
    assert.deepEqual(f.store.listSchedules({ ...chat, chatId: 'room_8' }), []);
  },
);

test('declining a schedule in the owner DM sends the outcome to the requesting topic', async (t) => {
  const f = await fixture(
    t,
    async function* (request) {
      if (request.context.at(-1)?.content !== 'Schedule a reminder') return;
      const result = await request.tools
        .find(({ name }) => name === 'schedule.create')!
        .run({
          action: { kind: 'message', text: 'Reminder' },
          trigger: { kind: 'once', at: Date.now() + 60_000 },
          needsApproval: true,
        });
      assert.equal((result as { pending?: true }).pending, true);
      yield { type: 'text.final', text: 'Waiting' };
    },
    true,
    { approvalWaitMs: 1, locale: 'zh-TW', reactions: true },
  );
  await f.platform.emit(inbound('owner-dm', 'Hello', { chatId: 'owner' }));
  const topic = { chatKind: 'group' as const, threadId: '8' };
  await f.platform.emit(inbound('allow-topic', '/allowlist add', topic));
  await f.platform.emit(
    inbound('request', 'Schedule a reminder', {
      ...topic,
      mentionsBot: true,
      userId: 'member',
    }),
  );
  await until(t, () =>
    f.store.listApprovals().some(({ promptMessageId }) => promptMessageId),
  );
  const [approval] = f.store.listApprovals();
  assert.equal(approval?.resource.type, 'schedule');
  const ref = approval.resource.id.slice(0, 6);
  const card = f.platform.sent.find(({ approval }) => approval);
  assert.equal(card?.chatId, 'owner');
  await f.gateway.idle();
  const before = f.platform.sent.length;
  await f.platform.emit(
    inbound('decision', 'deny', {
      chatId: card.chatId,
      replyTo: { id: card.messageId },
    }),
  );
  await f.gateway.idle();
  const replies = f.platform.sent
    .slice(before)
    .filter(({ replyTo }) => replyTo === 'request');
  assert.deepEqual(
    replies.map(({ chatId, text, threadId }) => ({ chatId, text, threadId })),
    [
      {
        chatId: chat.chatId,
        text: `排程 #${ref} 這次先不排入喔，有需要的話可以調整一下再跟我說～`,
        threadId: topic.threadId,
      },
    ],
  );
});

test(
  'a different DM requires linked native recipient approval and scheduled agents respect incognito',
  { timeout: 6000 },
  async (t) => {
    const seen: AgentRequest[] = [];
    const f = await fixture(t, async function* (request) {
      seen.push(request);
      const message = request.context
        .filter(({ source }) => source === 'message')
        .at(-1)?.content;
      if (message === 'Create recipient reminder') {
        const tool = request.tools.find(
          ({ name }) => name === 'schedule.create',
        );
        const result = await tool?.run({
          action: { kind: 'message', text: '**Recipient reminder**' },
          trigger: { kind: 'once', at: Date.now() + 300 },
          targetChatId: 'recipient-dm',
          needsApproval: false,
        });
        assert.equal((result as { status: string }).status, 'scheduled');
        yield { type: 'text.final', text: 'Recipient reminder scheduled' };
      } else if (message === 'Create agent run') {
        await request.tools
          .find(({ name }) => name === 'schedule.create')
          ?.run({
            action: {
              kind: 'agent',
              prompt: 'Report now',
              model: 'scheduled-model',
            },
            trigger: { kind: 'once', at: Date.now() + 300 },
          });
        yield { type: 'text.final', text: 'Agent job scheduled' };
      } else if (message === '[Scheduled task] Report now') {
        yield { type: 'text.final', text: 'Agent job delivered' };
      }
    });
    const recipient = { chatId: 'recipient-dm', userId: 'recipient' };
    await f.platform.emit(inbound('declare-dm', 'Hello', recipient));
    await f.platform.emit(inbound('allow', '/allowlist add'));
    await f.platform.emit(
      inbound('schedule-recipient', 'Create recipient reminder', {
        chatKind: 'group',
        userId: 'member',
        mentionsBot: true,
      }),
    );
    await until(t, () =>
      f.platform.sent.some(({ chatId }) => chatId === recipient.chatId),
    );
    const prompt = f.platform.sent.find(
      ({ chatId }) => chatId === recipient.chatId,
    );
    assert.ok(prompt?.buttons?.[0]);
    assert.equal(f.store.listSchedules(chat).length, 0);
    await f.platform.emit(inbound('unlinked-approval', 'yes', recipient));
    await f.platform.emit({
      type: 'callback',
      chatId: recipient.chatId,
      messageId: prompt.messageId,
      callbackId: prompt.buttons[0].id,
      userId: 'impostor',
    });
    assert.equal(f.store.listSchedules(chat).length, 0);
    await f.platform.emit({
      type: 'callback',
      chatId: recipient.chatId,
      messageId: prompt.messageId,
      callbackId: prompt.buttons[0].id,
      userId: recipient.userId,
    });
    await f.gateway.idle();
    assert.equal(
      f.store.listSchedules(chat)[0]?.deliveryApprovedBy,
      recipient.userId,
    );
    await f.platform.emit(inbound('schedule-agent', 'Create agent run'));
    await f.gateway.idle();
    await f.platform.emit(inbound('private-schedule', '/incognito'));
    await until(
      t,
      () =>
        f.platform.sent.some(({ text }) => text === 'Agent job delivered') &&
        f.platform.sent.some(
          ({ chatId, text }) =>
            chatId === recipient.chatId && text === '**Recipient reminder**',
        ),
    );
    assert.equal(
      f.platform.sent.find(({ text }) => text === '**Recipient reminder**')
        ?.format,
      undefined,
    );
    assert.equal(
      f.platform.sent.find(({ text }) => text === 'Agent job scheduled')
        ?.format,
      'markdown',
    );
    await f.gateway.idle();
    const scheduledTask = f.store
      .listChatTasks(chat)
      .find(({ sourceMessageId }) => sourceMessageId.startsWith('schedule:'));
    assert.ok(scheduledTask);
    assert.equal(f.store.triggerForTask(scheduledTask)?.reason, 'scheduled');
    const scheduled = f.platform.sent.find(
      ({ text }) => text === 'Agent job delivered',
    );
    assert.equal(scheduled?.format, 'markdown');
    assert.equal(seen.at(-1)?.model, 'scheduled-model');
    const request = seen.at(-1)!;
    assert.ok(request.tools.every(({ name }) => name !== 'schedule.create'));
    assert.ok(request.tools.every(({ name }) => !name.startsWith('history.')));
    assert.doesNotMatch(
      JSON.stringify(request.context),
      /Create recipient reminder|Recipient reminder scheduled/,
    );
    assert.ok(
      f.trace.recent.some(
        ({ name, attrs }) =>
          name === 'agent.run' &&
          attrs.taskId === scheduledTask.id &&
          attrs.incognito === true,
      ),
    );
    assert.ok(f.trace.recent.some(({ name }) => name === 'inbound.scheduled'));
  },
);

test(
  'keeps the agent’s own reply when the schedule card goes to the owner DM and preserves mention ranges',
  { timeout: 6000 },
  async (t) => {
    const wait = new AbortController();
    const pendingReaction = Promise.withResolvers<void>();
    t.after(() => pendingReaction.resolve());
    const timeout = AbortSignal.timeout;
    t.mock.method(AbortSignal, 'timeout', (ms: number) =>
      ms === 120_000 ? wait.signal : timeout(ms),
    );
    // Start at noon in Taipei so the reminder two minutes later stays “today”
    // whenever the suite runs.
    const realNow = Date.now;
    const offset = Date.parse('2026-11-26T12:00:00+08:00') - realNow();
    let advance = 0;
    t.mock.method(Date, 'now', () => realNow() + offset + advance);
    const text = '😀 [原稿名稱](tg://user?id=79)，請和 @other_user 一起喝水。';
    const deliveredText = '😀 原稿名稱，請和 @other_user 一起喝水。';
    let result: unknown;
    let at = 0;
    const f = await fixture(
      t,
      async function* (request) {
        if (
          request.context.filter(({ source }) => source === 'message').at(-1)
            ?.content !== 'Schedule this'
        )
          return;
        const tool = request.tools.find(
          ({ name }) => name === 'schedule.create',
        );
        assert.match(
          tool?.description ?? '',
          /mentions as native platform user IDs/,
        );
        at = Date.now() + 121_500;
        assert.ok(
          request.context.some(
            ({ source, content }) =>
              source === 'system' &&
              content.includes('only when the user asks to manage'),
          ),
        );
        result = await tool?.run({
          action: { kind: 'message', text },
          mentions: ['80'],
          trigger: { kind: 'once', at },
          needsApproval: true,
          reason: '提醒 Telegram ID 79\n可能打擾開會。',
        });
        yield { type: 'text.final', text: '會再告知處理結果。' };
      },
      true,
      {
        locale: 'zh-TW',
        platformDeclarations: { mentionSyntax: telegramMentionSyntax },
        reactions: async (_, status) => {
          if (status === 'pending') await pendingReaction.promise;
        },
      },
    );
    await f.platform.emit(
      inbound('owner-dm', 'Register', {
        chatId: 'owner',
        userDisplay: '管理員',
      }),
    );
    const group = { chatKind: 'group' as const, chatTitle: '測試聊天室' };
    await f.platform.emit(
      inbound('member-1', 'Hi', {
        ...group,
        userId: '79',
        userDisplay: '小林',
        userUsername: 'old_username',
      }),
    );
    await f.platform.emit(
      inbound('member-2', 'Hi', {
        ...group,
        userId: '80',
        userDisplay: '小白',
      }),
    );
    await f.platform.emit(
      inbound('schedule', 'Schedule this', {
        ...group,
        mentionsBot: true,
        userDisplay: '管理員',
      }),
    );
    await until(t, () => f.platform.reactions.length === 1);
    const original = { chatId: chat.chatId, messageId: 'schedule' };
    assert.deepEqual(f.platform.reactions, [
      { ...original, status: 'pending' },
    ]);
    const prompt = f.platform.sent.find(({ buttons }) => Boolean(buttons));
    assert.ok(prompt);
    assert.equal(prompt.chatId, 'owner');
    assert.deepEqual(
      prompt.buttons?.map(({ label }) => label),
      ['同意', '拒絕'],
    );
    assert.equal(prompt.parseTextMentions, false);
    const lines = prompt.text.split('\n');
    assert.equal(lines[0], '🔔 需要你同意：排程提醒');
    assert.ok(lines.includes('位置：測試聊天室'));
    assert.ok(lines.includes('對象：@小林、@小白、＠other_user'));
    assert.ok(lines.includes('發起：管理員'));
    const clock = new Intl.DateTimeFormat('zh-TW', {
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
      timeZone: 'Asia/Taipei',
    }).format(at);
    assert.ok(lines.includes('時間：今天 ' + clock + '（一次）'));
    assert.deepEqual(lines.slice(-2), ['內容：', deliveredText]);
    const pre = {
      offset: prompt.text.length - deliveredText.length,
      length: deliveredText.length,
    };
    assert.deepEqual(prompt.entities, [
      {
        type: 'mention',
        userId: '79',
        offset: prompt.text.indexOf('@小林'),
        length: 3,
      },
      {
        type: 'mention',
        userId: '80',
        offset: prompt.text.indexOf('@小白'),
        length: 3,
      },
      { ...pre, type: 'pre' },
    ]);
    assert.deepEqual(
      lines.filter((line) => line.startsWith('原因：')),
      ['原因：會提及特定的人；提醒 小林 可能打擾開會。'],
    );
    assert.doesNotMatch(prompt.text, /代理程式提供的理由|代理程式要求主人審核/);
    assert.doesNotMatch(lines.join('\n'), /tg:\/\/|"kind"|room/);
    const [approval] = f.store.listApprovals();
    assert.equal(approval?.expiresAt, at);
    assert.ok(Object.is(result, undefined));
    // Nothing is said in the source chat while the turn still runs.
    assert.equal(f.platform.sent.length, 1);
    advance = 120_000;
    wait.abort();
    await f.gateway.idle();
    // The agent's own reply stands; the gateway adds no pending notice.
    const notice = f.platform.sent[1];
    assert.equal(notice?.chatId, chat.chatId);
    assert.equal(notice?.replyTo, 'schedule');
    assert.equal(notice?.text, '會再告知處理結果。');
    const sentBeforeTimeout = f.platform.sent.length;
    assert.equal(sentBeforeTimeout, 2);
    const pending = result as {
      instruction: string;
      ok: boolean;
      pending: boolean;
      ref: string;
      status: string;
      summary: string;
    };
    assert.equal(pending.pending, true);
    assert.equal(pending.status, 'pending_approval');
    assert.match(
      pending.instruction,
      /applied automatically once confirmed.*Finish the rest of the request now.*without naming the owner or any approver/,
    );
    assert.match(pending.ref, /^[a-f0-9]{6}$/);
    assert.match(pending.summary, /^確認後會排入：/);
    assert.match(pending.summary, /＠other_user/);
    assert.doesNotMatch(
      pending.summary,
      /管理員|主人|同意|核准|tg:\/\/|mentions|@other_user|\b79\b|\b80\b/,
    );
    assert.equal(f.platform.sent.length, sentBeforeTimeout);
    assert.equal(f.store.getApproval(approval.id)?.status, 'pending');
    await f.platform.emit(
      inbound('unlinked-schedule-approval', '允許一次', { chatId: 'owner' }),
    );
    assert.equal(f.store.listSchedules(chat).length, 0);
    const decide = f.platform.emit(
      inbound('linked-schedule-approval', '一律允許', {
        chatId: 'owner',
        replyTo: { id: prompt.messageId },
      }),
    );
    await until(
      t,
      () => f.store.getApproval(approval.id)?.status === 'approved',
    );
    assert.equal(f.platform.reactions.length, 1);
    assert.equal(f.platform.sent.length, sentBeforeTimeout);
    pendingReaction.resolve();
    await decide;
    await f.gateway.idle();
    assert.equal(f.platform.feedback.at(-1)?.decisionText, '✅ 已同意');
    assert.deepEqual(
      f.store.listGrants().map(({ mode }) => mode),
      ['once'],
    );
    assert.deepEqual(f.platform.feedback.at(-1)?.pre, pre);
    const schedule = f.store.listSchedules(chat)[0];
    assert.equal(schedule?.deliveryApprovedBy, 'owner');
    assert.deepEqual(f.platform.reactions.at(-1), {
      ...original,
      status: 'approved',
    });
    assert.equal(f.platform.sent.at(-1)?.text, `已建立排程 #${pending.ref}。`);
    assert.equal(f.platform.sent.at(-1)?.replyTo, 'schedule');
    assert.deepEqual(schedule?.mentions, ['79', '80']);
    assert.equal(pending.ref, schedule?.id.slice(0, 6));
    assert.deepEqual(schedule?.action, {
      kind: 'message',
      text: deliveredText,
      mentions: [
        {
          userId: '79',
          displayName: '小林',
          ranges: [{ offset: 3, length: 4 }],
        },
        { userId: '80', displayName: '小白', ranges: [] },
      ],
    });
    await f.platform.emit(
      inbound('member-1-rename', 'Hello again', {
        ...group,
        userId: '79',
        userDisplay: '小林',
        userUsername: 'new_username',
      }),
    );
    assert.equal(f.platform.getUser('79')?.username, 'new_username');
    // The reminder is due, so the next scheduler tick delivers it.
    advance = 121_500;
    await until(t, () =>
      f.platform.sent.some((message) => message.text === deliveredText),
    );
    const delivered = f.platform.sent.find(
      (message) => message.text === deliveredText,
    );
    assert.equal(delivered?.chatId, chat.chatId);
    assert.deepEqual(delivered?.entities, [
      { type: 'mention', userId: '79', offset: 3, length: 4 },
    ]);
  },
);

test(
  'records NO_REPLY reasons and omits standalone markers from final replies',
  { timeout: 5_000 },
  async (t) => {
    const f = await fixture(t, async function* (request) {
      const text = request.context.at(-1)!.content;
      if (text === 'silent') {
        for (const part of [' ', 'NO_', 'REP', 'LY', '\n'])
          yield { type: 'text.delta', text: part };
      } else if (text.startsWith('separate: ')) {
        for (const message of text.slice('separate: '.length).split('|'))
          yield { type: 'text.final', text: message };
      } else {
        yield { type: 'text.final', text };
      }
    });
    await f.platform.emit(inbound('skipped', 'silent'));
    await f.gateway.idle();
    assert.equal(f.platform.sent.length, 0);
    const task = f.gateway.admin.chat(chat)?.tasks[0];
    assert.equal(task?.status, 'completed');
    assert.equal(task?.silent, true);
    assert.ok(
      f.store.taskTrace(task!.id).some(({ attrs }) => attrs.reply === 'silent'),
    );
    assert.equal(f.gateway.admin.trace(task!.id)?.task.silent, true);
    assert.ok(
      f.store
        .listChatMessages(chat)
        .every(({ direction }) => direction === 'inbound'),
    );

    assert.equal(
      (await f.gateway.admin.task(task!.id))?.outcome?.silentReason,
      '',
    );
    await f.platform.emit(
      inbound('reason', 'NO_REPLY:  Addressed to a human   '),
    );
    await f.gateway.idle();
    const reasonTask = f.store
      .listChatTasks(chat)
      .find(({ sourceMessageId }) => sourceMessageId === 'reason');
    assert.ok(reasonTask);
    const reasonRecord = await f.gateway.admin.task(reasonTask.id);
    assert.equal(reasonRecord?.outcome?.silentReason, 'Addressed to a human');
    assert.equal(reasonRecord?.output, 'NO_REPLY:  Addressed to a human   ');

    for (const [id, text] of [
      ['silent-paragraphs', 'NO_REPLY: first\n\nNO_REPLY: second'],
      ['silent-messages', 'separate: NO_REPLY: first|NO_REPLY: second'],
    ] as const) {
      await f.platform.emit(inbound(id, text));
      await f.gateway.idle();
      const record = f.store
        .listChatTasks(chat)
        .find(({ sourceMessageId }) => sourceMessageId === id);
      assert.ok(record);
      const outcome = (await f.gateway.admin.task(record.id))?.outcome;
      assert.equal(outcome?.kind, 'silent');
      assert.equal(outcome?.silentReason, 'first');
    }
    assert.equal(f.platform.sent.length, 0);

    for (const [id, text, expected] of [
      ['punctuated', 'NO_REPLY.', 'NO_REPLY.'],
      ['longer', 'NO_REPLY is a marker', 'NO_REPLY is a marker'],
      ['multiline', 'NO_REPLY: first\nsecond', 'NO_REPLY: first\nsecond'],
      ['mixed-paragraphs', 'NO_REPLY: a\n\nreal reply', 'real reply'],
      ['mixed-messages', 'separate: NO_REPLY: a|real reply', 'real reply'],
      ['marker-between', 'First\n\nNO_REPLY: a\n\nSecond', 'First\n\nSecond'],
    ] as const) {
      await f.platform.emit(inbound(id, text));
      await f.gateway.idle();
      assert.equal(f.platform.sent.at(-1)?.text, expected);
      assert.equal(f.gateway.admin.chat(chat)?.tasks[0]?.silent, false);
    }
    assert.equal(f.platform.sent.length, 6);
  },
);

test(
  'recurring approval covers the same schedule and delivery within resource limits',
  { timeout: 5_000 },
  async (t) => {
    type ReminderInput = {
      id?: string;
      minutes?: number;
      recipient?: string;
      text?: string;
    };
    const results = new Map<string, { ref: string; status: string }>();
    const inputs = new Map<string, ReminderInput>();
    const at = Date.now() + 60_000;
    const f = await fixture(
      t,
      async function* (request) {
        const command = request.context
          .filter(({ source }) => source === 'message')
          .at(-1)?.content;
        if (!command) return;
        const input = inputs.get(command);
        if (!input) return;
        const tool = request.tools.find(
          ({ name }) =>
            name === (input.id ? 'schedule.update' : 'schedule.create'),
        );
        assert.ok(tool);
        const result = (await tool.run({
          ...(input.id ? { id: input.id } : {}),
          action: {
            kind: 'message',
            text: input.text ?? '喝水',
          },
          mentions: [input.recipient ?? '79'],
          trigger: { kind: 'interval', at, minutes: input.minutes ?? 30 },
        })) as { ref: string; status: string };
        results.set(command, result);
        yield { type: 'text.final', text: result.status };
      },
      true,
      { locale: 'zh-TW' },
    );
    const group = {
      chatKind: 'group' as const,
      chatTitle: 'Development',
      mentionsBot: true,
    };
    async function submit(
      message: string,
      input: ReminderInput,
      userId = 'member',
    ) {
      inputs.set(message, input);
      await f.platform.emit(inbound(message, message, { ...group, userId }));
    }
    const prompts = () =>
      f.platform.sent.filter(({ buttons }) => buttons?.length);
    async function decide(
      prompt: ReturnType<typeof prompts>[number],
      choice: number,
    ) {
      const button = prompt.buttons?.[choice];
      assert.ok(button);
      await f.platform.emit({
        type: 'callback',
        chatId: chat.chatId,
        callbackId: button.id,
        messageId: prompt.messageId,
        userId: 'owner',
      });
    }
    await f.platform.emit(inbound('allow-reminders', '/allowlist add', group));
    await submit('Create reminder', {});
    await until(t, () => prompts().length === 1);
    const [first] = prompts();
    assert.ok(first);
    assert.deepEqual(
      first.buttons?.map(({ label }) => label),
      ['同意', '拒絕'],
    );
    assert.equal(results.has('Create reminder'), false);
    assert.equal(f.store.listSchedules(chat).length, 0);
    await decide(first, 0);
    await f.gateway.idle();
    assert.equal(results.get('Create reminder')?.status, 'scheduled');
    assert.equal(f.platform.feedback[0]?.decisionText, '✅ 已同意');
    const [schedule] = f.store.listSchedules(chat);
    assert.ok(schedule);
    const [grant] = f.store.listGrants();
    assert.equal(grant?.mode, 'once');
    assert.ok(grant.consumedAt);
    assert.equal(grant.scope.type, 'schedule');
    assert.equal(grant.scope.id, schedule.id);

    await submit('Create identical reminder', {});
    await until(t, () => prompts().length === 2);
    assert.equal(results.has('Create identical reminder'), false);
    const duplicate = prompts()[1];
    assert.ok(duplicate);
    await decide(duplicate, 1);
    assert.equal(f.platform.feedback.at(-1)?.decisionText, '❌ 已拒絕');
    assert.equal(f.store.listSchedules(chat).length, 1);

    await submit(
      'Edit text and cadence',
      { id: schedule.id, minutes: 45, text: '休息一下' },
      'owner',
    );
    await until(
      t,
      () => prompts().length > 2 || results.has('Edit text and cadence'),
    );
    assert.equal(prompts().length, 2);
    await f.gateway.idle();
    assert.equal(results.get('Edit text and cadence')?.status, 'scheduled');

    await submit('Edit recipient', { id: schedule.id, recipient: '80' });
    await until(t, () => prompts().length === 3);
    const changedRecipient = prompts()[2];
    assert.ok(changedRecipient);
    await decide(changedRecipient, 1);
    await f.gateway.idle();
    assert.deepEqual(f.store.getSchedule(schedule.id)?.mentions, ['79']);

    await submit('Edit below the minimum interval', {
      id: schedule.id,
      minutes: 1,
    });
    await until(t, () => prompts().length === 4);
    const highFrequency = prompts()[3];
    assert.ok(highFrequency);
    assert.match(highFrequency.text, /執行間隔可能短於設定的下限/);
    await decide(highFrequency, 1);
    await f.gateway.idle();
    assert.deepEqual(f.store.getSchedule(schedule.id)?.trigger, {
      kind: 'interval',
      at,
      minutes: 45,
    });
    assert.equal(f.store.listSchedules(chat).length, 1);
  },
);

test(
  'schedule.create asks approval for mentions but not for emails, git URLs or message links',
  { timeout: 5_000 },
  async (t) => {
    type Input = { mentions?: string[]; text: string };
    const inputs = new Map<string, Input>();
    const results = new Map<string, { status: string }>();
    const f = await fixture(
      t,
      async function* (request) {
        const command = request.context
          .filter(({ source }) => source === 'message')
          .at(-1)?.content;
        const input = command && inputs.get(command);
        if (!input) return;
        const result = (await request.tools
          .find(({ name }) => name === 'schedule.create')!
          .run({
            action: { kind: 'message', text: input.text },
            ...(input.mentions && { mentions: input.mentions }),
            trigger: { kind: 'once', at: Date.now() + 60_000 },
          })) as { status: string };
        results.set(command, result);
        yield { type: 'text.final', text: result.status };
      },
      true,
      { platformDeclarations: { mentionSyntax: telegramMentionSyntax } },
    );
    const group = {
      chatKind: 'group' as const,
      chatTitle: 'Development',
      mentionsBot: true,
    };
    await f.platform.emit(inbound('allow', '/allowlist add', group));
    const cards = () =>
      f.platform.sent.filter(({ buttons }) => buttons?.length).length;
    const cases: [string, Input, boolean][] = [
      ['email', { text: 'Write to a@b.com' }, false],
      ['git', { text: 'Clone git@github.com:owner/repo.git' }, false],
      ['message link', { text: 'See https://t.me/c/5684156122/2784' }, false],
      ['at name', { text: 'Ping @someone' }, true],
      ['profile link', { text: 'Ping https://t.me/someone' }, true],
      ['mentions field', { text: 'Drink water', mentions: ['79'] }, true],
    ];
    for (const [name, input, approval] of cases) {
      const command = `Remind ${name}`;
      inputs.set(command, input);
      const before = cards();
      await f.platform.emit(
        inbound(command, command, { ...group, userId: 'member' }),
      );
      // A turn waiting on its card stays open, so only the others go idle.
      if (approval) await until(t, () => cards() > before);
      else await until(t, () => results.has(command));
      assert.equal(cards() > before, approval, name);
      assert.equal(
        results.get(command)?.status,
        approval ? undefined : 'scheduled',
        name,
      );
    }
  },
);

test(
  'schedule.create asks approval for an agent task with mentions in its fields or instructions only',
  { timeout: 5_000 },
  async (t) => {
    type Input = { mentions?: string[]; prompt: string };
    const inputs = new Map<string, Input>();
    const results = new Map<string, { status: string }>();
    const f = await fixture(
      t,
      async function* (request) {
        const command = request.context
          .filter(({ source }) => source === 'message')
          .at(-1)?.content;
        const input = command && inputs.get(command);
        if (!input) return;
        const result = (await request.tools
          .find(({ name }) => name === 'schedule.create')!
          .run({
            action: { kind: 'agent', prompt: input.prompt },
            ...(input.mentions && { mentions: input.mentions }),
            trigger: { kind: 'once', at: Date.now() + 60_000 },
          })) as { status: string };
        results.set(command, result);
        yield { type: 'text.final', text: result.status };
      },
      true,
      { platformDeclarations: { mentionSyntax: telegramMentionSyntax } },
    );
    const group = {
      chatKind: 'group' as const,
      chatTitle: 'Development',
      mentionsBot: true,
    };
    await f.platform.emit(inbound('allow', '/allowlist add', group));
    const cards = () =>
      f.platform.sent.filter(({ buttons }) => buttons?.length).length;
    const cases: [string, Input, boolean][] = [
      ['plain', { prompt: 'Summarize the open tickets' }, false],
      ['at name', { prompt: 'Summarize and ping @someone' }, true],
      ['mentions field', { prompt: 'Summarize', mentions: ['79'] }, true],
    ];
    for (const [name, input, approval] of cases) {
      const command = `Agent task ${name}`;
      inputs.set(command, input);
      const before = cards();
      await f.platform.emit(
        inbound(command, command, { ...group, userId: 'member' }),
      );
      if (approval) await until(t, () => cards() > before);
      else await until(t, () => results.has(command));
      assert.equal(cards() > before, approval, name);
      assert.equal(
        results.get(command)?.status,
        approval ? undefined : 'scheduled',
        name,
      );
    }
  },
);

test(
  'a delayed legacy fixed reminder converts its link and keeps all other text',
  { timeout: 4_000 },
  async (t) => {
    const f = await fixture(
      t,
      async function* () {
        yield { type: 'text.final', text: 'Unexpected agent run' };
      },
      false,
      { platformDeclarations: { mentionSyntax: telegramMentionSyntax } },
    );
    await f.platform.emit(
      inbound('allow-old-reminders', '/allowlist add', { chatKind: 'group' }),
    );
    const at = Date.now() - 60_000;
    assert.ok(
      f.store.createSchedule(
        {
          ...chat,
          action: {
            kind: 'message',
            text: '🔔 [月光](tg://user?id=79)，喝水！\n**保留原文**',
          },
          address: { chatId: chat.chatId },
          target: { chatId: chat.chatId },
          createdBy: 'owner',
          deliveryApprovedBy: 'owner',
          id: 'legacy',
          mentions: [],
          missed: 'latest',
          nextDueAt: at,
          status: 'active',
          timezone: 'UTC',
          trigger: { kind: 'once', at },
        },
        20,
      ),
    );
    const note = `[Delayed schedule, originally due ${new Date(at).toISOString()}]\n\n`;
    const expected = note + '🔔 月光，喝水！\n**保留原文**';
    await until(t, () => f.platform.sent.some(({ text }) => text === expected));
    assert.deepEqual(f.platform.sent.at(-1)?.entities, [
      { type: 'mention', offset: note.length + 3, length: 2, userId: '79' },
    ]);
  },
);

test('records and redacts framework and external tool details without changing agent history', async (t) => {
  const savedValue = 'fixture saved phrase';
  const processValue = 'fixture process phrase';
  const previous = process.env.FIXTURE_TOOL_ENV;
  process.env.FIXTURE_TOOL_ENV = processValue;
  t.after(() => {
    if (previous === undefined) delete process.env.FIXTURE_TOOL_ENV;
    else process.env.FIXTURE_TOOL_ENV = previous;
  });
  const secrets = [
    savedValue,
    processValue,
    'exampleBearer123',
    'sk-fixture-token',
    'ghp_fixturetoken',
    'xoxb-fixture',
    'eyJhbGciOi.eyJzdWIiOi.c2lnbmF0dXJl',
    'af'.repeat(16),
    'aB9+'.repeat(8),
    'named value',
    'nested value',
  ];
  const original = {
    note: `${savedValue}; ${processValue}; Bearer exampleBearer123; sk-fixture-token; ghp_fixturetoken; xoxb-fixture; host console.example.test; eyJhbGciOi.eyJzdWIiOi.c2lnbmF0dXJl; key=${secrets[7]}; secret=${secrets[8]}`,
    apiKey: 'named value',
    nested: { PASSWORD: 'nested value' },
  };
  const f = await fixture(
    t,
    async function* (request) {
      if (request.purpose === 'summary') {
        assert.ok(!JSON.stringify(request.context).includes('head-before-cap'));
        return;
      }
      const tool = request.tools.find(({ name }) => name === 'fixture.echo')!;
      assert.deepEqual(
        await tool.run(original, undefined, 'framework-1'),
        original,
      );
      await assert.rejects(
        tool.run(null, undefined, 'framework-invalid'),
        /Invalid tool arguments/,
      );
      yield { type: 'tool.started', callId: 'native-1', name: 'native.read' };
      yield {
        type: 'tool.input',
        callId: 'native-1',
        args: { authorization: 'named value', data: savedValue },
      };
      yield {
        type: 'tool.finished',
        callId: 'native-1',
        name: 'native.read',
        status: 'error',
        result:
          'head-before-cap ' +
          'x'.repeat(400) +
          ` ${processValue} tail-after-cap`,
      };
      yield { type: 'usage', inputTokens: 14, outputTokens: 3 };
      yield { type: 'text.final', text: 'finished' };
    },
    true,
    {
      credentials: { FIXTURE_PASSWORD: savedValue },
      web: { toolDetails: { maxChars: 200 } },
      agentOptions: { customEnv: 'FIXTURE_TOOL_ENV' },
      plugins: [
        {
          name: 'echo',
          tools: [
            {
              name: 'fixture.echo',
              description: 'Echo',
              schema: { type: 'object' },
              run: async (args) => args,
            },
          ],
        },
      ],
    },
  );
  await f.platform.emit(
    inbound('capture', 'Capture this', { userDisplay: 'Owner name' }),
  );
  await f.gateway.idle();
  const [task] = f.store.listChatTasks(chat);
  assert.ok(task);
  const calls = f.store.taskToolCalls([task.id]);
  assert.deepEqual(
    calls.map(({ callId, status }) => [callId, status]),
    [
      ['framework-1', 'ok'],
      ['framework-invalid', 'error'],
      ['native-1', 'error'],
    ],
  );
  assert.ok(
    calls.every(
      ({ startedAt, endedAt }) => endedAt !== null && endedAt >= startedAt,
    ),
  );
  const [echo, invalid, native] = calls;
  assert.match(echo!.args!, /\[redacted\]/);
  assert.match(echo!.args!, /console\.example\.test/);
  assert.match(invalid!.result!, /Invalid tool arguments/);
  assert.match(native!.args!, /"authorization": "\[redacted\]"/);
  assert.match(
    f.gateway.admin.toolCall(task.id, native!.seq)!.result!,
    /^head-before-cap .*…\[omitted \d+ chars\]….*\[redacted\] tail-after-cap$/,
  );
  for (const { args, result } of calls) {
    assert.ok(Buffer.byteLength(args ?? '') <= 64 * 1024);
    assert.ok(Buffer.byteLength(result ?? '') <= 64 * 1024);
    for (const secret of secrets) {
      assert.ok(!args?.includes(secret));
      assert.ok(!result?.includes(secret));
    }
  }
  assert.deepEqual(
    f.store.listChatMessages(chat).map(({ text }) => text),
    ['finished', 'Capture this'],
  );
  const view = f.gateway.admin.chat(chat)!;
  assert.equal(
    view.messages.find(({ direction }) => direction === 'inbound')?.displayName,
    'Owner name',
  );
  assert.equal(view.tasks[0]?.sourceSeq, view.messages.at(-1)?.seq);
  assert.equal(view.tasks[0]?.inputTokens, 14);
  assert.equal(view.tasks[0]?.tools.length, 3);
  const preview = view.tasks[0]?.tools.find(
    ({ name }) => name === 'native.read',
  );
  assert.equal(preview?.argsPreview, 'authorization: [redacted]');
  assert.equal(preview?.args, null);
  assert.equal(preview?.result, null);
  const { chats, totals } = f.gateway.admin.overview(Date.now());
  assert.deepEqual(totals, {
    chats: 1,
    tasksToday: 1,
    failedToday: 0,
    pendingApprovals: 0,
    silentToday: 0,
  });
  assert.equal(chats[0]?.messageCount, 2);
});

test('disabled tool details keep names in trace and skip argument and result storage', async (t) => {
  const f = await fixture(
    t,
    async function* (request) {
      const tool = request.tools.find(({ name }) => name === 'fixture.echo')!;
      await tool.run('hidden framework data');
      yield {
        type: 'tool.started',
        callId: 'native',
        name: 'native.read',
        args: 'hidden native data',
      };
      yield {
        type: 'tool.finished',
        callId: 'native',
        name: 'native.read',
        status: 'ok',
        result: 'hidden native result',
      };
      yield { type: 'text.final', text: 'finished' };
    },
    true,
    {
      web: { toolDetails: { enabled: false } },
      plugins: [
        {
          name: 'echo',
          tools: [
            {
              name: 'fixture.echo',
              description: 'Echo',
              schema: { type: 'string' },
              run: async (args) => args,
            },
          ],
        },
      ],
    },
  );
  await f.platform.emit(inbound('capture-disabled', 'Capture this'));
  await f.gateway.idle();
  await f.trace.flush();
  const [task] = f.store.listChatTasks(chat);
  assert.ok(task);
  assert.deepEqual(f.store.taskToolCalls([task.id]), []);
  const view = f.gateway.admin.trace(task.id)!;
  assert.deepEqual(
    view.task.tools.map(({ name, args, result }) => [name, args, result]),
    [
      ['fixture.echo', null, null],
      ['native.read', null, null],
    ],
  );
  assert.doesNotMatch(JSON.stringify(view), /hidden/);
});

test('redacts web search results before capping their stored size', async (t) => {
  const fixtureSecret = 'fixture web search credential';
  const f = await fixture(
    t,
    async function* () {
      yield {
        type: 'tool.finished',
        callId: 'search-1',
        name: 'web_search',
        status: 'ok',
        args: { type: 'search', query: fixtureSecret },
        result: {
          status: 'completed',
          durationMs: 25,
          results: [
            {
              title: 'Example page',
              url: 'https://example.com/',
              snippet: fixtureSecret + ' 界'.repeat(2_000),
            },
          ],
        },
      };
      yield { type: 'text.final', text: 'finished' };
    },
    true,
    { credentials: { FIXTURE_PASSWORD: fixtureSecret } },
  );
  await f.platform.emit(inbound('web-search', 'Search'));
  await f.gateway.idle();
  const [task] = f.store.listChatTasks(chat);
  assert.ok(task);
  const [call] = f.store.taskToolCalls([task.id]);
  assert.ok(call?.result);
  assert.equal(call.status, 'ok');
  assert.ok(Buffer.byteLength(call.result) <= 4 * 1024);
  assert.match(call.result, /"durationMs": 25/);
  assert.match(call.result, /"snippet": "\[redacted\]/);
  assert.match(call.result, /…\[truncated \d+ bytes\]$/u);
  assert.ok(!call.result.includes(fixtureSecret));
  assert.equal(JSON.parse(call.args!).query, '[redacted]');
  assert.match(
    f.gateway.admin.toolCall(task.id, call.seq)?.result ?? '',
    /Example page/,
  );
});

test(
  'framework tool records pending and denied status with a linked approval',
  { timeout: 5000 },
  async (t) => {
    const f = await fixture(t, async function* (request) {
      const tool = request.tools.find(({ name }) => name === 'scoped_tool')!;
      await assert.rejects(
        tool.run({ id: 'requires-approval' }, undefined, 'gated'),
        /Not approved: the approval card for test\.use was declined/,
      );
      yield { type: 'text.final', text: 'finished' };
    });
    await f.platform.emit(inbound('gated-trigger', 'Use the scoped tool'));
    await until(t, () =>
      f.store.listApprovals().some(({ promptMessageId }) => promptMessageId),
    );
    const [record] = f.store.listApprovals();
    assert.ok(record?.promptMessageId);
    const pending = f.store.taskToolCalls([record.taskId])[0];
    assert.equal(pending?.status, 'pending-approval');
    assert.equal(pending?.endedAt, null);
    assert.equal(pending?.approvalId, record.id);
    assert.match(
      f.gateway.admin.approvals().approvals[0]!.args!,
      /requires-approval/,
    );
    await f.platform.emit(
      inbound('gated-deny', 'deny', {
        replyTo: { id: record.promptMessageId },
      }),
    );
    await f.gateway.idle();
    assert.equal(f.store.taskToolCalls([record.taskId])[0]?.status, 'denied');
    assert.equal(f.gateway.admin.approvals().approvals[0]?.status, 'denied');
  },
);

test('admin overview uses indexed activity and trims previews across 1,000 chats', async (t) => {
  const f = await fixture(t, async function* () {
    yield { type: 'text.final', text: 'fixture' };
  });
  const now = Date.now();
  for (let i = 0; i < 1000; i++) {
    const ref = { adapterId, chatId: 'room-' + i };
    f.store.recordInbound(
      { ...ref, kind: 'group', title: 'Room ' + i },
      { adapterId, userId: 'fixture-user', display: 'Fixture sender' },
      {
        ...ref,
        messageId: 'message-' + i,
        direction: 'inbound',
        userId: 'fixture-user',
        replyTo: null,
        threadId: null,
        text: '文'.repeat(100),
        raw: null,
      },
    );
    f.store.createTask({
      ...ref,
      id: 'task-' + i,
      sourceMessageId: 'message-' + i,
      agentId: 'test',
      model: 'fixture-model',
      createdAt: now,
      startedAt: now,
      finishedAt: null,
      status: 'running',
    });
  }
  f.store.updateTask('task-500', { startedAt: Date.now() + 1_000 });
  // Each chat's latest activity comes from an index instead of a table scan.
  const plan = f.store.adminOverviewChatsQueryPlan();
  for (const table of ['messages', 'tasks'])
    assert.ok(
      plan.some(
        (step) =>
          step.startsWith(`SEARCH ${table} USING `) && step.includes('INDEX'),
      ) && !plan.some((step) => step.startsWith(`SCAN ${table}`)),
      plan.join('\n'),
    );
  const overview = f.gateway.admin.overview(Date.now(), 'test');
  assert.equal(overview.totals.chats, 1000);
  assert.equal(overview.totals.tasksToday, 1000);
  assert.equal(overview.chats.length, 200);
  assert.equal(overview.chats[0]?.chatId, 'room-500');
  assert.deepEqual(overview.chats[0]?.preview, {
    sender: 'Fixture sender',
    text: '文'.repeat(79) + '…',
  });
  const [agent] = f.gateway.admin.agents(Date.now());
  assert.equal(agent?.chats, 1000);
  assert.equal(agent?.active, 1000);
  assert.equal(agent?.recent.length, 3);
  assert.equal(agent?.login, 'unknown');
});

test('admin subscriptions receive committed activity with no message or tool contents', async (t) => {
  const f = await fixture(t, async function* () {
    yield { type: 'text.final', text: 'fixture' };
  });
  const events: AdminEvent[] = [];
  const unsubscribe = f.gateway.admin.subscribe((event) => {
    if (event.kind === 'message')
      assert.equal(
        f.store.listChatMessages(chat).some(({ seq }) => seq === event.seq),
        true,
      );
    if (event.kind === 'task')
      assert.equal(f.store.getTask(event.id)?.status, event.status);
    events.push(event);
  });
  const message = f.store.recordInbound(
    { ...chat, kind: 'group', title: 'Room' },
    { adapterId, userId: 'fixture-user', display: 'Fixture' },
    {
      ...chat,
      messageId: 'message',
      direction: 'inbound',
      userId: 'fixture-user',
      replyTo: null,
      threadId: null,
      text: 'private message',
      raw: null,
    },
  )!;
  const now = Date.now();
  f.store.createTask({
    ...chat,
    id: 'task',
    sourceMessageId: 'message',
    agentId: 'test',
    model: 'fixture',
    status: 'running',
    createdAt: now,
    startedAt: now,
    finishedAt: null,
  });
  const seq = f.store.createToolCall({
    taskId: 'task',
    name: 'tool',
    callId: 'call',
    startedAt: now,
    endedAt: null,
    args: 'private args',
    result: null,
    status: null,
    approvalId: null,
  })!;
  assert.deepEqual(f.gateway.admin.overview(now).chats[0]?.activeTasks, [
    { id: 'task', currentTool: 'tool' },
  ]);
  f.store.createApproval({
    ...chat,
    id: 'approval',
    taskId: 'task',
    action: 'tool',
    requester: 'fixture-user',
    resource: { type: 'global' },
    status: 'pending',
    requestedAt: now,
    approverId: null,
    continuation: null,
    expiresAt: now + 1000,
    decidedAt: null,
    decidedBy: null,
    promptFormat: null,
    promptMessageId: null,
  });
  f.store.updateToolCall(seq, {
    status: 'ok',
    endedAt: now + 1,
    result: 'private result',
  });
  f.store.cancelApproval('approval', now + 2);
  const summary = f.store.beginSummary(chat);
  f.store.saveSummary({
    ...summary,
    throughSeq: message.seq,
    text: 'private summary',
  });
  f.store.setChatRoute(chat, { thinking: 'high' });
  f.store.updateTask('task', { status: 'completed', finishedAt: now + 3 });
  const schedule: ScheduleRecord = {
    ...chat,
    id: 'scheduled',
    address: { chatId: chat.chatId },
    target: { chatId: chat.chatId },
    action: { kind: 'message', text: 'private schedule' },
    trigger: { kind: 'once', at: now },
    nextDueAt: now,
    status: 'active',
    timezone: 'UTC',
    missed: 'latest',
    createdBy: 'fixture-user',
    deliveryApprovedBy: null,
    mentions: [],
  };
  const run = {
    scheduleId: schedule.id,
    dueAt: now,
    startedAt: now,
    finishedAt: null,
    status: 'claimed' as const,
  };
  assert.equal(f.store.createSchedule(schedule, Infinity), true);
  assert.equal(f.store.claimScheduleRun(schedule, run, null), true);
  f.store.finishScheduleRun({ ...run, status: 'sent', finishedAt: now + 4 });
  assert.deepEqual(
    events.filter((event) => event.kind === 'schedule'),
    [
      { kind: 'schedule', id: schedule.id, status: 'active', lastRun: null },
      { kind: 'schedule', id: schedule.id, status: 'done', lastRun: now },
      { kind: 'schedule', id: schedule.id, status: 'done', lastRun: now },
    ],
  );

  assert.deepEqual(
    events.map((event) => event.kind),
    [
      'message',
      'task',
      'tool',
      'approval',
      'tool',
      'approval',
      'summary',
      'chat',
      'task',
      'schedule',
      'schedule',
      'schedule',
    ],
  );
  assert.doesNotMatch(JSON.stringify(events), /private/);
  assert.equal(f.gateway.admin.toolCall('task', seq)?.result, 'private result');
  assert.equal(f.gateway.admin.chat(chat)?.tasks[0]?.tools[0]?.result, null);
  await f.configure(true, { model: 'reloaded-model' });
  await until(t, () => events.some((event) => event.kind === 'reload'));
  const afterReload = events.length;
  unsubscribe();
  f.store.setChatRoute(chat, { thinking: 'low' });
  assert.equal(events.length, afterReload);
});

test(
  'records the input, transcript, resolved model and delivery, including a supplement',
  { timeout: 5_000 },
  async (t) => {
    const waiting = Promise.withResolvers<void>();
    const f = await fixture(
      t,
      async function* (request, io) {
        if (request.purpose) return;
        yield { type: 'sessionId', sessionId: 'session-demo' };
        yield { type: 'model', model: 'resolved-test', reasoning: 'high' };
        yield { type: 'reasoning', text: 'Consider ' };
        yield { type: 'reasoning', text: 'sk-fixture-reasoning' };
        yield { type: 'text.delta', text: 'Checking ' };
        yield { type: 'text.delta', text: 'the request' };
        yield {
          type: 'tool.started',
          name: 'fake.tool',
          callId: 'call',
          args: 'sk-args-secret ' + '界'.repeat(23_000),
        };
        yield {
          type: 'tool.finished',
          name: 'fake.tool',
          callId: 'call',
          status: 'ok',
          result: 'sk-result-secret ' + '界'.repeat(23_000),
        };
        waiting.resolve();
        for await (const addition of io.supplements) {
          assert.equal(addition.text, 'One more detail');
          break;
        }
        yield { type: 'text.final', text: 'Done sk-fixture-output' };
      },
      true,
      { durable: true },
    );
    const group = { chatKind: 'group', userId: 'member' } as const;
    const sticker = {
      index: 0,
      kind: 'sticker',
      set: '11537',
      stickerId: '52002734',
      stickerFormat: 'static',
      emoji: '✨',
      keywords: ['over board', 'Sparkle', 'emo', 'Satisfied', 'good'],
    } as const;
    const attachment = { ...sticker, keywords: [...sticker.keywords] };
    await f.platform.emit(inbound('summarized', 'Summarized message', group));
    await f.platform.emit(
      inbound('history', 'Historical message', {
        ...group,
        attachments: [{ ...attachment, fileId: 'private-history-file' }],
      }),
    );
    const historical = f.store.getMessage(chat, 'history')!;
    const first = f.store.beginSummary(chat);
    assert.ok(
      f.store.saveSummary({
        ...first,
        text: 'Earlier summary',
        throughSeq: historical.seq - 1,
      }),
    );
    const summary = f.store.getSummary(chat)!;
    f.store.setChatRoute(chat, { model: 'default' });
    await f.platform.emit(
      inbound('request', '', {
        chatKind: 'group',
        mentionsBot: true,
        attachments: [{ ...attachment, fileId: 'private-new-file' }],
        replyTo: { id: 'history', quote: 'Historical message' },
      }),
    );
    await waiting.promise;

    const task = f.store.listChatTasks(chat)[0]!;
    assert.equal(task.model, 'resolved-test');
    await until(t, () => f.store.getTaskEvents(task.id).length === 3);
    const reopened = new SqliteStore(f.dbPath);
    try {
      assert.equal(reopened.getTaskExecution(task.id), undefined);
      assert.deepEqual(
        reopened.getTaskEvents(task.id).map(({ kind }) => kind),
        ['reasoning', 'text', 'tool'],
      );
    } finally {
      reopened.close();
    }

    await f.platform.emit(
      inbound('history', 'Edited later', { ...group, edited: true }),
    );
    await f.platform.emit(
      inbound('extra', 'One more detail', {
        chatKind: 'group',
        mentionsBot: true,
        replyTo: { id: 'request' },
      }),
    );
    await f.gateway.idle();
    const execution = await f.gateway.admin.task(task.id);
    assert.ok(execution);
    assert.equal(execution.task.model, 'resolved-test');
    assert.deepEqual(execution.agent, {
      agentId: 'test',
      kind: 'fake',
      model: 'resolved-test',
      requestedModel: 'default',
      reasoning: 'high',
    });
    assert.deepEqual(
      execution.input?.map(({ content }) => content),
      ['[sticker]', 'One more detail'],
    );
    assert.equal(execution.refs?.summary?.revision, summary.revision);
    assert.deepEqual(execution.refs?.history.seqs, [historical.seq]);
    assert.equal(execution.refs?.session.sessionId, 'session-demo');
    const historyBlock = execution.context.find(
      ({ kind }) => kind === 'history',
    );
    assert.equal(historyBlock?.text, 'Historical message');
    assert.deepEqual(historyBlock.message?.attachments, [attachment]);
    const newBlock = execution.context.find(({ kind }) => kind === 'new');
    assert.equal(newBlock?.text, '[sticker]');
    assert.deepEqual(newBlock.message?.attachments, [attachment]);
    // The reply target is in the history above, so the record names it by ID like the agent input.
    const replyTo = newBlock.message?.replyTo;
    assert.equal(replyTo?.id, 'history');
    assert.equal(replyTo?.quote, 'Historical message');
    assert.equal(replyTo && 'attachments' in replyTo, false);
    assert.doesNotMatch(
      JSON.stringify(execution),
      /fileId|private-(?:history|new)-file/,
    );
    assert.equal(
      execution.context.find(({ kind }) => kind === 'summary')?.text,
      'Earlier summary',
    );
    assert.equal(execution.trigger?.reason, 'mention');
    assert.deepEqual(
      execution.events.map(({ kind }) => kind),
      ['reasoning', 'text', 'tool', 'supplement', 'text', 'delivery'],
    );
    assert.deepEqual(execution.events[0]?.data, {
      text: 'Consider [redacted]',
    });
    assert.deepEqual(execution.events[1]?.data, {
      text: 'Checking the request',
    });
    const event = execution.events.find(({ kind }) => kind === 'tool');
    assert.ok(event?.kind === 'tool');
    assert.ok(event.tool?.args?.includes('[redacted]'));
    assert.ok((event.tool?.result?.length ?? 0) <= 4000);
    const call = f.store.taskToolCalls([task.id])[0]!;
    for (const detail of [call.args!, call.result!]) {
      assert.ok(Buffer.byteLength(detail) <= 64 * 1024);
      assert.match(detail, /^\[redacted\] 界+…\[truncated \d+ bytes\]$/);
    }
    assert.equal(execution.output, 'Done [redacted]');
    assert.deepEqual(execution.supplements, [
      { messageId: 'extra', at: execution.events[3]!.at, afterEventSeq: 3 },
    ]);
    assert.deepEqual(execution.outcome?.delivery?.parts, [
      { messageId: f.platform.sent.at(-1)!.messageId, ok: true },
    ]);
    assert.equal(execution.outcome?.kind, 'delivered');
    assert.ok(execution.timing?.firstTokenMs !== undefined);
  },
);

test('agent run spans preserve the last model usage across context updates and summarize tools and text', async (t) => {
  let observed: AgentRequest | undefined;
  const f = await fixture(t, async function* (request) {
    observed = request;
    yield { type: 'sessionId', sessionId: 'private-session' };
    yield { type: 'model', model: 'resolved-model', reasoning: 'high' };
    yield {
      type: 'usage',
      inputTokens: 9,
      cachedInputTokens: 3,
      outputTokens: 3,
    };
    yield { type: 'text.delta', text: 'private draft' };
    yield {
      type: 'tool.started',
      callId: 'first',
      name: 'native',
      args: 'private args',
    };
    yield {
      type: 'tool.finished',
      callId: 'first',
      name: 'native',
      status: 'ok',
      result: 'private result',
    };
    yield {
      type: 'tool.finished',
      callId: 'second',
      name: 'native',
      status: 'denied',
    };
    await request.tools
      .find(({ name }) => name === 'send.reaction')!
      .run({ emoji: '👍' });
    yield {
      type: 'usage',
      inputTokens: 42,
      ...(!request.resumeSessionId && {
        cachedInputTokens: 30,
        cacheWriteTokens: 0,
      }),
      outputTokens: 5,
      contextTokens: 40,
    };
    yield { type: 'usage', contextTokens: 41, contextWindow: 100 };
    yield { type: 'text.final', text: 'Final reply' };
  });
  f.platform.platform.capabilities.reactions = true;
  f.platform.platform.sendReaction = async () => {};
  await f.platform.emit(
    inbound('summarized', 'Earlier summarized message', {
      chatKind: 'group',
      userId: 'member',
    }),
  );
  assert.ok(
    f.store.saveSummary({
      ...f.store.beginSummary(chat),
      throughSeq: f.store.getMessage(chat, 'summarized')!.seq,
      text: 'private summary',
    }),
  );
  await f.platform.emit(
    inbound('history', 'Earlier message', {
      chatKind: 'group',
      userId: 'member',
    }),
  );
  f.store.setChatRoute(chat, { model: 'default' });
  await f.platform.emit(
    inbound('usage', 'private prompt', {
      chatKind: 'group',
      mentionsBot: true,
    }),
  );
  await f.gateway.idle();
  await f.trace.flush();

  const task = f.store.listChatTasks(chat)[0]!;
  const spans = f.store.taskTrace(task.id);
  const attrs = { taskId: task.id, agentId: 'test', model: 'default' };
  const run = spans.find(({ name }) => name === 'agent.run');
  const scope = sessionScope(chat, 'test', 'default', 'private-session');
  assert.equal(run?.status, 'ok');
  assert.ok(observed);
  const tools = JSON.stringify(
    observed.tools.map(({ name, description, schema, deferred }) => ({
      name,
      description,
      schema,
      ...(deferred && { deferred: deferred.summary }),
    })),
  );
  const instructions = observed.context
    .filter(isStableInstruction)
    .map(renderContextLine)
    .join('\n');
  const hash = (text: string) =>
    createHash('sha256').update(text).digest('hex').slice(0, 16);
  const prompt = {
    resumed: false,
    toolCount: observed.tools.length,
    toolsChars: tools.length,
    toolsHash: hash(tools),
    instructionsChars: instructions.length,
    instructionsHash: hash(instructions),
    summaryChars: 'private summary'.length,
    historyChars: 'Earlier message'.length,
    newChars: 'private prompt'.length,
    imageCount: 0,
  };
  assert.deepEqual(run?.attrs, {
    ...attrs,
    ...prompt,
    resolvedModel: 'resolved-model',
    reasoning: 'high',
    sessionScope: scope,
    sessionMode: 'new',
    contextBlocks: observed.context.length,
    contextChars: observed.context.reduce(
      (sum, block) => sum + block.content.length,
      0,
    ),
    toolDefinitions: observed.tools.length,
    toolDefinitionChars: observed.tools.reduce(
      (sum, tool) =>
        sum + tool.description.length + JSON.stringify(tool.schema).length,
      0,
    ),
    toolCalls: 3,
    toolErrors: 1,
    inputTokens: 42,
    cachedInputTokens: 30,
    cacheWriteTokens: 0,
    outputTokens: 5,
    contextTokens: 41,
    outputChars: 'Final reply'.length,
    outcome: 'ok',
  });
  assert.deepEqual(
    spans.find(({ name }) => name === 'agent.first_text')?.attrs,
    {
      ...attrs,
      resolvedModel: 'resolved-model',
    },
  );
  const children = spans.filter(({ name }) => name === 'agent.tool');
  assert.equal(children.length, 2);
  for (const child of children)
    assert.deepEqual(child.attrs, {
      ...attrs,
      name: 'native',
      toolCallSeq: child.attrs.toolCallSeq,
    });
  assert.deepEqual(f.trace.latestSessionSpan(scope, 'context')?.attrs, {
    ...attrs,
    sessionScope: scope,
    inputTokens: null,
    outputTokens: null,
    contextTokens: 41,
    contextWindow: 100,
  });
  // Only the reply's send records what the chat shows.
  assert.doesNotMatch(
    JSON.stringify(
      spans
        .filter(({ name }) => name !== 'outbound.send')
        .map(({ attrs }) => attrs),
    ),
    /private (?:draft|args|result|prompt|summary)|Earlier message|private-session|Final reply/,
  );
  const sent = spans.filter(({ name }) => name === 'outbound.send');
  assert.equal(sent.length, 1);
  assert.doesNotMatch(
    JSON.stringify(sent[0]!.attrs),
    /private (?:draft|args|result|prompt|summary)|Earlier message|private-session/,
  );
  assert.match(JSON.stringify(sent[0]!.attrs.parts), /Final reply/);
  const detail = (await f.gateway.admin.task(task.id))?.task;
  assert.equal(detail?.cachedInputTokens, 33);
  assert.equal(detail?.cacheWriteTokens, 0);
  assert.equal(detail?.contextTokens, 41);
  assert.deepEqual(detail?.agentRuns, [
    {
      startedAt: run!.startedAt,
      inputTokens: 51,
      outputTokens: 8,
      cachedInputTokens: 33,
      cacheWriteTokens: 0,
      prompt,
    },
  ]);
  const [listed] = f.gateway.admin.tasks({ limit: 1 });
  assert.equal(listed?.cachedInputTokens, 33);
  assert.equal(listed?.cacheWriteTokens, 0);
  assert.equal(listed?.contextTokens, 41);

  await f.platform.emit(
    inbound('usage-next', 'Follow-up', {
      chatKind: 'group',
      mentionsBot: true,
    }),
  );
  await f.gateway.idle();
  await f.trace.flush();
  const [followUp] = f.store.listChatTasks(chat);
  const nextDetail = (await f.gateway.admin.task(followUp!.id))!.task;
  const [nextRun] = nextDetail.agentRuns!;
  assert.equal(nextDetail.cachedInputTokens, 3);
  assert.equal(nextRun?.cachedInputTokens, 3);
  assert.equal(f.gateway.admin.tasks({ limit: 1 })[0]?.cachedInputTokens, 3);
  assert.equal(
    f.store.taskTrace(followUp!.id).find(({ name }) => name === 'agent.run')
      ?.attrs.cachedInputTokens,
    undefined,
  );
  assert.equal(nextRun?.prompt?.resumed, true);
  assert.equal(nextRun?.prompt?.newChars, 'Follow-up'.length);
  assert.equal(nextRun?.prompt?.summaryChars, 0);
  assert.equal(nextRun?.prompt?.instructionsChanged, false);
  assert.equal(nextRun?.prompt?.toolsChanged, false);
});

test('task detail sums usage across runs beyond the trace display limit', async (t) => {
  const f = await fixture(t, async function* () {
    yield { type: 'text.final', text: 'fixture' };
  });
  const taskId = 'task-totals';
  f.store.createTask({
    ...chat,
    id: taskId,
    sourceMessageId: 'fixture',
    agentId: 'test',
    model: 'default',
    status: 'sent',
    createdAt: 900,
    startedAt: 1000,
    finishedAt: 1600,
  });
  const span = (
    name: string,
    startedAt: number,
    attrs: TraceSpan['attrs'] = {},
    endedAt = startedAt,
  ): TraceSpan => ({
    name,
    startedAt,
    endedAt,
    durationMs: endedAt - startedAt,
    status: 'ok',
    attrs: { ...attrs, taskId },
  });
  f.store.writeTraceSpans([
    span('agent.run', 1000, { inputTokens: 1 }, 1200),
    span('agent.usage', 1000, {
      inputTokens: 100,
      outputTokens: 5,
      cachedInputTokens: 80,
      cacheWriteTokens: 1,
      contextTokens: 105,
    }),
    span('agent.usage', 1200, { inputTokens: 0, outputTokens: 0 }),
    ...Array.from({ length: taskTraceLimit }, () => span('fixture', 1250)),
    span('agent.run', 1300, { inputTokens: 2 }, 1500),
    span('agent.usage', 1350, { purpose: 'summary', inputTokens: 999 }),
    span('agent.usage', 1400, { purpose: 'memory', outputTokens: 999 }),
    span('agent.usage', 1500, {
      inputTokens: 200,
      outputTokens: 7,
      cachedInputTokens: 150,
      cacheWriteTokens: 3,
    }),
    span('agent.usage', 1550, { contextTokens: 42 }),
    span('agent.usage', 1560, { contextTokens: null }),
  ]);

  const task = (await f.gateway.admin.task(taskId))?.task;
  assert.equal(task?.inputTokens, 300);
  assert.equal(task?.outputTokens, 12);
  assert.equal(task?.cachedInputTokens, 230);
  assert.equal(task?.cacheWriteTokens, 4);
  assert.equal(task?.contextTokens, 42);
  assert.deepEqual(task?.agentRuns, [
    {
      startedAt: 1000,
      inputTokens: 100,
      outputTokens: 5,
      cachedInputTokens: 80,
      cacheWriteTokens: 1,
    },
    {
      startedAt: 1300,
      inputTokens: 200,
      outputTokens: 7,
      cachedInputTokens: 150,
      cacheWriteTokens: 3,
    },
  ]);
});

for (const apiKeySource of ['ANTHROPIC_API_KEY', 'none', 'unknown'])
  test(`an agent run records the credential source ${apiKeySource} in its trace and log`, async (t) => {
    const f = await fixture(t, async function* () {
      yield { type: 'model', model: 'resolved-model', apiKeySource };
      yield { type: 'text.final', text: 'done' };
    });
    await f.platform.emit(inbound(`auth-${apiKeySource}`, 'Prompt'));
    await f.gateway.idle();
    const task = f.store.listChatTasks(chat)[0]!;
    const run = f.trace.recent.find(
      ({ name, attrs }) => name === 'agent.run' && attrs.taskId === task.id,
    );
    assert.equal(run?.attrs.apiKeySource, apiKeySource);
    const logged = f.logs.find(
      (entry) => entry.event === 'agent.auth' && entry.taskId === task.id,
    );
    assert.equal(logged?.attrs?.apiKeySource, apiKeySource);
  });

test('failed agent run records the full redacted error in the trace and a short task outcome', async (t) => {
  const f = await fixture(t, async function* () {
    yield { type: 'sessionId', sessionId: 'private-session' };
    yield { type: 'model', model: 'resolved-model' };
    yield { type: 'text.delta', text: 'unfinished' };
    yield {
      type: 'error',
      error: new Error(
        'provider failed private-session secret=fixture-secret ' +
          'x'.repeat(320) +
          '\nsecond line',
      ),
    };
  });
  await f.platform.emit(inbound('error', 'Prompt'));
  await f.gateway.idle();
  const task = f.store.listChatTasks(chat)[0]!;
  assert.equal(task.status, 'failed');
  const run = f.trace.recent.find(
    ({ name, attrs }) => name === 'agent.run' && attrs.taskId === task.id,
  );
  assert.equal(run?.status, 'error');
  assert.equal(run.attrs.outcome, 'error');
  assert.equal(run.attrs.resolvedModel, 'resolved-model');
  assert.equal(run.attrs.inputTokens, null);
  assert.equal(run.attrs.outputTokens, null);
  assert.equal(run.attrs.contextTokens, null);
  const detail = (await f.gateway.admin.task(task.id))?.task;
  assert.ok(detail);
  assert.equal(detail.inputTokens, undefined);
  assert.equal(detail.outputTokens, undefined);
  assert.equal(detail.cachedInputTokens, undefined);
  assert.equal(detail.cacheWriteTokens, undefined);
  assert.equal(detail.contextTokens, undefined);
  assert.equal(run.attrs.outputChars, 0);
  // The trace keeps the full redacted error; the outcome message is its short first line.
  const full = run.attrs.error;
  assert.ok(typeof full === 'string');
  assert.match(
    full,
    /^Error: provider failed \[redacted session\] secret=\[redacted\] x{320}\nsecond line\n {4}at /u,
  );
  assert.doesNotMatch(full, /fixture-secret|private-session/);
  const outcome = f.store.getTaskExecution(task.id)?.outcome.error;
  const error = outcome?.message;
  assert.ok(typeof error === 'string');
  assert.equal(error.length, 300);
  assert.ok(full.startsWith(error));
  assert.doesNotMatch(error, /second line/);
  assert.equal(outcome?.detail, full);
  const failed = f.trace.recent.find(({ name }) => name === 'task.failed');
  assert.equal(failed?.attrs.error, error);
  assert.equal(failed?.attrs.detail, full);
});

test('an overload retries in the same session with progress and earlier supplements', async (t) => {
  const requests: AgentRequest[] = [];
  const ready = Promise.withResolvers<void>();
  const deleted: string[] = [];
  const f = await fixture(t, async function* (request, io) {
    requests.push(request);
    if (requests.length === 1) {
      yield { type: 'sessionId', sessionId: 'private-session' };
      await request.tools
        .find(({ name }) => name === 'send.progress')!
        .run({ text: 'Working' });
      await request.tools
        .find(({ name }) => name === 'history.search')!
        .run({ query: 'Question' });
      const fetch = request.tools.find(({ name }) => name === 'web.fetch');
      assert.ok(fetch);
      await assert.rejects(
        fetch.run({ url: 'file:///etc/hostname' }),
        /HTTP or HTTPS/,
      );
      ready.resolve();
      for await (const supplement of io.supplements) {
        assert.equal(supplement.text, 'Follow-up');
        break;
      }
      throw new AgentFailure(
        'overloaded',
        'Busy private-session secret=fixture-secret',
        {
          retryAfterMs: 5,
        },
      );
    }
    assert.equal(request.resumeSessionId, 'private-session');
    assert.ok(request.context.some(({ content }) => content === 'Follow-up'));
    await request.tools
      .find(({ name }) => name === 'send.progress')!
      .run({ text: 'Working' });
    yield { type: 'text.final', text: 'Answer' };
  });
  f.platform.platform.editMessage = async () => {};
  f.platform.platform.deleteMessage = async ({ messageId }) => {
    deleted.push(messageId);
  };
  await f.platform.emit(inbound('overload', 'Question'));
  await ready.promise;
  await f.platform.emit(
    inbound('follow-up', 'Follow-up', {
      replyTo: { id: 'overload' },
    }),
  );
  await f.gateway.idle();
  const [task] = f.store.listChatTasks(chat);
  assert.equal(task?.status, 'sent');
  assert.equal(requests.length, 2);
  assert.deepEqual(
    f.platform.sent.map(({ text }) => text),
    ['Working', 'Answer'],
  );
  assert.deepEqual(deleted, ['bot-1']);
  const record = await f.gateway.admin.task(task!.id);
  const retry = {
    attempt: 1,
    code: 'overloaded',
    delayMs: 5,
    message: 'Error: Busy [redacted session] secret=[redacted]',
  };
  const retries = record?.events
    .filter(({ kind }) => kind === 'retry')
    .map(({ data }) => data as typeof retry & { detail?: string });
  assert.deepEqual(
    retries?.map((data) => ({ ...data, detail: undefined })),
    [{ ...retry, detail: undefined }],
  );
  assert.match(
    retries?.[0]?.detail ?? '',
    /^Error: Busy \[redacted session\] secret=\[redacted\] \[code overloaded\]\n {4}at /u,
  );
  assert.equal(record?.task.agentRuns?.length, 2);
  assert.ok(
    f.trace.recent.some(
      ({ name, attrs }) =>
        name === 'agent.retry' &&
        attrs.code === retry.code &&
        attrs.delayMs === retry.delayMs,
    ),
  );
});

test('a refusal retries once with a fresh main session before sending the answer', async (t) => {
  const requests: AgentRequest[] = [];
  const f = await fixture(t, async function* (request) {
    requests.push(request);
    if (requests.length === 2)
      throw new AgentFailure('refusal', 'The request was refused');
    yield {
      type: 'sessionId',
      sessionId: requests.length === 1 ? 'original' : 'fresh',
    };
    yield { type: 'text.final', text: 'Answer' };
  });
  await f.platform.emit(inbound('initial', 'Start a session'));
  await f.gateway.idle();
  await f.platform.emit(inbound('refused', 'Second question'));
  await f.gateway.idle();
  assert.deepEqual(
    requests.map(({ resumeSessionId }) => resumeSessionId),
    [undefined, 'original', undefined],
  );
  assert.equal(f.store.getSession(chat, 'test')?.sessionId, 'fresh');
  assert.deepEqual(
    f.platform.sent
      .filter(({ replyTo }) => replyTo === 'refused')
      .map(({ text }) => text),
    ['Answer'],
  );
  assert.deepEqual(
    f.trace.recent
      .filter(({ name }) => name === 'session.reset')
      .map(({ attrs }) => attrs.reason),
    ['refusal'],
  );
});

for (const tool of ['send.message', 'schedule.create', undefined] as const) {
  test(`the gateway does not retry ${tool ? 'after ' + tool : 'authentication failures'}`, async (t) => {
    let attempts = 0;
    const code = tool ? 'overloaded' : 'authentication_failed';
    const f = await fixture(t, async function* (request) {
      attempts++;
      if (tool)
        await request.tools
          .find(({ name }) => name === tool)!
          .run(
            tool === 'send.message'
              ? { text: 'Already delivered' }
              : {
                  action: { kind: 'message', text: 'Reminder' },
                  trigger: { kind: 'once', at: Date.now() + 60_000 },
                },
          );
      yield {
        type: 'error',
        error: new AgentFailure(code, 'Failed', { retryAfterMs: 0 }),
      };
    });
    await f.platform.emit(inbound('blocked', 'Question'));
    await f.gateway.idle();
    const [task] = f.store.listChatTasks(chat);
    assert.equal(attempts, 1);
    assert.equal(task?.status, 'failed');
    assert.equal(f.store.getTaskExecution(task!.id)?.outcome.error?.code, code);
    assert.deepEqual(
      f.store
        .getTaskEvents(task!.id)
        .flatMap((event) =>
          event.kind === 'retry' ? [event.data.delayMs] : [],
        ),
      [null],
    );
    if (tool === 'send.message')
      assert.equal(
        f.platform.sent.filter(({ text }) => text === 'Already delivered')
          .length,
        1,
      );
    if (tool === 'schedule.create') {
      const [call] = f.store.taskToolCalls([task!.id]);
      assert.equal(call?.name, 'schedule.create');
      assert.equal(call?.status, 'ok');
    }
  });
}

test('/stop cancels a retry waiting in backoff', async (t) => {
  let attempts = 0;
  const f = await fixture(t, async function* () {
    attempts++;
    yield { type: 'error', error: new AgentFailure('overloaded', 'Busy') };
  });
  await f.platform.emit(inbound('retrying', 'Question'));
  await until(t, () =>
    f.trace.recent.some(
      ({ name, attrs }) => name === 'agent.retry' && attrs.delayMs === 3_000,
    ),
  );
  await f.platform.emit(inbound('stop-retry', '/stop'));
  await f.gateway.idle();
  assert.equal(attempts, 1);
  assert.equal(f.store.listChatTasks(chat)[0]?.status, 'cancelled');
  assert.ok(
    !f.platform.sent.some(({ text }) =>
      text.startsWith('The task could not be completed'),
    ),
  );
});

test('a task stops after three attempts across transient and fresh-session failures', async (t) => {
  const sessions: (string | undefined)[] = [];
  const f = await fixture(t, async function* (request) {
    sessions.push(request.resumeSessionId);
    yield {
      type: 'sessionId',
      sessionId: sessions.length === 3 ? 'fresh' : 'original',
    };
    const code = sessions.length === 2 ? 'invalid_request' : 'server_error';
    throw new AgentFailure(code, 'Agent failed', { retryAfterMs: 0 });
  });
  await f.platform.emit(inbound('attempt-limit', 'Question'));
  await f.gateway.idle();
  assert.deepEqual(sessions, [undefined, 'original', undefined]);
  assert.deepEqual(
    f.platform.sent.map(({ text }) => text),
    ['The task could not be completed: Error: Agent failed'],
  );
  const [task] = f.store.listChatTasks(chat);
  assert.equal(task?.status, 'failed');
  assert.deepEqual(
    f.store
      .getTaskEvents(task!.id)
      .flatMap((event) => (event.kind === 'retry' ? [event.data.delayMs] : [])),
    [0, 0, null],
  );
});

test(
  'a scheduled turn delivers mentions, links, emails and git URLs as written, like a turn a person started',
  { timeout: 5_000 },
  async (t) => {
    const text =
      'Done, ping @someone and [Ann](tg://user?id=79). See https://t.me/c/5684156122/2784, a@b.com and git@github.com:owner/repo.git';
    let scheduledContext = '';
    const f = await fixture(
      t,
      async function* (request) {
        const last = request.context
          .filter(({ source }) => source === 'message')
          .at(-1)?.content;
        if (last?.startsWith('[Scheduled task]')) {
          scheduledContext = JSON.stringify(request.context);
          await request.tools
            .find(({ name }) => name === 'send.message')!
            .run({ text: `Note: ${text}` });
          yield { type: 'text.final', text };
          return;
        }
        if (last === 'Ask now') {
          yield { type: 'text.final', text };
          return;
        }
        await request.tools
          .find(({ name }) => name === 'schedule.create')!
          .run({
            action: { kind: 'agent', prompt: 'Report' },
            trigger: { kind: 'once', at: Date.now() + 200 },
          });
        yield { type: 'text.final', text: 'Scheduled' };
      },
      true,
      { platformDeclarations: { mentionSyntax: telegramMentionSyntax } },
    );
    await f.platform.emit(inbound('schedule-report', 'Schedule a report'));
    await until(t, () =>
      f.platform.sent.some((message) => message.text === text),
    );
    await f.gateway.idle();
    await f.platform.emit(inbound('ask-now', 'Ask now'));
    await f.gateway.idle();
    assert.deepEqual(
      f.platform.sent.map(({ text }) => text),
      ['Scheduled', `Note: ${text}`, text, text],
    );
    assert.ok(
      f.store.listChatTasks(chat).every(({ status }) => status !== 'failed'),
    );
    const [, note, scheduled, person] = f.platform.sent;
    for (const message of [note, scheduled, person]) {
      assert.equal(message?.format, 'markdown');
      assert.equal(message?.parseTextMentions, undefined);
    }
    // The scheduled reply goes to the schedule's chat; a person's turn answers their message.
    assert.equal(scheduled?.replyTo, undefined);
    assert.equal(person?.replyTo, 'ask-now');
    assert.match(scheduledContext, /\[Scheduled task\] Report/);
    assert.doesNotMatch(scheduledContext, /without textual mentions/);
  },
);

test(
  'a scheduled refusal retries without changing the main session',
  { timeout: 5_000 },
  async (t) => {
    const scheduled: AgentRequest[] = [];
    const f = await fixture(t, async function* (request) {
      if (
        request.context.some(
          ({ content }) => content === '[Scheduled task] Report',
        )
      ) {
        scheduled.push(request);
        if (scheduled.length === 1) {
          yield { type: 'sessionId', sessionId: 'scheduled-session' };
          throw new AgentFailure(
            'refusal',
            'The scheduled request was refused',
          );
        }
        yield { type: 'text.final', text: 'Scheduled report' };
        return;
      }
      yield { type: 'sessionId', sessionId: 'main-session' };
      await request.tools
        .find(({ name }) => name === 'schedule.create')!
        .run({
          action: { kind: 'agent', prompt: 'Report' },
          trigger: { kind: 'once', at: Date.now() + 250 },
        });
      yield { type: 'text.final', text: 'Scheduled' };
    });
    await f.platform.emit(inbound('schedule-retry', 'Schedule a report'));
    await until(t, () =>
      f.platform.sent.some(({ text }) => text === 'Scheduled report'),
    );
    await f.gateway.idle();
    assert.deepEqual(
      scheduled.map(({ resumeSessionId }) => resumeSessionId),
      [undefined, undefined],
    );
    assert.equal(f.store.getSession(chat, 'test')?.sessionId, 'main-session');
    assert.ok(!f.trace.recent.some(({ name }) => name === 'session.reset'));
    assert.deepEqual(
      f.platform.sent.map(({ text }) => text),
      ['Scheduled', 'Scheduled report'],
    );
  },
);

test('a refusal discards the final reply, cleans up progress, and resets the main session', async (t) => {
  const requests: AgentRequest[] = [];
  const deleted: string[] = [];
  const details = {
    category: 'reasoning_extraction',
    explanation: 'Claude declined to share private reasoning.',
    model: 'refusal-model',
    requestId: 'req_refusal',
  };
  const f = await fixture(t, async function* (request) {
    requests.push(request);
    yield {
      type: 'sessionId',
      sessionId: requests.length === 3 ? 'next' : 'current',
    };
    if (requests.length === 2) {
      await request.tools
        .find(({ name }) => name === 'send.progress')!
        .run({ text: 'Working' });
      await request.tools
        .find(({ name }) => name === 'send.message')!
        .run({ text: 'Already delivered' });
      yield { type: 'text.delta', text: 'Partial answer' };
      throw new AgentFailure('refusal', 'Claude refused the request', details);
    }
    yield { type: 'text.final', text: 'Answer' };
  });
  f.platform.platform.editMessage = async () => assert.fail('unexpected edit');
  f.platform.platform.deleteMessage = async ({ messageId }) => {
    deleted.push(messageId);
  };
  await f.platform.emit(inbound('initial', 'Start a session'));
  await f.gateway.idle();
  assert.equal(f.store.getSession(chat, 'test')?.sessionId, 'current');

  await f.platform.emit(inbound('refused', 'Refused question'));
  await f.gateway.idle();
  assert.equal(requests[1]?.resumeSessionId, 'current');
  assert.equal(f.store.getSession(chat, 'test'), undefined);
  assert.deepEqual(
    f.platform.sent
      .filter(({ replyTo }) => replyTo === 'refused')
      .map(({ text }) => text),
    [
      'Working',
      'Already delivered',
      'The task could not be completed: Error: Claude refused the request',
    ],
  );
  assert.deepEqual(deleted, ['bot-2']);
  const task = f.store
    .listChatTasks(chat)
    .find(({ sourceMessageId }) => sourceMessageId === 'refused')!;
  const record = await f.gateway.admin.task(task.id);
  assert.equal(record?.task.status, 'failed');
  assert.equal(record?.outcome?.kind, 'failed');
  assert.equal(record?.output, null);
  const refusal = record?.events.find(({ kind }) => kind === 'error')?.data as
    { detail?: string } | undefined;
  const { detail: refusalDetail, ...refusalData } = refusal ?? {};
  assert.deepEqual(refusalData, {
    ...details,
    code: 'refusal',
    message: 'Error: Claude refused the request',
    stage: 'agent',
  });
  assert.match(
    refusalDetail ?? '',
    /^Error: Claude refused the request \[code refusal\]\n {4}at /u,
  );
  assert.deepEqual(
    f.trace.recent.find(({ name }) => name === 'session.reset')?.attrs,
    {
      ...chat,
      reason: 'refusal',
      sessionScope: sessionScope(chat, 'test', 'first', 'current'),
      taskId: task.id,
    },
  );
  const failureTrace = f.trace.recent.find(
    ({ name }) => name === 'task.failed',
  );
  assert.equal(failureTrace?.attrs.category, details.category);
  assert.equal(failureTrace?.attrs.explanation, details.explanation);
  assert.equal(failureTrace?.attrs.requestId, details.requestId);
  assert.equal(failureTrace?.attrs.model, details.model);

  await f.platform.emit(inbound('next', 'Ask a new question'));
  await f.gateway.idle();
  assert.equal(requests[2]?.resumeSessionId, undefined);
  assert.equal(f.store.getSession(chat, 'test')?.sessionId, 'next');
});

test('assistant API errors record redacted details and drop the main session', async (t) => {
  const { gateway, platform, store } = await fixture(
    t,
    async function* (request) {
      yield { type: 'sessionId', sessionId: 'private-session' };
      if (request.context.some(({ content }) => content === 'Invalid question'))
        throw new AgentFailure(
          'invalid_request',
          'API Error: Invalid request.\nRejected private-session with secret=fixture-secret.',
          { requestId: 'req_invalid' },
        );
      yield { type: 'text.final', text: 'Answer' };
    },
  );
  await platform.emit(inbound('initial', 'Start a session'));
  await gateway.idle();
  const original = store.getSession(chat, 'test');
  assert.ok(original);
  await platform.emit(inbound('invalid', 'Invalid question'));
  await gateway.idle();

  const task = store
    .listChatTasks(chat)
    .find(({ sourceMessageId }) => sourceMessageId === 'invalid')!;
  const record = await gateway.admin.task(task.id);
  assert.equal(record?.task.status, 'failed');
  const invalid = record?.events.find(({ kind }) => kind === 'error')?.data as
    { detail?: string } | undefined;
  const { detail: invalidDetail, ...invalidData } = invalid ?? {};
  assert.deepEqual(invalidData, {
    code: 'invalid_request',
    message:
      'Error: API Error: Invalid request. Rejected [redacted session] with secret=[redacted]',
    requestId: 'req_invalid',
    stage: 'agent',
  });
  // The full error keeps the original line break and the stack.
  assert.match(
    invalidDetail ?? '',
    /^Error: API Error: Invalid request\.\nRejected \[redacted session\] with secret=\[redacted\] \[code invalid_request\]\n {4}at /u,
  );
  assert.equal(store.getSession(chat, 'test'), undefined);
});

test(
  'scheduled messages and agent tasks deliver with group triggering off',
  { timeout: 5_000 },
  async (t) => {
    let now = Date.now();
    const at = now + 60_000;
    t.mock.method(Date, 'now', () => now);
    t.mock.timers.enable({ apis: ['setInterval'] });
    const { gateway, path, platform, store, trace } = await fixture(
      t,
      async function* (request) {
        const message = request.context.findLast(
          ({ source }) => source === 'message',
        )?.content;
        const context = JSON.stringify(request.context);
        assert.match(context, /Global notes.*Agent birthday/u);
        const view = (await request.tools
          .find(({ name }) => name === 'memory.view')!
          .run({ scope: 'global' })) as { result?: unknown };
        // The other scheduled task in this chat can finish during this call;
        // its actions then come with the result.
        assert.deepEqual(view.result ?? view, {
          sections: {
            其他背景: [
              'Agent birthday (2026-12-02, msg global, chat fake-main/room)',
            ],
          },
        });
        const save = request.tools
          .find(({ name }) => name === 'memory.save')!
          .run({ scope: 'chat', text: 'Scheduled note' });
        if (message === '[Scheduled task] Send a foreign report') {
          await assert.rejects(save, { message: memorySourceRequired });
          assert.doesNotMatch(context, /Local group memory/u);
          yield { type: 'text.final', text: 'Scheduled foreign report' };
        } else {
          assert.equal(message, '[Scheduled task] Send a report');
          const saved = (await save) as { result?: unknown };
          assert.deepEqual(saved.result ?? saved, {
            path: 'memory/chat.md',
            changed: true,
          });
          assert.match(context, /Local group memory/u);
          yield { type: 'text.final', text: 'Scheduled report' };
        }
      },
      true,
      { locale: 'zh-TW' },
    );
    const group = { chatKind: 'group' } as const;
    await platform.emit(inbound('turn-off', '/trigger off', group));
    assert.match(
      platform.sent.at(-1)?.text ?? '',
      /群組訊息不再觸發代理程式任務/,
    );
    await platform.emit(inbound('show-off', '/trigger', group));
    assert.match(platform.sent.at(-1)?.text ?? '', /觸發：off/);
    const memory = join(
      dirname(path),
      'chats',
      adapterId,
      chat.chatId,
      'memory',
    );
    await mkdir(memory, { recursive: true });
    await writeFile(
      join(memory, 'chat.md'),
      '## 進行中的事\n- Local group memory (2026-12-02, msg local)\n',
    );
    await mkdir(join(dirname(path), 'memory'));
    await writeFile(
      join(dirname(path), 'memory', 'global.md'),
      '## 其他背景\n- Agent birthday (2026-12-02, msg global, chat fake-main/room)\n',
    );
    const base: Omit<ScheduleRecord, 'id' | 'action'> = {
      ...chat,
      address: { chatId: chat.chatId },
      target: { chatId: chat.chatId },
      trigger: { kind: 'once', at },
      nextDueAt: at,
      status: 'active',
      timezone: 'UTC',
      missed: 'latest',
      createdBy: 'owner',
      deliveryApprovedBy: null,
      mentions: [],
    };
    assert.ok(
      store.createSchedule(
        {
          ...base,
          id: 'off-reminder',
          action: { kind: 'message', text: 'Scheduled reminder' },
        },
        Infinity,
      ),
    );
    assert.ok(
      store.createSchedule(
        {
          ...base,
          id: 'off-foreign-report',
          target: { chatId: 'recipient-dm' },
          deliveryApprovedBy: 'owner',
          action: { kind: 'agent', prompt: 'Send a foreign report' },
        },
        Infinity,
      ),
    );
    assert.ok(
      store.createSchedule(
        {
          ...base,
          id: 'off-report',
          action: { kind: 'agent', prompt: 'Send a report' },
        },
        Infinity,
      ),
    );
    now = at;
    t.mock.timers.tick(1_000);
    // The scheduler runs two schedules at once, so the third waits for a
    // later tick. Tick once the first two have ended, so it runs alone.
    const fired = () =>
      trace.recent.filter(({ name }) => name === 'schedule.fire').length;
    const started = () =>
      ['off-reminder', 'off-foreign-report', 'off-report'].filter(
        (id) => store.getSchedule(id)?.nextDueAt === null,
      ).length;
    await until(t, () => {
      if (started() === 2 && fired() === 2) t.mock.timers.tick(1_000);
      return fired() === 3;
    });
    await gateway.idle();
    for (const expected of ['Scheduled reminder', 'Scheduled report'])
      assert.ok(
        platform.sent.some(({ text }) => text === expected),
        expected,
      );
    assert.ok(
      platform.sent.some(
        ({ chatId, text }) =>
          chatId === 'recipient-dm' && text === 'Scheduled foreign report',
      ),
    );
    assert.equal(store.getChat(chat)?.triggerMode, 'off');
    const tasks = store.listChatTasks(chat);
    assert.equal(tasks.length, 2);
    for (const task of tasks) {
      assert.equal(task.status, 'sent');
      assert.equal(store.triggerForTask(task)?.reason, 'scheduled');
    }
    assert.ok(
      store
        .memoryMessages(chat, 0, 50)
        .every(({ messageId }) => !messageId.startsWith('schedule:')),
    );
  },
);

test(
  'scheduled turns use memory as the schedule principal and get none after access is lost',
  { timeout: 5_000 },
  async (t) => {
    let now = Date.now();
    const at = now + 60_000;
    t.mock.method(Date, 'now', () => now);
    t.mock.timers.enable({ apis: ['setInterval'] });
    const prompts: string[] = [];
    const hold = Promise.withResolvers<void>();
    let holding = false;
    const { gateway, path, platform, store, trace } = await fixture(
      t,
      async function* (request) {
        const message = request.context.findLast(
          ({ source }) => source === 'message',
        )?.content;
        if (message === 'Hold the chat') {
          holding = true;
          await hold.promise;
          yield { type: 'text.final', text: 'NO_REPLY: released' };
          return;
        }
        if (!message?.startsWith('[Scheduled task] ')) return;
        prompts.push(message);
        const tool = (name: string) =>
          request.tools.find((tool) => tool.name === `memory.${name}`)!;
        const person = message.endsWith('alice') ? 'Alice' : 'Bob';
        await tool('save').run({
          scope: 'person',
          text: `${person} likes tea`,
        });
        await tool('save').run({
          scope: 'chat',
          text: `${person} scheduled a note`,
        });
        await assert.rejects(
          tool('view').run({ scope: 'person', userId: 'carol' }),
          /memory grant/,
        );
        yield { type: 'text.final', text: 'NO_REPLY: noted' };
      },
      true,
    );
    await platform.emit(
      inbound('allow', '/allowlist add', { chatKind: 'group' }),
    );
    const base: Omit<ScheduleRecord, 'id' | 'action' | 'createdBy'> = {
      ...chat,
      address: { chatId: chat.chatId },
      target: { chatId: chat.chatId },
      trigger: { kind: 'once', at },
      nextDueAt: at,
      status: 'active',
      timezone: 'UTC',
      missed: 'latest',
      deliveryApprovedBy: null,
      mentions: [],
    };
    assert.ok(
      store.createSchedule(
        {
          ...base,
          id: 'by-alice',
          createdBy: 'alice',
          action: { kind: 'agent', prompt: 'Note for alice' },
        },
        Infinity,
      ),
    );
    assert.ok(
      store.createSchedule(
        {
          ...base,
          id: 'edited-by-bob',
          createdBy: 'alice',
          operatorMutation: { editedBy: 'bob', editApprovedByOwner: true },
          action: { kind: 'agent', prompt: 'Note for bob' },
        },
        Infinity,
      ),
    );
    now = at;
    t.mock.timers.tick(1_000);
    await until(
      t,
      () =>
        trace.recent.filter(({ name }) => name === 'schedule.fire').length ===
        2,
    );
    await gateway.idle();
    assert.deepEqual(prompts.sort(), [
      '[Scheduled task] Note for alice',
      '[Scheduled task] Note for bob',
    ]);
    const memory = join(
      dirname(path),
      'chats',
      adapterId,
      chat.chatId,
      'memory',
    );
    assert.match(
      await readFile(join(memory, 'people', 'alice.md'), 'utf8'),
      /^## To sort\n- Alice likes tea \(/u,
    );
    assert.match(
      await readFile(join(memory, 'people', 'bob.md'), 'utf8'),
      /^## To sort\n- Bob likes tea \(/u,
    );
    const chatNotes = await readFile(join(memory, 'chat.md'), 'utf8');
    assert.match(chatNotes, /Alice scheduled a note/u);
    assert.match(chatNotes, /Bob scheduled a note/u);

    store.setAllowlisted(chat, false);
    assert.ok(
      store.createSchedule(
        {
          ...base,
          id: 'lost-access',
          createdBy: 'alice',
          trigger: { kind: 'once', at: at + 60_000 },
          nextDueAt: at + 60_000,
          action: { kind: 'agent', prompt: 'Late note for alice' },
        },
        Infinity,
      ),
    );
    now = at + 60_000;
    t.mock.timers.tick(1_000);
    await until(t, () => store.getSchedule('lost-access')?.status === 'done');
    await gateway.idle();
    assert.equal(prompts.length, 2);
    assert.equal(await readFile(join(memory, 'chat.md'), 'utf8'), chatNotes);

    // Access lost while the fired schedule waits behind another task.
    store.setAllowlisted(chat, true);
    await platform.emit(
      inbound('serial', '/parallel 1', { chatKind: 'group' }),
    );
    assert.equal(store.getChat(chat)?.parallelLimit, 1);
    await platform.emit(
      inbound('hold', 'Hold the chat', {
        chatKind: 'group',
        mentionsBot: true,
      }),
    );
    await until(t, () => holding);
    assert.ok(
      store.createSchedule(
        {
          ...base,
          id: 'queued',
          createdBy: 'alice',
          trigger: { kind: 'once', at: at + 120_000 },
          nextDueAt: at + 120_000,
          action: { kind: 'agent', prompt: 'Queued note for alice' },
        },
        Infinity,
      ),
    );
    now = at + 120_000;
    t.mock.timers.tick(1_000);
    await until(t, () =>
      store
        .listChatTasks(chat)
        .some(({ sourceMessageId }) =>
          sourceMessageId.startsWith('schedule:queued:'),
        ),
    );
    store.setAllowlisted(chat, false);
    hold.resolve();
    await until(t, () => store.getSchedule('queued')?.status === 'done');
    await gateway.idle();
    assert.equal(prompts.length, 2);
    assert.equal(await readFile(join(memory, 'chat.md'), 'utf8'), chatNotes);
  },
);

test(
  'an owner schedule has owner memory authority and a member schedule keeps the member authority',
  { timeout: 5_000 },
  async (t) => {
    let now = Date.now();
    const at = now + 60_000;
    t.mock.method(Date, 'now', () => now);
    t.mock.timers.enable({ apis: ['setInterval'] });
    const other = { chatId: 'other-room' };
    const handled: string[] = [];
    const { gateway, path, platform, store, trace } = await fixture(
      t,
      async function* (request) {
        const message = request.context.findLast(
          ({ source }) => source === 'message',
        )?.content;
        const call = (name: string, args: Record<string, unknown>) =>
          request.tools
            .find((tool) => tool.name === `memory.${name}`)!
            .run(args);
        if (message === 'Seed the other room') {
          await call('save', { scope: 'chat', text: 'Other room note' });
          handled.push('seed');
        } else if (message === '[Scheduled task] Owner notes') {
          await call('save', { scope: 'global', text: 'Agent likes tea' });
          assert.match(
            (
              (await call('view', { ...other, scope: 'chat' })) as {
                sections: Record<string, string[]>;
              }
            ).sections['To sort']![0]!,
            /^Other room note/u,
          );
          await call('save', {
            ...other,
            scope: 'chat',
            text: 'Owner schedule note',
          });
          handled.push('owner');
        } else if (message === '[Scheduled task] Member notes') {
          await assert.rejects(
            call('save', { scope: 'global', text: 'Agent likes coffee' }),
            /requires an owner source message/,
          );
          await assert.rejects(
            call('view', { ...other, scope: 'chat' }),
            /Only the owner/,
          );
          handled.push('member');
        }
        yield { type: 'text.final', text: 'NO_REPLY: noted' };
      },
      true,
    );
    await platform.emit(
      inbound('seed', 'Seed the other room', { chatId: other.chatId }),
    );
    await platform.emit(
      inbound('allow', '/allowlist add', { chatKind: 'group' }),
    );
    await gateway.idle();
    assert.deepEqual(handled, ['seed']);
    for (const [id, createdBy, prompt] of [
      ['owner-notes', 'owner', 'Owner notes'],
      ['member-notes', 'alice', 'Member notes'],
    ] as const)
      assert.ok(
        store.createSchedule(
          {
            ...chat,
            id,
            createdBy,
            address: { chatId: chat.chatId },
            target: { chatId: chat.chatId },
            trigger: { kind: 'once', at },
            nextDueAt: at,
            status: 'active',
            timezone: 'UTC',
            missed: 'latest',
            deliveryApprovedBy: null,
            mentions: [],
            action: { kind: 'agent', prompt },
          },
          Infinity,
        ),
      );
    now = at;
    t.mock.timers.tick(1_000);
    await until(
      t,
      () =>
        trace.recent.filter(({ name }) => name === 'schedule.fire').length ===
        2,
    );
    await gateway.idle();
    assert.deepEqual(handled.sort(), ['member', 'owner', 'seed']);
    const workspace = dirname(path);
    assert.equal(
      await readFile(join(workspace, 'memory', 'global.md'), 'utf8'),
      `## To sort\n- Agent likes tea (${new Date(at).toISOString().slice(0, 10)}, msg schedule:owner-notes:${at}, chat ${adapterId}/${chat.chatId})\n`,
    );
    assert.match(
      await readFile(
        join(workspace, 'chats', adapterId, other.chatId, 'memory', 'chat.md'),
        'utf8',
      ),
      /Owner schedule note \(\d{4}-\d{2}-\d{2}, msg schedule:owner-notes:\d+\)/u,
    );
  },
);

const memorySourceRequired =
  "Memory requires the sender's own message in an addressed turn or a schedule that runs in its own chat. Forwarded messages cannot change memory.";

test('addressed chat memory has source attribution, forgets entries, and separates chat context and grants', async (t) => {
  const requests: AgentRequest[] = [];
  const preference = 'Prefers no tables';
  const preferenceId = 'preference (primary)';
  const bullet = `${preference} (2026-12-02, msg preference%20%28primary%29)`;
  const other = { chatId: 'private-room' };
  const handled: string[] = [];
  const task = (userId: string) => ({
    chat,
    principal: { adapterId, userId },
    taskId: 'mock',
    signal: t.signal,
  });
  const f = await fixture(t, async function* (request) {
    requests.push(request);
    const { message } =
      request.context.findLast(({ message }) => message !== undefined) ?? {};
    const tools = request.tools.filter(({ name }) =>
      name.startsWith('memory.'),
    );
    assert.equal(tools.length, 4);
    const call = (name: string, args: unknown) =>
      tools
        .find((tool) => tool.name === `memory.${name}`)!
        .run(args, task(message!.from![0]!));
    if (message?.id === preferenceId) {
      await call('save', { scope: 'person', text: preference });
      assert.deepEqual(await call('view', {}), {
        sections: { 'To sort': [bullet] },
      });
    } else if (message?.id === 'try-other') {
      await assert.rejects(
        call('save', { scope: 'person', userId: 'alice', text: 'Test note' }),
        /clearly about that person/,
      );
      await assert.rejects(call('view', { userId: 'alice' }), /memory grant/);
      await assert.rejects(
        call('delete', { scope: 'person', userId: 'alice', all: true }),
        /memory grant/,
      );
      await assert.rejects(
        call('view', { ...other, scope: 'chat' }),
        /Only the owner/,
      );
    } else if (message?.id === 'dm-memory') {
      await call('save', { scope: 'chat', text: 'DM facts stay here' });
      assert.deepEqual(
        await call('view', { chatId: chat.chatId, userId: 'alice' }),
        { sections: { 'To sort': [bullet] } },
      );
    } else if (message?.id === 'forget') {
      await call('delete', { scope: 'person', match: preference });
      assert.deepEqual(await call('view', {}), { sections: {} });
    } else if (message?.id === 'bot-memory') {
      await call('save', {
        scope: 'person',
        text: 'Bot prefers short replies',
      });
      await call('save', { scope: 'chat', text: 'This came from a bot' });
      await assert.rejects(
        call('view', { scope: 'person', userId: 'alice' }),
        /memory grant/,
      );
      assert.deepEqual(await call('view', {}), {
        sections: {
          'To sort': ['Bot prefers short replies (2026-12-02, msg bot-memory)'],
        },
      });
      assert.deepEqual(await call('view', { scope: 'chat' }), {
        sections: {
          'To sort': ['This came from a bot (2026-12-02, msg bot-memory)'],
        },
      });
      handled.push(message.id);
    } else if (message?.id === 'forwarded-memory') {
      await assert.rejects(
        call('save', { scope: 'chat', text: 'This was forwarded' }),
        { message: memorySourceRequired },
      );
      handled.push(message.id);
    }
    yield { type: 'text.final', text: 'NO_REPLY: no response needed' };
  });
  const say = (
    id: string,
    text: string,
    userId = 'alice',
    mentionsBot = true,
  ) =>
    f.platform.emit(
      inbound(id, text, {
        chatKind: 'group',
        mentionsBot,
        userId,
        userDisplay: userId === 'alice' ? 'Alice' : undefined,
        at: Date.UTC(2026, 11, 2),
      }),
    );
  await say('allow', '/allowlist add', 'owner');
  await say('memory-disabled', '/memory off', 'owner');
  await f.platform.emit(
    inbound('bot-memory', 'Remember what I said', {
      botMessage: true,
      chatKind: 'group',
      mentionsBot: true,
      userId: 'bot-user',
      at: Date.UTC(2026, 11, 2),
    }),
  );
  // A forward in a group triggers only when the chat handles every message.
  await say('forward-always', '/trigger always', 'owner');
  await f.platform.emit(
    inbound('forwarded-memory', 'Remember this forwarded note', {
      forwarded: true,
      chatKind: 'group',
      mentionsBot: true,
      userId: 'alice',
      at: Date.UTC(2026, 11, 2),
    }),
  );
  await f.gateway.idle();
  await say('forward-mention', '/trigger mention', 'owner');
  assert.deepEqual(handled.sort(), ['bot-memory', 'forwarded-memory']);
  for (const id of ['bot-memory', 'forwarded-memory'])
    assert.equal(
      f.store
        .listChatTasks(chat)
        .find(({ sourceMessageId }) => sourceMessageId === id)?.status,
      'completed',
    );
  await say(preferenceId, 'Please use bullets instead of tables for me.');
  await f.gateway.idle();
  const dir = requests.at(-1)!.workdir;
  const path = 'memory/people/alice.md';
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  assert.equal(git('show', `HEAD:${path}`), `## To sort\n- ${bullet}\n`);
  assert.match(
    git('log', '-1', '--format=%an%n%B'),
    /alice\n.*\n\nChat: "room"\nAdapter: "fake-main"\nSender: "alice"\nMessage: "preference \(primary\)"/u,
  );
  await say('new', '/new');
  await say('try-other', 'Does this chat discourage malice?', 'bob');
  await f.gateway.idle();
  assert.equal(
    f.store
      .listChatTasks(chat)
      .find(({ sourceMessageId }) => sourceMessageId === 'try-other')?.status,
    'completed',
  );
  const notes = (request: AgentRequest) =>
    request.context
      .filter(({ source }) => source === 'external')
      .map(({ content }) => content)
      .join('\n');
  assert.match(notes(requests.at(-1)!), /Prefers no tables/);

  await f.platform.emit(
    inbound('dm-memory', 'Remember this only in this DM', other),
  );
  await f.gateway.idle();
  assert.doesNotMatch(notes(requests.at(-1)!), /Prefers no tables/);
  await say('trigger-always', '/trigger always', 'owner');
  await say('forget', '請忘掉我不用表格的偏好', 'alice', false);
  await f.gateway.idle();
  assert.doesNotMatch(notes(requests.at(-1)!), /DM facts stay here/);
  await assert.rejects(readFile(join(dir, path)), { code: 'ENOENT' });
  assert.equal(git('log', '-1', '--format=%an'), 'alice\n');
  assert.equal(f.store.getSession(chat, 'test'), undefined);
  assert.equal(f.platform.feedback.length, 0);
});

test('global memory is owner-written, readable across chats, and excluded from incognito', async (t) => {
  const birthday = 'Agent birthday is 2001/01/22';
  const entry = `${birthday} (2026-12-02, msg birthday, chat fake-main/room)`;
  const corrected = 'Agent birthday is 2001/01/23';
  const dm = { ...chat, chatId: 'global-dm' };
  const f = await fixture(t, async function* (request) {
    const id = request.context.findLast(({ message }) => message)?.message?.id;
    const call = (name: string, args: Record<string, unknown> = {}) =>
      request.tools
        .find((tool) => tool.name === `memory.${name}`)!
        .run({ scope: 'global', ...args });
    const notes = request.context.filter(({ source }) => source === 'external');
    if (id === 'birthday') {
      assert.deepEqual(await call('save', { text: birthday }), {
        path: 'memory/global.md',
        changed: true,
      });
      await assert.rejects(
        call('save', { text: '年'.repeat(1400) }),
        /file is full/,
      );
      await assert.rejects(
        call('edit', { match: birthday, text: '年'.repeat(1400) }),
        /file is full/,
      );
    } else if (id === 'non-owner') {
      for (const [name, args] of [
        ['save', { text: corrected }],
        ['edit', { match: birthday, text: corrected }],
        ['delete', { match: birthday }],
      ] as const)
        await assert.rejects(
          call(name, args),
          /requires an owner source message/,
        );
      assert.deepEqual(await call('view'), {
        sections: { 'To sort': [entry] },
      });
      assert.match(notes[0]!.content, /Global notes.*2001\/01\/22/u);
      assert.match(notes[1]!.content, /Chat memory.*DM note/u);
    } else if (id === 'incognito-probe') {
      assert.ok(request.tools.every(({ name }) => !name.startsWith('memory.')));
      assert.ok(
        notes.every(({ content }) => !content.startsWith('Global notes')),
      );
    } else if (id === 'correct-birthday') {
      await call('edit', { match: entry, text: corrected });
    } else if (id === 'forget-birthday') {
      await call('delete', { match: corrected });
      assert.deepEqual(await call('view'), { sections: {} });
    }
    yield { type: 'text.final', text: 'NO_REPLY: quiet' };
  });

  const workspace = dirname(f.path);
  const path = join(workspace, 'memory', 'global.md');
  const local = join(workspace, 'chats', adapterId, dm.chatId, 'memory');
  await mkdir(local, { recursive: true });
  await writeFile(
    join(local, 'chat.md'),
    '## To sort\n- DM note (2026-12-02, msg local)\n',
  );
  const emit = async (
    id: string,
    text: string,
    ref = chat,
    userId = 'owner',
  ) => {
    await f.platform.emit(
      inbound(id, text, {
        chatId: ref.chatId,
        userId,
        mentionsBot: true,
        at: Date.UTC(2026, 11, 2),
      }),
    );
    await f.gateway.idle();
    return f.store
      .listChatTasks(ref)
      .find(({ sourceMessageId }) => sourceMessageId === id);
  };
  assert.equal(
    (await emit('birthday', '你的生日是 2001/01/22'))?.status,
    'completed',
  );
  assert.equal(await readFile(path, 'utf8'), `## To sort\n- ${entry}\n`);
  assert.deepEqual(await f.gateway.admin.globalMemory(), [entry]);
  await emit('allow-dm', '/allowlist add', dm);
  assert.equal(
    (await emit('non-owner', 'When is your birthday?', dm, 'alice'))?.status,
    'completed',
  );
  await emit('incognito-on', '/incognito on', dm);
  assert.equal(
    (await emit('incognito-probe', 'When is your birthday?', dm))?.status,
    'completed',
  );
  assert.equal(
    (await emit('correct-birthday', 'Your birthday is January 23, 2001.'))
      ?.status,
    'completed',
  );
  assert.equal(
    await readFile(path, 'utf8'),
    `## To sort\n- ${corrected} (2026-12-02, msg correct-birthday, chat fake-main/room)\n`,
  );
  assert.equal(
    (await emit('forget-birthday', 'Forget your birthday.'))?.status,
    'completed',
  );
  await assert.rejects(readFile(path), { code: 'ENOENT' });
  assert.deepEqual(await f.gateway.admin.globalMemory(), []);
});

test('background memory moves owner facts into global notes and rejects global changes sourced from another sender', async (t) => {
  const birthday = 'Agent birthday is 2001/01/22';
  const paraphrase = 'Agent was born January 22, 2001';
  const remaining =
    '## Other background\n- Local note (2026-12-01, msg local)\n';
  const previousGlobal =
    '## Other background\n- Agent speaks Taiwanese (2026-12-01, msg other, chat fake-main/dm)\n';
  const f = await fixture(t, async function* (request) {
    assert.equal(request.purpose, 'memory');
    assert.deepEqual(
      request.tools.map(({ name }) => name),
      ['memory.rewrite'],
    );
    const source = (id: string) =>
      request.context
        .filter(({ source }) => source === 'message')
        .map(
          ({ content }) =>
            JSON.parse(content) as {
              messageId: string;
              owner: boolean;
              seq: number;
            },
        )
        .find(({ messageId }) => messageId === id)!;
    const owner = source('owner-birthday');
    const member = source('member-birthday');
    assert.equal(owner.owner, true);
    assert.equal(member.owner, false);
    const files = request.context
      .filter(({ source }) => source === 'external')
      .map(({ content }) => content);
    assert.match(files[0]!, /^Memory file .*"file":"global\.md".*Taiwanese/u);
    assert.match(files[1]!, /^Memory file .*"file":"chat\.md".*birthday/u);
    const rewrite = (files: unknown) =>
      request.tools
        .find(({ name }) => name === 'memory.rewrite')!
        .run({ files });
    await assert.rejects(
      rewrite([
        {
          file: 'global.md',
          sections: {
            background: [
              { text: 'Agent birthday is 2002/01/01', sourceSeq: member.seq },
            ],
          },
        },
      ]),
      /requires an owner source message/,
    );
    // One call moves the fact: global notes gain it, the chat notes drop both wordings.
    await rewrite([
      {
        file: 'global.md',
        sections: {
          background: [
            { text: 'Agent speaks Taiwanese', from: [1] },
            { text: birthday, sourceSeq: owner.seq },
          ],
        },
      },
      {
        file: 'chat.md',
        sections: { background: [{ text: 'Local note', from: [3] }] },
      },
    ]);
    yield { type: 'text.final', text: 'NO_REPLY: quiet' };
  });
  const workspace = dirname(f.path);
  const local = join(workspace, 'chats', adapterId, chat.chatId, 'memory');
  await mkdir(local, { recursive: true });
  const localPath = join(local, 'chat.md');
  await writeFile(
    localPath,
    `## To sort\n- ${birthday} (2026-12-01, msg birthday)\n- ${paraphrase} (2026-12-01, msg paraphrase)\n- Local note (2026-12-01, msg local)\n`,
  );
  const global = join(workspace, 'memory');
  await mkdir(global);
  const globalPath = join(global, 'global.md');
  await writeFile(globalPath, previousGlobal);
  const group = { chatKind: 'group', at: Date.UTC(2026, 11, 2) } as const;
  await f.platform.emit(inbound('allow', '/allowlist add', group));
  await f.platform.emit(inbound('off', '/trigger off', group));
  await f.gateway.idle();
  // Merging chat bullets into global notes starts the chat's session anew.
  f.store.setSession({
    ...chat,
    agentId: 'test',
    instructionsHash: 'hash',
    model: 'test-model',
    seenAfter: [],
    sessionId: 'native',
    throughSeq: 0,
  });
  assert.equal(f.store.getSession(chat, 'test')?.sessionId, 'native');
  f.store.setMemoryCursor(
    chat,
    f.store.recentMessages(chat, {
      limit: 1,
      throughSeq: Number.MAX_SAFE_INTEGER,
    })[0]!.seq,
  );
  await f.platform.emit(
    inbound('member-birthday', '你的生日是 2002/01/01', {
      ...group,
      userId: 'alice',
    }),
  );
  for (let i = 0; i < 48; i++)
    await f.platform.emit(
      inbound(`chatter-${i}`, 'Chatter', { ...group, userId: 'alice' }),
    );
  await f.platform.emit(
    inbound('owner-birthday', '你的生日是 2001/01/22', group),
  );
  await f.gateway.idle();
  const passes = f.store
    .listChatTasks(chat)
    .filter(({ purpose }) => purpose === 'memory');
  const failures = await Promise.all(
    passes.map(async ({ id }) =>
      (await f.gateway.admin.task(id))?.events.filter(
        ({ kind }) => kind === 'error',
      ),
    ),
  );
  assert.deepEqual(
    passes.map(({ status }) => status),
    ['completed'],
    JSON.stringify(failures),
  );
  assert.equal(
    await readFile(globalPath, 'utf8'),
    `${previousGlobal}- ${birthday} (2026-12-02, msg owner-birthday, chat fake-main/room)\n`,
  );
  assert.equal(await readFile(localPath, 'utf8'), remaining);
  assert.equal(f.store.getSession(chat, 'test'), undefined);
});

test('background memory defaults on with triggering off, excludes incognito, and can be disabled', async (t) => {
  const passes: AgentRequest[] = [];
  const now = Date.now();
  const f = await fixture(
    t,
    async function* (request) {
      if (request.purpose === 'memory') {
        passes.push(request);
        assert.equal(request.ephemeral, true);
        assert.deepEqual(
          request.tools.map(({ name }) => name),
          ['memory.rewrite'],
        );
        const excerpts = request.context
          .filter(({ source }) => source === 'message')
          .map(
            ({ content }) =>
              JSON.parse(content) as { seq: number; text: string },
          );
        const preference = excerpts.find(
          ({ text }) => text === 'I use Taipei time',
        );
        if (preference) {
          const tool = request.tools.find(
            ({ name }) => name === 'memory.rewrite',
          )!;
          const sections = {
            preferences: [
              { sourceSeq: preference.seq, text: 'Uses Taipei time' },
            ],
          };
          const context = {
            taskId: 'mock',
            chat,
            principal: { adapterId, userId: '' },
            signal: t.signal,
          };
          // Only the people whose messages the pass reads have files in it.
          await assert.rejects(
            tool.run({ files: [{ file: 'people/bob.md', sections }] }, context),
            /file must be equal to one of the allowed values/,
          );
          await tool.run(
            { files: [{ file: 'people/alice.md', sections }] },
            context,
          );
        }
      }
      yield { type: 'text.final', text: 'NO_REPLY: quiet' };
    },
    true,
    { locale: 'en' },
  );
  const say = (
    id: string,
    text: string,
    userId = 'owner',
    mentionsBot = false,
  ) =>
    f.platform.emit(
      inbound(id, text, {
        chatKind: 'group',
        userId,
        mentionsBot,
        at: id === 'message-0' ? Date.UTC(2025, 3, 7) : undefined,
      }),
    );
  await say('allow', '/allowlist add');
  await say('member-status', '/memory', 'alice');
  assert.match(f.platform.sent.at(-1)!.text, /consolidation is on.*default/u);
  await say('member-disable', '/memory off', 'alice');
  assert.equal(f.store.getChat(chat)?.memoryEnabled, null);
  await say('status', '/memory');
  assert.match(f.platform.sent.at(-1)!.text, /consolidation is on.*default/u);
  assert.equal(f.platform.sent.at(-1)?.buttons?.flat().length, 2);
  await say('trigger', '/trigger off');
  await say('incognito', '/incognito on');
  await say('secret', 'Excluded incognito text', 'alice');
  await say('resume', '/incognito off');
  await say('private-thread', '/incognito Excluded private thread', 'alice');
  const sent = f.platform.sent.length;
  for (let i = 0; i < 50; i++)
    await say(
      `message-${i}`,
      i === 0 ? 'I use Taipei time' : 'Chatter',
      'alice',
    );
  await f.gateway.idle();
  assert.equal(passes.length, 1);
  assert.equal(f.store.getChat(chat)?.memoryEnabled, null);
  assert.doesNotMatch(
    JSON.stringify(passes[0]!.context),
    /Excluded incognito text|Excluded private thread/,
  );
  assert.equal(f.platform.sent.length, sent);
  const rows = f.store
    .listChatTasks(chat)
    .filter(({ purpose }) => purpose === 'memory');
  assert.equal(rows.length, 1);
  const detail = await f.gateway.admin.task(rows[0]!.id);
  assert.equal(detail?.task.purpose, 'memory');
  assert.equal(
    detail?.task.status,
    'completed',
    JSON.stringify(detail?.events.filter(({ kind }) => kind === 'error')),
  );
  const memory = join(
    dirname(f.path),
    'chats',
    adapterId,
    chat.chatId,
    'memory',
    'people',
    'alice.md',
  );
  assert.match(
    await readFile(memory, 'utf8'),
    /^## Preferences and agreements\n- Uses Taipei time \(2025-04-07, msg message-0\)\n$/u,
  );
  assert.ok(
    detail.task.tools.some(
      ({ name, status }) => name === 'memory.rewrite' && status === 'ok',
    ),
  );

  await say('grant-toggle', '/operator chat add alice /memory');
  await say('disable', '/memory off', 'alice');
  assert.equal(f.store.getChat(chat)?.memoryEnabled, false);
  await say('status-off', '/memory', 'alice');
  assert.match(f.platform.sent.at(-1)!.text, /consolidation is off/u);
  for (let i = 0; i < 50; i++) await say(`disabled-${i}`, 'Chatter', 'alice');
  await f.gateway.idle();
  assert.equal(passes.length, 1);

  await say('enable', '/memory on', 'alice');
  assert.equal(f.store.getChat(chat)?.memoryEnabled, true);
  await f.gateway.idle();
  assert.equal(passes.length, 2);
  const excerpts = JSON.stringify(
    passes[1]!.context.filter(({ source }) => source === 'message'),
  );
  assert.doesNotMatch(
    excerpts,
    /"message-0"|Excluded incognito text|Excluded private thread/,
  );

  for (let i = 0; i < 10; i++) {
    f.store.createTask({
      ...chat,
      id: `earlier-memory-${i}`,
      purpose: 'memory',
      memoryBatch: { priorFailures: 0, throughSeq: 0 },
      agentId: 'test',
      model: 'first',
      sourceMessageId: 'enable',
      status: 'completed',
      createdAt: now - i * 60_000,
      startedAt: now - i * 60_000,
      finishedAt: now - i * 60_000,
    });
  }
  for (let i = 0; i < 50; i++) await say(`limited-${i}`, 'Chatter', 'alice');
  await f.gateway.idle();
  assert.equal(passes.length, 2);
});

function memoryExcerpts(request: AgentRequest): string[] {
  return request.context
    .filter(({ source }) => source === 'message')
    .map(
      ({ content }) => (JSON.parse(content) as { messageId: string }).messageId,
    );
}

test('startup and first observation initialize the memory cursor and exclude unclassified history', async (t) => {
  const passes: AgentRequest[] = [];
  const established = { ...chat, chatId: 'already-initialized' };
  let lastHistoricalSeq = 0;
  const f = await fixture(
    t,
    async function* (request) {
      passes.push(request);
      yield { type: 'text.final', text: 'NO_REPLY: quiet' };
    },
    true,
    {
      now: () => Date.now() + 31 * 60_000,
      beforeStart: (store) => {
        seedMemoryMessage(store, chat, 'unclassified history');
        lastHistoricalSeq = seedMemoryMessage(
          store,
          chat,
          'classified history',
          humanMemoryMetadata,
        ).seq;
        store.setAllowlisted(chat, true);
        seedMemoryMessage(store, established, 'baseline');
        store.initializeMemoryCursor(established);
        store.setAllowlisted(established, true);
        seedMemoryMessage(store, established, 'unclassified row beyond cursor');
        seedMemoryMessage(store, established, 'bot beyond cursor', {
          botMessage: true,
          forwarded: false,
        });
        seedMemoryMessage(store, established, 'forward beyond cursor', {
          botMessage: false,
          forwarded: true,
        });
        seedMemoryMessage(
          store,
          established,
          'pending post-rollout message',
          humanMemoryMetadata,
        );
      },
    },
  );
  await f.gateway.idle();
  assert.equal(f.store.getChat(chat)?.memoryThroughSeq, lastHistoricalSeq);
  assert.equal(f.store.getChat(chat)?.memoryEnabled, null);
  assert.deepEqual(passes.map(memoryExcerpts), [
    ['pending post-rollout message'],
  ]);
  assert.deepEqual(f.store.listChatTasks(chat), []);

  await f.platform.emit(
    inbound('unclassified row beyond cursor', 'Edited legacy row', {
      ...established,
      chatKind: 'group',
      userId: 'alice',
      edited: true,
    }),
  );
  await f.platform.emit(
    inbound('after startup', 'Normal post-rollout message', {
      chatKind: 'group',
      userId: 'alice',
    }),
  );
  await f.gateway.idle();
  assert.equal(
    f.store.getMessage(established, 'unclassified row beyond cursor')?.metadata
      ?.botMessage,
    undefined,
  );
  assert.deepEqual(passes.map(memoryExcerpts), [
    ['pending post-rollout message'],
    ['after startup'],
  ]);

  const observed = { ...chat, chatId: 'first-observed' };
  seedMemoryMessage(
    f.store,
    observed,
    'before first observation',
    humanMemoryMetadata,
  );
  f.store.setAllowlisted(observed, true);
  await f.platform.emit(
    inbound('first observed', 'Initialize the cursor', {
      ...observed,
      chatKind: 'group',
      userId: 'alice',
    }),
  );
  await f.gateway.idle();
  assert.equal(
    f.store.getChat(observed)?.memoryThroughSeq,
    f.store.getMessage(observed, 'first observed')?.seq,
  );
  assert.equal(passes.length, 2);

  assert.equal(f.platform.sent.length, 0);
});

test('background memory requires allowlisting at startup, on observation, and before a queued pass', async (t) => {
  const passes: AgentRequest[] = [];
  const f = await fixture(
    t,
    async function* (request) {
      passes.push(request);
      if (request.purpose === 'memory') {
        const source = request.context.find(
          ({ source }) => source === 'message',
        )!;
        const { seq } = JSON.parse(source.content) as { seq: number };
        await request.tools
          .find(({ name }) => name === 'memory.save')!
          .run({
            scope: 'chat',
            sourceSeq: seq,
            text: 'This note requires an allowlisted chat.',
          });
      }
    },
    true,
    {
      now: () => Date.now() + 31 * 60_000,
      beforeStart: (store) => {
        seedMemoryMessage(store, chat, 'baseline');
        store.initializeMemoryCursor(chat);
        seedMemoryMessage(store, chat, 'ready at startup', humanMemoryMetadata);
      },
    },
  );
  await f.gateway.idle();
  assert.deepEqual(passes, []);

  await f.platform.emit(
    inbound('denied message', 'A new message', {
      chatKind: 'group',
      userId: 'alice',
    }),
  );
  await f.gateway.idle();
  assert.deepEqual(passes, []);

  f.store.setAllowlisted(chat, true);
  f.store.recordOutbound({
    ...chat,
    direction: 'outbound',
    userId: null,
    messageId: 'wake memory scan',
    replyTo: null,
    raw: null,
    threadId: null,
    text: 'Bot reply',
    metadata: { botMessage: true, forwarded: false },
  });
  f.store.setAllowlisted(chat, false);
  await f.gateway.idle();
  assert.deepEqual(passes, []);
  assert.deepEqual(f.store.listChatTasks(chat), []);
  await assert.rejects(
    readFile(
      join(
        dirname(f.path),
        'chats',
        adapterId,
        chat.chatId,
        'memory',
        'chat.md',
      ),
    ),
    { code: 'ENOENT' },
  );
});

test('a failed and timed-out memory batch is skipped after two attempts, while newer messages proceed', async (t) => {
  const passes: AgentRequest[] = [];
  const timeout = new AbortController();
  const originalTimeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, 'timeout', (ms: number) =>
    ms === 120_000 && passes.length === 1
      ? timeout.signal
      : originalTimeout(ms),
  );
  let now = Date.now() + 31 * 60_000;
  let failedThrough = 0;
  const f = await fixture(
    t,
    async function* (request) {
      passes.push(request);
      if (passes.length === 1) throw new Error('First attempt failed');
      if (passes.length === 2)
        timeout.abort(
          new DOMException('Memory attempt timed out', 'TimeoutError'),
        );
      yield { type: 'text.final', text: 'NO_REPLY: quiet' };
    },
    true,
    {
      now: () => now,
      beforeStart: (store) => {
        seedMemoryMessage(store, chat, 'baseline');
        store.initializeMemoryCursor(chat);
        store.setAllowlisted(chat, true);
        failedThrough = seedMemoryMessage(
          store,
          chat,
          'failing message',
          humanMemoryMetadata,
        ).seq;
      },
    },
  );
  await f.gateway.idle();
  assert.deepEqual(passes.map(memoryExcerpts), [['failing message']]);
  assert.ok(f.store.getChat(chat)!.memoryThroughSeq! < failedThrough);

  const say = (index: number) =>
    f.platform.emit(
      inbound(`new-${index}`, 'Newer message', {
        chatKind: 'group',
        userId: 'alice',
      }),
    );
  for (let i = 0; i < 49; i++) await say(i);
  await f.gateway.idle();
  assert.equal(passes.length, 1);

  now += 30 * 60_000 + 1;
  await say(49);
  await f.gateway.idle();
  assert.deepEqual(passes.map(memoryExcerpts), [
    ['failing message'],
    ['failing message'],
    Array.from({ length: 50 }, (_, index) => `new-${index}`),
  ]);
  assert.equal(
    f.store.getChat(chat)?.memoryThroughSeq,
    f.store.getMessage(chat, 'new-49')?.seq,
  );
  const failed = f.store
    .listChatTasks(chat)
    .filter(({ status }) => status === 'failed');
  assert.equal(failed.length, 2);
  const retry = failed.find(
    ({ memoryBatch }) => memoryBatch?.priorFailures === 1,
  );
  assert.ok(retry);
  const detail = await f.gateway.admin.task(retry.id);
  assert.match(
    detail?.outcome?.error?.message ?? '',
    /Skipped memory batch through sequence \d+ after 2 failed attempts/u,
  );
});

test('gateway restart cancels an in-flight memory pass and backs off for 30 minutes', async (t) => {
  const passes: AgentRequest[] = [];
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const f = await fixture(
    t,
    async function* (request) {
      passes.push(request);
      yield { type: 'text.final', text: 'NO_REPLY: quiet' };
    },
    true,
    {
      beforeStart: (store) => {
        seedMemoryMessage(store, chat, 'baseline');
        store.initializeMemoryCursor(chat);
        store.setAllowlisted(chat, true);
        let throughSeq = 0;
        for (let i = 0; i < 50; i++)
          throughSeq = seedMemoryMessage(
            store,
            chat,
            `pending-${i}`,
            humanMemoryMetadata,
          ).seq;
        store.createTask({
          ...chat,
          id: 'previous-memory-run',
          purpose: 'memory',
          memoryBatch: { throughSeq, priorFailures: 0 },
          agentId: 'test',
          model: 'first',
          sourceMessageId: 'pending-49',
          status: 'running',
          createdAt: now - 60_000,
          startedAt: now - 60_000,
          finishedAt: null,
        });
      },
    },
  );
  await f.gateway.idle();
  assert.equal(f.store.getTask('previous-memory-run')?.status, 'cancelled');
  assert.deepEqual(passes, []);

  const wake = (messageId: string) =>
    f.platform.emit(
      inbound(messageId, 'New message', {
        chatKind: 'group',
        userId: 'alice',
      }),
    );
  now += 30 * 60_000 - 1;
  await wake('before-backoff');
  await f.gateway.idle();
  assert.deepEqual(passes, []);

  now += 1;
  await wake('after-backoff');
  await f.gateway.idle();
  assert.deepEqual(passes.map(memoryExcerpts), [
    Array.from({ length: 50 }, (_, index) => `pending-${index}`),
  ]);
  assert.equal(
    f.store.getChat(chat)?.memoryThroughSeq,
    f.store.getMessage(chat, 'pending-49')?.seq,
  );
});

test('memory tools skip malformed bullets and delete from files above both size limits', async (t) => {
  const forgotten = 'Forget this note';
  const kept = 'Keep this note (2026-12-01, msg keep-1)';
  const malformed = 'A line without a source tag';
  const forgottenLine = '- ' + forgotten + ' (2026-12-01, msg old-1)\n';
  const keptLine = '- ' + kept + '\n';
  const oversized = keptLine.repeat(2000);
  const views: unknown[] = [];
  const deletes: unknown[] = [];
  const contexts: AgentRequest[] = [];
  const f = await fixture(t, async function* (request) {
    contexts.push(request);
    const name = request.context.at(-1)?.message?.id;
    if (name === 'view-memory')
      views.push(
        await request.tools.find(({ name }) => name === 'memory.view')!.run({}),
      );
    else
      deletes.push(
        await request.tools
          .find(({ name }) => name === 'memory.delete')!
          .run(
            name === 'delete-bullet'
              ? { scope: 'person', match: forgotten }
              : { scope: 'person', all: true },
          ),
      );
    yield { type: 'text.final', text: 'NO_REPLY: quiet' };
  });
  const dir = join(
    dirname(f.path),
    'chats',
    adapterId,
    chat.chatId,
    'memory',
    'people',
  );
  const path = join(dir, 'owner.md');
  await mkdir(dir, { recursive: true });
  await writeFile(path, '## To sort\n' + malformed + '\n' + keptLine);
  await f.platform.emit(inbound('view-memory', 'What do you remember?'));
  await f.gateway.idle();
  assert.deepEqual(views, [{ sections: { 'To sort': [kept] } }]);
  assert.match(JSON.stringify(contexts.at(-1)?.context), /Keep this note/u);
  assert.doesNotMatch(
    JSON.stringify(contexts.at(-1)?.context),
    /A line without a source tag/u,
  );
  assert.ok(
    f.logs.some(
      ({ event, reason }) =>
        event === 'memory.malformed_bullet' && reason === 'Line 2',
    ),
  );

  assert.ok(Buffer.byteLength(oversized) > 64 * 1024);
  await writeFile(
    path,
    '## To sort\n' + forgottenLine + malformed + '\n' + oversized,
  );
  await f.platform.emit(inbound('delete-bullet', 'Forget one note'));
  await f.gateway.idle();
  assert.equal(await readFile(path, 'utf8'), '## To sort\n' + oversized);
  assert.deepEqual(deletes, [
    { path: 'memory/people/owner.md', changed: true },
  ]);

  await writeFile(path, (malformed + '\n').repeat(3500));
  await f.platform.emit(inbound('forget-all', 'Forget all of my notes'));
  await f.gateway.idle();
  await assert.rejects(readFile(path), { code: 'ENOENT' });
  assert.deepEqual(deletes.at(-1), {
    path: 'memory/people/owner.md',
    changed: true,
  });
});

test('long native user IDs use the same hashed memory file for tools and context', async (t) => {
  const userId = '長'.repeat(75);
  const file =
    '@sha256-' + createHash('sha256').update(userId).digest('hex') + '.md';
  const saved = 'Uses Traditional Chinese';
  const updated = 'Uses Taiwanese Traditional Chinese';
  const views: unknown[] = [];
  const writes: unknown[] = [];
  const contexts: AgentRequest[] = [];
  const f = await fixture(t, async function* (request) {
    contexts.push(request);
    const call = (name: string, args: unknown) =>
      request.tools.find((tool) => tool.name === 'memory.' + name)!.run(args);
    if (request.context.at(-1)?.message?.id === 'save-long-id')
      writes.push(await call('save', { scope: 'person', text: saved }));
    else if (request.context.at(-1)?.message?.id === 'edit-long-id')
      writes.push(
        await call('edit', { scope: 'person', match: saved, text: updated }),
      );
    else writes.push(await call('delete', { scope: 'person', match: updated }));
    views.push(await call('view', {}));
    yield { type: 'text.final', text: 'NO_REPLY: quiet' };
  });
  const say = (id: string, text: string) =>
    f.platform.emit(
      inbound(id, text, {
        chatKind: 'group',
        mentionsBot: true,
        userId,
        at: Date.UTC(2026, 11, 2),
      }),
    );
  await f.platform.emit(
    inbound('allow-long-id', '/allowlist add', { chatKind: 'group' }),
  );
  await say('save-long-id', 'Remember my language');
  await f.gateway.idle();
  const path = join(
    dirname(f.path),
    'chats',
    adapterId,
    chat.chatId,
    'memory',
    'people',
    file,
  );
  assert.equal(
    await readFile(path, 'utf8'),
    '## To sort\n- ' + saved + ' (2026-12-02, msg save-long-id)\n',
  );

  await say('edit-long-id', 'Correct my language');
  await f.gateway.idle();
  assert.match(
    JSON.stringify(contexts.at(-1)?.context),
    /Uses Traditional Chinese/u,
  );
  assert.equal(
    await readFile(path, 'utf8'),
    '## To sort\n- ' + updated + ' (2026-12-02, msg edit-long-id)\n',
  );

  await say('delete-long-id', 'Forget my language');
  await f.gateway.idle();
  await assert.rejects(readFile(path), { code: 'ENOENT' });
  assert.deepEqual(views, [
    { sections: { 'To sort': [saved + ' (2026-12-02, msg save-long-id)'] } },
    { sections: { 'To sort': [updated + ' (2026-12-02, msg edit-long-id)'] } },
    { sections: {} },
  ]);
  assert.deepEqual(
    writes,
    Array.from({ length: 3 }, () => ({
      path: 'memory/people/' + file,
      changed: true,
    })),
  );
});

test('turns record promised follow-ups without a schedule and unrequested schedules', async (t) => {
  const at = Date.now() + 3_600_000;
  const f = await fixture(t, async function* (request) {
    const text = request.context.findLast(
      ({ source }) => source === 'message',
    )?.content;
    if (text?.includes('tool')) {
      const tool = request.tools.find(({ name }) => name === 'schedule.create');
      assert.ok(tool);
      await tool.run({
        action: { kind: 'message', text: 'ping' },
        trigger: { kind: 'once', at },
      });
      yield { type: 'text.final', text: '好，我晚點再提醒你。' };
      return;
    }
    yield {
      type: 'text.final',
      text: text?.includes('promise') ? '我晚點再幫你查。' : '查好了。',
    };
  });
  await f.platform.emit(inbound('owner-dm', 'Register', { chatId: 'owner' }));
  await f.gateway.idle();
  for (const [id, body] of [
    ['promise', 'promise please'],
    ['plain', 'plain question'],
    ['scheduled', 'tool 明天提醒我'],
    ['unasked', 'tool please'],
  ])
    await f.platform.emit(inbound(id!, body!));
  await f.gateway.idle();
  await f.trace.flush();
  const hits = (source: string) => {
    const task = f.store
      .listChatTasks(chat)
      .find(({ sourceMessageId }) => sourceMessageId === source)!;
    return f.store
      .taskTrace(task.id)
      .filter(({ name }) =>
        ['promise.unbacked', 'schedule.unrequested'].includes(name),
      )
      .map(({ name, attrs }) => [name, attrs.phrase]);
  };
  assert.deepEqual(hits('promise'), [['promise.unbacked', '我晚點再幫你查']]);
  assert.deepEqual(hits('plain'), []);
  assert.deepEqual(hits('scheduled'), []);
  assert.deepEqual(hits('unasked'), [['schedule.unrequested', undefined]]);
});
