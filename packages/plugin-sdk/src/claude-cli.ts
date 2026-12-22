/**
 * Downloads the Claude Code CLI from npm into a cache directory, one folder
 * per version, so the gateway and runners can run a version other than the
 * one the Agent SDK bundles. Shared by the Claude agent plugin and the
 * runner, which both follow `plugins["agent-claude-sdk"].cliVersion`.
 *
 * Each version comes from the platform package (such as
 * `@anthropic-ai/claude-code-linux-x64`), which holds the native binary
 * itself, so nothing runs an install script. The tarball is checked against
 * the registry's `sha512` integrity before it is unpacked, and the binary
 * must report its own version before it counts as ready.
 */
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import {
  access,
  chmod,
  constants,
  mkdir,
  readdir,
  rename,
  rm,
} from 'node:fs/promises';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export const claudeCliPackage = '@anthropic-ai/claude-code';
export const npmRegistry = 'https://registry.npmjs.org';
/** `latest`, or an exact version such as `2.1.354`. */
export const claudeCliVersionPattern =
  /^(?:latest|\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?)$/;
const exactVersion = /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/;

export interface ClaudeCliTarget {
  arch?: string;
  musl?: boolean;
  platform?: NodeJS.Platform;
}

export interface ClaudeCliFetchOptions {
  fetch?: typeof globalThis.fetch;
  registry?: string;
  signal?: AbortSignal;
}

/** Whether this Linux process runs on musl, such as Alpine. */
function isMusl() {
  if (process.platform !== 'linux') return false;
  const header = (
    process.report?.getReport() as
      { header?: { glibcVersionRuntime?: string } } | undefined
  )?.header;
  return !header?.glibcVersionRuntime;
}

/** The npm platform suffix, such as `linux-x64` or `linux-arm64-musl`. */
export function claudeCliPlatform({
  platform = process.platform,
  arch = process.arch,
  musl = isMusl(),
}: ClaudeCliTarget = {}) {
  if (!['linux', 'darwin', 'win32'].includes(platform)) return;
  if (arch !== 'x64' && arch !== 'arm64') return;
  return `${platform}-${arch}${platform === 'linux' && musl ? '-musl' : ''}`;
}

function binaryName(platform: NodeJS.Platform = process.platform) {
  return platform === 'win32' ? 'claude.exe' : 'claude';
}

/** Where version `version` of the CLI lives in the cache `dir`. */
export function claudeCliBinary(
  dir: string,
  version: string,
  platform: NodeJS.Platform = process.platform,
) {
  return join(dir, version, binaryName(platform));
}

/**
 * Orders two versions: negative when `a` is older. A prerelease sorts before
 * its release, and prerelease tags compare as text.
 */
export function compareVersions(a: string, b: string) {
  const parse = (value: string) => {
    const [core = '', pre] = value.split('-', 2);
    return { parts: core.split('.').map(Number), pre };
  };
  const x = parse(a);
  const y = parse(b);
  for (let index = 0; index < 3; index++) {
    const difference = (x.parts[index] ?? 0) - (y.parts[index] ?? 0);
    if (difference) return difference;
  }
  if (x.pre === y.pre) return 0;
  if (x.pre === undefined) return 1;
  if (y.pre === undefined) return -1;
  return x.pre < y.pre ? -1 : 1;
}

async function registryJson(
  path: string,
  {
    fetch = globalThis.fetch,
    registry = npmRegistry,
    signal,
  }: ClaudeCliFetchOptions,
) {
  const url = `${registry.replace(/\/+$/, '')}/${path}`;
  const response = await fetch(url, {
    headers: { accept: 'application/json' },
    signal: signal ?? AbortSignal.timeout(30_000),
  });
  if (!response.ok)
    throw new Error(`npm registry answered ${response.status} for ${url}`);
  return (await response.json()) as Record<string, unknown>;
}

/**
 * The exact version `spec` names: `latest` is looked up as the CLI's
 * `latest` dist-tag on npm, an exact version is returned as it is.
 */
export async function resolveClaudeCliVersion(
  spec: string,
  options: ClaudeCliFetchOptions = {},
) {
  if (exactVersion.test(spec)) return spec;
  if (spec !== 'latest') throw new Error(`Not a Claude CLI version: ${spec}`);
  const document = await registryJson(
    `${claudeCliPackage.replace('/', '%2f')}/latest`,
    options,
  );
  const version = document.version;
  if (typeof version !== 'string' || !exactVersion.test(version))
    throw new Error('npm returned no version for the latest Claude CLI');
  return version;
}

/** The ready binary of `version` in `dir`, or undefined when it is missing. */
export async function readyClaudeCli(
  dir: string,
  version: string,
  platform: NodeJS.Platform = process.platform,
) {
  const path = claudeCliBinary(dir, version, platform);
  try {
    await access(path, platform === 'win32' ? constants.F_OK : constants.X_OK);
    return path;
  } catch {
    return undefined;
  }
}

function run(command: string, args: string[], signal?: AbortSignal) {
  return new Promise<string>((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(120_000)])
        : AbortSignal.timeout(120_000),
    });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.once('error', reject);
    child.once('close', (code) =>
      code === 0
        ? resolve(output)
        : reject(
            new Error(
              `${command} ${args.join(' ')} exited with ${code}: ${output.slice(-2000)}`,
            ),
          ),
    );
  });
}

/**
 * Downloads `version` into `dir` unless it is already there, and returns
 * the binary's path. Throws with the reason when the platform has no
 * package, the download or the integrity check fails, or the binary does not
 * report `version`.
 */
export async function installClaudeCli(
  dir: string,
  version: string,
  options: ClaudeCliFetchOptions & ClaudeCliTarget = {},
) {
  const platform = options.platform ?? process.platform;
  const ready = await readyClaudeCli(dir, version, platform);
  if (ready) return ready;
  if (!exactVersion.test(version))
    throw new Error(`Not a Claude CLI version: ${version}`);
  const suffix = claudeCliPlatform(options);
  if (!suffix)
    throw new Error(
      `The Claude CLI has no npm package for ${platform}-${options.arch ?? process.arch}`,
    );
  const name = `${claudeCliPackage}-${suffix}`;
  const document = await registryJson(
    `${name.replace('/', '%2f')}/${version}`,
    options,
  );
  const dist = document.dist as
    { integrity?: unknown; tarball?: unknown } | undefined;
  const integrity =
    typeof dist?.integrity === 'string' ? dist.integrity : undefined;
  if (typeof dist?.tarball !== 'string' || !integrity?.startsWith('sha512-'))
    throw new Error(`npm lists no sha512 tarball for ${name}@${version}`);
  await mkdir(dir, { recursive: true });
  const work = join(dir, `.download-${randomUUID()}`);
  await mkdir(work);
  try {
    const archive = join(work, 'package.tgz');
    const response = await (options.fetch ?? globalThis.fetch)(dist.tarball, {
      signal: options.signal ?? AbortSignal.timeout(30 * 60_000),
    });
    if (!response.ok || !response.body)
      throw new Error(
        `Downloading ${name}@${version} failed with ${response.status}`,
      );
    const hash = createHash('sha512');
    await pipeline(
      Readable.fromWeb(response.body as never),
      new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          hash.update(chunk);
          callback(null, chunk);
        },
      }),
      createWriteStream(archive),
    );
    const digest = `sha512-${hash.digest('base64')}`;
    if (digest !== integrity)
      throw new Error(
        `${name}@${version} failed its integrity check: expected ${integrity}, got ${digest}`,
      );
    const entry = `package/${binaryName(platform)}`;
    await run('tar', ['-xzf', archive, '-C', work, entry], options.signal);
    const binary = join(work, entry);
    if (platform !== 'win32') await chmod(binary, 0o755);
    const reported = await run(binary, ['--version'], options.signal);
    if (reported.trim().split(/\s+/)[0] !== version)
      throw new Error(
        `${name}@${version} reports version ${reported.trim().slice(0, 200)}`,
      );
    const target = join(dir, version);
    await rm(target, { recursive: true, force: true });
    await rename(join(work, 'package'), target);
    return claudeCliBinary(dir, version, platform);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

/**
 * Removes every cached version except those in `keep`, and unfinished
 * downloads. A removed binary that a process still runs keeps running.
 */
export async function pruneClaudeCli(dir: string, keep: readonly string[]) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  await Promise.all(
    entries
      .filter((entry) => entry.isDirectory() && !keep.includes(entry.name))
      .filter(
        (entry) =>
          exactVersion.test(entry.name) || entry.name.startsWith('.download-'),
      )
      .map((entry) =>
        rm(join(dir, entry.name), { recursive: true, force: true }),
      ),
  );
}

/** The Claude CLI the gateway's Claude agents run. */
export interface ClaudeCliState {
  /** The Agent SDK's bundled CLI runs, not a downloaded one. */
  bundled: boolean;
  /** Why the setting's version does not run, or why it was not updated. */
  fallback?: string;
  /** The downloaded binary; absent when `bundled`. */
  path?: string;
  /** `plugins["agent-claude-sdk"].cliVersion`: `latest` or an exact version. */
  setting: string;
  /** The exact version that runs. */
  version: string;
}

/** The `claude.cli` workspace service of the Claude agent plugin. */
export interface ClaudeCliService {
  current(): ClaudeCliState;
  /** Calls `listener` when the version, binary or fallback changes. */
  subscribe(listener: (state: ClaudeCliState) => void): () => void;
}
