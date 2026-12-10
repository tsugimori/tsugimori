import type { AgentConnector } from '@tsugimori/plugin-sdk';
import type { TestContext } from 'node:test';

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { chat, fixture, inbound, until } from './fixtures/gateway.ts';

const group = { chatKind: 'group' as const };
const member = {
  ...group,
  userId: 'creator',
  userDisplay: 'Creator',
  mentionsBot: true,
};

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
  id: string,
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

test('the chat page lists decided approvals with who decided them and where', async (t) => {
  const f = await fixture(t, scheduling);
  await f.platform.emit(
    inbound('allow', '/allowlist add', { ...group, userDisplay: 'Moon' }),
  );
  const fromCard = await pendingSchedule(t, f, 'create-1');
  await f.platform.emit({
    type: 'callback',
    chatId: fromCard.card.chatId,
    userId: 'owner',
    callbackId: `approval:deny:${fromCard.approval.id}`,
    messageId: fromCard.card.messageId,
    queryId: 'press',
  });
  await f.gateway.idle();
  const fromConsole = await pendingSchedule(t, f, 'create-2');
  assert.deepEqual(
    await f.gateway.chatWrites.decideApproval({
      id: fromConsole.approval.id,
      decision: 'approve',
    }),
    { ok: true },
  );
  await f.gateway.idle();
  const withdrawn = await pendingSchedule(t, f, 'create-3');
  assert.deepEqual(
    await f.gateway.chatWrites.setAllowlisted({ ...chat, allowlisted: false }),
    { ok: true, cancelled: 1 },
  );
  await f.gateway.idle();

  const page = f.gateway.admin.chat(chat)!;
  assert.deepEqual(page.approvals, []);
  assert.deepEqual(
    page.recentApprovals?.map(
      ({
        id,
        status,
        decidedBy,
        decidedByDisplay,
        decidedVia,
        requesterDisplay,
        actionLabel,
      }) => ({
        id,
        status,
        decidedBy,
        decidedByDisplay,
        decidedVia,
        requesterDisplay,
        actionLabel,
      }),
    ),
    [
      {
        id: withdrawn.approval.id,
        status: 'cancelled',
        decidedBy: 'owner',
        decidedByDisplay: 'Moon',
        decidedVia: 'console',
        requesterDisplay: 'Creator',
        actionLabel: 'Schedule a reminder',
      },
      {
        id: fromConsole.approval.id,
        status: 'approved',
        decidedBy: 'owner',
        decidedByDisplay: 'Moon',
        decidedVia: 'console',
        requesterDisplay: 'Creator',
        actionLabel: 'Schedule a reminder',
      },
      {
        id: fromCard.approval.id,
        status: 'denied',
        decidedBy: 'owner',
        decidedByDisplay: 'Moon',
        decidedVia: 'chat',
        requesterDisplay: 'Creator',
        actionLabel: 'Schedule a reminder',
      },
    ],
  );
  // Another chat's page lists none of them.
  await f.platform.emit(inbound('other', 'hello', { chatId: 'elsewhere' }));
  await f.gateway.idle();
  assert.deepEqual(
    f.gateway.admin.chat({ ...chat, chatId: 'elsewhere' })?.recentApprovals,
    [],
  );
});

test('/allowlist remove in the chat records its sender as the one who withdrew the approvals', async (t) => {
  const f = await fixture(t, scheduling);
  await f.platform.emit(inbound('allow', '/allowlist add', group));
  const { approval } = await pendingSchedule(t, f, 'create');
  await f.platform.emit(inbound('remove', '/allowlist remove', group));
  await f.gateway.idle();
  const withdrawn = f.store.getApproval(approval.id)!;
  assert.equal(withdrawn.status, 'cancelled');
  assert.equal(withdrawn.decidedBy, 'owner');
  assert.equal(withdrawn.decidedVia, 'chat');
});

test('the chat page lists at most 20 decided approvals and counts an unswept expiry as expired', async (t) => {
  const f = await fixture(t, async function* () {});
  await f.platform.emit(inbound('hello', 'hello', group));
  await f.gateway.idle();
  const now = Date.now();
  const record = (id: string, fields: object) =>
    f.store.createApproval({
      ...chat,
      id,
      taskId: 'task',
      action: 'rules.write',
      resource: { type: 'chat', ...chat },
      requester: 'creator',
      approverId: null,
      continuation: null,
      expiresAt: now + 60_000,
      requestedAt: now - 60_000,
      promptMessageId: null,
      promptFormat: null,
      status: 'pending',
      decidedBy: null,
      decidedAt: null,
      ...fields,
    });
  f.store.createTask({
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
  for (let index = 0; index < 22; index++)
    record(`done-${index}`, {
      status: 'denied',
      decidedBy: 'owner',
      decidedAt: now - 10_000 - index,
    });
  record('stale', { expiresAt: now - 1_000 });
  const page = f.gateway.admin.chat(chat)!;
  assert.equal(page.recentApprovals?.length, 20);
  assert.deepEqual(page.recentApprovals?.[0], {
    ...page.recentApprovals?.[0],
    id: 'stale',
    status: 'expired',
    decidedVia: null,
  });
  assert.equal(page.recentApprovals?.[1]?.id, 'done-0');
  assert.equal(
    page.recentApprovals?.[0]?.actionLabel,
    'Change chat rules or skills',
  );
});
