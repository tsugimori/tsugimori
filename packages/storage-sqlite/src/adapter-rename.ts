import type { DatabaseSync } from 'node:sqlite';

import { adapterIdRewriter, agentIdRewriter } from '@tsugimori/storage';

// Original content and records of what happened keep their text.
const untouched: Record<string, readonly string[]> = {
  approvals: ['failure_reason', 'migrated_prompt'],
  bot_notices: ['text'],
  chat_summaries: ['text'],
  chat_summary_versions: ['text'],
  context_blobs: ['content'],
  indexed_stickers: ['description'],
  jobs: ['label', 'output'],
  message_edits: ['text'],
  messages: ['raw', 'raw_z', 'text'],
  schedules: ['failure_reason'],
  sticker_descriptions: ['description'],
  task_events: ['data'],
  task_records: [
    'agent',
    'input',
    'refs',
    'output',
    'outcome',
    'timing',
    'supplements',
  ],
  ticket_artifacts: ['body', 'title'],
  ticket_events: ['text'],
  ticket_plan: ['text'],
  ticket_questions: ['answer', 'proposal', 'text'],
  tickets: ['title'],
  tool_calls: ['args', 'result'],
};

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

interface Rename {
  /** The instance category of setup runs whose key and draft name the ID. */
  category: 'agent' | 'platform';
  /** Columns that hold exactly one ID. */
  column: RegExp;
  rewrite: {
    id(value: string): string;
    json(value: unknown): unknown;
    needles: readonly string[];
    text(value: string): string;
  };
}

/** Rewrites platform instance IDs in every table in one transaction. */
export function renameAdapters(
  sqlite: DatabaseSync,
  renames: ReadonlyMap<string, string>,
) {
  return renameIds(sqlite, renames, {
    category: 'platform',
    column: /(?:^|_)adapter_id$/u,
    rewrite: adapterIdRewriter(renames),
  });
}

/** Rewrites agent IDs in every table in one transaction. */
export function renameAgents(
  sqlite: DatabaseSync,
  renames: ReadonlyMap<string, string>,
) {
  return renameIds(sqlite, renames, {
    category: 'agent',
    column: /(?:^|_)agent_id$/u,
    rewrite: agentIdRewriter(renames),
  });
}

function renameIds(
  sqlite: DatabaseSync,
  renames: ReadonlyMap<string, string>,
  { category, column: idColumn, rewrite }: Rename,
) {
  const counts: Record<string, number> = {};
  if (!renames.size) return counts;
  sqlite.exec('BEGIN IMMEDIATE');
  try {
    const tables = sqlite
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'table'
          AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'
          AND name NOT LIKE '\\_\\_drizzle%' ESCAPE '\\'
          ORDER BY name`,
      )
      .all() as { name: string }[];
    for (const { name: table } of tables) {
      const columns = (
        sqlite.prepare(`PRAGMA table_info(${quote(table)})`).all() as {
          name: string;
          type: string;
        }[]
      ).filter(
        ({ name, type }) =>
          /text/iu.test(type) && !untouched[table]?.includes(name),
      );
      let changed = 0;
      for (const { name: column } of columns) {
        const match = rewrite.needles
          .map(() => `instr(${quote(column)}, ?) > 0`)
          .join(' OR ');
        const setup = table === 'setup_runs';
        const rows = sqlite
          .prepare(
            `SELECT rowid AS id, ${quote(column)} AS value${setup ? ', category' : ''} FROM ${quote(table)} WHERE ${match}`,
          )
          .all(...rewrite.needles) as {
          category?: string;
          id: number;
          value: unknown;
        }[];
        const update = sqlite.prepare(
          `UPDATE ${quote(table)} SET ${quote(column)} = ? WHERE rowid = ?`,
        );
        for (const { category: rowCategory, id, value } of rows) {
          if (typeof value !== 'string') continue;
          const next = idColumn.test(column)
            ? rewrite.id(value)
            : setup
              ? setupRunValue(column, value, rowCategory === category, rewrite)
              : rewrite.text(value);
          if (next === value) continue;
          update.run(next, id);
          changed++;
        }
      }
      if (changed) counts[table] = changed;
    }
    sqlite.exec('COMMIT');
  } catch (error) {
    sqlite.exec('ROLLBACK');
    throw error;
  }
  return counts;
}

/**
 * Setup runs of an instance name it in their `[mode, category, id]` key and
 * draft entry. A run of any category names the person who started it.
 */
function setupRunValue(
  column: string,
  value: string,
  instance: boolean,
  rewrite: Rename['rewrite'],
) {
  try {
    if (column === 'id' && instance) {
      const key: unknown = JSON.parse(value);
      if (Array.isArray(key) && typeof key[2] === 'string')
        return JSON.stringify([key[0], key[1], rewrite.id(key[2])]);
    }
    if (column === 'draft') {
      const draft = JSON.parse(value) as {
        entry?: { id?: unknown };
        startedBy?: unknown;
      };
      let next = draft;
      if (instance && typeof draft.entry?.id === 'string') {
        const id = rewrite.id(draft.entry.id);
        if (id !== draft.entry.id)
          next = { ...next, entry: { ...draft.entry, id } };
      }
      if (draft.startedBy !== undefined) {
        const startedBy = rewrite.json(draft.startedBy);
        if (startedBy !== draft.startedBy) next = { ...next, startedBy };
      }
      return next === draft ? value : JSON.stringify(next);
    }
  } catch {
    return value;
  }
  return value;
}
