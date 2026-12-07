import type { TraceSpan } from '@tsugimori/storage';

import { ToolFailure } from '@tsugimori/plugin-sdk';
import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import { ParallelWrites } from '../src/parallel-writes.ts';

const chat = { adapterId: 'fake-main', chatId: 'room' };

async function setup(t: TestContext) {
  const workdir = await realpath(
    await mkdtemp(join(tmpdir(), 'tsugimori-writes-')),
  );
  t.after(() => rm(workdir, { recursive: true, force: true }));
  await mkdir(join(workdir, 'rules'));
  await writeFile(join(workdir, 'rules', 'style.md'), 'v1');
  const records: { attrs: TraceSpan['attrs']; name: string }[] = [];
  let now = 0;
  const writes = new ParallelWrites({
    log: () => {},
    now: () => ++now,
    redact: (text) => text,
    trace: { record: (name, attrs = {}) => void records.push({ name, attrs }) },
  });
  return { records, workdir, writes };
}

test('a guarded write fails when another task changed the file since this task read it', async (t) => {
  const { records, workdir, writes } = await setup(t);
  const rule = join(workdir, 'rules', 'style.md');
  writes.start('a', chat, Promise.resolve(workdir), []);
  writes.start('b', chat, Promise.resolve(workdir), ['a']);

  await writes.check('b', rule);
  await writeFile(rule, 'v2 by b');
  await writes.saw('b', rule);
  // b may keep writing its own version.
  await writes.check('b', rule);

  await assert.rejects(writes.check('a', rule), (error) => {
    assert.ok(error instanceof ToolFailure);
    assert.match(error.message, /rules\/style\.md was changed by another task/);
    return true;
  });
  assert.deepEqual(records.at(-1), {
    name: 'task.write_conflict',
    attrs: { ...chat, taskId: 'a', path: join('rules', 'style.md') },
  });
  // After the failure the current version counts as read.
  await writes.check('a', rule);
  // Files outside the chat directory are not tracked.
  await writes.check('a', join(tmpdir(), 'elsewhere.md'));
});

test('the baseline is the version before another task writes, even if this task started earlier', async (t) => {
  const { workdir, writes } = await setup(t);
  const rule = join(workdir, 'rules', 'style.md');
  writes.start('a', chat, Promise.resolve(workdir), []);
  // b starts and writes at once, before a hashed anything.
  writes.start('b', chat, Promise.resolve(workdir), ['a']);
  await writes.check('b', rule);
  await writeFile(rule, 'v2 by b');
  await writes.saw('b', rule);
  await assert.rejects(writes.check('a', rule), ToolFailure);
});

test('reading a file again before writing it refreshes the baseline', async (t) => {
  const { records, workdir, writes } = await setup(t);
  const rule = join(workdir, 'rules', 'style.md');
  writes.start('a', chat, Promise.resolve(workdir), []);
  writes.start('b', chat, Promise.resolve(workdir), ['a']);
  await writes.check('b', rule);
  await writeFile(rule, 'v2 by b');
  await writes.saw('b', rule);
  await writes.saw('a', rule);
  await writes.check('a', rule);
  assert.deepEqual(records, []);
});

test('a read reported through a symlinked path refreshes the baseline', async (t) => {
  const { records, workdir, writes } = await setup(t);
  const rule = join(workdir, 'rules', 'style.md');
  const link = join(workdir, 'linked');
  await symlink(join(workdir, 'rules'), link);
  writes.start('a', chat, Promise.resolve(workdir), []);
  writes.start('b', chat, Promise.resolve(workdir), ['a']);
  await writes.check('b', rule);
  await writeFile(rule, 'v2 by b');
  await writes.saw('b', rule);
  // An agent's own Read tool reports the path it was given.
  await writes.saw('a', join(link, 'style.md'));
  await writes.check('a', rule);
  // Reads of missing files or by untracked tasks are ignored.
  await writes.saw('a', join(workdir, 'rules', 'missing.md'));
  await writes.saw('gone', rule);
  assert.deepEqual(records, []);
});

test('an uncompared write still keeps the earlier version for other tasks', async (t) => {
  const { workdir, writes } = await setup(t);
  const notes = join(workdir, 'memory', 'chat.md');
  await mkdir(join(workdir, 'memory'));
  await writeFile(notes, '- one');
  writes.start('a', chat, Promise.resolve(workdir), []);
  writes.start('b', chat, Promise.resolve(workdir), ['a']);
  // b's plain save: not compared for b itself.
  await writes.check('b', notes, false);
  await writeFile(notes, '- one\n- two');
  await writes.saw('b', notes);
  await assert.rejects(writes.check('a', notes), ToolFailure);
});

test('agent files changed by two parallel tasks are recorded as overlaps', async (t) => {
  const { records, workdir, writes } = await setup(t);
  await writeFile(join(workdir, 'notes.txt'), 'start');
  writes.start('a', chat, Promise.resolve(workdir), []);
  writes.start('b', chat, Promise.resolve(workdir), ['a']);
  await new Promise((resolve) => setTimeout(resolve, 20));
  await writeFile(join(workdir, 'notes.txt'), 'changed by a and b, longer');
  await writeFile(join(workdir, 'rules', 'style.md'), 'guarded, not compared');
  assert.deepEqual(await writes.finish('a'), []);
  // Written after task a ended, so it cannot overlap with it.
  await writeFile(join(workdir, 'only-b.txt'), 'b');
  // The later task's result lists the overlap.
  assert.deepEqual(await writes.finish('b'), [
    { otherTaskId: 'a', count: 1, paths: ['notes.txt'] },
  ]);
  assert.deepEqual(await writes.finish('b'), []);
  const overlaps = records.filter(({ name }) => name === 'task.file_overlap');
  assert.deepEqual(overlaps, [
    {
      name: 'task.file_overlap',
      attrs: {
        ...chat,
        taskId: 'b',
        otherTaskId: 'a',
        count: 1,
        paths: 'notes.txt',
      },
    },
  ]);
});

test('a task that ran alone is not compared', async (t) => {
  const { records, workdir, writes } = await setup(t);
  writes.start('a', chat, Promise.resolve(workdir), []);
  await writeFile(join(workdir, 'notes.txt'), 'a');
  await writes.finish('a');
  writes.start('b', chat, Promise.resolve(workdir), []);
  await writeFile(join(workdir, 'notes.txt'), 'b');
  await writes.finish('b');
  assert.deepEqual(records, []);
});
