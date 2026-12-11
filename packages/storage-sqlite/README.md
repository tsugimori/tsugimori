# @tsugimori/storage-sqlite

`SqliteStore` implements the [`Store` interface](../storage/README.md) on SQLite with Node.js's built-in `node:sqlite` driver and Drizzle ORM. It holds chat history, sessions, tasks and execution records, approvals, grants, who added each standing grant kept in a workspace file (sandbox domains and packages, /operator grants), each chat's allowlist changes, schedules, previews, setup runs, and trace spans. This page is for operators who need to know where data lives and how it is kept, and for contributors changing the schema.

## Where it fits

The CLI opens one `SqliteStore` per workspace and passes it to the gateway. Core packages only see the `Store` interface from `@tsugimori/storage`. The [launcher](../launcher/README.md) reads the same database file to back it up before an update and restores it on rollback.

## Public API

| Export        | Purpose                                                                                                                                                                                                                                                                      |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SqliteStore` | `new SqliteStore(path)` opens or creates the database, applies migrations, and implements `Store`. `new SqliteStore(':memory:', { snapshot })` starts an in-memory database from another store's `snapshot()`, which tests use to skip migrating each database from scratch. |

## Database file

The database path comes from `storage.path` in `tsugimori.json`. Relative paths resolve from the workspace, and the default is `data/tsugimori.db`. The CLI creates the parent directory when it is missing. The path and storage settings take effect at startup.

When the file does not exist, `SqliteStore` creates it with mode `0600`. An existing path must be a regular file. The store enables WAL journaling, so `tsugimori.db-wal` and `tsugimori.db-shm` sit next to the database while it is open, and waits up to five seconds for a lock held by another connection.

## Migrations

Opening the store applies every pending migration from `packages/storage-sqlite/drizzle/`. `init`, `start`, and the other CLI commands that open the store migrate the database the same way. There is no separate migrate command. After the schema migrations, the store runs one-time data conversions and records each name in `data_migrations`. The gateway records one-time file conversions there too, such as moving legacy hosted media, so later starts skip them.

`deploymentSchemaMatches()` compares the applied migrations with the migration files of the running revision. The launcher's post-update health check requires a match. An update proposal reports "Includes database migrations" when the new revision changes files under `drizzle/`; the launcher backs up the database before every switch and restores the backup on rollback.

## Bot notices

`bot_notices` records the bot messages that stay out of the chat history: progress messages, menus, setup prompts and replies, and the results a platform sends as new messages after a choice or approval. Each row holds the platform message ID, a kind code and, only for the kinds whose text is fixed wording without user content (`progress-status`, `setup-notice`), that text. `getReplyTarget` reads a stored message or, failing that, a notice in the same query, so a reply to a notice counts as a reply to the bot after any number of restarts. History, context, search and the console's message list never read this table.

## Record retention

Execution records grow with every task. The store counts their size as the sum of:

- Task input and output in `task_records`, and transcript events in `task_events`.
- Guideline and platform guidance content, and segments the agent CLI added to a turn, that task records reference, in `context_blobs`.
- Raw platform payloads of messages.
- The kept text of bot notices in `bot_notices`.
- Rolling summary versions in `chat_summary_versions`.

Large records are stored compressed with zstd, and the stored size counts.

`records.maxBytes` in `tsugimori.json` caps this total. It defaults to 2 GiB (2,147,483,648 bytes). The gateway checks usage one minute after startup and hourly thereafter. When usage exceeds the cap, pruning removes data in this order until usage reaches 90% of the cap:

1. Transcripts and task input/output of the oldest finished tasks. Tool-call arguments and results of those tasks are cleared as well.
2. The kept text of bot notices, oldest first. Each notice keeps its message ID and kind, so a reply to it still counts as a reply to the bot.
3. Raw message payloads, oldest first.
4. Guideline and platform guidance blobs, and summary versions, that no task record, running task, or current summary still references.

Pruning keeps task outcomes, message text, and tool-call metadata, and it never touches queued or running tasks. Records have no age limit. The gateway logs `records.pruned` with the bytes and task count removed. The admin overview shows current usage, the cap, and the oldest task that still has its full record. See [Memory and context](../../docs/memory-and-context.md) for what execution records contain.

## Backups

`backup(path)` writes a consistent snapshot with `VACUUM INTO` to a new file with mode `0600`. Instance removal uses it for the `tsugimori.db` copy in its removal backup. For a manual file copy, stop the gateway first; see [Operations](../../docs/operations.md#backups).

## Development

To change the schema, edit `src/schema.ts`, then generate a migration:

```sh
corepack pnpm --filter @tsugimori/storage-sqlite db:generate
```

The script runs `drizzle-kit generate` with `drizzle.config.ts`, which writes a new directory with `migration.sql` and `snapshot.json` under `drizzle/`. Commit the generated files with the schema change. Do not edit a migration that has shipped; add a new one instead, because installed databases record each migration's hash.

Keep SQL and SQLite details inside this package. Other packages use the `Store` interface.
