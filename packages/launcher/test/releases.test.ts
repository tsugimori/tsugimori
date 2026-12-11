import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  readdir,
  rm,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  buildFailureSummary,
  pruneUpdateBackups,
  Releases,
} from '../src/releases.ts';

test('a build failure summary lists only the failing tests', () => {
  const output = [
    '✔ markdown renders formatting (22.1ms)',
    '✖ failing tests:',
    '',
    'test at packages/core/test/web-browse.test.ts:415:3',
    '✖ anonymous Chromium uses its route (15002.4ms)',
    "  'test timed out after 15000ms'",
    '',
    'test at packages/core/test/a.test.ts:4:1',
    '✖ bad eq (1.6ms)',
    '  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:',
    '  ',
    '  1 !== 2',
    '      at TestContext.<anonymous> (file:///a.test.ts:4:27)',
    '\u001b[31m ELIFECYCLE \u001b[39m Test failed. See above for more details.',
  ].join('\n');
  assert.equal(
    buildFailureSummary(output),
    [
      '✖ packages/core/test/web-browse.test.ts:415 anonymous Chromium uses its route',
      "  'test timed out after 15000ms'",
      '✖ packages/core/test/a.test.ts:4 bad eq',
      '  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:',
    ].join('\n'),
  );
});

test('a build failure summary caps the failing tests', () => {
  const blocks = Array.from(
    { length: 12 },
    (_, index) =>
      `test at t.test.ts:${index + 1}:1\n✖ case ${index} (1ms)\n  boom`,
  );
  const summary = buildFailureSummary(
    '✖ failing tests:\n\n' + blocks.join('\n\n'),
  );
  assert.equal(summary.split('\n').length, 21);
  assert.ok(summary.endsWith('\n… +2'));
});

test('a build failure summary falls back to the last lines', () => {
  const output = Array.from({ length: 40 }, (_, index) => 'line ' + index).join(
    '\n',
  );
  assert.equal(
    buildFailureSummary(output + '\n'),
    Array.from({ length: 15 }, (_, index) => 'line ' + (index + 25)).join('\n'),
  );
  assert.equal(buildFailureSummary('x'.repeat(2_000)).length, 800);
});

test('pruning keeps the newest update backups and other backups', async (t) => {
  const backups = await mkdtemp(join(tmpdir(), 'tsugimori-backups-'));
  t.after(() => rm(backups, { recursive: true, force: true }));
  for (const [index, name] of ['u1', 'u2', 'u3', 'u4', 'u5'].entries()) {
    await mkdir(join(backups, name));
    const file = join(backups, name, 'before.db');
    await writeFile(file, name);
    const time = new Date(Date.UTC(2026, 0, index + 1));
    await utimes(file, time, time);
  }
  await mkdir(join(backups, 'remove-agent-x-1'));
  await writeFile(join(backups, 'remove-agent-x-1', 'gateway.db'), 'x');

  assert.deepEqual((await pruneUpdateBackups(backups)).sort(), ['u1', 'u2']);
  assert.deepEqual((await readdir(backups)).sort(), [
    'remove-agent-x-1',
    'u3',
    'u4',
    'u5',
  ]);
});

test('pruning a missing backups directory does nothing', async () => {
  assert.deepEqual(await pruneUpdateBackups(join(tmpdir(), 'missing-x')), []);
});

test('the update source keeps the remote and branch but drops HTTPS credentials', async () => {
  const app = await mkdtemp(join(tmpdir(), 'tsugimori-releases-'));
  try {
    const source = (remote: string) =>
      new Releases(
        app,
        join(app, 'ws'),
        remote,
        'main',
        new AbortController().signal,
      ).source();
    assert.deepEqual(
      await source(
        'https://x-access-token:secret@github.com/tsugimori/tsugimori.git',
      ),
      { url: 'https://github.com/tsugimori/tsugimori.git', branch: 'main' },
    );
    assert.deepEqual(await source('git@github.com:tsugimori/tsugimori.git'), {
      url: 'git@github.com:tsugimori/tsugimori.git',
      branch: 'main',
    });
    assert.deepEqual(await source('/srv/tsugimori.git'), {
      url: '/srv/tsugimori.git',
      branch: 'main',
    });
  } finally {
    await rm(app, { recursive: true, force: true });
  }
});
