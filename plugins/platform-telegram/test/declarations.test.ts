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
});
