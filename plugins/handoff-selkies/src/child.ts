import { untilAborted } from '@tsugimori/plugin-sdk';
import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';

import type { ProcessRegistry } from './processes.ts';

import { stopGroup } from './processes.ts';

export async function withChild(
  command: [string, ...string[]],
  env: NodeJS.ProcessEnv,
  ready: { fd: 2 | 3; text: string; timeoutMs: number },
  registry: ProcessRegistry,
  signal: AbortSignal,
  run: (active: AbortSignal) => Promise<void>,
) {
  signal.throwIfAborted();
  const child = spawn(command[0], command.slice(1), {
    detached: true,
    env,
    stdio: [
      'ignore',
      'ignore',
      ready.fd === 2 ? 'pipe' : 'ignore',
      ready.fd === 3 ? 'pipe' : 'ignore',
    ],
  });
  const exited = new AbortController();
  const done = Promise.withResolvers<void>();
  // The abort reason records why the child stopped, without its output.
  const exit = (reason: Error) => {
    exited.abort(reason);
    done.resolve();
  };
  child.once('error', exit);
  child.once('exit', (code, exitSignal) =>
    exit(new Error(`${command[0]} exited (${code ?? exitSignal})`)),
  );
  const active = AbortSignal.any([signal, exited.signal]);
  const started = Promise.withResolvers<void>();
  let buffer = '';
  const output = child.stdio[ready.fd];
  const inspect = (chunk: Buffer) => {
    buffer += chunk.toString();
    if (buffer.includes(ready.text)) {
      started.resolve();
      output?.removeListener('data', inspect);
    } else
      buffer = buffer.slice(Math.max(0, buffer.length - ready.text.length + 1));
  };
  try {
    // Recorded so the next gateway can stop the group if this one exits without this finally.
    if (child.pid !== undefined) registry.add(child.pid, command);
    if (!(output instanceof Readable))
      throw new Error('Child readiness pipe is missing');
    // Inspect the readiness marker without forwarding any child output.
    output.on('data', inspect);
    output.on('error', () => exited.abort());
    output.resume();
    await untilAborted(
      AbortSignal.any([active, AbortSignal.timeout(ready.timeoutMs)]),
      () => started.promise,
    );
    active.throwIfAborted();
    await run(active);
    active.throwIfAborted();
  } finally {
    if (child.pid !== undefined) {
      await stopGroup(child.pid);
      await done.promise;
      registry.remove(child.pid);
    }
    output?.destroy();
  }
}
