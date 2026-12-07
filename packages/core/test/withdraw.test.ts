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

test(
  'withdrawing a merged follow-up keeps the task and tells the agent to disregard it',
  { timeout: 5_000 },
  async (t) => {
    const passes: { release: PromiseWithResolvers<void>; text: string }[] = [];
    const entered: PromiseWithResolvers<void>[] = [
      Promise.withResolvers<void>(),
    ];
    t.after(() => {
      for (const { release } of passes) release.resolve();
    });
    const f = await fixture(t, async function* (request) {
      const release = Promise.withResolvers<void>();
      passes.push({
        release,
        text: request.context
          .filter(
            (block) => block.source === 'message' || block.source === 'system',
          )
          .map((block) => block.content)
          .join('\n'),
      });
      entered.at(-1)!.resolve();
      entered.push(Promise.withResolvers<void>());
      await release.promise;
      yield { type: 'text.final', text: `answer ${passes.length}` };
    });
    await f.platform.emit(inbound('source', 'question'));
    await entered[0]!.promise;
    const task = taskFor(f, 'source')!;
    const supplements = () =>
      f.trace.recent
        .filter(({ name }) => name === 'task.supplement_withdrawn')
        .map(({ attrs: { messageId, outcome, taskId } }) => ({
          messageId,
          outcome,
          taskId,
        }));

    // A follow-up the agent has not received yet is dropped.
    await f.platform.emit(
      inbound('dropped', 'please also add X', { replyTo: { id: 'source' } }),
    );
    await withdraw(f, 'dropped');
    await f.platform.emit(
      inbound('kept', 'please also add Y', { replyTo: { id: 'source' } }),
    );
    passes[0]!.release.resolve();
    await entered[1]!.promise;
    assert.match(passes[1]!.text, /please also add Y/);
    assert.doesNotMatch(passes[1]!.text, /please also add X/);

    // A follow-up the agent already received gets a notice in the next pass.
    await withdraw(f, 'kept');
    assert.equal(f.store.getTask(task.id)?.status, 'running');
    passes[1]!.release.resolve();
    await entered[2]!.promise;
    assert.match(
      passes[2]!.text,
      /The user deleted message kept after you received it\. Disregard that message/,
    );
    passes[2]!.release.resolve();
    await f.gateway.idle();

    assert.equal(f.store.getTask(task.id)?.status, 'sent');
    assert.equal(passes.length, 3);
    assert.deepEqual(withdrawals(f), []);
    assert.deepEqual(supplements(), [
      { messageId: 'dropped', outcome: 'dropped', taskId: task.id },
      { messageId: 'kept', outcome: 'notified', taskId: task.id },
    ]);
  },
);
