import type { CheckContext } from '@tsugimori/plugin-sdk';

import { SetupError } from '@tsugimori/plugin-sdk';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import {
  access,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { join, resolve } from 'node:path';

const repository = 'https://github.com/yt-dlp/yt-dlp/releases/download';
const latestRelease =
  'https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest';
export const versionPattern = /^\d{4}\.\d{2}\.\d{2}(?:\.\d+)?$/;

type Target = Pick<CheckContext, 'arch' | 'platform' | 'runtimeDir'>;

export function runtimePath(workspace: string) {
  return resolve(workspace, '..', 'runtime', 'yt-dlp');
}

function assetName({ platform, arch }: Target) {
  if (platform === 'linux') {
    if (arch === 'x64') return 'yt-dlp_linux';
    if (arch === 'arm64') return 'yt-dlp_linux_aarch64';
  }
  if (platform === 'darwin' && (arch === 'x64' || arch === 'arm64'))
    return 'yt-dlp_macos';
}

async function versions(root: string) {
  const entries = await readdir(root, { withFileTypes: true }).catch(
    (error: unknown) => {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
        return [];
      throw error;
    },
  );
  return entries
    .filter((entry) => entry.isDirectory() && versionPattern.test(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
}

async function executable(path: string) {
  try {
    if (!(await lstat(path)).isFile()) return false;
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export async function installedYtDlp(target: Target) {
  const asset = assetName(target);
  if (!asset) return;
  const root = target.runtimeDir;
  for (const version of await versions(root)) {
    const path = join(root, version, asset);
    if (await executable(path)) return { path, version };
  }
}

export async function latestKnown(runtimeDir: string) {
  const value = await readFile(join(runtimeDir, 'latest'), 'utf8').catch(
    () => '',
  );
  return versionPattern.test(value) ? value : undefined;
}

async function download(
  ctx: CheckContext,
  url: string,
  limit: number,
  signal: AbortSignal,
) {
  const response = await ctx.fetch(url, { signal });
  if (!response.ok || !response.body) throw new Error();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, size);
      size += value.byteLength;
      if (size > limit) throw new Error();
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function resolveVersion(ctx: CheckContext, signal: AbortSignal) {
  try {
    const body = await download(ctx, latestRelease, 2 * 1024 ** 2, signal);
    const release = JSON.parse(body.toString()) as { tag_name?: unknown };
    if (
      typeof release.tag_name === 'string' &&
      versionPattern.test(release.tag_name)
    )
      return release.tag_name;
  } catch (error) {
    signal.throwIfAborted();
    throw new SetupError(
      'Could not check the latest yt-dlp release on GitHub.',
      { cause: error },
    );
  }
  throw new SetupError('Could not check the latest yt-dlp release on GitHub.');
}

export async function installYtDlp(
  ctx: CheckContext,
  { signal, upgrade }: { signal?: AbortSignal; upgrade: boolean },
) {
  const asset = assetName(ctx);
  if (!asset)
    throw new SetupError(
      'Managed yt-dlp supports Linux and macOS on x64 and arm64.',
    );
  const installed = await installedYtDlp(ctx);
  if (installed && !upgrade) return installed.version;
  const deadline = AbortSignal.timeout(300_000);
  const active = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const version = await resolveVersion(
    ctx,
    AbortSignal.any([active, AbortSignal.timeout(20_000)]),
  );
  if (
    installed &&
    version.localeCompare(installed.version, 'en', { numeric: true }) < 0
  )
    return installed.version;
  const root = ctx.runtimeDir;
  await mkdir(root, { recursive: true, mode: 0o700 });
  const info = await lstat(root);
  const uid = process.getuid?.();
  if (
    !info.isDirectory() ||
    (uid !== undefined && (info.uid !== uid || (info.mode & 0o077) !== 0))
  )
    throw new SetupError('The yt-dlp runtime directory must be private.');
  const staging = await mkdtemp(join(root, '.install-'));
  try {
    const latest = join(staging, 'latest');
    await writeFile(latest, version, { mode: 0o600 });
    await rename(latest, join(root, 'latest'));
    const binary = join(root, version, asset);
    if (!(await executable(binary))) {
      const base = `${repository}/${version}`;
      let bytes: Buffer;
      let checksums: Buffer;
      try {
        [bytes, checksums] = await Promise.all([
          download(ctx, `${base}/${asset}`, 128 * 1024 ** 2, active),
          download(ctx, `${base}/SHA2-256SUMS`, 64 * 1024, active),
        ]);
      } catch (error) {
        signal?.throwIfAborted();
        throw new SetupError(
          'Could not download the official yt-dlp binary and checksums.',
          { cause: error },
        );
      }
      const checksum = checksums
        .toString()
        .split(/\r?\n/u)
        .map((line) => /^([a-f0-9]{64})\s+\*?(\S+)$/iu.exec(line))
        .find((match) => match?.[2] === asset)?.[1];
      if (
        !checksum ||
        createHash('sha256').update(bytes).digest('hex') !==
          checksum.toLowerCase()
      )
        throw new SetupError(
          'The yt-dlp binary SHA-256 checksum did not match.',
        );
      const directory = join(staging, version);
      await mkdir(directory, { mode: 0o700 });
      await writeFile(join(directory, asset), bytes, {
        mode: 0o700,
        flag: 'wx',
      });
      active.throwIfAborted();
      try {
        await rename(directory, join(root, version));
      } catch (error) {
        if (!(await executable(binary))) throw error;
      }
    }
    const kept = [];
    for (const candidate of await versions(root)) {
      if (!(await executable(join(root, candidate, asset)))) continue;
      if (kept.length < 2) kept.push(candidate);
      else await rm(join(root, candidate), { recursive: true, force: true });
    }
    return kept[0] ?? version;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
