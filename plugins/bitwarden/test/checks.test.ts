import type { CheckContext } from '@tsugimori/plugin-sdk';

import { namedCredentialStore } from '@tsugimori/plugin-sdk';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import bitwarden from '../src/index.ts';
import { managedBinary, runtimePath } from '../src/install.ts';
import { saved } from './fake-cli.ts';

const version = '2026.11.0';

test('doctor checks the managed CLI and the saved credentials that setup leaves', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'tsugimori-bitwarden-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const workspace = join(directory, 'ws');
  await mkdir(workspace);
  const runtimeDir = runtimePath(workspace);
  const binary = managedBinary(runtimeDir, version);
  const runs: string[] = [];
  const ctx = {
    arch: 'x64',
    credential: () => undefined,
    entry: { id: 'bitwarden', kind: 'bitwarden', options: { version } },
    fetch: globalThis.fetch,
    platform: 'linux',
    runtimeDir,
    workspace,
    async runCommand([bin]: readonly string[]) {
      runs.push(bin!);
      return { exitCode: bin === binary ? 0 : 127, stdout: '', stderr: '' };
    },
  } as unknown as CheckContext;
  const status = async () =>
    (await bitwarden.checks!(ctx)).map(({ id, status }) => [id, status]);

  const missing = await bitwarden.checks!(ctx);
  assert.deepEqual(
    missing.map(({ id, status }) => [id, status]),
    [
      ['bitwarden-cli', 'fail'],
      ['bitwarden-credentials', 'fail'],
    ],
  );
  assert.match(missing[0]!.fix!.hint!, /tsugimori setup/u);
  assert.match(missing[1]!.fix!.hint!, /\/setup add bitwarden/u);
  assert.ok(missing[1]!.localized?.['zh-TW']?.hint);

  await mkdir(dirname(binary), { recursive: true });
  await writeFile(binary, '#!/bin/sh\n');
  await chmod(binary, 0o700);
  await namedCredentialStore(workspace, 'plugin', 'bitwarden').save(saved);
  assert.deepEqual(await status(), [
    ['bitwarden-cli', 'ok'],
    ['bitwarden-credentials', 'ok'],
  ]);
  assert.ok(runs.includes(binary));
});

test('doctor skips Bitwarden checks until setup has installed the CLI', async () => {
  const items = await bitwarden.checks!({
    entry: { id: 'bitwarden', kind: 'bitwarden', options: {} },
    platform: 'linux',
    runtimeDir: tmpdir(),
    workspace: tmpdir(),
    runCommand: () => assert.fail('No command should run'),
  } as unknown as CheckContext);
  assert.deepEqual(items, []);
});
