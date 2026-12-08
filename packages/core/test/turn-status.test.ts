import type { Config } from '@tsugimori/config';
import type { AgentConnector, AgentEvent } from '@tsugimori/plugin-sdk';
import type { TestContext } from 'node:test';

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';

import { formatElapsed, TurnStatus } from '../src/turn-status.ts';
import { chat, fixture, inbound, until } from './fixtures/gateway.ts';

/** A clock whose time moves only when the test advances it. */
function manualClock() {
  let now = Date.now();
  const timers = new Set<{ at: number; run(): void }>();
  return {
    now: () => now,
    schedule(ms: number, run: () => void) {
      const timer = { at: now + ms, run };
      timers.add(timer);
      return () => void timers.delete(timer);
    },
    async advance(ms: number) {
      const end = now + ms;
      for (;;) {
        const next = [...timers]
          .filter(({ at }) => at <= end)
          .sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        timers.delete(next);
        now = next.at;
        next.run();
        await tick();
      }
      now = end;
      await tick();
    },
  };
}

type Step =
  AgentEvent | { progress: string } | { wait: PromiseWithResolvers<void> };

/**
 * A gateway whose agent plays `steps` and whose status clock the test
 * drives. Each `wait` step pauses the agent until the test resolves it.
 */
async function statusFixture(
  t: TestContext,
  steps: Step[],
  options: { keep?: boolean; locale?: 'en' | 'zh-TW' } = {},
) {
  const clock = manualClock();
  const calls: string[] = [];
  const tasks: Config['tasks'] = options.keep
    ? { progress: { keep: 'keep' } }
    : undefined;
  const started = Promise.withResolvers<void>();
  const run: AgentConnector['run'] = async function* (request) {
    started.resolve();
    for (const step of steps) {
      if ('wait' in step) await step.wait.promise;
      else if ('progress' in step)
        await request.tools
          .find(({ name }) => name === 'send.progress')!
          .run({ text: step.progress });
      else yield step;
    }
  };
  const f = await fixture(t, run, true, {
    locale: options.locale ?? 'zh-TW',
    now: clock.now,
    schedule: clock.schedule,
    tasks,
  });
  const { platform } = f.platform;
  platform.capabilities.outboundRate = { minIntervalMs: 0, editIntervalMs: 0 };
  const send = platform.send.bind(platform);
  platform.send = (message, sendOptions) => {
    calls.push(`send ${message.text}`);
    return send(message, sendOptions);
  };
  platform.editMessage = async (target, { text }) => {
    calls.push(`edit ${target.messageId} ${text}`);
  };
  platform.deleteMessage = async ({ messageId }) => {
    calls.push(`delete ${messageId}`);
  };
  /** Sends the question and waits until the agent runs. */
  const ask = async (message = inbound('source', 'Question')) => {
    await f.platform.emit(message);
    await started.promise;
  };
  return { f, clock, calls, ask };
}

const gate = () => ({ wait: Promise.withResolvers<void>() });

test('elapsed time reads m:ss, and h:mm:ss from one hour', () => {
  assert.equal(formatElapsed(0), '0:00');
  assert.equal(formatElapsed(12_400), '0:12');
  assert.equal(formatElapsed(65_000), '1:05');
  assert.equal(formatElapsed(3_599_000), '59:59');
  assert.equal(formatElapsed(3_665_000), '1:01:05');
});

test('the status counts from the start of the run and switches between thinking and tools', async () => {
  const clock = manualClock();
  const shown: (string | undefined)[] = [];
  const status = new TurnStatus({
    clock,
    intervalMs: 5_000,
    show: (note) => shown.push(note),
    startedAt: clock.now() - 2_000,
    text: {
      thinking: (elapsed) => `Thinking… ${elapsed}`,
      preparing: (tool, elapsed) => `Preparing ${tool}… ${elapsed}`,
    },
  });
  await clock.advance(7_999);
  assert.deepEqual(shown, []);
  await clock.advance(1);
  assert.deepEqual(shown, ['Thinking… 0:10']);
  status.activity('job.start');
  await clock.advance(5_000);
  status.activity(undefined);
  assert.deepEqual(shown, [
    'Thinking… 0:10',
    'Preparing job.start… 0:10',
    'Preparing job.start… 0:15',
    'Thinking… 0:15',
  ]);
  status.agentUpdated();
  shown.length = 0;
  status.activity('web.fetch');
  await clock.advance(29_999);
  assert.deepEqual(shown, []);
  await clock.advance(1);
  await clock.advance(5_000);
  assert.deepEqual(shown, [' · 0:45', ' · 0:50']);
  status.stop();
  await clock.advance(60_000);
  assert.equal(shown.length, 2);
});

test('a turn that ends within 10 seconds shows no status', async (t) => {
  const pause = gate();
  const { f, clock, calls, ask } = await statusFixture(t, [
    pause,
    { type: 'text.final', text: 'Answer' },
  ]);
  await ask();
  await clock.advance(9_999);
  pause.wait.resolve();
  await f.gateway.idle();
  assert.deepEqual(calls, ['send Answer']);
});

test('the status shows thinking after 10 seconds, the tool call being prepared, and is deleted at the end', async (t) => {
  const first = gate();
  const second = gate();
  const third = gate();
  const { f, clock, calls, ask } = await statusFixture(t, [
    first,
    { type: 'tool.generating', callId: 'call-1', name: 'job.start' },
    second,
    // The agent's own status call is not shown as a tool being prepared.
    { type: 'tool.generating', callId: 'call-2', name: 'send.progress' },
    { type: 'tool.started', callId: 'call-1', name: 'job.start' },
    {
      type: 'tool.finished',
      callId: 'call-1',
      name: 'job.start',
      status: 'ok',
    },
    third,
    { type: 'text.final', text: 'Answer' },
  ]);
  await ask();
  await clock.advance(10_000);
  await until(t, () => calls.length === 1);
  await clock.advance(5_000);
  await until(t, () => calls.length === 2);
  first.wait.resolve();
  await until(t, () => calls.length === 3);
  second.wait.resolve();
  await until(t, () => calls.length === 4);
  third.wait.resolve();
  await f.gateway.idle();
  assert.deepEqual(calls, [
    'send 思考中… 0:10',
    'edit bot-1 思考中… 0:15',
    'edit bot-1 準備 job.start… 0:15',
    'edit bot-1 思考中… 0:15',
    'send Answer',
    'delete bot-1',
  ]);
  const task = f.store.listChatTasks(chat)[0]!;
  const record = await f.gateway.admin.task(task.id);
  // The task record keeps only the agent's own statuses.
  assert.deepEqual(
    record?.events.filter(({ kind }) => kind === 'progress'),
    [],
  );
  const spans = (name: string) =>
    f.trace.recent
      .filter((span) => span.name === name)
      .map(({ attrs }) => attrs.messageId);
  assert.deepEqual(spans('outbound.progress_edit'), [
    'bot-1',
    'bot-1',
    'bot-1',
  ]);
  assert.deepEqual(spans('outbound.progress_delete'), ['bot-1']);
});

test('after the agent writes a status only its text shows, with the elapsed time once it is 30 seconds old', async (t) => {
  const first = gate();
  const second = gate();
  const third = gate();
  const { f, clock, calls, ask } = await statusFixture(
    t,
    [
      first,
      { progress: 'Reading #25' },
      second,
      { type: 'tool.generating', callId: 'call-1', name: 'job.start' },
      { type: 'text.delta', text: 'still thinking' },
      third,
      { progress: 'Assigning the work' },
      { type: 'text.final', text: 'Answer' },
    ],
    { locale: 'en' },
  );
  await ask();
  await clock.advance(10_000);
  await until(t, () => calls.length === 1);
  first.wait.resolve();
  await until(t, () => calls.length === 2);
  second.wait.resolve();
  await clock.advance(29_999);
  // Neither thinking nor a tool call replaces the agent's text.
  assert.equal(calls.length, 2);
  await clock.advance(1);
  await until(t, () => calls.length === 3);
  await clock.advance(5_000);
  await until(t, () => calls.length === 4);
  third.wait.resolve();
  await f.gateway.idle();
  assert.deepEqual(calls, [
    'send Thinking… 0:10',
    'edit bot-1 Reading #25',
    'edit bot-1 Reading #25 · 0:40',
    'edit bot-1 Reading #25 · 0:45',
    'edit bot-1 Assigning the work',
    'send Answer',
    'delete bot-1',
  ]);
});

test('a kept progress message drops the status and the elapsed time at the end', async (t) => {
  const first = gate();
  const second = gate();
  const { f, clock, calls, ask } = await statusFixture(
    t,
    [first, { progress: 'Reading' }, second, { type: 'text.final', text: 'A' }],
    { keep: true, locale: 'en' },
  );
  await ask();
  await clock.advance(10_000);
  await until(t, () => calls.length === 1);
  first.wait.resolve();
  await until(t, () => calls.length === 2);
  await clock.advance(30_000);
  await until(t, () => calls.length === 3);
  second.wait.resolve();
  await f.gateway.idle();
  assert.deepEqual(calls, [
    'send Thinking… 0:10',
    'edit bot-1 Reading',
    'edit bot-1 Reading · 0:40',
    'send A',
    'edit bot-1 Reading',
  ]);

  // A kept message that only ever showed the status is deleted.
  calls.length = 0;
  const only = gate();
  const other = await statusFixture(
    t,
    [only, { type: 'text.final', text: 'B' }],
    { keep: true, locale: 'en' },
  );
  await other.ask();
  await other.clock.advance(10_000);
  await until(t, () => other.calls.length === 1);
  only.wait.resolve();
  await other.f.gateway.idle();
  assert.deepEqual(other.calls, [
    'send Thinking… 0:10',
    'send B',
    'delete bot-1',
  ]);
});

test('failed and rate-limited status edits do not affect the turn', async (t) => {
  const pause = gate();
  const { f, clock, calls, ask } = await statusFixture(
    t,
    [pause, { type: 'text.final', text: 'Answer' }],
    { locale: 'en' },
  );
  const { platform } = f.platform;
  let edits = 0;
  platform.editMessage = async (target, { text }) => {
    edits++;
    calls.push(`edit ${target.messageId} ${text}`);
    throw edits === 1
      ? Object.assign(new Error('Too Many Requests'), { retryAfterMs: 0 })
      : new Error('Bad Request');
  };
  await ask();
  await clock.advance(10_000);
  await until(t, () => calls.length === 1);
  await clock.advance(5_000);
  await until(t, () => calls.length === 2);
  await clock.advance(5_000);
  await until(t, () => calls.length === 3);
  // Each failure skips that update; neither is tried again.
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(calls.length, 3);
  pause.wait.resolve();
  await f.gateway.idle();
  assert.deepEqual(calls, [
    'send Thinking… 0:10',
    'edit bot-1 Thinking… 0:15',
    'edit bot-1 Thinking… 0:20',
    'send Answer',
    'delete bot-1',
  ]);
  assert.equal(f.store.listChatTasks(chat)[0]?.status, 'sent');
});

test('a turn the agent started for an unaddressed group message shows no status', async (t) => {
  const pause = gate();
  const { f, clock, calls, ask } = await statusFixture(t, [
    pause,
    { type: 'text.final', text: 'NO_REPLY: not for me' },
  ]);
  const group = { chatKind: 'group', mentionsBot: false } as const;
  // The chat exists once a first message arrives.
  await f.platform.emit(inbound('first', 'Hello', group));
  f.store.setTriggerMode(chat, 'always');
  await ask(inbound('source', 'Lunch?', group));
  await clock.advance(60_000);
  pause.wait.resolve();
  await f.gateway.idle();
  assert.deepEqual(calls, []);
});
