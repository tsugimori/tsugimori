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

test('existing sessions take the time of the chat’s last finished turn of the same agent', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'tsugimori-store-session-time-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const path = join(temp, 'store.db');
  const migrations = fileURLToPath(new URL('../drizzle/', import.meta.url));
  const legacyMigrations = join(temp, 'drizzle');
  await mkdir(legacyMigrations);
  for (const folder of (await readdir(migrations)).sort()) {
    if (folder.endsWith('_session_updated_at')) break;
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
      INSERT INTO chats (adapter_id, chat_id, kind, session_agent_id, session_model)
        VALUES ('a', 'busy', 'group', 'claude', 'm'), ('a', 'quiet', 'group', 'claude', 'm');
      INSERT INTO agent_sessions (adapter_id, chat_id, agent_id, model, session_id, through_seq, seen_after)
        VALUES ('a', 'busy', 'claude', 'm', 's1', 1, '[]'), ('a', 'quiet', 'claude', 'm', 's2', 1, '[]');
      INSERT INTO tasks (adapter_id, chat_id, id, source_message_id, status, created_at, finished_at, agent_id)
        VALUES ('a', 'busy', 't1', 'm1', 'completed', 1, 100, 'claude'),
               ('a', 'busy', 't2', 'm2', 'completed', 2, 300, 'claude'),
               ('a', 'busy', 't3', 'm3', 'completed', 3, 900, 'codex'),
               ('a', 'quiet', 't4', 'm4', 'completed', 4, 900, 'codex');
    `);
  } finally {
    legacy.close();
  }
  const store = new SqliteStore(path);
  try {
    assert.equal(
      store.getSession({ adapterId: 'a', chatId: 'busy' }, 'claude')?.updatedAt,
      300,
    );
    assert.equal(
      store.getSession({ adapterId: 'a', chatId: 'quiet' }, 'claude')
        ?.updatedAt,
      null,
    );
  } finally {
    store.close();
  }
});
