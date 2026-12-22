import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  claudeCliPlatform,
  compareVersions,
  installClaudeCli,
  pruneClaudeCli,
  resolveClaudeCliVersion,
} from '../src/claude-cli.ts';

/** A platform package tarball whose `claude` reports `reported`. */
async function packageTarball(reported: string) {
  const root = await mkdtemp(join(tmpdir(), 'tsugimori-claude-pkg-'));
  await mkdir(join(root, 'package'));
  await writeFile(
    join(root, 'package', 'claude'),
    `#!/bin/sh\necho '${reported} (Claude Code)'\n`,
    { mode: 0o755 },
  );
  execFileSync('tar', ['-czf', join(root, 'pkg.tgz'), '-C', root, 'package']);
  return readFile(join(root, 'pkg.tgz'));
}

function registry(tarball: Buffer, { integrity }: { integrity?: string } = {}) {
  const requests: string[] = [];
  const fetch = (async (input: string | URL) => {
    const url = String(input);
    requests.push(url);
    if (url.endsWith('/@anthropic-ai%2fclaude-code/latest'))
      return Response.json({ version: '2.1.400' });
    if (url.includes('%2fclaude-code-linux-x64/'))
      return Response.json({
        dist: {
          tarball: 'https://registry.example/pkg.tgz',
          integrity:
            integrity ??
            `sha512-${createHash('sha512').update(tarball).digest('base64')}`,
        },
      });
    if (url === 'https://registry.example/pkg.tgz')
      return new Response(new Uint8Array(tarball));
    return new Response('missing', { status: 404 });
  }) as typeof globalThis.fetch;
  return { fetch, requests };
}

const target = { platform: 'linux', arch: 'x64', musl: false } as const;

test('versions order by release, prereleases first', () => {
  assert.ok(compareVersions('2.1.300', '2.1.354') < 0);
  assert.ok(compareVersions('2.10.0', '2.9.9') > 0);
  assert.ok(compareVersions('2.1.354-beta.1', '2.1.354') < 0);
  assert.equal(compareVersions('2.1.354', '2.1.354'), 0);
});

test('platform packages follow npm names', () => {
  assert.equal(claudeCliPlatform(target), 'linux-x64');
  assert.equal(
    claudeCliPlatform({ platform: 'linux', arch: 'arm64', musl: true }),
    'linux-arm64-musl',
  );
  assert.equal(
    claudeCliPlatform({ platform: 'darwin', arch: 'arm64' }),
    'darwin-arm64',
  );
  assert.equal(
    claudeCliPlatform({ platform: 'freebsd', arch: 'x64' }),
    undefined,
  );
});

test('latest resolves through the dist-tag; an exact version needs no request', async () => {
  const { fetch, requests } = registry(Buffer.alloc(0));
  assert.equal(await resolveClaudeCliVersion('latest', { fetch }), '2.1.400');
  assert.equal(await resolveClaudeCliVersion('2.1.352', { fetch }), '2.1.352');
  assert.equal(requests.length, 1);
  await assert.rejects(resolveClaudeCliVersion('next', { fetch }));
});

test('a version downloads once, checked and unpacked', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tsugimori-claude-cache-'));
  const { fetch, requests } = registry(await packageTarball('2.1.400'));
  const path = await installClaudeCli(dir, '2.1.400', { fetch, ...target });
  assert.equal(path, join(dir, '2.1.400', 'claude'));
  assert.match(execFileSync(path).toString(), /^2\.1\.400/);
  const before = requests.length;
  assert.equal(
    await installClaudeCli(dir, '2.1.400', { fetch, ...target }),
    path,
  );
  assert.equal(requests.length, before);
  assert.deepEqual(await readdir(dir), ['2.1.400']);
});

test('a tarball that fails its integrity check is not installed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tsugimori-claude-cache-'));
  const { fetch } = registry(await packageTarball('2.1.400'), {
    integrity: `sha512-${Buffer.alloc(64).toString('base64')}`,
  });
  await assert.rejects(
    installClaudeCli(dir, '2.1.400', { fetch, ...target }),
    /integrity check/,
  );
  assert.deepEqual(await readdir(dir), []);
});

test('a binary that reports another version is not installed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tsugimori-claude-cache-'));
  const { fetch } = registry(await packageTarball('2.1.399'));
  await assert.rejects(
    installClaudeCli(dir, '2.1.400', { fetch, ...target }),
    /reports version 2\.1\.399/,
  );
  assert.deepEqual(await readdir(dir), []);
});

test('pruning keeps the named versions and other files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tsugimori-claude-cache-'));
  for (const name of ['2.1.1', '2.1.2', '2.1.3', '.download-x'])
    await mkdir(join(dir, name));
  await writeFile(join(dir, 'state.json'), '{}');
  await pruneClaudeCli(dir, ['2.1.2', '2.1.3']);
  assert.deepEqual((await readdir(dir)).sort(), [
    '2.1.2',
    '2.1.3',
    'state.json',
  ]);
});
