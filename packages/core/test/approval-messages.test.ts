import { chatSetupText } from '@tsugimori/plugin-sdk';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { approvalMessages } from '../src/approval-messages.ts';

test('an applied content approval lists its paths as code and counts the rest', () => {
  const paths = ['a.md', 'b.md', 'c.md', 'd.md', 'e.md', 'f.md', 'g.md'];
  const en = approvalMessages('en').outcomes;
  const zh = approvalMessages('zh-TW').outcomes;
  assert.deepEqual(chatSetupText(en.applied(['AGENTS.md', 'SOUL.md'])), {
    format: 'markdown',
    text: 'Applied\\: `AGENTS.md`\\, `SOUL.md`\\.',
  });
  assert.equal(
    chatSetupText(en.applied(paths)).text,
    'Applied\\: `a.md`\\, `b.md`\\, `c.md`\\, `d.md`\\, `e.md` and 2 more\\.',
  );
  assert.equal(
    chatSetupText(zh.applied(['AGENTS.md', 'SOUL.md'])).text,
    '已套用：`AGENTS.md`、`SOUL.md`。',
  );
  assert.equal(
    chatSetupText(zh.applied(paths)).text,
    '已套用：`a.md`、`b.md`、`c.md`、`d.md`、`e.md`，另有 2 個。',
  );
});

test('the pending reply is short and promises nothing', () => {
  assert.equal(
    approvalMessages('en').pendingReply,
    'This needs a confirmation first; it takes effect once confirmed.',
  );
  assert.equal(
    approvalMessages('zh-TW').pendingReply,
    '這個要先確認，確認後就會生效。',
  );
});
