import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { chat, fixture, inbound, until } from './fixtures/gateway.ts';

type Fixture = Awaited<ReturnType<typeof fixture>>;

/** An agent whose first message waits until released or stopped. */
function blockingAgent() {
  const release = Promise.withResolvers<void>();
  const started: string[] = [];
  return {
    release,
    started,
    async *run(request: Parameters<Parameters<typeof fixture>[1]>[0]) {
      const prompt = request.context.at(-1)!.content;
      started.push(prompt);
      if (prompt === 'first')
        await Promise.race([
          release.promise,
          delay(60_000, undefined, { signal: request.signal }),
        ]);
      yield { type: 'text.final' as const, text: `Reply ${prompt}` };
    },
  };
}

function taskId(f: Fixture, messageId: string) {
  return f.store
    .listChatTasks(chat)
    .find(({ sourceMessageId }) => sourceMessageId === messageId)?.id;
}

function spans(f: Fixture, messageId: string, name: string) {
  const id = taskId(f, messageId);
  return f.trace.recent.filter(
    (span) => span.name === name && span.attrs.taskId === id,
  );
}

/** Two tasks in one chat with a limit of one; the second waits in the queue. */
async function queueBehindFirst(t: Parameters<typeof fixture>[0], f: Fixture) {
  const typing: AbortSignal[] = [];
  f.platform.platform.typing = (_address, signal) => {
    typing.push(signal);
  };
  await f.platform.emit(inbound('limit', '/parallel 1'));
  await f.platform.emit(inbound('first', 'first'));
  await until(t, () => typing.length === 1);
  await f.platform.emit(inbound('queued', 'queued'));
  await until(t, () => taskId(f, 'queued') !== undefined);
  assert.equal(
    f.store.getTask(taskId(f, 'queued')!)?.status,
    'queued',
    'the second task waits in the queue',
  );
  // The queued task joins the typing indicator at once.
  const [typingSpan] = spans(f, 'queued', 'outbound.typing');
  assert.equal(typingSpan?.attrs.shared, true);
  return typing;
}

test(
  'a queued task shows typing and a queued reaction at once and clears the reaction when it starts',
  { timeout: 5_000 },
  async (t) => {
    const agent = blockingAgent();
    t.after(() => agent.release.resolve());
    const f = await fixture(t, agent.run.bind(agent), true, {
      reactions: true,
    });
    const typing = await queueBehindFirst(t, f);
    await until(t, () =>
      f.platform.reactions.some(({ messageId }) => messageId === 'queued'),
    );
    assert.deepEqual(f.platform.reactions, [
      { chatId: chat.chatId, messageId: 'queued', status: 'queued' },
    ]);
    await until(
      t,
      () => spans(f, 'queued', 'task.queued_feedback').length === 1,
    );
    const [feedback] = spans(f, 'queued', 'task.queued_feedback');
    assert.equal(feedback?.status, 'ok');
    assert.equal(feedback?.attrs.feedback, 'reaction');
    assert.equal(feedback?.attrs.queuePosition, 1);
    assert.equal(feedback?.attrs.tasksAhead, 1);
    assert.equal(typeof feedback?.attrs.receivedToFeedbackMs, 'number');
    assert.equal(spans(f, 'queued', 'outbound.typing').length, 1);
    assert.equal(agent.started.includes('queued'), false);

    agent.release.resolve();
    await f.gateway.idle();
    assert.deepEqual(
      f.platform.reactions.map(({ messageId, status }) => [messageId, status]),
      [
        ['queued', 'queued'],
        ['queued', 'none'],
      ],
    );
    assert.equal(
      f.platform.sent.find(({ replyTo }) => replyTo === 'queued')?.text,
      'Reply queued',
    );
    // The queued task kept the indicator alive across the hand-over, and its
    // start recorded no second typing span.
    assert.equal(typing.length, 1);
    assert.equal(spans(f, 'queued', 'outbound.typing').length, 1);
    assert.ok(typing[0]!.aborted);
  },
);

test(
  'a cancelled queued task stops its typing and clears its reaction',
  { timeout: 5_000 },
  async (t) => {
    const agent = blockingAgent();
    t.after(() => agent.release.resolve());
    const f = await fixture(t, agent.run.bind(agent), true, {
      reactions: true,
    });
    const typing = await queueBehindFirst(t, f);
    await until(t, () =>
      f.platform.reactions.some(({ status }) => status === 'queued'),
    );
    await f.platform.emit(inbound('stop', '/stop'));
    await f.gateway.idle();
    assert.equal(f.store.getTask(taskId(f, 'queued')!)?.status, 'cancelled');
    assert.ok(typing.every(({ aborted }) => aborted));
    assert.deepEqual(
      f.platform.reactions.map(({ messageId, status }) => [messageId, status]),
      [
        ['queued', 'queued'],
        ['queued', 'none'],
      ],
    );
    assert.equal(agent.started.includes('queued'), false);
  },
);

/** A platform without status reactions that can edit and delete progress messages. */
async function progressPlatform(
  t: Parameters<typeof fixture>[0],
  agent: ReturnType<typeof blockingAgent>,
  locale: 'en' | 'zh-TW',
) {
  const f = await fixture(t, agent.run.bind(agent), true, { locale });
  const deleted: string[] = [];
  f.platform.platform.editMessage = async () => {};
  f.platform.platform.deleteMessage = async ({ messageId }) => {
    deleted.push(messageId);
  };
  return { f, deleted };
}

for (const [locale, text] of [
  ['en', 'Queued, 1 task ahead'],
  ['zh-TW', '排隊中，前面還有 1 個任務'],
] as const)
  test(
    `a queued task on a platform without reactions shows queued progress text in ${locale} and removes it when it starts`,
    { timeout: 5_000 },
    async (t) => {
      const agent = blockingAgent();
      t.after(() => agent.release.resolve());
      const { f, deleted } = await progressPlatform(t, agent, locale);
      await queueBehindFirst(t, f);
      await until(t, () =>
        f.platform.sent.some(({ replyTo }) => replyTo === 'queued'),
      );
      const notice = f.platform.sent.find(
        ({ replyTo }) => replyTo === 'queued',
      );
      assert.equal(notice?.text, text);
      await until(
        t,
        () => spans(f, 'queued', 'task.queued_feedback').length === 1,
      );
      const [feedback] = spans(f, 'queued', 'task.queued_feedback');
      assert.equal(feedback?.status, 'ok');
      assert.equal(feedback?.attrs.feedback, 'progress');
      assert.deepEqual(f.platform.reactions, []);

      agent.release.resolve();
      await f.gateway.idle();
      assert.deepEqual(deleted, [notice!.messageId]);
      assert.equal(
        f.platform.sent.filter(({ replyTo }) => replyTo === 'queued').at(-1)
          ?.text,
        `Reply queued`,
      );
    },
  );

test(
  'a cancelled queued task removes its queued progress text',
  { timeout: 5_000 },
  async (t) => {
    const agent = blockingAgent();
    t.after(() => agent.release.resolve());
    const { f, deleted } = await progressPlatform(t, agent, 'en');
    await queueBehindFirst(t, f);
    await until(t, () =>
      f.platform.sent.some(({ replyTo }) => replyTo === 'queued'),
    );
    const notice = f.platform.sent.find(({ replyTo }) => replyTo === 'queued');
    await f.platform.emit(inbound('stop', '/stop'));
    await f.gateway.idle();
    assert.equal(f.store.getTask(taskId(f, 'queued')!)?.status, 'cancelled');
    assert.deepEqual(deleted, [notice!.messageId]);
    assert.equal(agent.started.includes('queued'), false);
  },
);

test(
  'the queued progress text records its send and deletion with its text and message ID',
  { timeout: 5_000 },
  async (t) => {
    const agent = blockingAgent();
    t.after(() => agent.release.resolve());
    const { f, deleted } = await progressPlatform(t, agent, 'en');
    await queueBehindFirst(t, f);
    await until(t, () =>
      f.platform.sent.some(({ replyTo }) => replyTo === 'queued'),
    );
    agent.release.resolve();
    await f.gateway.idle();
    await f.trace.flush();
    const notice = f.platform.sent.find(({ replyTo }) => replyTo === 'queued');
    assert.deepEqual(deleted, [notice!.messageId]);
    assert.deepEqual(
      f.store
        .taskTrace(taskId(f, 'queued')!)
        .filter(({ name }) => name.startsWith('outbound.progress_'))
        .map(({ attrs, name, status }) => [
          name,
          status,
          attrs.kind,
          attrs.messageId,
          attrs.text,
        ]),
      [
        [
          'outbound.progress_send',
          'ok',
          'status',
          notice!.messageId,
          'Queued, 1 task ahead',
        ],
        [
          'outbound.progress_delete',
          'ok',
          'status',
          notice!.messageId,
          'Queued, 1 task ahead',
        ],
      ],
    );
  },
);

test(
  'a cancelled queued task records the deletion of its queued progress text, and a refused deletion with its full error',
  { timeout: 5_000 },
  async (t) => {
    const agent = blockingAgent();
    t.after(() => agent.release.resolve());
    const { f } = await progressPlatform(t, agent, 'en');
    f.platform.platform.deleteMessage = async () => {
      throw new Error('message to delete not found', {
        cause: new Error('Bad Request: MESSAGE_ID_INVALID'),
      });
    };
    await queueBehindFirst(t, f);
    await until(t, () =>
      f.platform.sent.some(({ replyTo }) => replyTo === 'queued'),
    );
    const notice = f.platform.sent.find(({ replyTo }) => replyTo === 'queued');
    await f.platform.emit(inbound('stop', '/stop'));
    await f.gateway.idle();
    await f.trace.flush();
    const spans = f.store
      .taskTrace(taskId(f, 'queued')!)
      .filter(({ name }) => name.startsWith('outbound.progress_'));
    assert.deepEqual(
      spans.map(({ attrs, name, status }) => [
        name,
        status,
        attrs.kind,
        attrs.messageId,
        attrs.text,
      ]),
      [
        [
          'outbound.progress_send',
          'ok',
          'status',
          notice!.messageId,
          'Queued, 1 task ahead',
        ],
        [
          'outbound.progress_delete',
          'error',
          'status',
          notice!.messageId,
          'Queued, 1 task ahead',
        ],
      ],
    );
    // The full error through describeError: message, stack, and cause chain.
    const error = String(spans[1]!.attrs.error);
    assert.match(error, /^Error: message to delete not found\n\s+at /);
    assert.match(error, /Bad Request: MESSAGE_ID_INVALID/);
  },
);
