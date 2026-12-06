import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { test } from 'node:test';

import { LineAdapter } from '../src/index.ts';

test('LINE fetches stickers by ID and treats numeric sticker IDs as public', () => {
  const adapter = new LineAdapter({}, 'main', {
    ingress: {} as never,
    mediaHost: {} as never,
    postbackDirectory: tmpdir(),
    secret: 'secret',
    token: 'token',
  });
  assert.equal(adapter.capabilities.stickerDownloadById, true);
  assert.equal('stickerSetName' in adapter, false);
  assert.equal(
    adapter.publicStickerId({ kind: 'sticker', stickerId: '52002734' }),
    '52002734',
  );
  assert.equal(
    adapter.publicStickerId({ kind: 'sticker', stickerId: 'custom' }),
    undefined,
  );
  assert.equal(adapter.publicStickerId({ kind: 'sticker' }), undefined);
});
