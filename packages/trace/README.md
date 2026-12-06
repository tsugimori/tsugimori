# @tsugimori/trace

`Tracer` records named, timed spans and writes them to the store in batches. The gateway uses it for processing times, task traces in the admin UI, and audit events such as automatic update approvals. This page is for contributors who add or read spans.

## Where it fits

`@tsugimori/core` creates one `Tracer` per gateway with the `SqliteStore`, and instance removal creates its own when it runs from the CLI. Spans are persisted through `Store.writeTraceSpans` into the `trace_spans` table of [`@tsugimori/storage-sqlite`](../storage-sqlite/README.md). The admin UI reads them back through the store. The package depends only on `@tsugimori/storage`.

## Public API

| Export / member                             | Purpose                                                                                                     |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `new Tracer(store, options?)`               | Creates a tracer. `store` needs `writeTraceSpans`; `latestSessionSpan` and `sessionHistory` are optional.   |
| `span(name, attrs, fn)`                     | Runs `fn` and records its duration. A thrown error or rejected promise records status `error` and rethrows. |
| `begin(name, attrs?)`                       | Starts a span and returns `end(status?)`. Calling `end` again has no effect.                                |
| `record(name, attrs, durationMs?, status?)` | Records a finished span, or an instant event with the default duration 0.                                   |
| `flush()`                                   | Writes all pending spans. Call it before shutdown.                                                          |
| `recent`                                    | The most recent spans, when `ringSize` is set.                                                              |
| `latestSessionSpan(scope, metric)`          | Latest span for an agent session scope, including spans not yet written.                                    |
| `sessionHistory(scope)`                     | Compaction count, creation time, first activity, and task count for a session scope.                        |

Options:

| Option         | Default | Effect                                                                                  |
| -------------- | ------- | --------------------------------------------------------------------------------------- |
| `flushDelayMs` | `20`    | Delay between the first pending span and the automatic flush.                           |
| `ringSize`     | `0`     | Number of recent spans kept in memory for `recent`. `0` keeps none.                     |
| `onError`      | —       | Called when an automatic flush fails. Without it, the tracer logs `trace.flush_failed`. |

## Spans

A span has a `name`, `attrs`, `startedAt`, `endedAt`, `durationMs`, and `status` (`ok` or `error`). Durations use a monotonic clock; start and end times are wall-clock milliseconds.

Attribute values are limited to strings, numbers, booleans, and `null`. Attributes such as `adapterId`, `chatId`, `taskId`, `scheduleId`, and `sessionScope` link spans to chats, tasks, schedules, and agent sessions. Removing a platform instance deletes spans whose `adapterId`, `taskId`, or `scheduleId` belongs to it.

Session metrics read these span names: `agent.run`, `agent.usage`, `agent.compaction` (with status `ok`), and `agent.session.created`, plus any span with numeric `contextTokens` or `contextWindow` attributes.

## Writing and failures

Recording a span is synchronous and cheap: the span joins a pending list, and a timer flushes the list after `flushDelayMs`. A flush writes batches of 100 spans. If a write fails, the batch returns to the front of the pending list and is retried on the next flush. The gateway flushes on shutdown, so SIGINT or SIGTERM does not lose recorded spans.

## Keep secrets out of traces

The tracer stores attributes as given and does not redact them. Callers must keep secrets, tokens, and credentials out of span names and attributes, including tokens embedded in URLs. Record identifiers, counts, sizes, durations, and outcomes instead. Content that the admin UI needs, such as tool arguments and agent text, goes into execution records, where the gateway applies secret redaction.
