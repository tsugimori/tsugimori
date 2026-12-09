import assert from 'node:assert/strict';
import { test } from 'node:test';

import { gatewayTimingDefaults } from '../src/timing-defaults.ts';

test('the gateway keeps its production waits when tests do not shorten them', () => {
  assert.deepEqual(gatewayTimingDefaults, {
    approvalWaitMs: 120_000,
    delegatedSetupCheckMs: 1_000,
    modelCatalogTimeoutMs: 2_000,
    sourceEditDelayMs: 1_500,
  });
});
