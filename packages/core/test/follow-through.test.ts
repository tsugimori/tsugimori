import assert from 'node:assert/strict';
import { test } from 'node:test';

import { asksForScheduling, promisedFollowUp } from '../src/follow-through.ts';

test('finds replies that promise later work', () => {
  for (const [text, phrase] of [
    ['目前查不到，我晚點再幫你查。', '我晚點再幫你查'],
    ['先這樣，有新消息我再通知你！', '我再通知'],
    ['我會持續追蹤這件事', '我會持續追蹤'],
    ['好，稍後回報給你', '稍後回報'],
    ["Not out yet. I'll get back to you once it is.", "I'll get back to you"],
    ['We will follow up tomorrow.', 'will follow up'],
  ]) {
    assert.equal(promisedFollowUp(text!), phrase, text);
  }
});

test('ignores consent questions, quotes, code and past work', () => {
  for (const text of [
    '要不要我晚點再幫你查？',
    '需要我之後提醒你嗎',
    'Want me to follow up later?',
    '他說「我晚點再幫你查」，結果沒有。',
    '> 我會持續追蹤\n這是上次的回覆。',
    '指令是 `我會持續追蹤`',
    '我剛剛查了，目前沒有新消息。',
    '版本是 v26.14.0，2026-11-30 發布。',
  ]) {
    assert.equal(promisedFollowUp(text), undefined, text);
  }
});

test('detects scheduling intent in a request', () => {
  for (const text of [
    '明天早上九點提醒我交報告',
    '每天幫我看一下匯率',
    'remind me in 10 minutes',
    'Check this again tomorrow',
  ]) {
    assert.equal(asksForScheduling(text), true, text);
  }
  assert.equal(asksForScheduling('Node.js 最新 LTS 是哪一版？'), false);
  assert.equal(asksForScheduling(undefined, '每週一提醒大家開會'), true);
});
