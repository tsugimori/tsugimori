# Admin web UI

The web plugin serves the admin console and a JSON API on loopback. The console shows the workspace overview, the task list and each task's full record, and development work: tickets with their conversation, requirements versions, decisions, plans, runner jobs and delivery, and the questions that wait for the owner. The owner can answer those questions and continue a ticket's conversation from it. The console uses the workspace locale and time zone and shows the optional top-level `name` in the header.

The earlier pages for chats, approvals and schedules are being rebuilt on the new console (#103). Until then their data stays available through the [read API](#api).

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

- **Through ingress.** Configure `ingress.endpoints.web.hostname`. The `web` endpoint is restricted: it uses the owner identity at `ingress.owner`, and `ingress.endpoints.web.allow` defaults to `["owner"]`. The console trusts the signed identity from the ingress router. The owner identity is the **owner**; every other allowed identity is a **viewer**. Both can read every page and read API, including conversations and tasks across all chats. See [Owner and allow lists](../../packages/ingress/README.md#owner-and-allow-lists).
- **Direct loopback.** For local development, set `allowLocalWithoutAccess: true` and open `http://127.0.0.1:8787/` with the default address. A request from loopback with a `localhost`, `127.0.0.1`, or `[::1]` `Host` and no ingress identity, `cf-*`, `Forwarded`, or `X-Forwarded-For` header is treated as the owner.

Only the owner writes, through the three [development writes](#development-writes), which take `POST` with a JSON body; a viewer gets 403. Every other route accepts only `GET`. Decisions on approvals and schedules go through the chat platform; see [Approvals](../../docs/chat-commands.md#approvals). Responses carry a strict Content Security Policy, `Referrer-Policy: no-referrer`, and `X-Content-Type-Options: nosniff`.

## Views

`/` redirects to `/overview`. Any other path shows the console's not-found page with the requested path and links to the console pages.

- **Overview** (`/overview`) shows today's numbers (chats and those active today, running and queued runner jobs, tasks today, failed tasks with the failure rate, pending approvals), the workspace status (ingress webhook, published endpoints, platforms with their full failure, setup checks, record storage), each failed or warning setup check with its hint and fix command, the agents with their recent tasks, the five latest tasks, and the chats (up to the 200 most recently active, with a note when there are more) with search, platform and agent filters, sorting by activity or message count, and six per page. The status section opens by itself when something fails on a desktop, and stays a one-line summary otherwise.
- **Tasks** (`/tasks`) lists tasks 25 per page, newest, oldest or longest first, filtered by trigger message text, status, agent, platform, chat and a date range in the workspace time zone (the end day included). The filters live in the address, so a filtered list can be shared. Each row shows the status (a silent task shows **No reply** with its explanation), start, duration, chat, trigger text and reason, any error, agent and model, tool count, tokens with the cache hit, and the task ID. On a phone the filters open in a bottom sheet.
- **Task** (`/task/:id`) shows the task's status, outcome and the ticket it belongs to, its timing (queue, context, agent and delivery phases, model and tool lanes, first token), the context blocks it received, what the agent CLI added, the execution log with every tool call's arguments, result and diff, the reasoning, retries, errors and sent messages, the browser egress, the output (rendered or raw), and the full trace. A side column shows the trigger, agent, session, tokens per run, prompt composition, outcome with the full error, and parallel tasks that changed the same files. A pruned record says which parts retention removed. The trace loads separately, so a failed trace leaves the rest of the page in place.

- **Development** (`/develop`) groups tickets by status (discussing, in progress, to do, done, deferred, dropped) and filters them by project, chat and runner. Each row shows the open questions, active and failed jobs, the pull request, and delivery: the merge commit, then _not deployed_, _awaiting verification_ (deployed, ticket not done) or _verified_ (deployed and done). Runner jobs without a ticket follow the groups. A side column lists the questions waiting for the owner, the active and recently failed jobs (a running job shows how long it has gone without progress once the runner's last progress line is 10 minutes old), and tickets whose delivery has not finished. The side column loads separately, so it stays visible when the ticket list fails, and the other way round; when its reload fails it keeps the last data with its time.
- **Ticket** (`/develop/:id`) shows the delivery progress, the questions waiting for the owner, the jobs waiting for an answer with their full question and options, and tabs for the conversation, requirements and other documents (with a version comparison), the decision log, the plan, the jobs with their progress and full report, and the timeline. A merged ticket links to the ticket it was merged into. A side column shows delivery, runners and review findings. A yellow banner appears when an active job's runner is offline.

- **Jobs** (`/jobs`) lists runner jobs: jobs waiting for the owner's answer first, then failures of the last 24 hours, then active jobs, then the rest newest first. Summary buttons count running, waiting, queued and recently failed jobs (and those waiting for quota) over all jobs and set the status filter. The filters (name search, status, runner, ticket or no ticket, project, and the time range: 24 hours, 7 days by default, 30 days or all) live in the page URL, and the list shows active jobs whatever the range. Each row shows the status with its reason (what the lead asks, the runner's queue reason with the slots in use, the quota reset time, the cancel, interruption or timeout reason, or the error), the runner, total and active time, how long a running job has gone without progress (yellow from 10 minutes), the delivery mode, the branch or pull request, and when it started and ended; a row expands to its last three progress lines. On a phone each job is a card. **Load earlier** widens the time range.
- **Job** (`/jobs/:id`) shows one job: its ticket, runner, delivery mode, pull request, branch, base and head, times, and a section for its state: the question with its options and the lead's proposal (`job.escalate`) for a job waiting for an answer, the reason, reset time and retry rule for one waiting for quota, and the cause for a failed, interrupted (runner offline for 10 minutes, or missing when the runner reconnected) or timed-out job. Below are the questions and answers (an answer is tagged **As proposed** or **Changed** only when the question had a proposal), each progress round, the full report (full screen in a dialog), the changed files and commits, the status changes with their reasons, and the other jobs of the same ticket. The owner answers by picking an option or typing; the answer goes through `/api/develop/job-reply` and the result stays in view. A viewer sees the question read-only.
- **Runner** (`/runners`) shows each runner: connection (offline since when), free slots, version against the gateway's, how jobs run (container or host), the Claude login with its days left and account, jobs waiting for quota, whether `gh` and `glab` are logged in, its running and queued jobs, and the ten jobs that ended last. A runner whose version differs, or that is offline, shows why and what happens next. A field the runner never reported shows as unknown. Without runners the page shows how to add one with `/setup add runner`.

The owner sees answer buttons and boxes and a message box. A question with options lists each option's full text, the first marked as the proposal, and has one button per option (`(a) Proposal · short`, the first in the primary color) instead of **As proposed**, next to **Change answer** and **Open {platform}**; the buttons wrap on narrow screens. A question without options keeps **As proposed** and **Change answer**. A viewer sees a read-only version with an **Open {platform}** link to the question message or the ticket's chat instead. Platform names come from the ticket's chat; without one the console says "the chat". The link uses the platform adapter's optional `messageLink`; without a link there is no button. Pages reload their data after a write and when a task event arrives on `/api/events`; there is no other live update.

The header groups the pages into **Operations** (Overview, Tasks) and **Development** (Development); the navigation lists every page in `ui/app/lib/nav.ts`, and an entry can show a workspace count as a badge, such as pending approvals. A narrow desktop folds Development into a menu, and a phone shows a top bar with a menu button that opens both groups in a drawer, the current one open. The header also shows whether the live event stream is connected (**Live**, **Reconnecting…**, or **Offline** after 30 seconds without it), each runner's free slots, its login's days left once 7 or fewer remain (the end time is in the runner's tooltip), the workspace time zone and clock, and the Light, Dark, and System themes. System follows the device preference. The console's theme is the Sakura PrimeVue preset in `ui/app/themes/primevue.ts`, with the matching tokens in `ui/app/assets/css/main.css`; every console string is in `ui/app/lib/i18n.ts` in `en` and `zh-TW`.

### Development writes

| Path                     | Body                                                                                | Same as                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------ | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/api/develop/answer`    | `{ "ticketId", "n", "action": "accept" \| "change" \| "option", "text", "option" }` | The owner's reply to the questions message: `accept` closes the question as proposed; `change` records the text as the answer, shown as answered and not yet recorded until the agent logs the decision; `option` picks the option with that label, closing the question as proposed for the first option or as changed to the option's full text for another. The questions message is edited and the agent wakes. |
| `/api/develop/job-reply` | `{ "jobId", "text" }`                                                               | The owner's reply to a runner job's question: the job resumes with the answer.                                                                                                                                                                                                                                                                                                                                      |
| `/api/develop/message`   | `{ "ticketId", "text" }`                                                            | The owner's message in the ticket's conversation: it starts an agent turn in the ticket's work chat, at the same cost as a message in the chat.                                                                                                                                                                                                                                                                     |

The console's own messages and the agent's replies to them stay in the ticket's work chat and appear only in the console, marked as from the web; nothing is sent to a chat platform, and the turn shows no progress message and sends no media. An approval the turn needs still goes to the ticket's chat as a card, through the shared approval flow. A write answers `{ "ok": true }`, or an error such as `notOpen` (409, already answered), `notWaiting` (409), `offline` (503, the job's runner is offline), `json` (415, not a JSON body), `tooLarge` (413, over 64 KiB) or `forbidden` (403, not the owner).

## API

Read endpoints take `GET` and return JSON; the [development writes](#development-writes) take `POST`. The read endpoints of the earlier pages stay for the pages #103 rebuilds.

| Path                                   | Returns                                                                                                                                                                                           |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/api/workspace`                       | Workspace details, the requester's `role` (`owner` or `viewer`), whether schedules are available, and pending approvals.                                                                          |
| `/api/runners`                         | Runners with their connection state, slots, login end (`loginExpiresAt`), `backend`, Claude `login` and `account`, `gh`/`glab` login (`tools`; null when never reported) and jobs `waitingQuota`. |
| `/api/runner-jobs`                     | Each runner's running and queued jobs (`live`) and the ten that ended last (`recent`), and the gateway's `revision`.                                                                              |
| `/api/jobs`                            | The job list. See [Job list](#job-list).                                                                                                                                                          |
| `/api/job?id=`                         | One runner job with its exchanges, progress, report, files, commits, status changes and sibling jobs; 404 `notFound` otherwise.                                                                   |
| `/api/develop`                         | Tickets with their counts and delivery, filter options, and jobs without a ticket.                                                                                                                |
| `/api/develop/activity`                | Open questions, active and recently failed jobs, unfinished deliveries, and runners.                                                                                                              |
| `/api/develop/ticket?id=`              | One ticket with everything the ticket page shows; 404 with the latest ticket ID when it does not exist.                                                                                           |
| `/api/overview?agent=`                 | Overview data, optionally for one agent, with the running and queued runner jobs of every chat in `jobs`.                                                                                         |
| `/api/agents`                          | Agent state.                                                                                                                                                                                      |
| `/api/chats`                           | Known chats.                                                                                                                                                                                      |
| `/api/chat?adapter=&id=&before=`       | A chat's message window. `before` loads older messages.                                                                                                                                           |
| `/api/message-raw?adapter=&chat=&seq=` | The stored raw form of one message.                                                                                                                                                               |
| `/api/tasks`                           | A filtered page of tasks. See [Task list](#task-list).                                                                                                                                            |
| `/api/task?id=`                        | Task detail, with `tickets` and `pruned`. See [Task detail](#task-detail).                                                                                                                        |
| `/api/trace?task=`                     | A task's trace.                                                                                                                                                                                   |
| `/api/tool-call?task=&seq=`            | One recorded tool call.                                                                                                                                                                           |
| `/api/approvals?recent=50`             | Pending and recent approvals.                                                                                                                                                                     |
| `/api/schedules`                       | Schedules, when the scheduler is available.                                                                                                                                                       |
| `/api/memory/global`                   | Global notes.                                                                                                                                                                                     |
| `/api/events`                          | Server-Sent Events stream. Supports `Last-Event-ID`.                                                                                                                                              |

### Job list

`GET /api/jobs` returns `{ jobs, summary, options, total }`: the matching jobs with their last three progress lines, counts over all jobs (`running`, `waitingInput`, `queued`, `waitingQuota`, and `failed` in the last 24 hours), the filter choices in the range (runners, projects, tickets with their job counts, and jobs without a ticket), and how many jobs the range holds. Each job carries `ranAt` (first run), `timeoutMs`, `deliveryMode`, `slots` (`{ used, max }` while queued as `runner_busy`), `quotaResetAt` and, for a waiting job, the question's `proposal`. An unknown parameter or value answers 400 `invalidJobFilter`.

| Parameter | Meaning                                                                          |
| --------- | -------------------------------------------------------------------------------- |
| `status`  | A job status, or `failures` for failed, timed out and interrupted.               |
| `runner`  | Runner ID.                                                                       |
| `ticket`  | Ticket ID, or `none` for jobs without a ticket.                                  |
| `project` | The ticket's project.                                                            |
| `q`       | Substring of the job name, ignoring case, up to 200 characters.                  |
| `range`   | `1d`, `7d` (default), `30d` or `all`, by creation time; active jobs always show. |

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

### Task detail

`GET /api/task?id=` returns the task record. `tickets` lists the tickets the task belongs to as `{ id, title }`, sorted by ID: the union of the ticket of its work chat, the tickets of the runner jobs it started, the ticket of the message that triggered it, and the tickets named by the `ticket`, `from`, `into` or `parent` argument of its recorded `ticket.*` tool calls. A ticket that no longer exists is left out. `pruned` is `true` when record retention removed the task's input, output, execution log and tool details; timing, tokens, outcome and sent message IDs remain.

## Tool details

The gateway stores each framework or supported agent tool call's name, ID when supplied, timing, status, arguments, and result or error in the workspace database. An error is kept in full: name, message, code, stack, and cause chain, with secrets redacted. `/api/tool-call` returns these details. The stack stays out of agent context and summaries; the agent sees a `ToolFailure`'s message and the message and code of each cause.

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

Set `TSUGIMORI_PREVIEW_PORT` to change the port, add `--empty` to exercise empty states, or add `--viewer` to see the console as a viewer. The development pages use the fixtures in `scripts/develop-fixtures.ts`; their writes change the fixture data in memory. The job and runner pages use `scripts/job-fixtures.ts`: one job per state, by ID (`/jobs/b81e5c07-…` waits for an answer, `7c2e41ab-…` runs, `3f9d0b62-…` waits for quota, `2b7e9c14-…` is queued, `6e3b2d98-…` is done, `9a6c3f2e-…` failed, `c27f1a90-…` was cancelled, `4e1d7a25-…` was interrupted, `b9f30c48-…` timed out; any other ID is not found) on three runners with one offline; add `--one-runner` for a single runner.
