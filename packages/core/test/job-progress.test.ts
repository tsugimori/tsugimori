import type {
  EditedText,
  JobRecord,
  OutboundMessage,
  PlatformAdapter,
} from '@tsugimori/plugin-sdk';

import { renderCodeMarks, setupCode } from '@tsugimori/plugin-sdk';
import { SqliteStore } from '@tsugimori/storage-sqlite';
import { Tracer } from '@tsugimori/trace';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import type { RunnerJobActivity } from '../src/runner-protocol.ts';

import {
  progressTitle,
  RunnerJobProgress,
  stallSegment,
} from '../src/job-progress.ts';
import { newJobRecord, runnerJobProvider } from '../src/jobs.ts';
import { Outbound } from '../src/outbound.ts';
import { systemMessages } from '../src/system-messages.ts';

const codeMarks = /[]/u;

type Activity = Omit<RunnerJobActivity, 'jobId'>;

function setup(
  t: TestContext,
  {
    keep = false,
    locale = 'en',
  }: { keep?: boolean; locale?: 'en' | 'zh-TW' } = {},
) {
  const state: { activity?: Activity; failEdits: number } = { failEdits: 0 };
  const store = new SqliteStore(':memory:');
  const trace = new Tracer(store, { ringSize: 50 });
  const outbound = new Outbound({
    hooks: undefined as never,
    log: () => {},
    store,
    trace,
  });
  const sent: OutboundMessage[] = [];
  const edits: EditedText[] = [];
  const deleted: true[] = [];
  let edited = Promise.withResolvers<void>();
  const adapter: PlatformAdapter = {
    id: 'fake-main',
    kind: 'fake',
    capabilities: { outboundRate: { editIntervalMs: 0, minIntervalMs: 0 } },
    async start() {},
    async stop() {},
    async send(message) {
      sent.push(message);
      return { messageId: `m${sent.length}` };
    },
    async editMessage(_target, message) {
      if (state.failEdits > 0) {
        state.failEdits -= 1;
        edited.resolve();
        throw new Error('edit refused');
      }
      edits.push(message);
      edited.resolve();
    },
    async deleteMessage() {
      deleted.push(true);
    },
  };
  const job = newJobRecord({
    adapterId: adapter.id,
    chatId: 'room',
    label: 'fix #15',
    provider: runnerJobProvider,
    runnerId: 'runner',
    startedAt: Date.now(),
    status: 'running',
    userId: 'owner',
  });
  const session = new AbortController();
  const progress = new RunnerJobProgress({
    activity: (current: JobRecord) =>
      current.status === 'running' ? state.activity : undefined,
    adapterSignal: () => session.signal,
    connected: () => true,
    get: () => job,
    keep: () => keep,
    locale: () => locale,
    log: () => {},
    outbound,
    redact: (text) => text,
    remember: () => {},
    target: () => ({ adapter, address: { chatId: 'room' } }),
  });
  t.after(async () => {
    await progress.close();
    session.abort();
    await trace.flush();
    store.close();
  });
  const nextEdit = async () => {
    await edited.promise;
    edited = Promise.withResolvers<void>();
  };
  return { deleted, edits, job, nextEdit, progress, sent, state };
}

test('a runner job’s progress shows its ID as inline code when sent and when edited', async (t) => {
  const { edits, job, nextEdit, progress, sent } = setup(t);
  const id = job.id.slice(0, 8);
  progress.update(job);
  await t.waitFor(() => assert.equal(sent.length, 1));
  assert.equal(sent[0]!.format, 'markdown');
  assert.match(
    sent[0]!.text,
    new RegExp(`^job \`${id}\` · fix \\\\#15 · runner · `),
  );
  assert.doesNotMatch(sent[0]!.text, codeMarks);

  progress.update(job, 'Cloning');
  await nextEdit();
  assert.equal(edits[0]!.format, 'markdown');
  assert.match(
    edits[0]!.text,
    new RegExp(`^job \`${id}\` · fix \\\\#15 · runner · `),
  );
  assert.match(edits[0]!.text, /\nCloning$/);
  assert.doesNotMatch(edits[0]!.text, codeMarks);
});

test('code marks become Markdown only in plain text', () => {
  const text = `job ${setupCode('b9b707ac')} · runner`;
  assert.deepEqual(renderCodeMarks({ text }), {
    format: 'markdown',
    text: 'job `b9b707ac` · runner',
  });
  // Agent Markdown keeps its syntax; a stray mark is only dropped.
  assert.deepEqual(
    renderCodeMarks({ format: 'markdown', text: `**${text}**` }),
    {
      format: 'markdown',
      text: '**job b9b707ac · runner**',
    },
  );
  const plain = { text: 'job b9b707ac' };
  assert.equal(renderCodeMarks(plain), plain);
});

test('code marks without entities convert as before', () => {
  const open = '';
  const close = '';
  // Plain text: marks become Markdown; a stray mark is dropped.
  assert.deepEqual(
    renderCodeMarks({ text: `a_b ${setupCode('x')} ${open}`, entities: [] }),
    { format: 'markdown', text: 'a\\_b `x` ', entities: [] },
  );
  // An empty marked value is not code.
  assert.deepEqual(renderCodeMarks({ text: `${open} ${close}!` }), {
    format: 'markdown',
    text: ' \\!',
  });
  assert.deepEqual(renderCodeMarks({ text: `job ${close}1` }), {
    text: 'job 1',
  });
});

test('the progress header, relayed question and answered edit render as before', () => {
  const m = systemMessages('en').jobs;
  // The first progress send and its edits carry the same header.
  assert.deepEqual(
    renderCodeMarks({
      chatId: 'room',
      text: `${m.progressHeader('b9b707ac', 'fix', 'runner', 'running', '1:00')}\nCloning`,
    }),
    {
      chatId: 'room',
      format: 'markdown',
      text: 'job `b9b707ac` · fix · runner · running · 1\\:00\nCloning',
    },
  );
  const question = m.question('b9b707ac', '#15', 'Which one?', 'Use (a).');
  const relayed = {
    chatId: 'room',
    text: question,
    parseTextMentions: false,
  };
  assert.deepEqual(renderCodeMarks(relayed), {
    ...relayed,
    format: 'markdown',
    text: "Job `b9b707ac` \\(\\#15\\) needs your decision\\:\nUse \\(a\\)\\.\nReply to this message to answer\\.\n\nThe lead\\'s question\\:\nWhich one\\?",
  });
  // The answered edit appends to the stored question text.
  const answered = `${question.replace(/[]/gu, '')}\n\n${m.answered('a')}`;
  assert.deepEqual(renderCodeMarks({ text: answered }), { text: answered });
  assert.deepEqual(
    renderCodeMarks({ text: `${question}\n\n${m.answered('a')}` }).text,
    "Job `b9b707ac` \\(\\#15\\) needs your decision\\:\nUse \\(a\\)\\.\nReply to this message to answer\\.\n\nThe lead\\'s question\\:\nWhich one\\?\n\nAnswered\\: a",
  );
});

test('a message with entities and no marks is returned as is', () => {
  const message = {
    chatId: 'room',
    text: 'Runner b9b707ac: connected',
    entities: [{ type: 'bold' as const, offset: 0, length: 6 }],
    parseTextMentions: false,
  };
  assert.equal(renderCodeMarks(message), message);
  assert.equal(
    renderCodeMarks({ ...message, format: 'markdown' as const }).text,
    message.text,
  );
});

test('code marks in text with entities become code entities', () => {
  const text = `Runner ${setupCode('b9b707ac')}: ${setupCode('Bot')} done`;
  const bold = { type: 'bold' as const, offset: 0, length: 6 };
  const after = { type: 'bold' as const, offset: text.length - 4, length: 4 };
  const rendered = renderCodeMarks({ text, entities: [bold, after] });
  assert.equal(rendered.text, 'Runner b9b707ac: Bot done');
  assert.equal('format' in rendered, false);
  assert.deepEqual(
    rendered.entities?.map(({ type, offset, length }) => [
      type,
      rendered.text.slice(offset, offset + length),
    ]),
    [
      ['bold', 'Runner'],
      ['code', 'b9b707ac'],
      ['code', 'Bot'],
      ['bold', 'done'],
    ],
  );
  // A marked value inside another entity stays plain; stray marks go too.
  assert.deepEqual(
    renderCodeMarks({
      format: 'markdown',
      text: `**${setupCode('id')}** `,
      entities: [{ type: 'bold', offset: 2, length: 4 }],
    }),
    {
      format: 'markdown',
      text: '**id** ',
      entities: [{ type: 'bold', offset: 2, length: 2 }],
    },
  );
});

test('a runner job’s progress header names its ticket and clipped label once', () => {
  const long = 'a'.repeat(70);
  assert.equal(progressTitle({ label: 'fix  it', ticketId: null }), 'fix it');
  assert.equal(progressTitle({ label: 'fix it', ticketId: 13 }), '#13 fix it');
  assert.equal(
    progressTitle({ label: '#13 fix it', ticketId: 13 }),
    '#13 fix it',
  );
  assert.equal(
    progressTitle({ label: '#130 fix it', ticketId: 13 }),
    '#13 #130 fix it',
  );
  assert.equal(
    progressTitle({ label: long, ticketId: 13 }),
    `#13 ${'a'.repeat(59)}…`,
  );
});

const minute = 60_000;
/** The text without the Markdown escapes the platform receives. */
const plain = (text: string) => text.replace(/\\(.)/gu, '$1');
const quiet = (minutes: number, extra: Partial<Activity> = {}): Activity => ({
  quietMs: minutes * minute,
  stallId: '7',
  turnEnded: false,
  ...extra,
});
const check =
  'corepack pnpm check > $TMPDIR/check.log 2>&1; echo exit=$?; tail -n 50 $TMPDIR/check.log';

test('the stall segment names the command and its time, or the quiet time, and is marked from 15 minutes', () => {
  // Under 2 minutes, and without a report, there is none.
  assert.equal(stallSegment(undefined, 'zh-TW'), undefined);
  assert.equal(stallSegment(quiet(1.99), 'zh-TW'), undefined);
  assert.equal(
    stallSegment(
      quiet(2.5, { command: { text: check, runningMs: 3 * minute } }),
      'zh-TW',
    ),
    '正在跑 corepack pnpm check > $TMPDIR/check.log 2>&1; echo exit=$?;… · 已 3 分',
  );
  assert.equal(stallSegment(quiet(6.2), 'zh-TW'), '已 6 分沒有新輸出');
  assert.equal(
    stallSegment(
      quiet(15, { command: { text: check, runningMs: 32 * minute } }),
      'zh-TW',
    ),
    '⚠ 正在跑 corepack pnpm check > $TMPDIR/check.log 2>&1; echo exit=$?;… · 已 32 分',
  );
  assert.equal(stallSegment(quiet(32), 'zh-TW'), '⚠ 已 32 分沒有新輸出');
  assert.equal(stallSegment(quiet(65), 'zh-TW'), '⚠ 已 1 小時 5 分沒有新輸出');
  assert.equal(
    stallSegment(
      quiet(3, { command: { text: 'Agent', runningMs: 4 * minute } }),
      'en',
    ),
    'running Agent · 4 min',
  );
  assert.equal(stallSegment(quiet(75), 'en'), '⚠ no new output for 1 h 15 min');
  // Only the first line of a command shows.
  assert.equal(
    stallSegment(
      quiet(3, { command: { text: 'sleep 1\nsleep 2', runningMs: minute } }),
      'en',
    ),
    'running sleep 1 · 1 min',
  );
});

test('a background command the runner clipped to 60 characters shows as the whole command did', () => {
  // The runner sends a background task's command as its first 60 characters
  // and `…`; the status message reads it the same as the 200-character text.
  const clipped =
    'corepack pnpm check > $TMPDIR/check.log 2>&1; echo exit=$?;…';
  for (const quietMinutes of [2.5, 15])
    assert.equal(
      stallSegment(
        quiet(quietMinutes, { command: { text: clipped, runningMs: minute } }),
        'zh-TW',
      ),
      stallSegment(
        quiet(quietMinutes, { command: { text: check, runningMs: minute } }),
        'zh-TW',
      ),
    );
});

test('delete mode shows the stall after the header, refreshed with it, and drops it after new output', async (t) => {
  const { edits, job, nextEdit, progress, sent, state } = setup(t, {
    locale: 'zh-TW',
  });
  state.activity = quiet(1);
  progress.update(job);
  await t.waitFor(() => assert.equal(sent.length, 1));
  assert.doesNotMatch(sent[0]!.text, /沒有新輸出|正在跑/);
  progress.update(job, 'Running the checks');
  await nextEdit();
  assert.doesNotMatch(plain(edits.at(-1)!.text), /沒有新輸出|正在跑/);
  // A report on its own does not edit the message in delete mode.
  state.activity = quiet(3, {
    command: { text: check, runningMs: 3 * minute },
  });
  progress.activity(job);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(edits.length, 1);
  // The header's own refresh carries it.
  progress.update(job);
  await nextEdit();
  const [header, line] = plain(edits.at(-1)!.text).split('\n');
  assert.match(header!, / · 正在跑 corepack pnpm check .*;… · 已 3 分$/u);
  assert.equal(line, 'Running the checks');
  state.activity = quiet(6);
  progress.update(job);
  await nextEdit();
  assert.match(
    plain(edits.at(-1)!.text).split('\n')[0]!,
    / · 已 6 分沒有新輸出$/u,
  );
  state.activity = quiet(16);
  progress.update(job);
  await nextEdit();
  assert.match(
    plain(edits.at(-1)!.text).split('\n')[0]!,
    / · ⚠ 已 16 分沒有新輸出$/u,
  );
  // New output ends it.
  state.activity = quiet(0.5);
  progress.update(job, 'Checks passed');
  await nextEdit();
  assert.doesNotMatch(plain(edits.at(-1)!.text), /沒有新輸出|正在跑/);
  assert.match(plain(edits.at(-1)!.text), /\nChecks passed$/);
});

test('keep mode shows the stall after the last line without a new line and keeps no trace of it', async (t) => {
  const { deleted, edits, job, nextEdit, progress, sent, state } = setup(t, {
    keep: true,
    locale: 'zh-TW',
  });
  progress.update(job);
  await t.waitFor(() => assert.equal(sent.length, 1));
  progress.update(job, 'Running the checks');
  await nextEdit();
  const lines = plain(edits.at(-1)!.text);
  assert.match(lines, /\nRunning the checks$/);
  state.activity = quiet(1);
  progress.activity(job);
  state.activity = quiet(3, {
    command: { text: check, runningMs: 3 * minute },
  });
  progress.activity(job);
  await nextEdit();
  assert.equal(
    plain(edits.at(-1)!.text),
    `${lines} · 正在跑 corepack pnpm check > $TMPDIR/check.log 2>&1; echo exit=$?;… · 已 3 分`,
  );
  // The same text changes nothing; a new minute edits the note in place.
  const count = edits.length;
  progress.activity(job);
  state.activity = quiet(16, {
    command: { text: check, runningMs: 16 * minute },
  });
  progress.activity(job);
  await nextEdit();
  assert.equal(edits.length, count + 1);
  assert.equal(
    plain(edits.at(-1)!.text).split('\n').length,
    lines.split('\n').length,
  );
  assert.match(
    plain(edits.at(-1)!.text),
    /Running the checks · ⚠ 正在跑 .* · 已 16 分$/u,
  );
  // A new progress line replaces the note.
  progress.update(job, 'Checks passed');
  await nextEdit();
  assert.equal(plain(edits.at(-1)!.text), `${lines}\nChecks passed`);
  // Stalled again, then the job ends: the kept message has no segment.
  state.activity = quiet(20);
  progress.activity(job);
  await nextEdit();
  assert.match(plain(edits.at(-1)!.text), / · ⚠ 已 20 分沒有新輸出$/u);
  job.status = 'done';
  job.endedAt = Date.now();
  progress.update(job);
  await t.waitFor(() =>
    assert.doesNotMatch(plain(edits.at(-1)!.text), /沒有新輸出|正在跑/),
  );
  await progress.close();
  assert.match(plain(edits.at(-1)!.text), /\nChecks passed\n工作 /);
  assert.equal(deleted.length, 0);
});

test('a refused edit of the stall segment is skipped and the next report shows it', async (t) => {
  const { edits, job, nextEdit, progress, sent, state } = setup(t, {
    keep: true,
  });
  progress.update(job);
  await t.waitFor(() => assert.equal(sent.length, 1));
  state.failEdits = 1;
  state.activity = quiet(3);
  assert.doesNotThrow(() => progress.activity(job));
  await nextEdit();
  assert.equal(edits.length, 0);
  state.activity = quiet(4);
  progress.activity(job);
  await nextEdit();
  assert.match(plain(edits.at(-1)!.text), / · no new output for 4 min$/);
});

test('a job that is not running, or has no report, shows no stall', async (t) => {
  const { edits, job, nextEdit, progress, sent, state } = setup(t);
  progress.update(job);
  await t.waitFor(() => assert.equal(sent.length, 1));
  for (const status of ['queued', 'waiting_input'] as const) {
    job.status = status;
    state.activity = quiet(30);
    progress.update(job, `now ${status}`);
    await nextEdit();
    assert.doesNotMatch(plain(edits.at(-1)!.text), /output/);
  }
  job.status = 'running';
  state.activity = undefined;
  progress.update(job, 'running again');
  await nextEdit();
  assert.doesNotMatch(plain(edits.at(-1)!.text), /output|running \S+ ·/);
});
