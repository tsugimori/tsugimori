# @tsugimori/storage

This package defines the storage contract for Tsugimori: the `Store` interface and the record types the gateway reads and writes. It contains types only, so the gateway and libraries can depend on storage without depending on SQLite. It is for contributors working on core packages or on a storage implementation.

## Where it fits

`@tsugimori/core`, `@tsugimori/auth`, `@tsugimori/context`, `@tsugimori/scheduler`, and `@tsugimori/trace` program against `Store`. [`@tsugimori/storage-sqlite`](../storage-sqlite/README.md) is the implementation the CLI uses. The package depends only on `@tsugimori/plugin-sdk` for shared types such as `ChatRef`, `TaskEvent`, and `TriggerDecision`.

## Public API

| Export                                                                                 | Purpose                                                                                                   |
| -------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `Store`                                                                                | The full storage interface. Methods are synchronous except `writeTraceSpans`, which may return a promise. |
| `ChatRecord`, `ChatRoute`, `TriggerMode`, `WorkspaceSettings`                          | Chats, per-chat agent routing, trigger mode, and per-chat agent settings.                                 |
| `MessageRecord`, `NewMessage`, `InboundRecord`, `HistoryQuery`, `HistoryMessage`       | Recorded messages and history queries.                                                                    |
| `UserRecord`                                                                           | Known users and display names.                                                                            |
| `AgentSession`, `ChatSummary`, `SessionHistory`, `SessionMetric`                       | Agent sessions, rolling summaries, and session metrics.                                                   |
| `TaskRecord`, `TaskStatus`, `ToolCallRecord`, `ActiveTaskRefs`                         | Tasks, tool calls, and the references of running tasks that record pruning must keep.                     |
| `ApprovalRecord`, `ApprovalContinuation`, `StoredGrant`, `GrantQuery`                  | Approvals with their continuation, and the grants approvals create.                                       |
| `ScheduleRecord`, `ScheduleTrigger`, `ScheduleAction`, `ScheduleRun`, `ScheduleChange` | Schedules and their runs. See [the scheduler](../scheduler/README.md).                                    |
| `TraceSpan`, `taskTraceLimit`                                                          | Persisted trace spans and the per-task span limit (2,000) for task traces.                                |
| `SetupRun`, `RemovalTarget`, `RemovalRows`                                             | Guided setup checkpoints and instance removal.                                                            |
| `StoredPreview`                                                                        | Time-limited previews.                                                                                    |
| `IndexedSticker`, `StickerDescription`, `StickerSetStatus`                             | Sticker index and descriptions.                                                                           |

## Contract notes

- Chat-scoped methods take a `ChatRef` (`adapterId`, `chatId`). `resolveChat` follows chat migrations, such as a Telegram group upgraded to a supergroup, to the current chat ID.
- `createSchedule` and `updateSchedule` take the active-schedule limit and return `false` when the creator has reached it or the stored schedule changed since it was read. `claimScheduleRun` writes the claim and the next due time together.
- `deploymentBusy`, `deploymentDatabase`, and `deploymentSchemaMatches` support managed updates: the [launcher](../launcher/README.md) waits for an idle store, backs up the database file, and checks that the new revision migrated the schema.
- `autoUpdateEnabled` and `setAutoUpdate` hold the `/update auto` setting.
- `recordUsage` and `pruneRecords(maxBytes, active)` implement execution record retention. Pruning must keep the records of the tasks in `active`.
- `backup(path)` writes a consistent copy of the database to a new file. Instance removal uses it.
