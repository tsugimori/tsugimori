import type { TaskExecution } from '@tsugimori/plugin-sdk';

import { drizzle } from 'drizzle-orm/node-sqlite';
import { migrate } from 'drizzle-orm/node-sqlite/migrator';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { SqliteStore } from '../src/index.ts';

test('existing tasks have no turn and existing approvals no summary; new ones keep them', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'tsugimori-store-task-turns-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const path = join(temp, 'store.db');
  const migrations = fileURLToPath(new URL('../drizzle/', import.meta.url));
  const legacyMigrations = join(temp, 'drizzle');
  await mkdir(legacyMigrations);
  for (const folder of (await readdir(migrations)).sort()) {
    if (folder.endsWith('_task_turns_approval_summary')) break;
    await symlink(
      join(migrations, folder),
      join(legacyMigrations, folder),
      'dir',
    );
  }
  const legacy = new DatabaseSync(path);
  try {
    migrate(drizzle({ client: legacy }), {
      migrationsFolder: legacyMigrations,
    });
    legacy.exec(`
      INSERT INTO tasks (adapter_id, chat_id, id, source_message_id, status, created_at, finished_at, agent_id)
        VALUES ('a', 'c', 'old', 'm1', 'completed', 1, 2, 'agent');
      INSERT INTO approvals (adapter_id, chat_id, id, task_id, action, resource, requester, status)
        VALUES ('a', 'c', 'old', 'old', 'exec.run', '{"type":"global"}', 'u', 'pending');
    `);
  } finally {
    legacy.close();
  }
  const store = new SqliteStore(path);
  try {
    assert.equal(store.taskTurn('old'), undefined);
    assert.equal(store.getApproval('old')?.summary, null);
    store.createTask({
      adapterId: 'a',
      chatId: 'c',
      id: 'new',
      sourceMessageId: 'm2',
      status: 'completed',
      createdAt: 3,
      startedAt: 3,
      finishedAt: 4,
      agentId: 'agent',
      model: 'model',
    });
    store.saveTaskExecution('new', {
      agent: null,
      input: [],
      output: null,
      refs: {
        tsugimori: { commit: 'unknown' },
        history: {},
        session: { mode: 'new', sessionId: 'session' },
        order: [],
      },
      outcome: { kind: 'delivered' },
      timing: {
        queuedMs: 0,
        contextMs: 0,
        agentMs: 0,
        toolsMs: 0,
        deliveryMs: 0,
        totalMs: 0,
      },
      supplements: [],
    });
    assert.equal(store.taskTurn('new'), 1);
    store.createApproval({
      ...store.getApproval('old')!,
      id: 'new',
      taskId: 'new',
      summary: 'Run the nightly backup',
    });
    assert.equal(store.getApproval('new')?.summary, 'Run the nightly backup');
  } finally {
    store.close();
  }
});

test('a resumed session without a recorded turn counts the chat’s earlier tasks of that session once', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'tsugimori-store-turn-count-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const path = join(temp, 'store.db');
  let at = 0;
  const run = (
    store: SqliteStore,
    id: string,
    session: TaskExecution['refs']['session'],
    chatId = 'c',
  ) => {
    at += 10;
    store.createTask({
      adapterId: 'a',
      chatId,
      id,
      sourceMessageId: 'm-' + id,
      status: 'completed',
      createdAt: at,
      startedAt: at,
      finishedAt: at + 1,
      agentId: 'agent',
      model: 'model',
    });
    store.saveTaskExecution(id, {
      agent: null,
      input: [],
      output: null,
      refs: {
        tsugimori: { commit: 'unknown' },
        history: {},
        session,
        order: [],
      },
      outcome: { kind: 'delivered' },
      timing: {
        queuedMs: 0,
        contextMs: 0,
        agentMs: 0,
        toolsMs: 0,
        deliveryMs: 0,
        totalMs: 0,
      },
      supplements: [],
    });
    return store.taskTurn(id);
  };
  const resumed = (sessionId: string) =>
    ({ mode: 'resumed', sessionId, previousSessionId: sessionId }) as const;
  // Three tasks of a session, recorded before turn numbers existed.
  const before = new SqliteStore(path);
  try {
    for (const id of ['old-1', 'old-2', 'old-3']) run(before, id, resumed('s'));
  } finally {
    before.close();
  }
  const raw = new DatabaseSync(path);
  try {
    raw.exec('DELETE FROM task_turns');
  } finally {
    raw.close();
  }
  const store = new SqliteStore(path);
  try {
    run(store, 'side', { mode: 'ephemeral' });
    run(store, 'elsewhere', resumed('s'), 'other-chat');
    assert.equal(run(store, 'next', resumed('s')), 4);
    assert.equal(run(store, 'after', resumed('s')), 5);
    assert.equal(store.taskTurn('old-1'), undefined);
    // A resumed session with no earlier task of it in the chat stays unknown.
    assert.equal(run(store, 'unknown', resumed('gone')), undefined);
  } finally {
    store.close();
  }
});
