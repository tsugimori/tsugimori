import type {
  EditedText,
  OutboundMessage,
  PlatformAdapter,
} from '@tsugimori/plugin-sdk';

import { renderCodeMarks, setupCode } from '@tsugimori/plugin-sdk';
import { SqliteStore } from '@tsugimori/storage-sqlite';
import { Tracer } from '@tsugimori/trace';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import { progressTitle, RunnerJobProgress } from '../src/job-progress.ts';
import { newJobRecord, runnerJobProvider } from '../src/jobs.ts';
import { Outbound } from '../src/outbound.ts';

const codeMarks = /[]/u;

function setup(t: TestContext) {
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
      edits.push(message);
      edited.resolve();
    },
    async deleteMessage() {},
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
    adapterSignal: () => session.signal,
    connected: () => true,
    get: () => job,
    keep: () => false,
    locale: () => 'en',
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
  return { edits, job, nextEdit, progress, sent };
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
