# Chat commands

This guide lists every slash command the gateway understands, who may run it, and how to delegate commands and approvals to other people. It is for workspace owners and the operators they trust.

Guided setup, pairing and instance removal have their own guide: [Guided setup](guided-setup.md).

## Who can use the bot

The gateway knows three kinds of sender. The rules below apply equally to human and bot senders.

| Role                          | Who                                                                                                                                                                                                   | What they can do                                                                              |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Owner                         | A platform's owner, identified by native user ID. Set in `owner` in `tsugimori.json` (one ID or a list) or claimed with a pairing code; see [Owners and pairing](guided-setup.md#owners-and-pairing). | Every command, in any chat. Approves agent actions.                                           |
| Member of an allowlisted chat | Anyone in a chat added with `/allowlist add`.                                                                                                                                                         | Triggers the agent and runs member commands such as `/new`, `/ask`, `/context` and `/forgot`. |
| Operator                      | A user (or every member of a chat) given grants with `/operator` or in a permissions file.                                                                                                            | The granted commands and approvals. See [Operators and grants](#operators-and-grants).        |

### What triggers the agent

The owner triggers the agent in a direct message or by mentioning the bot. In an allowlisted chat, members trigger it by mentioning the bot or replying to one of its messages. A reply counts as one to the bot when the platform says so or when the quoted message is one the bot sent in this chat, so it still counts after a restart and on platforms such as LINE that do not say who sent a quoted message. That includes system messages kept out of the history, such as progress messages, menus, setup prompts and the results LINE sends after a choice or approval: the gateway records their platform IDs and kinds in `bot_notices`. On platforms that support it, an owner's reply to the bot also triggers it outside allowlisted chats. A message addressed to another bot does not trigger unless it also mentions or replies to this bot.

Ordinary messages enter chat history even when they do not trigger a turn. Group chats can change these rules with [`/trigger`](#control-group-triggers).

### Threads and topics

A thread, such as a Telegram forum topic or a Discord thread, is a conversation of its own: it has its own history, agent session, workdir and memory. On platforms whose adapter declares `threadsFollowParent`, currently Telegram and Discord, a thread also uses its parent chat's allowlist and chat settings:

- A thread without an allowlist entry of its own uses its parent chat's, so a new thread in an allowlisted group or channel needs no `/allowlist add`. `/allowlist add` and `/allowlist remove` in a thread set the thread's own entry, which then applies instead of the parent chat's: a removed thread stays off the allowlist while its parent chat is on it. `/allowlist reset` in a thread clears its own entry, so it follows the parent chat again.
- The chat settings `/trigger`, `/model`, `/thinking`, `/fast`, `/dev`, `/parallel` and `/memory on|off` set come from the parent chat until the thread sets its own. The commands sent in a thread change only that thread. `/model default` clears the thread's own model, so the thread follows its parent chat again.
- Each turn in a thread also reads the parent chat's memory, read-only. Memory tools in a thread change the thread's own notes; an edit or deletion of a parent chat bullet fails and tells the agent to change it from the parent chat. Turns in the parent chat do not read a thread's notes.

A thread keeps the allowlist entry and settings it already has; only the values it never set come from the parent chat. On other platforms, each thread has its own allowlist and settings.

## Command reference

"Members" means members of an allowlisted chat. An operator item in backticks, such as `/model`, is the grant the operator needs; see [Grant items](#grant-items).

### Conversation

| Command                                       | Who                                                                                    | What it does                                                                                                                                                                                                                                               |
| --------------------------------------------- | -------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/help`                                       | Owner, members                                                                         | Lists the commands the sender can run in this chat.                                                                                                                                                                                                        |
| `/new`                                        | Owner, members                                                                         | Resets the agent session and ends incognito mode. Trailing text is ignored.                                                                                                                                                                                |
| `/ask <message>`                              | Owner, members                                                                         | Answers in a fresh one-off session with history tools available on demand. Send it bare as a reply to ask about that message.                                                                                                                              |
| `/btw <message>`                              | Owner, members                                                                         | Asks a side question about this conversation. Send it bare as a reply to ask about that message.                                                                                                                                                           |
| `/review [note]`                              | Owner, members                                                                         | Sent as a reply to one of the agent's replies in this chat, finds why it went wrong and proposes a rule fix. See [Review a reply](#review-a-reply-with-review).                                                                                            |
| `/forgot [thread\|session\|all]`              | Owner, operator with `forgot`, members (own messages)                                  | Deletes this chat's records of a message, a reply chain, the current session or the whole chat, and resets the session. See [Delete records](#delete-records-with-forgot).                                                                                 |
| `/incognito [on\|off]`                        | Owner, members                                                                         | Toggles incognito mode, or sets it explicitly with `on` or `off`.                                                                                                                                                                                          |
| `/incognito <message>`                        | Owner, members                                                                         | Starts a private reply thread, or sends a message in the active chat-wide incognito window.                                                                                                                                                                |
| `/context`                                    | Owner, members                                                                         | Shows session counts, token usage, context and tool definition sizes, and incognito mode.                                                                                                                                                                  |
| `/stop`                                       | Owner, operator with `/stop`, members (own tasks only)                                 | Stops running tasks and clears queued ones, including turns of this chat's [tickets](tickets.md). As a reply, targets only the matching task.                                                                                                              |
| `/jobs`, `/jobs cancel <id>`                  | Owner, operator with `/jobs`, members (own jobs only)                                  | Lists this chat's unfinished jobs first, then recent ones, with the runner and wait reason of [runner jobs](runners.md), or cancels one. `/stop` does not stop background jobs.                                                                            |
| `/compact`                                    | Owner, operator with `/compact`                                                        | Requests compaction of this chat's current agent session.                                                                                                                                                                                                  |
| `/memory [on\|off\|reorganize [stop]]`        | Members can view; owner or operator with `/memory` change; owner only for `reorganize` | Shows background memory consolidation status for this chat, or turns it on or off. `reorganize` snapshots and rewrites every memory file; see [Reorganizing all memory](memory-and-context.md#reorganizing-all-memory).                                    |
| `/tickets [remaining\|waiting\|today\|stale]` | Owner                                                                                  | Shows open tickets, what waits on the owner, and today's ticket changes, limited to tickets visible in this chat. `stale` lists only open tickets without activity for `tickets.staleDays` days (default 7). See [Tickets](tickets.md#cross-ticket-views). |
| `/tickets home <number>`                      | Owner                                                                                  | Makes this chat the ticket's home chat: its questions, cards, job updates, and notices come here from then on, and the ticket's origin chat gets one notice naming this chat. See [Home chat](tickets.md#home-chat).                                       |
| `/dev [on\|off]`                              | Owner                                                                                  | Shows or sets dev mode for tickets in this chat; off by default. See [Chat mode and dev mode](tickets.md#chat-mode-and-dev-mode).                                                                                                                          |
| `/runner list`                                | Owner                                                                                  | Lists registered [runners](runners.md): connected or offline since when, backend, jobs in use and the maximum, installed `gh` and `glab`, the revision (last reported when offline), and a note when a connected runner's Claude is not logged in.         |
| `/runner git <id> [<name> <email>]`           | Owner                                                                                  | Shows a runner's own git identity, or changes it on a connected runner for the jobs that start afterwards. See [Commit identity](runners.md#commit-identity).                                                                                              |
| `/runner show <id>`                           | Owner                                                                                  | Shows a runner's details and its SSH public key to add to a repository's Deploy keys with write access. Without an ID, offers a button per runner. See [`/jobs` and `/status`](runners.md#jobs-and-status).                                                |

### Agent settings for this chat

| Command                             | Who                              | What it does                                                                                                         |
| ----------------------------------- | -------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `/model [agentId] [model\|default]` | Owner, operator with `/model`    | Shows the current provider and model, then offers provider and model choices. See [Choose a model](#choose-a-model). |
| `/thinking [level\|default]`        | Owner, operator with `/thinking` | Shows or sets reasoning effort. The levels come from the current agent and model. `default` clears the override.     |
| `/fast [on\|off\|default]`          | Owner, operator with `/fast`     | Shows or sets speed on a supported agent. `off` selects standard speed and `default` clears the override.            |
| `/parallel [1-10\|default]`         | Owner, operator with `/parallel` | Shows the task limit and the running count, or sets the limit for this chat.                                         |
| `/trigger [always\|mention\|off]`   | Owner, operator with `/trigger`  | Shows or sets the group's trigger mode. Group chats only.                                                            |

### Gateway and adapter

| Command                                          | Who                                       | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------------------------------------ | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `/status`                                        | Owner, operator with `/status`            | Shows gateway health, this chat's activity, incognito mode, and system state. See [Read /status](#read-status).                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `/previews`                                      | Owner, operator with `/previews`          | Lists open previews. The owner sees every preview on this adapter; an operator sees this chat's.                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `/preview close <id>`                            | Owner, operator with `/preview`           | Closes a preview. Bare `/preview` offers the open previews as choices.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `/allowlist [add\|remove\|reset]`                | Owner, system operator with `allowlist`   | Shows whether this chat is allowlisted, or adds or removes it. `reset` clears a thread's own entry so it follows its parent chat; see [Threads and topics](#threads-and-topics). Removing cancels active approval waits and background memory work in the chat. The owner can do the same from the admin console's chat page; every change, from either place, is recorded with who made it, when, and how many approvals it cancelled, and the cancelled approvals show under the chat page's recently decided approvals as withdrawn by that person. |
| `/sticker`                                       | Owner, system operator with `sticker`     | Lists Telegram sticker sets with their sticker counts and block status, plus the number of cached single stickers.                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `/sticker block <set>`, `/sticker unblock <set>` | Owner, system operator with `sticker`     | Blocks or unblocks a set for indexing and search across the workspace.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `/update`                                        | Owner, system operator with `update`      | Checks now and shows the current and latest revisions, or one revision when already up to date, the automatic update setting, and the check interval.                                                                                                                                                                                                                                                                                                                                                                                                  |
| `/update auto on\|off`                           | Owner, system operator with `update.auto` | Turns automatic updates on or off.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `/update interval <minutes>`                     | Owner, system operator with `update.auto` | Sets how often update checks run. The minimum is 5 minutes; the default is 60. See [the launcher](../packages/launcher/README.md).                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `/ingress [check]`                               | Owner, system operator with `ingress`     | Lists ingress publications and the webhook probe, or re-ensures the endpoints and reruns the probe. See [ingress](../packages/ingress/README.md).                                                                                                                                                                                                                                                                                                                                                                                                      |

### Sandbox

These commands manage the chat's execution sandbox. Sandbox behavior, network modes and package manifests are described in the [Podman](../plugins/exec-podman/README.md) and [local sandbox](../plugins/exec-local-sandbox/README.md) plugin READMEs.

| Command                                         | Who                                                   | What it does                                                                                                                                                                            |
| ----------------------------------------------- | ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/sandbox`                                      | Owner, operator with `/sandbox` or `sandbox`          | Shows the backend and its capabilities, the network mode, both package manifests and image status, the idle timeout, and pending requests. The owner also sees standing egress domains. |
| `/sandbox network`                              | Owner, members, operator with `/sandbox` or `sandbox` | Shows the effective network mode and its source: this chat, the workspace default, or the built-in default.                                                                             |
| `/sandbox network <mode\|default>`              | Owner, operator with `sandbox`                        | Sets this chat's network mode (`strict`, `allowlist`, `auto-approve` or `open`), or clears the override with `default`. `open` also installs requested packages without a card.         |
| `/sandbox remove <apt\|pip> <name>`             | Owner, operator with `sandbox`                        | Removes a package from this chat's manifest and rebuilds the image.                                                                                                                     |
| `/sandbox base <add\|remove> <apt\|pip> <name>` | Owner                                                 | Adds or removes a package in the base manifest shared by all chats.                                                                                                                     |
| `/sandbox remove [--global] <domain>`           | Owner                                                 | Removes a standing egress domain approval for this chat, or for all chats with `--global`.                                                                                              |

The workspace default network mode is `exec.network.mode` in `tsugimori.json`; the built-in default is `allowlist`. Changing a chat's mode cancels pending sandbox network approvals that no longer match it.

### Setup and grants

| Command                                                          | Who                                                                                   | What it does                                                                                                                                                                                                                     |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/setup`                                                         | Owner, system operator with `setup`                                                   | Offers the `add`, `login`, `remove` and `pair new` actions and names `/setup runner`.                                                                                                                                            |
| `/setup add <agent\|platform> <kind> [--id <id>]`                | Owner, system operator with `setup`                                                   | Runs guided setup for a new agent or platform instance.                                                                                                                                                                          |
| `/setup add <plugin>`                                            | Owner                                                                                 | Runs guided setup for a workspace plugin such as `bitwarden`.                                                                                                                                                                    |
| `/setup add ingress [provider]`                                  | Owner                                                                                 | Configures an ingress provider.                                                                                                                                                                                                  |
| `/setup add runner [here\|remote] [--id <id>] [--tools <tools>]` | Owner                                                                                 | Adds a runner on this host or another machine, with `gh` and `glab` in its image as chosen (`none`, `gh`, `glab`, `gh,glab`; asked with buttons when missing). See [Runners](runners.md#add-a-runner).                           |
| `/setup login <id>`                                              | Owner, system operator with `setup`                                                   | Signs a configured agent or platform in again.                                                                                                                                                                                   |
| `/setup login ingress`                                           | Owner                                                                                 | Replaces the configured ingress provider's credentials.                                                                                                                                                                          |
| `/setup login <runner> [login\|token\|api-key\|gateway]`         | Owner                                                                                 | Starts a Claude login on a runner; the link or question comes to the owner's DM. On the gateway host, `token` or `api-key` overrides the gateway's login, `gateway` goes back to following it, and `login` is refused.           |
| `/setup login <runner> gh [cancel\|skip]`                        | Owner                                                                                 | Starts or cancels the runner's `gh` device flow; the steps, link and code come to the owner's DM. `skip` is the Skip button of the question after pairing and only says how to log in later. See [Runners](runners.md#gh-login). |
| `/setup runner <runner> host-gh [on\|off]`                       | Owner                                                                                 | Shows or changes whether the runner's `pr` jobs get the gateway host's `gh` token (off by default). See [Runners](runners.md#credentials).                                                                                       |
| `/setup remove [<platform\|agent> [<id>]]`                       | Owner, system operator with `setup`                                                   | Lists categories or removable IDs when omitted, then asks for confirmation before removal.                                                                                                                                       |
| `/setup remove runner [<id>]`                                    | Owner                                                                                 | Cancels the runner's jobs, revokes it after confirmation, and replies with the cleanup commands for the machine.                                                                                                                 |
| `/setup pair <code>`                                             | Holder of a pairing code, in a direct message to an unowned bot                       | Claims ownership with an unexpired code.                                                                                                                                                                                         |
| `/setup pair new <adapterId>`                                    | Owner in a direct message to a bot they own; system operator with `setup` in any chat | Issues a fresh pairing code for an unowned platform. An operator's code goes to the owner's direct message on the primary platform.                                                                                              |
| `/cancel`                                                        | Owner; the person who started the flow, with `/cancel` or `setup`                     | Cancels guided setup or a pending removal.                                                                                                                                                                                       |
| `/operator chat …`, `/operator system …`, `/operator list`       | Owner                                                                                 | Manages and lists operator grants. See [Operators and grants](#operators-and-grants).                                                                                                                                            |

See [Guided setup](guided-setup.md) for how these flows work. The gateway stores `/setup` and `/operator` commands in history with their arguments replaced by `[redacted]` and keeps no raw payload for them.

## Stop tasks

Reply with `/stop` to a task's source message, to a supplement the task absorbed, or to a progress message or reply the bot sent for it. This stops the matching work, including a queued task for that message. Send `/stop` on its own to stop all running tasks and clear the queue, within the sender's permissions.

A member's `/stop` covers only the tasks they started, whether the member is a person or a bot. The owner and operators with the `/stop` grant can stop any task in the chat, including scheduled tasks and background memory and summary work. `/stop` takes no arguments.

## Control group triggers

`/trigger` applies to group chats only. The default mode is `mention`.

| Mode      | Effect                                                                                                                                                     |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mention` | Mentions of the bot and replies to it trigger the agent.                                                                                                   |
| `always`  | Every eligible message from the owner or a member triggers the agent, which replies when it helps. Messages from other bots still need a mention or reply. |
| `off`     | Message-triggered tasks pause, including mentions and replies.                                                                                             |

In a group, the text of a forwarded message was written by someone else, so it never addresses the bot: a mention of the bot in it does not trigger the agent, a command in it does not run, and the agent sees it without `mentionsYou`. Only `always` mode handles a forward. The gateway still stores it as a forward, records the trigger decision `forwarded`, and adds it to a running task of the chat as context. A reply to the forward that mentions the bot triggers as usual and shows the forward to the agent. In a direct message, a forward is sent for the bot to read and triggers as before. This applies on platforms whose adapter marks forwards; see the platform plugin's README.

With `/trigger off`, the gateway still records messages for history and summaries. Slash commands, scheduled deliveries and approval follow-ups keep working, and running or queued tasks finish normally. Background memory consolidation can still run. Use `/trigger mention` to restore mention and reply triggers.

## Choose a model

Send `/model` to see the current provider and model and pick from the configured agents. Choosing a provider lists its models.

| Form                       | Effect                                                                                                  |
| -------------------------- | ------------------------------------------------------------------------------------------------------- |
| `/model <agentId>`         | Lists that provider's models. With one argument, configured agent IDs take precedence over model names. |
| `/model <agentId> <model>` | Selects both the provider and the model.                                                                |
| `/model <agentId> default` | Selects the provider with its default model.                                                            |
| `/model <model>`           | Selects a model on the current provider.                                                                |
| `/model default`           | Clears both chat overrides and restores the configured route.                                           |

Switching providers starts a fresh session and reports any `/thinking` or `/fast` overrides it cleared because the new agent does not support them. Claude model choices come from the Agent SDK using the configured account; the connector can reuse its last successful list if discovery is slow or fails.

Chat overrides from `/model`, `/thinking` and `/fast` take precedence over approved chat workspace settings, then the agent entry, then provider defaults.

## Navigate command menus

Commands such as `/model`, `/trigger` and `/setup` offer choices as buttons where the platform supports them, and as a typed list otherwise. Long lists are split into pages with **Previous** and **Next**. On Telegram, tapping through a menu updates the same message, including when you change pages. On LINE, each page or submenu arrives as a new quick-reply message. Choice prompts expire after ten minutes.

## Ask side questions with /ask and /btw

Both commands answer one question without disturbing the chat's main session. Send either one bare as a reply to ask about the replied-to message.

- `/ask` starts a fresh one-off session. It includes the explicit reply thread and loads other history only when the agent requests it through history tools. Its questions and answers are part of ordinary history.
- `/btw` answers on an ephemeral fork of the active session when the agent supports session forks (Codex). Otherwise it answers in a fresh session and says so. `/btw` questions and answers stay out of ordinary recent history, history tools and summaries. An explicit reply can still bring them into its thread.

## Review a reply with /review

Reply `/review` to one of the agent's replies in the same chat when it went wrong, optionally with a note such as `/review it ignored the attached file`. Without a reply target, or when the replied-to message has no task record in this chat, the bot explains the usage instead.

The review runs as its own task with the chat's current agent and model. It reads the reviewed task's record only and does not rerun it: the task's input and context, the rules, skills and guides it loaded, its tool calls, events, trace, outcome and reply. Before it picks a cause, it looks for the loaded rules, guides and listed skills that already cover what went wrong. It answers in the chat with:

- the cause: rule not applied, missing rule, rule conflict, misleading tool description, missing context, or other. Rule not applied means a loaded rule or listed skill already covered the case but the reply did not follow it; missing rule means nothing loaded covers it;
- the evidence from the record, including the existing rules and skills that already cover the case, each with its path;
- the smallest concrete proposed diff. For rule not applied it changes the rule or skill description that should have triggered it;
- brief answers to the [checks before writing a rule](#checks-before-writing-a-rule), including why the fix does not make a reply that is correct today worse, such as a clear request now getting a needless question, and which other fixes it considered and why it did not choose them.

The fix targets the chat's own rules or skills by default and is submitted with `rules.write`, so the [usual rules](#chat-rules-and-skills-ruleswrite) apply: the owner and operators with `rules` apply it directly, and other members' fixes wait for approval. Workspace-wide files such as `AGENTS.md`, `SOUL.md`, platform guides and workspace skills change only when the owner explicitly asks for it in the `/review`, and then only through a `workspace.edit` approval card. Otherwise the review only describes the global change and does not copy it into a chat rule instead.

#### Checks before writing a rule

The `/review` instructions and the `rules.write` and `workspace.edit` tool descriptions carry the same checks, from one shared text in the gateway:

1. Find the existing passage that covers this kind of case and change it instead of adding a new file when it can carry the change.
2. State which kind of situation the rule governs, then confirm the case falls inside it.
3. Use none of the case's names or terms, not even in a negation or contrast.
4. Make it readable to someone who has not seen the conversation.
5. Name other situations it also covers and replies it could make worse.

A review does not read another person's personal memory. When you review a task someone else triggered, that person's and other people's personal memory entries, and memory tool calls about them, are withheld from the record, and memory tools in the review return only chat-level notes, global notes and your own entries. The review's own task, with its full input, tool calls, trace and any error, is recorded like any other task, and `/api/task` returns it; the [admin console](../plugins/web/README.md) shows it on the task page `/task/<id>`.

## Use incognito mode

`/incognito` or `/incognito on` starts a fresh agent session and opens an incognito window. Recent history comes only from the open window. Chat summaries, history tools, chat memory, tools that create or update schedules, and the [IMAP mail](../plugins/mail-imap/README.md) tools are unavailable while incognito is on. The mode survives restarts, model and agent changes, and compaction.

With incognito on or off, an explicit reply can bring up to 20 messages and 12,000 characters from its thread into context, including messages and attachments from an incognito window. The quoted thread can also appear with the reply in later turns.

`/incognito off` or `/new` starts another fresh session and restores ordinary history. Closed windows stay in the stored chat history, which `/api/chat` returns, and stay out of ordinary history and summaries. While chat work is pending, the bot keeps the current state and asks you to try again when it finishes.

`/incognito <message>` outside an incognito window starts a private reply thread. The thread continues through explicit replies and keeps the chat's current session and incognito setting. Each turn in the thread starts fresh with the explicit reply chain, and the thread stays out of ordinary history. Inside an active window, `/incognito <message>` sends the message in that window.

## Delete records with /forgot

`/forgot` deletes records from the gateway's own storage for the current chat only. Messages on the platform itself stay.

| Form                        | Deletes                                                                                                                                                 |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/forgot` as a reply        | The replied-to message.                                                                                                                                 |
| `/forgot thread` as a reply | The replied-to message and the whole reply chain above it.                                                                                              |
| `/forgot session`           | Every message since the last session start: the last `/new`, or the last `/incognito`, `/incognito on` or `/incognito off`. Without one, every message. |
| `/forgot all`               | Every message of this chat.                                                                                                                             |

`session` and `all` cover the messages before the command; the `/forgot` command and the bot's answer stay. They first show a card with the message count and the time range, with **Delete** (**刪除**) and **Cancel** (**取消**) buttons that expire after ten minutes. On a platform without buttons, send `/forgot session confirm` or `/forgot all confirm` instead. The reply and thread forms run directly and report what they deleted.

For each deleted message, the gateway deletes:

- the message row with its raw platform data, earlier edits and trigger decisions;
- attachment files that `attachment.get` downloaded from it into the chat workspace;
- the tasks it started, with their tool calls, task records, events, approvals and trace spans; pending approvals of those tasks are withdrawn first;
- its entries in ticket evidence artifacts; an artifact without remaining entries is deleted with its ticket event;
- its copies in ticket work chats, with the tasks those copies started;
- quoted copies of it in other stored messages, in this chat and in ticket work chats: a reply that quoted it keeps only the quoted message ID, without its text, sender or attachments, and drops its raw platform data, which can repeat the quote. The reply itself stays;
- files that a bot message published on the gateway media host, such as images, videos and audio sent to LINE.

The chat summary that covers a deleted message or a changed quote, and every stored summary version that does, is cleared. The next turn starts a fresh agent session, as after `/new`, and keeps the chat's incognito setting. A ticket work chat that held a copy or quote also starts a fresh session and recomputes its summary. After a reply, thread or session deletion, the gateway recomputes the summary from the remaining messages, and the next turn waits for that recomputation before it starts. `/forgot all` drops the summary and its versions entirely. Memory notes stay.

Only the owner and operators with the `forgot` grant can delete other people's messages and use `session` and `all`. Members of an allowlisted chat can use the reply and thread forms for messages they sent; in a thread, the other messages stay. While a task is running or queued in the chat, or in a ticket work chat that holds a copy of a selected message, `/forgot` refuses and asks you to try again when it finishes.

The gateway logs each deletion as `chat.forgot` with the scope, the requester and the deleted row count per table, and records a `chat.forgot` trace span with the same counts. Failures are logged as `chat.forgot_failed` with the full error.

## Read /status

`/status` uses the workspace locale and time zone and shows today's timestamps without a date. It reads cached provider information and local state.

| Section   | Contents                                                                                                                                                                                                                              |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Header    | Health, build information when available, and uptime.                                                                                                                                                                                 |
| This chat | Agent implementation and effective model, effort and speed. When available: context usage, cached quota, session age, last compaction and count, incognito state, summary coverage, running or queued work, approvals, and schedules. |
| System    | Platform and agent states, the rich message setting for each Telegram instance, sandbox availability, and the number of failing environment checks. For the owner, one line per [runner](runners.md#jobs-and-status).                 |

When a platform or agent plugin fails to start or stop, the owner's `/status` shows it as unavailable followed by the redacted error, for example `test unavailable · Error: Sign-in rejected for [redacted]`. The owner's failure notice shows the same first line. The gateway logs `plugin.start_failed` or `plugin.stop_failed` with the full redacted error, including its cause chain and stack, and `/api/overview` (platforms) or `/api/agents` (agents) returns it. Members who reach the agent, for example with `/ask`, see only that the plugin could not start and should be checked, because the error can name internal hosts and paths.

On platforms with metered push, `/status` also shows the latest approval decision. An operator's `/status` shows cached account quota and rate-limit state, with counts scoped to the chat where it was sent. A quota window whose cached reset time has passed shows as unknown until the next turn reports fresh usage.

## Operators and grants

The owner can delegate commands and approvals to operators. Grants come in two scopes:

- **Chat grants** cover chat commands and chat features. They apply in one conversation, or in every conversation on the adapter with `--global`.
- **System grants** cover adapter and gateway functions. They always name one user and apply across the adapter.

Operators keep member trust, and their ordinary messages follow the chat's trigger policy. The agent receives the sender's effective grants for each turn and treats them as already authorized by the owner. Separate tool approvals still apply.

### Manage grants in chat

Only the owner runs `/operator`.

```text
/operator chat add [--global] [<target|all>] <items...>
/operator chat remove [--global] [<target|all>] [items...]
/operator system add <target> <items...>
/operator system remove <target> [items...]
/operator list
```

`/operator list` shows three sections: chat grants for this chat, chat grants for all chats, and system grants. Each row shows the native user ID and, when known, the display name. Copy the ID or the `Name (ID)` label into an add or remove command, or paste a whole list row after `/operator chat remove` or `/operator system remove` to remove the listed items.

Removing a target without items removes all its grants in the selected scope. If the target has no grant for the requested items in that scope, the bot reports that no grant matches.

### Targets

| Target                       | Meaning                                                                                                                  |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Native user ID               | For example `123456`. On Telegram the ID must be numeric.                                                                |
| `@` followed by a numeric ID | For example `@123456`.                                                                                                   |
| A platform mention           | A mention that carries a native ID.                                                                                      |
| `Name (ID)`                  | A label copied from `/operator list`.                                                                                    |
| `@username`                  | Telegram resolves it case-insensitively when retained sender metadata links it to exactly one user in this conversation. |
| `all`                        | Every eligible member of this conversation. Chat grants only, and not with `--global`.                                   |
| _(omitted, as a reply)_      | The sender of the replied-to message, for example `/operator chat add *` or `/operator chat remove`.                     |

The owner and platform service accounts, such as Telegram's `777000`, cannot receive grants. Each platform plugin declares its service accounts and the shape of its user IDs; on Telegram a typed ID must be numeric. Bot users can receive grants.

### Grant items

Chat items:

| Item                                                                                             | Allows                                                                                                                                      | Needs confirmation              |
| ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| `/stop`, `/jobs`, `/compact`, `/trigger`, `/memory`, `/model`, `/thinking`, `/fast`, `/parallel` | The command in this chat (or every chat with `--global`).                                                                                   | No                              |
| `/status`, `/preview`, `/previews`, `/sandbox`, `/cancel`                                        | The command. These reach adapter or gateway functions; the operator's view of previews and chat details stays confined to the conversation. | Yes                             |
| `approvals`                                                                                      | Pressing approval buttons for plain content writes in the same chat.                                                                        | When granted to `all`           |
| `forgot`                                                                                         | `/forgot` for any message of the chat, including `/forgot session` and `/forgot all`.                                                       | When granted to `all`           |
| `memory`                                                                                         | Viewing or editing other people's memory entries and listing the chat's memory files.                                                       | When granted to `all`           |
| `rules`                                                                                          | Writing chat rules and skills directly with `rules.write`.                                                                                  | When granted to `all`           |
| `sandbox`                                                                                        | Sandbox network and package approval buttons, `/sandbox network <mode>`, and `/sandbox remove <apt\|pip> <name>`.                           | When granted to `all`           |
| `schedules`                                                                                      | Changing existing schedules and pressing eligible delivery approval buttons in the granted conversation.                                    | When granted to `all`           |
| `*`                                                                                              | Every chat item above. It covers no system item.                                                                                            | If it expands to a guarded item |

System items:

| Item          | Allows                                                                                 |
| ------------- | -------------------------------------------------------------------------------------- |
| `update`      | `/update` and pressing framework update approval cards.                                |
| `update.auto` | `/update auto on\|off` and `/update interval <minutes>`.                               |
| `allowlist`   | `/allowlist`, `/allowlist add` and `/allowlist remove`.                                |
| `sticker`     | `/sticker`, `/sticker block` and `/sticker unblock`.                                   |
| `ingress`     | `/ingress` and `/ingress check`.                                                       |
| `workspace`   | Approving `workspace.edit` cards.                                                      |
| `browser`     | Approving `web.request_site` cards, and the logged-in browser in the operator's turns. |
| `setup`       | `/setup` (add, login, remove and pair new) and `/cancel` for its flows.                |
| `*`           | Every system item.                                                                     |

Every system grant needs confirmation. Revoking a system item takes effect immediately, including for pending setup, removal confirmations and approval presses.

### Confirm a grant

When an added grant includes a guarded item, the bot shows a card listing the target, scope, expanded items, and the items that need confirmation. The owner must press **Confirm access** (**確認開放**) within ten minutes, or **Cancel**. A platform without choice buttons cannot confirm these grants in chat; edit a permissions file instead. Removing grants never needs confirmation.

### What stays with the owner

Operators with `setup` can run guided setup, including signing in and entering credentials in a direct message, and can resume or cancel their own attempts. Ingress setup and setup of workspace plugins stay owner-only. `/operator`, `/tickets`, `/dev`, Codex command, file change and permission approvals, and Claude `WebFetch` approvals are owner-only. Workspace-level files, settings, and other shell or exec approvals also require the owner.

### Permissions files

The gateway reads grants from two files. The owner can edit either one directly.

| File                                                    | Holds                                                                                                                 |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `chats/<adapter-id>/<chat-id>/.config/permissions.json` | Chat grants for one conversation. Targets are users or `{ "chat": true }` for every member.                           |
| `permissions.json` in the workspace root                | User chat grants that follow a user across every conversation on their adapter, and system grants. User targets only. |

This chat file grants one Telegram user every chat item except `/status`, and lets every chat member stop tasks:

```json
{
  "grants": [
    { "user": "telegram-main:123456", "items": ["*", "-/status"] },
    { "chat": true, "items": ["/stop"] }
  ]
}
```

This workspace file grants a system operator updates and setup:

```json
{
  "grants": [
    {
      "user": "telegram-main:123456",
      "system": true,
      "items": ["update", "setup"]
    }
  ]
}
```

- The file holds exactly one key, `grants`. Each grant has a target (`user` or `chat`), `items`, and optionally `"system": true` and an `id` (a UUID).
- User keys are `<adapter-id>:<user-id>`, for example `telegram-main:123456` for user `123456` on adapter `telegram-main`. The adapter part uses the workspace [path encoding](memory-and-context.md#path-encoding); platform IDs never need it. A key in a chat file must name that chat's adapter.
- A system grant lives only in the workspace file, names one user, and uses system items.
- In a chat grant, `*` expands to every chat command item plus `approvals`, `forgot`, `memory`, `rules`, `sandbox` and `schedules`. Exclusions such as `-rules` apply only to that grant's wildcard; other matching grants still contribute.
- The gateway reloads changed files. It logs an invalid file and keeps the last valid grants. A missing file contributes no grants. Symlinked files and directories are rejected.
- The sandbox mounts the chat's `.config/` directory read-only, so editors can replace a file by rename while the sandbox runs.

## Approvals

Some agent actions need a person's approval: schedule deliveries, chat rule and skill writes by members, workspace guideline edits, sandbox network and package requests, browser site requests, framework updates, agent tool permissions, and LINE pushes with [`push: "ask"`](../plugins/platform-line/README.md#push-mode). The gateway sends an approval card and holds or defers the action until someone decides.

### Approve or deny

The designated approver or the platform owner presses **Approve** or **Deny** where buttons are supported, or replies directly to the card with a decision word. Replies and buttons from bots count the same as from people.

The owner can also approve once or deny a pending approval from the chat page of the [admin console](../plugins/web/README.md#chat-writes). It is the same decision as pressing the card's button: the card is edited, the owner is recorded as the decider, and the request continues or ends the same way. Standing choices, such as **This chat** on a sandbox card, stay on the card. When an approval is requested the gateway also keeps one sentence of what it asks for, which the console lists with it: the request's description, or for a schedule one sentence of when, where (_this chat_ when the schedule posts in the chat that shows the card), what and how often, such as `今晚 18:30 在這個聊天室提醒「該出門了」（一次）` or `每週一 09:30 在這個聊天室執行「…」（12月14日 09:30 起）`, in the workspace locale and time zone. For a schedule the gateway keeps the parts and the console words them when it shows them: today before 18:00, tonight from then, tomorrow, and otherwise the date, past times included, with the year when it differs; when a schedule approval is approved, denied, withdrawn or expires, the gateway writes its sentence once with dates, such as `12月10日 18:30 在這個聊天室提醒「…」（一次）` (with the year when it differs), and the console shows that sentence from then on. The reject confirmation states the same sentence without `（一次）`. The card itself is unchanged.

| Decision           | English replies                                                 | Traditional Chinese replies                  |
| ------------------ | --------------------------------------------------------------- | -------------------------------------------- |
| Approve            | `yes`, `ok`, `approve`, `allow`, `allow once`, `once`, `always` | `好`, `同意`, `允許`, `允許一次`, `一律允許` |
| Deny               | `no`, `deny`                                                    | `不`, `拒絕`                                 |
| Standing (sandbox) | `this chat`, `all chats`                                        | `此聊天室`, `所有聊天室`                     |

Sandbox cards also accept `no: <reason>` to deny with a reason of up to 300 characters. Only the owner can approve packages for all chats. On a network card from a turn the owner started with their own message, the owner can also press **Allow all this turn**, which has no reply word; see [Approvals and standing domains](../plugins/exec-local-sandbox/README.md#approvals-and-standing-domains).

A card can include an image, such as a screenshot of the browser control an action will press. Where the platform can put buttons on an image, the card is one captioned image. Otherwise the image goes first and the card follows, in one batch where the platform batches replies. If the image is missing or fails to send, the card is sent as text and the gateway logs the reason. The admin UI shows the image path on the approval.

<a id="long-content"></a>An approver can read everything they approve on the card's platform. When the reviewed content, such as a command's input or the changes of a content write, is longer than 3,500 characters, the card shows its start and says where the full content is; a [content change card](#content-change-cards) stops between whole changes instead and ends with the number of changes left out, such as `3 more changes`. When the first change alone is longer than 3,500 characters, the card shows the start of its original and new text, cut at a sentence end, a line break or, inside one long sentence, the last space that fits, followed by `(full content in the .txt above)`, and does not count it. A shortened card also cuts the summary to 1,600 characters and each path to 1,024, ending in `…`; the full content keeps them whole. The gateway first sends the complete content to the same conversation: as one UTF-8 text file (`approval-<id>.txt`, or `workspace-edit-<id>.txt` for workspace edits) where the platform accepts files, otherwise as plain messages split at the platform's message limit. The card with the buttons comes last. If the complete content cannot be sent, the gateway cancels the approval, the tool call fails, and the log records `approval.full_content_failed` with the full error. Schedule and sandbox cards always show their content in full.

While a card waits, the gateway adds a reaction to the request where supported. The agent's own reply says briefly which part is waiting for confirmation. Only when the card went to another conversation and the turn ends without any reply does the gateway itself tell the requester that the action needs a confirmation first. When the tool call still waits for the card, its result goes to the agent, whose reply says what happened, and the gateway posts nothing itself. Otherwise the gateway posts an outcome reply in the workspace locale that tells the requester what happened, except when the requester declined the card themselves. They reply to the request; when a job wake-up or a schedule started the turn, there is no platform message to reply to, so they reply to the card when it is in the same chat, and otherwise to nothing; an approved content write (`workspace.write`, `rules.write`, `workspace.edit`) lists the applied paths, up to five and then a count of the rest. Standalone outcome notices need free push; on metered platforms the owner can check the latest decision in `/status` or in the [admin UI](../plugins/web/README.md).

<a id="content-change-cards"></a>`workspace.write`, `rules.write` and `workspace.edit` cards show what a change does without diff markers or surrounding lines, in the workspace locale. A first line names the change, such as `Edit skill file: <summary>`; `rules.write` and `workspace.write` have no summary, so the line only names the change. Each file follows by path, and each changed place in it as `Before:` and `After:`, in file order with a blank line between places. In prose files, such as Markdown, plain text and files without an extension, the card splits text into sentences at `。`, `！` and `？`, at `.`, `!` or `?` followed by whitespace or the end of the text, and at line breaks. It shows only the sentences that change, without list or heading markers, as plain text the platform wraps. A replacement and the sentences added next to it in the same line form one place. A place that only adds sentences reads `After “…the end of the sentence before”, add:` or `At the start of the file, add:`, and one that only removes reads `Remove:`. When a change only inserts or only removes one run of text inside a sentence, the card shows just that run: `After “…about 20 characters before it”, add: <run>`, or `Before “the start of the sentence…”, add: <run>` at the start of a sentence, and `Remove: <run> (after “…”)` or `(before “…”)` for a removal. The quoted text grows until it occurs only once in the sentence. A sentence with two or more changed runs, or with replaced text, keeps `Before:` and `After:`. Other files, such as `.ts` or `.json`, show the changed lines in code blocks. A new file is marked `(new file)` and shows its content, a deleted file is marked `(delete this file)`, and a file without changes is marked `(no changes)`. Platforms without formatting show the same text.

Each card also shows where each change is. After the changes, a `Context` section lists the paragraph of the original file that each change is in. A paragraph is a run of lines between blank lines, and each list item or heading is a paragraph of its own. When a change replaces or adds whole paragraphs, the section lists the paragraphs before and after it instead, with `…` where the change goes. New and deleted files have no context. The changes are then numbered, such as `Change 1`, and the section labels each paragraph with the changes it belongs to, listing a paragraph shared by several changes once. Platforms that declare the `collapsibleText` capability, such as Telegram, show the section collapsed until it is opened; others show it in full. The card first decides which changes it shows exactly as it would without context. It adds the numbers and the section only when they fit in 3,500 characters. Otherwise it shows no numbers or context and ends with `(context in the .txt above)`, and the complete content sent before the card numbers every change and includes its context. `rules.write` and `workspace.write` cards stay in the requesting chat, so their card, context and full content hide configured secrets and token-shaped values, such as `password: …`, with the same redaction as logs and traces; what gets written keeps the original text. Changes are found in the original text before redaction, so a change that only replaces a secret still shows as a place, marked `(changed content redacted)`. Which changes fit on the card, and the count of the rest, are measured on the original text too, so redaction never changes them; when redaction makes the card with its numbers and context longer than 3,500 characters, the card drops them first and ends with `(context in the .txt above)`. Only then can the text of the changes go past 3,500 characters, and a platform that splits long messages, such as Telegram, keeps the buttons on the last message and a collapsed section whole in one message. The redaction only knows configured secrets and token patterns: a value that merely looks like one is hidden too, and a secret that is neither stays visible. `workspace.edit` cards go to the owner and show the text as written.

### Declined approvals

When a card is declined while the tool call still waits for it, as with `system.configure`, `schedule.*`, `exec.request` and other gateway tools, the tool result tells the agent that the action was not approved and that this is a decision, not an error. It also tells the agent not to request it again, even with other arguments, before asking in chat whether to submit it again; a question or a challenge from the requester is not agreement and gets an answer first. When the requester is the owner, the agent says that they declined it. For anyone else, it says only that the request was not confirmed this time and can be asked again, without saying who declined it. A sandbox card that expires is reported as expired, not declined.

After a denial the gateway sends no new card for the same action in that task, whatever the arguments, until the requester sends a new message that reaches the task, such as a [follow-up](memory-and-context.md#follow-ups-and-edits) within its 60-second window. The call returns the same explanation instead, and the task trace records `approval.blocked` with the action, the declined approval, the task ID and the time of the denial, which the [admin console](../plugins/web/README.md) shows on the task's trace. Calls that need no card, approvals of other actions, and later tasks are not affected. A card that the call no longer waits for, such as a `rules.write` or `workspace.edit` card or one decided after the two-minute wait, gets no new tool result; its outcome is posted in the chat, except to a requester who declined it themselves, and if the task is still running when it is declined, the same hold applies. The agents' own permission requests, such as Claude's `Bash` or Codex commands, keep their agent's own denial handling.

The gateway also marks such a declined card in its stored text, so `history.read` and new sessions show it as `❌ Denied`. When the card went to another chat, such as a `workspace.edit` card in the owner's direct message, the requesting chat's stored history gets one line with only the tool name and `❌ Denied`. The line is not sent, starts no turn, and is marked as console-only in the admin console. An agent session that is already open does not receive either one by itself.

On a platform that shows no decision on its cards, such as Teams Personal, a card that no tool call waits for is edited to show `❌ Denied` when it is declined.

### Waiting and expiry

The requesting tool call usually waits up to two minutes for a decision. Rule, skill and workspace guideline edit requests return pending as soon as the card is sent. A pending result does not end the turn: the agent keeps working on the rest of the request in the same turn and session, and does not retry the pending action or do it another way. A pending approval of one of the agent's built-in tools is answered as not allowed for now, with the same instruction. Once the approver decides, the gateway runs the approved action itself and posts the outcome. Pending requests survive a restart, except push approvals: the held message is not stored, so approving one after a restart tells the owner that nothing was pushed.

Schedule approvals expire at the schedule's first eligible run or after 24 hours, whichever comes first. Sandbox requests expire after two minutes. Other approvals expire after 24 hours. Where supported, expiry edits the card and removes its buttons. Withdrawing a request, such as cancelling a schedule that waits for approval, also removes the buttons.

### Chat rules and skills (`rules.write`)

The agent uses `rules.write` to create, replace or delete Markdown files under the current chat's `rules/` and `skills/` directories. It supplies a chat-relative `path` and either `text` (up to 1 MB of UTF-8) or `delete: true`. A `SKILL.md` needs valid YAML frontmatter.

The owner and operators with `rules` make these changes directly; a `--global` user grant covers every chat on the adapter. Other members' changes wait for approval. Claude's built-in file tools reject these writes, and Codex and the execution sandbox keep both directories read-only. Revoking a sender's `rules` grant cancels their pending rule and skill approvals that depended on it. Changes take effect on the next turn. See [Memory and context](memory-and-context.md) for how rules and skills are used.

### Delegated content approvals

An operator with `approvals` can press buttons for plain content writes in the same chat. Content write and rule or skill write cards show the [changes](#content-change-cards), with [long content](#long-content) sent in full before the card. Approving another member's rule or skill write needs both `rules` and `approvals`.

At approval and write time, the gateway checks the requested and resolved paths. Delegated writes exclude dot-prefixed path segments such as `.config/`, files named `settings.json`, `permissions.json`, `AGENTS.md`, `memory.md` or `tsugimori.json`, the chat's `memory/` directory, and paths outside the chat workdir.

### Workspace guidelines (`workspace.edit`)

Only the verified platform owner can request `workspace.edit`. A request has a one-line `summary` and up to 20 changes with distinct workspace-relative paths. Each change takes full replacement `text`, up to 20 ordered `edits` (an exact `old` string that occurs once and its `new` replacement), or `delete: true`.

| Allowed paths                        | Rules                                                                                        |
| ------------------------------------ | -------------------------------------------------------------------------------------------- |
| `AGENTS.md`, `SOUL.md`, `WORDING.md` | UTF-8, at most 1 MB per file.                                                                |
| `skills/<name>/**`, `references/**`  | No symlinks or dot-prefixed segments. `skills/<name>/SKILL.md` needs valid YAML frontmatter. |
| `platform-guides/*.md`               | Markdown files directly under `platform-guides/`.                                            |

Each batch needs one approval card, sent to the owner's direct message on the [primary platform](operations.md#owner-notices) when the gateway knows one, with the summary and each [change](#content-change-cards). When they do not fit on the card, the card stops between changes and counts the rest, and all changes arrive right before it as a [full-content file](#long-content), such as `workspace-edit-1a2b3c4d.txt`. The tool call record keeps the unified diffs, and `/api/tool-call` returns them. The owner or a system operator with `workspace` approves. If any target changed while approval was pending, the whole request is stale. The tool call returns pending as soon as the card is sent, and the turn goes on with the rest of the request. Approved edits apply together, the outcome reply lists the applied paths, and the edits take effect on the next turn. In a Git workspace, the gateway records the changed paths in a local `docs(workspace): <summary>` commit under the requester's native ID; it never pushes.

### Schedule approvals

The agent creates and manages schedules with the `schedule.*` tools described in the [scheduler README](../packages/scheduler/README.md). This section covers who approves them.

An operator with `schedules` can change existing schedules and press eligible delivery approval buttons when the source and current delivery destination are both the granted conversation. The gateway checks the grant when the button is pressed. Designated recipients keep their own approval rights. Delivery to a different chat under delegated authority needs owner approval, and operator listings hide those destinations. When the grant behind an operator's delivery approval is removed, by `/operator … remove` or from the admin console, the schedules it approved are paused and marked revoked; a global grant's removal does this in every chat. Such a schedule resumes only after it is updated and approved again. The owner can also pause, resume and cancel schedules from the console's chat page.

Schedules recognize only the mention links of their own platform; on Telegram, for example, a `teams://` link stays plain text and mentions no one. Outside the owner's direct message, schedule listings and approval cards show mention names for users known in the chat where the text appears; other mentions use a localized placeholder.

An operator's edit, including an edit to their own schedule, drops earlier approval and checks the updated schedule again. When the requester could approve the resulting card, the gateway skips the card and records the requester as the approver. This covers every request from the owner, and requests from an operator with `schedules` whose card they could press in this conversation. A schedule the agent flags with `needsApproval` still shows a card. An edited agent action runs as the editor.

Removing the grant pauses any open schedule that depends on it for an edit, delivery approval or resume. An explicit owner approval authorizes the edited version independently of the editor's grant. Resuming an unchanged schedule in the current chat keeps its delivery approval.
