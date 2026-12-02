import type { CheckContext } from '@tsugimori/plugin-sdk';

import { SetupError } from '@tsugimori/plugin-sdk';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import {
  access,
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import { extractBinary } from './zip.ts';

const releases = 'https://api.github.com/repos/bitwarden/clients/releases';
const repository = 'https://github.com/bitwarden/clients/releases/download';
const archiveLimit = 128 * 1024 * 1024;
export const versionPattern = /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/;

type Asset = {
  browser_download_url: string;
  digest?: string | null;
  name: string;
};
type Release = { assets: Asset[]; tag_name: string };

export function runtimePath(workspace: string) {
  return resolve(workspace, '..', 'runtime', 'bitwarden');
}

function binaryName(platform: NodeJS.Platform) {
  return platform === 'win32' ? 'bw.exe' : 'bw';
}

export function managedBinary(
  workspace: string,
  version: string,
  platform = process.platform,
) {
  return join(runtimePath(workspace), version, binaryName(platform));
}

export function pinnedVersion(version: unknown) {
  return typeof version === 'string' && versionPattern.test(version)
    ? version
    : undefined;
}

export async function installedBinary(path: string) {
  try {
    if (!(await lstat(dirname(path))).isDirectory()) return false;
    if (!(await lstat(path)).isFile()) return false;
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function resolveRelease(
  ctx: CheckContext,
  pinned: string | undefined,
  signal: AbortSignal,
): Promise<Release> {
  try {
    const options = { redirect: 'error', signal } as const;
    if (pinned) {
      const response = await ctx.fetch(
        `${releases}/tags/cli-v${pinned}`,
        options,
      );
      if (response.ok) return (await response.json()) as Release;
    } else {
      for (let page = 1; ; page++) {
        const response = await ctx.fetch(
          page === 1 ? releases : `${releases}?page=${page}`,
          options,
        );
        if (!response.ok) break;
        const list = (await response.json()) as Release[];
        const release = list.find(({ tag_name }) =>
          tag_name?.startsWith('cli-v'),
        );
        if (release) return release;
        if (!response.headers.get('link')?.includes('rel="next"')) break;
      }
    }
  } catch {
    // The owner-facing error omits response contents and fetch diagnostics.
  }
  throw new SetupError(
    'Could not download Bitwarden CLI release information from GitHub.',
  );
}

async function downloadArchive(
  ctx: CheckContext,
  url: string,
  signal: AbortSignal,
) {
  try {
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
        if (size > archiveLimit) {
          await reader.cancel();
          break;
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
  } catch {
    throw new SetupError(
      'Could not download the Bitwarden CLI archive from GitHub.',
    );
  }
  throw new SetupError(
    'The Bitwarden CLI download exceeds the archive size limit.',
  );
}

export async function installBitwarden(
  ctx: CheckContext,
  { signal, upgrade }: { signal?: AbortSignal; upgrade: boolean },
) {
  const { arch, platform, workspace } = ctx;
  const os =
    platform === 'darwin'
      ? 'macos'
      : platform === 'linux'
        ? 'linux'
        : platform === 'win32'
          ? 'windows'
          : undefined;
  if (!os || (arch !== 'x64' && (arch !== 'arm64' || os === 'windows')))
    throw new SetupError(
      'Managed Bitwarden CLI installation supports Linux and macOS on x64 and arm64, and Windows on x64.',
    );

  const pinned = upgrade
    ? undefined
    : pinnedVersion(ctx.entry.options?.version);
  if (
    pinned &&
    (await installedBinary(managedBinary(workspace, pinned, platform)))
  )
    return pinned;
  const timeout = (ms: number) =>
    signal
      ? AbortSignal.any([signal, AbortSignal.timeout(ms)])
      : AbortSignal.timeout(ms);
  const release = await resolveRelease(ctx, pinned, timeout(20_000));
  const tag = release?.tag_name;
  const version =
    typeof tag === 'string' && tag.startsWith('cli-v')
      ? pinnedVersion(tag.slice(5))
      : undefined;
  if (!version || (pinned && version !== pinned))
    throw new SetupError(
      'GitHub returned an unexpected Bitwarden CLI release version.',
    );
  const target = arch === 'arm64' ? `${os}-arm64` : os;
  const name = `bw-oss-${target}-${version}.zip`;
  const url = `${repository}/${tag}/${name}`;
  const asset = Array.isArray(release.assets)
    ? release.assets.find((asset) => asset?.name === name)
    : undefined;
  if (asset?.browser_download_url !== url)
    throw new SetupError(
      `Could not find the official Bitwarden CLI archive for ${target} on GitHub.`,
    );

  const binary = managedBinary(workspace, version, platform);
  if (await installedBinary(binary)) return version;
  const digest =
    typeof asset.digest === 'string'
      ? /^sha256:([0-9a-f]{64})$/i.exec(asset.digest)?.[1]
      : undefined;
  if (!digest)
    throw new SetupError(
      'GitHub did not provide a valid SHA-256 checksum for the Bitwarden CLI archive.',
    );
  const archive = await downloadArchive(ctx, url, timeout(300_000));
  if (
    createHash('sha256').update(archive).digest('hex') !== digest.toLowerCase()
  )
    throw new SetupError('The Bitwarden CLI archive checksum did not match.');

  const executable = await extractBinary(archive, binaryName(platform));
  signal?.throwIfAborted();
  const runtime = runtimePath(workspace);
  const directory = dirname(binary);
  try {
    await mkdir(runtime, { recursive: true, mode: 0o700 });
    const info = await lstat(runtime);
    const uid = process.getuid?.();
    if (
      !info.isDirectory() ||
      (uid !== undefined && (info.uid !== uid || (info.mode & 0o077) !== 0))
    )
      throw new Error();
    const staging = await mkdtemp(join(runtime, `.${version}.install-`));
    try {
      const stagedBinary = join(staging, binaryName(platform));
      await writeFile(stagedBinary, executable, { flag: 'wx', mode: 0o700 });
      await chmod(stagedBinary, 0o755);
      signal?.throwIfAborted();
      try {
        await rename(staging, directory);
      } catch (error) {
        // Another attempt may already have published this version.
        if (!(await installedBinary(binary))) throw error;
      }
    } finally {
      await rm(staging, { force: true, recursive: true });
    }
  } catch {
    signal?.throwIfAborted();
    throw new SetupError(
      'Could not install the extracted Bitwarden CLI in the managed runtime directory. Check workspace permissions.',
    );
  }
  return version;
}
