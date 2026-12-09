import type { CheckContext } from '@tsugimori/plugin-sdk';

import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { startUserBus, systemInstallPlan } from '../src/system-setup.ts';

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

test('installer starts the user D-Bus socket only when it is missing', async (t) => {
  const runtime = await mkdtemp(join(tmpdir(), 'tsugimori-runtime-'));
  t.after(() => rm(runtime, { recursive: true, force: true }));
  const commands: string[] = [];
  const ctx = (unit: boolean, start = true) => ({
    platform: 'linux' as const,
    runCommand: async (command: readonly string[]) => {
      commands.push(command.join(' '));
      if (command[2] === 'cat') return unit ? ok : missing;
      return start ? ok : missing;
    },
  });

  // A fresh install: the user manager runs, but the socket came with Podman.
  assert.equal(await startUserBus(ctx(true), runtime), true);
  assert.deepEqual(commands, [
    'systemctl --user cat dbus.socket',
    'systemctl --user start dbus.socket',
  ]);
  commands.length = 0;
  assert.equal(await startUserBus(ctx(true, false), runtime), 'failed');

  // Without the unit or a runtime directory there is nothing to start.
  commands.length = 0;
  assert.equal(await startUserBus(ctx(false), runtime), false);
  assert.deepEqual(commands, ['systemctl --user cat dbus.socket']);
  commands.length = 0;
  assert.equal(await startUserBus(ctx(true), ''), false);
  assert.deepEqual(commands, []);

  // A host that already has its user bus runs nothing.
  await writeFile(join(runtime, 'bus'), '');
  assert.equal(await startUserBus(ctx(true), runtime), false);
  assert.deepEqual(commands, []);
});
