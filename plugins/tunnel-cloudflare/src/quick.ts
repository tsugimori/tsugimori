import type { ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';

import { IngressProviderError } from '@tsugimori/plugin-sdk';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

type Child = ChildProcessByStdio<Writable | null, Readable, Readable>;
const worker = fileURLToPath(
  new URL(
    import.meta.url.endsWith('.ts') ? './quick-worker.ts' : './quick-worker.js',
    import.meta.url,
  ),
);

export async function openQuickTunnel(listen: string, signal: AbortSignal) {
  const temporary = await mkdtemp(join(tmpdir(), 'tsugimori-quick-'));
  const closed = new AbortController();
  const ended = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<string>();
  let child: Child | undefined;
  let closing: Promise<void> | undefined;
  async function cleanup() {
    if (child && !closed.signal.aborted) {
      child.kill('SIGTERM');
      const kill = setTimeout(() => child?.kill('SIGKILL'), 1_000).unref();
      await ended.promise;
      clearTimeout(kill);
    }
    await rm(temporary, { recursive: true, force: true });
  }
  const close = () => (closing ??= cleanup());
  const opening = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
  const failed = (message: string) =>
    new IngressProviderError('quick_tunnel', message);
  const abort = () =>
    ready.reject(failed('Quick Tunnel startup timed out or was cancelled.'));
  try {
    opening.throwIfAborted();
    opening.addEventListener('abort', abort, { once: true });
    child = spawn(
      process.execPath,
      [worker, 'cloudflared', 'tunnel', '--url', 'http://' + listen],
      {
        env: {
          PATH: process.env.PATH,
          LANG: 'C.UTF-8',
          HOME: temporary,
          XDG_CONFIG_HOME: temporary,
        },
        cwd: temporary,
        stdio: 'pipe',
      },
    );
    child.once('error', () =>
      ready.reject(failed('Could not start cloudflared for the Quick Tunnel.')),
    );
    child.once('close', () => {
      ended.resolve();
      closed.abort();
      ready.reject(
        failed('cloudflared stopped before publishing a Quick Tunnel URL.'),
      );
      void close().catch(() => {});
    });
    for (const stream of [child.stdout, child.stderr]) {
      let buffer = '';
      stream.setEncoding('utf8').on('data', (text: string) => {
        buffer = (buffer + text).slice(-8192);
        const url = /https:\/\/[a-z0-9-]+\.trycloudflare\.com(?=[\s|])/i.exec(
          buffer,
        )?.[0];
        if (url) ready.resolve(url);
      });
    }
    const url = await ready.promise;
    opening.throwIfAborted();
    closed.signal.throwIfAborted();
    return { url, close, closed: closed.signal };
  } catch (error) {
    await close();
    throw error;
  } finally {
    opening.removeEventListener('abort', abort);
  }
}
