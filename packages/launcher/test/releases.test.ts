import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildFailureSummary } from '../src/releases.ts';

test('a build failure summary lists only the failing tests', () => {
  const output = [
    '✔ markdown renders formatting (22.1ms)',
    '✖ failing tests:',
    '',
    'test at packages/core/test/web-browse.test.ts:415:3',
    '✖ anonymous Chromium uses its route (15002.4ms)',
    "  'test timed out after 15000ms'",
    '',
    'test at packages/core/test/a.test.ts:4:1',
    '✖ bad eq (1.6ms)',
    '  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:',
    '  ',
    '  1 !== 2',
    '      at TestContext.<anonymous> (file:///a.test.ts:4:27)',
    '\u001b[31m ELIFECYCLE \u001b[39m Test failed. See above for more details.',
  ].join('\n');
  assert.equal(
    buildFailureSummary(output),
    [
      '✖ packages/core/test/web-browse.test.ts:415 anonymous Chromium uses its route',
      "  'test timed out after 15000ms'",
      '✖ packages/core/test/a.test.ts:4 bad eq',
      '  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:',
    ].join('\n'),
  );
});

test('a build failure summary caps the failing tests', () => {
  const blocks = Array.from(
    { length: 12 },
    (_, index) =>
      `test at t.test.ts:${index + 1}:1\n✖ case ${index} (1ms)\n  boom`,
  );
  const summary = buildFailureSummary(
    '✖ failing tests:\n\n' + blocks.join('\n\n'),
  );
  assert.equal(summary.split('\n').length, 21);
  assert.ok(summary.endsWith('\n… +2'));
});

test('a build failure summary falls back to the last lines', () => {
  const output = Array.from({ length: 40 }, (_, index) => 'line ' + index).join(
    '\n',
  );
  assert.equal(
    buildFailureSummary(output + '\n'),
    Array.from({ length: 15 }, (_, index) => 'line ' + (index + 25)).join('\n'),
  );
  assert.equal(buildFailureSummary('x'.repeat(2_000)).length, 800);
});
