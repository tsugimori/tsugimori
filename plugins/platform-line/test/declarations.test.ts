import assert from 'node:assert/strict';
import { test } from 'node:test';

import plugin from '../src/index.ts';
import { messageParts } from '../src/message-text.ts';

const factory = plugin.adapters!.line!;

test('LINE declares its label, webhook needs, and no native mention syntax', () => {
  assert.equal(factory.label, 'LINE');
  assert.deepEqual(factory.requires, ['media-host']);
  assert.equal(factory.mentionSyntax, undefined);
  assert.equal(factory.richMessages, undefined);
});

test('LINE does not turn other platforms’ mention links into mentions', () => {
  const parts = messageParts({
    chatId: 'U1',
    format: 'markdown',
    text: 'Hi [Ann](tg://user?id=42)',
  });
  assert.equal(JSON.stringify(parts).includes('"mention"'), false);
});
