import type { TestContext } from 'node:test';

import { untilAborted } from '@tsugimori/plugin-sdk';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { withChild } from '../src/child.ts';
import { ProcessRegistry } from '../src/processes.ts';

const never = new Promise<void>(() => {});

function longLived(ignoreTerm: boolean): [string, ...string[]] {
  return [
    process.execPath,
    '-e',
    (ignoreTerm ? "process.on('SIGTERM', () => {});" : '') +
      "process.stderr.write('ready\\n'); setInterval(() => {}, 1000);",
  ];
}

async function fixture(t: TestContext) {
  const runtimeDir = await mkdtemp(join(tmpdir(), 'tsugimori-processes-'));
  const warnings: { event: string; reason: string }[] = [];
  const errors: { error: unknown; event: string }[] = [];
  const log = {
    logError: (event: string, error: unknown) => errors.push({ event, error }),
    warn: (event: string, reason: string) => warnings.push({ event, reason }),
  };
  const pids: number[] = [];
  t.after(async () => {
    for (const pid of pids) {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {}
    }
    await rm(runtimeDir, { recursive: true, force: true });
  });
  const record = () =>
    readFile(join(runtimeDir, 'processes.json'), 'utf8').then(
      (text) => JSON.parse(text) as { command: string[]; pid: number }[],
      () => [],
    );
  /** Starts a child through the plugin's helper and keeps it running, as a gateway that never reaches its finally. */
  async function crashed(command: [string, ...string[]]) {
    const registry = new ProcessRegistry(runtimeDir, log);
    const running = Promise.withResolvers<void>();
    const work = withChild(
      command,
      { PATH: process.env.PATH },
      { fd: 2, text: 'ready\n', timeoutMs: 5_000 },
      registry,
      new AbortController().signal,
      (active) => {
        running.resolve();
        return untilAborted(active, () => never);
      },
    );
    // The helper's finally runs only once the leftover is stopped from outside.
    const settled = work.then(
      () => undefined,
      (error: unknown) => error,
    );
    await running.promise;
    const entry = (await record()).at(-1);
    assert.ok(entry);
    pids.push(entry.pid);
    return { pid: entry.pid, settled };
  }
  return { crashed, errors, log, pids, record, runtimeDir, warnings };
}

test('a normally stopped child leaves no process record', async (t) => {
  const f = await fixture(t);
  const registry = new ProcessRegistry(f.runtimeDir, f.log);
  const stop = new AbortController();
  let recorded: { pid: number }[] = [];
  await withChild(
    longLived(false),
    { PATH: process.env.PATH },
    { fd: 2, text: 'ready\n', timeoutMs: 5_000 },
    registry,
    stop.signal,
    async () => {
      recorded = await f.record();
      stop.abort();
    },
  ).catch(() => {});
  assert.equal(recorded.length, 1);
  assert.deepEqual(await f.record(), []);
});

test(
  'the next start stops a group left by a gateway that never ran its finally',
  { timeout: 10_000 },
  async (t) => {
    const f = await fixture(t);
    const polite = await f.crashed(longLived(false));
    const stubborn = await f.crashed(longLived(true));
    assert.deepEqual(
      (await f.record()).map(({ pid }) => pid),
      [polite.pid, stubborn.pid],
    );

    await new ProcessRegistry(f.runtimeDir, f.log, 300).stopLeftovers();

    // The orphaned helper calls now see their child exit and finish, which also reaps it.
    for (const { pid, settled } of [polite, stubborn]) {
      assert.match(String(await settled), /exited/u);
      assert.throws(() => process.kill(-pid, 0), { code: 'ESRCH' });
    }
    const stopped = f.warnings.filter(
      ({ event }) => event === 'selkies.leftover_stopped',
    );
    assert.equal(stopped.length, 2);
    assert.match(stopped[0]!.reason, new RegExp(`pid ${polite.pid}, command`));
    assert.match(stopped[0]!.reason, /with SIGTERM: it is still running/u);
    assert.ok(stopped[0]!.reason.includes(JSON.stringify(longLived(false))));
    assert.match(stopped[1]!.reason, /with SIGKILL after SIGTERM/u);
    assert.deepEqual(f.errors, []);
    assert.deepEqual(await f.record(), []);
  },
);

test('a record whose process ID now belongs to another process is not stopped', async (t) => {
  const f = await fixture(t);
  const other = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
  await once(other, 'spawn');
  f.pids.push(other.pid!);
  await writeFile(
    join(f.runtimeDir, 'processes.json'),
    JSON.stringify([
      {
        pid: other.pid,
        command: ['sleep', '30'],
        bootId: (
          await readFile('/proc/sys/kernel/random/boot_id', 'utf8')
        ).trim(),
        startTime: '1',
      },
      {
        pid: other.pid,
        command: ['Xvfb', ':99'],
        bootId: 'another boot',
        startTime: '1',
      },
    ]),
  );
  await new ProcessRegistry(f.runtimeDir, f.log).stopLeftovers();
  process.kill(other.pid!, 0);
  assert.deepEqual(
    f.warnings.map(({ event, reason }) => [event, reason.split(': ')[1]]),
    [
      [
        'selkies.leftover_gone',
        'its process ID now belongs to another process.',
      ],
      ['selkies.leftover_gone', 'the host restarted since.'],
    ],
  );
  assert.deepEqual(await f.record(), []);
});
