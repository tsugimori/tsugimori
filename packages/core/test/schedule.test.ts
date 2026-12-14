import type { ScheduleApprovalRequest } from '@tsugimori/plugin-sdk';
import type { ScheduleChange, ScheduleRecord } from '@tsugimori/storage';
import type { TestContext } from 'node:test';

import { Auth } from '@tsugimori/auth';
import { Scheduler } from '@tsugimori/scheduler';
import { SqliteStore } from '@tsugimori/storage-sqlite';
import { Ajv } from 'ajv';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { teamsMentionSyntax } from '../../../plugins/platform-teams-personal/src/text.ts';
import { telegramMentionSyntax } from '../../../plugins/platform-telegram/src/message-text.ts';
import { approvalPrompt } from '../src/approval-messages.ts';

const minute = 60_000;

test('delegated schedule resumes, retargets, and edits without delivery approval are revocable', async (t) => {
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  const chat = { adapterId: 'fake', chatId: 'room' };
  const target = { ...chat, chatId: 'other' };
  for (const ref of [chat, target]) {
    store.recordInbound(
      { ...ref, kind: 'group', title: null },
      { adapterId: ref.adapterId, userId: 'owner', display: null },
      {
        ...ref,
        direction: 'inbound',
        messageId: 'origin',
        raw: null,
        replyTo: null,
        text: 'Schedule origin',
        threadId: null,
        userId: 'owner',
      },
    );
  }
  const now = Date.now();
  const at = now + minute;
  const original: ScheduleRecord = {
    ...chat,
    action: { kind: 'message', text: 'Reminder', mentions: [] },
    address: { chatId: chat.chatId },
    createdBy: 'owner',
    deliveryApprovedBy: 'owner',
    id: 'abcdef00-0000-4000-8000-000000000000',
    mentions: [],
    missed: 'latest',
    nextDueAt: at,
    status: 'paused',
    target: { chatId: chat.chatId },
    timezone: 'UTC',
    trigger: { kind: 'interval', at, minutes: 30 },
  };
  assert.ok(store.createSchedule(original, 20));
  let grant = true;
  let requested = 0;
  const scheduler = new Scheduler({
    attachedAdapters: () => [],
    approve: async (_task, request, change) => {
      requested++;
      assert.deepEqual(request.target, target);
      assert.equal(request.reuseGrant, false);
      assert.ok(request.reasons.includes('crossChat'));
      assert.equal(change.operatorApproval, false);
      assert.equal(change.schedule.deliveryApprovedBy, null);
      assert.equal(change.schedule.operatorMutation?.editedBy, 'operator');
      return undefined;
    },
    operatorGrant: (_chat, userId, id) =>
      grant && userId === 'operator' && (id === undefined || id === 'grant')
        ? 'grant'
        : undefined,
    canSchedule: () => true,
    deliver: async () => assert.fail('Unexpected schedule run'),
    logError: (event) => assert.fail(event),
    mentionSyntax: () => telegramMentionSyntax,
    model: () => 'test',
    now: () => now,
    isOwner: ({ userId }) => userId === 'owner',
    primaryOwner: () => 'owner',
    settings: () => ({ timezone: 'UTC' }),
    store,
  });
  const tools = new Map(scheduler.tools().map((tool) => [tool.name, tool]));
  const task = {
    chat,
    principal: { adapterId: chat.adapterId, userId: 'operator' },
    taskId: 'task',
    signal: t.signal,
  };
  const { id, action } = original;
  const resume = tools.get('schedule.pause')!;
  const update = tools.get('schedule.update')!;
  await resume.run({ id, paused: false }, task);
  assert.equal(store.getSchedule(id)?.operatorMutation?.resumedBy, 'operator');
  assert.equal(store.getSchedule(id)?.deliveryApprovedBy, 'owner');
  grant = false;
  scheduler.revokeOperatorAuthority();
  assert.deepEqual(store.getSchedule(id), original);

  await resume.run(
    { id, paused: false },
    {
      ...task,
      principal: { ...task.principal, userId: 'owner' },
    },
  );
  grant = true;
  await assert.rejects(
    update.run(
      {
        id,
        action,
        trigger: { kind: 'once', at },
        targetChatId: target.chatId,
      },
      task,
    ),
    /The schedule could not be saved/,
  );
  assert.equal(requested, 1);
  assert.deepEqual(store.getSchedule(id), { ...original, status: 'active' });

  await update.run(
    {
      id,
      action: { kind: 'message', text: 'Edited reminder' },
      trigger: { kind: 'once', at },
    },
    task,
  );
  assert.equal(requested, 1);
  assert.equal(store.getSchedule(id)?.deliveryApprovedBy, null);
  assert.equal(store.getSchedule(id)?.operatorMutation?.editedBy, 'operator');
  grant = false;
  scheduler.revokeOperatorAuthority();
  assert.equal(store.getSchedule(id)?.status, 'paused');
  assert.equal(store.getSchedule(id)?.operatorDeliveryApproval, 'revoked');
  grant = true;
  await assert.rejects(
    resume.run({ id, paused: false }, task),
    /Update the schedule before resuming delivery/,
  );
});

function delegatedSchedules(t: TestContext) {
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  const chat = { adapterId: 'fake', chatId: 'room' };
  const other = { ...chat, chatId: 'other' };
  const now = Date.now();
  const at = now + minute;
  for (const ref of [chat, other]) {
    const room = ref === chat;
    const userId = room ? 'owner' : 'private-user';
    store.recordInbound(
      { ...ref, kind: room ? 'group' : 'dm', title: null },
      {
        adapterId: ref.adapterId,
        userId,
        display: room ? null : 'Private Recipient',
      },
      {
        ...ref,
        direction: 'inbound',
        messageId: 'origin',
        raw: null,
        replyTo: null,
        text: 'Origin',
        threadId: null,
        userId,
      },
    );
  }
  const original: ScheduleRecord = {
    ...chat,
    id: 'abcdef00-0000-4000-8000-000000000000',
    status: 'active',
    action: {
      kind: 'message',
      text: 'Private Recipient reminder',
      mentions: [],
    },
    address: { chatId: chat.chatId },
    target: { chatId: chat.chatId },
    createdBy: 'operator',
    deliveryApprovedBy: 'owner',
    mentions: [],
    missed: 'latest',
    nextDueAt: at,
    timezone: 'UTC',
    trigger: { kind: 'interval', at, minutes: 30 },
  };
  const requests: ScheduleApprovalRequest[] = [];
  const changes: ScheduleChange[] = [];
  let grant = true;
  let locale: 'en' | 'zh-TW' = 'en';
  const scheduler = new Scheduler({
    attachedAdapters: () => [],
    approve: async (_task, request, change) => {
      requests.push(request);
      changes.push(change);
      return undefined;
    },
    operatorGrant: (chat, userId, id) =>
      grant &&
      chat.chatId === 'room' &&
      userId === 'operator' &&
      (id === undefined || id === 'local')
        ? 'local'
        : undefined,
    canSchedule: () => true,
    deliver: async () => assert.fail('Unexpected schedule run'),
    logError: (event) => assert.fail(event),
    mentionSyntax: () => telegramMentionSyntax,
    model: () => 'test',
    now: () => now,
    isOwner: ({ userId }) => userId === 'owner',
    primaryOwner: () => 'owner',
    settings: () => ({ locale, timezone: 'UTC' }),
    store,
    supportsApprovalButtons: () => true,
  });
  const tools = new Map(scheduler.tools().map((tool) => [tool.name, tool]));
  const task = {
    chat,
    principal: { adapterId: chat.adapterId, userId: 'operator' },
    taskId: 'task',
    signal: t.signal,
  };
  return {
    changes,
    original,
    other,
    requests,
    revokeGrant: () => {
      grant = false;
      scheduler.revokeOperatorAuthority();
    },
    scheduler,
    setLocale: (value: typeof locale) => (locale = value),
    store,
    task,
    tools,
  };
}

test('creator edits preserve the authority behind delegated schedule changes', async (t) => {
  for (const operation of ['resume', 'edit', 'pause'] as const) {
    await t.test(operation, async (t) => {
      const { original, requests, revokeGrant, store, task, tools } =
        delegatedSchedules(t);
      const schedule: ScheduleRecord = {
        ...original,
        createdBy: 'member',
        status: operation === 'resume' ? 'paused' : 'active',
      };
      assert.ok(store.createSchedule(schedule, 20));
      const { id } = schedule;
      const member = {
        ...task,
        principal: { ...task.principal, userId: 'member' },
      };
      const pause = tools.get('schedule.pause')!;
      const update = tools.get('schedule.update')!;
      const trigger =
        operation === 'edit'
          ? { kind: 'once', at: schedule.nextDueAt }
          : schedule.trigger;
      if (operation === 'edit') {
        await update.run(
          { id, trigger, action: { kind: 'agent', prompt: 'Operator prompt' } },
          task,
        );
      } else {
        await pause.run({ id, paused: operation === 'pause' }, task);
      }
      const action =
        operation === 'edit'
          ? { kind: 'agent', prompt: 'Creator prompt' }
          : { kind: 'message', text: 'Creator reminder' };
      await update.run({ id, trigger, action }, member);
      assert.deepEqual(requests, []);
      const edited = store.getSchedule(id);
      assert.equal(edited?.status, operation === 'pause' ? 'paused' : 'active');
      if (operation === 'resume') {
        assert.equal(edited?.deliveryApprovedBy, 'owner');
        assert.equal(edited.operatorMutation?.resumeGrant, 'local');
      } else if (operation === 'edit') {
        assert.equal(edited?.operatorMutation?.editedBy, undefined);
      } else {
        await pause.run({ id, paused: false }, member);
      }
      revokeGrant();
      const revoked = store.getSchedule(id);
      assert.equal(
        revoked?.status,
        operation === 'pause' ? 'active' : 'paused',
      );
      if (operation === 'resume') {
        assert.equal(revoked?.deliveryApprovedBy, 'owner');
        await pause.run({ id, paused: false }, member);
        assert.equal(store.getSchedule(id)?.status, 'active');
      } else if (operation === 'edit') {
        assert.equal(revoked?.operatorDeliveryApproval, 'revoked');
      }
    });
  }
});

test('creator edits reuse recurring approval after the owner approves an operator edit', async (t) => {
  const { original, other, requests, revokeGrant, store, task, tools } =
    delegatedSchedules(t);
  for (const [index, target] of [task.chat, other].entries()) {
    const schedule: ScheduleRecord = {
      ...original,
      id: `${index}${original.id.slice(1)}`,
      createdBy: 'member',
      operatorMutation: { editedBy: 'operator', editApprovedByOwner: true },
      target: { chatId: target.chatId },
    };
    assert.ok(store.createSchedule(schedule, 20));
    const action = { kind: 'message', text: 'Creator reminder' };
    await tools.get('schedule.update')!.run(
      {
        id: schedule.id,
        targetChatId: target.chatId,
        action,
        trigger: schedule.trigger,
      },
      { ...task, principal: { ...task.principal, userId: 'member' } },
    );
    const edited = store.getSchedule(schedule.id);
    assert.equal(edited?.deliveryApprovedBy, 'owner');
    assert.deepEqual(edited?.target, schedule.target);
    assert.deepEqual(edited?.action, { ...action, mentions: [] });
  }
  assert.deepEqual(requests, []);
  revokeGrant();
  assert.deepEqual(
    store.listSchedules(task.chat).map(({ status }) => status),
    ['active', 'active'],
  );
});

test('operators cannot mutate existing deliveries in another chat', async (t) => {
  const { changes, original, other, requests, store, task, tools } =
    delegatedSchedules(t);
  const schedule = {
    ...original,
    createdBy: 'member',
    target: { chatId: other.chatId },
  };
  assert.ok(store.createSchedule(schedule, 20));
  const id = schedule.id.slice(0, 6);
  const run = (
    name: string,
    args: Record<string, unknown>,
    userId = 'operator',
  ) =>
    tools
      .get('schedule.' + name)!
      .run(
        { id, ...args },
        { ...task, principal: { ...task.principal, userId } },
      );
  const edit = {
    action: { kind: 'message', text: 'Replacement' },
    trigger: { kind: 'once', at: schedule.nextDueAt },
  };
  for (const [tool, args] of [
    ['update', { ...edit, targetChatId: other.chatId }],
    ['update', edit],
    ['update', { ...edit, targetChatId: 'unknown' }],
    ['pause', {}],
    ['pause', { paused: false }],
    ['cancel', {}],
  ] as const)
    await assert.rejects(async () => run(tool, args), {
      message: 'Managing delivery in another chat requires the owner',
    });
  assert.deepEqual(requests, []);
  assert.deepEqual(store.getSchedule(schedule.id), schedule);

  await run('pause', {}, 'member');
  assert.equal(store.getSchedule(schedule.id)?.status, 'paused');
  // The owner could approve this card, so their own edit applies directly.
  await run('update', { ...edit, trigger: schedule.trigger }, 'owner');
  assert.deepEqual(requests, []);
  assert.deepEqual(changes, []);
  assert.equal(store.getSchedule(schedule.id)?.deliveryApprovedBy, 'owner');
  await run('update', edit, 'owner');
  assert.deepEqual(store.getSchedule(schedule.id)?.target, original.target);
});

test('schedule lists and approval cards show mention names only in the viewing chat or the owner DM', async (t) => {
  const { original, other, requests, setLocale, store, task, tools } =
    delegatedSchedules(t);
  const { chat } = task;
  const ownerDm = { ...chat, chatId: 'owner' };
  const privateUserId = '2378019945';
  for (const [ref, userId, display] of [
    [chat, '17', 'Local Sender'],
    [other, privateUserId, 'Private Sender'],
    [ownerDm, 'owner', 'Owner'],
  ] as const)
    store.recordInbound(
      { ...ref, kind: ref === chat ? 'group' : 'dm', title: null },
      { adapterId: ref.adapterId, display, userId },
      {
        ...ref,
        direction: 'inbound',
        messageId: 'observed-user',
        raw: null,
        replyTo: null,
        text: 'Hello',
        threadId: null,
        userId,
      },
    );
  const text = `Remind [Local Sender](tg://user?id=17) and [Private Sender](tg://user?id=${privateUserId})`;
  const action = { kind: 'message', text };
  const mentions = ['17', privateUserId];
  const { id, nextDueAt: dueAt, trigger } = original;
  assert.ok(
    store.createSchedule(
      { ...original, action: { kind: 'message', text }, mentions },
      20,
    ),
  );
  await assert.rejects(
    async () =>
      tools.get('schedule.update')!.run(
        {
          id,
          action,
          mentions,
          trigger,
          needsApproval: true,
          reason: `Notify user ID ${privateUserId}.`,
        },
        task,
      ),
    /The schedule could not be saved/,
  );
  const [schedule] = requests;
  assert.ok(schedule);
  const card = (chatId: string, locale: 'en' | 'zh-TW' = 'en') =>
    approvalPrompt({
      chat,
      mentionSyntax: telegramMentionSyntax,
      locale,
      now: dueAt!,
      ownerId: 'owner',
      request: {
        action: 'schedule.update',
        resource: { type: 'schedule', id, deliveryKey: schedule.deliveryKey },
      },
      schedule: { ...schedule, address: { chatId } },
      store,
      useButtons: true,
      workspace: '/workspace',
    });
  for (const [locale, placeholder] of [
    ['en', 'a user'],
    ['zh-TW', '某位使用者'],
  ] as const) {
    setLocale(locale);
    const listed = (await tools.get('schedule.list')!.run({}, task)) as {
      summary: string;
    };
    const prompt = card(chat.chatId, locale);
    for (const output of [listed.summary, prompt.text]) {
      assert.ok(
        output.includes(`Remind Local Sender and ${placeholder}`),
        output,
      );
      assert.doesNotMatch(output, /Private Sender|tg:\/\//);
      assert.ok(!output.includes(privateUserId), output);
    }
    const mentionEntities = prompt.entities.filter(
      (entity) => 'userId' in entity && entity.type === 'mention',
    );
    assert.deepEqual(
      mentionEntities.map(({ userId }) => userId),
      ['17'],
    );
    const entity = mentionEntities[0]!;
    assert.equal(
      prompt.text.slice(entity.offset, entity.offset + entity.length),
      '＠Local Sender',
    );
    assert.ok(prompt.pre);
    assert.equal(
      prompt.text.slice(
        prompt.pre.offset,
        prompt.pre.offset + prompt.pre.length,
      ),
      `Remind Local Sender and ${placeholder}`,
    );
  }
  const privateCard = card(other.chatId);
  assert.match(privateCard.text, /Remind a user and Private Sender/);
  assert.doesNotMatch(privateCard.text, /Local Sender/);
  assert.match(
    card(ownerDm.chatId).text,
    /Remind Local Sender and Private Sender/,
  );
});

test('members keep recurring cross-chat reminder approval for edits in the approved scope', async (t) => {
  const { original, other, requests, store, task, tools } =
    delegatedSchedules(t);
  const schedule = {
    ...original,
    createdBy: 'member',
    target: { chatId: other.chatId },
  };
  assert.ok(store.createSchedule(schedule, 20));
  const trigger = {
    kind: 'interval' as const,
    at: schedule.nextDueAt!,
    minutes: 45,
  };
  const action = { kind: 'message', text: 'Changed reminder' };
  const input = {
    id: schedule.id,
    targetChatId: other.chatId,
    action,
    trigger,
  };
  const update = (args: Record<string, unknown>) =>
    tools
      .get('schedule.update')!
      .run(
        { ...input, ...args },
        { ...task, principal: { ...task.principal, userId: 'member' } },
      );
  await update({});
  assert.equal(requests.length, 0);
  const saved = store.getSchedule(schedule.id);
  assert.equal(saved?.deliveryApprovedBy, 'owner');
  assert.deepEqual(saved?.target, schedule.target);
  assert.deepEqual(saved?.trigger, trigger);
  assert.deepEqual(saved?.action, { ...action, mentions: [] });
  for (const [args, reasons] of [
    [{ mentions: ['19'] }, ['crossChat', 'delivery']],
    [{ targetChatId: 'unknown' }, ['crossChat', 'delivery']],
    [
      { trigger: { ...trigger, minutes: 1 } },
      ['frequency', 'crossChat', 'delivery'],
    ],
  ] as const) {
    await assert.rejects(
      async () => update(args),
      /The schedule could not be saved/,
    );
    assert.deepEqual(requests.at(-1)?.reasons, reasons);
    assert.equal(requests.at(-1)?.reuseGrant, false);
    assert.deepEqual(store.getSchedule(schedule.id), saved);
  }
  const agent: ScheduleRecord = {
    ...schedule,
    action: { kind: 'agent', model: 'test', prompt: 'Original instructions' },
    target: original.target,
  };
  assert.ok(store.updateSchedule(agent, saved!, 20));
  for (const timing of [trigger, { kind: 'once', at: trigger.at }]) {
    await assert.rejects(
      async () =>
        update({
          action: { ...agent.action, prompt: 'New instructions' },
          targetChatId: task.chat.chatId,
          trigger: timing,
        }),
      /The schedule could not be saved/,
    );
    assert.equal(requests.at(-1)?.reuseGrant, false);
  }
  assert.deepEqual(store.getSchedule(schedule.id), agent);
});

test('an operator editing their own recurring reminder applies it under their own grant', async (t) => {
  const { original, requests, store, task, tools } = delegatedSchedules(t);
  assert.ok(store.createSchedule(original, 20));
  const update = (needsApproval?: boolean) =>
    tools.get('schedule.update')!.run(
      {
        id: original.id,
        action: { ...original.action, text: 'Changed reminder' },
        trigger: original.trigger,
        ...(needsApproval && { needsApproval, reason: 'Check the wording' }),
      },
      task,
    );
  // An agent-requested review still needs a card, and the owner decides it.
  await assert.rejects(update(true), /The schedule could not be saved/);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.approverId, undefined);
  assert.deepEqual(store.getSchedule(original.id), original);
  await update();
  assert.equal(requests.length, 1);
  const saved = store.getSchedule(original.id);
  assert.deepEqual(saved?.action, {
    ...original.action,
    text: 'Changed reminder',
  });
  assert.equal(saved?.deliveryApprovedBy, 'operator');
  assert.equal(saved?.operatorDeliveryApproval, 'approved');
  assert.equal(saved?.operatorMutation?.deliveryGrant, 'local');
});

test('operator schedule listing redacts destinations outside the current chat', async (t) => {
  const { original, other, store, task, tools } = delegatedSchedules(t);
  assert.ok(
    store.createSchedule(
      { ...original, createdBy: 'owner', target: { chatId: other.chatId } },
      20,
    ),
  );
  const list = tools.get('schedule.list')!;
  const operator = await list.run({}, task);
  assert.match(
    String((operator as { summary: string }).summary),
    /#abcdef.*Another chat/,
  );
  assert.doesNotMatch(
    String((operator as { summary: string }).summary),
    /Private Recipient/,
  );
  const owner = await list.run(
    {},
    { ...task, principal: { ...task.principal, userId: 'owner' } },
  );
  assert.match(
    String((owner as { summary: string }).summary),
    /Private Recipient/,
  );
});

test('schedule listing and lookup only revoke authority in the requesting chat', async (t) => {
  const { original, other, scheduler, store, task, tools } =
    delegatedSchedules(t);
  const foreign: ScheduleRecord = {
    ...original,
    ...other,
    address: { chatId: other.chatId },
    target: { chatId: other.chatId },
    deliveryApprovedBy: 'operator',
    operatorDeliveryApproval: 'approved',
    operatorMutation: { deliveryGrant: 'revoked-in-other' },
  };
  assert.ok(store.createSchedule(foreign, 20));
  await tools.get('schedule.list')!.run({}, task);
  assert.deepEqual(store.getSchedule(foreign.id), foreign);
  await assert.rejects(
    async () => tools.get('schedule.cancel')!.run({ id: foreign.id }, task),
    /unavailable/,
  );
  assert.deepEqual(store.getSchedule(foreign.id), foreign);
  scheduler.tick();
  assert.equal(store.getSchedule(foreign.id)?.status, 'paused');
});

test('approval reasons deduplicate program text and retain the generic fallback', (t) => {
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  const chat = { adapterId: 'fake', chatId: 'room' };
  const prompt = (reasons: ('agent' | 'delivery')[], agentReason?: string) =>
    approvalPrompt({
      chat,
      mentionSyntax: telegramMentionSyntax,
      locale: 'zh-TW',
      request: {
        action: 'schedule.create',
        resource: { type: 'chat', ...chat },
      },
      schedule: {
        address: chat,
        agentReason,
        content: '提醒',
        deliveryKey: 'delivery',
        dueAt: 60_000,
        id: 'schedule',
        kind: 'message',
        operation: 'create',
        reasons,
        recipients: [{ userId: '42', name: '小林' }],
        reuseGrant: false,
        target: chat,
        timezone: 'UTC',
      },
      store,
      useButtons: true,
      workspace: '/workspace',
    })
      .text.split('\n')
      .filter((line) => line.startsWith('原因：'));
  assert.deepEqual(prompt(['agent', 'delivery'], '會提及特定的人。'), [
    '原因：會提及特定的人',
  ]);
  assert.deepEqual(prompt(['agent'], '  '), ['原因：代理程式要求主人審核。']);
  assert.deepEqual(prompt(['agent'], '需要使用大量資源。'), [
    '原因：需要使用大量資源。',
  ]);
});

test('a recurring group approval identifies the delivery and lack of mentions in both locales', (t) => {
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  const chat = { adapterId: 'fake', chatId: 'room' };
  const now = Date.UTC(2026, 10, 26, 11, 45);
  const dueAt = Date.UTC(2026, 10, 26, 12);
  const until = Date.UTC(2026, 10, 26, 23);
  for (const [locale, mentions, reason, interval, cron] of [
    [
      'zh-TW',
      '對象：不提及任何人',
      '原因：會定時在群組發訊息',
      '時間：今天 12:00 起，每小時',
      '時間：今天 12:00 起，每天 12:00–23:00 每小時整點，到今天 23:00 為止',
    ],
    [
      'en',
      'Mentions: none',
      'Reason: This will send recurring messages to the group.',
      'When: from today 12:00, hourly',
      'When: from today 12:00, hourly 12:00–23:00 daily, until today 23:00',
    ],
  ] as const) {
    for (const [repeat, expected] of [
      [{ minutes: 60 }, interval],
      [{ cron: '0 12-23 * * *' }, cron],
    ] as const) {
      const prompt = approvalPrompt({
        chat,
        mentionSyntax: telegramMentionSyntax,
        locale,
        now,
        request: {
          action: 'schedule.create',
          resource: { type: 'chat', ...chat },
        },
        schedule: {
          address: chat,
          content: '提醒',
          deliveryKey: 'delivery',
          dueAt,
          id: 'schedule',
          kind: 'message',
          operation: 'create',
          reasons: ['delivery'],
          recipients: [],
          repeat,
          reuseGrant: false,
          target: chat,
          timezone: 'UTC',
          until: 'cron' in repeat ? until : undefined,
        },
        store,
        useButtons: false,
        workspace: '/workspace',
      });
      const lines = prompt.text.split('\n');
      assert.ok(lines.includes(mentions));
      assert.ok(lines.includes(reason));
      assert.ok(lines.includes(expected), prompt.text);
      assert.deepEqual(prompt.entities, [
        { type: 'pre', offset: prompt.text.length - 2, length: 2 },
      ]);
      assert.ok(prompt.text.endsWith('\n提醒'));
    }
  }
});

function selfDeliveryScheduler(t: TestContext, now: () => number) {
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  const chat = { adapterId: 'fake', chatId: 'owner' };
  const principal = { adapterId: chat.adapterId, userId: 'owner' };
  store.recordInbound(
    { ...chat, kind: 'dm', title: 'Owner' },
    { ...principal, display: 'Owner' },
    {
      ...chat,
      direction: 'inbound',
      messageId: 'request',
      raw: null,
      replyTo: null,
      text: 'Schedule this',
      threadId: null,
      userId: principal.userId,
    },
  );
  const delivered: number[] = [];
  const scheduler = new Scheduler({
    attachedAdapters: () => ['fake'],
    approve: async () => assert.fail('Self-delivery needs no approval'),
    canSchedule: () => true,
    deliver: async (_schedule, run) => {
      delivered.push(run.dueAt);
      return 'sent';
    },
    logError: (event) => assert.fail(event),
    mentionSyntax: () => telegramMentionSyntax,
    model: () => 'test',
    now,
    isOwner: ({ userId }) => userId === principal.userId,
    primaryOwner: () => principal.userId,
    settings: () => ({ timezone: 'UTC' }),
    store,
  });
  const task = { chat, principal, taskId: 'task', signal: t.signal };
  const tools = new Map(scheduler.tools().map((tool) => [tool.name, tool]));
  return { chat, delivered, scheduler, store, task, tools };
}

test('past interval starts advance to the next aligned occurrence without replay', async (t) => {
  let now = Date.UTC(2026, 10, 26, 10);
  const { chat, delivered, scheduler, store, task, tools } =
    selfDeliveryScheduler(t, () => now);
  const create = tools.get('schedule.create')!;
  const at = now - 47 * minute;
  const firstDueAt = at + 60 * minute;
  const until = firstDueAt + 30 * minute;
  const input = {
    action: { kind: 'message', text: 'Reminder' },
    trigger: { kind: 'interval', at, minutes: 30, until },
  };
  await assert.rejects(
    create.run(
      { ...input, trigger: { ...input.trigger, until: firstDueAt - 1 } },
      task,
    ),
    /Schedule must have a future occurrence/,
  );
  await create.run(input, task);
  const [schedule] = store.listSchedules(chat);
  assert.ok(schedule);
  assert.deepEqual(schedule.trigger, input.trigger);
  assert.equal(schedule.nextDueAt, firstDueAt);

  scheduler.start();
  t.after(() => scheduler.stop());
  now = firstDueAt - 1;
  scheduler.tick();
  await scheduler.idle();
  assert.deepEqual(delivered, []);
  now = firstDueAt;
  scheduler.tick();
  await scheduler.idle();
  assert.deepEqual(delivered, [firstDueAt]);
  assert.equal(store.getSchedule(schedule.id)?.nextDueAt, until);

  const exact = { ...input.trigger, at: now - 30 * minute };
  await create.run({ ...input, trigger: exact }, task);
  const newSchedule = store
    .listSchedules(chat)
    .find(({ id }) => id !== schedule.id);
  assert.equal(newSchedule?.nextDueAt, until);
});

test('one-time schedules reject past or current times and report the scheduler clock', async (t) => {
  const now = Date.UTC(2026, 10, 26, 10, 0, 15);
  const { chat, store, task, tools } = selfDeliveryScheduler(t, () => now);
  const create = tools.get('schedule.create')!;
  const createOnce = (at: number) =>
    create.run(
      {
        action: { kind: 'message', text: 'Reminder' },
        trigger: { kind: 'once', at },
      },
      task,
    );
  for (const at of [now - minute, now]) {
    await assert.rejects(createOnce(at), (error: Error) => {
      assert.match(error.message, /one-time schedule.*in the past/);
      assert.ok(
        error.message.includes(
          `Current time is ${new Date(now).toISOString()} (${now} Unix milliseconds)`,
        ),
      );
      return true;
    });
  }
  assert.equal(store.listSchedules(chat).length, 0);
  await createOnce(now + 1);
  assert.equal(store.listSchedules(chat)[0]?.nextDueAt, now + 1);
});

test('cron tools accept a delayed start and the scheduler delivers only eligible occurrences', async (t) => {
  let now = Date.UTC(2026, 10, 26, 10);
  const noon = Date.UTC(2026, 10, 26, 12);
  const from = noon + 30 * minute;
  const firstDueAt = noon + 60 * minute;
  const until = noon + 120 * minute;
  const { chat, delivered, scheduler, store, task, tools } =
    selfDeliveryScheduler(t, () => now);
  const create = tools.get('schedule.create')!;
  const update = tools.get('schedule.update')!;
  const list = tools.get('schedule.list')!;
  const input = {
    action: { kind: 'message', text: 'Reminder' },
    trigger: { kind: 'cron', expr: '0 * * * *', from, until },
  };
  const ajv = new Ajv();
  assert.ok(ajv.compile(create.schema)(input));
  await assert.rejects(
    create.run({ ...input, trigger: { ...input.trigger, until: from } }, task),
    /Cron from must be earlier than until/,
  );
  const result = await create.run(input, task);
  const [schedule] = store.listSchedules(chat);
  assert.ok(schedule);
  const id = schedule.id.slice(0, 6);
  assert.deepEqual(result, {
    ok: true,
    ref: id,
    status: 'scheduled',
    summary:
      'from today 13:00, hourly at :00, until today 14:00 in Owner, remind Owner: Reminder',
  });
  assert.ok(ajv.compile(update.schema)({ ...input, id }));
  await assert.rejects(
    update.run(
      { ...input, id, trigger: { ...input.trigger, from: until + 1 } },
      task,
    ),
    /Cron from must be earlier than until/,
  );
  assert.equal(schedule.nextDueAt, firstDueAt);
  assert.deepEqual(schedule.trigger, { ...input.trigger, firstDueAt });

  scheduler.start();
  t.after(() => scheduler.stop());
  for (const time of [noon, from, firstDueAt - 1]) {
    now = time;
    scheduler.tick();
    await scheduler.idle();
    assert.deepEqual(delivered, []);
  }
  now = firstDueAt;
  scheduler.tick();
  await scheduler.idle();
  assert.deepEqual(delivered, [firstDueAt]);
  assert.equal(store.getSchedule(schedule.id)?.nextDueAt, until);
  assert.deepEqual(await list.run({}, task), {
    ok: true,
    summary: `#${id} from today 13:00, hourly at :00, until today 14:00 · next due today 14:00 Owner Reminder`,
  });
  now = until;
  scheduler.tick();
  await scheduler.idle();
  assert.deepEqual(delivered, [firstDueAt, until]);
  assert.equal(store.getSchedule(schedule.id)?.status, 'done');
});

test('a restarted scheduler claims only the latest missed fire and preserves its next due time', async (t) => {
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  const at = 10 * minute;
  let now = at + 3 * minute + 100;
  const schedule: ScheduleRecord = {
    adapterId: 'fake',
    chatId: 'room',
    address: { chatId: 'room' },
    target: { chatId: 'room' },
    action: { kind: 'message', text: 'Reminder' },
    trigger: { kind: 'interval', minutes: 1, at },
    timezone: 'UTC',
    createdBy: 'owner',
    deliveryApprovedBy: 'owner',
    id: 'id',
    mentions: [],
    status: 'active',
    missed: 'latest',
    nextDueAt: at,
  };
  assert.equal(store.createSchedule(schedule, 5), true);
  const delivered: { delayed: boolean; dueAt: number }[] = [];
  function scheduler() {
    const service = new Scheduler({
      attachedAdapters: () => ['fake'],
      approve: async () => undefined,
      canSchedule: () => true,
      deliver: async (_schedule, run, delayed) => {
        delivered.push({ dueAt: run.dueAt, delayed });
        return 'sent';
      },
      logError: (event) => assert.fail(event),
      mentionSyntax: () => telegramMentionSyntax,
      model: () => 'test',
      now: () => now,
      isOwner: ({ userId }) => userId === 'owner',
      primaryOwner: () => 'owner',
      settings: () => ({ timezone: 'UTC' }),
      store,
    });
    service.start();
    t.after(() => service.stop());
    return service;
  }

  const first = scheduler();
  await first.idle();
  first.stop();
  assert.deepEqual(delivered, [{ dueAt: at + 3 * minute, delayed: true }]);
  const second = scheduler();
  await second.idle();
  assert.equal(delivered.length, 1);
  assert.equal(store.getSchedule(schedule.id)?.nextDueAt, at + 4 * minute);
  now = at + 4 * minute + 100;
  second.tick();
  await second.idle();
  assert.deepEqual(delivered.at(-1), {
    dueAt: at + 4 * minute,
    delayed: false,
  });
});

test('one-time group delivery checks native IDs, user links, and usernames independently', async (t) => {
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  const chat = { adapterId: 'fake', chatId: 'room' };
  const principal = { adapterId: 'fake', userId: '10' };
  store.recordInbound(
    { ...chat, kind: 'group', title: 'Room' },
    { ...principal, display: 'Sender' },
    {
      ...chat,
      direction: 'inbound',
      messageId: 'request',
      raw: null,
      replyTo: null,
      text: 'Schedule this',
      threadId: null,
      userId: principal.userId,
    },
  );
  const reasons: (readonly string[])[] = [];
  const scheduler = new Scheduler({
    attachedAdapters: () => ['fake'],
    approve: async (_task, request) => {
      reasons.push(request.reasons);
      return undefined;
    },
    canSchedule: () => true,
    deliver: async () => 'sent',
    logError: (event) => assert.fail(event),
    mentionSyntax: () => telegramMentionSyntax,
    model: () => 'test',
    now: () => 0,
    isOwner: ({ userId }) => userId === 'owner',
    primaryOwner: () => 'owner',
    settings: () => ({ timezone: 'UTC' }),
    store,
  });
  const create = scheduler
    .tools()
    .find(({ name }) => name === 'schedule.create');
  assert.ok(create);
  const task = { chat, principal, taskId: 'task', signal: t.signal };
  for (const { text, mentions } of [
    { text: 'Reminder', mentions: ['20'] },
    { text: '[Reader](tg://user?id=20), reminder' },
    { text: '@some_user, reminder' },
  ]) {
    await assert.rejects(
      create.run(
        {
          action: { kind: 'message', text },
          mentions,
          trigger: { kind: 'once', at: 60_000 },
        },
        task,
      ),
      /The schedule could not be saved/,
    );
  }
  assert.deepEqual(reasons, [['delivery'], ['delivery'], ['delivery']]);
  assert.equal(store.listSchedules(chat).length, 0);
  await create.run(
    {
      action: { kind: 'message', text: 'Group reminder' },
      trigger: { kind: 'once', at: 60_000 },
    },
    task,
  );
  assert.equal(store.listSchedules(chat).length, 1);
  // The owner's own request would come back to them, so it skips the card.
  await create.run(
    {
      action: { kind: 'message', text: 'Reminder' },
      mentions: ['20'],
      trigger: { kind: 'once', at: 60_000 },
    },
    { ...task, principal: { ...principal, userId: 'owner' } },
  );
  assert.equal(reasons.length, 3);
  assert.equal(store.listSchedules(chat).length, 2);
});

test('a reminder places mention links only in the syntax of its own platform', async (t) => {
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  const telegramChat = { adapterId: 'telegram', chatId: 'room' };
  const teamsChat = { adapterId: 'teams', chatId: 'room' };
  for (const chat of [telegramChat, teamsChat])
    store.recordInbound(
      { ...chat, kind: 'group', title: 'Room' },
      { adapterId: chat.adapterId, userId: 'owner', display: 'Owner' },
      {
        ...chat,
        direction: 'inbound',
        messageId: 'request',
        raw: null,
        replyTo: null,
        text: 'Schedule this',
        threadId: null,
        userId: 'owner',
      },
    );
  const scheduler = new Scheduler({
    attachedAdapters: () => [],
    approve: async () => assert.fail('The owner needs no approval'),
    canSchedule: () => true,
    deliver: async () => 'sent',
    logError: (event) => assert.fail(event),
    mentionSyntax: (id) =>
      id === 'telegram' ? telegramMentionSyntax : teamsMentionSyntax,
    model: () => 'test',
    now: () => 0,
    isOwner: ({ userId }) => userId === 'owner',
    primaryOwner: () => 'owner',
    settings: () => ({ timezone: 'UTC' }),
    store,
  });
  const create = scheduler
    .tools()
    .find(({ name }) => name === 'schedule.create')!;
  const text =
    'Ping [Ann](teams://user?id=8:live:ann) and [Bo](tg://user?id=42)';
  for (const chat of [telegramChat, teamsChat])
    await create.run(
      {
        action: { kind: 'message', text },
        trigger: { kind: 'once', at: 60_000 },
      },
      {
        chat,
        principal: { adapterId: chat.adapterId, userId: 'owner' },
        taskId: 'task',
        signal: t.signal,
      },
    );
  const [onTelegram] = store.listSchedules(telegramChat);
  const [onTeams] = store.listSchedules(teamsChat);
  // A Teams link on Telegram stays text, so delivery never needs a Teams user ID.
  assert.deepEqual(onTelegram?.mentions, ['42']);
  assert.equal(
    onTelegram?.action.kind === 'message' && onTelegram.action.text,
    'Ping [Ann](teams://user?id=8:live:ann) and Bo',
  );
  assert.deepEqual(onTeams?.mentions, ['8:live:ann']);
  assert.equal(
    onTeams?.action.kind === 'message' && onTeams.action.text,
    'Ping Ann and [Bo](tg://user?id=42)',
  );
});

test('schedule summaries and short references use the current chat, locale, and permissions', async (t) => {
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  const chat = { adapterId: 'fake', chatId: 'room' };
  const principal = { adapterId: 'fake', userId: '10' };
  const now = Date.parse('2026-11-26T07:42:00+08:00');
  store.recordInbound(
    { ...chat, kind: 'group', title: 'Development' },
    { ...principal, display: 'Sender' },
    {
      ...chat,
      direction: 'inbound',
      messageId: 'request',
      raw: null,
      replyTo: null,
      text: 'Schedule this',
      threadId: null,
      userId: principal.userId,
    },
  );
  store.recordInbound(
    { ...chat, kind: 'group', title: 'Development' },
    { ...principal, userId: '20', display: '月光' },
    {
      ...chat,
      direction: 'inbound',
      messageId: 'recipient',
      raw: null,
      replyTo: null,
      text: 'Hello',
      threadId: null,
      userId: '20',
    },
  );
  let locale: 'en' | 'zh-TW' = 'zh-TW';
  const auth = new Auth({ store, now: () => now });
  store.createTask({
    ...chat,
    id: 'task',
    sourceMessageId: 'request',
    status: 'running',
    agentId: 'test',
    model: 'test',
    createdAt: now,
    startedAt: now,
    finishedAt: null,
  });
  let waitForDecision = false;
  const withdrawn: string[] = [];
  const scheduler = new Scheduler({
    attachedAdapters: () => ['fake'],
    withdrawApproval: async (id) => {
      withdrawn.push(id);
    },
    approve: async (task, request, change) => {
      if (!waitForDecision) return { approvedBy: '20' };
      auth.createApproval(
        chat,
        task.taskId,
        task.principal.userId,
        {
          action: 'schedule.create',
          resource: {
            type: 'schedule',
            id: request.id,
            deliveryKey: request.deliveryKey,
          },
        },
        { continuation: { kind: 'schedule', change } },
      );
      return { pending: true };
    },
    canSchedule: () => true,
    deliver: async () => 'sent',
    logError: (event) => assert.fail(event),
    mentionSyntax: () => telegramMentionSyntax,
    model: () => 'test',
    now: () => now,
    isOwner: ({ userId }) => userId === 'owner',
    primaryOwner: () => 'owner',
    settings: () => ({ locale, timezone: 'Asia/Taipei' }),
    store,
  });
  const tools = new Map(scheduler.tools().map((tool) => [tool.name, tool]));
  const task = { chat, principal, taskId: 'task', signal: t.signal };
  const run = (name: string, args: unknown, context = task) =>
    tools.get('schedule.' + name)!.run(args, context);
  const result = (await run('create', {
    action: { kind: 'message', text: '[月光](tg://user?id=20)，記得喝水' },
    trigger: { kind: 'once', at: now + 2 * minute },
  })) as { ok: boolean; ref: string; status: string; summary: string };
  const [schedule] = store.listSchedules(chat);
  assert.ok(schedule);
  assert.deepEqual(result, {
    ok: true,
    summary: '2 分鐘後（07:44）在 Development 提醒 月光：記得喝水',
    status: 'scheduled',
    ref: schedule.id.slice(0, 6),
  });
  assert.deepEqual(await run('list', {}), {
    ok: true,
    summary: `#${result.ref} 今天 07:44 月光 記得喝水`,
  });
  await assert.rejects(
    run(
      'pause',
      { id: result.ref },
      { ...task, principal: { ...principal, userId: '20' } },
    ),
    /unavailable/,
  );
  await assert.rejects(
    run(
      'pause',
      { id: result.ref },
      { ...task, chat: { ...chat, chatId: 'room_8' } },
    ),
    /unavailable/,
  );
  const other = {
    ...schedule,
    id: result.ref + 'ab-0000-4000-8000-000000000000',
  };
  assert.equal(store.createSchedule({ ...other, chatId: 'room_8' }, 20), true);
  assert.match(
    (
      (await run('pause', {
        id: '#' + result.ref.toUpperCase(),
      })) as typeof result
    ).summary,
    /^已暫停：/,
  );
  assert.equal(store.getSchedule(schedule.id)?.status, 'paused');
  assert.equal(store.getSchedule(other.id)?.status, 'active');
  locale = 'en';
  assert.deepEqual(await run('pause', { id: result.ref, paused: false }), {
    ...result,
    summary: 'In 2 min (07:44) in Development, remind 月光: 記得喝水',
  });
  assert.equal(
    store.createSchedule(
      { ...other, id: result.ref + 'cd-0000-4000-8000-000000000000' },
      20,
    ),
    true,
  );
  await assert.rejects(run('cancel', { id: result.ref }), /ambiguous/);
  assert.equal(store.getSchedule(schedule.id)?.status, 'active');
  assert.equal(
    ((await run('cancel', { id: schedule.id })) as typeof result).status,
    'cancelled',
  );
  assert.equal(store.getSchedule(schedule.id)?.status, 'cancelled');

  waitForDecision = true;
  const pending = (await run('create', {
    action: { kind: 'message', text: '[月光](tg://user?id=20)，休息一下' },
    trigger: { kind: 'once', at: now + 3 * minute },
  })) as typeof result;
  assert.equal(pending.status, 'pending_approval');
  const listed = (await run('list', {})) as { summary: string };
  assert.ok(
    listed.summary.includes(
      `#${pending.ref} Today 07:45 月光 休息一下 (Being arranged)`,
    ),
  );
  assert.equal(
    ((await run('cancel', { id: pending.ref })) as typeof result).status,
    'cancelled',
  );
  assert.equal(store.listApprovals()[0]?.status, 'cancelled');
  assert.deepEqual(withdrawn, [store.listApprovals()[0]?.id]);
  assert.ok(
    store.listSchedules(chat).every(({ id }) => !id.startsWith(pending.ref)),
  );
});

test('schedule tools store linkPreview false only, keep it on update, and show it in the list', async (t) => {
  const now = Date.UTC(2026, 11, 14, 9);
  const { chat, store, task, tools } = selfDeliveryScheduler(t, () => now);
  const create = tools.get('schedule.create')!;
  const update = tools.get('schedule.update')!;
  const ajv = new Ajv();
  const trigger = { kind: 'once', at: now + 60 * minute };
  const off = {
    action: {
      kind: 'message',
      text: 'Rate https://example.com',
      linkPreview: false,
    },
    trigger,
  };
  assert.ok(ajv.compile(create.schema)(off));
  assert.ok(
    ajv.compile(create.schema)({
      action: { kind: 'agent', prompt: 'Report', linkPreview: false },
      trigger,
    }),
  );
  assert.equal(
    ajv.compile(create.schema)({
      ...off,
      action: { ...off.action, linkPreview: 'no' },
    }),
    false,
  );
  await create.run(off, task);
  const [saved] = store.listSchedules(chat);
  assert.deepEqual(saved?.action, {
    kind: 'message',
    text: 'Rate https://example.com',
    mentions: [],
    linkPreview: false,
  });
  const ref = saved!.id.slice(0, 6);
  const listed = (await tools.get('schedule.list')!.run({}, task)) as {
    summary: string;
  };
  assert.match(listed.summary, /\(no link previews\)/);

  // Leaving the field out of an update keeps the setting; true turns previews back on.
  await update.run(
    { id: ref, action: { kind: 'message', text: 'Rate again' }, trigger },
    task,
  );
  assert.equal(store.getSchedule(saved!.id)?.action.linkPreview, false);
  await update.run(
    {
      id: ref,
      action: { kind: 'message', text: 'Rate again', linkPreview: true },
      trigger,
    },
    task,
  );
  assert.equal('linkPreview' in store.getSchedule(saved!.id)!.action, false);
  const relisted = (await tools.get('schedule.list')!.run({}, task)) as {
    summary: string;
  };
  assert.doesNotMatch(relisted.summary, /link previews/);

  await create.run(
    {
      action: { kind: 'agent', prompt: 'Report', linkPreview: false },
      trigger,
    },
    task,
  );
  const agent = store
    .listSchedules(chat)
    .find(({ action }) => action.kind === 'agent');
  assert.deepEqual(agent?.action, {
    kind: 'agent',
    prompt: 'Report',
    model: 'test',
    linkPreview: false,
  });
});

test('schedules created without linkPreview keep their old record shape', async (t) => {
  const now = Date.UTC(2026, 11, 14, 9);
  const { chat, store, task, tools } = selfDeliveryScheduler(t, () => now);
  const trigger = { kind: 'once', at: now + 60 * minute };
  await tools
    .get('schedule.create')!
    .run({ action: { kind: 'message', text: 'Plain' }, trigger }, task);
  await tools
    .get('schedule.create')!
    .run({ action: { kind: 'agent', prompt: 'Plain' }, trigger }, task);
  for (const { action } of store.listSchedules(chat))
    assert.equal('linkPreview' in action, false);
});

test('a condition wake-up rejects linkPreview because it replies as a chat turn', async (t) => {
  const now = Date.UTC(2026, 11, 14, 9);
  const { chat, store, task, tools } = selfDeliveryScheduler(t, () => now);
  await assert.rejects(
    tools.get('schedule.create')!.run(
      {
        action: { kind: 'agent', prompt: 'Check', linkPreview: false },
        trigger: { kind: 'condition', event: 'startup' },
      },
      task,
    ),
    /linkPreview does not apply/,
  );
  assert.equal(store.listSchedules(chat).length, 0);
});
