import type { CheckContext } from '@tsugimori/plugin-sdk';

import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import type { CheckReport } from '../src/checks.ts';

import {
  coreHostPrograms,
  findProgram,
  hostProgramReports,
} from '../src/host-programs.ts';
import { EnvironmentChecks, PluginRegistry } from '../src/index.ts';
import { systemInstallPlan } from '../src/system-setup.ts';

const ok = { exitCode: 0, stdout: '', stderr: '' };
const sudo = process.getuid?.() !== 0 ? ['sudo'] : [];

async function emptyPath(t: { after(fn: () => unknown): void }) {
  const dir = await mkdtemp(join(tmpdir(), 'tsugimori-path-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** Doctor's reports and fix commands with `manager` as the only package manager. */
async function doctor(
  manager: string | undefined,
  find: (program: string) => Promise<string | undefined>,
) {
  const runCommand: CheckContext['runCommand'] = async ([bin, ...args]) =>
    (bin === manager && args[0] === '--version') || bin === 'git'
      ? ok
      : { ...ok, exitCode: 1 };
  const workspace = await mkdtemp(join(tmpdir(), 'tsugimori-doctor-'));
  try {
    const checks = new EnvironmentChecks(
      { platform: 'linux', runCommand, findProgram: find },
      workspace,
    );
    const items = await checks.core(
      {
        config: {
          storage: { path: 'data/tsugimori.db' },
          agents: [],
          platforms: [],
          locale: 'en',
        },
      } as never,
      new PluginRegistry([]),
    );
    await systemInstallPlan(
      checks.context({ id: 'core', kind: 'core' }),
      items,
    );
    return items;
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}

const report = (items: CheckReport[], id: string) =>
  items.find((item) => item.id === id && item.target === 'core')!;

test('doctor fails ffmpeg when PATH has no ffmpeg and gives the install command of the package manager found', async (t) => {
  const path = await emptyPath(t);
  const find = (program: string) => findProgram(program, path);
  for (const [manager, command] of [
    [
      'apt-get',
      [
        ...sudo,
        'env',
        'DEBIAN_FRONTEND=noninteractive',
        'apt-get',
        'install',
        '-y',
        'ffmpeg',
      ],
    ],
    ['dnf', [...sudo, 'dnf', 'install', '-y', 'ffmpeg']],
    ['pacman', [...sudo, 'pacman', '-S', '--needed', '--noconfirm', 'ffmpeg']],
    ['brew', ['brew', 'install', 'ffmpeg']],
  ] as const) {
    const items = await doctor(manager, find);
    const ffmpeg = report(items, 'ffmpeg');
    assert.equal(ffmpeg.status, 'fail', manager);
    assert.equal(ffmpeg.title, 'Host program ffmpeg');
    assert.match(
      ffmpeg.detail,
      /Required; without it these stop working: send\.audio conversion; web\.media frames and clips/,
    );
    assert.deepEqual(ffmpeg.fix?.command, command);
    assert.deepEqual(ffmpeg.capabilities, []);
    assert.equal(ffmpeg.localized?.['zh-TW']?.title, '主機程式 ffmpeg');
    assert.match(
      ffmpeg.localized?.['zh-TW']?.detail ?? '',
      /^PATH 找不到。必要；缺少時無法使用：send\.audio 轉檔；/,
    );
  }
});

test('doctor warns about a missing optional program with its own package name', async (t) => {
  const path = await emptyPath(t);
  const items = await doctor('pacman', (program) => findProgram(program, path));
  const gh = report(items, 'gh');
  assert.equal(gh.status, 'warn');
  assert.match(gh.detail, /^Not found on PATH\. Optional;/);
  assert.deepEqual(gh.fix?.command?.slice(-1), ['github-cli']);
});

test('without a known package manager doctor names the program and its install page', async (t) => {
  const path = await emptyPath(t);
  const ffmpeg = report(
    await doctor(undefined, (program) => findProgram(program, path)),
    'ffmpeg',
  );
  assert.equal(ffmpeg.fix?.command, undefined);
  assert.equal(
    ffmpeg.fix?.hint,
    'Install ffmpeg (https://ffmpeg.org/download.html), then run tsugimori doctor again.',
  );
  assert.equal(
    ffmpeg.localized?.['zh-TW']?.hint,
    '請安裝 ffmpeg（https://ffmpeg.org/download.html），再重新執行 tsugimori doctor。',
  );
});

test('doctor lists a host program found on PATH and leaves Git to its own check', async (t) => {
  const path = await emptyPath(t);
  await writeFile(join(path, 'ffmpeg'), '#!/bin/sh\n');
  await chmod(join(path, 'ffmpeg'), 0o755);
  const items = await doctor('apt-get', (program) =>
    findProgram(program, path),
  );
  const ffmpeg = report(items, 'ffmpeg');
  assert.equal(ffmpeg.status, 'ok');
  assert.equal(ffmpeg.detail, `Found at ${join(path, 'ffmpeg')}.`);
  assert.equal(ffmpeg.fix, undefined);
  // The existing Git check covers git, so it appears once.
  assert.equal(items.filter((item) => item.id === 'git').length, 1);
});

test('a plugin’s host programs are checked with the plugin and skip its own checks', async () => {
  const reports = await hostProgramReports(
    [
      ...coreHostPrograms,
      {
        program: 'bwrap',
        debian: 'bubblewrap',
        required: true,
        features: [{ en: 'sandbox', 'zh-TW': '沙箱' }],
      },
    ],
    'exec/local-sandbox',
    [{ id: 'bubblewrap' }, { id: 'git' }],
    async () => undefined,
  );
  assert.deepEqual(
    reports.map(({ id, status, target }) => [id, status, target]),
    [
      ['ffmpeg', 'fail', 'exec/local-sandbox'],
      ['gh', 'warn', 'exec/local-sandbox'],
    ],
  );
});

test('the batched install command adds missing required programs but not optional ones', async () => {
  const reports = await hostProgramReports(
    coreHostPrograms,
    'core',
    [{ id: 'git' }],
    async () => undefined,
  );
  const plan = await systemInstallPlan(
    {
      platform: 'linux',
      runCommand: async ([bin]) =>
        bin === 'git' || bin === 'brew' ? ok : { ...ok, exitCode: 1 },
    },
    reports,
  );
  assert.deepEqual(plan.command, ['brew', 'install', 'ffmpeg']);
  assert.deepEqual(reports.find(({ id }) => id === 'gh')?.fix?.command, [
    'brew',
    'install',
    'gh',
  ]);
});
