import type { TaskRefs } from '@tsugimori/plugin-sdk';
import type { NodeSQLiteDatabase } from 'drizzle-orm/node-sqlite';

import { sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';

import { decodeRecord, encodeRecord } from './record-codec.ts';

type Database = Pick<NodeSQLiteDatabase, 'all' | 'get' | 'run'>;

// Earlier releases recorded platform guidance as named core blocks. The texts
// are copied here so records keep showing what the agent received. Each text is
// stored once in context_blobs, and records reference it by hash.
const platformGuidance: Record<string, string> = {
  'teams-mentions':
    'To tag (mention) someone on Teams, write a Markdown link to teams://user?id= followed by the sender id from their message, for example [Ann](teams://user?id=8:live:ann). This link is the only way to tag; plain @Name text and <at> tags do not notify anyone. Tag people only when they need to see the message.',
  'telegram-tables-bullets':
    'Telegram shows Markdown tables as bullet lists; prefer short lists or sections over tables.',
  'telegram-tables-rich':
    'Telegram renders Markdown tables natively; keep tables to 20 columns or fewer.',
};

function platformGuidanceRefs(tx: Database, now: number) {
  const saved = new Set<string>();
  const blob = (text: string) => {
    const hash = createHash('sha256').update(text).digest('hex');
    if (!saved.has(hash))
      tx.run(sql`INSERT INTO context_blobs (sha256, content, created_at)
        VALUES (${hash}, ${encodeRecord(text)}, ${now}) ON CONFLICT DO NOTHING`);
    saved.add(hash);
    return hash;
  };
  for (const row of tx.all<{ refs: string | Uint8Array; taskId: string }>(
    sql`SELECT task_id AS taskId, refs FROM task_records`,
  )) {
    const refs = decodeRecord<TaskRefs>(row.refs);
    let changed = false;
    refs.order = refs.order.map((entry) => {
      const name = (entry as { name?: string }).name;
      const text =
        entry.kind === 'system' && name ? platformGuidance[name] : undefined;
      if (text === undefined) return entry;
      changed = true;
      return { kind: 'platform', sha256: blob(text) };
    });
    if (!changed) continue;
    const encoded = encodeRecord(refs);
    const before =
      typeof row.refs === 'string'
        ? Buffer.byteLength(row.refs)
        : row.refs.byteLength;
    tx.run(sql`UPDATE task_records
      SET refs = ${encoded}, bytes = bytes - ${before} + ${Buffer.byteLength(encoded)}
      WHERE task_id = ${row.taskId}`);
  }
}

// Earlier releases stored a chat's agent defaults at the top level of its
// settings, with the agent as `agentId`. They now sit under `agent`, with the
// agent as `id`, like the chat's `.config/settings.json`.
function nestedChatSettings(tx: Database) {
  for (const row of tx.all<{
    adapterId: string;
    chatId: string;
    settings: string;
  }>(
    sql`SELECT adapter_id AS adapterId, chat_id AS chatId, settings FROM chat_workspace_settings`,
  )) {
    const flat = JSON.parse(row.settings) as Record<string, unknown>;
    if ('agent' in flat || 'tasks' in flat) continue;
    const agent = Object.fromEntries([
      ...(
        [
          ['agentId', 'id'],
          ['model', 'model'],
          ['thinking', 'thinking'],
        ] as const
      ).flatMap(([from, to]) =>
        typeof flat[from] === 'string' ? [[to, flat[from]]] : [],
      ),
      ...(typeof flat.fast === 'boolean' ? [['fast', flat.fast]] : []),
    ]);
    const settings = JSON.stringify(Object.keys(agent).length ? { agent } : {});
    tx.run(sql`UPDATE chat_workspace_settings SET settings = ${settings}
      WHERE adapter_id = ${row.adapterId} AND chat_id = ${row.chatId}`);
  }
}

// Earlier runners reported no login state for their gh and glab; a stored
// runner without one shows its tools as not logged in until it reconnects.
function runnerLoggedInTools(tx: Database) {
  for (const row of tx.all<{ capabilities: string; id: string }>(
    sql`SELECT id, capabilities FROM runners WHERE capabilities IS NOT NULL`,
  )) {
    const capabilities = JSON.parse(row.capabilities) as Record<
      string,
      unknown
    > | null;
    if (!capabilities || 'loggedInTools' in capabilities) continue;
    const updated = JSON.stringify({ ...capabilities, loggedInTools: [] });
    tx.run(
      sql`UPDATE runners SET capabilities = ${updated} WHERE id = ${row.id}`,
    );
  }
}

const migrations: readonly [
  name: string,
  run: (tx: Database, now: number) => void,
][] = [
  ['platform-guidance-refs', platformGuidanceRefs],
  ['nested-chat-settings', nestedChatSettings],
  ['runner-logged-in-tools', runnerLoggedInTools],
];

/** Run each data conversion once, recording it in data_migrations. */
export function runDataMigrations(tx: Database, now = Date.now()) {
  for (const [name, run] of migrations) {
    if (tx.get(sql`SELECT 1 FROM data_migrations WHERE name = ${name}`))
      continue;
    run(tx, now);
    tx.run(
      sql`INSERT INTO data_migrations (name, applied_at) VALUES (${name}, ${now})`,
    );
  }
}
