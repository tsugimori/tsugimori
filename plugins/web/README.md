# Admin web UI

The web plugin serves a read-only admin console and JSON API on loopback. Use it to see agent state, chat timelines, tasks with token usage and traces, redacted tool details, approvals, and schedules. The console uses the workspace locale and time zone and shows the optional top-level `name` in the header.

## Requirements

- A built console in `dist/ui` (see [Build and development](#build-and-development)). Without it the server answers API requests and returns a "Console unavailable" page.
- For remote access, an ingress provider and a hostname for the `web` endpoint. See [`@tsugimori/ingress`](../../packages/ingress/README.md).

## Setup

Add a top-level `web` section to `tsugimori.json`. An empty section enables the console on `127.0.0.1:8787`.

```json
{
  "web": {
    "enabled": true,
    "listen": "127.0.0.1:8787",
    "allowLocalWithoutAccess": false
  }
}
```

The listener configuration takes effect at startup. `/status` and `doctor` show the `web` publication state.

## Configuration

| Key                       | Default          | Description                                                                                                                     |
| ------------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `enabled`                 | `true`           | Applies when `web` is present. Omit `web` or set `false` to disable the listener.                                               |
| `listen`                  | `127.0.0.1:8787` | Use `127.0.0.1` or `[::1]` and a port from 1–65,535. Use an address distinct from `ingress.listen` and `ingress.webhookListen`. |
| `allowLocalWithoutAccess` | `false`          | Set `true` to treat direct loopback requests with a local `Host` and no proxy headers as the owner.                             |
| `toolDetails.enabled`     | `true`           | Set `false` to stop recording new tool details. See [Tool details](#tool-details).                                              |
| `toolDetails.maxChars`    | `4000`           | Characters kept per recorded field, minimum 200.                                                                                |

Access settings are identifiers in JSON. The server needs no credential environment variables. The `web.routes` and `web.media` keys configure agent web tools, not the console; see [Web tools](../../docs/web-tools.md).

## Access

Every request needs a role. Requests without one get 403.

- **Through ingress.** Configure `ingress.endpoints.web.hostname`. The `web` endpoint is restricted: it uses the owner identity at `ingress.owner`, and `ingress.endpoints.web.allow` defaults to `["owner"]`. The console trusts the signed identity from the ingress router. Every allowed identity can read every page and API, including conversations and tasks across all chats. See [Owner and allow lists](../../packages/ingress/README.md#owner-and-allow-lists).
- **Direct loopback.** For local development, set `allowLocalWithoutAccess: true` and open `http://127.0.0.1:8787/` with the default address. A request from loopback with a `localhost`, `127.0.0.1`, or `[::1]` `Host` and no ingress identity, `cf-*`, `Forwarded`, or `X-Forwarded-For` header is treated as the owner.

The server accepts only `GET`. Decisions on approvals and schedules go through the chat platform; see [Approvals](../../docs/chat-commands.md#approvals). Responses carry a strict Content Security Policy, `Referrer-Policy: no-referrer`, and `X-Content-Type-Options: nosniff`.

## Views

- **Overview** (`/`) shows agent state, sign-in, model and activity, recent tasks, ingress status, record usage, chat summaries, and read-only global notes. An unavailable agent or platform shows why it failed, such as the redacted cause of a startup failure.
- **Tasks** (`/tasks`) filters tasks by status, agent, chat, platform, date, and trigger text. The token column shows task totals and the prompt cache hit ratio when available.
- **Task details** (`/task/:taskId`) shows task totals and the final context size separately in the header. It also shows per-run input, cached input, cache writes, output, the hit ratio, and prompt composition, alongside timing, context, what the agent CLI added to the model input (`cliAdditions`), transcript, tool calls, final output, and trace.
- **Chat** (`/chat/:adapter/:chatId[/:topic]`) opens the latest message window and can load older messages. The task timeline expands active tasks and refreshes them over Server-Sent Events. The Tasks tab and the details panel show related tasks, routing, summaries, approvals, and schedules. Plain chat history also works with JavaScript disabled.
- **Approvals and schedules** (`/ops`) shows pending and recently handled requests, grants, and schedules.

The header offers System, Light, and Dark themes. System follows the device preference. Older bookmarks for agents, traces, chat queries, approvals, and schedules redirect to the corresponding views.

### Browser egress

The task detail page shows a Browser egress table for persistent-browser requests other than `GET` and `HEAD`, and for page WebSocket connections. It lists the time, method, destination host and path, status and response bytes when available, and page origin. Yellow marks an external unconfigured destination and red marks a blocked secret. The table excludes queries, headers, and bodies. Task events keep up to 500 audit rows and count the additional entries.

## API

All endpoints are `GET` and return JSON.

| Path                                   | Returns                                                                    |
| -------------------------------------- | -------------------------------------------------------------------------- |
| `/api/workspace`                       | Workspace details, whether schedules are available, and pending approvals. |
| `/api/overview?agent=`                 | Overview data, optionally for one agent.                                   |
| `/api/agents`                          | Agent state.                                                               |
| `/api/chats`                           | Known chats.                                                               |
| `/api/chat?adapter=&id=&before=`       | A chat's message window. `before` loads older messages.                    |
| `/api/message-raw?adapter=&chat=&seq=` | The stored raw form of one message.                                        |
| `/api/tasks`                           | A filtered page of tasks. See [Task list](#task-list).                     |
| `/api/task?id=`                        | Task detail.                                                               |
| `/api/trace?task=`                     | A task's trace.                                                            |
| `/api/tool-call?task=&seq=`            | One recorded tool call.                                                    |
| `/api/approvals?recent=50`             | Pending and recent approvals.                                              |
| `/api/schedules`                       | Schedules, when the scheduler is available.                                |
| `/api/memory/global`                   | Global notes.                                                              |
| `/api/events`                          | Server-Sent Events stream. Supports `Last-Event-ID`.                       |

### Task list

`GET /api/tasks` returns `{ tasks, nextCursor }`. Use the returned `nextCursor` with the same filters and sort order to load the next page.

| Parameter         | Meaning                                                                                                                                                                                                                                                           |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `status`          | `queued`, `running`, `sending`, `sent`, `completed`, `cancelled`, `failed`, or `delivery-unknown`.                                                                                                                                                                |
| `agent`           | Agent instance ID.                                                                                                                                                                                                                                                |
| `chat`            | JSON array of adapter instance ID and chat ID, matching each row's `chatKey`.                                                                                                                                                                                     |
| `platform`        | Platform kind, such as `telegram` or `line`.                                                                                                                                                                                                                      |
| `since`, `before` | Inclusive start and exclusive end by task creation time. Use ISO timestamps with an offset, or UTC dates.                                                                                                                                                         |
| `q`               | Literal substring of the source message, up to 500 characters. SQLite folds ASCII case.                                                                                                                                                                           |
| `sort`            | `newest` (default), `oldest`, or `duration`. Date sorts use creation time and task ID in the selected direction. Duration sorts by finish minus start (or creation when start is missing), longest first, then newest first for ties. Unfinished tasks come last. |
| `cursor`, `limit` | Opaque continuation cursor and page size. The default limit is 25 and the maximum is 100.                                                                                                                                                                         |

Task rows include totals for `inputTokens`, `outputTokens`, `cachedInputTokens`, and `cacheWriteTokens`. The latest context size is reported separately as `contextTokens`. Unreported counts are `null` in the list and omitted from task detail.

Task detail also includes `task.agentRuns` with per-run totals. Each run's `prompt` contains the resume flag, tool and image counts, character counts, and 16-character SHA-256 prefixes. Tool size and hash use the JSON of tool names, descriptions, and schemas. Instructions use the rendered trusted system and rule blocks in request order. Summary, history, and new-message sizes count block text. The trace records sizes and hashes for these measurements. When a prior run in the same provider session has hashes, the detail shows whether each hash changed.

## Tool details

The gateway stores each framework or supported agent tool call's name, ID when supplied, timing, status, arguments, and result or error in the workspace database. An error is kept in full: name, message, code, stack, and cause chain, with secrets redacted. The console shows these details. The stack stays out of agent context and summaries; the agent sees a `ToolFailure`'s message and the message and code of each cause.

Each field keeps up to `toolDetails.maxChars` characters. Longer fields keep the beginning and end with an omitted-length marker. Before writing tool details, the gateway replaces known workspace secret values, process environment values referenced by configuration, common token patterns, and fields named like tokens, passwords, secrets, API keys, or authorization with `[redacted]`. Setup secret prompts are outside this recording path.

With `toolDetails.enabled: false`, existing trace timing and stored details remain visible. `/setup remove` includes affected tool detail rows in the removal plan and database backup, and deletes them from the live database.

## Build and development

Build the static Nuxt console into `dist/ui`:

```sh
corepack pnpm --filter @tsugimori/web build
```

The workspace `typecheck` and `build` scripts include Nuxt type checking, static generation, and a CSP check on the generated files.

For development, run the gateway on loopback with `allowLocalWithoutAccess: true`, then start the Nuxt dev server:

```sh
corepack pnpm --filter @tsugimori/web dev
```

The dev server proxies `/api`, including the live event stream, to `http://127.0.0.1:8787`. Set `TSUGIMORI_UI_GATEWAY` to use a different gateway address.

After building, serve fixtures through the web plugin on `127.0.0.1:8788`:

```sh
corepack pnpm --filter @tsugimori/web preview
```

Set `TSUGIMORI_PREVIEW_PORT` to change the port, or add `--empty` to exercise empty states.
