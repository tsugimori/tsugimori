import type {
  AgentRequest,
  InboundMessage,
  OutboundMessage,
  PlatformAdapter,
} from '@tsugimori/plugin-sdk';

import { SqliteStore } from '@tsugimori/storage-sqlite';
import { Tracer } from '@tsugimori/trace';
import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import type { HookRunner } from '../src/hooks.ts';

import { ChatForgetting, parseForgetArgs } from '../src/forgot.ts';
import { ForgottenMessages } from '../src/outbound-record.ts';
import { Outbound } from '../src/outbound.ts';
import { evidenceWithout } from '../src/tickets.ts';
import { mirrorId, workChat } from '../src/work-adapter.ts';
import {
  adapterId,
  chat,
  fixture,
  inbound,
  until,
} from './fixtures/gateway.ts';

const group = { chatKind: 'group' } as const;
const member = { ...group, userId: 'member' };
const operator = { ...group, userId: 'operator' };

/** Sent text without the Markdown that inline code adds. */
function plain(message: OutboundMessage | undefined) {
  return (message?.text ?? '').replace(/\\(.)/gu, '$1').replaceAll('`', '');
}

function replyTo(id: string, overrides: Partial<InboundMessage> = {}) {
  return { replyTo: { id }, ...overrides };
}

async function replyingFixture(t: Parameters<typeof fixture>[0]) {
  const requests: AgentRequest[] = [];
  const f = await fixture(t, async function* (request) {
    requests.push(request);
    yield { type: 'sessionId', sessionId: `backend-${requests.length}` };
    yield { type: 'text.final', text: 'reply' };
  });
  return { ...f, requests };
}

async function press(
  platform: Awaited<ReturnType<typeof fixture>>['platform'],
  card: OutboundMessage & { messageId: string },
  label: string,
  userId = 'owner',
) {
  const button = card.buttons?.find((entry) => entry.label === label);
  assert.ok(button, `button ${label}`);
  await platform.emit({
    type: 'callback',
    callbackId: button.id,
    chatId: card.chatId,
    messageId: card.messageId,
    queryId: `query-${button.id}`,
    threadId: card.threadId,
    userId,
  });
}

async function grant(path: string, userId: string, items: string[]) {
  const config = join(
    dirname(path),
    'chats',
    adapterId,
    chat.chatId,
    '.config',
  );
  await mkdir(config, { recursive: true });
  await writeFile(
    join(config, 'permissions.json'),
    JSON.stringify({ grants: [{ user: `${adapterId}:${userId}`, items }] }),
  );
}

test('parses /forgot scopes', () => {
  assert.deepEqual(parseForgetArgs('', true), {
    scope: 'reply',
    confirmed: true,
  });
  assert.deepEqual(parseForgetArgs('thread', true), {
    scope: 'thread',
    confirmed: true,
  });
  assert.deepEqual(parseForgetArgs('session', false), {
    scope: 'session',
    confirmed: false,
  });
  assert.deepEqual(parseForgetArgs('all confirm', true), {
    scope: 'all',
    confirmed: true,
  });
  assert.equal(parseForgetArgs('', false), undefined);
  assert.equal(parseForgetArgs('thread', false), undefined);
  assert.equal(parseForgetArgs('thread confirm', true), undefined);
  assert.equal(parseForgetArgs('all now', false), undefined);
  assert.equal(parseForgetArgs('everything', true), undefined);
});

test('evidenceWithout removes entries and retitles the artifact', () => {
  const entry = (id: string, text: string) =>
    [`### ${id}`, '- Chat: a/b', '- Sender: Ann', '', text].join('\n');
  const body = [
    entry('a/b/1', 'First line\nmore'),
    entry('a/b/2', '### not a header\nSecond'),
    entry('a/b/3', 'Third'),
  ].join('\n\n');
  assert.equal(
    evidenceWithout(new Set(['a/b/9']), { body, title: 'First line' }),
    undefined,
  );
  assert.deepEqual(
    evidenceWithout(new Set(['a/b/1', 'a/b/3']), { body, title: 'First line' }),
    {
      body: entry('a/b/2', '### not a header\nSecond'),
      title: '### not a header',
    },
  );
  assert.deepEqual(
    evidenceWithout(new Set(['a/b/2']), { body, title: 'First line' }),
    {
      body: [entry('a/b/1', 'First line\nmore'), entry('a/b/3', 'Third')].join(
        '\n\n',
      ),
      title: 'First line',
    },
  );
  assert.equal(
    evidenceWithout(new Set(['a/b/1', 'a/b/2', 'a/b/3']), {
      body,
      title: 'First line',
    }),
    null,
  );
});

test('/forgot as a reply deletes the message, its task records and evidence, and resets the session', async (t) => {
  const f = await replyingFixture(t);
  const { gateway, platform, store, trace } = f;
  await platform.emit(inbound('first', 'Secret one'));
  await gateway.idle();
  await platform.emit(inbound('second', 'Keep this'));
  await gateway.idle();
  const task = store
    .listChatTasks(chat)
    .find(({ sourceMessageId }) => sourceMessageId === 'first');
  assert.ok(task);
  await trace.flush();
  assert.ok(store.taskTrace(task.id).length);
  assert.ok(store.getSession(chat, 'test'));

  const ticket = store.createTicket({
    kind: 'ops',
    title: 'Evidence holder',
    status: 'todo',
    parentId: null,
    project: null,
    originAdapterId: null,
    originChatId: null,
    originMessageId: null,
    visibility: 'owner',
    mixed: false,
    homeAdapterId: null,
    homeChatId: null,
    createdAt: 1,
    updatedAt: 1,
    closedAt: null,
  });
  const evidence = (id: string, text: string) =>
    [`### ${adapterId}/${chat.chatId}/${id}`, '- Chat: x', '', text].join('\n');
  store.addTicketArtifact({
    ticketId: ticket.id,
    kind: 'evidence',
    title: 'Secret one',
    body: [
      evidence('first', 'Secret one'),
      evidence('second', 'Keep this'),
    ].join('\n\n'),
    blobSha256: null,
    approvedAt: null,
    approvedBy: null,
    createdAt: 1,
  });
  store.addTicketArtifact({
    ticketId: ticket.id,
    kind: 'evidence',
    title: 'Secret one',
    body: evidence('first', 'Secret one'),
    blobSha256: null,
    approvedAt: null,
    approvedBy: null,
    createdAt: 2,
  });

  await platform.emit(inbound('missing', '/forgot', replyTo('unknown')));
  assert.equal(
    platform.sent.at(-1)?.text,
    'The replied-to message is not in this chat’s records.',
  );

  await platform.emit(inbound('forget', '/forgot', replyTo('first')));
  assert.equal(store.getMessage(chat, 'first'), undefined);
  assert.equal(store.getMessage(chat, 'second')?.text, 'Keep this');
  assert.equal(store.getTask(task.id), undefined);
  assert.deepEqual(store.taskTrace(task.id), []);
  assert.deepEqual(store.taskToolCalls([task.id]), []);
  assert.equal(store.getSession(chat, 'test'), undefined);
  assert.deepEqual(
    store
      .ticketArtifacts(ticket.id)
      .map(({ body, title }) => ({ body, title })),
    [{ body: evidence('second', 'Keep this'), title: 'Keep this' }],
  );
  assert.equal(
    platform.sent.at(-1)?.text,
    'Deleted · messages: 1 · tasks: 1 · files: 0 · evidence entries: 2 · quotes removed: 1\nYour next message will use a new session.',
  );
  assert.equal(platform.sent.at(-1)?.replyTo, 'forget');
  const span = trace.recent.findLast(({ name }) => name === 'chat.forgot');
  assert.equal(span?.attrs.scope, 'reply');
  assert.equal(span?.attrs.messages, 1);
  assert.equal(span?.attrs.tasks, 1);
  const log = f.logs.findLast(({ event }) => event === 'chat.forgot');
  assert.equal(log?.counts?.messages, 1);
  assert.equal(log?.counts?.tasks, 1);

  await platform.emit(inbound('after', 'Next'));
  await gateway.idle();
  const next = f.requests.at(-1)!;
  assert.equal(next.resumeSessionId, undefined);
  assert.doesNotMatch(JSON.stringify(next.context), /Secret one/);
  assert.match(JSON.stringify(next.context), /Keep this/);
});

test('/forgot deletes files that attachment.get downloaded from the message', async (t) => {
  const f = await replyingFixture(t);
  const { gateway, platform, store } = f;
  await platform.emit(inbound('photo', 'Photo'));
  await platform.emit(inbound('other', 'Other'));
  await gateway.idle();
  const workdir = await realpath(
    join(dirname(f.path), 'chats', adapterId, chat.chatId),
  );
  const download = join(workdir, 'attachment-1.pdf');
  const kept = join(workdir, 'attachment-2.pdf');
  const outside = join(dirname(f.path), 'attachment-3.pdf');
  for (const path of [download, kept, outside]) await writeFile(path, 'pdf');
  const [task] = store.listChatTasks(chat);
  store.createToolCall({
    taskId: task!.id,
    approvalId: null,
    name: 'attachment.get',
    callId: null,
    startedAt: 1,
    endedAt: 2,
    status: 'ok',
    args: null,
    result: JSON.stringify({
      items: [
        { messageId: 'photo', index: 0, path: download },
        { messageId: 'other', index: 0, path: kept },
        { messageId: 'photo', index: 1, path: outside },
      ],
    }),
  });
  await platform.emit(inbound('forget', '/forgot', replyTo('photo')));
  assert.match(platform.sent.at(-1)?.text ?? '', / files: 1 /u);
  await assert.rejects(stat(download), { code: 'ENOENT' });
  await stat(kept);
  await stat(outside);
});

test('/forgot thread deletes the reply chain above the replied message', async (t) => {
  const { gateway, platform, store } = await replyingFixture(t);
  for (const [id, text, parent] of [
    ['root', 'Root'],
    ['middle', 'Middle', 'root'],
    ['leaf', 'Leaf', 'middle'],
    ['other', 'Other'],
  ] as const) {
    await platform.emit(inbound(id, text, parent ? replyTo(parent) : {}));
    await gateway.idle();
  }
  await platform.emit(inbound('forget', '/forgot thread', replyTo('leaf')));
  for (const id of ['root', 'middle', 'leaf'])
    assert.equal(store.getMessage(chat, id), undefined, id);
  assert.equal(store.getMessage(chat, 'other')?.text, 'Other');
  assert.match(
    platform.sent.at(-1)?.text ?? '',
    /^Deleted · messages: 3 · tasks: 3 /,
  );
});

test('/forgot session asks for confirmation and deletes only the current session', async (t) => {
  const { platform, store } = await replyingFixture(t);
  await platform.emit(inbound('old', 'Before the reset', group));
  await platform.emit(inbound('reset', '/new', group));
  await platform.emit(inbound('one', 'Session one', group));
  await platform.emit(inbound('two', 'Session two', group));
  const count = store
    .listChatMessages(chat)
    .filter(({ seq }) => seq > store.getMessage(chat, 'reset')!.seq).length;

  await platform.emit(inbound('forget', '/forgot session', group));
  const card = platform.sent.at(-1)!;
  assert.match(
    plain(card),
    new RegExp(
      `^Delete this session’s records \\(since the last /new\\)\\?\\nMessages: ${count}\\nTime: \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d – \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d\\n`,
      'u',
    ),
  );
  assert.deepEqual(
    card.buttons?.map(({ label }) => label),
    ['Delete', 'Cancel'],
  );
  assert.equal(store.getMessage(chat, 'one')?.text, 'Session one');

  await press(platform, card, 'Delete');
  assert.equal(store.getMessage(chat, 'one'), undefined);
  assert.equal(store.getMessage(chat, 'two'), undefined);
  assert.equal(store.getMessage(chat, 'old')?.text, 'Before the reset');
  assert.equal(store.getMessage(chat, 'reset')?.text, '/new');
  assert.equal(store.getMessage(chat, 'forget')?.text, '/forgot session');
});

test('/forgot all can be cancelled, then deletes every record and drops the summary', async (t) => {
  const { platform, store } = await replyingFixture(t);
  await platform.emit(inbound('one', 'One', group));
  await platform.emit(inbound('two', 'Two', group));
  const summary = store.beginSummary(chat);
  assert.ok(
    store.saveSummary({
      ...summary,
      text: 'Summary of One',
      throughSeq: store.getMessage(chat, 'one')!.seq,
    }),
  );

  await platform.emit(inbound('forget', '/forgot all', group));
  const card = platform.sent.at(-1)!;
  assert.match(
    plain(card),
    /^Delete every record of this chat\?\nMessages: 2\n/u,
  );
  await press(platform, card, 'Cancel');
  assert.equal(store.getMessage(chat, 'one')?.text, 'One');
  assert.equal(store.getSummary(chat)?.text, 'Summary of One');

  await platform.emit(inbound('confirm', '/forgot all confirm', group));
  assert.equal(store.getMessage(chat, 'one'), undefined);
  assert.equal(store.getMessage(chat, 'two'), undefined);
  assert.equal(store.getMessage(chat, 'forget'), undefined);
  assert.equal(store.getMessage(chat, 'confirm')?.text, '/forgot all confirm');
  assert.equal(store.getSummary(chat), undefined);
  assert.match(platform.sent.at(-1)?.text ?? '', /^Deleted · messages: \d+ /u);
});

test('/forgot permissions: members delete only their own messages, operators need forgot', async (t) => {
  const f = await replyingFixture(t);
  const { platform, store } = f;
  await platform.emit(inbound('allow', '/allowlist add', group));
  await platform.emit(inbound('owner-msg', 'Owner text', group));
  await platform.emit(inbound('member-msg', 'Member text', member));
  await platform.emit(inbound('member-a', 'Member A', member));
  await platform.emit(
    inbound('owner-b', 'Owner B', { ...group, ...replyTo('member-a') }),
  );
  await platform.emit(
    inbound('member-c', 'Member C', { ...member, ...replyTo('owner-b') }),
  );

  await platform.emit(
    inbound('m1', '/forgot', { ...member, ...replyTo('owner-msg') }),
  );
  assert.equal(
    platform.sent.at(-1)?.text,
    'You can delete only messages you sent.',
  );
  assert.equal(store.getMessage(chat, 'owner-msg')?.text, 'Owner text');

  await platform.emit(
    inbound('m2', '/forgot', { ...member, ...replyTo('member-msg') }),
  );
  assert.equal(store.getMessage(chat, 'member-msg'), undefined);

  await platform.emit(
    inbound('m3', '/forgot thread', { ...member, ...replyTo('member-c') }),
  );
  assert.equal(store.getMessage(chat, 'member-a'), undefined);
  assert.equal(store.getMessage(chat, 'member-c'), undefined);
  assert.equal(store.getMessage(chat, 'owner-b')?.text, 'Owner B');

  for (const [id, text] of [
    ['m4', '/forgot session'],
    ['m5', '/forgot all confirm'],
  ] as const) {
    await platform.emit(inbound(id, text, member));
    assert.equal(
      plain(platform.sent.at(-1)),
      'Deleting a whole session or chat needs the owner or the forgot permission.',
    );
  }
  assert.equal(store.getMessage(chat, 'owner-msg')?.text, 'Owner text');

  // Operators without the grant are ordinary members here.
  await grant(f.path, 'operator', ['/stop']);
  await platform.emit(
    inbound('o1', '/forgot', { ...operator, ...replyTo('owner-msg') }),
  );
  assert.equal(
    platform.sent.at(-1)?.text,
    'You can delete only messages you sent.',
  );

  await grant(f.path, 'operator', ['forgot']);
  await platform.emit(
    inbound('o2', '/forgot', { ...operator, ...replyTo('owner-msg') }),
  );
  assert.equal(store.getMessage(chat, 'owner-msg'), undefined);
  await platform.emit(inbound('o3', '/forgot all', operator));
  const card = platform.sent.at(-1)!;
  assert.match(plain(card), /^Delete every record of this chat\?/u);
  await press(platform, card, 'Delete', 'member');
  assert.equal(store.getMessage(chat, 'owner-b')?.text, 'Owner B');
  await press(platform, card, 'Delete', 'operator');
  assert.equal(store.getMessage(chat, 'owner-b'), undefined);

  await platform.emit(inbound('help', '/help', member));
  assert.match(platform.sent.at(-1)?.text ?? '', /\/forgot/u);
});

test('/forgot refuses while a task is running in the chat', async (t) => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  const { gateway, platform, store } = await fixture(t, async function* () {
    started.resolve();
    await release.promise;
    yield { type: 'text.final', text: 'done' };
  });
  await platform.emit(inbound('busy', 'Long work'));
  await started.promise;
  await platform.emit(inbound('forget', '/forgot all confirm'));
  assert.equal(
    platform.sent.at(-1)?.text,
    'A task is still running in this chat. Try /forgot when it finishes.',
  );
  await platform.emit(inbound('forget-reply', '/forgot', replyTo('busy')));
  assert.equal(
    platform.sent.at(-1)?.text,
    'A task is still running in this chat. Try /forgot when it finishes.',
  );
  assert.equal(store.getMessage(chat, 'busy')?.text, 'Long work');
  release.resolve();
  await gateway.idle();
});

test('/forgot recomputes the summary without the deleted message before the next session', async (t) => {
  const order: string[] = [];
  const summaries: AgentRequest[] = [];
  const turns: AgentRequest[] = [];
  // Open until the test holds back the recomputation.
  let gate = Promise.withResolvers<void>();
  gate.resolve();
  const f = await fixture(
    t,
    async function* (request) {
      if (request.purpose === 'summary') {
        summaries.push(request);
        await gate.promise;
        order.push('summary');
        yield { type: 'text.final', text: `Summary ${summaries.length}` };
        return;
      }
      if (request.purpose) return;
      turns.push(request);
      order.push('turn');
      yield { type: 'sessionId', sessionId: `backend-${turns.length}` };
      yield { type: 'text.final', text: 'reply' };
    },
    true,
    { context: { recentMessages: 2, summary: { minMessages: 2 } } },
  );
  const { platform, store } = f;
  for (const id of ['one', 'two', 'three', 'four'])
    await platform.emit(inbound(id, `Message ${id}`, group));
  await platform.emit(
    inbound('trigger', 'Summarize', { ...group, mentionsBot: true }),
  );
  await f.gateway.idle();
  await until(t, () => store.getSummary(chat)?.text === 'Summary 1');
  assert.match(JSON.stringify(summaries[0]!.context), /Message two/);

  gate = Promise.withResolvers<void>();
  await platform.emit(
    inbound('forget', '/forgot', { ...group, ...replyTo('two') }),
  );
  assert.equal(store.getMessage(chat, 'two'), undefined);
  assert.equal(store.getSummary(chat)?.text, '');
  assert.equal(store.getSession(chat, 'test'), undefined);

  await until(t, () => summaries.length === 2);
  order.length = 0;
  await platform.emit(
    inbound('next', 'Continue', { ...group, mentionsBot: true }),
  );
  gate.resolve();
  await f.gateway.idle();
  assert.deepEqual(order.slice(0, 2), ['summary', 'turn']);
  assert.doesNotMatch(JSON.stringify(summaries[1]!.context), /Message two/);
  assert.match(JSON.stringify(summaries[1]!.context), /Message one/);
  const next = turns.at(-1)!;
  assert.equal(next.resumeSessionId, undefined);
  assert.ok(next.context.some(({ content }) => content === 'Summary 2'));
  assert.doesNotMatch(JSON.stringify(next.context), /Message two/);
});

test('/forgot deletes quoted copies, ticket work chat copies and hosted media files', async () => {
  const store = new SqliteStore(':memory:');
  const trace = new Tracer(store, { ringSize: 50 });
  const line = { adapterId: 'line-main', chatId: 'room' };
  const other = { adapterId: 'line-main', chatId: 'elsewhere' };
  const work = workChat(5);
  const user = (adapterId: string) => ({
    adapterId,
    userId: 'ann',
    display: 'Ann',
  });
  const inboundRecord = (
    chatRef: typeof line,
    messageId: string,
    text: string,
    extra: { metadata?: object; raw?: unknown } = {},
  ) =>
    store.recordInbound(
      { ...chatRef, kind: 'group', title: null },
      user(chatRef.adapterId),
      {
        ...chatRef,
        direction: 'inbound',
        messageId,
        userId: 'ann',
        replyTo: null,
        threadId: null,
        text,
        raw: extra.raw ?? null,
        metadata: extra.metadata ?? null,
      },
    )!;
  const quote = (id: string) => ({
    replyTo: {
      id,
      text: 'Secret one',
      sender: { name: 'Ann' },
      replyChain: [
        { id: 'secret', text: 'Secret one' },
        { id: 'kept', text: 'Kept' },
      ],
    },
  });
  const secret = inboundRecord(line, 'secret', 'Secret one');
  inboundRecord(line, 'kept', 'Kept');
  const quoting = inboundRecord(line, 'quoting', 'About that', {
    metadata: quote('secret'),
    raw: { quoted: 'Secret one' },
  });
  store.recordOutbound({
    ...line,
    direction: 'outbound',
    messageId: 'photo',
    userId: null,
    replyTo: null,
    threadId: null,
    text: '[image]',
    raw: null,
    metadata: { hostedMedia: ['https://hooks.example/media/a/token'] },
  });
  const photo = store.getMessage(line, 'photo')!;
  // Ticket copies: the message itself, a message quoting it, and another
  // chat's message whose reply chain uses the same platform ID.
  const mirrorOf = (messageId: string) => mirrorId({ ...line, messageId });
  inboundRecord(work, mirrorOf('secret'), 'Secret one');
  inboundRecord(work, mirrorOf('quoting'), 'About that', {
    metadata: quote(mirrorOf('secret')),
  });
  inboundRecord(work, mirrorId({ ...other, messageId: 'x' }), 'Elsewhere', {
    metadata: quote('secret'),
  });

  const removed: [string, string[]][] = [];
  const reset: string[] = [];
  const forgetting = new ChatForgetting({
    forgotten: new ForgottenMessages(),
    store,
    trace,
    log: () => {},
    locale: () => 'en',
    describe: String,
    busy: () => false,
    cancelApprovals: () => {},
    cancelSummary: () => {},
    resetSession: (chatRef) => {
      reset.push(chatRef.chatId);
      return true;
    },
    workdir: async () => '/nonexistent',
    removeHostedMedia: async (adapterId, urls) => {
      removed.push([adapterId, urls]);
      return urls.length;
    },
  });
  const reply = await forgetting.run(
    line,
    'reply',
    [secret, photo],
    'owner',
    100,
  );
  assert.equal(
    reply,
    'Deleted · messages: 2 · tasks: 0 · files: 1 · evidence entries: 0 · ticket copies: 1 · quotes removed: 2\nYour next message will use a new session.',
  );
  assert.deepEqual(removed, [
    ['line-main', ['https://hooks.example/media/a/token']],
  ]);
  assert.deepEqual(reset.toSorted(), ['5', 'room']);
  const stripped = {
    replyTo: {
      id: 'secret',
      replyChain: [{ id: 'secret' }, { id: 'kept', text: 'Kept' }],
    },
  };
  const kept = store.getMessage(line, 'quoting', '', true)!;
  assert.deepEqual(kept.metadata, stripped);
  assert.equal(kept.raw, null);
  assert.equal(kept.seq, quoting.seq);
  assert.equal(store.getMessage(work, mirrorOf('secret')), undefined);
  assert.deepEqual(store.getMessage(work, mirrorOf('quoting'))?.metadata, {
    replyTo: { ...stripped.replyTo, id: mirrorOf('secret') },
  });
  assert.deepEqual(
    store.getMessage(work, mirrorId({ ...other, messageId: 'x' }))?.metadata,
    quote('secret'),
  );
});

test('/forgot right after a send leaves no recorded text of the deleted reply', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'tsugimori-forgot-'));
  const path = join(directory, 'gateway.db');
  const store = new SqliteStore(path);
  // Spans stay queued until something flushes them.
  const trace = new Tracer(store, { flushDelayMs: 60_000 });
  t.after(async () => {
    await trace.flush();
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const outbound = new Outbound({
    hooks: { emit: async () => {} } as unknown as HookRunner,
    log: () => {},
    redact: (text) => text,
    store,
    trace,
  });
  const adapter: PlatformAdapter = {
    id: adapterId,
    kind: 'fake',
    capabilities: { outboundRate: { minIntervalMs: 0 } },
    start: async () => {},
    stop: async () => {},
    async send(message) {
      return {
        messageId: 'bot-1',
        parts: [{ messageId: 'bot-1', text: message.text, entities: [] }],
      };
    },
    async editMessage(_target, message) {
      return { text: message.text, entities: [] };
    },
  };
  await outbound.send(adapter, {
    chatId: chat.chatId,
    text: 'Private reply',
    buttons: [{ id: 'choice:a', label: 'Private button' }],
  });
  const sent = store.getMessage(chat, 'bot-1');
  assert.ok(sent);
  const forgetting = new ChatForgetting({
    forgotten: new ForgottenMessages(),
    store,
    trace,
    log: () => {},
    locale: () => 'en',
    describe: String,
    busy: () => false,
    cancelApprovals: () => {},
    cancelSummary: () => {},
    // An edit of the reply whose span ends while the deletion runs.
    resetSession: () => {
      trace.record('outbound.edit', {
        adapterId,
        chatId: chat.chatId,
        messageId: 'bot-1',
        parts: [{ messageId: 'bot-1', text: 'Private edit', entities: [] }],
      });
      return true;
    },
    workdir: async () => '/nonexistent',
    removeHostedMedia: async () => 0,
  });
  const reply = await forgetting.run(chat, 'reply', [sent], 'owner', 100);
  assert.match(reply, /^Deleted · messages: 1/u);
  await trace.flush();
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const rows = db
      .prepare(
        "SELECT name, attrs FROM trace_spans WHERE name LIKE 'outbound.%'",
      )
      .all() as { attrs: string; name: string }[];
    assert.deepEqual(
      rows.filter(({ attrs }) => /Private/u.test(attrs)),
      [],
    );
  } finally {
    db.close();
  }
});

test('a menu edit that ends after /forgot deleted the menu leaves no record of it', async (t) => {
  const f = await fixture(t, async function* () {}, true, {
    durable: true,
    listModels: () => ['model-1', 'model-2'],
  });
  const edited = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  f.platform.platform.updateChoices = async (update) => {
    edited.resolve();
    // The platform finishes the edit only after /forgot.
    await release.promise;
    return {
      text: update.text,
      entities: [{ type: 'bold', offset: 0, length: 6 }],
    };
  };
  await f.platform.emit(inbound('model', '/model'));
  const menu = f.platform.sent[0]!;
  const button = menu.buttons?.find(({ label }) => label === 'test');
  assert.ok(button);
  const pressed = f.platform.emit({
    type: 'callback',
    callbackId: button.id,
    chatId: menu.chatId,
    messageId: menu.messageId,
    queryId: 'query-1',
    userId: 'owner',
  });
  await edited.promise;
  await f.platform.emit(inbound('forget', '/forgot', replyTo(menu.messageId)));
  assert.match(plain(f.platform.sent.at(-1)), /^Deleted · messages: 1/u);
  release.resolve();
  await pressed;
  await f.trace.flush();
  const db = new DatabaseSync(f.dbPath, { readOnly: true });
  try {
    const rows = db
      .prepare(
        "SELECT name, attrs FROM trace_spans WHERE name IN ('outbound.send', 'outbound.edit')",
      )
      .all() as { attrs: string; name: string }[];
    assert.deepEqual(
      rows.filter(({ attrs }) =>
        /Choose a model|"model-1"|"bold"/u.test(attrs),
      ),
      [],
    );
    // The edit was recorded nowhere, not even without its content.
    assert.deepEqual(
      rows.filter(({ attrs }) => attrs.includes(`"${menu.messageId}"`)),
      [],
    );
  } finally {
    db.close();
  }
});
