import assert from 'node:assert/strict';
import { test } from 'node:test';

import { chat, fixture, inbound, until } from './fixtures/gateway.ts';

type Fixture = Awaited<ReturnType<typeof fixture>>;

const withdraw = (f: Fixture, messageId: string) =>
  f.platform.emit({ type: 'delete', chatId: chat.chatId, messageId });

const taskFor = (f: Fixture, messageId: string) =>
  f.store
    .listChatTasks(chat)
    .find(({ sourceMessageId }) => sourceMessageId === messageId);

const withdrawals = (f: Fixture) =>
  f.trace.recent
    .filter(({ name }) => name === 'task.withdrawn')
    .map(({ attrs: { cancelled, messageId, stage, status, taskId } }) => ({
      cancelled,
      messageId,
      stage,
      status,
      taskId,
    }));

test(
  'withdrawing the source of a queued task removes it before it runs',
  { timeout: 5_000 },
  async (t) => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    t.after(() => release.resolve());
    const prompts: string[] = [];
    const f = await fixture(t, async function* (request) {
      prompts.push(
        request.context
          .filter((block) => block.source === 'message')
          .map((block) => block.content)
          .join('\n'),
      );
      entered.resolve();
      await release.promise;
      yield { type: 'text.final', text: 'answer' };
    });
    await f.platform.emit(inbound('busy', 'first'));
    await entered.promise;
    f.store.setParallelLimit(chat, 1);
    await f.platform.emit(inbound('queued', 'withdrawn soon'));
    // The mention is classified first, since a task is running.
    await until(t, () => taskFor(f, 'queued') !== undefined);
    const queued = taskFor(f, 'queued')!;
    assert.equal(queued.status, 'queued');
    await withdraw(f, 'queued');
    assert.equal(f.store.getTask(queued.id)?.status, 'cancelled');
    release.resolve();
    await f.gateway.idle();
    assert.deepEqual(prompts, ['first']);
    assert.deepEqual(
      f.platform.sent.map(({ replyTo }) => replyTo),
      ['busy'],
    );
    assert.deepEqual(withdrawals(f), [
      {
        cancelled: true,
        messageId: 'queued',
        stage: 'queued',
        status: 'queued',
        taskId: queued.id,
      },
    ]);
  },
);

test(
  'withdrawing the source of a running task cancels it and drops its reply',
  { timeout: 5_000 },
  async (t) => {
    const entered = Promise.withResolvers<AbortSignal>();
    let runs = 0;
    const f = await fixture(t, async function* ({ signal }) {
      if (runs++) {
        yield { type: 'text.final', text: 'other answer' };
        return;
      }
      entered.resolve(signal);
      await new Promise<void>((resolve) =>
        signal.addEventListener('abort', () => resolve(), { once: true }),
      );
      yield { type: 'text.final', text: 'late answer' };
    });
    await f.platform.emit(inbound('source', 'to be withdrawn'));
    const signal = await entered.promise;
    // Another task in the same chat is not affected by the withdrawal.
    await f.platform.emit(
      inbound('other', 'unrelated', { replyTo: { id: 'elsewhere' } }),
    );
    await withdraw(f, 'source');
    await f.gateway.idle();
    assert.equal(signal.aborted, true);
    const task = taskFor(f, 'source')!;
    assert.equal(task.status, 'cancelled');
    assert.deepEqual(
      f.platform.sent.map(({ replyTo }) => replyTo),
      ['other'],
    );
    assert.deepEqual(withdrawals(f), [
      {
        cancelled: true,
        messageId: 'source',
        stage: 'running',
        status: 'running',
        taskId: task.id,
      },
    ]);
  },
);

test(
  'a reply already being delivered or delivered is kept and the withdrawal is recorded',
  { timeout: 5_000 },
  async (t) => {
    const f = await fixture(t, async function* () {
      yield { type: 'text.final', text: 'answer' };
    });
    const { platform } = f.platform;
    const send = platform.send.bind(platform);
    const sending = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    t.after(() => release.resolve());
    const deleted: string[] = [];
    platform.deleteMessage = ({ messageId }) => {
      deleted.push(messageId);
      return Promise.resolve();
    };
    platform.send = async (message, options) => {
      sending.resolve();
      await release.promise;
      return send(message, options);
    };

    await f.platform.emit(inbound('delivering', 'question'));
    await sending.promise;
    const delivering = taskFor(f, 'delivering')!;
    assert.equal(f.store.getTask(delivering.id)?.status, 'sending');
    await withdraw(f, 'delivering');
    release.resolve();
    await f.gateway.idle();
    assert.equal(f.store.getTask(delivering.id)?.status, 'sent');

    await withdraw(f, 'delivering');
    assert.equal(f.store.getTask(delivering.id)?.status, 'sent');
    assert.deepEqual(
      f.platform.sent.map(({ replyTo, text }) => [replyTo, text]),
      [['delivering', 'answer']],
    );
    assert.deepEqual(deleted, []);
    assert.deepEqual(withdrawals(f), [
      {
        cancelled: false,
        messageId: 'delivering',
        stage: 'delivering',
        status: 'sending',
        taskId: delivering.id,
      },
      {
        cancelled: false,
        messageId: 'delivering',
        stage: 'finished',
        status: 'sent',
        taskId: delivering.id,
      },
    ]);
    await until(t, () =>
      f.store
        .taskTrace(delivering.id)
        .some(({ name }) => name === 'task.withdrawn'),
    );
  },
);
