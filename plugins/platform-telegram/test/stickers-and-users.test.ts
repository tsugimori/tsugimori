import assert from 'node:assert/strict';
import { test } from 'node:test';

import plugin, { TelegramAdapter } from '../src/index.ts';

const factory = plugin.adapters!.telegram!;

test('Telegram declares its service account and numeric user IDs', () => {
  assert.deepEqual(factory.serviceUserIds, ['777000']);
  assert.ok(factory.userIdPattern!.test('9176769336'));
  assert.equal(factory.userIdPattern!.test('alice'), false);
  assert.equal(factory.userIdPattern!.test('12a'), false);
});

test('Telegram stickers are public only when they come from a named set', () => {
  const adapter = new TelegramAdapter({}, 'telegram', '1:fake');
  assert.equal(adapter.capabilities.stickerDownloadById, undefined);
  assert.equal(adapter.stickerSetName({ set: 'Sticker_Set' }), 'sticker_set');
  assert.equal(adapter.stickerSetName({ set: '1bad' }), undefined);
  assert.equal(adapter.stickerSetName({}), undefined);
  assert.equal(
    adapter.publicStickerId({
      kind: 'sticker',
      set: 'Sticker_Set',
      stickerId: 'unique',
    }),
    'unique',
  );
  assert.equal(
    adapter.publicStickerId({ kind: 'sticker', stickerId: 'unique' }),
    undefined,
  );
});
