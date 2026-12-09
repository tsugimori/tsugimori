import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

/** A detached process group started by this plugin, identified across gateway restarts. */
export interface ProcessRecord {
  bootId: string;
  command: string[];
  pid: number;
  startTime: string;
}

export interface ProcessLog {
  logError(event: string, error: unknown): void;
  warn(event: string, reason: string): void;
}

function errorCode(error: unknown) {
  return error instanceof Error && 'code' in error ? error.code : undefined;
}

export function signalGroup(pid: number, signal: NodeJS.Signals | 0) {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    if (errorCode(error) !== 'ESRCH') throw error;
    return false;
  }
}

/** Sends SIGTERM to the group, then SIGKILL after the grace period; reports whether SIGKILL was needed. */
export async function stopGroup(pid: number, graceMs = 750) {
  if (!signalGroup(pid, 'SIGTERM')) return false;
  const deadline = performance.now() + graceMs;
  while (signalGroup(pid, 0)) {
    if (performance.now() >= deadline) {
      signalGroup(pid, 'SIGKILL');
      return true;
    }
    await delay(25);
  }
  return false;
}

function readProc(path: string) {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ESRCH') return;
    throw error;
  }
}

function bootId() {
  return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
}

/** The start time in clock ticks since boot (field 22 of /proc/<pid>/stat); it never changes, even across exec. */
function startTime(pid: number) {
  const stat = readProc(`/proc/${pid}/stat`);
  // The command name in parentheses may contain spaces; fields follow the last ')'.
  return stat?.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
}

function commandLine(pid: number) {
  return readProc(`/proc/${pid}/cmdline`)?.split('\0').slice(0, -1);
}

/**
 * Whether the running argv is the recorded command. A script started through
 * a shebang runs as `interpreter [options] script args…`, so the program may be
 * preceded by the interpreter; its arguments always end the argv.
 */
function sameCommand(running: string[], command: string[]) {
  const [program, ...args] = command;
  const start = running.length - args.length - 1;
  return (
    start >= 0 &&
    basename(running[start]!) === basename(program!) &&
    args.every((arg, index) => running[start + 1 + index] === arg)
  );
}

function isRecord(value: unknown): value is ProcessRecord {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return (
    Number.isSafeInteger(record.pid) &&
    (record.pid as number) > 1 &&
    typeof record.bootId === 'string' &&
    typeof record.startTime === 'string' &&
    Array.isArray(record.command) &&
    record.command.length > 0 &&
    record.command.every((part) => typeof part === 'string')
  );
}

/**
 * Records the process groups this plugin starts, so a gateway that starts
 * after one that exited without its normal stop can stop the groups left behind.
 */
/** How long a leftover process group gets to exit after SIGTERM before SIGKILL. */
export const defaultLeftoverGraceMs = 2_000;

export class ProcessRegistry {
  readonly #path: string;
  readonly #log: ProcessLog;
  readonly #leftoverGraceMs: number;

  /** `leftoverGraceMs` is how long a leftover group gets to exit after SIGTERM before SIGKILL. */
  constructor(
    runtimeDir: string,
    log: ProcessLog,
    leftoverGraceMs = defaultLeftoverGraceMs,
  ) {
    this.#path = join(runtimeDir, 'processes.json');
    this.#log = log;
    this.#leftoverGraceMs = leftoverGraceMs;
  }

  #read(): ProcessRecord[] {
    const text = readProc(this.#path);
    if (text === undefined) return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      this.#log.logError(
        'selkies.process_record_invalid',
        new Error(`Ignoring unreadable process record ${this.#path}`, {
          cause: error,
        }),
      );
      return [];
    }
    return Array.isArray(parsed) ? parsed.filter(isRecord) : [];
  }

  #write(records: ProcessRecord[]) {
    if (!records.length) {
      rmSync(this.#path, { force: true });
      return;
    }
    const temporary = `${this.#path}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify(records), { mode: 0o600 });
    renameSync(temporary, this.#path);
  }

  /** Records a group right after spawn; its start time is fixed at fork. */
  add(pid: number, command: string[]) {
    const time = startTime(pid);
    if (time === undefined) return;
    const records = this.#read().filter((record) => record.pid !== pid);
    records.push({ pid, command, bootId: bootId(), startTime: time });
    this.#write(records);
  }

  /** Forgets a group after it was stopped normally. */
  remove(pid: number) {
    const records = this.#read();
    const rest = records.filter((record) => record.pid !== pid);
    if (rest.length !== records.length) this.#write(rest);
  }

  /** Stops every recorded group that is still running the recorded command, then clears the record. */
  async stopLeftovers() {
    const records = this.#read();
    if (!records.length) return;
    const boot = bootId();
    for (const record of records) {
      const { pid, command } = record;
      const detail = `pid ${pid}, command ${JSON.stringify(command)}`;
      try {
        const reason = this.#leftover(record, boot);
        if (typeof reason !== 'string') {
          this.#log.warn(
            'selkies.leftover_gone',
            `A recorded process is no longer running (${detail}): ${reason.gone}.`,
          );
          continue;
        }
        const killed = await stopGroup(pid, this.#leftoverGraceMs);
        this.#log.warn(
          'selkies.leftover_stopped',
          `Stopped a process group left by an earlier gateway (${detail}) with ${killed ? 'SIGKILL after SIGTERM' : 'SIGTERM'}: ${reason}.`,
        );
      } catch (error) {
        this.#log.logError(
          'selkies.leftover_stop_failed',
          new Error(`Could not stop a leftover process group (${detail})`, {
            cause: error,
          }),
        );
      }
    }
    this.#write([]);
  }

  #leftover(
    { pid, command, bootId: recordedBoot, startTime: recorded }: ProcessRecord,
    boot: string,
  ): string | { gone: string } {
    if (recordedBoot !== boot) return { gone: 'the host restarted since' };
    const time = startTime(pid);
    if (time === undefined) {
      // A process ID stays reserved while a group still uses it, so the group is ours.
      if (signalGroup(pid, 0))
        return 'its leader exited but the group is still running';
      return { gone: 'it exited' };
    }
    if (time !== recorded)
      return { gone: 'its process ID now belongs to another process' };
    const running = commandLine(pid);
    if (!running || !sameCommand(running, command))
      return {
        gone: `it now runs another command ${JSON.stringify(running ?? [])}`,
      };
    return 'it is still running the recorded command';
  }
}
