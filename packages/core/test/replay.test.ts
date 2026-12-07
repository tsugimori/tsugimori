import type { AgentRequest, PluginDefinition } from '@tsugimori/plugin-sdk';

import { workAdapterId } from '@tsugimori/storage';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import type { ReplayEntry, ReplayMessage } from '../test-support/replay.ts';

import {
  compareExpected,
  parseReplayInput,
  planReplay,
  renderMarkdown,
  replayAgentOptions,
  resolveReply,
  resolveTicketKey,
  runReplay,
  summarize,
  titleSimilarity,
} from '../test-support/replay.ts';

const thread: ReplayMessage[] = parseReplayInput([
  {
    id: 10,
    from: 'owner',
    date: '2026-12-06T01:00:00Z',
    replyTo: 1,
    text: 'a',
  },
  {
    id: 11,
    from: 'bot:tsm',
    date: '2026-12-06T01:00:05Z',
    replyTo: 10,
    text: 'b',
  },
  {
    id: 12,
    from: 'alice',
    date: '2026-12-06T01:01:00Z',
    replyTo: 11,
    text: 'c',
  },
  {
    id: 13,
    from: 'owner',
    date: '2026-12-06T01:02:00Z',
    replyTo: 12,
    text: 'd',
  },
  {
    id: 14,
    from: 'bot:tsm',
    date: '2026-12-06T01:02:05Z',
    replyTo: 13,
    text: 'e',
  },
  {
    id: 15,
    from: 'bot:tsm',
    date: '2026-12-06T01:02:06Z',
    replyTo: null,
    text: 'f',
  },
  {
    id: 16,
    from: 'owner',
    date: '2026-12-06T01:03:00Z',
    replyTo: 15,
    text: 'g',
  },
  {
    id: 17,
    from: 'owner',
    date: '2026-12-06T01:04:00Z',
    replyTo: 99,
    text: 'h',
  },
]);

test('replay input is validated and IDs become strings', () => {
  assert.equal(thread[0]!.id, '10');
  assert.equal(thread[0]!.replyTo, '1');
  assert.throws(() => parseReplayInput({}), /JSON array/u);
  assert.throws(
    () =>
      parseReplayInput([
        { id: 1, from: 'a', date: 'x', replyTo: null, text: '' },
        { id: 1, from: 'a', date: 'x', replyTo: null, text: '' },
      ]),
    /duplicate id 1/u,
  );
  assert.throws(
    () => parseReplayInput([{ id: 1, date: 'x', text: '' }]),
    /from must be a string/u,
  );
});

test('the plan feeds user messages and maps replies to replayed messages', () => {
  const plan = planReplay(thread, { root: '1' });
  assert.deepEqual(
    plan.map(({ id, reply }) => [id, reply]),
    [
      // A reply to the thread root is no reply.
      ['10', undefined],
      // A reply to a bot message replies to the answer of the user message before it.
      ['12', { kind: 'reply', answers: '10' }],
      ['13', { kind: 'message', id: '12' }],
      // Two bot messages in a row both answer message 13.
      ['16', { kind: 'reply', answers: '13' }],
      // An unknown target is no reply.
      ['17', undefined],
    ],
  );
  // Without the root, a reply to an ID outside the input is still no reply.
  assert.equal(planReplay(thread)[0]!.reply, undefined);
});

test('the plan honours the range and does not reply to skipped messages', () => {
  const plan = planReplay(thread, { from: '12', to: '16', limit: 2 });
  assert.deepEqual(
    plan.map(({ id, reply }) => [id, reply]),
    [
      // Message 10 is not replayed, so its answer is unknown.
      ['12', undefined],
      ['13', { kind: 'message', id: '12' }],
    ],
  );
  assert.throws(() => planReplay(thread, { from: '5' }), /not in the input/u);
  assert.throws(() => planReplay(thread, { limit: 0 }), /positive/u);
});

test('planned replies resolve to replayed message IDs', () => {
  const texts = new Map([['12', 'c']]);
  const replies = new Map([['10', { messageId: 'reply-1', text: 'Done' }]]);
  assert.deepEqual(
    resolveReply({ kind: 'message', id: '12' }, texts, replies),
    { id: '12', text: 'c', bot: false },
  );
  assert.deepEqual(
    resolveReply({ kind: 'reply', answers: '10' }, texts, replies),
    { id: 'reply-1', text: 'Done', bot: true },
  );
  // The turn of message 13 sent no reply.
  assert.equal(
    resolveReply({ kind: 'reply', answers: '13' }, texts, replies),
    undefined,
  );
  assert.equal(resolveReply(undefined, texts, replies), undefined);
});

function entry(
  id: string,
  tickets: number[],
  ticketBytes: number,
  inputBytes: number,
  firstReplyMs: number | null,
): ReplayEntry {
  return {
    id,
    from: 'owner',
    date: '',
    text: `message ${id}`,
    role: 'owner',
    replyTo: null,
    tickets,
    ticketsAfterTurn: tickets,
    context: {
      inputBytes,
      inputTokens: Math.ceil(inputBytes / 4),
      ticketBytes,
      ticketTokens: Math.ceil(ticketBytes / 4),
      withoutTicketsBytes: inputBytes - ticketBytes,
    },
    latency: {
      firstReplyMs,
      finishedMs: firstReplyMs === null ? null : firstReplyMs + 100,
    },
    replies: firstReplyMs === null ? [] : [{ messageId: 'r', text: 'ok' }],
    unansweredApprovals: [],
    tasks: [
      {
        id: `task-${id}`,
        chat: { adapterId: 'replay-main', chatId: 'replay' },
        status: 'completed',
        finishedAt: 0,
        inputBytes,
        ticketBytes,
        ticketBlocks: ticketBytes ? 2 : 0,
        ticketCalls: [],
      },
    ],
  };
}

const tickets = [
  {
    id: 1,
    kind: 'dev',
    parentId: null,
    status: 'discussing',
    title: '重播工具',
  },
  {
    id: 2,
    kind: 'dev',
    parentId: null,
    status: 'todo',
    title: 'Fix login redirect',
  },
];

test('totals aggregate context bytes and latency percentiles', () => {
  const entries = [
    entry('1', [1], 0, 1000, 1000),
    entry('2', [1], 200, 1200, 3000),
    entry('3', [], 300, 1300, null),
    entry('4', [2], 500, 1500, 2000),
  ];
  const totals = summarize(entries, tickets);
  assert.equal(totals.messages, 4);
  assert.equal(totals.messagesWithTurn, 4);
  assert.equal(totals.messagesWithReply, 3);
  assert.equal(totals.messagesInTickets, 3);
  assert.equal(totals.ticketsOpened, 2);
  assert.deepEqual(totals.ticketBytes, {
    count: 4,
    sum: 1000,
    p50: 200,
    p90: 500,
    max: 500,
  });
  assert.equal(totals.ticketShare, 1000 / 5000);
  assert.deepEqual(totals.firstReplyMs, {
    count: 3,
    sum: 6000,
    p50: 2000,
    p90: 3000,
    max: 3000,
  });
  assert.equal(totals.finishedMs.max, 3100);
  const markdown = renderMarkdown({
    run: {
      agent: 'claude',
      model: null,
      dev: 'current',
      owner: 'owner',
      range: {},
      startedAt: 's',
      finishedAt: 'f',
    },
    tickets,
    messages: entries,
    totals,
    logs: [],
    comparison: compareExpected(entries, tickets, {
      '1': ['重播工具'],
      '3': ['login'],
    }),
  });
  assert.match(
    markdown,
    /\| 1 \| owner \| message 1 \| #1 重播工具 \| 0 \/ 1000 \| 1\.0 s \| 1\.1 s \|/u,
  );
  assert.match(
    markdown,
    /\| 3 \| owner \| message 3 \| – ✗ \| 300 \/ 1300 \| – \| – \|/u,
  );
  assert.match(
    markdown,
    /Labeled: 2; correct: 1; misclassified: 1; unresolved keys: `login`/u,
  );
});

test('ticket keys match by explicit mapping or by title similarity', () => {
  assert.equal(
    titleSimilarity('Fix login redirect', 'fix the login redirect'),
    0.8484848484848485,
  );
  assert.equal(resolveTicketKey('login redirect fix', tickets), 2);
  assert.equal(resolveTicketKey('重播', tickets), 1);
  assert.equal(resolveTicketKey('weather', tickets), undefined);
  assert.equal(resolveTicketKey('weather', tickets, { weather: 2 }), 2);
  const entries = [
    entry('1', [1], 0, 10, null),
    entry('2', [], 0, 10, null),
    entry('3', [2], 0, 10, null),
    entry('4', [1], 0, 10, null),
  ];
  const result = compareExpected(
    entries,
    tickets,
    { '1': ['replay'], '2': [], '3': ['Fix login redirect'], '4': [] },
    { replay: 1 },
  );
  assert.equal(result.labeled, 4);
  assert.equal(result.correct, 3);
  assert.deepEqual(
    result.items.filter(({ ok }) => !ok).map(({ id }) => id),
    ['4'],
  );
});

/** A fake agent that runs `open <title>` and `attach <ticket> <id>` commands. */
function fakeAgent(turns: AgentRequest[]): PluginDefinition {
  return {
    name: 'fake-agent',
    agents: {
      fake: ({ id }) => ({
        id,
        kind: 'fake',
        loop: 'external',
        start: () => Promise.resolve(),
        stop: () => Promise.resolve(),
        async *run(request) {
          turns.push(request);
          const prompt =
            request.context.findLast(({ source }) => source === 'message')
              ?.content ?? '';
          const tool = (name: string) =>
            request.tools.find((candidate) => candidate.name === name)!;
          const open = /^open (.+)$/u.exec(prompt);
          if (open)
            await tool('ticket.open').run({ kind: 'dev', title: open[1] });
          const attach = /^attach (\d+) (\S+)$/u.exec(prompt);
          if (attach)
            await tool('ticket.attach_messages').run({
              ticket: Number(attach[1]),
              messageIds: [attach[2]],
            });
          if (prompt === 'guarded')
            await tool('guarded_tool')
              .run({ id: 'x' })
              .catch(() => {});
          // A deferred card: the turn goes on and the card stays pending.
          if (prompt === 'write rule')
            await tool('rules.write').run({
              path: 'rules/style.md',
              text: 'Be brief.\n',
            });
          yield { type: 'text.final', text: 'Done' };
        },
      }),
    },
    tools: [
      {
        name: 'guarded_tool',
        description: 'A permission-gated test operation',
        schema: { type: 'object', properties: { id: { type: 'string' } } },
        permission: {
          action: 'test.use',
          describe: () => 'Use the test tool',
          resource: () => ({ type: 'project', id: 'x' }),
        },
        run: () => Promise.resolve('used'),
      },
    ],
  };
}

async function sourceWorkspace(t: TestContext) {
  const source = await mkdtemp(join(tmpdir(), 'tsugimori-replay-source-'));
  t.after(() => rm(source, { recursive: true, force: true }));
  await writeFile(
    join(source, 'tsugimori.json'),
    JSON.stringify({
      agents: [{ id: 'test', kind: 'fake', model: 'first' }],
      defaultAgent: 'test',
      notifications: { startup: false },
    }),
  );
  await writeFile(join(source, 'AGENTS.md'), 'Be brief.\n');
  await mkdir(join(source, 'agents', 'test', 'home'), { recursive: true });
  return source;
}

test('a replay runs the real pipeline and reports tickets, context and latency', async (t) => {
  const source = await sourceWorkspace(t);
  const turns: AgentRequest[] = [];
  const progress: string[] = [];
  const streamed: string[] = [];
  const report = await runReplay({
    source,
    owner: 'owner',
    dev: 'current',
    model: 'second',
    plugins: [fakeAgent(turns)],
    progress: (line) => progress.push(line),
    // Each entry arrives before its progress line, so before the next message.
    onEntry: (entry) => {
      assert.equal(progress.length, streamed.length);
      streamed.push(JSON.stringify(entry));
    },
    range: { root: '1' },
    messages: parseReplayInput([
      { id: 10, from: 'owner', date: 'd', replyTo: 1, text: 'open Fix login' },
      { id: 11, from: 'bot:tsm', date: 'd', replyTo: 10, text: 'opened #1' },
      { id: 12, from: 'alice', date: 'd', replyTo: null, text: 'attach 1 12' },
      { id: 13, from: 'owner', date: 'd', replyTo: 11, text: 'more on login' },
      { id: 14, from: 'owner', date: 'd', replyTo: null, text: 'unrelated' },
    ]),
  });
  assert.equal(report.run.agent, 'test');
  assert.equal(report.run.model, 'second');
  assert.equal(report.run.dev, 'current');
  assert.equal(progress.length, 4);
  assert.deepEqual(
    streamed.map((line) => JSON.parse(line) as ReplayEntry),
    report.messages.map((entry) => ({ ...entry, tickets: [] })),
  );
  assert.deepEqual(
    report.tickets.map(({ id, title }) => [id, title]),
    [[1, 'Fix login']],
  );
  const [opened, member, threaded, unrelated] = report.messages;
  assert.deepEqual(
    report.messages.map(({ id, tickets }) => [id, tickets]),
    [
      ['10', [1]],
      ['12', [1]],
      ['13', [1]],
      ['14', []],
    ],
  );
  // The workspace guideline files reach the agent.
  assert.ok(
    turns[0]!.context.some(({ content }) => content.includes('Be brief.')),
  );

  assert.equal(opened!.replyTo, null);
  assert.equal(opened!.tasks[0]!.ticketCalls[0]!.name, 'ticket.open');
  assert.equal(opened!.context.ticketBytes, 0);
  assert.ok(opened!.context.inputBytes > 0);
  assert.equal(opened!.replies[0]!.text, 'Done');
  assert.ok(opened!.latency.firstReplyMs! >= 0);
  assert.ok(opened!.latency.finishedMs! >= opened!.latency.firstReplyMs!);

  // In chat mode a member's turn lists only the member's own reports.
  assert.equal(member!.role, 'member');
  assert.equal(member!.context.ticketBytes, 0);
  assert.equal(
    member!.context.withoutTicketsBytes,
    member!.context.inputBytes - member!.context.ticketBytes,
  );
  assert.equal(
    member!.tasks[0]!.ticketCalls[0]!.name,
    'ticket.attach_messages',
  );

  // A reply to the original bot message replies to the replayed answer of 10,
  // which belongs to the ticket, so the turn runs in the ticket's work chat.
  assert.deepEqual(threaded!.replyTo, {
    original: '11',
    replayed: opened!.replies[0]!.messageId,
  });
  assert.equal(threaded!.tasks[0]!.chat.adapterId, workAdapterId);
  assert.ok(threaded!.context.ticketBytes > 0);

  // In chat mode the owner's ordinary turn carries no ticket list.
  assert.equal(unrelated!.context.ticketBytes, 0);
  assert.equal(report.totals.messagesInTickets, 3);
  assert.equal(report.totals.ticketBytes.count, 4);
  assert.match(
    renderMarkdown(report),
    /\| 13 \| owner \| more on login \| #1 Fix login \|/u,
  );
});

test('a replay stops turns that wait for an approval nobody can give', async (t) => {
  const source = await sourceWorkspace(t);
  const report = await runReplay({
    source,
    owner: 'owner',
    dev: 'current',
    plugins: [fakeAgent([])],
    messages: parseReplayInput([
      { id: 1, from: 'alice', date: 'd', replyTo: null, text: 'guarded' },
      { id: 2, from: 'owner', date: 'd', replyTo: null, text: 'next' },
    ]),
  });
  const [guarded, next] = report.messages;
  assert.deepEqual(
    guarded!.unansweredApprovals.map(({ action }) => action),
    ['test.use'],
  );
  assert.equal(next!.replies[0]!.text, 'Done');
});

test('a replay records a card left pending after its turn and moves on', async (t) => {
  const source = await sourceWorkspace(t);
  const report = await runReplay({
    source,
    owner: 'owner',
    dev: 'current',
    plugins: [fakeAgent([])],
    messages: parseReplayInput([
      { id: 1, from: 'alice', date: 'd', replyTo: null, text: 'write rule' },
      { id: 2, from: 'owner', date: 'd', replyTo: null, text: 'next' },
    ]),
  });
  const [written, next] = report.messages;
  assert.equal(written!.tasks[0]!.status, 'sent');
  assert.equal(written!.replies.at(-1)!.text, 'Done');
  assert.deepEqual(
    written!.unansweredApprovals.map(({ action }) => action),
    ['rules.write'],
  );
  assert.deepEqual(next!.unansweredApprovals, []);
  assert.equal(next!.replies[0]!.text, 'Done');
});

test('the replay agent signs in with the source home, not a copy', () => {
  assert.deepEqual(
    replayAgentOptions('/src/ws', {
      id: 'claude',
      kind: 'claude-sdk',
      options: { tokenEnv: null },
    }),
    { tokenEnv: null, claudeHome: '/src/ws/agents/claude/home' },
  );
  assert.deepEqual(
    replayAgentOptions('/src/ws', {
      id: 'codex',
      kind: 'codex',
      options: { codexHome: '/srv/codex-home' },
    }),
    { codexHome: '/srv/codex-home' },
  );
  assert.equal(
    replayAgentOptions('/src/ws', { id: 'x', kind: 'fake' }),
    undefined,
  );
});
