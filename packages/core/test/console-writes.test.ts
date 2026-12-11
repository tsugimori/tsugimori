import type { AgentConnector } from '@tsugimori/plugin-sdk';
import type { TestContext } from 'node:test';

import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { approvalMessages } from '../src/approval-messages.ts';
import {
  adapterId,
  chat,
  fixture,
  inbound,
  until,
} from './fixtures/gateway.ts';

const group = { chatKind: 'group' as const };
const member = { ...group, userId: 'creator', mentionsBot: true };

/** An agent that creates a recurring reminder when asked to. */
const scheduling: AgentConnector['run'] = async function* (request) {
  if (request.context.at(-1)?.content !== 'new schedule') return;
  await request.tools
    .find(({ name }) => name === 'schedule.create')!
    .run({
      action: { kind: 'message', text: 'Recurring group reminder' },
      trigger: { kind: 'interval', at: Date.now() + 60_000, minutes: 30 },
    });
};

async function pendingSchedule(
  t: TestContext,
  f: Awaited<ReturnType<typeof fixture>>,
  id = 'create',
) {
  const cards = () => f.platform.sent.filter(({ approval }) => approval);
  const before = cards().length;
  await f.platform.emit(inbound(id, 'new schedule', member));
  await until(t, () => cards().length > before);
  const card = cards().at(-1)!;
  await until(t, () =>
    Boolean(f.store.findApprovalByPrompt(chat, card.messageId)),
  );
  return {
    card,
    approval: f.store.findApprovalByPrompt(chat, card.messageId)!,
  };
}

test('console approval decides like the owner pressing the card', async (t) => {
  const f = await fixture(t, scheduling);
  await f.platform.emit(inbound('allow', '/allowlist add', group));
  const { card, approval } = await pendingSchedule(t, f);
  const writes = f.gateway.chatWrites;
  assert.deepEqual(
    await writes.decideApproval({ id: 'missing', decision: 'approve' }),
    { ok: false, error: 'notFound' },
  );
  assert.deepEqual(
    await writes.decideApproval({ id: approval.id, decision: 'approve' }),
    { ok: true },
  );
  await f.gateway.idle();
  const decided = f.store.getApproval(approval.id)!;
  assert.equal(decided.status, 'approved');
  assert.equal(decided.decidedBy, 'owner');
  // The card in the chat is edited as when the owner presses it there.
  const edited = f.platform.feedback.find(
    ({ messageId }) => messageId === card.messageId,
  );
  assert.equal(edited?.decision, 'approve');
  assert.equal(f.store.listSchedules(chat).length, 1);
  assert.deepEqual(
    await writes.decideApproval({ id: approval.id, decision: 'deny' }),
    { ok: false, error: 'approvalDecided' },
  );

  const second = await pendingSchedule(t, f, 'create-2');
  assert.deepEqual(
    await writes.decideApproval({ id: second.approval.id, decision: 'deny' }),
    { ok: true },
  );
  await f.gateway.idle();
  assert.equal(f.store.getApproval(second.approval.id)?.status, 'denied');
  assert.equal(
    f.platform.feedback.find(
      ({ messageId }) => messageId === second.card.messageId,
    )?.decision,
    'deny',
  );
  assert.equal(f.store.listSchedules(chat).length, 1);
});

test('console schedule changes use the scheduler checks', async (t) => {
  const f = await fixture(t, scheduling);
  await f.platform.emit(inbound('allow', '/allowlist add', group));
  const { approval } = await pendingSchedule(t, f);
  await f.gateway.chatWrites.decideApproval({
    id: approval.id,
    decision: 'approve',
  });
  await f.gateway.idle();
  const [schedule] = f.store.listSchedules(chat);
  assert.ok(schedule);
  const change = (action: 'cancel' | 'pause' | 'resume', id = schedule.id) =>
    f.gateway.chatWrites.changeSchedule({ id, action });
  assert.deepEqual(await change('pause', 'missing'), {
    ok: false,
    error: 'notFound',
  });
  assert.deepEqual(await change('resume'), {
    ok: false,
    error: 'scheduleUnchanged',
  });
  assert.deepEqual(await change('pause'), { ok: true });
  assert.equal(f.store.getSchedule(schedule.id)?.status, 'paused');
  assert.deepEqual(await change('resume'), { ok: true });
  assert.equal(f.store.getSchedule(schedule.id)?.status, 'active');
  assert.deepEqual(await change('cancel'), { ok: true });
  assert.equal(f.store.getSchedule(schedule.id)?.status, 'cancelled');
  assert.deepEqual(await change('cancel'), {
    ok: false,
    error: 'scheduleClosed',
    detail: 'Schedule is already closed',
  });
});

test('revoking an /operator grant from the console pauses the schedules it approved', async (t) => {
  const f = await fixture(t, scheduling);
  await f.platform.emit(inbound('owner-dm', 'hello', { chatId: 'owner' }));
  await f.platform.emit(inbound('allow', '/allowlist add', group));
  await f.platform.emit(
    inbound('grant', '/operator chat add alice schedules', group),
  );
  await f.gateway.idle();
  const { card } = await pendingSchedule(t, f);
  await f.platform.emit({
    type: 'callback',
    chatId: card.chatId,
    messageId: card.messageId,
    callbackId: card.buttons![0]!.id,
    userId: 'alice',
  });
  await f.gateway.idle();
  const [schedule] = f.store.listSchedules(chat);
  assert.equal(schedule?.operatorDeliveryApproval, 'approved');
  const details = await f.gateway.admin.chatDetails(chat);
  const grant = details?.grants.find(({ kind }) => kind === 'operator');
  assert.equal(grant?.schedules, 1);
  assert.ok(grant?.granted);
  const revoke = () =>
    f.gateway.chatWrites.revokeGrant({
      ...chat,
      kind: 'operator',
      scope: 'chat',
      name: 'alice',
      personAdapterId: adapterId,
    });
  assert.deepEqual(await revoke(), { ok: true, paused: 1 });
  const revoked = f.store.getSchedule(schedule!.id);
  assert.equal(revoked?.status, 'paused');
  assert.equal(revoked?.operatorDeliveryApproval, 'revoked');
  assert.deepEqual(
    f.store
      .listStandingGrantRecords([chat])
      .filter(({ kind }) => kind === 'operator'),
    [],
  );
  assert.deepEqual(await revoke(), { ok: false, error: 'notFound' });
  // Resuming needs a fresh approval first.
  const resumed = await f.gateway.chatWrites.changeSchedule({
    id: schedule!.id,
    action: 'resume',
  });
  assert.equal(!resumed.ok && resumed.error, 'scheduleNeedsUpdate');
});

test('a global /operator grant removed in the chat pauses its schedules in every chat', async (t) => {
  const f = await fixture(t, scheduling);
  await f.platform.emit(inbound('owner-dm', 'hello', { chatId: 'owner' }));
  await f.platform.emit(inbound('allow', '/allowlist add', group));
  await f.platform.emit(
    inbound('grant', '/operator chat add --global alice schedules', group),
  );
  await f.gateway.idle();
  const { card } = await pendingSchedule(t, f);
  await f.platform.emit({
    type: 'callback',
    chatId: card.chatId,
    messageId: card.messageId,
    callbackId: card.buttons![0]!.id,
    userId: 'alice',
  });
  await f.gateway.idle();
  const [schedule] = f.store.listSchedules(chat);
  assert.equal(schedule?.operatorDeliveryApproval, 'approved');
  // Removed from another chat: the grant is global, so this chat loses it too.
  await f.platform.emit(
    inbound('revoke', '/operator chat remove --global alice schedules', {
      ...group,
      chatId: 'elsewhere',
    }),
  );
  await f.gateway.idle();
  assert.equal(f.store.getSchedule(schedule!.id)?.status, 'paused');
});

test('console revokes standing egress domains and records nothing for missing ones', async (t) => {
  const f = await fixture(t, async function* () {});
  await f.platform.emit(inbound('allow', '/allowlist add', group));
  const path = join(dirname(f.path), 'sandbox-egress.json');
  await writeFile(
    path,
    JSON.stringify({
      global: ['a.example'],
      chats: [{ ...chat, domains: ['b.example'] }],
    }),
  );
  f.store.recordStandingGrant({
    kind: 'egress',
    scope: null,
    subject: 'a.example',
    grantedBy: { adapterId, userId: 'owner' },
    grantedAt: 1,
  });
  const revoke = (scope: 'chat' | 'global', name: string) =>
    f.gateway.chatWrites.revokeGrant({ ...chat, kind: 'egress', scope, name });
  assert.deepEqual(await revoke('global', 'a.example'), { ok: true });
  assert.deepEqual(await revoke('global', 'b.example'), {
    ok: false,
    error: 'notFound',
  });
  assert.deepEqual(await revoke('chat', 'b.example'), { ok: true });
  const file = JSON.parse(await readFile(path, 'utf8')) as {
    chats: { domains: string[] }[];
    global: string[];
  };
  assert.deepEqual(file.global, []);
  assert.deepEqual(file.chats[0]?.domains ?? [], []);
  assert.deepEqual(f.store.listStandingGrantRecords([null]), []);
});

test('console allowlist toggles share /allowlist and are recorded', async (t) => {
  const f = await fixture(t, scheduling);
  await f.platform.emit(inbound('allow', '/allowlist add', group));
  const { card, approval } = await pendingSchedule(t, f);
  assert.deepEqual(
    await f.gateway.chatWrites.setAllowlisted({
      ...chat,
      allowlisted: false,
    }),
    { ok: true, cancelled: 1 },
  );
  await f.gateway.idle();
  assert.equal(f.store.getChat(chat)?.allowlisted, false);
  assert.equal(f.store.getApproval(approval.id)?.status, 'cancelled');
  assert.equal(
    f.platform.feedback.find(({ messageId }) => messageId === card.messageId)
      ?.decision,
    'cancelled',
  );
  assert.deepEqual(
    await f.gateway.chatWrites.setAllowlisted({
      ...chat,
      allowlisted: true,
    }),
    { ok: true, cancelled: 0 },
  );
  assert.equal(f.store.getChat(chat)?.allowlisted, true);
  assert.deepEqual(
    await f.gateway.chatWrites.setAllowlisted({
      adapterId,
      chatId: 'missing',
      allowlisted: true,
    }),
    { ok: false, error: 'notFound' },
  );
  const log = (await f.gateway.admin.chatDetails(chat))!.allowlistLog;
  assert.deepEqual(
    log.map(({ added, by, cancelledApprovals, source }) => [
      added,
      by.userId,
      cancelledApprovals,
      source,
    ]),
    [
      [true, 'owner', 0, 'console'],
      [false, 'owner', 1, 'console'],
      [true, 'owner', 0, 'chat'],
    ],
  );
});

test('console re-trigger runs a skipped message as its sender once', async (t) => {
  const seen: string[] = [];
  const f = await fixture(t, async function* (request) {
    seen.push(String(request.context.at(-1)?.content));
    yield { type: 'text.final', text: 'answer' };
  });
  await f.platform.emit(inbound('skipped', 'hello bot', member));
  await f.gateway.idle();
  const stored = f.store.getMessage(chat, 'skipped')!;
  assert.equal(
    f.store.triggersForMessages([stored.seq]).get(stored.seq)?.reason,
    'not-allowlisted',
  );
  assert.equal(seen.length, 0);
  const result = await f.gateway.chatWrites.retrigger({
    ...chat,
    seq: stored.seq,
  });
  assert.equal(result.ok, true);
  await f.gateway.idle();
  assert.deepEqual(seen, ['hello bot']);
  const decision = f.store.triggersForMessages([stored.seq]).get(stored.seq);
  assert.equal(decision?.reason, 'manual');
  assert.equal(decision?.ownerAuthorized, true);
  const task = f.store.getTask(decision!.taskId!);
  assert.equal(task?.status, 'sent');
  const again = await f.gateway.chatWrites.retrigger({
    ...chat,
    seq: stored.seq,
  });
  assert.equal(again.ok, false);
  assert.equal(!again.ok && again.error, 'retriggered');
  assert.equal(!again.ok && again.at, result.ok ? result.at : undefined);
  assert.deepEqual(
    await f.gateway.chatWrites.retrigger({ ...chat, seq: 99_999 }),
    { ok: false, error: 'notFound' },
  );
});

test('console re-trigger refuses a message that already got its answer', async (t) => {
  const f = await fixture(t, async function* () {
    yield { type: 'text.final', text: 'answer' };
  });
  await f.platform.emit(inbound('answered', 'hello'));
  await f.gateway.idle();
  const stored = f.store.getMessage(chat, 'answered')!;
  assert.deepEqual(
    await f.gateway.chatWrites.retrigger({ ...chat, seq: stored.seq }),
    { ok: false, error: 'notRetriggerable' },
  );
});

test('an approval of a console re-trigger in a chat that is not allowlisted waits for the owner', async (t) => {
  const f = await fixture(t, scheduling);
  await f.platform.emit(inbound('skipped', 'new schedule', member));
  await f.gateway.idle();
  const stored = f.store.getMessage(chat, 'skipped')!;
  await f.gateway.chatWrites.retrigger({ ...chat, seq: stored.seq });
  await until(t, () => f.store.listPendingApprovals(chat).length === 1);
  const [approval] = f.store.listPendingApprovals(chat);
  // The card names the original sender, and the turn waits for the owner.
  assert.equal(approval?.requester, 'creator');
  assert.deepEqual(
    await f.gateway.chatWrites.decideApproval({
      id: approval!.id,
      decision: 'approve',
    }),
    { ok: true },
  );
  await f.gateway.idle();
  assert.equal(f.store.listSchedules(chat).length, 1);
});

test('a console member command runs as the member and stays off the platform', async (t) => {
  const requests: string[] = [];
  const f = await fixture(t, async function* (request) {
    requests.push(String(request.context.at(-1)?.content));
    yield { type: 'text.final', text: 'Done, only the console sees this.' };
  });
  await f.platform.emit(inbound('allow', '/allowlist add', group));
  await f.platform.emit(
    inbound('hello', 'hi all', { ...group, userId: 'creator' }),
  );
  await f.gateway.idle();
  const sent = f.platform.sent.length;
  assert.deepEqual(
    await f.gateway.chatWrites.commandAs({
      ...chat,
      userId: 'stranger',
      text: 'do it',
    }),
    { ok: false, error: 'notMember' },
  );
  const result = await f.gateway.chatWrites.commandAs({
    ...chat,
    userId: 'creator',
    text: 'move the dinner reminder',
  });
  assert.equal(result.ok, true);
  await f.gateway.idle();
  assert.equal(requests.length, 1);
  assert.equal(f.platform.sent.length, sent);
  const messages = f.gateway.admin.chat(chat)!.messages;
  const command = messages.find(
    ({ text }) => text === 'move the dinner reminder',
  );
  assert.equal(command?.userId, 'creator');
  const stored = f.store.messageBySeq(command!.seq);
  assert.equal(stored?.metadata?.consoleCommand, true);
  // Ordinary history, which later turns and summaries read, leaves both out.
  assert.deepEqual(
    f.store
      .recentMessages(chat, { limit: 20, throughSeq: Number.MAX_SAFE_INTEGER })
      .map(({ text }) => text)
      .filter((text) => text.includes('dinner') || text.includes('console')),
    [],
  );
  const decision = f.store
    .triggersForMessages([command!.seq])
    .get(command!.seq);
  assert.equal(decision?.reason, 'console-member');
  const reply = messages.find(
    ({ text }) => text === 'Done, only the console sees this.',
  );
  assert.equal(reply?.direction, 'outbound');
  assert.match(reply?.messageId ?? '', /^console-/);
});

test('send.message in a console member command posts in the chat; its reply stays in the console', async (t) => {
  const f = await fixture(t, async function* (request) {
    await request.tools
      .find(({ name }) => name === 'send.message')!
      .run({ text: 'Dinner is at 18:30, everyone!' });
    yield { type: 'text.final', text: 'Posted the reminder in the group.' };
  });
  await f.platform.emit(inbound('allow', '/allowlist add', group));
  await f.platform.emit(
    inbound('hello', 'hi all', { ...group, userId: 'creator' }),
  );
  await f.gateway.idle();
  const sent = f.platform.sent.length;
  const result = await f.gateway.chatWrites.commandAs({
    ...chat,
    userId: 'creator',
    text: 'remind everyone about dinner now',
  });
  assert.equal(result.ok, true);
  await f.gateway.idle();
  const posted = f.platform.sent.slice(sent);
  assert.deepEqual(
    posted.map(({ text }) => text),
    ['Dinner is at 18:30, everyone!'],
  );
  assert.equal(posted[0]?.replyTo, undefined);
  // The post belongs to the chat's ordinary history; the command and reply do not.
  const history = f.store
    .recentMessages(chat, { limit: 20, throughSeq: Number.MAX_SAFE_INTEGER })
    .map(({ text }) => text);
  assert.ok(history.includes('Dinner is at 18:30, everyone!'));
  assert.ok(!history.includes('remind everyone about dinner now'));
  assert.ok(!history.includes('Posted the reminder in the group.'));
  const messages = f.gateway.admin.chat(chat)!.messages;
  const reply = messages.find(
    ({ text }) => text === 'Posted the reminder in the group.',
  );
  assert.equal(reply?.console, true);
  const post = messages.find(
    ({ text }) => text === 'Dinner is at 18:30, everyone!',
  );
  assert.equal(post?.direction, 'outbound');
  assert.equal(post?.console, undefined);
});

test('send.message in an ordinary turn still replies to the message', async (t) => {
  const f = await fixture(t, async function* (request) {
    await request.tools
      .find(({ name }) => name === 'send.message')!
      .run({ text: 'One moment.' });
    yield { type: 'text.final', text: 'Done.' };
  });
  await f.platform.emit(inbound('ask', 'hello'));
  await f.gateway.idle();
  const first = f.platform.sent.find(({ text }) => text === 'One moment.');
  assert.equal(first?.replyTo, 'ask');
  assert.ok(f.platform.sent.some(({ text }) => text === 'Done.'));
});

test('deciding the card of a console member command marks the console card decided; platform cards are edited as before', async (t) => {
  const f = await fixture(t, scheduling);
  await f.platform.emit(inbound('allow', '/allowlist add', group));
  await f.platform.emit(inbound('hello', 'hi all', member));
  await f.gateway.idle();
  const cards = () =>
    f.gateway.admin
      .chat(chat)!
      .messages.filter(
        ({ direction, messageId }) =>
          direction === 'outbound' &&
          Boolean(messageId?.startsWith('console-')),
      );
  for (const [decision, status] of [
    ['approve', 'approved'],
    ['deny', 'denied'],
  ] as const) {
    const before = cards().length;
    await f.gateway.chatWrites.commandAs({
      ...chat,
      userId: 'creator',
      text: 'new schedule',
    });
    await until(t, () => f.store.listPendingApprovals(chat).length === 1);
    const [approval] = f.store.listPendingApprovals(chat);
    assert.match(approval!.promptMessageId ?? '', /^console-/);
    const card = f.store.getMessage(chat, approval!.promptMessageId!)!;
    const pending = card.text;
    assert.ok(pending.includes(approvalMessages('en').reply));
    assert.deepEqual(
      await f.gateway.chatWrites.decideApproval({ id: approval!.id, decision }),
      { ok: true },
    );
    await f.gateway.idle();
    assert.equal(f.store.getApproval(approval!.id)?.status, status);
    const decided = f.store.messageBySeq(card.seq)!;
    assert.ok(!decided.text.includes(approvalMessages('en').reply));
    assert.match(
      decided.text,
      new RegExp(
        `\\n\\n${approvalMessages('en').decisions[decision]} · owner · \\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}$`,
      ),
    );
    assert.equal(decided.revision, (card.revision ?? 0) + 1);
    // Nothing tries to edit a platform message for a console-only card.
    assert.equal(
      f.platform.feedback.some(
        ({ messageId }) => messageId === approval!.promptMessageId,
      ),
      false,
    );
    assert.ok(cards().length > before);
  }
});

test('a console member command’s approval is announced to the console while its task still runs', async (t) => {
  const f = await fixture(t, scheduling);
  await f.platform.emit(inbound('allow', '/allowlist add', group));
  await f.platform.emit(inbound('hello', 'hi all', member));
  await f.gateway.idle();
  const events: { kind: string; status?: string; taskId?: string }[] = [];
  const unsubscribe = f.gateway.admin.subscribe((event) => {
    if (event.kind === 'approval' || event.kind === 'task')
      events.push({ kind: event.kind, status: event.status });
  });
  t.after(unsubscribe);
  await f.gateway.chatWrites.commandAs({
    ...chat,
    userId: 'creator',
    text: 'new schedule',
  });
  await until(t, () => f.store.listPendingApprovals(chat).length === 1);
  // The pending approval is announced before its task ends.
  const announced = events.findIndex(
    ({ kind, status }) => kind === 'approval' && status === 'pending',
  );
  assert.notEqual(announced, -1);
  assert.equal(
    events
      .slice(0, announced)
      .some(
        ({ kind, status }) =>
          kind === 'task' && ['completed', 'sent', 'failed'].includes(status!),
      ),
    false,
  );
  const [approval] = f.store.listPendingApprovals(chat);
  await f.gateway.chatWrites.decideApproval({
    id: approval!.id,
    decision: 'deny',
  });
  await f.gateway.idle();
});
