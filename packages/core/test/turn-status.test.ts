import type { Config } from '@tsugimori/config';
import type {
  AgentConnector,
  AgentEvent,
  OutboundMessage,
} from '@tsugimori/plugin-sdk';
import type { TestContext } from 'node:test';

import { plainSetupText } from '@tsugimori/plugin-sdk';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { telegramMessageParts } from '../../../plugins/platform-telegram/src/message-text.ts';
import { newJobRecord, runnerJobProvider } from '../src/jobs.ts';
import { formatElapsed, TurnStatus } from '../src/turn-status.ts';
import {
  chat,
  fixture,
  inbound,
  manualClock,
  until,
} from './fixtures/gateway.ts';

/** Text as a platform shows it: without the Markdown escapes of gateway text. */
const visible = (text: string) => text.replace(/\\([!-/:-@[-`{-~])/gu, '$1');

type Step =
  AgentEvent | { progress: string } | { wait: PromiseWithResolvers<void> };

/**
 * A gateway whose agent plays `steps` and whose status clock the test
 * drives. Each `wait` step pauses the agent until the test resolves it.
 */
async function statusFixture(
  t: TestContext,
  steps: Step[],
  options: {
    credentials?: Record<string, string>;
    keep?: boolean;
    locale?: 'en' | 'zh-TW';
  } = {},
) {
  const clock = manualClock();
  const calls: string[] = [];
  const tasks: Config['tasks'] = options.keep
    ? { progress: { keep: 'keep' } }
    : undefined;
  const started = Promise.withResolvers<void>();
  const progressResults: unknown[] = [];
  const run: AgentConnector['run'] = async function* (request) {
    started.resolve();
    for (const step of steps) {
      if ('wait' in step) await step.wait.promise;
      else if ('progress' in step)
        progressResults.push(
          await request.tools
            .find(({ name }) => name === 'send.progress')!
            .run({ text: step.progress }),
        );
      else yield step;
    }
  };
  const f = await fixture(t, run, true, {
    credentials: options.credentials,
    locale: options.locale ?? 'zh-TW',
    now: clock.now,
    schedule: clock.schedule,
    tasks,
  });
  const { platform } = f.platform;
  platform.capabilities.outboundRate = { minIntervalMs: 0, editIntervalMs: 0 };
  const send = platform.send.bind(platform);
  platform.send = (message, sendOptions) => {
    calls.push(`send ${visible(message.text)}`);
    return send(message, sendOptions);
  };
  platform.editMessage = async (target, { text }) => {
    calls.push(`edit ${target.messageId} ${visible(text)}`);
  };
  platform.deleteMessage = async ({ messageId }) => {
    calls.push(`delete ${messageId}`);
  };
  /** Sends the question and waits until the agent runs. */
  const ask = async (message = inbound('source', 'Question')) => {
    await f.platform.emit(message);
    await started.promise;
  };
  return { f, clock, calls, ask, progressResults };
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

test('a status message that fails to send leaves the agent’s own status free to send', async (t) => {
  const pause = gate();
  const { f, clock, calls, ask, progressResults } = await statusFixture(
    t,
    [pause, { progress: 'Reading' }, { type: 'text.final', text: 'Answer' }],
    { locale: 'en' },
  );
  const { platform } = f.platform;
  const send = platform.send.bind(platform);
  platform.send = (message, options) => {
    if (message.text === 'Thinking… 0:10') {
      calls.push('failed send');
      return Promise.reject(new Error('Network down'));
    }
    return send(message, options);
  };
  await ask();
  await clock.advance(10_000);
  await until(t, () => calls.includes('failed send'));
  // The failed status is not tried again.
  await clock.advance(5_000);
  pause.wait.resolve();
  await f.gateway.idle();
  assert.deepEqual(progressResults, [{ queued: true }]);
  assert.deepEqual(calls, [
    'failed send',
    'send Reading',
    'send Answer',
    'delete bot-1',
  ]);
});

test('after the agent’s own status fails to send, its later statuses are skipped', async (t) => {
  const pause = gate();
  const { f, calls, ask, progressResults } = await statusFixture(
    t,
    [
      { progress: 'One' },
      pause,
      { progress: 'Two' },
      { type: 'text.final', text: 'Answer' },
    ],
    { locale: 'en' },
  );
  const { platform } = f.platform;
  const send = platform.send.bind(platform);
  let failed = false;
  platform.send = (message, options) => {
    if (message.text === 'One') {
      failed = true;
      return Promise.reject(new Error('Network down'));
    }
    return send(message, options);
  };
  await ask();
  await until(t, () => failed);
  // The next status follows only once the failure has been handled.
  await until(t, () =>
    f.logs.some(({ event }) => event === 'outbound.progress_send_failed'),
  );
  pause.wait.resolve();
  await f.gateway.idle();
  assert.deepEqual(progressResults, [{ queued: true }, { skipped: true }]);
  assert.deepEqual(calls, ['send Answer']);
});

test('after a rate limit the status waits out the retry delay and holds no edit ahead of the reply', async (t) => {
  const retryAfterMs = 150;
  const run = async (finish: boolean, editIntervalMs: number) => {
    const pause = gate();
    const { f, clock, calls, ask } = await statusFixture(
      t,
      [pause, { type: 'text.final', text: 'Answer' }],
      { locale: 'en' },
    );
    const { platform } = f.platform;
    const rate = { minIntervalMs: 0, editIntervalMs: 60 };
    platform.capabilities.outboundRate = rate;
    const at: number[] = [];
    let edits = 0;
    platform.editMessage = async (target, { text }) => {
      at.push(performance.now());
      calls.push(`edit ${target.messageId} ${text}`);
      if (++edits === 1) {
        // Only the wait after the rate limit follows the given interval.
        rate.editIntervalMs = editIntervalMs;
        throw Object.assign(new Error('Too Many Requests'), { retryAfterMs });
      }
    };
    const send = platform.send.bind(platform);
    platform.send = (message, options) => {
      at.push(performance.now());
      return send(message, options);
    };
    await ask();
    await clock.advance(10_000);
    await until(t, () => calls.length === 1);
    await clock.advance(5_000);
    await until(t, () => calls.length === 2);
    // The next status is due at once on the clock, but waits for the platform.
    await clock.advance(5_000);
    if (finish) pause.wait.resolve();
    else {
      await until(t, () => calls.length === 3);
      pause.wait.resolve();
    }
    await f.gateway.idle();
    return { at, calls };
  };

  const waited = await run(false, 60);
  assert.deepEqual(waited.calls.slice(0, 3), [
    'send Thinking… 0:10',
    'edit bot-1 Thinking… 0:15',
    'edit bot-1 Thinking… 0:20',
  ]);
  // The retry delay plus the platform's edit interval.
  assert.ok(waited.at[2]! - waited.at[1]! >= retryAfterMs + 50);

  // A reply that is ready meanwhile goes out without a status edit before it.
  // The reply waits only for the retry delay; the status edit, due after the
  // retry delay plus a long edit interval, cannot come first on a slow host.
  const replied = await run(true, 60_000);
  assert.deepEqual(replied.calls, [
    'send Thinking… 0:10',
    'edit bot-1 Thinking… 0:15',
    'send Answer',
    'delete bot-1',
  ]);
});

test('turns in one chat share the status edits, and the agent’s text does not wait for them', async (t) => {
  const clock = manualClock();
  const start = clock.now();
  const calls: { at: number; call: string }[] = [];
  const gates = new Map([
    ['a', gate()],
    ['b', gate()],
  ]);
  const written = gate();
  const started = new Set<string>();
  const run: AgentConnector['run'] = async function* (request) {
    const id = request.context.at(-1)!.content as 'a' | 'b';
    started.add(id);
    if (id === 'a') {
      await written.wait.promise;
      await request.tools
        .find(({ name }) => name === 'send.progress')!
        .run({ text: 'Reading' });
    }
    await gates.get(id)!.wait.promise;
    yield { type: 'text.final', text: `Answer ${id}` };
  };
  const f = await fixture(t, run, true, {
    locale: 'en',
    now: clock.now,
    schedule: clock.schedule,
  });
  const { platform } = f.platform;
  platform.capabilities.outboundRate = { minIntervalMs: 0, editIntervalMs: 0 };
  const send = platform.send.bind(platform);
  platform.send = async (message, options) => {
    const receipt = await send(message, options);
    calls.push({
      at: clock.now() - start,
      call: `send ${receipt.messageId} ${message.text}`,
    });
    return receipt;
  };
  platform.editMessage = async (target, { text }) => {
    calls.push({
      at: clock.now() - start,
      call: `edit ${target.messageId} ${text}`,
    });
  };
  platform.deleteMessage = async () => {};
  const edits = () => calls.filter(({ call }) => call.startsWith('edit '));
  const status = () =>
    edits().filter(({ call }) => / (Thinking…|·) /u.test(call));

  await f.platform.emit(inbound('a', 'a'));
  await f.platform.emit(inbound('b', 'b'));
  await until(t, () => started.size === 2);
  await clock.advance(10_000);
  await until(t, () => calls.length === 2);
  const a = calls.find(({ call }) => call.endsWith(' 0:10'))!.call;
  const [aMessage] = a.split(' ').slice(1, 2);
  // Both turns are due every 5 seconds; the chat allows 3 edits at once and
  // one every 4 seconds after that, shared by the turns.
  const total = [2, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 16];
  for (const [tick, count] of total.entries()) {
    await clock.advance(5_000);
    await until(t, () => status().length >= count);
    if (tick === 3) {
      // Right when the chat has no status edit left, the agent's text shows.
      written.wait.resolve();
      await until(t, () =>
        edits().some(({ call }) => call.endsWith(' Reading')),
      );
    }
  }
  await new Promise((resolve) => setTimeout(resolve, 20));
  const times = status().map(({ at }) => at);
  assert.equal(times.length, 16);
  for (const [i, from] of times.entries())
    for (const [j, to] of times.entries())
      if (j > i) assert.ok(j - i + 1 <= 3 + (to - from) / 4_000);
  const reading = edits().find(({ call }) => call.endsWith(' Reading'))!;
  assert.equal(reading.at, 30_000);
  assert.equal(times.filter((at) => at === 30_000).length, 1);
  // Neither turn is left without updates.
  const shown = (from: number, to: number) =>
    new Set(
      status()
        .filter(({ at }) => at >= from && at <= to)
        .map(({ call }) => call.split(' ')[1] === aMessage),
    );
  assert.equal(shown(25_000, 30_000).size, 2);
  assert.equal(shown(60_000, 70_000).size, 2);
  for (const id of ['a', 'b']) gates.get(id)!.wait.resolve();
  await f.gateway.idle();
  for (const id of ['a', 'b'])
    assert.ok(calls.some(({ call }) => call.endsWith(` Answer ${id}`)));
});

/** The progress spans of the chat's only task as the store keeps them. */
async function progressSpans(f: Awaited<ReturnType<typeof fixture>>) {
  await f.trace.flush();
  const task = f.store.listChatTasks(chat)[0]!;
  return f.store
    .taskTrace(task.id)
    .filter(({ name }) => name.startsWith('outbound.progress_'))
    .map(({ attrs, name, status }) => ({
      step: `${name.slice('outbound.progress_'.length)} ${status}`,
      kind: attrs.kind,
      messageId: attrs.messageId,
      // The text before platform formatting, without its marks.
      text:
        typeof attrs.text === 'string'
          ? plainSetupText(attrs.text)
          : attrs.text,
      ...(attrs.error !== undefined && { error: attrs.error }),
    }));
}

test('each send, edit, and deletion of the framework’s status records its text and message ID in order', async (t) => {
  const pause = gate();
  const { f, clock, calls, ask } = await statusFixture(
    t,
    [pause, { type: 'text.final', text: 'Answer' }],
    { locale: 'en' },
  );
  await ask();
  await clock.advance(10_000);
  await until(t, () => calls.length === 1);
  await clock.advance(5_000);
  await until(t, () => calls.length === 2);
  await clock.advance(5_000);
  await until(t, () => calls.length === 3);
  pause.wait.resolve();
  await f.gateway.idle();
  // The chat shows what it showed before.
  assert.deepEqual(calls, [
    'send Thinking… 0:10',
    'edit bot-1 Thinking… 0:15',
    'edit bot-1 Thinking… 0:20',
    'send Answer',
    'delete bot-1',
  ]);
  assert.deepEqual(await progressSpans(f), [
    {
      step: 'send ok',
      kind: 'status',
      messageId: 'bot-1',
      text: 'Thinking… 0:10',
    },
    {
      step: 'edit ok',
      kind: 'status',
      messageId: 'bot-1',
      text: 'Thinking… 0:15',
    },
    {
      step: 'edit ok',
      kind: 'status',
      messageId: 'bot-1',
      text: 'Thinking… 0:20',
    },
    {
      step: 'delete ok',
      kind: 'status',
      messageId: 'bot-1',
      text: 'Thinking… 0:20',
    },
  ]);
  // The status reaches neither the history nor the task record.
  assert.deepEqual(
    f.store
      .listChatMessages(chat)
      .filter(({ direction }) => direction === 'outbound')
      .map(({ text }) => text),
    ['Answer'],
  );
  const task = f.store.listChatTasks(chat)[0]!;
  const record = await f.gateway.admin.task(task.id);
  assert.deepEqual(
    record?.events.filter(({ kind }) => kind === 'progress'),
    [],
  );
});

test('each send, edit, and deletion of the agent’s send.progress message records the whole text it shows in order', async (t) => {
  const gates = [gate(), gate(), gate()];
  const { f, calls, ask } = await statusFixture(
    t,
    [
      { progress: 'Reading #25' },
      gates[0]!,
      { progress: 'Checking the tests' },
      gates[1]!,
      { progress: 'Writing the answer' },
      gates[2]!,
      { type: 'text.final', text: 'Answer' },
    ],
    { locale: 'en' },
  );
  await ask();
  for (const [index, pause] of gates.entries()) {
    await until(t, () => calls.length === index + 1);
    pause.wait.resolve();
  }
  await f.gateway.idle();
  assert.deepEqual(calls, [
    'send Reading #25',
    'edit bot-1 Checking the tests',
    'edit bot-1 Writing the answer',
    'send Answer',
    'delete bot-1',
  ]);
  assert.deepEqual(await progressSpans(f), [
    {
      step: 'send ok',
      kind: 'progress',
      messageId: 'bot-1',
      text: 'Reading #25',
    },
    {
      step: 'edit ok',
      kind: 'progress',
      messageId: 'bot-1',
      text: 'Checking the tests',
    },
    {
      step: 'edit ok',
      kind: 'progress',
      messageId: 'bot-1',
      text: 'Writing the answer',
    },
    {
      step: 'delete ok',
      kind: 'progress',
      messageId: 'bot-1',
      text: 'Writing the answer',
    },
  ]);
  // The task record keeps the agent's lines as before.
  const task = f.store.listChatTasks(chat)[0]!;
  const record = await f.gateway.admin.task(task.id);
  assert.deepEqual(
    record?.events
      .filter(({ kind }) => kind === 'progress')
      .map(({ data }) => (data as { text: string }).text),
    ['Reading #25', 'Checking the tests', 'Writing the answer'],
  );
  assert.deepEqual(
    f.store
      .listChatMessages(chat)
      .filter(({ direction }) => direction === 'outbound')
      .map(({ text }) => text),
    ['Answer'],
  );
});

test('a progress message whose edit fails records the failure and its error', async (t) => {
  const pause = gate();
  const { f, calls, ask } = await statusFixture(
    t,
    [
      { progress: 'One' },
      pause,
      { progress: 'Two' },
      { type: 'text.final', text: 'Answer' },
    ],
    { locale: 'en' },
  );
  f.platform.platform.editMessage = async (target, { text }) => {
    calls.push(`edit ${target.messageId} ${text}`);
    throw new Error('message to edit not found', {
      cause: new Error('Bad Request: MESSAGE_ID_INVALID'),
    });
  };
  await ask();
  await until(t, () => calls.length === 1);
  pause.wait.resolve();
  await f.gateway.idle();
  const edit = (await progressSpans(f)).find(({ step }) =>
    step.startsWith('edit'),
  );
  assert.equal(edit?.step, 'edit error');
  assert.equal(edit.messageId, 'bot-1');
  assert.equal(edit.text, 'Two');
  // The full error through describeError: message, stack, and cause chain.
  assert.match(String(edit.error), /^Error: message to edit not found\n\s+at /);
  assert.match(String(edit.error), /Bad Request: MESSAGE_ID_INVALID/);
});

test('the agent’s progress line keeps its Markdown, so Telegram shows its code', async (t) => {
  const { f, ask } = await statusFixture(
    t,
    [
      { progress: 'Reading `a_b*.ts` and **c**' },
      { type: 'text.final', text: 'Answer' },
    ],
    { locale: 'en' },
  );
  const { platform } = f.platform;
  const sent: OutboundMessage[] = [];
  const send = platform.send.bind(platform);
  platform.send = (message, sendOptions) => {
    sent.push(message);
    return send(message, sendOptions);
  };
  await ask();
  await f.gateway.idle();
  const progress = sent.find(({ text }) => text.startsWith('Reading'))!;
  assert.deepEqual(
    { format: progress.format, text: progress.text },
    { format: 'markdown', text: 'Reading `a_b*.ts` and **c**' },
  );
  assert.deepEqual(telegramMessageParts(progress), [
    {
      text: 'Reading a_b*.ts and c',
      entities: [
        { type: 'code', offset: 8, length: 7 },
        { type: 'bold', offset: 20, length: 1 },
      ],
    },
  ]);
  // The agent's reply is formatted as before.
  const reply = sent.find(({ text }) => text === 'Answer')!;
  assert.equal(reply.format, 'markdown');
});

test('a progress message records its text with secrets redacted', async (t) => {
  const secret = 'fixture-credential-value';
  const { f, calls, ask } = await statusFixture(
    t,
    [
      { progress: `Signing in with ${secret}` },
      { type: 'text.final', text: 'Answer' },
    ],
    { credentials: { apiKey: secret }, locale: 'en' },
  );
  await ask();
  await f.gateway.idle();
  assert.equal(calls.length, 3);
  const spans = await progressSpans(f);
  assert.deepEqual(
    spans.map(({ step }) => step),
    ['send ok', 'delete ok'],
  );
  assert.equal(JSON.stringify(spans).includes(secret), false);
  assert.match(String(spans[0]!.text), /^Signing in with \[redacted\]/);
});

test('the admin trace of a task shows the progress spans of the runner jobs it started', async (t) => {
  const { f, ask } = await statusFixture(
    t,
    [{ type: 'text.final', text: 'Answer' }],
    { locale: 'en' },
  );
  await ask();
  await f.gateway.idle();
  const task = f.store.listChatTasks(chat)[0]!;
  const job = (taskId: string | null) => {
    const record = newJobRecord({
      ...chat,
      label: 'fix #52',
      provider: runnerJobProvider,
      runnerId: 'runner',
      startedAt: Date.now(),
      status: 'running',
      taskId,
      userId: 'owner',
    });
    assert.equal(f.store.createJob(record, { chat: 10, total: 10 }), 'created');
    return record;
  };
  const own = job(task.id);
  const other = job(null);
  for (const { id } of [own, other])
    f.trace.record('outbound.progress_edit', {
      kind: 'job',
      jobId: id,
      messageId: `m-${id}`,
      taskId: `job:${id}`,
      text: `job ${id}`,
    });
  await f.trace.flush();
  const spans = f.gateway.admin
    .trace(task.id)!
    .spans.filter(({ name }) => name === 'outbound.progress_edit');
  assert.deepEqual(
    spans.map(({ attrs }) => attrs),
    [
      {
        kind: 'job',
        jobId: own.id,
        messageId: `m-${own.id}`,
        taskId: `job:${own.id}`,
        text: `job ${own.id}`,
      },
    ],
  );
});
