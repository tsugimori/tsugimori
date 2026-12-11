import type { CheckContext } from '@tsugimori/plugin-sdk';

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { installerChecks, installerUnit } from '../src/installer-checks.ts';

async function fixture(t: import('node:test').TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'tsugimori-installer-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const unit = installerUnit(join(root, 'home'));
  await mkdir(join(unit, '..'), { recursive: true });
  const state = { enabled: 'enabled', linger: 'Linger=yes' };
  const commands: string[][] = [];
  const ctx = {
    platform: 'linux',
    workspace: join(root, 'tsugimori', 'ws'),
    async runCommand(command: readonly string[]) {
      commands.push([...command]);
      const stdout = command[0] === 'systemctl' ? state.enabled : state.linger;
      return {
        exitCode: stdout === 'enabled' || stdout === 'Linger=yes' ? 0 : 1,
        stdout: stdout + '\n',
        stderr: '',
      };
    },
  } as unknown as CheckContext;
  const bootloader = join(root, 'tsugimori', 'bootloader.mjs');
  return { bootloader, commands, ctx, state, unit };
}

test('installer checks run only where install.sh wrote the unit for this workspace', async (t) => {
  const { commands, ctx, unit } = await fixture(t);
  assert.deepEqual(await installerChecks(ctx, unit), []);
  await writeFile(
    unit,
    'ExecStart=/other/runtime/bin/node /other/bootloader.mjs\n',
  );
  assert.deepEqual(await installerChecks(ctx, unit), []);
  assert.deepEqual(
    await installerChecks({ ...ctx, platform: 'darwin' }, unit),
    [],
  );
  assert.deepEqual(commands, []);
});

test('installer checks report a disabled service and linger with their fixes', async (t) => {
  const { bootloader, ctx, state, unit } = await fixture(t);
  await writeFile(unit, `ExecStart=/rt/bin/node ${bootloader}\n`);
  assert.deepEqual(
    (await installerChecks(ctx, unit)).map(({ id, status, target }) => [
      target,
      id,
      status,
    ]),
    [
      ['core', 'service', 'ok'],
      ['core', 'linger', 'ok'],
    ],
  );
  state.enabled = 'disabled';
  state.linger = 'Linger=no';
  const [service, linger] = await installerChecks(ctx, unit);
  assert.equal(service?.status, 'fail');
  assert.match(service!.detail, /\(disabled\)/u);
  assert.deepEqual(service?.fix?.command, [
    'systemctl',
    '--user',
    'enable',
    '--now',
    'tsugimori.service',
  ]);
  assert.equal(linger?.status, 'fail');
  assert.deepEqual(linger?.fix?.command?.slice(-3), [
    'loginctl',
    'enable-linger',
    userInfo().username,
  ]);
  assert.ok(service?.localized?.['zh-TW']?.detail);
  assert.ok(linger?.localized?.['zh-TW']?.detail);
});
