import type { WorkspaceConfig } from '@tsugimori/config';

import { ToolFailure } from '@tsugimori/plugin-sdk';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { describeErrorDetail } from '../src/errors.ts';
import { ToolDetails } from '../src/tool-details.ts';

const secret = 'fixture-secret-value';

function failure() {
  const root = Object.assign(new Error(`socket closed for ${secret}`), {
    code: 'ECONNRESET',
  });
  return new ToolFailure('Could not reach the server', { cause: root });
}

test('describeErrorDetail keeps message, code, stack, and the cause chain, redacted', () => {
  const detail = describeErrorDetail(failure(), (text) =>
    text.replaceAll(secret, '[redacted]'),
  );
  assert.match(detail, /^Error: Could not reach the server\n\s+at /);
  assert.match(
    detail,
    /\nCaused by: Error: socket closed for \[redacted\] \[code ECONNRESET\]\n\s+at /,
  );
  assert.ok(!detail.includes(secret));
  assert.equal(describeErrorDetail('plain text'), 'plain text');
});

test('tool records keep the full error, with secrets redacted', () => {
  const updates: { result?: string | null }[] = [];
  const details = new ToolDetails({
    log: () => {},
    secrets: () => [secret],
    snapshot: () => ({ config: {} }) as unknown as WorkspaceConfig,
    store: {
      createToolCall: () => 1,
      updateToolCall: (_seq: number, patch: { result?: string | null }) =>
        updates.push(patch),
    } as never,
  });
  details.begin('task', { name: 'mail.read' }, {})!.finish('error', failure());
  const recorded = JSON.parse(String(updates.at(-1)?.result)) as {
    cause: { code: string; message: string; stack: string };
    message: string;
    name: string;
    stack: string;
  };
  assert.equal(recorded.name, 'Error');
  assert.equal(recorded.message, 'Could not reach the server');
  assert.match(recorded.stack, /\n\s+at /);
  assert.equal(recorded.cause.message, 'socket closed for [redacted]');
  assert.equal(recorded.cause.code, 'ECONNRESET');
  assert.match(recorded.cause.stack, /^Error: socket closed for \[redacted\]/);
  assert.ok(!JSON.stringify(recorded).includes(secret));
});

test('tool trace attributes carry the redacted error and its full detail', () => {
  const details = new ToolDetails({
    log: () => {},
    secrets: () => [secret],
    snapshot: () => ({ config: {} }) as unknown as WorkspaceConfig,
    store: {} as never,
  });
  const traced = details.traceError(failure());
  assert.equal(traced?.error, 'Error: Could not reach the server');
  assert.match(
    String(traced?.errorDetail),
    /Caused by: Error: socket closed for \[redacted\] \[code ECONNRESET\]/,
  );
  assert.equal(details.traceError({ ok: true }), undefined);
});
