import type { TestContext } from 'node:test';

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import type { GatewayExit } from '../src/gateway.ts';

import { exitReason, Gateway } from '../src/gateway.ts';

async function startGateway(
  t: TestContext,
  script: string,
  stopGraceMs: number,
) {
  const slot = await mkdtemp(join(tmpdir(), 'tsugimori-gateway-'));
  t.after(() => rm(slot, { recursive: true, force: true }));
  const cli = join(slot, 'packages/cli/dist/index.js');
  await mkdir(join(slot, 'packages/cli/dist'), { recursive: true });
  await writeFile(join(slot, 'package.json'), '{"type":"module"}');
  // The fixture reports readiness once its handlers are installed.
  await writeFile(
    cli,
    script + "\nprocess.send({ type: 'stderr', text: 'up' });",
  );
  const ready = Promise.withResolvers<void>();
  const gateway = new Gateway(
    slot,
    join(slot, 'ws'),
    { sha: 'a'.repeat(40), bootloaderOutdated: false },
    {
      bootCheck: async () => undefined,
      check: async () => ({ status: 'up_to_date' }),
      scheduleChecks: async () => undefined,
    } as never,
    stopGraceMs,
  );
  const exits: GatewayExit[] = [];
  gateway.onExit = (exit) => exits.push(exit);
  const running = gateway.start();
  running.child.once('message', () => ready.resolve());
  await ready.promise;
  return { exits, gateway, running };
}

test('a planned stop reports the exit code, the stop time and no SIGKILL', async (t) => {
  const { exits, gateway, running } = await startGateway(
    t,
    "process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000);",
    5_000,
  );
  await gateway.shutdown();
  assert.equal(exits.length, 1);
  const [exit] = exits;
  assert.equal(exit!.pid, running.child.pid);
  assert.equal(exit!.code, 0);
  assert.equal(exit!.signal, null);
  assert.equal(exit!.planned, true);
  assert.equal(exit!.killed, false);
  assert.ok(exit!.stopMs! >= 0 && exit!.stopMs! < 5_000);
  assert.equal(exitReason(exit!), 'gateway exited with 0');
});

test('a gateway that ignores SIGTERM is killed and the exit says so', async (t) => {
  const { exits, gateway } = await startGateway(
    t,
    "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);",
    200,
  );
  await gateway.shutdown();
  const [exit] = exits;
  assert.equal(exit!.signal, 'SIGKILL');
  assert.equal(exit!.planned, true);
  assert.equal(exit!.killed, true);
  assert.ok(exit!.stopMs! >= 200);
});

test('an unplanned exit is reported without a stop time', async (t) => {
  const { exits, running } = await startGateway(
    t,
    "process.on('message', (m) => { if (m.type === 'exit') process.exit(3); }); setInterval(() => {}, 1000);",
    5_000,
  );
  running.child.send({ type: 'exit' });
  const exit = await running.exited;
  assert.deepEqual(exits, [exit]);
  assert.equal(exit.code, 3);
  assert.equal(exit.planned, false);
  assert.equal(exit.killed, false);
  assert.equal(exit.stopMs, undefined);
});
