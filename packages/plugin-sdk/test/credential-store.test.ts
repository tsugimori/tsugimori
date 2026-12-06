import type { TestContext } from 'node:test';

import assert from 'node:assert/strict';
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { credentialDirectory } from '../src/credential-store.ts';
import { credentialStore } from '../src/index.ts';

async function fixture(t: TestContext, layout: 'inside' | 'outside') {
  const root = await mkdtemp(join(tmpdir(), 'tsugimori-store-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'workspace');
  await mkdir(workspace);
  const home = join(layout === 'inside' ? workspace : root, 'home');
  const filename = 'private.json';
  const store = credentialStore(workspace, home, {
    filename,
    validate(value) {
      if (typeof value !== 'string') throw new Error('Expected a string');
      return value;
    },
  });
  return { home, path: join(home, filename), root, store, workspace };
}

for (const layout of ['inside', 'outside'] as const) {
  test(`credential activation preserves the old inode and cleans up after rollback or commit (${layout} home)`, async (t) => {
    const { home, path, store } = await fixture(t, layout);
    const live = await store.save('first');
    assert.ok(live);
    assert.equal((await stat(home)).mode & 0o777, 0o700);
    assert.equal((await stat(path)).mode & 0o777, 0o600);

    const denied = store.stage('declined');
    await assert.rejects(
      denied.activate(async () => {
        throw new Error('declined');
      }),
      /declined/,
    );
    await denied.dispose(false);
    assert.equal((await store.readVersion())?.version, live);

    const pending = store.stage('second');
    const rollback = await pending.activate(async () => {});
    const selected = await store.readVersion();
    assert.ok(selected && selected.version !== live);
    assert.ok(selected.value === 'second');
    // A receiver can rotate the replacement before its startup check fails.
    const rotated = await store.save('rotated', undefined, selected.version);
    assert.ok(rotated);
    await store.clear(selected.version);
    assert.equal((await store.readVersion())?.version, rotated);
    assert.equal(
      await store.save('stale', undefined, selected.version),
      undefined,
    );
    await rollback();
    await pending.dispose(false);
    assert.equal((await store.readVersion())?.version, live);

    const committed = store.stage('committed');
    await committed.activate(async () => {});
    await committed.dispose(true);
    assert.deepEqual(await readdir(home), ['private.json']);
    assert.ok((await store.read()) === 'committed');
  });

  test(`credential reads reject links, exposed permissions and oversized files (${layout} home)`, async (t) => {
    const { path, store, workspace } = await fixture(t, layout);
    const saved = await store.save('private');
    assert.ok(saved);
    await chmod(path, 0o644);
    await assert.rejects(store.read(), /Could not read/);
    await store.clear(saved);
    const other = join(workspace, 'outside.json');
    await writeFile(other, JSON.stringify('private'), { mode: 0o600 });
    await symlink(other, path);
    await assert.rejects(store.read(), /Could not read/);
    await rm(path);
    await writeFile(path, JSON.stringify('x'.repeat(64_000)), { mode: 0o600 });
    await assert.rejects(store.read(), /Could not read/);
  });
}

test('outside credential homes use the resolved parent and reject exposed directories', async (t) => {
  const { home, root, workspace } = await fixture(t, 'outside');
  const parentAlias = join(workspace, 'internal-alias');
  await symlink(root, parentAlias);
  // The outside spelling can use a symlink in the parent path.
  const outsideAlias = join(root, 'alias');
  await symlink(root, outsideAlias);
  const directory = credentialDirectory(workspace, join(outsideAlias, 'home'));
  assert.equal(await directory(true), join(await realpath(root), 'home'));
  assert.equal((await stat(home)).mode & 0o777, 0o700);
  await chmod(home, 0o750);
  await assert.rejects(directory(false), /Unsafe credential directory/);
  await assert.rejects(directory(true), /Unsafe credential directory/);
  assert.equal((await stat(home)).mode & 0o777, 0o750);
  await assert.rejects(
    credentialDirectory(workspace, join(parentAlias, 'home'))(true),
    /Invalid credential directory/,
  );
});

test('credential homes reject final symlinks, outside aliases into the workspace, and chat paths', async (t) => {
  const { home, root, workspace } = await fixture(t, 'outside');
  const finalLink = join(root, 'linked-home');
  const workspaceAlias = join(root, 'linked-workspace');
  await mkdir(home, { mode: 0o700 });
  await symlink(home, finalLink);
  await symlink(workspace, workspaceAlias);
  await assert.rejects(
    credentialDirectory(workspace, finalLink)(true),
    /Invalid credential directory/,
  );
  await assert.rejects(
    credentialDirectory(workspace, join(workspaceAlias, 'home'))(true),
    /resolves into the workspace/,
  );
  for (const path of [
    workspace,
    join(workspace, 'chats'),
    join(workspace, 'chats', 'chat', 'home'),
  ]) {
    assert.throws(
      () => credentialDirectory(workspace, path),
      /workspace root and chats directory/,
    );
  }
  assert.deepEqual(await readdir(workspace), []);
});

test('credential errors keep the file system cause but not the file content', async (t) => {
  const { path, store } = await fixture(t, 'inside');
  const saved = await store.save('private');
  assert.ok(saved);
  await chmod(path, 0o644);
  const unsafe = await store.read().then(
    () => assert.fail('expected a rejection'),
    (error: unknown) => error as Error,
  );
  assert.match(String((unsafe.cause as Error).message), /Unsafe/);
  await chmod(path, 0o600);
  await writeFile(path, '{"token": "secret-value"', { mode: 0o600 });
  const invalid = await store.read().then(
    () => assert.fail('expected a rejection'),
    (error: unknown) => error as Error,
  );
  assert.doesNotMatch(
    JSON.stringify([invalid.message, String(invalid.cause)]),
    /secret-value/,
  );
});
