import type { CheckContext } from '@tsugimori/plugin-sdk';
import type { TestContext } from 'node:test';

import { SetupError } from '@tsugimori/plugin-sdk';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { crc32, deflateRawSync } from 'node:zlib';

import bitwarden from '../src/index.ts';
import { runtimePath } from '../src/install.ts';

const releases = 'https://api.github.com/repos/bitwarden/clients/releases';
const version = '2026.11.0';
const nextVersion = '2026.12.0';
const executable = Buffer.from('fixture executable');

function zip(...entries: { deflate?: boolean; name: string; size?: number }[]) {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const { deflate, name, size = executable.length } of entries) {
    const filename = Buffer.from(name);
    const compressed = deflate ? deflateRawSync(executable) : executable;
    const checksum = crc32(executable);
    const flags = deflate ? 8 : 0;
    const method = deflate ? 8 : 0;
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(flags, 6);
    header.writeUInt16LE(method, 8);
    header.writeUInt16LE(filename.length, 26);
    local.push(header, filename, compressed);
    const directory = Buffer.alloc(46);
    directory.writeUInt32LE(0x02014b50);
    directory.writeUInt16LE(20, 4);
    directory.writeUInt16LE(20, 6);
    directory.writeUInt16LE(flags, 8);
    directory.writeUInt16LE(method, 10);
    directory.writeUInt32LE(checksum, 16);
    directory.writeUInt32LE(compressed.length, 20);
    directory.writeUInt32LE(size, 24);
    directory.writeUInt16LE(filename.length, 28);
    directory.writeUInt32LE(offset, 42);
    central.push(directory, filename);
    offset += header.length + filename.length + compressed.length;
    if (deflate) {
      const descriptor = Buffer.alloc(16);
      descriptor.writeUInt32LE(0x08074b50);
      descriptor.writeUInt32LE(checksum, 4);
      descriptor.writeUInt32LE(compressed.length, 8);
      descriptor.writeUInt32LE(size, 12);
      local.push(descriptor);
      offset += descriptor.length;
    } else {
      header.writeUInt32LE(checksum, 14);
      header.writeUInt32LE(compressed.length, 18);
      header.writeUInt32LE(size, 22);
    }
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}

function release(
  archive: Buffer,
  {
    digest = `sha256:${createHash('sha256').update(archive).digest('hex')}`,
    tag = version,
    target = 'linux',
  }: { digest?: string | null; tag?: string; target?: string } = {},
) {
  const name = `bw-oss-${target}-${tag}.zip`;
  const url = `https://github.com/bitwarden/clients/releases/download/cli-v${tag}/${name}`;
  return {
    archive: new Uint8Array(archive),
    metadata: {
      tag_name: `cli-v${tag}`,
      assets: [{ browser_download_url: url, digest, name }],
    },
    url,
  };
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'tsugimori-bitwarden-install-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const workspace = join(root, 'ws');
  await mkdir(workspace);
  return {
    runtime: runtimePath(workspace),
    install(
      fetch: CheckContext['fetch'],
      {
        arch = 'x64',
        pin,
        platform = 'linux',
        upgrade = false,
      }: {
        arch?: string;
        pin?: string;
        platform?: NodeJS.Platform;
        upgrade?: boolean;
      } = {},
    ) {
      return bitwarden.install!(
        {
          arch,
          runtimeDir: runtimePath(workspace),
          credential: () => assert.fail('Install accessed a credential'),
          entry: {
            id: 'bitwarden',
            kind: 'bitwarden',
            options: { version: pin },
          },
          fetch,
          platform,
          runCommand: async () =>
            assert.fail('Install ran an external command'),
          workspace,
        },
        { upgrade },
      );
    },
  };
}

test('installs a deflated CLI and reuses its pin until an upgrade', async (t) => {
  const f = await fixture(t);
  const initial = release(
    zip({ name: 'README' }, { name: 'bw', deflate: true }),
  );
  const updated = release(zip({ name: 'bw' }), { tag: nextVersion });
  const requested: string[] = [];
  let latest = initial;
  const fetch: CheckContext['fetch'] = async (input) => {
    const url = String(input);
    requested.push(url);
    if (url === releases)
      return Response.json([
        { tag_name: 'web-v2026.12.1' },
        latest.metadata,
        { tag_name: 'cli-v2026.10.0' },
      ]);
    assert.equal(url, latest.url);
    return new Response(latest.archive);
  };
  assert.equal(await f.install(fetch), version);
  const binary = join(f.runtime, version, 'bw');
  assert.deepEqual(await readFile(binary), executable);
  assert.deepEqual(await readdir(dirname(binary)), ['bw']);
  if (process.platform !== 'win32') {
    assert.equal((await stat(f.runtime)).mode & 0o777, 0o700);
    assert.equal((await stat(dirname(binary))).mode & 0o777, 0o700);
    assert.equal((await stat(binary)).mode & 0o777, 0o755);
  }
  latest = updated;
  assert.equal(await f.install(fetch, { pin: version }), version);
  assert.equal(
    await f.install(fetch, { pin: version, upgrade: true }),
    nextVersion,
  );
  assert.deepEqual(requested, [releases, initial.url, releases, updated.url]);
  assert.deepEqual((await readdir(f.runtime)).sort(), [version, nextVersion]);
  assert.deepEqual(
    await readFile(join(f.runtime, nextVersion, 'bw')),
    executable,
  );
});

test('installs the pinned Windows executable and handles concurrent publication', async (t) => {
  const f = await fixture(t);
  const asset = release(zip({ name: 'bw.exe' }), { target: 'windows' });
  const fetch: CheckContext['fetch'] = async (input) => {
    if (String(input) === `${releases}/tags/cli-v${version}`)
      return Response.json(asset.metadata);
    assert.equal(String(input), asset.url);
    return new Response(asset.archive);
  };
  const options = { pin: version, platform: 'win32' } as const;
  assert.deepEqual(
    await Promise.all([f.install(fetch, options), f.install(fetch, options)]),
    [version, version],
  );
  assert.deepEqual(
    await readFile(join(f.runtime, version, 'bw.exe')),
    executable,
  );
  assert.deepEqual(await readdir(f.runtime), [version]);
});

test('rejects unsupported platforms before fetching', async (t) => {
  const f = await fixture(t);
  for (const options of [
    { platform: 'freebsd' },
    { arch: 'ia32' },
    { arch: 'arm64', platform: 'win32' },
  ] as const)
    await assert.rejects(
      f.install(async () => assert.fail('Unexpected download'), options),
      { name: 'Error', message: /installation supports/ },
    );
});

test('rejects missing and mismatched digests before extraction', async (t) => {
  const f = await fixture(t);
  const invalidZip = Buffer.from('not a ZIP');
  for (const digest of [null, `sha256:${'0'.repeat(64)}`]) {
    const asset = release(invalidZip, { digest });
    await assert.rejects(
      f.install(async (input) => {
        if (String(input) === releases) return Response.json([asset.metadata]);
        assert.ok(
          digest,
          'Missing digests should fail before fetching the archive',
        );
        assert.equal(String(input), asset.url);
        return new Response(asset.archive);
      }),
      { message: /checksum/ },
    );
    await assert.rejects(stat(f.runtime), { code: 'ENOENT' });
  }
});

test('rejects traversal and oversized entries even when the CLI entry is safe', async (t) => {
  const f = await fixture(t);
  for (const [entry, message] of [
    [{ name: '../escape' }, /extract.*unsafe entry path/],
    [{ name: 'dir\\..\\escape' }, /extract.*unsafe entry path/],
    [{ name: '/absolute' }, /extract.*unsafe entry path/],
    [{ name: 'C:relative' }, /extract.*unsafe entry path/],
    [{ name: 'big', size: 200 * 1024 * 1024 }, /extract.*size limit/],
  ] as const) {
    const asset = release(zip({ name: 'bw', deflate: true }, entry), {
      target: 'linux-arm64',
    });
    await assert.rejects(
      f.install(
        async (input) => {
          if (String(input) === releases)
            return Response.json([asset.metadata]);
          assert.equal(String(input), asset.url);
          return new Response(asset.archive);
        },
        { arch: 'arm64' },
      ),
      { message },
    );
    await assert.rejects(stat(f.runtime), { code: 'ENOENT' });
  }
});

test('reports archive download failures without leaking fetch details', async (t) => {
  const f = await fixture(t);
  const asset = release(zip({ name: 'bw' }));
  await assert.rejects(
    f.install(async (input) => {
      if (String(input) === releases) return Response.json([asset.metadata]);
      assert.equal(String(input), asset.url);
      throw new Error('fixture private fetch details');
    }),
    (error) => {
      assert.ok(error instanceof SetupError);
      assert.equal(
        error.message,
        'Could not download the Bitwarden CLI archive from GitHub.',
      );
      return true;
    },
  );
});
