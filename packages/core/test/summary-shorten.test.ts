import type { AgentRequest } from '@tsugimori/plugin-sdk';

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { summaryMaxChars } from '../src/summary.ts';
import { chat, fixture, inbound, until } from './fixtures/gateway.ts';

const group = { chatKind: 'group' } as const;

/** A multi-section summary over the limit, whose newest status is the last line. */
const oversized = [
  '## Permissions',
  '- Only the owner merges.',
  '',
  '## Events',
  ...Array.from(
    { length: 80 },
    (_, i) => `- Event ${i}: ${'something happened. '.repeat(3)}`,
  ),
  '',
  '## Ticket status',
  '- #60 is done.',
  '- #63 waits for the owner to answer Q1.',
].join('\n');

const isRewrite = (request: AgentRequest) =>
  request.context[0]!.content.startsWith('This conversation summary has');

async function summarize(
  answer: (request: AgentRequest, index: number) => string,
  options: Parameters<typeof fixture>[3] = {},
) {
  const summaries: AgentRequest[] = [];
  const replies: number[] = [];
  return {
    summaries,
    replies,
    async start(t: Parameters<typeof fixture>[0]) {
      const f = await fixture(
        t,
        async function* (request) {
          if (request.purpose === 'summary') {
            summaries.push(request);
            const text = answer(request, summaries.length - 1);
            if (text === 'throw') throw new Error('Provider overloaded');
            yield { type: 'text.final', text };
            return;
          }
          if (request.purpose) return;
          replies.push(Date.now());
          yield { type: 'text.final', text: 'reply' };
        },
        true,
        {
          context: { recentMessages: 2, summary: { minMessages: 2 } },
          ...options,
        },
      );
      for (const id of ['one', 'two', 'three', 'four'])
        await f.platform.emit(inbound(id, `Message ${id}`, group));
      await f.platform.emit(
        inbound('trigger', 'Summarize', { ...group, mentionsBot: true }),
      );
      await f.gateway.idle();
      return f;
    },
  };
}

function shortenRecord(f: Awaited<ReturnType<typeof fixture>>) {
  return f.trace.recent.find(({ name }) => name === 'summary.shorten')?.attrs;
}

test('a summary within the limit is saved as written without another model call', async (t) => {
  const run = await summarize(() => 'Short summary.');
  const f = await run.start(t);
  await until(t, () => f.store.getSummary(chat)?.text === 'Short summary.');
  assert.equal(run.summaries.length, 1);
  assert.equal(shortenRecord(f), undefined);
});

for (const locale of ['en', 'zh-TW'] as const)
  test(`a summary over the limit is rewritten once in the background (${locale})`, async (t) => {
    const rewritten =
      '## Permissions\n- Only the owner merges.\n\n## Ticket status\n- #63 waits.';
    const run = await summarize(
      (request) => (isRewrite(request) ? rewritten : oversized),
      { locale },
    );
    const f = await run.start(t);
    assert.equal(run.replies.length, 1);
    await until(t, () => f.store.getSummary(chat)?.text === rewritten);
    assert.equal(run.summaries.length, 2);
    const rewrite = run.summaries[1]!;
    assert.ok(isRewrite(rewrite));
    assert.equal(rewrite.tools.length, 0);
    assert.match(
      rewrite.context[0]!.content,
      locale === 'zh-TW' ? /Traditional Chinese/u : /English/u,
    );
    assert.match(rewrite.context[0]!.content, /at most 4,000 characters/u);
    assert.equal(rewrite.context[1]!.content, oversized);
    assert.equal(rewrite.context.length, 2);
    assert.deepEqual(shortenRecord(f), {
      ...chat,
      taskId: shortenRecord(f)!.taskId,
      originalChars: oversized.length,
      rewrite: true,
      rewrittenChars: rewritten.length,
      removedEntries: 0,
      savedChars: rewritten.length,
    });
  });

test('a rewrite still over the limit is trimmed by whole entries and keeps the latest status', async (t) => {
  const run = await summarize(() => oversized);
  const f = await run.start(t);
  await until(t, () => Boolean(f.store.getSummary(chat)?.text));
  const saved = f.store.getSummary(chat)!.text;
  assert.equal(run.summaries.length, 2);
  assert.ok(saved.length <= summaryMaxChars);
  assert.ok(saved.startsWith('## Permissions\n- Only the owner merges.'));
  assert.ok(saved.endsWith('- #63 waits for the owner to answer Q1.'));
  assert.ok(saved.includes('- Event 79:'));
  assert.ok(!saved.includes('- Event 0:'));
  for (const line of saved.split('\n'))
    assert.ok(!line || line.startsWith('#') || /[.:]\s*$/u.test(line), line);
  const record = shortenRecord(f)!;
  assert.equal(record.rewrittenChars, oversized.length);
  assert.equal(record.savedChars, saved.length);
  assert.ok(Number(record.removedEntries) > 0);
});

test('a failed rewrite logs its full error and trims by whole entries', async (t) => {
  const run = await summarize((_, index) => (index ? 'throw' : oversized));
  const f = await run.start(t);
  await until(t, () => Boolean(f.store.getSummary(chat)?.text));
  const saved = f.store.getSummary(chat)!.text;
  assert.ok(saved.length <= summaryMaxChars);
  assert.ok(saved.endsWith('- #63 waits for the owner to answer Q1.'));
  const failure = f.logs.find(
    ({ event }) => event === 'summary.rewrite_failed',
  );
  assert.match(failure?.error ?? '', /^Error: Provider overloaded\n {4}at /u);
  const record = shortenRecord(f)!;
  assert.match(String(record.rewriteError), /^Error: Provider overloaded/u);
  assert.equal(record.rewrittenChars, undefined);
  assert.ok(Number(record.removedEntries) > 0);
});

test('a rewrite that times out trims by whole entries', async (t) => {
  const summaries: AgentRequest[] = [];
  const f = await fixture(
    t,
    async function* (request) {
      if (request.purpose === 'summary') {
        summaries.push(request);
        if (summaries.length > 1) {
          const { signal } = request;
          await new Promise((_, reject) => {
            signal?.addEventListener('abort', () => reject(signal.reason));
          });
          return;
        }
        yield { type: 'text.final', text: oversized };
        return;
      }
      if (request.purpose) return;
      yield { type: 'text.final', text: 'reply' };
    },
    true,
    {
      context: {
        recentMessages: 2,
        summary: { minMessages: 2, timeoutMs: 1_000 },
      },
    },
  );
  for (const id of ['one', 'two', 'three', 'four'])
    await f.platform.emit(inbound(id, `Message ${id}`, group));
  await f.platform.emit(
    inbound('trigger', 'Summarize', { ...group, mentionsBot: true }),
  );
  await f.gateway.idle();
  await until(t, () => Boolean(f.store.getSummary(chat)?.text));
  assert.equal(summaries.length, 2);
  const saved = f.store.getSummary(chat)!.text;
  assert.ok(saved.length <= summaryMaxChars);
  assert.ok(saved.endsWith('- #63 waits for the owner to answer Q1.'));
  assert.ok(f.logs.some(({ event }) => event === 'summary.rewrite_failed'));
});

test('/forgot rebuilds an oversized summary by trimming whole entries without a rewrite call', async (t) => {
  const summaries: AgentRequest[] = [];
  const f = await fixture(
    t,
    async function* (request) {
      if (request.purpose === 'summary') {
        summaries.push(request);
        yield { type: 'text.final', text: oversized };
        return;
      }
      if (request.purpose) return;
      yield { type: 'text.final', text: 'reply' };
    },
    true,
    { context: { recentMessages: 2, summary: { minMessages: 2 } } },
  );
  for (const id of ['one', 'two', 'three', 'four'])
    await f.platform.emit(inbound(id, `Message ${id}`, group));
  await f.platform.emit(
    inbound('trigger', 'Summarize', { ...group, mentionsBot: true }),
  );
  await f.gateway.idle();
  await until(t, () => Boolean(f.store.getSummary(chat)?.text));
  assert.equal(summaries.length, 2);

  await f.platform.emit(
    inbound('forget', '/forgot', { ...group, replyTo: { id: 'two' } }),
  );
  await until(t, () => Boolean(f.store.getSummary(chat)?.text));
  await f.gateway.idle();
  assert.equal(summaries.length, 3);
  assert.ok(isRewrite(summaries[1]!));
  assert.ok(!isRewrite(summaries[2]!));
  const saved = f.store.getSummary(chat)!.text;
  assert.ok(saved.length <= summaryMaxChars);
  assert.ok(saved.endsWith('- #63 waits for the owner to answer Q1.'));
  const records = f.trace.recent.filter(
    ({ name }) => name === 'summary.shorten',
  );
  assert.equal(records.length, 2);
  assert.equal(records[1]!.attrs.rewrite, false);
  assert.equal(records[1]!.attrs.rewrittenChars, undefined);
  assert.ok(Number(records[1]!.attrs.removedEntries) > 0);
});
