import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { activeAgentHome, stageAgentHome } from '../src/login-home.ts';

test(
  'the next login preserves a running setup and removes its profile after it exits',
  { timeout: 10_000 },
  async (t) => {
    const base = await mkdtemp(join(tmpdir(), 'tsugimori-login-'));
    t.after(() => rm(base, { recursive: true, force: true }));
    const active = join(base, '.login-profile-legacy');
    await mkdir(active);
    await writeFile(join(active, 'auth.json'), 'fake active credentials');
    await writeFile(join(base, '.login-active'), '.login-profile-legacy\n');

    const child = spawn(
      process.execPath,
      [
        '--input-type=module',
        '--eval',
        `
      const { stageAgentHome } = await import(process.argv[1]);
      const { writeFile } = await import('node:fs/promises');
      const { join } = await import('node:path');
      const stage = await stageAgentHome(process.argv[2], { credentialFiles: ['auth.json'] });
      await writeFile(join(stage.home, 'auth.json'), 'fake candidate credentials');
      let rollback;
      process.on('message', async (action) => {
        if (action === 'activate') {
          rollback = await stage.activate(async () => {});
          process.send('activated');
        } else {
          await rollback();
          process.disconnect();
        }
      });
      process.send(stage.home);
    `,
        new URL('../src/login-home.ts', import.meta.url).href,
        base,
      ],
      { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] },
    );
    t.after(() => child.kill());
    const [candidate] = (await once(child, 'message')) as [string];
    const options = { credentialFiles: ['auth.json'] };
    await assert.rejects(
      stageAgentHome(base, options),
      /setup is already running/,
    );
    assert.equal(
      await readFile(join(candidate, 'auth.json'), 'utf8'),
      'fake candidate credentials',
    );

    const activated = once(child, 'message');
    child.send('activate');
    assert.equal((await activated)[0], 'activated');
    assert.equal(activeAgentHome(base), candidate);
    await assert.rejects(
      stageAgentHome(base, options),
      /setup is already running/,
    );
    assert.equal(
      await readFile(join(active, 'auth.json'), 'utf8'),
      'fake active credentials',
    );

    const exited = once(child, 'exit');
    child.send('rollback');
    assert.deepEqual(await exited, [0, null]);
    const stage = await stageAgentHome(base, options);
    await assert.rejects(stat(candidate), { code: 'ENOENT' });
    assert.equal(activeAgentHome(base), active);
    assert.equal(
      await readFile(join(active, 'auth.json'), 'utf8'),
      'fake active credentials',
    );
    await stage.dispose(false);
  },
);
