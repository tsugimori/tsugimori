import type { AgentEvent, AgentRequest, TaskJobs } from '@tsugimori/plugin-sdk';

import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import { noActionsSummary } from '../src/rerun-summary.ts';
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

/**
 * An agent whose passes wait until released or aborted. Each pass records the
 * system and message text it received.
 */
function passAgent(t: TestContext, onPass?: (request: AgentRequest) => void) {
  const passes: {
    aborted: boolean;
    release: PromiseWithResolvers<void>;
    text: string;
  }[] = [];
  const entered: PromiseWithResolvers<void>[] = [Promise.withResolvers()];
  t.after(() => {
    for (const { release } of passes) release.resolve();
  });
  async function* run(request: AgentRequest): AsyncIterable<AgentEvent> {
    const release = Promise.withResolvers<void>();
    const pass = {
      aborted: false,
      release,
      text: request.context
        .filter(
          (block) => block.source === 'message' || block.source === 'system',
        )
        .map((block) => block.content)
        .join('\n'),
    };
    passes.push(pass);
    onPass?.(request);
    entered.at(-1)!.resolve();
    entered.push(Promise.withResolvers());
    const aborted = new Promise<void>((resolve) =>
      request.signal.addEventListener('abort', () => resolve(), { once: true }),
    );
    await Promise.race([release.promise, aborted]);
    if (request.signal.aborted) {
      pass.aborted = true;
      return;
    }
    yield { type: 'text.final', text: `answer ${passes.length}` };
  }
  return { entered, passes, run };
}

const supplementWithdrawals = (f: Fixture) =>
  f.trace.recent
    .filter(({ name }) => name === 'task.supplement_withdrawn')
    .map(({ attrs: { keptBecause, messageId, outcome, taskId } }) => ({
      messageId,
      outcome,
      taskId,
      ...(keptBecause !== undefined && { keptBecause }),
    }));

test(
  'withdrawing a follow-up the agent received reruns a chat task without it',
  { timeout: 5_000 },
  async (t) => {
    const { entered, passes, run } = passAgent(t);
    const f = await fixture(t, run);
    await f.platform.emit(inbound('source', 'question'));
    await entered[0]!.promise;
    const task = taskFor(f, 'source')!;

    // A follow-up the agent has not received yet is dropped.
    await f.platform.emit(
      inbound('dropped', 'please also add X', { replyTo: { id: 'source' } }),
    );
    await withdraw(f, 'dropped');
    await f.platform.emit(
      inbound('kept', 'please also add Y', { replyTo: { id: 'source' } }),
    );
    await f.platform.emit(
      inbound('stays', 'and keep Z', { replyTo: { id: 'source' } }),
    );
    passes[0]!.release.resolve();
    await entered[1]!.promise;
    assert.match(passes[1]!.text, /please also add Y/);
    assert.doesNotMatch(passes[1]!.text, /please also add X/);

    // A follow-up the agent already received stops the attempt and reruns
    // the task without it, with the stopped attempt's actions.
    await withdraw(f, 'kept');
    await entered[2]!.promise;
    assert.equal(passes[1]!.aborted, true);
    assert.match(passes[2]!.text, /deleted a follow-up message/);
    assert.match(passes[2]!.text, /were not undone/);
    assert.match(passes[2]!.text, new RegExp(noActionsSummary));
    assert.match(passes[2]!.text, /question/);
    assert.match(passes[2]!.text, /and keep Z/);
    assert.doesNotMatch(passes[2]!.text, /please also add [XY]/);
    assert.doesNotMatch(passes[2]!.text, /The user deleted message/);
    passes[2]!.release.resolve();
    await f.gateway.idle();

    assert.equal(f.store.getTask(task.id)?.status, 'sent');
    assert.equal(passes.length, 3);
    assert.deepEqual(
      f.platform.sent.map(({ text }) => text),
      ['answer 3'],
    );
    assert.deepEqual(withdrawals(f), []);
    assert.deepEqual(supplementWithdrawals(f), [
      { messageId: 'dropped', outcome: 'dropped', taskId: task.id },
      { messageId: 'kept', outcome: 'rerun', taskId: task.id },
    ]);
    assert.deepEqual(
      f.store
        .getTaskEvents(task.id)
        .filter(({ kind }) => kind === 'rerun')
        .map(({ data }) => data),
      [
        {
          attempt: 1,
          reason: 'follow_up_withdrawn',
          messageId: 'kept',
          summary: noActionsSummary,
        },
      ],
    );
    const rerun = f.trace.recent.find(({ name }) => name === 'task.rerun');
    assert.equal(rerun?.attrs.reason, 'follow_up_withdrawn');
    assert.equal(rerun?.attrs.summary, noActionsSummary);
    const session = f.trace.recent.find(
      ({ name }) => name === 'task.rerun_session',
    );
    assert.equal(session?.attrs.mode, 'new');
  },
);

test(
  'a withdrawn follow-up while a background job of the task runs only notifies',
  { timeout: 5_000 },
  async (t) => {
    let jobs: TaskJobs | undefined;
    const { entered, passes, run } = passAgent(t, (request) => {
      if (passes.length === 1)
        void request.tools.find(({ name }) => name === 'runner.start')!.run({});
    });
    const f = await fixture(t, run, true, {
      plugins: [
        {
          name: 'fake-runner',
          createTaskTools(ctx) {
            jobs = ctx.jobs;
            return {
              tools: [
                {
                  name: 'runner.start',
                  description: 'Start a remote job',
                  schema: { type: 'object' },
                  run: () =>
                    Promise.resolve(
                      ctx.jobs.start({ provider: 'runner', label: 'remote' }),
                    ),
                },
              ],
            };
          },
        },
      ],
    });
    await f.platform.emit(inbound('source', 'deploy it'));
    await entered[0]!.promise;
    const task = taskFor(f, 'source')!;
    await until(t, () => f.store.listJobs(chat, 1).length === 1);
    const [job] = f.store.listJobs(chat, 1);
    assert.equal(job?.status, 'running');
    await f.platform.emit(
      inbound('kept', 'also tag it', { replyTo: { id: 'source' } }),
    );
    passes[0]!.release.resolve();
    await entered[1]!.promise;
    assert.match(passes[1]!.text, /also tag it/);

    await withdraw(f, 'kept');
    assert.equal(f.store.getTask(task.id)?.status, 'running');
    passes[1]!.release.resolve();
    await entered[2]!.promise;
    assert.equal(passes[1]!.aborted, false);
    assert.match(
      passes[2]!.text,
      /The user deleted message kept after you received it\. Disregard that message/,
    );
    passes[2]!.release.resolve();
    await f.gateway.idle();

    assert.equal(f.store.getTask(task.id)?.status, 'sent');
    assert.deepEqual(supplementWithdrawals(f), [
      {
        messageId: 'kept',
        outcome: 'notified',
        taskId: task.id,
        keptBecause: 'background-job',
      },
    ]);
    assert.deepEqual(
      f.store.getTaskEvents(task.id).filter(({ kind }) => kind === 'rerun'),
      [],
    );
    await jobs!.complete(job!.id, { status: 'succeeded', output: 'done' });
  },
);
