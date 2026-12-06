import assert from 'node:assert/strict';
import { test } from 'node:test';

import { errorDetail } from '../src/errors.ts';

test('error detail keeps the message, stack and cause chain after redaction', () => {
  const root = new Error('connect ECONNREFUSED 10.0.3.7:8443 token=s3cret');
  const wrapper = new Error('Send failed', { cause: root });
  const text = errorDetail(wrapper, (value) =>
    value.replaceAll('s3cret', '[redacted]'),
  );
  assert.match(text, /^Error: Send failed\n {4}at /u);
  assert.match(
    text,
    /\nCaused by: Error: connect ECONNREFUSED 10\.0\.3\.7:8443 token=\[redacted\]\n {4}at /u,
  );
  assert.equal(text.includes('s3cret'), false);
});

test('error detail lists aggregate members and stops at cycles', () => {
  const first = new TypeError('first');
  const aggregate = new AggregateError([first, 'plain'], 'All failed');
  const looped = new Error('loop');
  looped.cause = looped;
  const aggregateText = errorDetail(aggregate);
  assert.match(aggregateText, /^AggregateError: All failed/u);
  assert.match(aggregateText, /\n\[0\] TypeError: first\n/u);
  assert.match(aggregateText, /\n\[1\] plain$/u);
  assert.match(errorDetail(looped), /\nCaused by: \[circular\]$/u);
  assert.equal(errorDetail({ code: 42 }), '{"code":42}');
  assert.equal(errorDetail(undefined), 'undefined');
});

test('error detail lists plain-value properties such as a code', () => {
  const error = Object.assign(new Error('Login failed'), {
    code: 'EAUTH',
    responseText: '[AUTHENTICATIONFAILED] Invalid credentials',
    details: { nested: true },
  });
  assert.match(
    errorDetail(error),
    /^Error: Login failed \[code EAUTH; responseText \[AUTHENTICATIONFAILED\] Invalid credentials\]\n {4}at /u,
  );
});
