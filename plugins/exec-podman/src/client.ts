import { spawn, spawnSync } from 'node:child_process';

const maxOutput = 1024 * 1024;
const logTail = 16 * 1024;

export class PodmanClient {
  #manager?: string;

  args(args: readonly string[]) {
    this.#manager ??=
      spawnSync('systemctl', ['--user', 'show-environment'], {
        stdio: 'ignore',
        timeout: 1500,
      }).status === 0
        ? 'systemd'
        : 'cgroupfs';
    return ['--remote=false', '--cgroup-manager=' + this.#manager, ...args];
  }

  spawn(args: readonly string[]) {
    return spawn('podman', this.args(args), { stdio: 'pipe' });
  }

  async run(
    args: readonly string[],
    options: {
      signal?: AbortSignal;
      stdin?: string | Uint8Array;
      tail?: boolean;
    } = {},
  ) {
    const { signal, tail } = options;
    signal?.throwIfAborted();
    const child = this.spawn(args);
    const result = Promise.withResolvers<number | null>();
    let stdout: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    let stderr: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    let size = 0;
    const abort = () => child.kill('SIGKILL');
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    child.once('error', result.reject);
    child.once('close', result.resolve);

    // A tail run keeps the end of standard output and up to 1 MiB of
    // standard error, which holds the reason for a failure.
    function collect(previous: Buffer, chunk: Buffer, limit = logTail) {
      size += chunk.length;
      if (tail) return Buffer.concat([previous, chunk]).subarray(-limit);
      if (size <= maxOutput) return Buffer.concat([previous, chunk]);
      abort();
      return previous;
    }
    child.stdout.on('data', (chunk: Buffer) => {
      stdout = collect(stdout, chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = collect(stderr, chunk, maxOutput);
    });
    child.stdin.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EPIPE') abort();
    });
    child.stdin.end(options.stdin);
    try {
      const exitCode = await result.promise;
      signal?.throwIfAborted();
      if (!tail && size > maxOutput)
        throw new Error('Podman output exceeded 1 MiB');
      return { exitCode, stdout, stderr: stderr.toString('utf8') };
    } finally {
      signal?.removeEventListener('abort', abort);
    }
  }
}
