import { spawn } from 'node:child_process';
import {
  chmod,
  copyFile,
  mkdir,
  readdir,
  realpath,
  rename,
  rm,
  stat,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';

import type { UpdateBuildStep, UpdateProposal } from './protocol.ts';
import type { Slot } from './state.ts';

import { updateCommitLimit } from './protocol.ts';
import { errorMessage, isSha, readOptional } from './state.ts';

const migrationsPath = 'packages/storage-sqlite/drizzle';
/** Notes on trees that passed the full `pnpm check`. */
const checksRef = 'refs/notes/checks';
const sqliteFiles = ['', '-wal', '-shm', '-journal'];

const summaryFailureLimit = 10;
const summaryTailLines = 15;
const summaryTailChars = 800;

/**
 * Shortens build output for the owner report: the failing tests of a node
 * test run, otherwise the last lines. The launcher log keeps the full tail.
 */
export function buildFailureSummary(output: string) {
  const text = output.replace(/\x1b\[[0-9;]*m/g, '');
  const marker = text.lastIndexOf('✖ failing tests:');
  const failures: string[] = [];
  if (marker !== -1) {
    let location: string | undefined;
    let name: string | undefined;
    for (const line of text.slice(marker).split('\n').slice(1)) {
      if (line.includes('ELIFECYCLE')) break;
      const at = /^test at (.+):(\d+):\d+$/.exec(line.trim());
      if (at) {
        location = at[1] + ':' + at[2];
        name = undefined;
      } else if (location && name === undefined && line.startsWith('✖ ')) {
        name = line.slice(2).replace(/ \([\d.]+m?s\)$/, '');
      } else if (location && name !== undefined && line.trim()) {
        failures.push('✖ ' + location + ' ' + name + '\n  ' + line.trim());
        location = undefined;
      }
    }
  }
  if (failures.length) {
    const shown = failures.slice(0, summaryFailureLimit);
    if (failures.length > shown.length)
      shown.push('… +' + (failures.length - shown.length));
    return shown.join('\n');
  }
  return text
    .trimEnd()
    .split('\n')
    .slice(-summaryTailLines)
    .join('\n')
    .slice(-summaryTailChars)
    .trim();
}

export class BuildFailure extends Error {
  readonly step: UpdateBuildStep;
  readonly tail: string;
  readonly summary: string;

  constructor(step: UpdateBuildStep, error: unknown) {
    const tail = errorMessage(error).slice(-3_000);
    super(step + ' failed\n' + tail);
    this.step = step;
    this.tail = tail;
    this.summary = buildFailureSummary(tail);
  }
}

export function command(
  program: string,
  args: string[],
  cwd?: string,
  {
    capture = false,
    env,
    signal,
  }: {
    capture?: boolean;
    env?: NodeJS.ProcessEnv;
    signal?: AbortSignal;
  } = {},
) {
  return new Promise<string>((resolve, reject) => {
    const child = spawn(program, args, {
      cwd,
      env: { ...process.env, CI: '1', ...env },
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
  readonly #workspace: string;
  readonly #repository: string;
  readonly #remote: string;
  readonly #branch: string;
  readonly #signal: AbortSignal;

  constructor(
    app: string,
    workspace: string,
    remote: string,
    branch: string,
    signal: AbortSignal,
  ) {
    this.#app = app;
    this.#workspace = workspace;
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
    const range = from + '..' + to;
    const [count, log, migrationFiles, repoUrl] = await Promise.all([
      this.#git(['rev-list', '--count', range]),
      this.#git([
        'log',
        `--max-count=${updateCommitLimit}`,
        '--format=%H%x00%s',
        range,
      ]),
      this.#git(['diff', '--name-only', from, to, '--', migrationsPath]),
      this.#webUrl(),
    ]);
    return {
      commitCount: Number(count),
      commits: log
        ? log.split('\n').map((line) => {
            const separator = line.indexOf('\0');
            return {
              sha: line.slice(0, separator),
              subject: line.slice(separator + 1),
            };
          })
        : [],
      ...(repoUrl ? { compareUrl: `${repoUrl}/compare/${from}...${to}` } : {}),
      from,
      migrations: migrationFiles.length > 0,
      to,
    };
  }

  async #webUrl() {
    return githubWebUrl(await this.remoteUrl());
  }

  /**
   * The URL of the update remote: the remote's configured URL, or the remote
   * itself when it is a URL or path.
   */
  async remoteUrl() {
    return (
      (await this.#git(['remote', 'get-url', '--', this.#remote]).catch(
        () => '',
      )) || this.#remote
    );
  }

  /** The update source for the gateway, without credentials in its URL. */
  async source() {
    const url = await this.remoteUrl();
    const parsed = URL.parse(url);
    if (
      parsed?.password ||
      (parsed?.username && /^https?:$/u.test(parsed.protocol))
    ) {
      parsed.username = '';
      parsed.password = '';
    }
    return { url: parsed ? parsed.href : url, branch: this.#branch };
  }

  #git(args: string[]) {
    return command('git', ['--git-dir=.', ...args], this.#repository, {
      capture: true,
      signal: AbortSignal.any([this.#signal, AbortSignal.timeout(120_000)]),
    });
  }

  /**
   * Builds `sha` in `slot`: install, then the full check (which builds), or
   * only the build when the commit's tree already passed the full check
   * (`checkReused`). A pass is a note on the tree in `refs/notes/checks`,
   * fetched with the branch; when that fetch fails (`notesError`, as before
   * any pass was pushed) or the tree has no note, the full check runs.
   * Then the release's own CLI updates the plugins' managed runtimes, such as
   * the browser builds of its Playwright release, so they are ready before
   * the switch. A failure there (`runtimesError`) does not stop the update,
   * because the gateway repeats it at startup and reports what is missing.
   */
  async build(
    slot: Slot,
    sha: string,
  ): Promise<{
    checkReused: boolean;
    notesError?: string;
    runtimesError?: string;
  }> {
    if (!isSha(sha)) throw new Error('Invalid release commit');
    const path = this.#slot(slot);
    let step: UpdateBuildStep = 'fetch';
    try {
      if ((await realpath(path)) !== path)
        throw new Error('Invalid build slot: ' + path);
      // The check already fetched the proposal. Fetch again before building the worktree.
      await this.latest();
      const notesError = await this.#git([
        'fetch',
        '--no-tags',
        // `latest()` reads FETCH_HEAD for the branch.
        '--no-write-fetch-head',
        '--',
        this.#remote,
        '+' + checksRef + ':' + checksRef,
      ]).then(
        () => undefined,
        (error: unknown) => errorMessage(error),
      );
      const checkReused = await this.#git([
        'notes',
        '--ref=' + checksRef,
        'show',
        sha + '^{tree}',
      ]).then(
        () => true,
        () => false,
      );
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
      const steps: [UpdateBuildStep, string[]][] = [
        ['install', ['pnpm', 'install', '--frozen-lockfile']],
        // The check ends with the build.
        checkReused
          ? ['build', ['pnpm', '-s', 'build']]
          : ['check', ['pnpm', '-s', 'check']],
      ];
      for (const [name, args] of steps) {
        step = name;
        await command('corepack', args, path, {
          signal: AbortSignal.any([
            this.#signal,
            AbortSignal.timeout(30 * 60_000),
          ]),
        });
      }
      const runtimesError = await command(
        process.execPath,
        [
          join(path, 'packages/cli/dist/index.js'),
          'update-runtimes',
          this.#workspace,
        ],
        path,
        {
          env: {
            NODE_OPTIONS: [process.env.NODE_OPTIONS, '--conditions=production']
              .filter(Boolean)
              .join(' '),
          },
          signal: AbortSignal.any([
            this.#signal,
            AbortSignal.timeout(30 * 60_000),
          ]),
        },
      ).then(
        () => undefined,
        (error: unknown) => errorMessage(error),
      );
      return {
        checkReused,
        ...(notesError && { notesError }),
        ...(runtimesError && { runtimesError }),
      };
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

function githubWebUrl(remote: string) {
  const scp = /^(?:[^@/:]+@)?github\.com:(.+)$/i.exec(remote);
  const url = URL.parse(remote);
  const path =
    scp?.[1] ??
    (url?.hostname === 'github.com' &&
    ['http:', 'https:', 'ssh:', 'git:'].includes(url.protocol)
      ? url.pathname.slice(1)
      : undefined);
  const repo = path?.replace(/\/$/, '').replace(/\.git$/i, '');
  if (repo && /^[\w-]+\/[\w.-]+$/.test(repo) && !/\/\.{1,2}$/.test(repo))
    return 'https://github.com/' + repo;
}

export const keptUpdateBackups = 3;

/** Keeps the newest update backups (`<id>/before.db`); other backups stay. */
export async function pruneUpdateBackups(
  backups: string,
  keep = keptUpdateBackups,
) {
  const entries = await readdir(backups, { withFileTypes: true }).catch(
    () => [],
  );
  const found = await Promise.all(
    entries
      .filter((entry) => entry.isDirectory())
      .map(async ({ name }) => {
        const info = await readOptional(() =>
          stat(join(backups, name, 'before.db')),
        );
        return info && { name, time: info.mtimeMs };
      }),
  );
  const removed = found
    .filter((entry) => entry !== undefined)
    .sort((a, b) => b.time - a.time)
    .slice(keep)
    .map(({ name }) => name);
  for (const name of removed)
    await rm(join(backups, name), { recursive: true, force: true });
  return removed;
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
