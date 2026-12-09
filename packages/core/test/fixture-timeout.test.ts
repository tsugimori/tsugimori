import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const fixtures = new URL('fixtures/gateway.ts', import.meta.url).href;

/**
 * A gateway test that times out while it waits with `until` and while a task
 * is still running. Its test process must still end and report the failure,
 * or one timed-out test keeps the whole suite waiting.
 */
const timingOut = `
import { test } from 'node:test';
import { fixture, inbound, until } from ${JSON.stringify(fixtures)};

test('waits for something that never happens', { timeout: 500 }, async (t) => {
  const f = await fixture(t, async function* (request) {
    await new Promise((resolve) =>
      request.signal.addEventListener('abort', resolve, { once: true }),
    );
    request.signal.throwIfAborted();
    yield { type: 'text.final', text: 'late' };
  });
  await f.platform.emit(inbound('busy', 'busy'));
  await until(t, () => false);
});
`;

test(
  'a gateway test that times out in until still ends its process',
  { timeout: 60_000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'tsugimori-timeout-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const file = join(directory, 'timing-out.test.ts');
    await writeFile(file, timingOut);
    // Without the parent's test context, the child runs its own tests.
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const child = spawn(process.execPath, [file], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    t.after(() => child.kill('SIGKILL'));
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
    // Generous for a loaded host; a leaked timer keeps the process forever.
    const limit = AbortSignal.timeout(45_000);
    const code = await new Promise<null | number>((resolve, reject) => {
      child.once('exit', resolve);
      limit.addEventListener(
        'abort',
        () => reject(new Error(`the test process did not end:\n${output}`)),
        { once: true },
      );
    });
    assert.equal(code, 1, output);
    assert.match(output, /test timed out after 500ms/);
  },
);
