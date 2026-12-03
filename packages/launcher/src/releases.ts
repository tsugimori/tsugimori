import { spawn } from 'node:child_process';
import {
  chmod,
  copyFile,
  mkdir,
  realpath,
  rename,
  rm,
  stat,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';

import type { UpdateProposal } from './protocol.ts';
import type { Slot } from './state.ts';

import { errorMessage, isSha, readOptional } from './state.ts';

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

export function command(
  program: string,
  args: string[],
  cwd?: string,
  { capture = false, signal }: { capture?: boolean; signal?: AbortSignal } = {},
) {
  return new Promise<string>((resolve, reject) => {
    const child = spawn(program, args, {
      cwd,
      env: { ...process.env, CI: '1' },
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
  readonly #signal: AbortSignal;

  constructor(
    app: string,
    remote: string,
    branch: string,
    signal: AbortSignal,
  ) {
    this.#app = app;
    this.#repository = join(app, 'repo.git');
    this.#remote = remote;
    this.#branch = branch;
    this.#signal = signal;
  }

  async revision(slot: Slot) {
    const sha = await command(
      'git',
      ['-C', this.#slot(slot), 'rev-parse', 'HEAD'],
      undefined,
      {
        capture: true,
        signal: this.#signal,
      },
    );
    if (!isSha(sha)) throw new Error('Invalid release commit');
    return sha;
  }

  #slot(slot: Slot) {
    return join(this.#app, 'slots', slot);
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
    return command('git', ['--git-dir=.', ...args], this.#repository, {
      capture: true,
      signal: AbortSignal.any([this.#signal, AbortSignal.timeout(120_000)]),
    });
  }

  async build(slot: Slot, sha: string) {
    if (!isSha(sha)) throw new Error('Invalid release commit');
    const path = this.#slot(slot);
    let step = 'fetch';
    try {
      if ((await realpath(path)) !== path)
        throw new Error('Invalid build slot: ' + path);
      // The check already fetched the proposal. Fetch again before building the worktree.
      await this.latest();
      step = 'checkout';
      await command(
        'git',
        ['-C', path, 'checkout', '--detach', '--force', sha],
        undefined,
        {
          signal: this.#signal,
        },
      );
      step = 'clean';
      await this.clean(slot);
      for (const [name, args] of [
        ['install', ['pnpm', 'install', '--frozen-lockfile']],
        ['build', ['pnpm', '-s', 'build']],
        ['check', ['pnpm', '-s', 'check']],
      ] as const) {
        step = name;
        await command('corepack', [...args], path, {
          signal: AbortSignal.any([
            this.#signal,
            AbortSignal.timeout(30 * 60_000),
          ]),
        });
      }
    } catch (error) {
      throw new BuildFailure(step, error);
    }
  }

  async clean(slot: Slot) {
    const path = this.#slot(slot);
    if ((await realpath(path)) !== path)
      throw new Error('Invalid slot: ' + path);
    await command('git', ['-C', path, 'clean', '-ffdx'], undefined, {
      signal: this.#signal,
    });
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
