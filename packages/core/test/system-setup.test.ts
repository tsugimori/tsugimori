import type { CheckContext } from '@tsugimori/plugin-sdk';

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { systemInstallPlan } from '../src/system-setup.ts';

const ok = { exitCode: 0, stdout: '', stderr: '' };
const missing = { ...ok, exitCode: 1 };

test('installer plans only the selected sandbox packages that are missing', async () => {
  for (const [manager, sandbox, names] of [
    ['apt-get', 'podman', ['podman', 'uidmap', 'passt']],
    ['dnf', 'podman', ['podman', 'shadow-utils', 'passt']],
    ['apt-get', 'bubblewrap', ['bubblewrap']],
  ] as const) {
    const probes: string[] = [];
    const runCommand: CheckContext['runCommand'] = async ([bin]) => {
      probes.push(bin);
      return bin === 'git' || bin === manager ? ok : missing;
    };
    const plan = await systemInstallPlan(
      { platform: 'linux', runCommand },
      [],
      {
        sandbox,
      },
    );
    assert.deepEqual(
      plan.missing.map(({ name }) => name),
      names,
    );
    assert.deepEqual(plan.command?.slice(-names.length), names);
    if (sandbox === 'podman') assert.ok(!probes.includes('bwrap'));
    else
      assert.ok(!probes.some((bin) => ['podman', 'passt', 'sh'].includes(bin)));
  }
});

test('installer omits sandbox packages that are installed or unsupported', async () => {
  const result = await systemInstallPlan(
    {
      platform: 'linux',
      runCommand: async ([bin]) => (bin === 'passt' ? missing : ok),
    },
    [],
    { sandbox: 'podman' },
  );
  assert.deepEqual(
    result.missing.map(({ name }) => name),
    ['passt'],
  );

  const probes: string[] = [];
  const nonLinux = await systemInstallPlan(
    {
      platform: 'darwin',
      runCommand: async ([bin]) => {
        probes.push(bin);
        return ok;
      },
    },
    [],
    { sandbox: 'podman' },
  );
  assert.deepEqual(nonLinux.missing, []);
  assert.deepEqual(probes, ['git']);
});
