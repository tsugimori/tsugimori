# Configuration

This is the reference for `tsugimori.json`, the file that configures a Tsugimori workspace. It lists every top-level key with its default, explains what reloads while the gateway runs, and shows which settings the agent can change from chat with the owner's approval.

## Where the file lives

`tsugimori.json` sits at the root of the deployment workspace, next to `AGENTS.md` and `data/`. The installer creates the workspace at `~/tsugimori/ws` (under `--dir` when set). `corepack pnpm exec tsugimori init <dir>` creates a starter file with mode `0600`.

Guided setup (`/setup add`, `/setup remove`, and the CLI equivalents), `/update interval`, plugin tools such as `web.request_site`, and approved `system.configure` requests also write the file. They rewrite it from the validated settings, so omitted defaults appear in the saved file and custom formatting is not kept. See [`@tsugimori/config`](../packages/config/README.md#writing-the-file).

The file holds no secrets. Credentials live in private credential files or the service environment; see [Credentials and environment names](#credentials-and-environment-names).

## Editor support

Add a `$schema` key pointing at [`schema/tsugimori.schema.json`](../schema/tsugimori.schema.json) to get completion and validation in your editor. The gateway ignores the value. In an installed deployment the schema ships with the active app revision:

```json
{
  "$schema": "../app/current/schema/tsugimori.schema.json"
}
```

## Minimal example

```json
{
  "$schema": "../app/current/schema/tsugimori.schema.json",
  "timezone": "Asia/Taipei",
  "platforms": [
    {
      "id": "telegram-main",
      "kind": "telegram",
      "tokenEnv": "TELEGRAM_BOT_TOKEN"
    }
  ],
  "agents": [{ "id": "codex", "kind": "codex" }],
  "exec": { "kind": ["podman", "local-sandbox"] }
}
```

For a fuller starting point, see [`examples/workspace/tsugimori.json`](../examples/workspace/tsugimori.json).

To check a file, run `corepack pnpm exec tsugimori doctor <workspace>`. It loads the configuration, runs the environment checks, and exits with status 1 when a check fails.

## Top-level keys

| Key             | Default                                             | Purpose                                                                                                                                       | Details                                                                                                                                   |
| --------------- | --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `$schema`       | none                                                | Schema path for editors. Ignored by the gateway.                                                                                              | [Editor support](#editor-support)                                                                                                         |
| `name`          | none                                                | Workspace display name (1–100 characters), shown in the admin console header.                                                                 | [Identity, time zone, and locale](#identity-time-zone-and-locale)                                                                         |
| `owner`         | `{}`                                                | Owner native user ID, or a list of IDs with the primary owner first, keyed by adapter ID or platform kind.                                    | [Owner](#owner)                                                                                                                           |
| `notifications` | `{ "startup": true, "privatePlatform": "primary" }` | Startup notice to the owner's direct chat, and which platform takes private owner cards raised in a chat.                                     | [Notifications](#notifications)                                                                                                           |
| `timezone`      | `"Asia/Taipei"`                                     | Time zone for displayed times and new schedules.                                                                                              | [Identity, time zone, and locale](#identity-time-zone-and-locale)                                                                         |
| `locale`        | `"en"`                                              | Gateway language and default reply language: `en` or `zh-TW`.                                                                                 | [Identity, time zone, and locale](#identity-time-zone-and-locale), [Messages and media](messages-and-media.md)                            |
| `storage`       | SQLite at `data/tsugimori.db`                       | Database location.                                                                                                                            | [Storage](#storage)                                                                                                                       |
| `platforms`     | `[]`                                                | Chat platform instances.                                                                                                                      | [Platforms and agents](#platforms-and-agents)                                                                                             |
| `agents`        | `[]`                                                | Agent instances.                                                                                                                              | [Platforms and agents](#platforms-and-agents)                                                                                             |
| `defaultAgent`  | first enabled agent                                 | Agent ID for chats with no selection.                                                                                                         | [Default agent](#default-agent)                                                                                                           |
| `plugins`       | none                                                | Options for workspace plugins, keyed by plugin name.                                                                                          | [Plugins](#plugins)                                                                                                                       |
| `agentWeb`      | `search` and `fetch` on                             | Workspace default for agent web search and gateway web tools.                                                                                 | [Web tools](web-tools.md)                                                                                                                 |
| `context`       | `recentMessages: 30`, summaries on                  | Recent message window and rolling summary settings.                                                                                           | [Memory and context](memory-and-context.md)                                                                                               |
| `records`       | `maxBytes: 2147483648` (2 GiB)                      | Size cap for stored execution records.                                                                                                        | [Records](#records), [Memory and context](memory-and-context.md)                                                                          |
| `stickers`      | none                                                | `stickers.model` selects the vision model for sticker descriptions.                                                                           | [Messages and media](messages-and-media.md)                                                                                               |
| `scheduler`     | see details                                         | Approval thresholds and limits: `minIntervalMinutes` 15 (1–1,440), `maxActivePerUser` 20 (1–1,000), `highCostModels` `[]`.                    | [Scheduler](../packages/scheduler/README.md)                                                                                              |
| `approvals`     | none                                                | `approvals.review` configures the reviewer for `auto-approve` sandbox network mode.                                                           | [Approval review](#approval-review)                                                                                                       |
| `exec`          | none (no sandbox)                                   | Sandbox execution. `kind` lists backends in order of preference, default `["podman", "local-sandbox"]`. Network mode defaults to `allowlist`. | [Sandbox backend](#sandbox-backend), [Podman](../plugins/exec-podman/README.md), [Local sandbox](../plugins/exec-local-sandbox/README.md) |
| `web`           | none (admin UI off)                                 | Admin web UI, tool detail display, `web.media`, and `web.routes`.                                                                             | [Web settings](#web-settings), [Web plugin](../plugins/web/README.md#configuration)                                                       |
| `ingress`       | none (no publication)                               | Public hostnames, audiences, identities, listeners, and the tunnel provider.                                                                  | [Ingress](../packages/ingress/README.md), [Cloudflare Tunnel](../plugins/tunnel-cloudflare/README.md)                                     |
| `preview`       | none (previews off)                                 | Time-limited previews of services in a chat's sandbox.                                                                                        | [Preview](#preview)                                                                                                                       |
| `runners`       | none (every switch off)                             | Per-runner settings by runner ID: `shareHostGh` gives the runner's `pr` jobs the gateway host's `gh` token. Set with `/setup runner`.         | [Runners](runners.md#credentials)                                                                                                         |
| `tickets`       | `staleDays: 7`                                      | Idle days after which `/tickets stale` lists an open ticket.                                                                                  | [Tickets](#tickets), [Tickets guide](tickets.md#cross-ticket-views)                                                                       |
| `update`        | `{ "checkMinutes": 60 }`                            | Interval between update checks for a managed gateway.                                                                                         | [Update](#update), [Launcher](../packages/launcher/README.md)                                                                             |
| `tasks`         | classifier on, progress deleted                     | Model that classifies mentions during running tasks, and whether progress messages stay after a task.                                         | [Tasks](#tasks)                                                                                                                           |
| `replyReview`   | none (off)                                          | Background review of the agent's replies, with its agent, model, ticket and weekly budget.                                                    | [Reply review](#reply-review), [Reply review guide](reply-review.md)                                                                      |

Unknown top-level keys are rejected.

## Owner

`owner` maps an adapter ID (such as `telegram-main`) or a platform kind (such as `telegram`) to the owner's native user ID on that platform, or to a list of IDs. An adapter ID entry takes precedence over a kind entry. A configured owner takes precedence over an owner recorded by pairing.

```json
{
  "owner": {
    "telegram-main": "123456789",
    "line": ["U0123456789abcdef", "Ufedcba9876543210"]
  }
}
```

Every ID in a list is an owner: their messages carry owner trust, and each can use owner-only commands and tools, decide approval cards, answer ticket and runner questions, and write global memory. The first ID is the primary owner, who alone receives owner notices, private approval cards, and other direct messages. A card posted where other owners can see it, such as a group, counts whichever listed owner decides it. A repeated ID counts once at its first position; an empty list or an empty ID is a configuration error. When the gateway rewrites `tsugimori.json`, a list with one ID is written as that ID. Owners change only in this file; there is no chat command to add or remove one.

Most deployments leave `owner` empty and claim ownership by pairing instead. See [Guided setup](guided-setup.md).

## Notifications

| Key                             | Default     | Description                                                                                                                                                                                                                                                                                                                                     |
| ------------------------------- | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `notifications.startup`         | `true`      | Send one startup notice to the owner's direct chat on the primary platform. Turning it on, or changing `owner`, while the gateway runs retries an undelivered notice.                                                                                                                                                                           |
| `notifications.privatePlatform` | `"primary"` | Where a card or prompt that a request in a chat sends to the owner's direct chat goes: `"primary"` sends it from the primary platform; `"origin"` sends it on the platform of the chat where the request was made. Either way, the gateway falls back to the other platforms in config order. See [Owner notices](operations.md#owner-notices). |

The notice content is described in [Operations](operations.md).

## Identity, time zone, and locale

| Key        | Default         | Description                                                                                                                                       |
| ---------- | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`     | none            | Workspace display name, 1–100 characters. The admin console shows it in its header.                                                               |
| `timezone` | `"Asia/Taipei"` | IANA time zone used for `/status`, history timestamps, and new schedules. The gateway rejects names that the runtime does not recognize.          |
| `locale`   | `"en"`          | `en` or `zh-TW`. Sets the language of gateway messages and the default reply language of fresh agent sessions. Changing it starts fresh sessions. |

## Storage

| Key            | Default               | Description                                                                                 |
| -------------- | --------------------- | ------------------------------------------------------------------------------------------- |
| `storage.kind` | `"sqlite"`            | The only supported backend.                                                                 |
| `storage.path` | `"data/tsugimori.db"` | Database file. A relative path resolves from the workspace. Changing it requires a restart. |

See [`@tsugimori/storage-sqlite`](../packages/storage-sqlite/README.md).

## Platforms and agents

`platforms` and `agents` are arrays of plugin instances. Guided setup adds and removes entries for you; see [Guided setup](guided-setup.md). Each plugin README lists the fields specific to its kind.

The first entry in `platforms` is the primary platform. Everything the gateway sends to the owner privately goes to the primary owner's direct chat there: startup, environment, platform, update, and plugin notices, update approval cards, pairing codes sent from setup, and private cards and prompts raised by a request in a chat, such as `workspace.edit` cards, secret prompts from `/setup` in a group, private ticket cards, and LINE push approval cards. Set `notifications.privatePlatform` to `"origin"` to send the cards and prompts raised by a request on the platform of that request instead. When that fails because the platform is not running, has no paired owner or recorded owner direct chat, can only reply, or rejects the send, the gateway tries the next entries in order. Reorder `platforms` to change the primary platform. See [Owner notices](operations.md#owner-notices).

Fields common to every entry:

| Field     | Default  | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| --------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`      | required | Unique within its list. A platform ID is `<kind>-<name>` with the full kind, such as `telegram-main`, `line-5d1dc2`, or `teams-personal-a1b2c3`; the name uses letters, digits, `_`, `.`, and `-` and does not start with `.` or `-`. Platform IDs never contain `:`. Agent IDs use the same characters as a platform name: letters, digits, `_`, `.`, and `-`, not starting with `.` or `-`, and never `:`. The built-in [ticket](tickets.md#the-work-chat) adapter uses `~work`, which no entry can collide with because `~` is not allowed. |
| `kind`    | required | Plugin kind, such as `telegram`, `line`, `teams-personal`, `discord`, `codex`, or `claude-sdk`. An enabled entry must name an installed kind.                                                                                                                                                                                                                                                                                                                                                                                                  |
| `enabled` | `true`   | Set to `false` to keep the entry without starting it. A disabled entry may name a kind that is not installed.                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `options` | none     | Kind-specific options object.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |

Platform entries:

| Kind             | Fields                                                                                                                                                                                           | Reference                                                        |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------- |
| `telegram`       | `tokenEnv` (required when enabled), `richMessages` (default `false`; only Telegram accepts it)                                                                                                   | [Telegram](../plugins/platform-telegram/README.md#configuration) |
| `line`           | `tokenEnv` (default `LINE_CHANNEL_ACCESS_TOKEN`), `secretEnv` (default `LINE_CHANNEL_SECRET`), `replyTokenTtlMs` (1–60,000, default `50000`), `push` (`auto`, `ask`, or `never`; default `auto`) | [LINE](../plugins/platform-line/README.md)                       |
| `discord`        | `tokenEnv` (required when enabled)                                                                                                                                                               | [Discord](../plugins/platform-discord/README.md#configuration)   |
| `teams-personal` | `options.accountMri`                                                                                                                                                                             | [Teams Personal](../plugins/platform-teams-personal/README.md)   |

Agent entries:

| Field         | Default          | Description                                                                                                                                                                                              |
| ------------- | ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `model`       | provider default | Default model for this agent.                                                                                                                                                                            |
| `thinking`    | provider default | Default reasoning effort.                                                                                                                                                                                |
| `serviceTier` | provider default | Default speed tier (what `/fast` changes per chat).                                                                                                                                                      |
| `compactAt`   | `250000`         | Token count at which the agent compacts its session.                                                                                                                                                     |
| `version`     | none             | Codex only: managed release version, such as `1.2.3`; the Codex plugin runs the managed binary for this version. Claude agents refuse it: their CLI version is `plugins["agent-claude-sdk"].cliVersion`. |
| `web`         | `agentWeb`       | Per-agent override of `search` and `fetch`. See [Web tools](web-tools.md).                                                                                                                               |
| `options`     | none             | Codex accepts `asyncCompaction` (default `true`), `command`, and `codexHome`.                                                                                                                            |

See [Codex](../plugins/agent-codex/README.md) and [Claude Agent SDK](../plugins/agent-claude-sdk/README.md) for kind-specific settings and [compaction](../plugins/agent-codex/README.md#compaction).

Chat overrides from `/model`, `/thinking`, and `/fast` take precedence over approved chat workspace settings, then the agent entry, then provider defaults. See [Chat commands](chat-commands.md#command-reference).

## Default agent

`defaultAgent` names the agent used by chats with no selection. When it is omitted, the first enabled agent in `agents` is the default. If the default agent fails to start, chats without their own selection report it as unavailable instead of switching to another agent. Before removing the default agent, set `defaultAgent` to another enabled agent.

## Plugins

`plugins` holds options for workspace plugins, keyed by plugin name, for example `browser-chromium`, `handoff-selkies`, `bitwarden`, `yt-dlp`, or `mail-imap`. Each plugin validates its own options; see its README.

| Field                    | Default | Description                                                                                               |
| ------------------------ | ------- | --------------------------------------------------------------------------------------------------------- |
| `plugins.<name>.enabled` | `true`  | Set to `false` to turn off an installed plugin, including platform and agent plugins and their instances. |

`browser-chromium` and `handoff-selkies` run only when they have an entry, so `"plugins": { "browser-chromium": {} }` turns on anonymous browsing. Names of plugins that are not installed are rejected.

## Credentials and environment names

Options ending in `Env` name a credential, never hold one: `platforms[].tokenEnv`, LINE `secretEnv`, and `ingress.cloudflare.tokenEnv`. Values are environment variable names (letters, digits, and `_`, not starting with a digit).

Guided setup stores credentials in private credential files under the instance's home. At run time the gateway looks up each named credential in the saved file first and falls back to the service process environment, so container deployments can supply credentials as environment variables. Values of variables named by `*Env` options are redacted from recorded tool details. See [Guided setup](guided-setup.md) for credential file locations.

## Records

| Key                | Default              | Description                                                                                                                                         |
| ------------------ | -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `records.maxBytes` | `2147483648` (2 GiB) | Cap for stored transcripts, task input and output, raw payloads, and guideline and summary versions. Checked one minute after startup, then hourly. |

Pruning order and what is kept are described in [Memory and context](memory-and-context.md).

## Approval review

`approvals.review` configures the separate reviewer that can approve sandbox network requests in `auto-approve` mode.

| Key                          | Default                           | Description                                                                                      |
| ---------------------------- | --------------------------------- | ------------------------------------------------------------------------------------------------ |
| `approvals.review.agent`     | the requesting task's agent       | Agent ID that runs the review.                                                                   |
| `approvals.review.model`     | the reviewer agent's review model | Model for the review. Without a usable reviewer or model, the request goes to the owner instead. |
| `approvals.review.timeoutMs` | `30000`                           | Time limit for one review.                                                                       |

See [Automatic approval review](../plugins/exec-local-sandbox/README.md#automatic-approval-review).

## Reply review

A `replyReview` block turns on the background review of the agent's replies; without it nothing is reviewed. `agent` (default: the default agent) and `model` (default: that agent's default model) pick the reviewer, `ticket` names the ticket that collects gateway problems no reply ties to, and `weeklyBudgetUsd` pauses reviews once review runs cost that much over the last 7 days. It is checked before each batch of replies, so the total can exceed it by up to one batch (20 replies or about 150,000 input tokens). See [Reply review](reply-review.md).

## Sandbox backend

`exec.kind` is an ordered list of sandbox backends: `podman` ([Podman](../plugins/exec-podman/README.md)) and `local-sandbox` ([bubblewrap](../plugins/exec-local-sandbox/README.md)). It defaults to `["podman", "local-sandbox"]`. The Linux installer writes the backend you select as a one-item list, such as `["podman"]`.

At startup and on every configuration reload, the gateway runs the checks of each listed backend and uses the first one whose checks pass:

- The log records the choice as `exec.backend_selected` with the full errors of the backends listed before it that were skipped.
- `doctor` shows an `exec` · **Sandbox backend** line naming the backend in use. The checks of skipped backends appear as warnings.
- When no backend passes, the **Sandbox backend** check fails and lists every backend's error, `doctor` exits with status 1, the log records `exec.backend_unavailable`, and shell and file tools stay off.

A single string such as `"kind": "podman"` is not accepted. The first gateway start after upgrading converts it once to a list with the same backend, such as `["podman"]`. Until then, commands other than `tsugimori start` ask you to start the gateway once.

## Tasks

| Key                        | Default                                                           | Description                                                                                                                                                                                   |
| -------------------------- | ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tasks.classifier.enabled` | `true`                                                            | `false` turns the classifier off: a new mention that arrives while a task runs in the same chat is never passed to that task.                                                                 |
| `tasks.classifier.model`   | the default agent's economy model, else the default agent's model | Model that checks whether a new mention only adds to a task already running in the same chat.                                                                                                 |
| `tasks.progress.keep`      | `"delete"`                                                        | `"delete"` shows the latest progress line and deletes the message when the task ends. `"keep"` appends each new line and leaves the message in the chat. A chat setting overrides this value. |

When a mention (or the owner's direct message) arrives while a task runs in the same chat, it starts its own parallel task at once, without waiting for a classifier. That task's context lists the tasks that were already running: who asked, their question, their stage, how long they have run, and their latest progress line. The model decides how to answer. When the new message replaces or cancels the question of a running task, the model stops that task with `task.stop` (see [Stop a task](memory-and-context.md#stop-a-task)) and answers the new message.

At the same time, the default agent asks `tasks.classifier.model` in one tool-free request whether the message only adds to one running task. The classifier has 30 seconds.

- **Supplement**: the message is also passed to that running task, which receives it like a reply to that task. If the new task has not sent anything yet, it ends quietly without a reply, and its task record shows it as cancelled and merged into the other task (`mergedInto`). If it has already replied, both tasks stay.
- **Parallel**: nothing changes; the new task answers on its own. This is also the result when the classifier fails, answers invalidly, does not answer within 30 seconds, or answers after the running task has stopped taking messages.

Replies to a message of a running task bypass the classifier and go to that task. The trace records each classification as `task.classified` with the new task's ID, the decision, the classifier's answer, the running task it named, the model, the number of running tasks, what happened to the new task (`parallelTask`: `ended`, `already-replied`, `already-finished`, or `kept`), and the full error and the reason for any fallback (`timeout`, `failed`, `task-ended`, or `tasks-ended` when every running task ended first).

In `"keep"` mode, an identical consecutive line is skipped, edits follow the same interval as in `"delete"` mode, no closing line is added, the gateway's own status (see [Show progress](messages-and-media.md#show-progress)) is deleted or dropped from the kept lines, and the lines continue in a new message before the message would pass the platform's text length limit, such as 4,096 characters on Telegram. Progress messages need a platform with free push messages that can edit and delete messages; see [Messages and media](messages-and-media.md). The same setting applies to the progress message of a background `exec.run` job, which replies to the source message of the task that started the job (for a job started in a [ticket work chat](tickets.md), it appears where the job's wake-up turn replies), shows the job's label and elapsed time, never its output, and changes at most once a minute.

A chat overrides `tasks.progress.keep` in its `.config/settings.json`, which the agent changes with `workspace.configure` after the owner approves. `agent` holds the chat's default agent `id`, `model`, `thinking` level and `fast` mode (`true` or `false`):

```json
{
  "agent": { "id": "codex", "model": "gpt-5.5", "fast": true },
  "tasks": { "progress": { "keep": "keep" } }
}
```

Earlier releases kept the chat's agent defaults in `.config/agents.json` at the top level, with the agent as `agentId`. At startup, the gateway moves each such file to `.config/settings.json` once with the defaults under `agent` and the agent as `id`, commits the move in the chat's Git history, and records the migration as `chat-settings-file`. The database copy of the settings is converted the same way once, as the `nested-chat-settings` data migration.

## Web settings

The `web` section configures several features. Adding it turns on the admin web UI unless `enabled` is `false`.

| Key                           | Default            | Description                                                                                                      | Reference                                                   |
| ----------------------------- | ------------------ | ---------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `web.enabled`                 | `true`             | Run the admin web UI. Applies at startup.                                                                        | [Web plugin](../plugins/web/README.md#configuration)        |
| `web.listen`                  | `"127.0.0.1:8787"` | Loopback address of the admin UI. Applies at startup.                                                            | [Web plugin](../plugins/web/README.md#configuration)        |
| `web.allowLocalWithoutAccess` | `false`            | Treat direct loopback requests without ingress identity as the owner. For local development. Applies at startup. | [Web plugin](../plugins/web/README.md#configuration)        |
| `web.toolDetails.enabled`     | `true`             | Record tool arguments and results for the console. `false` stops recording new details.                          | [Web plugin](../plugins/web/README.md#configuration)        |
| `web.toolDetails.maxChars`    | `4000`             | Characters the console shows per tool argument or result (minimum 200).                                          | [Web plugin](../plugins/web/README.md#configuration)        |
| `web.media.*`                 | see reference      | `extractors`, `domains`, `maxBytes`, `timeoutMs`, `cleanupDelayMs` for `web.media`.                              | [Web tools](web-tools.md)                                   |
| `web.routes`                  | none               | Named SOCKS5 tunnels for the browser and yt-dlp.                                                                 | [SOCKS5 routes](../packages/egress/README.md#socks5-routes) |

To use `web.routes` or `web.media` without the admin UI, set `"enabled": false`.

`web.routes` maps a route name (1–32 lowercase letters, digits, or hyphens, starting with a letter; `direct` is reserved) to a loopback `socks5` endpoint and a `command` argument array that starts with an absolute executable path. The gateway starts the command on first use, stops it after 10 minutes without connections, and restarts it when its settings change. The full reference and an SSH example are in [`@tsugimori/egress`](../packages/egress/README.md#socks5-routes).

## Preview

Omit `preview` to turn previews off. Add `"preview": {}` to let agents publish time-limited previews of services running in a chat's sandbox. The preview tools also need `ingress` with a preview endpoint; see [Ingress](../packages/ingress/README.md).

| Key                     | Default | Description                                     |
| ----------------------- | ------- | ----------------------------------------------- |
| `preview.maxTtlMinutes` | `60`    | Longest lifetime of a preview, 1–1,440 minutes. |

`/previews` and `/preview close` are described in [Chat commands](chat-commands.md#command-reference).

## Tickets

| Key                 | Default | Description                                                                                                                                 |
| ------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `tickets.staleDays` | `7`     | Days without activity after which `/tickets stale` lists a `discussing`, `todo`, or `in_progress` ticket, 1–365. See [Tickets](tickets.md). |

## Update

| Key                   | Default | Description                                                                                                          |
| --------------------- | ------- | -------------------------------------------------------------------------------------------------------------------- |
| `update.checkMinutes` | `60`    | Minutes between update checks, minimum 5. `/update interval <minutes>` sets it from chat. Changes apply immediately. |

See [`@tsugimori/launcher`](../packages/launcher/README.md).

## Reloading and restarts

The gateway watches the workspace for changes to `tsugimori.json` and applies a valid file without a restart. An invalid file is logged as `config.reload_failed` with the validation message, and the gateway keeps running with the previous settings. At startup, an invalid file stops the gateway from starting.

| Change                                                                                                                                                                                                               | Effect                                                                                                                                                                                                                     |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Add, remove, enable, or disable a platform or agent                                                                                                                                                                  | The instance attaches or detaches.                                                                                                                                                                                         |
| Edit a platform or agent entry                                                                                                                                                                                       | That instance restarts with the new settings, and its running tasks stop. Editing an agent entry clears that agent's stored sessions unless only `compactAt` changed, so the next turn rebuilds context from chat history. |
| `exec` added or removed, a change of the backend in use, or a change to `denyRead` or (with Podman) `idleMinutes`, `limits`, or `locale`                                                                             | The sandbox is replaced. Running tasks and sandbox runs stop on every platform.                                                                                                                                            |
| `exec.network.mode`                                                                                                                                                                                                  | Applies to the next request. Pending sandbox approvals that no longer match are closed.                                                                                                                                    |
| `web.routes`                                                                                                                                                                                                         | Changed or removed routes stop and close their connections. Unchanged routes keep running.                                                                                                                                 |
| `plugins`                                                                                                                                                                                                            | Plugins reload their options. A plugin that becomes disabled shuts down.                                                                                                                                                   |
| `ingress`                                                                                                                                                                                                            | Publications and the webhook listener are reapplied.                                                                                                                                                                       |
| `update.checkMinutes`                                                                                                                                                                                                | The launcher reschedules its checks.                                                                                                                                                                                       |
| `owner`, `notifications.startup`                                                                                                                                                                                     | An undelivered startup notice is retried.                                                                                                                                                                                  |
| `context`, `scheduler`, `stickers`, `tasks`, `records`, `preview`, `tickets`, `approvals`, `agentWeb`, `defaultAgent`, `locale`, `timezone`, `name`, `notifications.privatePlatform`, `web.media`, `web.toolDetails` | Read when next used.                                                                                                                                                                                                       |
| `storage.path`                                                                                                                                                                                                       | Requires a restart. The whole reload is rejected, so other changes saved with it also wait for the restart.                                                                                                                |
| `web.enabled`, `web.listen`, `web.allowLocalWithoutAccess`                                                                                                                                                           | Apply at the next start.                                                                                                                                                                                                   |

To restart the service, see [Operations](operations.md).

## Listener addresses

Three loopback listeners can run, and each needs its own address:

| Listener              | Setting                 | Default          | Active when                                                                                                           |
| --------------------- | ----------------------- | ---------------- | --------------------------------------------------------------------------------------------------------------------- |
| Admin web UI          | `web.listen`            | `127.0.0.1:8787` | A `web` section exists and `web.enabled` is not `false`.                                                              |
| Ingress origin router | `ingress.listen`        | `127.0.0.1:8788` | `ingress.provider` is set.                                                                                            |
| Webhook listener      | `ingress.webhookListen` | `127.0.0.1:8789` | `ingress.provider` is set and either `ingress.endpoints.webhooks.hostname` is set or an enabled LINE platform exists. |

All three accept only `127.0.0.1:<port>` or `[::1]:<port>`. When two active listeners share an address, `doctor` fails its **Listener addresses** check, the gateway rejects the configuration (at startup or on reload), and guided ingress setup refuses to save.

## Changing settings from chat

The `system.configure` agent tool changes gateway settings in one batch after the owner approves a card. Ask the agent in chat, for example "switch the default agent to claude and turn off startup notices". The card shows the agent's one-line summary and each setting with its current and requested value, with `(unset)` for a missing value.

Settings available to `system.configure`:

| Path              | Settings                                                                                                                            |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Top level         | `defaultAgent`, `locale`, `name`, `timezone`                                                                                        |
| `notifications`   | `notifications.startup`                                                                                                             |
| `context`         | `context.recentMessages`                                                                                                            |
| `context.summary` | `enabled`, `maxBatchChars`, `maxMessageChars`, `maxMessages`, `minIntervalMinutes`, `minMessages`, `model`, `thinking`, `timeoutMs` |
| `stickers`        | `stickers.model`                                                                                                                    |
| `scheduler`       | `highCostModels`, `maxActivePerUser`, `minIntervalMinutes`                                                                          |
| `preview`         | `preview.maxTtlMinutes`                                                                                                             |
| `records`         | `records.maxBytes`                                                                                                                  |
| `update`          | `update.checkMinutes`                                                                                                               |
| `plugins`         | `plugins.agent-claude-sdk.cliVersion` ([Claude CLI version](../plugins/agent-claude-sdk/README.md#claude-cli-version))              |
| `replyReview`     | the whole block, `agent`, `model`, `ticket`, `weeklyBudgetUsd`                                                                      |
| `agents.<id>`     | `model`, `thinking`, `serviceTier`, `compactAt`, `enabled`, `version` (Codex only)                                                  |
| `platforms.<id>`  | `richMessages` (Telegram only)                                                                                                      |

How a request works:

- Each change names a path as an array, such as `["agents", "claude", "model"]`, and either sets a `value` or sets `delete: true` to remove the key and restore its default. A batch holds up to 30 changes, and a path can appear only once.
- `["replyReview"]` with an object value turns [reply review](reply-review.md) on, and with `delete: true` turns it off. Setting or deleting one of its keys, such as `["replyReview", "weeklyBudgetUsd"]`, keeps it on, because the block's presence is what turns it on; setting a key when the block is missing creates the block and turns it on. The reviewer reads the setting at its next check, at most a minute later, without a restart.
- The requested values are checked against the configuration schema before the card is sent; an invalid value fails the request with the schema error and no card is sent. They are checked again when the approved change is saved.
- `agents.<id>` and `platforms.<id>` must name an existing instance. The tool cannot add or remove instances.
- `clearChatOverrides: true` clears the provider, model, thinking, and speed overrides of every chat, so all chats follow the configured defaults. It can be sent alone or with changes.
- After approval, the gateway applies the changes to the current file, validates the whole configuration, saves it, and reloads. An invalid result is reported to the agent and nothing is saved. If an instance removal is in progress, the settings are saved and take effect after it finishes.
- The reload rules above apply. For example, changing `agents.<id>.model` restarts that agent and clears its stored sessions.
- Setting `preview.maxTtlMinutes` in a workspace without a `preview` section creates the section, which turns previews on.

Settings outside this list stay with the owner, who edits `tsugimori.json` directly. These include `owner`, `storage`, `plugins`, `exec`, `web`, `ingress`, `approvals`, `agentWeb`, `tasks`, credentials and `*Env` names, and instance fields other than those listed. The tool tells the agent to ask the owner when a request touches them. Approval handling in general is described in [Chat commands](chat-commands.md#approvals).
