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

const migrations: readonly [
  name: string,
  run: (tx: Database, now: number) => void,
][] = [['platform-guidance-refs', platformGuidanceRefs]];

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
