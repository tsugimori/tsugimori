import type {
  GatewayMessage,
  RunnerExecResult,
} from '@tsugimori/core/runner-protocol';

import {
  parseRunnerExecTarget,
  redactPrivateKeys,
  runnerExecLimits,
} from '@tsugimori/core/runner-protocol';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';

import type { Backend } from './backends.ts';

import { shellQuote } from './backends.ts';

export type ExecRequest = Extract<GatewayMessage, { type: 'runner.exec' }>;

/** A failure the gateway gets as an `error` with this code. */
function execError(code: string, message: string) {
  return Object.assign(new Error(message), { code });
}

/**
 * How long ssh gets after TERM before it gets KILL. The runner stops a run
 * at its deadline itself; `timeout` in the script ends it this much later
 * too, so ssh never outlives a runner that died meanwhile by much.
 */
export const execGraceMs = 2_000;

/**
 * The shell script of a direct run. ssh uses the runner's key and
 * `known_hosts` from `sshCommand` (the lead's `GIT_SSH_COMMAND`), never asks
 * (`BatchMode`), opens no terminal (`-T`, input from `/dev/null`), and gets
 * the destination and the remote command after `--`, each as one quoted
 * argument. The script records its process ID (`timeout`'s, which passes
 * TERM on to ssh) in `pidFile`, so the runner can stop it where it runs.
 */
export function execScript({
  command,
  destination,
  pidFile,
  port,
  sshCommand,
  timeoutMs,
}: {
  command: string;
  destination: string;
  pidFile: string;
  port?: number;
  sshCommand: string;
  timeoutMs: number;
}) {
  const grace = Math.ceil(execGraceMs / 1000);
  const seconds = Math.max(1, Math.ceil(timeoutMs / 1000)) + grace;
  return [
    `echo $$ > ${shellQuote(pidFile)}`,
    [
      'exec timeout -k',
      String(grace),
      String(seconds),
      sshCommand,
      '-o BatchMode=yes -T',
      ...(port === undefined ? [] : ['-p', String(port)]),
      '--',
      shellQuote(destination),
      shellQuote(command),
      '< /dev/null',
    ].join(' '),
  ].join('\n');
}

/** Keeps the first `limit` bytes of a stream and counts all of them. */
class Head {
  readonly #chunks: Buffer[] = [];
  #kept = 0;
  readonly limit: number;
  bytes = 0;

  constructor(limit: number) {
    this.limit = limit;
  }

  push(chunk: Buffer) {
    this.bytes += chunk.length;
    const room = this.limit - this.#kept;
    if (room <= 0) return;
    const part = chunk.length > room ? chunk.subarray(0, room) : chunk;
    this.#chunks.push(part);
    this.#kept += part.length;
  }

  get truncated() {
    return this.bytes > this.limit;
  }

  /** The kept bytes as text, without a character cut in half at the end. */
  text() {
    const text = new TextDecoder().decode(Buffer.concat(this.#chunks));
    return this.truncated ? text.replace(/�+$/u, '') : text;
  }
}

export interface ExecDeps {
  backend: Backend;
  /** Variables for every job: `runner.env` and the stored Claude secrets. */
  env(): Promise<Record<string, string>>;
  /** The shortest time limit a run gets; `directRunMinTimeoutMs` unless given. */
  minTimeoutMs?: number;
  /** Where the scripts write their process ID: a directory jobs can write. */
  pidDir: string;
  /** The runner's secret redaction; private key blocks are removed after it. */
  redact(text: string): string;
  /** The lead's ssh command: `GIT_SSH_COMMAND` of its git environment. */
  sshCommand(): string;
}

/**
 * Direct runs (`runner.exec`): ssh to another host with the work key in the
 * same environment as a query job, without a lead and outside the lead job
 * slots. At most `runnerExecLimits.concurrent` run at once; one more is
 * refused at once with `exec_busy`.
 */
/** The shortest time limit a direct run gets unless `ExecDeps.minTimeoutMs` says otherwise. */
export const directRunMinTimeoutMs = 1_000;

export class DirectRuns {
  readonly #deps: ExecDeps;
  readonly #running = new Map<string, (reason: string) => void>();

  constructor(deps: ExecDeps) {
    this.#deps = deps;
  }

  get size() {
    return this.#running.size;
  }

  /**
   * Stops every run, which then fails with `runner_stopping` and `reason`;
   * returns their request IDs.
   */
  abortAll(reason: string) {
    const ids = [...this.#running.keys()];
    for (const abort of [...this.#running.values()]) abort(reason);
    return ids;
  }

  async run(request: ExecRequest): Promise<RunnerExecResult> {
    const target = parseRunnerExecTarget(
      request.port === undefined
        ? request.destination
        : `${request.destination}:${request.port}`,
    );
    if ('error' in target)
      throw execError(
        'bad_host',
        `${request.destination} is not user@host or user@host:port`,
      );
    if (!request.command.trim())
      throw execError('bad_command', 'The command is empty');
    if (this.#running.size >= runnerExecLimits.concurrent)
      throw execError(
        'exec_busy',
        `${runnerExecLimits.concurrent} direct runs are already running on this runner`,
      );
    const timeoutMs = Math.min(
      Math.max(
        this.#deps.minTimeoutMs ?? directRunMinTimeoutMs,
        request.timeoutMs,
      ),
      runnerExecLimits.maxTimeoutMs,
    );
    const { backend, redact } = this.#deps;
    const pidFile = join(this.#deps.pidDir, `exec-${randomUUID()}.pid`);
    const stopped = Promise.withResolvers<string>();
    this.#running.set(request.requestId, stopped.resolve);
    try {
      const script = execScript({
        command: request.command,
        destination: target.destination,
        ...(target.port !== undefined && { port: target.port }),
        pidFile,
        sshCommand: this.#deps.sshCommand(),
        timeoutMs,
      });
      const child = await backend.interactive(script, {
        env: await this.#deps.env(),
      });
      child.stdin.on('error', () => {});
      child.stdin.end();
      const stdout = new Head(runnerExecLimits.outputBytes);
      const stderr = new Head(runnerExecLimits.outputBytes);
      child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
      child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
      const exited = new Promise<number>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', (code, signal) =>
          resolve(code ?? (signal ? 128 : 1)),
        );
      });
      exited.catch(() => {});
      // Stops the script where it runs: in a container, killing the local
      // client alone would leave ssh running.
      const kill = async () => {
        await backend
          .exec(
            `pid=$(cat ${shellQuote(pidFile)} 2>/dev/null) && kill -TERM "$pid" 2>/dev/null; true`,
            { timeoutMs: 10_000 },
          )
          .catch(() => {});
        setTimeout(() => child.kill('SIGKILL'), execGraceMs).unref();
      };
      let timer: NodeJS.Timeout | undefined;
      const deadline = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), timeoutMs);
      });
      const first = await Promise.race([
        exited.then((code) => ({ code })),
        deadline,
        stopped.promise.then((reason) => ({ stopped: reason })),
      ]);
      clearTimeout(timer);
      if (typeof first === 'object' && 'stopped' in first) {
        await kill();
        throw execError(
          'runner_stopping',
          `The runner stopped the direct run: ${first.stopped}`,
        );
      }
      const timedOut = first === 'timeout';
      if (timedOut) await kill();
      const exitCode = timedOut ? await exited : first.code;
      return {
        exitCode,
        timedOut,
        stdout: redactPrivateKeys(redact(stdout.text())),
        stdoutBytes: stdout.bytes,
        stdoutTruncated: stdout.truncated,
        stderr: redactPrivateKeys(redact(stderr.text())),
        stderrBytes: stderr.bytes,
        stderrTruncated: stderr.truncated,
      };
    } finally {
      this.#running.delete(request.requestId);
      await rm(pidFile, { force: true }).catch(() => {});
    }
  }
}
