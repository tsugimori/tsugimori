import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'tsugimori-bootloader-'));
  const app = join(root, 'alternate-app');
  const workspace = join(root, 'alternate-workspace');
  const current = join(app, 'current');
  const switchFile = join(app, 'switch.json');
  const bootloader = join(root, 'bootloader.mjs');
  const script = (slot: 'a' | 'b') =>
    join(app, 'slots', slot, 'packages/launcher/dist/main.js');
  for (const slot of ['a', 'b'] as const) {
    await mkdir(join(script(slot), '..'), { recursive: true });
    await writeFile(script(slot), 'process.exitCode = 0;');
  }
  await copyFile(new URL('../bootloader.mjs', import.meta.url), bootloader);
  await symlink('slots/a', current);
  t.after(() => rm(root, { recursive: true, force: true }));
  return {
    app,
    current,
    root,
    workspace,
    switchFile,
    write: (slot: 'a' | 'b', source: string) => writeFile(script(slot), source),
    async switching(deadline = Date.now() + 5_000) {
      await rm(current);
      await symlink('slots/b', current);
      await writeFile(
        switchFile,
        JSON.stringify({ from: 'a', to: 'b', phase: 'switching', deadline }),
      );
    },
    run() {
      const child = spawn(
        process.execPath,
        [
          bootloader,
          '--app',
          app,
          '--workspace',
          workspace,
          '--branch',
          'release',
        ],
        {
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8').on('data', (text: string) => {
        stdout += text;
      });
      child.stderr.setEncoding('utf8').on('data', (text: string) => {
        stderr += text;
      });
      t.after(() => {
        if (child.exitCode === null) child.kill('SIGINT');
      });
      const done = new Promise<{
        code: number | null;
        stderr: string;
        stdout: string;
      }>((resolve) => {
        child.once('close', (code) => resolve({ code, stdout, stderr }));
      });
      return { child, done };
    },
  };
}

test(
  'bootloader follows a new current after exit 75 and supplies launcher flags',
  { timeout: 5_000 },
  async (t) => {
    const f = await fixture(t);
    await f.write(
      'a',
      `
    const fs = require('node:fs');
    fs.symlinkSync('slots/b', ${JSON.stringify(f.current + '.new')});
    fs.renameSync(${JSON.stringify(f.current + '.new')}, ${JSON.stringify(f.current)});
    process.exitCode = 75;
  `,
    );
    await f.write('b', 'console.log(JSON.stringify(process.argv.slice(2)));');
    const result = await f.run().done;
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), [
      '--app',
      f.app,
      '--workspace',
      f.workspace,
      '--root',
      f.root,
      '--branch',
      'release',
    ]);
    assert.equal(await readlink(f.current), 'slots/b');
  },
);

test(
  'bootloader rolls back when the new launcher crashes',
  { timeout: 5_000 },
  async (t) => {
    const f = await fixture(t);
    await f.switching();
    await f.write('b', 'process.exitCode = 19;');
    assert.equal((await f.run().done).code, 0);
    assert.equal(await readlink(f.current), 'slots/a');
    const state = JSON.parse(await readFile(f.switchFile, 'utf8'));
    assert.equal(state.phase, 'rolling_back');
    assert.equal(state.reason, 'launcher exited with 19');
  },
);

test(
  'bootloader propagates a crash outside a switch',
  { timeout: 5_000 },
  async (t) => {
    const f = await fixture(t);
    await f.write('a', 'process.exitCode = 43;');
    assert.equal((await f.run().done).code, 43);
    assert.equal(await readlink(f.current), 'slots/a');
  },
);

test(
  'bootloader terminates an overdue launcher and rolls back',
  { timeout: 5_000 },
  async (t) => {
    const f = await fixture(t);
    // The old launcher starts the switch right before it exits, as the real
    // one does, so the deadline window covers only the new launcher's startup
    // and not the bootloader's. A SIGTERM that lands before the new launcher
    // installs its handler kills it without printing anything.
    await f.write(
      'a',
      `
    const fs = require('node:fs');
    if (!fs.existsSync(${JSON.stringify(f.switchFile)})) {
      fs.writeFileSync(
        ${JSON.stringify(f.switchFile)},
        JSON.stringify({ from: 'a', to: 'b', phase: 'switching', deadline: Date.now() + 1_000 }),
      );
      fs.symlinkSync('slots/b', ${JSON.stringify(f.current + '.new')});
      fs.renameSync(${JSON.stringify(f.current + '.new')}, ${JSON.stringify(f.current)});
      process.exitCode = 75;
    }
  `,
    );
    await f.write(
      'b',
      `
    process.on('SIGTERM', () => {
      console.log('terminated');
      process.exit(0);
    });
    setInterval(() => {}, 1_000);
  `,
    );
    const result = await f.run().done;
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /terminated/);
    assert.equal(await readlink(f.current), 'slots/a');
    assert.match(
      await readFile(f.switchFile, 'utf8'),
      /"phase":"rolling_back".*deadline/,
    );
  },
);

test(
  'bootloader forwards service signals and waits for the launcher',
  { timeout: 5_000 },
  async (t) => {
    const f = await fixture(t);
    const ready = join(f.root, 'ready');
    await f.write(
      'a',
      `
    process.on('SIGINT', () => {
      setTimeout(() => {
        console.log('received SIGINT');
        process.exit(11);
      }, 50);
    });
    require('node:fs').writeFileSync(${JSON.stringify(ready)}, '');
    setInterval(() => {}, 1_000);
  `,
    );
    const { child, done } = f.run();
    for (;;) {
      if (
        await readFile(ready).then(
          () => true,
          () => false,
        )
      )
        break;
      await delay(10);
    }
    child.kill('SIGINT');
    const result = await done;
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /received SIGINT/);
  },
);

test(
  'bootloader rejects a current symlink outside the two slots',
  { timeout: 5_000 },
  async (t) => {
    const f = await fixture(t);
    await rm(f.current);
    await symlink(f.root, f.current);
    const result = await f.run().done;
    assert.equal(result.code, 1);
    assert.match(result.stderr, /must point to slots\/a or slots\/b/);
  },
);
