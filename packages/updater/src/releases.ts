import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmod,
  copyFile,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';

import type { UpdateProposal } from './local.ts';

import { atomicWrite, isSha, readOptional } from './local.ts';

const deployedCommit = 'DEPLOYED_COMMIT';
const migrationsPath = 'packages/storage-sqlite/drizzle';
const sqliteFiles = ['', '-wal', '-shm', '-journal'];

export class BuildFailure extends Error {
  readonly step: string;
  readonly tail: string;

  constructor(step: string, error: unknown) {
    const tail = errorMessage(error).slice(-3_000);
    super(step + ' failed\n' + tail);
    this.step = step;
    this.tail = tail;
  }
}

export function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export function command(
  program: string,
  args: string[],
  cwd?: string,
  { capture = false, signal }: { capture?: boolean; signal?: AbortSignal } = {},
) {
  return new Promise<string>((resolve, reject) => {
    const child = spawn(program, args, {
      cwd,
      signal,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let tail = '';
    const append = (chunk: string) => {
      tail = (tail + chunk).slice(-4_000);
    };
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (capture) stdout += chunk;
      append(chunk);
    });
    child.stderr.setEncoding('utf8').on('data', append);
    child.once('error', reject);
    child.once('close', (code, killed) => {
      if (code === 0) resolve(stdout.trim());
      else
        reject(
          new Error(
            tail.trim() || program + ' exited with ' + (code ?? killed),
          ),
        );
    });
  });
}

export class Releases {
  readonly #app: string;
  readonly #repository: string;
  readonly #remote: string;
  readonly #branch: string;

  constructor(app: string, repository: string, remote: string, branch: string) {
    this.#app = app;
    this.#repository = repository;
    this.#remote = remote;
    this.#branch = branch;
  }

  release(sha: string) {
    if (!isSha(sha)) throw new Error('Invalid release commit');
    return join(this.#app, 'releases', sha);
  }

  async current() {
    const path = await realpath(join(this.#app, 'current'));
    const sha = (await readFile(join(path, deployedCommit), 'utf8')).trim();
    if (path !== (await realpath(this.release(sha))))
      throw new Error(
        'app/current must point to the release named by DEPLOYED_COMMIT',
      );
    return sha;
  }

  async latest() {
    await this.#git([
      'fetch',
      '--no-tags',
      '--',
      this.#remote,
      'refs/heads/' + this.#branch,
    ]);
    const sha = await this.#git([
      'rev-parse',
      '--verify',
      'FETCH_HEAD^{commit}',
    ]);
    if (!isSha(sha)) throw new Error('Invalid remote commit');
    return sha;
  }

  async describe(from: string, to: string): Promise<UpdateProposal> {
    const [log, migrationFiles] = await Promise.all([
      this.#git(['log', '--format=%s', from + '..' + to]),
      this.#git(['diff', '--name-only', from, to, '--', migrationsPath]),
    ]);
    return {
      from,
      migrations: migrationFiles.length > 0,
      subjects: log ? log.split('\n') : [],
      to,
    };
  }

  #git(args: string[]) {
    return command('git', args, this.#repository, {
      capture: true,
      signal: AbortSignal.timeout(120_000),
    });
  }

  async build(sha: string) {
    const release = this.release(sha);
    const marker = join(release, deployedCommit);
    if ((await readOptional(() => readFile(marker, 'utf8')))?.trim() === sha)
      return;
    await rm(release, { recursive: true, force: true });
    await mkdir(release, { recursive: true });
    let step = 'checkout';
    try {
      await command('git', ['init', '--quiet'], release);
      await command(
        'git',
        ['fetch', '--no-tags', '--', this.#repository, sha],
        release,
      );
      await command(
        'git',
        [
          '-c',
          'advice.detachedHead=false',
          'checkout',
          '--detach',
          'FETCH_HEAD',
        ],
        release,
      );
      for (const [name, args] of [
        ['install', ['pnpm', 'install', '--frozen-lockfile']],
        ['build', ['pnpm', '-s', 'build']],
        ['check', ['pnpm', '-s', 'check']],
      ] as const) {
        step = name;
        await command('corepack', [...args], release, {
          signal: AbortSignal.timeout(30 * 60_000),
        });
      }
      step = deployedCommit;
      await atomicWrite(marker, sha + '\n');
    } catch (error) {
      await rm(release, { recursive: true, force: true });
      throw new BuildFailure(step, error);
    }
  }

  async activate(sha: string) {
    if (
      (
        await readFile(join(this.release(sha), deployedCommit), 'utf8')
      ).trim() !== sha
    )
      throw new Error('Release marker does not match ' + sha);
    const pointer = join(this.#app, '.current-' + randomUUID());
    try {
      await symlink(join('releases', sha), pointer);
      await rename(pointer, join(this.#app, 'current'));
    } finally {
      await rm(pointer, { force: true });
    }
  }

  async retain(...protectedShas: string[]) {
    const entries = await readdir(join(this.#app, 'releases'), {
      withFileTypes: true,
    });
    const releases = await Promise.all(
      entries
        .filter((entry) => entry.isDirectory() && isSha(entry.name))
        .map(async ({ name }) => ({
          name,
          created: (await stat(this.release(name))).mtimeMs,
        })),
    );
    const keep = new Set(protectedShas);
    for (const { name } of releases.sort((a, b) => b.created - a.created)) {
      if (keep.size < 3) keep.add(name);
      if (!keep.has(name))
        await rm(this.release(name), { recursive: true, force: true });
    }
  }
}

export async function backupDatabase(database: string, destination: string) {
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
  const temp = destination + '.tmp';
  const source = new DatabaseSync(database, { readOnly: true, timeout: 5_000 });
  try {
    await rm(temp, { force: true });
    await backup(source, temp);
    await chmod(temp, 0o600);
    await rename(temp, destination);
  } finally {
    source.close();
    await rm(temp, { force: true });
  }
}

export async function saveFailedDatabase(
  database: string,
  destination: string,
) {
  // Copy the files while the service is stopped, including a WAL if a crash left one.
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
  if (await readOptional(() => stat(destination))) return;
  for (const suffix of sqliteFiles.slice(1)) {
    await readOptional(() => copyFile(database + suffix, destination + suffix));
  }
  const temp = destination + '.tmp';
  if (await readOptional(() => copyFile(database, temp).then(() => true)))
    await rename(temp, destination);
}

export async function restoreDatabase(database: string, source: string) {
  const temp = database + '.restore';
  try {
    await copyFile(source, temp);
    await chmod(temp, 0o600);
    for (const suffix of sqliteFiles.slice(1)) {
      await rm(database + suffix, { force: true });
    }
    await rename(temp, database);
  } finally {
    await rm(temp, { force: true });
  }
}
