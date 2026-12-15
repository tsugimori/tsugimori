import type { Config } from '@tsugimori/config';
import type { ChatRef, ContextBlock } from '@tsugimori/plugin-sdk';
import type { TicketRecord } from '@tsugimori/storage';
import type { TestContext } from 'node:test';

import { workAdapterId } from '@tsugimori/storage';
import { SqliteStore } from '@tsugimori/storage-sqlite';
import { Tracer } from '@tsugimori/trace';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Logger } from '../src/hooks.ts';
import type { TicketDependencies } from '../src/tickets.ts';

import { ChatSettings } from '../src/chat-settings.ts';
import { taskTickets, Tickets } from '../src/tickets.ts';

const dm: ChatRef = { adapterId: 'tg', chatId: 'owner-dm' };
const group: ChatRef = { adapterId: 'tg', chatId: 'group' };
const other: ChatRef = { adapterId: 'tg', chatId: 'other' };

function setup(t: TestContext, replyReview?: Config['replyReview']) {
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  const trace = new Tracer(store, { ringSize: 500 });
  const logs: Parameters<Logger>[0][] = [];
  let now = 1_000;
  store.ensureChat({ ...dm, kind: 'dm', title: null }, true);
  store.ensureChat({ ...group, kind: 'group', title: 'Group' }, true);
  store.ensureChat({ ...other, kind: 'group', title: 'Other' }, true);
  const config = { locale: 'en', timezone: 'UTC', replyReview } as Config;
  const tickets = new Tickets({
    chatSettings: new ChatSettings({ store, followsParent: () => false }),
    adapter: () => undefined,
    adapters: () => [],
    auth: {
      isOwner: ({
        adapterId,
        userId,
      }: {
        adapterId: string;
        userId: string;
      }) =>
        adapterId === workAdapterId ? userId === 'owner' : userId === 'boss',
      primaryOwner: () => 'boss',
    },
    config: () => config,
    log: (entry: Parameters<Logger>[0]) => logs.push(entry),
    now: () => (now += 10),
    outbound: {},
    ownerRoute: () => undefined,
    store,
    trace,
  } as unknown as TicketDependencies);
  const ticket = (
    title: string,
    status: TicketRecord['status'] = 'discussing',
    origin: ChatRef | null = group,
  ) =>
    store.createTicket({
      kind: 'dev',
      title,
      status,
      parentId: null,
      project: null,
      originAdapterId: origin?.adapterId ?? null,
      originChatId: origin?.chatId ?? null,
      originMessageId: null,
      visibility: origin ? 'chat' : 'owner',
      mixed: false,
      homeAdapterId: origin ? null : dm.adapterId,
      homeChatId: origin ? null : dm.chatId,
      createdAt: 1,
      updatedAt: 1,
      closedAt: null,
    });
  const spans = () =>
    trace.recent.filter(({ name }) => name.startsWith('ticket.reply_review'));
  return { config, logs, spans, store, ticket, tickets, trace };
}

const issue = {
  errorType: 'unsupported_claim',
  location: 'reply 3',
  reviewTaskId: 'review-1',
};

function data(context: readonly ContextBlock[], label: string) {
  const block = context.find(
    ({ trust, content }) =>
      trust === 'untrusted' && content.startsWith(`${label} data `),
  );
  return block
    ? (JSON.parse(block.content.slice(label.length + 6)) as unknown)
    : undefined;
}

const trusted = (context: readonly ContextBlock[], text: string) =>
  context.some(
    ({ content, trust }) => trust === 'trusted' && content.includes(text),
  );

test('reply review records go to related tickets, then the configured ticket, its open successor, a new ticket, or a trace', (t) => {
  const f = setup(t);
  const related = f.ticket('Related');
  const second = f.ticket('Second');

  // Related tickets that exist each get the event; unknown IDs are dropped.
  assert.deepEqual(
    f.tickets.recordReplyReview({
      ...issue,
      related: [related.id, 999, second.id, related.id],
    }),
    { ticketIds: [related.id, second.id] },
  );
  const [event] = f.store.ticketEvents({
    ticketId: related.id,
    kind: 'reply_review',
  });
  assert.equal(event?.text, 'unsupported_claim');
  assert.deepEqual(event?.data, issue);

  // Nothing related and nothing configured: only traced.
  assert.deepEqual(f.tickets.recordReplyReview({ ...issue, related: [] }), {
    traced: true,
  });
  assert.deepEqual(f.spans().at(-1)?.attrs, {
    ...issue,
    reason: 'no-ticket',
  });
  assert.equal(f.spans().at(-1)?.name, 'ticket.reply_review_unrouted');
  assert.equal(f.logs.at(-1)?.event, 'ticket.reply_review_unrouted');

  // An open configured ticket takes it, also when deferred.
  const configured = f.ticket('Reply review', 'deferred', null);
  f.config.replyReview = { ticket: configured.id };
  assert.deepEqual(f.tickets.recordReplyReview({ ...issue, related: [] }), {
    ticketIds: [configured.id],
  });

  // Closed: a new discussing ticket in its chats takes it, then later ones.
  f.store.updateTicket(configured.id, {
    status: 'done',
    closedAt: 5,
    updatedAt: 5,
  });
  const opened = f.tickets.recordReplyReview({
    ...issue,
    errorType: 'stale_fact',
    related: [],
  });
  assert.ok('ticketIds' in opened);
  const [id] = opened.ticketIds;
  assert.notEqual(id, configured.id);
  const created = f.store.getTicket(id!)!;
  assert.equal(created.title, 'stale_fact');
  assert.equal(created.status, 'discussing');
  assert.equal(created.kind, 'dev');
  assert.equal(created.visibility, 'owner');
  assert.equal(created.homeChatId, dm.chatId);
  assert.deepEqual(
    f.store.ticketEvents({ ticketId: id, kind: 'opened' })[0]?.data,
    { kind: 'dev', by: 'reply-review', replyReview: true },
  );
  assert.deepEqual(f.tickets.recordReplyReview({ ...issue, related: [] }), {
    ticketIds: [id],
  });
  assert.deepEqual(
    f.spans().map(({ attrs }) => attrs.route ?? attrs.reason),
    ['related', 'no-ticket', 'configured', 'opened', 'opened-before'],
  );

  // A configured ticket that does not exist is traced as missing.
  f.store.updateTicket(id!, { status: 'dropped', closedAt: 6, updatedAt: 6 });
  f.config.replyReview = { ticket: 4242 };
  assert.deepEqual(f.tickets.recordReplyReview({ ...issue, related: [] }), {
    traced: true,
  });
  assert.equal(f.spans().at(-1)?.attrs.reason, 'missing-ticket');
});

test('reply review findings reach the owner’s next turn in the ticket’s chat or work chat once, never members or other chats', (t) => {
  const f = setup(t);
  const inGroup = f.ticket('Group ticket');
  const inGroupToo = f.ticket('Header ticket');
  f.tickets.recordReplyReview({ ...issue, related: [inGroup.id] });

  // A member's turn and the owner's turn in another chat get nothing.
  assert.equal(
    data(f.tickets.context(group, 'm1', 'member'), 'Reply review'),
    undefined,
  );
  assert.equal(
    data(f.tickets.context(other, 'm2', 'boss'), 'Reply review'),
    undefined,
  );
  const turn = f.tickets.context(group, 'm3', 'boss');
  assert.deepEqual(data(turn, 'Reply review'), [
    { ticket: inGroup.id, errorType: 'unsupported_claim', location: 'reply 3' },
  ]);
  assert.ok(trusted(turn, 'never mention them in a reply about something'));
  // The same turn built again (a retry) lists them again; a later one does not.
  assert.ok(data(f.tickets.context(group, 'm3', 'boss'), 'Reply review'));
  assert.equal(
    data(f.tickets.context(group, 'm4', 'boss'), 'Reply review'),
    undefined,
  );

  // The ticket's work chat header carries them for the owner, not a member.
  f.tickets.recordReplyReview({ ...issue, related: [inGroupToo.id] });
  const work = { adapterId: workAdapterId, chatId: String(inGroupToo.id) };
  const member = f.tickets.context(work, 'w1', 'tg/member');
  assert.ok(!JSON.stringify(member).includes('unsupported_claim'));
  const header = data(f.tickets.context(work, 'w2', 'owner'), 'Ticket') as {
    replyReviews?: unknown;
  };
  assert.deepEqual(header.replyReviews, [
    {
      ticket: inGroupToo.id,
      errorType: 'unsupported_claim',
      location: 'reply 3',
    },
  ]);
  const again = data(f.tickets.context(work, 'w3', 'owner'), 'Ticket') as {
    replyReviews?: unknown;
  };
  assert.equal(again.replyReviews, undefined);
});

test('a reply review pause waits as one event that later pauses update until a turn takes it', (t) => {
  const f = setup(t);
  // Never on a related ticket: without a fallback ticket it is traced.
  assert.deepEqual(
    f.tickets.recordReplyReviewPause({
      reason: 'budget',
      spentUsd: 5.2,
      budgetUsd: 5,
    }),
    { traced: true },
  );
  const configured = f.ticket('Reply review');
  f.config.replyReview = { ticket: configured.id, weeklyBudgetUsd: 5 };
  const first = f.tickets.recordReplyReviewPause({
    reason: 'budget',
    spentUsd: 5.2,
    budgetUsd: 5,
    reviewTaskId: 'review-1',
  });
  assert.deepEqual(first, { ticketIds: [configured.id] });
  const pauses = () =>
    f.store.ticketEvents({ ticketId: configured.id, kind: 'reply_review' });
  const [recorded] = pauses();
  assert.equal(recorded?.text, 'Reply review paused: weekly budget reached');

  // It resumed and paused again before any turn took the event: updated in place.
  assert.deepEqual(
    f.tickets.recordReplyReviewPause({
      reason: 'price_unknown',
      spentUsd: null,
      budgetUsd: 4,
    }),
    { ticketIds: [configured.id], updated: true },
  );
  assert.equal(pauses().length, 1);
  assert.deepEqual(pauses()[0]?.data, {
    pause: 'price_unknown',
    spentUsd: null,
    budgetUsd: 4,
  });
  assert.ok(pauses()[0]!.at > recorded!.at);

  // The owner's next turn in the ticket's chat gets it with the cost question.
  const turn = f.tickets.context(group, 'm1', 'boss');
  assert.deepEqual(data(turn, 'Reply review pause'), [
    {
      ticket: configured.id,
      at: new Date(pauses()[0]!.at).toISOString(),
      reason: 'price_unknown',
      spentUsd: null,
      budgetUsd: 4,
    },
  ]);
  assert.ok(trusted(turn, 'ticket.ask, category cost'));
  assert.ok(trusted(turn, 'resumes on its own'));
  assert.equal(data(turn, 'Reply review'), undefined);

  // Taken by a turn, the next pause is a new event.
  assert.deepEqual(
    f.tickets.recordReplyReviewPause({
      reason: 'budget',
      spentUsd: 6,
      budgetUsd: 5,
    }),
    { ticketIds: [configured.id] },
  );
  assert.equal(pauses().length, 2);
});

test('taskTickets lists the existing tickets a task belongs to', (t) => {
  const f = setup(t);
  const work = f.ticket('Work');
  const named = f.ticket('Named');
  const task = {
    adapterId: workAdapterId,
    chatId: String(work.id),
    id: 'task-1',
    createdAt: 1,
    finishedAt: null,
    startedAt: null,
    status: 'completed' as const,
    sourceMessageId: 'missing',
    agentId: null,
    model: null,
  };
  f.store.createTask(task);
  assert.deepEqual(
    taskTickets(f.store, task, [
      {
        name: 'ticket.get',
        args: `{"tickets":[],"ticket":"#${named.id}"}`,
      },
      { name: 'ticket.get', args: '{"ticket":999}' },
      { name: 'rules.write', args: `{"ticket":${named.id + 5}}` },
    ] as never),
    [work.id, named.id].sort((a, b) => a - b),
  );
  assert.deepEqual(taskTickets(f.store, task), [work.id]);
});
