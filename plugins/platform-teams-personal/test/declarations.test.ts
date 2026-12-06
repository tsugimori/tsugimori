import { containsMention, userMentionLinks } from '@tsugimori/plugin-sdk';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import plugin from '../src/index.ts';

const factory = plugin.adapters!['teams-personal']!;

test('Teams Personal declares its label and mention syntax', () => {
  assert.equal(factory.label, 'Teams Personal');
  assert.equal(factory.richMessages, undefined);
  const syntax = factory.mentionSyntax!;
  assert.deepEqual(
    [
      ...userMentionLinks(
        '[Ann](teams://user?id=8:live:ann) [Bo](teams://user?id=8%3Aorgid%3Abo) [X](teams://user?id=ann)',
        syntax,
      ),
    ].map(({ userId }) => userId),
    ['8:live:ann', '8:orgid:bo'],
  );
  assert.equal(containsMention('teams://user?id=8:live:ann', syntax), true);
  assert.equal(containsMention('tg://user?id=1', syntax), false);
});
