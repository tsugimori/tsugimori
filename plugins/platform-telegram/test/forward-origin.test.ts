import assert from 'node:assert/strict';
import { test } from 'node:test';

import { forwardOrigin, mapUpdate } from '../src/updates.ts';

const bot = { id: '1', username: 'tsugimori_bot' };

function forwarded(origin: Record<string, unknown>) {
  return mapUpdate(
    {
      update_id: 1,
      message: {
        message_id: 10,
        date: 1_765_000_000,
        chat: { id: 5, type: 'private' },
        from: { id: 5, first_name: 'Owner' },
        text: 'Error: disk full',
        forward_origin: origin,
      },
    },
    bot,
  );
}

test('forwarded messages carry the original sender, chat and time', () => {
  const message = forwarded({
    type: 'channel',
    date: 1_764_990_000,
    chat: { id: -1001, type: 'channel', title: 'Prod alerts' },
    message_id: 77,
    author_signature: 'Alert bot',
  });
  assert.equal(message?.type, 'message');
  assert.ok(message?.type === 'message');
  assert.equal(message.forwarded, true);
  assert.deepEqual(message.forwardOrigin, {
    at: 1_764_990_000_000,
    chat: { id: '-1001', title: 'Prod alerts' },
    messageId: '77',
    sender: { name: 'Alert bot' },
  });
});

test('each forward origin type maps its sender', () => {
  assert.deepEqual(
    forwardOrigin({
      type: 'user',
      date: 1,
      sender_user: { id: 9, first_name: 'Ann', last_name: 'Lee' },
    }),
    { at: 1000, sender: { id: '9', name: 'Ann Lee' } },
  );
  assert.deepEqual(
    forwardOrigin({ type: 'hidden_user', date: 2, sender_user_name: 'Hidden' }),
    { at: 2000, sender: { name: 'Hidden' } },
  );
  assert.deepEqual(
    forwardOrigin({
      type: 'chat',
      date: 3,
      sender_chat: { id: -200, type: 'supergroup', title: 'Ops' },
    }),
    { at: 3000, chat: { id: '-200', title: 'Ops' } },
  );
  assert.equal(forwardOrigin(undefined), undefined);
});
