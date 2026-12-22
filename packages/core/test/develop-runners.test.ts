import type { Config } from '@tsugimori/config';
import type { Store } from '@tsugimori/storage';

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { RunnerCapabilities } from '../src/runner-protocol.ts';

import { developReader } from '../src/develop.ts';

const capabilities: RunnerCapabilities = {
  os: 'linux',
  arch: 'x64',
  hostname: 'box',
  backend: 'podman',
  backendErrors: [],
  agents: [],
  maxJobs: 2,
  git: { name: 'Runner', email: 'runner@example.com' },
  sshPublicKey: 'ssh-ed25519 AAAA',
  proxy: { https: false },
  tools: [],
  loggedInTools: [],
};

function reader(backend: RunnerCapabilities['backend']) {
  const reported: RunnerCapabilities = {
    ...capabilities,
    backend,
    agents: [
      {
        kind: 'claude',
        login: 'ok',
        version: '2.1.354',
        cliError: 'image build failed',
      },
    ],
  };
  return developReader({
    adapter: () => undefined,
    config: () => ({ platforms: [] }) as unknown as Config,
    platformLabel: () => undefined,
    revision: () => 'sha',
    runners: {
      activeMs: () => 0,
      capabilities: () => reported,
      claudeCliSent: () => '2.1.400',
      load: () => undefined,
      offlineSince: () => undefined,
      summaries: () =>
        [{ id: 'box', connected: true, revision: 'sha' }] as never,
    },
    store: { listRunnerJobs: () => [] } as unknown as Store,
  });
}

test('the runner page shows the CLI version, the target and why it is not reached', () => {
  assert.deepEqual(reader('podman').runners()[0]?.claude, {
    login: 'ok',
    account: null,
    cliVersion: '2.1.354',
    cliError: 'image build failed',
    cliTarget: '2.1.400',
  });
});

test('a host runner keeps the host claude, so it shows no target', () => {
  assert.equal(reader('host').runners()[0]?.claude?.cliTarget, null);
});
