import type { InboundMessage } from '@tsugimori/plugin-sdk';
import type { TestContext } from 'node:test';

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { Tasks } from '../src/tasks.ts';
import { adapterId, fixture, inbound, until } from './fixtures/gateway.ts';

const group = { adapterId, chatId: 'group' };
const inGroup = (overrides: Partial<InboundMessage> = {}) => ({
  chatId: 'group',
  chatKind: 'group' as const,
  userId: 'member',
  mentionsBot: true,
  ...overrides,
});

/**
 * A gateway with an owner DM (`room`) and a group whose last bot reply a
 * review task reviewed. The gateway keeps its Tasks private, so the test
 * takes the instance from the first dispatch.
 */
async function reviewFixture(t: TestContext) {
  let tasks: Tasks | undefined;
  const capture = (instance: Tasks) => {
    tasks = instance;
  };
  const dispatch = Object.getOwnPropertyDescriptor(Tasks.prototype, 'dispatch')!
    .value as Tasks['dispatch'];
  Tasks.prototype.dispatch = function (this: Tasks, ...args) {
    capture(this);
    return dispatch.apply(this, args);
  };
  t.after(() => {
    Tasks.prototype.dispatch = dispatch;
  });
  const f = await fixture(t, async function* (request) {
    const prompt = request.context.findLast(
      ({ source }) => source === 'message',
    )?.content;
    // `call <tool> <json>` runs a tool, as the owner's own request does.
    const call = /call (\S+) ([\s\S]+)$/u.exec(prompt ?? '');
    if (call)
      await request.tools
        .find(({ name }) => name === call[1])!
        .run(JSON.parse(call[2]!));
    yield { type: 'text.final', text: 'Done' };
  });
  const turns = () =>
    f.store
      .listChats()
      .flatMap((chat) => f.store.listChatTasks(chat))
      .filter(({ purpose }) => !purpose);
  const settled = () =>
    until(t, () =>
      turns().every(
        ({ status }) => status !== 'queued' && status !== 'running',
      ),
    );
  await f.platform.emit(inbound('dm-1', 'hello'));
  await until(t, () => turns().length === 1);
  await f.platform.emit(inbound('g0', 'hi', inGroup({ mentionsBot: false })));
  f.store.setAllowlisted(group, true);
  await f.platform.emit(inbound('g1', 'question', inGroup()));
  await until(t, () =>
    f.platform.sent.some(({ chatId }) => chatId === 'group'),
  );
  await settled();
  assert.ok(tasks);
  const reply = f.platform.sent.findLast(({ chatId }) => chatId === 'group')!;
  const workspace = dirname(f.path);
  const groupDir = join(workspace, 'chats', adapterId, 'group');
  await mkdir(join(groupDir, 'rules'), { recursive: true });
  let reviews = 0;
  /** A finished review task in the group whose source is the bot's reply. */
  const reviewTask = () => {
    const task = {
      ...group,
      id: `review-${++reviews}`,
      purpose: 'review' as const,
      sourceMessageId: reply.messageId,
      status: 'completed' as const,
      createdAt: Date.now(),
      startedAt: Date.now(),
      finishedAt: Date.now(),
      agentId: 'test',
      model: 'first',
    };
    f.store.createTask(task);
    return task;
  };
  const cards = () => f.platform.sent.filter(({ approval }) => approval);
  const approve = async (approvalId: string) => {
    const card = cards().find(
      ({ messageId }) =>
        f.store.getApproval(approvalId)?.promptMessageId === messageId,
    )!;
    await f.platform.emit({
      type: 'callback',
      chatId: card.chatId,
      messageId: card.messageId,
      callbackId: card.buttons![0]!.id,
      queryId: `approve-${approvalId}`,
      userId: 'owner',
    });
  };
  return {
    ...f,
    approve,
    cards,
    groupDir,
    reply,
    reviewTask,
    settled,
    tasks: tasks!,
    workspace,
  };
}

test('a review rules.write card goes to the owner’s DM and, approved there, writes the reviewed group’s rule', async (t) => {
  const f = await reviewFixture(t);
  const chat = f.store.getChat(group)!;
  const sentBefore = f.platform.sent.length;
  const opened = await f.tasks.openReviewApproval({
    source: f.reviewTask(),
    chat,
    action: 'rules.write',
    args: { path: 'rules/sources.md', text: 'Cite the source of each fact.\n' },
    summary: 'Ask for a source before stating a fact',
  });
  assert.ok('approvalId' in opened);
  assert.deepEqual(opened.replaced, []);
  assert.equal(opened.otherPending, false);
  const sent = f.platform.sent.slice(sentBefore);
  assert.ok(sent.length > 0);
  assert.ok(sent.every(({ chatId }) => chatId === 'room'));
  const [card] = sent.filter(({ approval }) => approval);
  assert.match(
    card!.text,
    /^Proposed by a background review of past replies: Ask for a source before stating a fact\nChanges the rules of: a chat without a title\n\n/u,
  );
  assert.match(card!.text, /Cite the source of each fact/u);
  const record = f.store.getApproval(opened.approvalId)!;
  assert.equal(record.chatId, 'room');
  assert.equal(record.requester, 'owner');
  assert.deepEqual(record.resource, {
    type: 'path',
    path: join(f.groupDir, 'rules', 'sources.md'),
  });

  await f.approve(opened.approvalId);
  const target = join(f.groupDir, 'rules', 'sources.md');
  await until(t, () => existsSync(target));
  assert.equal(readFileSync(target, 'utf8'), 'Cite the source of each fact.\n');
  assert.ok(
    !existsSync(
      join(f.workspace, 'chats', adapterId, 'room', 'rules', 'sources.md'),
    ),
  );
  // The outcome answers the card in the DM; the group sees nothing of it.
  await until(t, () =>
    f.platform.sent.some(
      ({ chatId, replyTo, text }) =>
        chatId === 'room' &&
        replyTo === card!.messageId &&
        text.includes('rules/sources.md'),
    ),
  );
  assert.ok(
    f.platform.sent.slice(sentBefore).every(({ chatId }) => chatId === 'room'),
  );
  assert.ok(!f.platform.reactions.some(({ chatId }) => chatId === 'group'));
});

test('a newer review card for the same rule replaces the earlier one and leaves other cards alone', async (t) => {
  const f = await reviewFixture(t);
  const chat = f.store.getChat(group)!;
  const args = (text: string) => ({ path: 'rules/tone.md', text });
  const first = await f.tasks.openReviewApproval({
    source: f.reviewTask(),
    chat,
    action: 'rules.write',
    args: args('Be brief.\n'),
    summary: 'Shorter replies',
  });
  assert.ok('approvalId' in first);
  const second = await f.tasks.openReviewApproval({
    source: f.reviewTask(),
    chat,
    action: 'rules.write',
    args: args('Be brief and cite.\n'),
    summary: 'Shorter replies with sources',
  });
  assert.ok('approvalId' in second);
  assert.deepEqual(second.replaced, [first.approvalId]);
  assert.equal(second.otherPending, false);
  assert.equal(f.store.getApproval(first.approvalId)?.status, 'cancelled');
  assert.equal(f.store.getApproval(second.approvalId)?.status, 'pending');
  const firstCard = f.store.getApproval(first.approvalId)!.promptMessageId;
  await until(t, () =>
    f.platform.feedback.some(
      ({ messageId, decisionText }) =>
        messageId === firstCard &&
        decisionText === '🔁 Replaced by a newer review card',
    ),
  );

  // The owner's own workspace.edit card for a file stays pending, and the
  // review card for the same file says another card exists.
  await writeFile(join(f.workspace, 'AGENTS.md'), 'Old\n');
  await f.platform.emit(
    inbound(
      'dm-2',
      `call workspace.edit ${JSON.stringify({
        summary: 'Owner guidance',
        changes: [{ path: 'AGENTS.md', text: 'Owner text\n' }],
      })}`,
    ),
  );
  await until(t, () =>
    f.store
      .listApprovals(Date.now(), 0)
      .some(({ action }) => action === 'workspace.edit'),
  );
  await f.settled();
  const [owners] = f.store
    .listApprovals(Date.now(), 0)
    .filter(({ action }) => action === 'workspace.edit');
  const review = await f.tasks.openReviewApproval({
    source: f.reviewTask(),
    chat,
    action: 'workspace.edit',
    args: {
      summary: 'Review guidance',
      changes: [{ path: 'AGENTS.md', text: 'Review text\n' }],
    },
    summary: 'Cite sources',
  });
  assert.ok('approvalId' in review);
  assert.deepEqual(review.replaced, []);
  assert.equal(review.otherPending, true);
  assert.equal(f.store.getApproval(owners!.id)?.status, 'pending');
  const card = f.cards().at(-1)!;
  assert.equal(card.chatId, 'room');
  assert.match(
    card.text,
    /Another pending card changes the same file; deciding one can make the other stale\./u,
  );
  assert.doesNotMatch(card.text, /Changes the rules of/u);
  assert.deepEqual(f.store.getApproval(review.approvalId)?.resource, {
    type: 'global',
  });
});

// Two review batches once each opened a card on the same guideline sentence while the first was
// still waiting; the later card must take the earlier one's place.
test('a later review card for the same workspace file replaces the waiting one, so the file has one review card', async (t) => {
  const f = await reviewFixture(t);
  const chat = f.store.getChat(group)!;
  await writeFile(join(f.workspace, 'AGENTS.md'), 'Old\n');
  const edit = (text: string) => ({
    summary: 'Review guidance',
    changes: [{ path: 'AGENTS.md', text }],
  });
  const first = await f.tasks.openReviewApproval({
    source: f.reviewTask(),
    chat,
    action: 'workspace.edit',
    args: edit('Check each time before sending.\n'),
    summary: 'Check times before sending',
  });
  assert.ok('approvalId' in first);
  const second = await f.tasks.openReviewApproval({
    source: f.reviewTask(),
    chat,
    action: 'workspace.edit',
    args: edit('Check each time and each source before sending.\n'),
    summary: 'Check times and sources before sending',
  });
  assert.ok('approvalId' in second);
  assert.deepEqual(second.replaced, [first.approvalId]);
  assert.equal(second.otherPending, false);
  assert.equal(f.store.getApproval(first.approvalId)?.status, 'cancelled');
  assert.deepEqual(
    f.store
      .listApprovals(Date.now(), 0)
      .filter(
        ({ action, status }) =>
          action === 'workspace.edit' && status === 'pending',
      )
      .map(({ id }) => id),
    [second.approvalId],
  );
});

test('a review card is skipped when the owner has no DM', async (t) => {
  const f = await fixture(t, async function* () {
    yield { type: 'text.final', text: 'Done' };
  });
  let tasks: Tasks | undefined;
  const capture = (instance: Tasks) => {
    tasks = instance;
  };
  const dispatch = Tasks.prototype.dispatch;
  Tasks.prototype.dispatch = function (this: Tasks, ...args) {
    capture(this);
    return dispatch.apply(this, args);
  };
  t.after(() => {
    Tasks.prototype.dispatch = dispatch;
  });
  await f.platform.emit(inbound('g0', 'hi', inGroup({ mentionsBot: false })));
  f.store.setAllowlisted(group, true);
  await f.platform.emit(inbound('g1', 'question', inGroup()));
  await until(t, () =>
    f.platform.sent.some(({ chatId }) => chatId === 'group'),
  );
  const reply = f.platform.sent.findLast(({ chatId }) => chatId === 'group')!;
  const source = {
    ...group,
    id: 'review-1',
    purpose: 'review' as const,
    sourceMessageId: reply.messageId,
    status: 'completed' as const,
    createdAt: Date.now(),
    startedAt: Date.now(),
    finishedAt: Date.now(),
    agentId: 'test',
    model: 'first',
  };
  f.store.createTask(source);
  const before = f.platform.sent.length;
  assert.deepEqual(
    await tasks!.openReviewApproval({
      source,
      chat: f.store.getChat(group)!,
      action: 'rules.write',
      args: { path: 'rules/a.md', text: 'A\n' },
      summary: 'A rule',
    }),
    { skipped: 'no-owner-dm' },
  );
  assert.equal(f.platform.sent.length, before);
});
