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
