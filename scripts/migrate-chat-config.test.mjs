import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(
  new URL('./migrate-chat-config.mjs', import.meta.url),
);

function migrate(workspace) {
  return spawnSync(process.execPath, [script, workspace], { encoding: 'utf8' });
}

test('migration moves legacy chat files and can be rerun', async (t) => {
  const workspace = await mkdtemp(
    join(tmpdir(), 'tsugimori-config-migration-'),
  );
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const first = join(workspace, 'chats', 'telegram%3Amain', 'first');
  const second = join(workspace, 'chats', 'line', 'second');
  const empty = join(workspace, 'chats', 'line', 'empty');
  for (const directory of [first, second, empty])
    await mkdir(directory, { recursive: true });
  await writeFile(join(workspace, 'permissions.json'), 'global');
  await writeFile(join(first, 'agents.json'), '{"model":"old"}\n');
  await writeFile(join(first, 'permissions.json'), '{"grants":[]}\n');
  await writeFile(join(second, 'agents.json'), '{}\n');
  await writeFile(join(first, 'notes.txt'), 'content');

  const moved = migrate(workspace);
  assert.equal(moved.status, 0, moved.stderr);
  assert.deepEqual((await readdir(first)).sort(), ['.config', 'notes.txt']);
  assert.deepEqual(await readdir(second), ['.config']);
  assert.deepEqual(await readdir(empty), []);
  assert.equal(
    await readFile(join(first, '.config', 'agents.json'), 'utf8'),
    '{"model":"old"}\n',
  );
  assert.equal(
    await readFile(join(first, '.config', 'permissions.json'), 'utf8'),
    '{"grants":[]}\n',
  );
  assert.equal(
    await readFile(join(second, '.config', 'agents.json'), 'utf8'),
    '{}\n',
  );
  assert.equal(
    await readFile(join(workspace, 'permissions.json'), 'utf8'),
    'global',
  );
  const again = migrate(workspace);
  assert.equal(again.status, 0, again.stderr);
  assert.equal(again.stdout, '');
});

test('migration preserves conflicting files and refuses a symlinked config directory', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'tsugimori-config-conflict-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const workdir = join(workspace, 'chats', 'line', 'chat');
  const config = join(workdir, '.config');
  const legacy = join(workdir, 'permissions.json');
  const migrated = join(config, 'permissions.json');
  await mkdir(config, { recursive: true });
  await writeFile(legacy, 'old');
  await writeFile(migrated, 'new');
  const conflict = migrate(workspace);
  assert.equal(conflict.status, 1);
  assert.match(conflict.stderr, /File already exists/);
  assert.equal(await readFile(legacy, 'utf8'), 'old');
  assert.equal(await readFile(migrated, 'utf8'), 'new');

  await rm(config, { recursive: true });
  await symlink(workspace, config);
  const linked = migrate(workspace);
  assert.equal(linked.status, 1);
  assert.match(linked.stderr, /Expected a local directory/);
  assert.equal(await readFile(legacy, 'utf8'), 'old');
  await assert.rejects(readFile(join(workspace, 'permissions.json')), {
    code: 'ENOENT',
  });
});
