import { parseConfig } from '@tsugimori/config';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { listenerConflicts } from '../src/checks.ts';

test('the webhook listener counts only when an enabled platform declares webhook ingress', () => {
  const kinds = {
    agentKinds: new Set<string>(),
    platformKinds: new Set(['hook', 'poll']),
  };
  const conflicts = (platforms: object[]) =>
    listenerConflicts(
      parseConfig(
        JSON.stringify({
          web: { listen: '127.0.0.1:8789' },
          ingress: { provider: 'cloudflare', webhookListen: '127.0.0.1:8789' },
          platforms,
        }),
        kinds,
      ),
      { requiresWebhook: (kind) => kind === 'hook' },
    ).map(({ id }) => id);

  assert.deepEqual(conflicts([{ id: 'hook-a', kind: 'hook' }]), [
    'listener-conflict',
  ]);
  assert.deepEqual(conflicts([{ id: 'poll-a', kind: 'poll' }]), []);
  assert.deepEqual(
    conflicts([{ id: 'hook-a', kind: 'hook', enabled: false }]),
    [],
  );
});
