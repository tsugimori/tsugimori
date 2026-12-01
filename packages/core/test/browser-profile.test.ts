import assert from 'node:assert/strict';
import { test } from 'node:test';

import { desktopIdentity } from '../src/browser-profile.ts';

test('presents the bundled browser as desktop Chrome', () => {
  const identity = desktopIdentity('159.0.8154.6');
  assert.equal(
    identity.userAgent,
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36',
  );
  assert.equal(identity.userAgentMetadata.fullVersion, '159.0.8154.6');
  assert.ok(
    identity.userAgentMetadata.brands.every(
      ({ brand }) => !brand.includes('Headless'),
    ),
  );
});
