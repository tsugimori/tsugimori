import { containsMention, userMentionLinks } from '@tsugimori/plugin-sdk';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import plugin from '../src/index.ts';

const factory = plugin.adapters!.telegram!;

test('Telegram declares its label, rich message option, and mention syntax', () => {
  assert.equal(factory.label, 'Telegram');
  assert.equal(factory.richMessages, true);
  const syntax = factory.mentionSyntax!;
  assert.deepEqual(
    [
      ...userMentionLinks(
        '[Ann](tg://user?id=42) [Bad](tg://user?id=0)',
        syntax,
      ),
    ].map(({ userId }) => userId),
    ['42'],
  );
  assert.equal(containsMention('see t.me/ann', syntax), true);
  assert.equal(containsMention('https://t.me/ann', syntax), true);
  assert.equal(containsMention('no mention here', syntax), false);
  // t.me/c/ links open a message in a chat; they notify no one.
  assert.equal(
    containsMention('https://t.me/c/5684156122/2784', syntax),
    false,
  );
  assert.equal(containsMention('see t.me/c/123/45 now', syntax), false);
  assert.equal(containsMention('https://t.me/channel_name/45', syntax), true);
});
