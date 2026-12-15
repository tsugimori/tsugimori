# Memory and context

This guide explains what the agent sees on each turn and what it remembers between turns: the workspace layout, rules and skills, memory files, sessions and parallel tasks, rolling summaries, history tools, retries, and execution records. It is for workspace owners and operators who want to shape the agent's behavior or understand why it answered the way it did.

For how replies, media, and stickers reach the chat, see [Messages and media](messages-and-media.md). For command syntax, see the [command reference](chat-commands.md#command-reference).

## Workspace layout

The deployment workspace (`ws` in a standard install) holds configuration, data, and the files the agent reads. Keep it separate from the framework checkout.

| Path                            | Purpose                                                                                                                                                                                            |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tsugimori.json`                | Validated JSON configuration. See [Configuration](configuration.md).                                                                                                                               |
| `data/tsugimori.db`             | Default SQLite database. `init` creates the directory and applies migrations.                                                                                                                      |
| `AGENTS.md`                     | Workspace-specific habits and tone.                                                                                                                                                                |
| `SOUL.md`                       | Agent identity and persona.                                                                                                                                                                        |
| `WORDING.md`                    | Writing rules for every output.                                                                                                                                                                    |
| `platform-guides/<kind>.md`     | Optional rules for one platform kind, such as `platform-guides/telegram.md` or `platform-guides/line.md`.                                                                                          |
| `skills/<name>/SKILL.md`        | Workspace skill, listed to the agent and read on demand with `guide.read`.                                                                                                                         |
| `memory/global.md`              | Workspace-wide notes about the agent, sourced from the owner's own statements.                                                                                                                     |
| `chats/<adapter-id>/<chat-id>/` | Per-chat working directory with `memory/`, `rules/`, `skills/`, `.config/settings.json`, and `.config/permissions.json`. Directory names are percent-encoded; see [path encoding](#path-encoding). |
| `permissions.json`              | Optional file for chat operator grants that follow a user across chats on their adapter, and for system operator grants.                                                                           |
| `agents/<id>/home`              | Default per-agent login homes. Managed runtime files, such as Codex releases, live in `runtime/` next to the workspace, not inside it.                                                             |

### Path encoding

One rule turns an ID into a directory or file name everywhere: chat directories, person memory files, and the adapter part of permission keys. Letters, digits, and `-_.!~*'()` stay as they are, and every other character is percent-encoded, including `:`. The IDs `.` and `..` become `%2E` and `%2E%2E`. Platform IDs such as `telegram-main` need no encoding, so a Teams chat `19:abc@thread.v2` on `teams-personal-a1b2c3` lives in `chats/teams-personal-a1b2c3/19%3Aabc%40thread.v2/`. A person file whose encoded name is longer than 200 bytes uses `@sha256-<hash>.md`.

When Git is available, each chat directory has its own Git repository. The gateway commits chat rule, skill, memory, and agent-setting changes there under the requesting user's native ID. Without Git, the Git health check fails and recording is disabled.

## Rules

Rules are Markdown files that the gateway loads into each agent session. They apply in specificity order: workspace files (`AGENTS.md`, `SOUL.md`, `WORDING.md`), then `platform-guides/<kind>.md`, then the chat's `rules/*.md`. Chat rules take precedence over platform and workspace rules. Only Markdown files directly inside the chat's `rules/` directory are loaded, in file name order.

Keep `AGENTS.md` focused on workspace-specific habits and tone. The framework adds its own authorization guidance (see [Context assembly](#context-assembly)), so the workspace files do not need to restate who may authorize what.

### Change rules from chat

Ask the agent to remember a chat-wide instruction and it saves the instruction in `rules/<name>.md` with `rules.write`. The same tool saves repeatable procedures as chat skills in `skills/<name>/SKILL.md`. Changes take effect on the next turn.

| Tool                  | Who can use it                                                                                                            | What it changes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rules.write`         | Applies directly for the owner and for members with the `rules` grant. Others get an approval card.                       | Creates, replaces, or deletes (`delete: true`) one Markdown file under the chat's `rules/` or `skills/`, up to 1 MB of UTF-8 text. A `SKILL.md` must have valid frontmatter.                                                                                                                                                                                                                                                                                                                                                                 |
| `workspace.edit`      | Verified owner only. The owner or a system operator with `workspace` approves the card. Not available to scheduled tasks. | Changes 1–20 workspace guideline files in one batch: `AGENTS.md`, `SOUL.md`, `WORDING.md`, `skills/<name>/**`, `platform-guides/*.md`, and `references/**`. In a Git workspace, the gateway commits the batch with the summary as the message.                                                                                                                                                                                                                                                                                               |
| `workspace.configure` | Any member can request it; the owner approves the card.                                                                   | Changes the chat's settings: the default agent `id`, `model`, `thinking` level, and `fast` mode under `agent`, and `tasks.progress.keep`. Only the fields sent change, and `null` clears a field. The gateway saves the approved settings to `.config/settings.json` and SQLite and commits them to the chat's Git history when recording is enabled. The next turn starts a fresh session only when the chat's effective agent changes, or its model, thinking level or fast mode changes and the agent cannot apply that setting per turn. |

When several tasks run in one chat, memory, rule, and skill writes take the chat lock and compare the file's SHA-256 with the version the writing task saw at its start, when it last read the file, or when it last wrote it. Reads count from `memory.view` and from the agent's own tools: the Claude connector reports each `Read` before it runs, and the Codex connector reports the files Codex parses as read by a starting shell command, such as `cat` or `sed -n`. Codex runs the command without waiting for the gateway, so its report can arrive a moment after the read. Claude `Grep` and `Glob`, Claude `Bash`, and Codex commands that Codex cannot parse as reads do not count. If another task changed the file in between, the write fails with a request to read the file again, and the trace records `task.write_conflict`. Nothing is hashed when a task starts: just before a task writes such a file, the gateway keeps the file's current hash for every other running task of the chat that has no newer version on record, so a task that runs alone hashes nothing. A memory save that only adds a bullet is not compared, because it cannot overwrite another task's change. Other files the agent edits are not locked: when tasks run side by side, the gateway records the chat directory when the later task starts, starts that task's agent once the record is done, and compares it after each task to record files that changed while both tasks ran as `task.file_overlap` in the trace and the log, and in the result of the task that ended later, which the admin task page shows.

See [Operators and grants](chat-commands.md#operators-and-grants) and [Approvals](chat-commands.md#approvals) for grants and approval cards.

## Skills

A skill is a folder with a `SKILL.md` file that describes a repeatable procedure. The agent sees the list of skills on every turn and reads a skill's file with `guide.read` before a matching task.

Put shared skills in `skills/<name>/SKILL.md` and chat skills in `chats/<adapter-id>/<chat-id>/skills/<name>/SKILL.md`. A chat skill with the same name takes precedence in that chat.

Start each file with YAML frontmatter. Set `name` to the folder name, which must be lowercase and hyphenated, and write a one-line `description` that says when to use the skill. Put the procedure below the closing delimiter.

```markdown
---
name: search-memes
description: Find and send a meme image, including SpongeBob frames.
---

Look for a matching frame in the shared captions before searching the web.
```

The example workspace includes the full [meme search skill](../examples/workspace/skills/search-memes/SKILL.md).

How the gateway handles skills:

- It discovers new and changed skills on the next turn and logs invalid ones (`skills.invalid`) instead of listing them.
- It lists up to 50 skills, sorted by name, and logs `skills.cap_exceeded` when there are more. Descriptions are capped at 200 characters.
- `guide.read` reads `SKILL.md` and other files in the same skill folder. Reads are limited to the workspace skills and the current chat's skills, and files over 64 KiB are truncated.
- Folders whose names start with `.` are ignored.

### Skills bound to tools

A skill can name the tools it covers in a `tools` line of its frontmatter, separated by commas:

```markdown
---
name: research
description: Check primary sources before answering factual questions.
tools: web.fetch, WebSearch
---
```

The first time in a turn that the agent successfully calls one of those tools, the gateway adds the skill's text to that call's result, unless the turn already read the skill with `guide.read` or got it with another tool's result. Later calls in the same turn come back unchanged, and tools no skill declares are never changed. The next turn starts over. Skills resolve as in `guide.read`: a chat skill replaces the workspace skill of the same name, so a chat copy without a `tools` line turns the binding off in that chat. The log records each attachment as `skills.attached`, and the record of a gateway tool call keeps the result as the agent saw it.

| Tool                                                       | Claude                                              | Codex         |
| ---------------------------------------------------------- | --------------------------------------------------- | ------------- |
| Gateway tools, such as `web.fetch` or `job.start`          | Yes, as a `skills` list next to the original result | Yes, the same |
| Built-in tools, such as Claude `WebSearch`, `Read`, `Bash` | Yes, as context added after the tool result         | No            |

Gateway tool results carry the skills as `{ "result": …, "skills": [{ "path", "content" }] }`. Claude's built-in tools get the text through the SDK's `PostToolUse` hook, so a tool name in the `tools` line must match Claude's own name, such as `WebSearch`. The Codex app-server reports its built-in tools, such as web search, commands and file changes, only after they ran and takes no changed result for them, so Codex built-in tools are not supported. A failed call attaches nothing and does not count as the first call.

### Upgrade note: writing guides

Deployments that kept chat, document, and code writing guides in a table in `AGENTS.md` should move them into skills: `skills/writing-chat/SKILL.md`, `skills/writing-document/SKILL.md`, and `skills/writing-code/SKILL.md`. Add frontmatter to each and remove the old guide table from `AGENTS.md`.

## Memory

The agent keeps short Markdown notes at three scopes. Each entry is a single bullet that ends with a source tag the gateway adds.

| Scope  | File                                                 | Limit          | Use it for                                                                       |
| ------ | ---------------------------------------------------- | -------------- | -------------------------------------------------------------------------------- |
| Global | `memory/global.md` in the workspace                  | 4 KiB          | The agent's identity, character details such as its birthday, standing defaults. |
| Chat   | `chats/<adapter-id>/<chat-id>/memory/chat.md`        | 4 KiB          | Durable facts about the chat, agreed ways of working, and open commitments.      |
| Person | `chats/<adapter-id>/<chat-id>/memory/people/<id>.md` | 2 KiB per user | Preferences and facts a person shared about themselves.                          |

Every file is one document in sections, in this order; empty sections are left out. The headings follow the workspace `locale`:

| Section                    | `en` heading                 | `zh-TW` heading |
| -------------------------- | ---------------------------- | --------------- |
| People and relationships   | `People and relationships`   | `人物與關係`    |
| Preferences and agreements | `Preferences and agreements` | `偏好與約定`    |
| Ongoing matters            | `Ongoing`                    | `進行中的事`    |
| Other background           | `Other background`           | `其他背景`      |
| New bullets                | `To sort`                    | `待整理`        |

```markdown
## 人物與關係

- 小明的女兒是小美 (2026-12-02, msg 512)

## 進行中的事

- 小明一家 12/18 出發去沖繩（到 2026-12-22） (2026-12-10, msg 540)

## 待整理

- 小美想學畫圖 (2026-12-14, msg 570)
```

A bullet is one fact in about 50 characters, with names instead of platform IDs and absolute dates instead of relative ones. A bullet that matters only until a date ends with `（到 YYYY-MM-DD）` or `(until YYYY-MM-DD)`. Once that date has passed in the workspace `timezone`, the gateway deletes the bullet without asking a model: it leaves the bullet out of the context at once and removes it from the file in the background, or with the next write. A line outside a known section, or without a source tag, is malformed: the gateway logs `memory.malformed_bullet` and ignores it.

Person files are named by the encoded native user ID. When the encoded ID exceeds 200 bytes, the file name is `@sha256-<hex>.md`. A file over its limit is left out of the context until it is trimmed.

### What the agent saves

In an addressed turn, the agent saves and consolidates durable preferences, chat facts, and open commitments with `memory.save` and `memory.edit`. It reuses existing bullets and drops obsolete ones. `memory.save` adds a bullet to the `To sort` section, where it takes effect at once; the next background consolidation sorts it into the document. `memory.edit` keeps a bullet in its section, and `memory.view` returns the bullets by section. Chat and person bullets record the source date and message ID:

```markdown
- Prefers answers in English (2026-12-02, msg 42)
```

The text never repeats what the source tag holds, such as the date it was said or a message ID.

Global notes come only from the owner's own statements or corrections. The gateway checks that the source message's platform sender ID is the owner's for every global write. Forwards, quotes, chat-specific details, other people's information, and private chat material unrelated to the agent stay out of global notes. A global bullet also names the source chat:

```markdown
- Agent birthday is 2001/01/22 (2026-12-02, msg 42, chat telegram-main/123)
```

A bullet saved in a scheduled turn names the schedule run as its source message: `msg schedule:<schedule-id>:<due-at>`, where `<due-at>` is the run's due time in Unix milliseconds.:

```markdown
- Agent likes tea (2026-12-06, msg schedule:0f8e2c4a-6b1d-4e7a-9c3f-2d5b8a1e7f60:1796544000000, chat telegram-main/123)
```

You can move existing eligible bullets into `memory/global.md` by hand; add the source chat to each. Edit `SOUL.md` by hand for the agent's persona.

Forwarded messages cannot change memory. A scheduled turn acts as the schedule's principal: the person who created it, or the operator whose delegated edit is in effect. An edit by the creator or the owner does not change the principal, and an operator's edit that the owner approves keeps the operator as principal. The gateway checks that person's current rights when the schedule fires, and the turn then uses memory as if that person had sent the prompt in the schedule's chat, including their own person memory, the chat memory, memory grants, and owner checks. A schedule whose principal is the owner therefore has the same memory authority as a live owner turn, including global writes and other chats' memory. If the person can no longer run the schedule there, it does not fire, and a fired turn still waiting behind other tasks is cancelled before it starts. A scheduled turn that delivers to another chat, and a background job that wakes the agent, get no memory source and can only read global notes. A bot that addresses the agent is treated like any other sender: it can save to its own person memory and to the chat memory under the same permission checks.

### What the agent sees

Global notes appear first, then the chat's shared notes, then the notes of up to eight people: the sender and the most recent senders in the recent message window. Groups, direct messages, scheduled turns, and background consolidation can use global notes. A scheduled turn that delivers to another chat loads only global notes. Incognito turns skip memory.

In a thread of a platform that declares `threadsFollowParent`, such as a Telegram topic or a Discord thread, the parent chat's shared notes come after the thread's own as a read-only `parent-chat` block. Memory tools in the thread write the thread's own notes; editing or deleting a bullet that only the parent chat's notes hold fails with a message to change it from the parent chat. A change that drops a bullet from the parent chat's notes starts the sessions of its threads anew as well. See [Threads and topics](chat-commands.md#threads-and-topics).

Each of these blocks holds the complete notes of one scope: global, the chat, the parent chat of a thread, or one person. A fresh session gets every block. A continued session gets a block only when its scope changed since the session last got it, and then gets the complete new version of that scope at the start of the turn's new content; the agent's guidance says the latest block of a scope replaces earlier ones. The session stores a SHA-256 of each block it holds for this comparison. After a compaction, whether the agent compacted on its own or after `/compact`, the next turn sends every block again, because the compacted session may no longer hold them. The trace records a `memory.context` event for each turn that loads memory, with the scopes sent and how many unchanged blocks were left out.

### When a memory change starts a new session

| Change                                                                                                                        | Session                                                                    |
| ----------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `memory.save` or `memory.edit` that keeps every earlier bullet of the file, such as a plain save, in an addressed turn        | Continues; the next turn gets the scope's new version.                     |
| `memory.save` or `memory.edit` that removes or rewrites an earlier bullet, including `drop` and an edit of an existing bullet | Starts anew on the next turn, so the old text is no longer in the context. |
| A background or `/memory reorganize` rewrite that drops or rewrites an earlier bullet                                         | Starts anew on the next turn.                                              |
| `memory.delete`, including deleting a whole person file                                                                       | Starts anew on the next turn.                                              |

A change to global notes that starts anew does so in every chat that is not incognito. Removing an expired bullet does not start anew: the scope's next block, without the bullet, replaces the earlier one.

### View and forget

| Request                      | Tool                            | Who                                                               |
| ---------------------------- | ------------------------------- | ----------------------------------------------------------------- |
| See your own entries         | `memory.view`                   | Anyone.                                                           |
| See global notes             | `memory.view` with global scope | Anyone.                                                           |
| See other people's entries   | `memory.view`                   | Owner, or members with the `memory` grant.                        |
| List the chat's memory files | `memory.view` with `list: true` | Owner, or members with the `memory` grant.                        |
| Forget a fact or everything  | `memory.delete`                 | Anyone for their own entries; owner or `memory` grant for others. |
| Access another chat's memory | Any memory tool with `chatId`   | Owner only.                                                       |

Ask the agent to forget a specific fact or everything about you in this chat. `memory.delete` applies immediately, and "forget everything about me" deletes your whole person file. Memory tools need no approval.

Memory changes appear in the task record, which `/api/task` returns and the [admin console](../plugins/web/README.md)'s task page `/task/<id>` shows. Chat and person changes also appear in the chat's Git history with sender and message attribution. `/api/memory/global` returns the global notes, and the task record shows them in task context when they were loaded.

### Background consolidation

Background consolidation rewrites a chat's memory as whole documents without anyone addressing the agent. It is on by default in allowlisted chats. Send `/memory` to see its status. The owner and operators with the `/memory` command grant can change it with the buttons, `/memory on`, or `/memory off`.

A pass reads the chat's complete notes, the notes of everyone who spoke in the batch, and the batch's messages, and writes back whole files with `memory.rewrite`. Each rewritten file is one coherent document: duplicates merged, long or chained bullets rewritten as short ones, outdated, expired and one-off bullets dropped, and the `To sort` section sorted into the other sections. A file that needs no change is not rewritten. Every bullet keeps a source: either the existing bullets it restates or merges, whose latest source tag it takes, or the new message that states it.

| Behavior        | Value                                                                                                                                                                                                                                                                                                 |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Trigger         | 50 new messages, or 30 minutes of quiet after the latest new message. A batch in which nobody spoke, such as one holding only the agent's replies, runs no pass; the gateway moves past it and logs `memory.batch_skipped`.                                                                           |
| Rate limit      | Up to 12 passes per chat in 24 hours.                                                                                                                                                                                                                                                                 |
| Time limit      | 2 minutes per pass.                                                                                                                                                                                                                                                                                   |
| Failed passes   | Retried after 30 minutes. After two failures, the gateway skips that batch.                                                                                                                                                                                                                           |
| Session         | Ephemeral, using the chat's routed agent, with access only to `memory.rewrite`.                                                                                                                                                                                                                       |
| Messages read   | Messages from chat participants, each with its date in the workspace `timezone`. When a message replies to an agent message, that message comes along as context; it is never a source. In a ticket work chat, copies of other chats' messages are skipped, because their own chats consolidate them. |
| Skipped content | Incognito messages and threads, forwards, and messages from other chats.                                                                                                                                                                                                                              |
| Output          | Nothing is sent to the chat. Each pass is recorded as a memory task in `/api/tasks`.                                                                                                                                                                                                                  |

A pass reads and may rewrite global notes only when the batch holds a message from the owner, and adds a global bullet only from an owner message about the agent itself. A way of working the owner adopts for this chat, including one for the whole chat from now on, goes into the chat's `Preferences and agreements`; a background pass never writes rules. A person's file takes only that person's own statements.

Before it writes a file, a pass compares the file with the version it read. When the file changed in the meantime, for example because an addressed turn saved a bullet, the pass writes nothing to that file and gets the current version to rewrite again, so a bullet saved during the pass is never lost. Consolidation runs even with `/trigger off`. With consolidation off, addressed turns can still read, save, and forget memory.

### Reorganizing all memory

`/memory reorganize`, from the owner, rewrites every memory file in the workspace once: global notes and every chat and person file. It is meant for after an upgrade that changes how memory is written, and it can run again at any time.

1. The gateway copies every memory file to `data/backups/memory/<stamp>/`, under its workspace-relative path, for example `data/backups/memory/2026-12-15T09-30-00Z/memory/global.md` and `data/backups/memory/2026-12-15T09-30-00Z/chats/line-main/C123/memory/chat.md`. The snapshot is outside every chat directory, the sandboxes and runner jobs cannot read `data/backups`, and update pruning leaves it alone. If the snapshot fails, nothing is reorganized.
2. It replies with the stamp and the number of files, and rewrites the files one at a time. Each pass sees only its own file, with no messages, and uses the routed agent of the file's chat; global notes use the agent of the chat where the command was sent. Each pass is a memory task in `/api/tasks`.
3. It replies with the stamp, how many files it rewrote, and which failed.

`/memory reorganize stop` stops after the current file and reports what was done. Only one reorganization runs at a time.

To undo a reorganization, copy the snapshot back on the gateway host, as the user that runs the gateway, from a shell or a `host` runner. Container runners cannot do it, because they cannot read `data/backups` or write the workspace. Replace the workspace path and the stamp:

```sh
workspace=/path/to/workspace
stamp=2026-12-15T09-30-00Z
cp -a "$workspace/data/backups/memory/$stamp/." "$workspace/"
```

This puts back every file in the snapshot, including files a later turn changed. A file created after the snapshot stays; delete it by hand if needed. Chat and person files also keep their history in each chat's Git repository; global notes have none, so the snapshot is their only earlier version. The restored notes reach a running session with its next turn, because a changed scope is sent again.

## Sessions

The gateway resumes the chat's existing agent session when possible and sends only the chat content that arrived since the previous turn. Job wake-ups and update results, such as a runner job that finishes, asks a question, or stops, continue the chat's session the same way, and the next regular turn continues the session they saved. Each turn still gets the rights of its own sender. A scheduled agent task starts its own session and leaves the chat's session alone. It falls back to a fresh session, built from stored history, in these cases:

- You switch agents, or change an option that needs a fresh session.
- `/new` starts a new session.
- `workspace.configure` changes the chat's effective agent, or a model, thinking or fast setting the agent cannot change per turn.
- Session instructions change (see below).
- More than an hour has passed since the turn that last saved the session ended. The provider's prompt cache has expired by then, so resuming would send the whole session again; the fresh session gets the rolling summary and recent messages instead. Tool results and reasoning from the old session do not carry over; the agent reads older messages through the [history tools](#history-tools). The task record shows the reason `idle`, and the trace records `session.reset` with the idle time. Job wake-ups follow this rule too; scheduled agent tasks are not affected.
- A memory change removes or rewrites earlier notes (see [When a memory change starts a new session](#when-a-memory-change-starts-a-new-session)).

Settings resolve in this order: chat overrides, then approved chat workspace settings, then the agent entry in `tsugimori.json`, then provider defaults. Codex and Claude can change model, thinking, and fast settings on the next turn of an existing session.

Manual `/compact` waits for the chat's running tasks to finish so it can update the stored session. Provider-side session compaction is separate from rolling summaries; see [Codex compaction](../plugins/agent-codex/README.md#compaction) and [Claude compaction](../plugins/agent-claude-sdk/README.md#compaction).

### Instruction changes reset the session

Each session records a hash of its instructions. The hash covers session guidance, including `AGENTS.md`, rules, the workspace skill list and the contents of listed skills, and the workspace locale. When the hash changes, the next regular turn starts a fresh session that loads the rolling summary and recent messages, as after `/new`. The gateway records the reset in the task record without sending a chat notice. Sessions saved before instruction hashes existed restart once after upgrading.

### Prompt layout

Claude keeps workspace and platform guidance and the workspace skill list in the system prompt across chat turns. Gateway tools that most turns do not use are deferred: Claude sees only their names and one-line summaries until it loads a definition, which keeps the fixed start of each turn smaller. See [Deferred tools](../plugins/agent-claude-sdk/README.md#deferred-tools). Both the Claude and Codex adapters put trusted instructions for a single turn after the conversation input, in a delimited section. Data built for a single turn, such as the ticket and ticket state blocks, decision review findings, and the record a `/review` turn reviews, reaches that turn's input in a fresh and in a resumed session alike, marked as untrusted data. Each turn builds it anew, so a resumed session does not get an earlier turn's blocks again.

## Parallel tasks

Each chat runs up to three tasks at once by default, including scheduled agent tasks. Tasks above the limit wait in arrival order.

| Command             | Effect                                                |
| ------------------- | ----------------------------------------------------- |
| `/parallel`         | Show the chat's limit and how many tasks are running. |
| `/parallel <1–10>`  | Set the limit. `/parallel 1` runs one task at a time. |
| `/parallel default` | Restore the default of three.                         |

Lowering the limit lets running tasks finish and applies to the next start. Cancelled tasks free their slots immediately, even while they shut down.

A task that has to wait shows feedback at once:

- The typing indicator starts, or keeps going if another task already shows it, and stays on until the task starts and its own indicator takes over.
- Where the platform can set and clear the bot's status reaction, such as Telegram, the source message gets a waiting reaction (😴 on Telegram, whose bots cannot use ⏳).
- Elsewhere, where progress messages work, the task's progress message replies to the source message with the queue position, for example `Queued, 2 tasks ahead` or `排隊中，前面還有 2 個任務`. The tasks ahead are the running tasks plus the queued tasks before it, counted when the task is queued. The gateway also uses this text when the source message cannot take the reaction.
- When the task starts, the reaction is cleared and the queued message is deleted; progress during the run uses a new progress message. A queued task that is stopped, withdrawn, or merged into a running task is cleaned up the same way.
- A scheduled task has no source message to mark, so it shows only typing while it waits.

The trace records a `task.queued_feedback` span per queued task with `queuePosition`, `tasksAhead`, the feedback shown (`reaction`, `progress`, `typing`, or `none`), and `receivedToFeedbackMs`. When the task starts or ends before the reaction or text is shown, the span has status `error` and `reason: "ended-before-shown"`. Setting and clearing the reaction is traced as `task.queue_reaction`.

How overlapping tasks share the session:

- A regular task that overlaps another task able to save the same session uses a fork of the stored session when the connector supports forks. Otherwise it assembles context for a fresh session.
- Job wake-ups take part like regular tasks. Scheduled agent tasks, `/ask`, `/btw`, and private incognito threads do not block a regular task from resuming its stored session.
- A task saves its session only if no overlapping task has saved a newer one since it started. Later turns pick up chat replies that session has not yet seen.
- A reply that qualifies as a supplement joins the newest running task it can supplement.
- A new mention without a reply starts in parallel at once and sees the running tasks in its context, including what each has done so far. A classifier checks alongside whether it only adds to one of them; if so, that task also receives it, and the new task ends quietly unless it has already replied. See [Tasks](configuration.md#tasks).
- Each task replies to its own source message.

### What parallel tasks see of each other

Tasks that run at the same time in one chat are told what the others do, so they do not open a second ticket, record a decision twice, or undo each other's work.

An entry is recorded when a task:

- completes a gateway tool call that is not read-only, such as `ticket.open`, `job.start`, `job.cancel`, `workspace.edit`, `task.stop`, or a memory write, or
- sends a message or its final reply to the chat.

Each entry holds the acting task's ID, its request (up to 60 characters), and the action (up to 200 characters). A tool call shows the tool name, the identifying fields of its result such as IDs, titles, and branches, and its arguments as compact JSON with long strings shortened, for example `ticket.open {"id":16} {"title":"Fix the co-author line"}`. Secrets are redacted as in the recorded tool details. A memory tool shows only its name and target, never the content. A sent message shows as `sent: <text>`, and a final reply as `replied: <text>`.

Every other task still running in the chat receives the entry before its next model step:

- An agent that accepts context mid-run, such as Claude and Codex, receives it the way it receives follow-up messages: during its next tool call, or at the start of its next pass.
- Any other agent receives the pending entries in the result of its next gateway tool call, under `otherTasks`.

The entries arrive as untrusted data in `<untrusted_task_activity>`, with an instruction not to repeat or undo them, to use the ticket, job, or decision they created, to say in one short line when the request is already covered, and to reconcile a conflict and say what was done. The list of running tasks that a new mention sees at its start holds the same actions for each task under `actions`.

One delivery holds at most the 10 newest entries and a count of the older ones (`earlierActions`). A task is never told about its own actions, and nothing is delivered to a task that has ended. Tasks share entries only inside the same chat and the same incognito window, and a work chat turn limited to one source chat shares only with turns limited to the same source.

The trace records each delivery as `task.activity_delivered` with the receiving task's ID, the number of entries (`entries`), the number left out (`omitted`), the acting tasks (`fromTasks`), and how it arrived (`via`: `context`, `pass-start`, or `tool-result`).

### Stop a task

Reply `/stop` to a task's source message, to a supplement it absorbed, or to a progress message or reply the bot sent for it. This stops the matching work, including a queued task for that message. Send `/stop` on its own to stop all running tasks and clear the queue, subject to the sender's permissions.

The agent can stop another running or queued task in the same chat with `task.stop`, by the task ID listed in its context, for example when a new message replaces the question of a running task. It follows the same permissions as `/stop` for the person whose message the agent is answering: their own tasks always, and other people's tasks or scheduled tasks only for the owner and operators with the `/stop` grant. The trace records the stop as `task.stopped` with the ID of the task that stopped it.

### Withdrawn messages

When a person withdraws or deletes a message and the platform reports it, the gateway cancels the task started by that message in the same chat. A queued task is removed before it runs. A running task stops, and its pending output, such as the final answer, is not sent. Approval cards the task was waiting on are withdrawn.

If the reply is already being sent or was sent, the gateway keeps it and does not delete it.

Withdrawing a follow-up that a running task absorbed, such as a supplement or a message added as context, is handled by what the agent has seen:

- If the agent has not received the follow-up yet, the gateway drops it and the task continues.
- If the agent already received it, the gateway stops the current attempt and [reruns](#reruns) the task without that message.
- A task that must keep running is not stopped: a task whose background job has not ended (an in-process job that is running, or a [runner](runners.md) job that is queued, running, or waiting), a job wake-up, a task whose reply is already being sent, or a task that has used its reruns. The gateway tells the agent instead that the user deleted that message and that it should disregard it. The notice arrives with the next context update or, after the current pass, in a new pass whose answer replaces the earlier one.

Each affected task gets a `task.withdrawn` entry in its trace with the stage it was in (`queued`, `running`, `delivering`, or `finished`) and whether it was cancelled. A withdrawn follow-up gets a `task.supplement_withdrawn` entry in the trace of the task it joined, with the outcome `dropped`, `rerun`, or `notified`, and for `notified` the reason in `keptBecause`: `background-job`, `reply-delivering`, or `rerun-limit`. The chat's trigger decisions record the deletion as `deleted`.

| Platform | Withdrawal event                             |
| -------- | -------------------------------------------- |
| LINE     | Yes, from the `unsend` webhook event.        |
| Teams    | Yes, from message removal notifications.     |
| Telegram | No. The adapter receives no deletion events. |

## Follow-ups and edits

Messages that arrive while a task is working can reach it as context-only supplements:

- In groups, follow-ups from senders who could trigger the bot can reach an active or queued normal Codex or Claude task.
- In groups and direct chats, an active task can receive edits to its source message and collected follow-ups. A queued task starts with the edited text.

The window lasts up to 60 seconds from the original question. It closes when the model writes its final answer or the task sends its first message, whichever comes first. Supplements reach the model only while it waits on a tool call, so a follow-up never starts another response after the answer is written. If a late response is silent, the earlier answer is kept.

Each task accepts up to 20 supplement entries and 4,000 characters in total, including edits. The task record marks these entries as context-only supplements.

### Reruns

A running task runs again when its source message is edited after the agent already read the earlier text, or when a follow-up the agent received is [withdrawn](#withdrawn-messages). A task reruns at most twice, and not once its reply is being sent. Side effects of the stopped attempt, such as changed files, commands, sent messages, saved memory, or started jobs, are not rolled back.

1. The gateway stops the current attempt. Approval cards it was waiting on are withdrawn, and its sandbox processes stop.
2. It summarises what the stopped attempt did that stays in effect. If the attempt ran no tool with side effects and sent nothing, the summary is one fixed line. Otherwise the chat's agent writes it in one tool-free call from the attempt's recorded tool calls and sent messages, with `context.summary.model`, else the agent's economy model, else the task's model, and `context.summary.thinking`, else the agent's lowest effort, within 30 seconds. If that call fails, the rerun reads a plain list of the attempt's tool calls and sent messages instead, and the error is recorded. For a source edit, the summary runs while the edit settles for 1.5 seconds.
3. The rerun goes back to the agent session from before the task started, never the stopped attempt's session:
   - If the stopped attempt did not run in the stored session itself, for example because it ran in a fork, the rerun resumes or forks that session as the first attempt did.
   - If it did, the rerun resumes that session at the checkpoint saved when the session's last task finished, in a new copy without the stopped attempt. The Claude connector supports checkpoints.
   - Without a checkpoint, such as with Codex or a session saved before checkpoints existed, the rerun starts a new session whose context is rebuilt from the chat history.
4. The rerun's context says why it runs again, for example that the question was edited or a follow-up was deleted, and lists the summaries of all stopped attempts as untrusted data marked as actions that were not undone, so the model does not repeat them or conflict with them. The remaining follow-ups are included; a withdrawn one is not.

The task record, which `/api/task` returns, shows each rerun with its reason, the withdrawn message, the summary, the summary model, and the full error when the summary failed, and the task's session shows the checkpoint it resumed at. The trace records `task.rerun` with the same data and `task.rerun_session` with the session mode, the checkpoint or the reason for a new session, and whether the stopped attempt ran in the stored session.

## Context assembly

The context of every chat task, including scheduled agent tasks, contains these parts. The gateway marks each block as trusted framework text, owner or member content, or untrusted data.

- Framework guidelines: how to apply rules and skills, how to save memory, and when to answer with `NO_REPLY`. A rule that several tools share, such as the global memory scope, what to add after a send tool, the schedule reply style, or deciding for the owner on tickets, is written once in this guidance and not repeated in each tool description, because the tool list is part of the fixed start of every context.
- Authorization guidance. The gateway identifies the owner by matching the native sender ID to the platform's configured owners or paired owner, and treats the sender's effective operator grants as owner authorization within their scope. The agent calls the appropriate tool. When a tool returns a pending result, the agent does not retry the action or do it another way, finishes the rest of the request, and says briefly in its reply that this part is waiting for confirmation, without naming the owner or any approver.
- Reply language for the workspace `locale` (see [Messages and media](messages-and-media.md#reply-language)).
- Platform guidance: the bot's display name and handle, the platform plugin's own guidance (for example Telegram table rendering and mention links, or Teams mention syntax), and a note when the chat sends every message to the agent.
- Workspace and platform rule files, the skill lists, and chat rules.
- For a sender with operator grants, a note for that turn listing the grants the owner has already authorized.
- [Memory](#memory) notes.
- The [rolling summary](#rolling-summaries), when one applies.
- Recent raw messages, with sender, time, attachment metadata, and replied-to messages.

A replied-to message carries its text, attachments and reply chain once per turn. A reply to a bot system message that stays out of the history, such as a progress message, a menu or a setup prompt, carries `replyTo.systemMessage` with the kind and its description in the workspace locale, apart from the message text. Only the framework's own status in a progress message (`progress-status`) and fixed setup notices (`setup-notice`) keep their text; for every other kind, `text` is absent and `systemMessage.notSaved` says the content was deliberately not kept, even when the platform sent a copy of it. The admin console shows the same description and the platform message ID on the replying message. When the same turn already holds its full text, as a raw message or as an earlier reply target, it shows only its ID and sender, plus the sender's quote. The reply chain does not repeat the replied-to message itself. A message that only an earlier turn of a resumed session sent still comes with its full text, because the gateway cannot tell whether the agent has compacted that turn since. Rolling summary input names a replied-to message from the same batch the same way.

A fresh session receives rules, any usable rolling summary, and recent raw messages. `context.recentMessages` (default 30) sets how many raw messages it gets. When summaries are enabled and the chat has an applicable summary cursor, a fresh session can receive up to `recentMessages + 40` raw messages after that cursor, even while the summary text is still empty. Without an applicable cursor, the base limit applies. The database keeps raw messages with no retention limit; older messages stay available through the [history tools](#history-tools).

## Rolling summaries

The gateway keeps a rolling summary of each chat's older messages in the background, using the chat's agent with no tools. A fresh session loads the summary, so context carries over after `/new` and session resets. Summaries are written in the language of the workspace `locale`, skip incognito chats, and are capped at 4,000 characters.

| `context.summary` key | Default      | Behavior                                                                                                                                                      |
| --------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enabled`             | `true`       | Set to `false` to disable summary generation and use.                                                                                                         |
| `minMessages`         | `20`         | Minimum unsummarized messages outside the recent window before a background update.                                                                           |
| `minIntervalMinutes`  | `15`         | Minimum time since the last saved update. If only the interval blocks a run, it is rechecked when the interval ends. Set to `0` to remove the delay.          |
| `maxMessages`         | `200`        | Maximum messages per batch. A full batch with another full batch waiting queues an immediate catch-up that skips the interval and still checks `minMessages`. |
| `maxMessageChars`     | `1000`       | Maximum characters per excerpt (minimum `100`). Long excerpts keep their beginning and end around an omission marker with the message number.                 |
| `maxBatchChars`       | `60000`      | Character budget for the previous summary and excerpts (minimum `1000`). A batch always includes at least one message.                                        |
| `model`               | Chat's model | Optional model override for summary turns.                                                                                                                    |
| `thinking`            | `low`        | Reasoning effort for summary turns.                                                                                                                           |
| `timeoutMs`           | `120000`     | Time limit in milliseconds for each summary turn.                                                                                                             |

`model` and `thinking` also apply to the summary of a stopped attempt before a [rerun](#reruns); `timeoutMs` does not.

The first summary can run as soon as the backlog reaches `minMessages`. When `maxBatchChars` cuts a batch and at least `minMessages` remain, the next batch skips the interval. Summary settings reload while the gateway runs.

### Summaries over the limit

When an updated summary is longer than 4,000 characters, the gateway asks the same model once more, in the background, to rewrite it within the limit, keeping its sections and their order. The rewrite has its own `timeoutMs`. A summary within the limit is saved as written, with no extra call. The recomputation after [`/forgot`](chat-commands.md) skips the rewrite, because the chat's next turn waits for it.

If the rewrite is still too long, fails, or times out, or after `/forgot`, the gateway deletes whole entries until the summary fits, so it never ends in half a sentence. The prompt does not name sections, so the gateway finds them by layout, not by name: a Markdown heading (`#`, a whole bold line, or a non-item line ending in `:` or `：`) starts a section, and a summary without headings is split at blank lines. An entry is one line, or an item with its indented lines, and entries in a section run from oldest to newest. The gateway deletes in this order:

1. Each middle section in turn loses its oldest entry, until every middle section has one entry left.
2. Middle sections are deleted whole, starting with the one next to the last section, so the long-standing instructions near the top go last.
3. The last section, which holds the latest state, loses its oldest entries and keeps its newest one.
4. The first section loses entries from its end.

Because sections are found by position, the gateway cannot promise that a section such as "Closed" goes before "Events". A rewrite failure is logged as `summary.rewrite_failed` with the full redacted error. Each shortened summary records a `summary.shorten` trace with the original length, the rewritten length, the number of deleted entries, the saved length, and any rewrite error.

## History tools

Agents search and read the stored history of the current conversation, including its topic when applicable. Both tools treat returned messages as untrusted data and show recording times in the workspace time zone when available.

### `history.search`

Finds literal text, case-insensitively, newest first.

| Argument             | Description                                                                                        |
| -------------------- | -------------------------------------------------------------------------------------------------- |
| `query`              | One string, or an array of 1–10 strings. Send synonyms and spelling variants together in one call. |
| `match`              | `"any"` (default) for at least one term, or `"all"` for every term.                                |
| `userId`             | Only messages from this sender.                                                                    |
| `fromTime`, `toTime` | Inclusive recording-time bounds in Unix milliseconds.                                              |
| `limit`              | Messages per page, 1–50 (default 20).                                                              |
| `beforeSeq`          | Continue with older matches. Reuse the other arguments with `next.beforeSeq`.                      |

Each result lists the `matched` terms in request order and an excerpt around the earliest match.

### `history.read`

Reads original message text and metadata.

| Arguments                     | Description                                                                                                                       |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `seqs`                        | 1–20 sequence numbers, for example the hits of a search. Returns them in ascending order and lists unavailable ones in `missing`. |
| `seq`, `throughSeq`, `offset` | A single message or an inclusive range in ascending order. `offset` continues an oversized message.                               |
| `limit`                       | Messages per page, 1–50 (default 20).                                                                                             |

Results stay within 40,000 characters. A search match that does not fit is shortened and marked `textTruncated`, or, when its metadata alone (such as a long replied-to message) does not fit, left out and listed by sequence number in `oversized`, so one large message never fails the search; read such messages with `seqs`. Pass `next` as the arguments for the next page: `next.seqs` fetches the rest of a batch, and a `seq` and `offset` continue an oversized message. If a batch also has later messages, the oversized message's `seq` and `offset` appear in `continuation`.

### Reading other chats

When the owner asks, for example to debug a reply or summarise a discussion in another group, the agent can search and read every chat the gateway has stored, including direct messages, and answers in the chat where the owner asked. Every sender gets the same tool list so the prompt prefix stays the same, but these three tools refuse any turn that the owner did not trigger. The refusal asks the agent to tell the sender politely that reading another chat needs a request from the owner. The tools read the same stored history that `history.search` and `history.read` see inside that chat, including the history of a migrated chat, and each call is recorded with its input and result like any other tool call.

A chat is named by its ID, such as `telegram-main:-1001234`, or by part of its title, DM name, or username, case-insensitively. An exact ID or native chat ID wins over a name match.

| Tool                   | Arguments                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `history.chats`        | Lists stored chats with `id`, `platform`, `kind`, and `title` (the DM name for direct messages). Optional `query` (1–10 name fragments), `platform` (a platform instance ID), `kind` (`"dm"` or `"group"`), and `limit` (1–200, default 50).                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `history.search_chats` | Optional `chats` lists 1–10 IDs or name fragments; a fragment covers every chat it matches, up to 10 chats in total, and fragments that match none appear in `unmatched`. Without `chats`, every stored chat (of `platform`, if given) is searched, the 10 chats with the newest matches are returned, and `moreChats` lists up to 50 further chats with matches, newest first, with `moreChatsOmitted` counting the rest. `query`, `match`, `userId`, `fromTime`, and `toTime` work as in `history.search`. `limit` (default 10) applies per chat, and the 40,000-character result is split between the chats. Each chat's `next` gives `chats` and `beforeSeq` for older matches. |
| `history.read_chat`    | `chat` is an ID or a fragment that matches exactly one chat. Reads a time window with `fromTime` and `toTime`, a range with `seq` and `throughSeq`, or search hits with `seqs`, as in `history.read`. Pass `next` as the arguments for the next page.                                                                                                                                                                                                                                                                                                                                                                                                                               |

## Failed turns

The gateway can retry a failed agent turn before any answer or media has been delivered and before a tool may have caused a side effect. Read-only tools and progress messages still allow retries. Sending a message, changing a schedule or file, running a command, or requesting approval prevents a retry when it may have changed state. A progress message is reused across attempts and cleaned up when the task ends. Collected follow-up messages are included in the retry.

| Failure                                                                                                                                                                | Retry                                                                                                                                                              |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Overload, rate limit, server or connection error, or a provider error classified as unknown                                                                            | Up to twice in the same session, after 3 seconds and then 10 seconds. When the provider supplies a retry delay, the gateway uses it instead, capped at 30 seconds. |
| Refusal or invalid request                                                                                                                                             | Once, immediately, in a fresh session.                                                                                                                             |
| Authentication, billing, account hold, OAuth or verification error, missing model, output limit, cloud credential error, context assembly failure, or delivery failure | None. The task ends.                                                                                                                                               |

Each task has at most three attempts. Stopping the task, deleting its source message, or [rerunning](#reruns) it cancels pending retries.

Scheduled turns, `/btw`, and `/ask` keep their retries separate from the chat's main session. If an ephemeral session cannot be resumed, the retry opens another ephemeral session. Retries are quiet in chat. When a task fails, for example after a provider error on the last attempt, a reply blocked before delivery, or a message the platform rejected, the chat gets a short failure notice with the redacted first line of the error, such as `The task could not be completed: Error: Empty Telegram message`. A stopped or cancelled task sends no notice, and neither does a delivery whose outcome is unknown or a reply held by the platform's push setting, because the reply may have arrived or the push setting holds the notice too. The task record keeps the failed attempts, retry delays, and each redacted error with its cause chain and stack, and `/api/task` returns them; the [admin console](../plugins/web/README.md) shows them on the task page `/task/<id>`.

## Execution records

Open a task from `/tasks` in the [admin console](../plugins/web/README.md), or read its record from `/api/task?id=<task>`, to inspect what happened. It returns:

- Trigger decision, resolved model, session, new input, transcript, output, delivery receipts, and stage timings.
- Token totals and the prompt cache hit ratio when the provider reports cached input. The record keeps the final context size separately, along with token totals and prompt composition for each agent run. The task's recorded context has messages as the agent received them, with a repeated replied-to message shortened to its ID and sender, and the history characters of the prompt composition count the same rendered replied-to messages. Tool and instruction hashes help identify changes across a resumed session.
- Raw Telegram and LINE message payloads when available. Private commands omit their raw payload.
- **Added by the agent CLI**: what the agent CLI put into the model input that the gateway did not send, such as the Claude CLI's user email reminder and its own system prompt, apart from the gateway input. The connector reads it from the CLI's own session record after the reply, so it never delays one. Segments new in the turn are open; segments that an earlier turn of the same session already had, and that are still in the model context, name the task and turn they first appeared in. The section is absent when the CLI added nothing or the agent cannot read its record, and it holds the reason when reading failed.

A message that arrives while the gateway is stopping, or while its platform or its chat's agent route is being removed, starts no task. Its trigger decision is recorded as not triggered with the reason `stopping`, `platform-removing`, or `route-removing`.

The owner can start two kinds of turns from the [admin console's chat page](../plugins/web/README.md#chat-writes), both through the same dispatch as a platform message:

- **Re-trigger** runs a stored message that never triggered, such as one in a chat that is not allowlisted, or whose last turn failed, as its original sender: the sender's rights and memory, and approval cards that name them. It is recorded with the reason `manual`; in a chat that is not allowlisted the decision is also marked owner-authorized, and the approvals that turn needs wait for the owner, who decides them in the console. Removing the chat from the allowlist still cancels them. A message whose turn is running or succeeded cannot be re-triggered.
- **A command as a member** is a private message the owner writes as a chosen member of the chat. It runs with that member's rights and memory, so memory writes and approval cards are in the member's name, and it is recorded with the reason `console-member`. Like [`/btw`](chat-commands.md#ask-side-questions-with-ask-and-btw), it branches from the chat's session and stays out of ordinary history, history tools and summaries; the command is not posted, and the reply and approval cards stay in the console, where the owner decides the approvals. Once an approval is decided, expires or is withdrawn, its console card drops the reply instruction and ends with the result, who decided it and when, such as `✅ Approved · Ann · 2026-12-11 09:54`; the pending text stays in the message's edit history. Only when the command asks the bot to post in the chat, such as “remind everyone now”, does the agent use `send.message`, which posts in the chat as an ordinary bot message and belongs to the chat's history like any other.

`/api/task` loads referenced message and summary revisions and guideline files on demand. Git-tracked guidelines are read from their recorded commit. Modified or untracked guidelines in a Git workspace are saved by content hash. Guidelines in a workspace without Git have hash references only. Platform guidance and segments the agent CLI added are saved once by content hash, across sessions, and each task record references them by that hash. A managed gateway includes its release commit in task context references.

Agent text, visible reasoning, and tool details are redacted for secrets. Stored tool arguments and results are capped at 64 KiB per field, and web search results at 4 KiB. Both agents record native search as `web_search`, with the query, outcome, duration, and result counts and URLs when the provider supplies them. `web.toolDetails.maxChars` controls how much of each the read API returns.

### Prompt size report

Run the report under the running gateway's OS account:

```sh
corepack pnpm exec tsugimori prompt-report ./ws [--json]
```

The command reads the local gateway socket and reports sizes, IDs, hashes, and usage counts. The text output has three parts:

| Section                      | Contents                                                                                                                                                                                                                                                                                                                                           |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Framework tools by platform  | For each attached platform, each framework tool's description size and serialized input schema size in characters, with totals, the serialized size, and the tools hash. Variants are listed per mode: standard, incognito, and cross-target schedule. Provider-supplied tools are outside this inventory.                                         |
| Chat history                 | For each chat, the rolling summary that would carry over after `/new` (characters, serialized block size, and estimated tokens) against the 4,000-character limit; the active agent's `compactAt`; recorded compactions and session resets; and up to ten recent persisted runs with input tokens, cached tokens, hit ratio, and instruction hash. |
| Latest measured run per chat | p50, p90, and max of input tokens, cached tokens, and hit ratio, using the latest run with input usage in that window from each chat.                                                                                                                                                                                                              |

The token estimate divides UTF-8 bytes by four, rounded up. A missing provider metric is shown as a dash in text and `null` in JSON. See the [CLI reference](../packages/cli/README.md) for other commands.

### Record retention

`records.maxBytes` caps the space used by execution records. It defaults to 2 GiB (2,147,483,648 bytes). The gateway checks usage one minute after startup and hourly after that. Records have no age limit.

When usage exceeds the cap, the gateway prunes toward 90% of the cap, oldest first, in this order:

1. Transcripts, task input and output, and stored tool arguments and results of finished tasks.
2. Raw platform message payloads.
3. Guideline blobs and old summary versions that no task references.

Task outcomes, message text, and tool-call metadata are kept.
