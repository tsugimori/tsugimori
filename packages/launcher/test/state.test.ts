import assert from 'node:assert/strict';
import test from 'node:test';

import { errorDetail } from '../src/state.ts';

test('errorDetail keeps the stack, every cause, and aggregate members', () => {
  const root = Object.assign(new Error('connect ECONNREFUSED'), {
    code: 'ECONNREFUSED',
  });
  const error = new Error('update request failed', {
    cause: new AggregateError([root, 'plain reason'], 'all attempts failed'),
  });
  const text = errorDetail(error);
  assert.match(text, /^Error: update request failed\n\s+at /);
  assert.match(
    text,
    /\nCaused by: AggregateError: all attempts failed\n\s+at /,
  );
  assert.match(text, /\n\[0\] Error: connect ECONNREFUSED\n\s+at /);
  assert.match(text, /\n\[1\] plain reason$/);
});

test('errorDetail stops at a circular cause', () => {
  const error = new Error('loop');
  error.cause = error;
  assert.match(errorDetail(error), /\nCaused by: \[more causes omitted\]$/);
});
