import type { RunnerMessage } from '@tsugimori/core/runner-protocol';

import { randomUUID } from 'node:crypto';
import {
  access,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, join, relative } from 'node:path';

import { run } from './backends.ts';
import { errorDetail } from './redact.ts';

type Slot = 'a' | 'b';
export type RunnerUpdateReport = Extract<
  RunnerMessage,
  { type: 'runner.update' }
>;

/** The switch record of a remote runner between the switch and its first `welcome`. */
interface SwitchRecord {
  /** Why the new revision was rolled back; reported by the old one. */
  error?: string;
  from: Slot;
  fromSha: string;
  /** When the new revision first started; the health window counts from here. */
  startedAt?: number;
  to: Slot;
  toSha: string;
}

export interface UpdaterDeps {
  /** The installation's `app` directory, when the runner runs from one. */
  app: string | undefined;
  /** Builds a revision in a slot; replaced in tests. */
  build?(slot: string, sha: string): Promise<void>;
  healthMs?: number;
  /** The gateway-host runner runs from the gateway's own `app/current`. */
  local: boolean;
  log(level: 'error' | 'info' | 'warn', event: string, fields: object): void;
  now?: () => number;
  sha: string;
  /** Ends the runner process with this status (75 restarts it). */
  stop(code: number): void;
}

export const runnerUpdateHealthMs = 2 * 60_000;

/** The slot directory holding `codeDir` (`<slot>/packages/runner/<src|dist>`). */
async function slotOf(codeDir: string) {
  return dirname(dirname(dirname(await realpath(codeDir))));
}

/**
 * The installation `app` directory when `codeDir` (the runner's code) lies in
 * `app/slots/<a|b>` next to `app/repo.git` and `app/current`.
 */
export async function installedApp(codeDir: string) {
  try {
    const slot = await slotOf(codeDir);
    const slots = dirname(slot);
    if (basename(slots) !== 'slots' || !/^[ab]$/u.test(basename(slot))) return;
    const app = dirname(slots);
    await access(join(app, 'repo.git'));
    await access(join(app, 'current'));
    return app;
  } catch {
    return undefined;
  }
}

/**
 * What the runner's container mounts for the helpers in `codeDir`: the
 * installation's `app/slots`, the same for both slots, so switching slots in
 * an update does not change the container's mounts; else `codeDir` itself.
 */
export async function codeMount(codeDir: string) {
  const app = await installedApp(codeDir);
  return app ? join(app, 'slots') : codeDir;
}

/** A path in the runner's slot as `app/current/…`, so a service follows switches. */
export async function stablePath(path: string, codeDir: string) {
  const app = await installedApp(codeDir);
  if (!app) return path;
  const slot = await slotOf(codeDir);
  const real = await realpath(path).catch(() => path);
  return real.startsWith(slot + '/')
    ? join(app, 'current', relative(slot, real))
    : path;
}

async function git(args: string[], cwd?: string) {
  const result = await run('git', args, { cwd, timeoutMs: 10 * 60_000 });
  if (result.code !== 0)
    throw new Error(
      `git ${args[0]} failed: ${(result.stderr || result.stdout).trim().slice(-3000)}`,
    );
  return result.stdout.trim();
}

async function revisionOf(dir: string) {
  return git(['-C', dir, 'rev-parse', 'HEAD']).catch(() => '');
}

async function activate(app: string, slot: Slot) {
  const pointer = join(app, `.current-${randomUUID()}`);
  try {
    await symlink(join('slots', slot), pointer);
    await rename(pointer, join(app, 'current'));
  } finally {
    await rm(pointer, { force: true });
  }
}

/** Fetches `sha` into the shared repository and builds and checks it in `slot` like the launcher. */
async function buildSlot(app: string, slot: string, sha: string) {
  await git([
    '--git-dir',
    join(app, 'repo.git'),
    'fetch',
    '--no-tags',
    'origin',
    sha,
  ]);
  await git(['-C', slot, 'checkout', '--detach', '--force', sha]);
  await git(['-C', slot, 'clean', '-ffdx']);
  for (const args of [
    ['pnpm', 'install', '--frozen-lockfile'],
    ['pnpm', '-s', 'build'],
    ['pnpm', '-s', 'check'],
  ]) {
    const result = await run('corepack', args, {
      cwd: slot,
      env: { ...process.env, CI: '1' },
      timeoutMs: 30 * 60_000,
    });
    if (result.code !== 0)
      throw new Error(
        `${args.slice(0, 2).join(' ')} failed:\n${`${result.stdout}\n${result.stderr}`.trim().slice(-3000)}`,
      );
  }
}

/**
 * Self-update of the runner (§16). On the gateway host the runner exits with
 * 75 once `app/current` holds the gateway's revision, and systemd restarts it
 * from there. A runner installed with `install.sh --runner` builds the
 * revision in its spare slot, switches, and exits with 75; when the new
 * revision does not reach `welcome` within two minutes it switches back,
 * and the old revision reports the failure to the gateway.
 */
export class RunnerUpdater {
  readonly #deps: UpdaterDeps;
  #record: SwitchRecord | undefined;
  #timer: NodeJS.Timeout | undefined;

  constructor(deps: UpdaterDeps) {
    this.#deps = deps;
  }

  get #file() {
    return join(this.#deps.app!, 'runner-switch.json');
  }

  #now() {
    return (this.#deps.now ?? Date.now)();
  }

  async #write(record: SwitchRecord) {
    await writeFile(`${this.#file}.tmp`, JSON.stringify(record), {
      mode: 0o600,
    });
    await rename(`${this.#file}.tmp`, this.#file);
  }

  async #failed(sha: string) {
    return access(join(this.#deps.app!, 'failed', sha)).then(
      () => true,
      () => false,
    );
  }

  /**
   * Picks up a switch in progress when the runner starts. True means the new
   * revision has already missed its health window and was switched back:
   * exit with 75 at once.
   */
  async start(): Promise<boolean> {
    const { app, local, sha } = this.#deps;
    if (!app || local) return false;
    let record: SwitchRecord;
    try {
      record = JSON.parse(await readFile(this.#file, 'utf8')) as SwitchRecord;
    } catch {
      return false;
    }
    if (record.error !== undefined && sha === record.fromSha) {
      this.#record = record;
      return false;
    }
    if (sha !== record.toSha || record.error !== undefined) {
      await rm(this.#file, { force: true });
      return false;
    }
    const health = this.#deps.healthMs ?? runnerUpdateHealthMs;
    const startedAt = record.startedAt ?? this.#now();
    this.#record = { ...record, startedAt };
    await this.#write(this.#record);
    const reason = 'it did not reach the gateway within 2 minutes';
    const left = startedAt + health - this.#now();
    if (left <= 0) {
      await this.#rollback(reason);
      return true;
    }
    this.#timer = setTimeout(
      () => void this.#rollback(reason).then(() => this.#deps.stop(75)),
      left,
    );
    return false;
  }

  async #rollback(reason: string) {
    const record = this.#record;
    if (!record) return;
    this.#deps.log('error', 'runner.update_rolled_back', {
      fromSha: record.fromSha,
      toSha: record.toSha,
      reason,
    });
    try {
      await mkdir(join(this.#deps.app!, 'failed'), { recursive: true });
      await writeFile(join(this.#deps.app!, 'failed', record.toSha), reason);
      await this.#write({ ...record, error: reason });
      await activate(this.#deps.app!, record.from);
    } catch (error) {
      this.#deps.log('error', 'runner.rollback_failed', {
        detail: errorDetail(error),
      });
    }
  }

  /** After a `welcome`: the result of a switch to report, once. */
  async welcomed(): Promise<RunnerUpdateReport | undefined> {
    const record = this.#record;
    if (!record) return;
    clearTimeout(this.#timer);
    this.#record = undefined;
    await rm(this.#file, { force: true });
    return {
      type: 'runner.update',
      fromSha: record.fromSha,
      toSha: record.toSha,
      ok: record.error === undefined,
      ...(record.error !== undefined && { error: record.error }),
    };
  }

  /**
   * Handles `welcome.update`; `exit` means the runner should exit with 75
   * now, `report` is a failure to send to the gateway.
   */
  async update({
    sha: target,
  }: {
    sha: string;
  }): Promise<{ exit: boolean; report?: RunnerUpdateReport }> {
    const { app, local, sha } = this.#deps;
    if (!app) {
      this.#deps.log('warn', 'runner.update_unavailable', {
        sha: target,
        detail: 'The runner does not run from an installation with slots',
      });
      return { exit: false };
    }
    if (local) {
      const current = await revisionOf(join(app, 'current'));
      if (current === target && current !== sha) return { exit: true };
      this.#deps.log('warn', 'runner.update_unavailable', {
        sha: target,
        current,
        detail: 'app/current does not hold the gateway revision',
      });
      return { exit: false };
    }
    if (await this.#failed(target)) {
      this.#deps.log('warn', 'runner.update_skipped', {
        sha: target,
        detail: 'This revision failed before',
      });
      return { exit: false };
    }
    const from = basename(await realpath(join(app, 'current'))) as Slot;
    const to: Slot = from === 'a' ? 'b' : 'a';
    const slot = join(app, 'slots', to);
    this.#deps.log('info', 'runner.update_building', { sha: target, slot: to });
    try {
      await (this.#deps.build ?? ((dir, rev) => buildSlot(app, dir, rev)))(
        slot,
        target,
      );
      await this.#write({ from, to, fromSha: sha, toSha: target });
      await activate(app, to);
      this.#deps.log('info', 'runner.update_switched', { sha: target });
      return { exit: true };
    } catch (error) {
      const detail = errorDetail(error);
      this.#deps.log('error', 'runner.update_failed', { sha: target, detail });
      await mkdir(join(app, 'failed'), { recursive: true });
      await writeFile(join(app, 'failed', target), detail.slice(-3000));
      return {
        exit: false,
        report: {
          type: 'runner.update',
          fromSha: sha,
          toSha: target,
          ok: false,
          error: detail.slice(-3000),
        },
      };
    }
  }
}
