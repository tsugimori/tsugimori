import type {
  AgentCliAddition,
  AgentCliAdditionsRequest,
  AgentConnector,
} from '@tsugimori/plugin-sdk';
import type { TestContext } from 'node:test';

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import { reviewRecord } from '../src/review.ts';
import { chat, fixture, inbound, until } from './fixtures/gateway.ts';

const email: AgentCliAddition = {
  location: { kind: 'message', index: 1, role: 'user' },
  text: "<system-reminder>\nThe user's email address is owner@example.com.\n</system-reminder>",
};
const systemPrompt: AgentCliAddition = {
  location: { kind: 'system-prompt' },
  text: 'You are a Claude agent, built on Anthropic’s Claude Agent SDK.',
};

function hash(text: string) {
  return createHash('sha256').update(text).digest('hex');
}

/** An agent that answers each turn in the session its chat's messages name. */
const reply: AgentConnector['run'] = async function* (request) {
  const prompt = request.context.at(-1)!.content;
  yield {
    type: 'sessionId',
    sessionId: request.resumeSessionId ?? `session-${prompt}`,
  };
  yield { type: 'text.final', text: `Answer to ${prompt}` };
};

async function recorded(
  t: TestContext,
  f: Awaited<ReturnType<typeof fixture>>,
  messageId: string,
  ref = chat,
) {
  await f.gateway.idle();
  const task = f.store
    .listChatTasks(ref)
    .find(({ sourceMessageId }) => sourceMessageId === messageId);
  assert.ok(task);
  await until(t, () =>
    f.store.getTaskEvents(task.id).some(({ kind }) => kind === 'cli-additions'),
  );
  return { task, record: (await f.gateway.admin.task(task.id))! };
}

test('a turn shows what the agent CLI added, apart from the gateway input', async (t) => {
  const requests: AgentCliAdditionsRequest[] = [];
  const f = await fixture(t, reply, true, {
    readCliAdditions: async (request) => {
      requests.push(request);
      return [systemPrompt, email];
    },
  });
  await f.platform.emit(inbound('first', 'first'));
  const { task, record } = await recorded(t, f, 'first');

  assert.equal(requests[0]?.sessionId, 'session-first');
  assert.ok(requests[0]!.instructions.length);
  assert.ok(requests[0]!.startedAt <= requests[0]!.endedAt);
  assert.deepEqual(record.cliAdditions, {
    turn: 1,
    segments: [
      { ...systemPrompt, sha256: hash(systemPrompt.text) },
      { ...email, sha256: hash(email.text) },
    ],
  });
  // The section is separate: the gateway input and the transcript stay as they were.
  assert.ok(record.events.every(({ kind }) => kind !== 'cli-additions'));
  assert.ok(record.context.every(({ text }) => !text?.includes('owner@')));
  assert.ok(record.input?.every(({ content }) => !content.includes('owner@')));
  assert.equal(task.status, 'sent');
});

test('a later turn of the session lists earlier segments as carried over', async (t) => {
  const turns = [
    [systemPrompt, email],
    [
      systemPrompt,
      email,
      {
        location: { kind: 'message', index: 3, role: 'system' },
        text: 'The date changed to 2026-12-10.',
      } satisfies AgentCliAddition,
    ],
  ];
  const f = await fixture(t, reply, true, {
    readCliAdditions: async () => turns.shift()!,
  });
  await f.platform.emit(inbound('first', 'first'));
  const first = await recorded(t, f, 'first');
  await f.platform.emit(inbound('second', 'second'));
  const { record } = await recorded(t, f, 'second');

  assert.equal(record.cliAdditions?.turn, 2);
  const from = { taskId: first.task.id, turn: 1 };
  assert.deepEqual(
    record.cliAdditions?.segments.map(({ from, text }) => ({ from, text })),
    [
      { from, text: systemPrompt.text },
      { from, text: email.text },
      { from: undefined, text: 'The date changed to 2026-12-10.' },
    ],
  );
});

test('the same segment in two sessions is stored once', async (t) => {
  const f = await fixture(t, reply, true, {
    durable: true,
    readCliAdditions: async () => [email],
  });
  const other = { ...chat, chatId: 'other' };
  await f.platform.emit(inbound('first', 'first'));
  await f.platform.emit(inbound('second', 'second', { chatId: other.chatId }));
  const first = await recorded(t, f, 'first');
  const second = await recorded(t, f, 'second', other);

  assert.equal(first.record.cliAdditions?.segments[0]?.text, email.text);
  assert.equal(second.record.cliAdditions?.segments[0]?.text, email.text);
  // A new session, not a carried segment.
  assert.equal(second.record.cliAdditions?.segments[0]?.from, undefined);
  const db = new DatabaseSync(f.dbPath, { readOnly: true });
  t.after(() => db.close());
  const row = db
    .prepare('SELECT count(*) AS count FROM context_blobs WHERE sha256 = ?')
    .get(hash(email.text));
  assert.equal(row?.count, 1);
});

test('a turn without CLI additions shows no section', async (t) => {
  const f = await fixture(t, reply, true, {
    readCliAdditions: async () => [],
  });
  await f.platform.emit(inbound('first', 'first'));
  const { record } = await recorded(t, f, 'first');
  assert.equal(record.cliAdditions, undefined);
});

test('an agent without the reader records nothing', async (t) => {
  const f = await fixture(t, reply);
  await f.platform.emit(inbound('first', 'first'));
  await f.gateway.idle();
  const [task] = f.store.listChatTasks(chat);
  assert.ok(task);
  const record = await f.gateway.admin.task(task.id);
  assert.equal(record?.cliAdditions, undefined);
  assert.ok(
    f.store
      .getTaskEvents(task.id)
      .every(({ kind }) => kind !== 'cli-additions'),
  );
});

test('a missing CLI record leaves the turn as it was and records why', async (t) => {
  const f = await fixture(t, reply, true, {
    readCliAdditions: () =>
      Promise.reject(
        new Error('The Claude session file session-first.jsonl was not found'),
      ),
  });
  await f.platform.emit(inbound('first', 'first'));
  const { task, record } = await recorded(t, f, 'first');

  assert.equal(task.status, 'sent');
  assert.equal(f.platform.sent.at(-1)?.text, 'Answer to first');
  assert.deepEqual(record.cliAdditions?.segments, []);
  assert.match(
    record.cliAdditions?.error ?? '',
    /session-first\.jsonl was not found/,
  );
  assert.ok(
    f.logs.some(
      ({ event, taskId }) =>
        event === 'agent.cli_additions_failed' && taskId === task.id,
    ),
  );
});

test('the CLI additions are read after the reply and never hold it', async (t) => {
  const release = Promise.withResolvers<AgentCliAddition[]>();
  let sentBeforeRead: number | undefined;
  const f = await fixture(t, reply, true, {
    readCliAdditions: () => {
      sentBeforeRead = f.platform.sent.length;
      return release.promise;
    },
  });
  await f.platform.emit(inbound('first', 'first'));
  await f.gateway.idle();
  await until(t, () => sentBeforeRead !== undefined);
  // The reply went out first, and the task finished while the read is pending.
  assert.equal(sentBeforeRead, 1);
  const [task] = f.store.listChatTasks(chat);
  assert.equal(task?.status, 'sent');
  release.resolve([email]);
  const { record } = await recorded(t, f, 'first');
  assert.equal(record.cliAdditions?.segments[0]?.text, email.text);
});

test('a review of a task leaves the CLI additions out', async (t) => {
  const f = await fixture(t, reply, true, {
    readCliAdditions: async () => [email],
  });
  await f.platform.emit(inbound('first', 'first'));
  const { task } = await recorded(t, f, 'first');
  const record = await reviewRecord(f.store, f.path, task, 'owner');
  assert.ok(!record.includes('cli-additions'));
  assert.ok(!record.includes('owner@example.com'));
});
