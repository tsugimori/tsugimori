import assert from 'node:assert/strict';
import { test } from 'node:test';

import { systemMessages } from '../src/system-messages.ts';

test('/update shows one revision when the current one is the latest', () => {
  const latest = 'abcdef0123456789';
  assert.equal(
    systemMessages('en').update.check('abcdef0', {
      status: 'checked',
      latest,
    }),
    'Already up to date (abcdef0).',
  );
  assert.equal(
    systemMessages('zh-TW').update.check('abcdef0', {
      status: 'checked',
      latest,
    }),
    '已是最新版本（abcdef0）。',
  );
  assert.equal(
    systemMessages('en').update.check('1234567', {
      status: 'checked',
      latest,
    }),
    'Current version 1234567, latest version abcdef0.',
  );
});
