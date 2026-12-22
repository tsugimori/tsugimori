/**
 * Follows the Claude CLI version the gateway runs (`welcome.claudeCli`,
 * `claude.cli`) on a container runner: the image installs that version, is
 * built in the background, and replaces the container only once no turn runs
 * in it, so no running job is interrupted. A failed build keeps jobs on the
 * previous image. A `host` runner does not follow it: its jobs run `claude`
 * from the host's `PATH`.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import type { Backend } from './backends.ts';
import type { RunnerPaths } from './config.ts';

import { errorDetail } from './redact.ts';

/** Only an exact version goes into the image text. */
const exactVersion = /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/;

type Log = (
  level: 'error' | 'info' | 'warn',
  event: string,
  fields: Record<string, unknown>,
) => void;

/** What the runner loop asks of the version follower. */
export interface ClaudeCliFollower {
  /** Why jobs do not run the gateway's version (`cliError`). */
  error(): string | undefined;
  /** Takes the gateway's version: stores it and starts the switch. */
  follow(version: string): Promise<void>;
  /** Called after each switch and each ended image build. */
  onChange(listener: () => void): void;
  /**
   * Switches to a built image once no turn runs; with `retry`, also builds a
   * version whose build failed again.
   */
  settle(retry?: boolean): Promise<void>;
}

/** The version the gateway last sent, kept across restarts. */
export async function readClaudeCliVersion(paths: RunnerPaths) {
  try {
    const { version } = JSON.parse(
      await readFile(paths.claudeCliVersion, 'utf8'),
    ) as { version?: unknown };
    return typeof version === 'string' && exactVersion.test(version)
      ? version
      : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function writeClaudeCliVersion(paths: RunnerPaths, version: string) {
  await mkdir(dirname(paths.claudeCliVersion), { recursive: true });
  const temporary = `${paths.claudeCliVersion}.${process.pid}.tmp`;
  await writeFile(temporary, JSON.stringify({ version }) + '\n');
  await rename(temporary, paths.claudeCliVersion);
}

/**
 * A container runner's follower: the image tag follows `wanted`
 * (`BackendSetup.claudeVersion`); the backend builds it in the background
 * (`RunnerImage`) and recreates the container in `ensure` once no turn runs
 * in it.
 */
export class ContainerClaudeCli implements ClaudeCliFollower {
  readonly #backend: () => Backend;
  readonly #listeners: (() => void)[] = [];
  readonly #log: Log;
  readonly #paths: RunnerPaths;
  readonly #turnRunning: () => boolean;
  /** The version the gateway sent; undefined until it sent one. */
  wanted?: string;

  constructor(deps: {
    /** The backend, created after this follower. */
    backend: () => Backend;
    log: Log;
    paths: RunnerPaths;
    /** The stored version (`readClaudeCliVersion`). */
    stored?: string;
    /** Whether a turn runs in the shared container. */
    turnRunning(): boolean;
  }) {
    this.#backend = deps.backend;
    this.#log = deps.log;
    this.#paths = deps.paths;
    this.#turnRunning = deps.turnRunning;
    this.wanted = deps.stored;
  }

  error() {
    return this.#backend().image?.error();
  }

  onChange(listener: () => void) {
    this.#listeners.push(listener);
  }

  #notify() {
    for (const listener of this.#listeners) listener();
  }

  async follow(version: string) {
    if (!exactVersion.test(version)) {
      this.#log('warn', 'runner.claude_cli_invalid', { version });
      return;
    }
    const image = this.#backend().image;
    if (version !== this.wanted) {
      this.#log('info', 'runner.claude_cli_wanted', {
        version,
        ...(this.wanted && { previous: this.wanted }),
      });
      this.wanted = version;
      await writeClaudeCliVersion(this.#paths, version);
      // A new version message builds a version whose build failed again.
      image?.retry();
    }
    // Nothing is built when the image of this version exists.
    await image?.prepare();
    await this.settle();
  }

  /** Called when a background build ended, built or failed. */
  imageSettled() {
    void this.settle()
      .catch((error: unknown) =>
        this.#log('error', 'runner.claude_cli_switch_failed', {
          detail: errorDetail(error),
        }),
      )
      .finally(() => this.#notify());
  }

  async settle(retry = false) {
    const image = this.#backend().image;
    if (!image) return;
    if (retry && image.error()) {
      image.retry();
      await image.prepare();
    }
    if (!image.switchPending() || this.#turnRunning()) return;
    await this.#backend().ensure();
    this.#log('info', 'runner.claude_cli_switched', {
      ...(this.wanted && { version: this.wanted }),
    });
    this.#notify();
  }
}
