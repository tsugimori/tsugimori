import type { TraceSpan } from '@tsugimori/storage';

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Tracer } from '../src/index.ts';

test('queues synchronous and asynchronous spans and flushes them as a batch', async () => {
  const batches: TraceSpan[][] = [];
  const trace = new Tracer(
    {
      writeTraceSpans: (spans) => {
        batches.push([...spans]);
      },
    },
    { ringSize: 2 },
  );
  assert.equal(
    trace.span('first', {}, () => 1),
    1,
  );
  assert.equal(
    await trace.span('second', { agent: 'fake' }, () => Promise.resolve(2)),
    2,
  );
  assert.throws(
    () =>
      trace.span('third', {}, () => {
        throw new Error('test');
      }),
    /test/,
  );
  assert.equal(batches.length, 0);
  assert.deepEqual(
    trace.recent.map(({ name }) => name),
    ['second', 'third'],
  );
  await trace.flush();
  assert.equal(batches.length, 1);
  assert.deepEqual(
    batches[0]?.map(({ name, status }) => [name, status]),
    [
      ['first', 'ok'],
      ['second', 'ok'],
      ['third', 'error'],
    ],
  );
  assert.ok(
    batches[0]?.every(
      (span) => span.durationMs >= 0 && span.endedAt >= span.startedAt,
    ),
  );
});

test('a failed background flush passes the error to onError and keeps the spans', async () => {
  const failure = new Error('database is locked', {
    cause: new Error('SQLITE_BUSY'),
  });
  const reported = Promise.withResolvers<unknown>();
  let fail = true;
  const written: string[] = [];
  const trace = new Tracer(
    {
      writeTraceSpans: (spans) => {
        if (fail) throw failure;
        written.push(...spans.map(({ name }) => name));
      },
    },
    { flushDelayMs: 0, onError: reported.resolve },
  );
  trace.record('span', {});
  assert.equal(await reported.promise, failure);
  fail = false;
  await trace.flush();
  assert.deepEqual(written, ['span']);
});

test('without onError a failed background flush logs the full error', async (t) => {
  const lines: string[] = [];
  const logged = Promise.withResolvers<void>();
  t.mock.method(console, 'error', (line: string) => {
    lines.push(line);
    logged.resolve();
  });
  const trace = new Tracer(
    {
      writeTraceSpans: () => {
        throw new Error('disk I/O error', { cause: new Error('ENOSPC') });
      },
    },
    { flushDelayMs: 0 },
  );
  trace.record('span', {});
  await logged.promise;
  const entry = JSON.parse(lines[0] ?? '{}') as Record<string, unknown>;
  assert.equal(entry.event, 'trace.flush_failed');
  assert.match(String(entry.error), /^Error: disk I\/O error\n\s+at /);
  assert.match(String(entry.error), /\[cause\]: Error: ENOSPC/);
});
