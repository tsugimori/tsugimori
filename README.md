# Tsugimori

Tsugimori is a self-hosted chat agent framework. The gateway routes messages, enforces permissions, and records processing times. SQLite stores chat history, sessions, approvals, schedules, and traces. Platform, agent, execution, browser, tunnel, and web plugins connect the gateway to external services and provide optional capabilities.

## Quick start

Run the installer as the user who will run the gateway. On Debian or Ubuntu (x64 or arm64), have `curl` and access to `sudo`.

```sh
curl -fsSL https://raw.githubusercontent.com/tsugimori/tsugimori/main/install.sh | sh
```

The installer prints one plan covering the system packages, sandbox backend, private runtime, app and workspace directories, user service, and linger. On Linux, the default sandbox backend is rootless Podman. An interactive installer offers the sandbox and Chromium choices before asking whether to proceed.

Podman uses `podman`, `uidmap` (`shadow-utils` on dnf), and `passt`. The bubblewrap fallback uses `bubblewrap`. The installer batches missing packages for the selected backend, Git, and selected Chromium libraries in one `apt-get` or `dnf` install command. If the service user needs a Podman mapping in `/etc/subuid` or `/etc/subgid`, the installer adds the missing range `100000-165535` in the same elevated invocation. Existing entries are kept.

The installer uses private Node.js and Corepack under `~/tsugimori/runtime/bin`. If the private runtime is missing or unsuitable, it downloads a Node.js 24 release from nodejs.org and verifies the archive checksum.

Pass flags after `sh -s --` when piping the installer. Flags override their environment equivalents. Set boolean environment values to `yes` or `no` (`true`/`false` and `1`/`0` also work).

| Flag                           | Environment            | Effect                                                                                                                |
| ------------------------------ | ---------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `-y`, `--yes`                  | `TSUGIMORI_YES`        | Accept defaults, including Chromium, and skip interactive installer prompts and wizards.                              |
| `--no-onboard`                 | `TSUGIMORI_NO_ONBOARD` | Skip platform and agent wizards. System packages, the selected browser, and the service are still installed.          |
| `--dry-run`                    | `TSUGIMORI_DRY_RUN`    | Print the plan and exit successfully without making changes.                                                          |
| `--browser`, `--no-browser`    | `TSUGIMORI_BROWSER`    | Select or skip Chromium. With no terminal, Chromium is skipped unless selected or defaults are accepted with `--yes`. |
| `--sandbox podman\|bubblewrap` | `TSUGIMORI_SANDBOX`    | Choose the sandbox backend for a new Linux install. Defaults to `podman`. Use the flag to change an existing install. |
| `--version <ref>`              | `TSUGIMORI_VERSION`    | Install a Git branch, tag, or commit. A fresh install defaults to `main`.                                             |
| `--dir <path>`                 | `TSUGIMORI_DIR`        | Set the installation root, which defaults to `~/tsugimori`.                                                           |
| `--repo <url>`                 | `TSUGIMORI_REPO`       | Set the Git repository for a new checkout.                                                                            |
| `--no-service`                 | `TSUGIMORI_NO_SERVICE` | Skip the user service and linger and print the manual start command.                                                  |

Have your Telegram bot token and numeric Telegram user ID ready for onboarding. The installer offers Telegram setup first, then asks you to choose an agent. The Codex wizard downloads a managed release and starts device sign-in. With no terminal, the installer skips the wizards and prints commands for the remaining steps. [Telegram setup](plugins/platform-telegram/README.md) · [Codex setup](plugins/agent-codex/README.md)

The install summary shows the sandbox backend, packages installed during the run, any subordinate IDs added, the private runtime path and Node.js version, app and workspace directories, active revision, user unit path, and linger status. When the user service can run, the installer attempts to enable linger so it can survive logout. If authorization is needed in a later session, the summary prints the command to run. Re-run the installer to repair missing packages or the runtime and resume setup with the same workspace. Use `--version` to select a different app revision. On a re-run, `--no-browser` skips Chromium provisioning and preserves existing browser settings. The workspace keeps its configured sandbox backend unless you pass `--sandbox`.

Send `/status` to the bot in a direct message, then send a message to start a conversation. A workspace can also start with zero platforms or zero agents. With a platform and zero agents, the gateway still records ordinary incoming messages and tells the owner when a triggered message has no agent.

## Workspace and conversations

| Path                            | Purpose                                                                                                                                                        |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tsugimori.json`                | Validated JSON configuration.                                                                                                                                  |
| `data/tsugimori.db`             | Default SQLite database. `init` creates the directory and applies migrations.                                                                                  |
| `AGENTS.md`                     | Workspace-specific habits and tone.                                                                                                                            |
| `SOUL.md`                       | Agent identity and persona.                                                                                                                                    |
| `memory/global.md`              | Workspace-wide notes about the agent, sourced from the owner's own statements.                                                                                 |
| `WORDING.md`                    | Writing rules for every output.                                                                                                                                |
| `platforms/<kind>.md`           | Optional rules for the current platform.                                                                                                                       |
| `skills/<name>/SKILL.md`        | Workspace skill discovered by the gateway and read on demand with `guide.read`.                                                                                |
| `chats/<adapter-id>/<chat-id>/` | Per-chat working directory for `memory/`, `rules/`, `skills/`, `.config/agents.json`, and `.config/permissions.json`. Directory names are encoded when needed. |
| `permissions.json`              | Optional deployment workspace file for chat operator grants that follow a user across chats on their adapter, and for system operator grants.                  |
| `agents/<id>/home`, `runtime/`  | Default per-agent login homes and managed runtime files.                                                                                                       |

Keep the deployment workspace separate from the framework checkout. Chat rules take precedence over platform and global rules. Permissions come from the gateway. Save chat-wide instructions in `rules/<name>.md` and repeatable procedures in `skills/<name>/SKILL.md` using `rules.write`. Changes take effect on the next turn. With Git available, the gateway records chat rule and skill changes under the requesting user's native ID. The `workspace.configure` agent tool can request owner approval for chat defaults for agent, model, and thinking. The gateway records approved settings in `.config/agents.json`, SQLite, and the chat's Git history when recording is enabled.

The `system.configure` agent tool changes gateway settings in one batch after the owner approves the card. The card lists each setting with its current and requested value. It covers `defaultAgent`, `locale`, `name`, `timezone`, `notifications.startup`, `context.*`, `stickers.model`, `scheduler.*`, `preview.maxTtlMinutes`, `records.maxBytes`, `update.checkMinutes`, `agents.<id>.{model,thinking,serviceTier,compactAt,enabled,version}` and `platforms.<id>.richMessages`. A change sets a value or deletes it to restore the default. `clearChatOverrides` clears the provider, model, thinking and speed overrides of every chat. The gateway validates the whole configuration before saving and reloads it afterwards. Owners, ingress, credentials, sandbox, web, approvals and plugin options stay out of reach; the owner edits those directly.

Guided setup saves credentials to private credential files. Options such as `tokenEnv` name a saved credential and its process environment fallback. The saved value takes precedence when both are set. Container deployments can supply credentials in the service process environment.

### Workspace and chat skills

Put shared skills in `skills/<name>/SKILL.md` and chat skills in `chats/<adapter-id>/<chat-id>/skills/<name>/SKILL.md`. A chat skill with the same name takes precedence in that chat. Start each file with YAML frontmatter. Match the lowercase-hyphenated folder name in `name` and use a one-line `description` that says when to use the skill. Put the procedure below the closing delimiter.

```markdown
---
name: search-memes
description: Find and send a meme image, including SpongeBob frames.
---

Look for a matching frame in the shared captions before searching the web.
```

The gateway discovers changes on the next turn and logs invalid skills. It lists up to 50 skills by name, with descriptions capped at 200 characters. Agents use `guide.read` with `skills/<name>/SKILL.md` before a matching task. Other files in the same skill folder can be read by the same tool. Reads are scoped to the workspace skills and the current chat. The example workspace includes the full meme search skill.

After deploying this change, move the existing chat, document, and code writing guides to `skills/writing-chat/SKILL.md`, `skills/writing-document/SKILL.md`, and `skills/writing-code/SKILL.md`. Add frontmatter to each and remove the old guide table from the deployment's `AGENTS.md`.

### Global, chat, and personal memory

Each chat can store shared notes in `memory/chat.md` (2 KiB) and personal notes in `memory/people/<native-user-id>.md` (1 KiB per person) under its working directory. Long encoded user IDs use a SHA-256 filename. Entries are Markdown bullets with the source date and message ID. An addressed turn can save and consolidate durable preferences, chat facts, and open commitments with `memory.save` and `memory.edit`.

The workspace stores global notes in `memory/global.md` (2 KiB). Use global scope for the agent’s identity, character details such as its birthday, and standing global defaults. The gateway verifies the platform sender ID of the source message for every global write. Global notes come from the owner's own statements or corrections. Exclude forwards, quotes, chat-specific details, other people's information, and private chat material unrelated to the agent. A global bullet includes the source chat as well as the date and message ID, for example `- Agent birthday is 2001/01/22 (2026-12-02, msg 42, chat telegram:main/123)`. Operators can move existing eligible bullets into this file and add the source chat. Edit `SOUL.md` by hand.

Global notes appear before each chat’s shared notes and the capped set of recent participants’ notes. Groups, DMs, scheduled turns, and background memory can use global notes. Incognito turns skip memory. Anyone can call `memory.view` with global scope, and the web console shows global notes on the Overview and in task context when loaded.

Ask the agent to forget a specific fact or everything about you in this chat. `memory.delete` applies immediately. Use `memory.view` to see your entries. The `memory` grant permits viewing or editing other people’s entries and listing the chat’s files. The owner can access any chat’s memory. Memory changes appear in the web task record. Chat and person changes also appear in the chat's Git history with sender and message attribution.

Background consolidation is on by default in allowlisted chats. Use `/memory` to see its status. The owner and operators with the `/memory` command grant can change it with the buttons, `/memory on`, or `/memory off`. With consolidation on, the gateway processes new messages after 50 messages or 30 minutes of quiet, up to 12 passes per chat in 24 hours. Each pass uses an ephemeral session, has access only to memory tools, skips incognito messages and threads, and sends nothing to the chat. It saves owner statements about the agent in global notes and removes equivalent shared bullets from the source chat after the global save succeeds. It can run with `/trigger off`. Addressed turns can still read, save, and forget memory with background consolidation off.

Telegram platform entries can set `richMessages` to `true` for native Markdown tables on supported clients. The default shows tables as bullet groups. The setting reloads while the gateway is running. [Telegram configuration](plugins/platform-telegram/README.md#configuration)

An agent can stay silent by returning `NO_REPLY: <short reason>` on a single line. A bare `NO_REPLY` also works. The console shows the reason, and any required approval notice still goes out.

Text before tool calls is a temporary status on platforms that support it. Agents use `send.message` to leave a message in the current turn and `schedule.create` for future delivery. LINE keeps separate bubbles when the turn fits in five message objects. For longer turns, it joins each run of adjacent text and splits oversized runs at paragraph or line breaks where possible. Any remaining overflow uses metered push. [LINE delivery](plugins/platform-line/README.md#delivery-and-limits)

### Execution records

Open a task in the owner console to inspect its trigger decision, resolved model, session, new input, transcript, output, delivery receipts, and stage timings. The context view loads referenced message and summary revisions and guideline files on demand. Git-tracked guidelines are read from their recorded commit. Modified or untracked guidelines in a Git workspace are saved by content hash. Guidelines in a workspace without Git have hash references only.

The console shows task token totals and the prompt cache hit ratio when the provider reports cached input. Task details show the final context size separately, along with token totals and prompt composition per agent run. Tool and instruction hashes help identify changes across a resumed session.

Run `corepack pnpm exec tsugimori prompt-report ./ws [--json]` under the running gateway's OS account. The command reads the local gateway socket and reports sizes, IDs, hashes, and usage counts. It lists each attached platform's framework tools by description and serialized input schema size, including the existing incognito and cross-target schedule variants. Provider-supplied tools are outside the framework inventory.

The report shows the rolling summary available to carry over after `/new`, its serialized block size, and the 4,000-character limit. Its token estimate divides UTF-8 bytes by four, rounded up. Each chat includes up to ten persisted runs, recorded compactions and session resets, and the active agent's `compactAt`. The p50, p90, and max use the latest run with input usage in that window from each chat. A missing provider metric is shown as a dash in text and `null` in JSON.

The console also shows raw Telegram and LINE message payloads when available. Private commands omit their raw payload. Agent text, visible reasoning, and tool details use secret redaction. Stored tool arguments and results are capped at 64 KiB per field, with a 4 KiB cap for web search results. Both agents record native search as `web_search`, with the query, outcome, duration, and result counts and URLs when the provider supplies them. `web.toolDetails.maxChars` controls how much the console displays.

`records.maxBytes` defaults to 2 GiB (2,147,483,648 bytes). The gateway checks usage one minute after startup and hourly thereafter. When usage exceeds the cap, it prunes the oldest transcripts and task input/output, then raw message payloads, then unreferenced guideline blobs and summary versions. It aims for 90% of the cap and keeps task outcomes, message text, and tool-call metadata. Records have no age limit.

A managed gateway includes its release commit in task context references.

Owners are identified by native platform user ID. Set `owner` by adapter ID or platform kind, with the adapter ID taking precedence. When an owner adds a platform from chat, the gateway sends its pairing code privately once the unowned platform attaches. An owner can also DM `/setup pair new <id>` to a bot they own to replace the code. An operator with the `setup` system grant can run `/setup pair new <id>` in any chat; the code goes to the owner's DM. For the first owner, run `corepack pnpm exec tsugimori pair ./ws --adapter <id>`. Send the resulting `/setup pair <code>` line to the new bot in a DM within 24 hours. Issuing a new code for the same adapter replaces the previous code. Pairing or configuring an owner invalidates any pending code. Owners trigger the agent in a DM or by mentioning the bot. In an allowlisted chat, members can trigger it by mentioning or replying to the bot. Ordinary messages can enter chat history even when they do not trigger a turn.

The gateway resumes an existing agent session when possible, using new chat content since its previous turn. Chat overrides take precedence over approved chat workspace settings, then the agent entry, then provider defaults. Codex and Claude support changing model, thinking, and fast settings on the next turn of an existing session. Switching agents or changing an option that requires a fresh session rebuilds context from that chat's stored history.

Each chat can run up to three tasks at once by default, including scheduled agent tasks. Tasks above the limit wait in arrival order. Use `/parallel` to see the chat’s limit and how many tasks are running, `/parallel 1` to run one at a time, or `/parallel default` to restore the default. Lowering the limit lets running tasks finish and applies to the next start. Cancelled tasks free their slots immediately, even while they shut down. A regular task that overlaps another task able to save the same session uses a fork of the stored session when the connector supports it, or assembles context for a fresh session. Scheduled tasks, `/ask`, `/btw`, and private incognito threads allow a regular task to resume its stored session. A task saves its session only if no overlapping task has saved a newer one since it started. Later turns pick up chat replies that session has yet to see. A reply that qualifies as a supplement joins the newest running task it can supplement. Each task replies to its own source message.

Reply with `/stop` to a task’s source message, a supplement it absorbed, or a progress message or reply the bot sent for it. This stops the matching work, including any queued task for that message. Send `/stop` on its own to stop all running tasks and clear the queue, subject to the sender’s permissions.

Manual `/compact` waits for the chat's running tasks to finish so it can update the stored session.

When session instructions change, such as a change to `AGENTS.md`, rules, skills, or the workspace locale, the next regular turn starts a fresh session. It loads the rolling summary and recent messages as after `/new`. The gateway records the reset without sending a chat notice. Existing sessions without an instruction hash also restart once after upgrading.

The workspace `locale` sets the default reply language for fresh agent sessions. Use `zh-TW` for Traditional Chinese with Taiwanese wording or `en` for English. Agents are instructed to reply in the sender's language when it differs from the default. With `zh-TW`, agents are also instructed to avoid switching to Simplified Chinese or Japanese on their own.

In groups, follow-ups from senders who could trigger the bot can reach an active or queued normal Codex or Claude task as reference context. An active task in a group or direct chat can also receive edits to its source message or collected follow-ups. A queued task starts with the edited text. The window lasts up to 60 seconds from the original question and closes when the model writes its final answer or the task sends its first message, whichever comes first. Context reaches the model only while it is waiting on a tool call, so a follow-up never starts another response after the answer is written. If a late response is still silent, the earlier answer is kept. The 20-entry and 4,000-character limits for supplements include edits. The task record marks those entries as context-only supplements.

Claude keeps workspace and platform guidance and the workspace skill list in the system prompt across chat turns. Both adapters put trusted instructions for a single turn after the conversation input in a delimited section. The recorded instruction hash covers session guidance, including the contents of listed skills.

### Failed turns

The gateway can retry a failed agent turn before any answer or media has been delivered and before a tool may have caused a side effect. Read-only tools and progress messages still allow retries. Sending a message, changing a schedule or file, running a command, or requesting approval prevents retry when it may have changed state. A progress message can be reused and is cleaned up when the task ends. Collected follow-up messages are included in the retry.

Overload, rate limits, server and connection errors, and provider errors classified as unknown can retry up to twice in the same session. The delays are 3 seconds and then 10 seconds, or the provider's retry delay when available, capped at 30 seconds. Refusals and invalid requests can retry once immediately in a fresh session. Each task has at most three attempts. Authentication, billing, account holds, OAuth or verification errors, missing models, output limits, cloud credential errors, context assembly failures, and delivery failures end the task. Stopping the task, deleting its source, or rerunning it for an edit cancels pending retries.

Scheduled turns, `/btw`, and `/ask` keep their retries separate from the chat's main session. If an ephemeral session cannot be resumed, the retry opens another ephemeral session. Retries are quiet in chat. A failure notice for a provider error is sent only after the last attempt. The task page in the web console shows the failed attempts, redacted errors, and retry delays.

### Agent web capabilities

Set `agentWeb.search` and `agentWeb.fetch` in `tsugimori.json` to change the workspace defaults. Each defaults to `true`. An agent entry can override either field under `agents[].web`. For example, `"agentWeb": { "fetch": false }` disables all gateway web tools by default, and `"web": { "fetch": true }` on an agent entry re-enables it for that agent. The chat's selected agent determines the policy for all members. Incognito, background purpose runs, and runs with tools disabled omit both web capabilities.

Native search runs at OpenAI for Codex and Anthropic for Claude. Codex uses its cached search mode. The gateway offers `web.fetch`, `web.download`, and `web.media` to both agents. The [Chromium browser plugin](plugins/browser-chromium/README.md) adds `web.browse` and the logged-in browser tools. Claude's native `WebFetch` is available only outside gateway execution scopes, where it makes requests from the host, keeps its existing approval flow, and follows the fetch setting.

`web.fetch` makes an anonymous HTTP or HTTPS GET from the gateway, rejects URL credentials and non-public IP addresses, and validates DNS at every hop before connecting directly to a vetted address. It allows three redirects and has a 10-second deadline, a 512 KiB body limit, and a 12,000-character text limit. It extracts text from HTML and includes up to 512 characters of the page title when present. It returns plain text, JSON, and XML as text. Other media types and encoded bodies return metadata only. Results include the final URL, HTTP status, content type, and truncation flag. The title and page text are marked as untrusted external content. When the requested or final hostname matches a site in `plugins["browser-chromium"].sites` and the logged-in browser is available to the chat, the result includes `loggedInAvailable: true` and a hint to use `web.browse` unless the user asked for anonymous access.

Try `web.fetch` first for ordinary URLs. Use `web.browse` for Threads or X post links and JavaScript-rendered pages. For sites without a configured logged-in profile, `web.fetch` can flag an empty or short page, a sign-in page, or an HTTP 401 or 403 response. Its `incomplete: true` hint tells the agent to try `sourceFind` or anonymous `web.browse` and to ask the owner with `web.request_site` if an account is still needed to see the content.

Both tools accept `sourceFind`, a case-insensitive literal search of 1–200 characters. Each result gives the total `sourceMatchCount` and up to 10 `sourceMatches`, with a block name or `html`, a character offset within that block or the HTML, and an untrusted snippet with up to 300 characters on each side of the match. Set `sourceOffset` to the number of matches to skip. Searches decode JSON string escapes. `web.fetch` searches its decoded response body. `web.browse` searches the rendered DOM and up to 2 MiB of the original navigation response when available, skipping duplicate snippets across those sources.

When the readable text is shorter than 200 characters or you supply `sourceFind`, the tools return `pageData`. It includes up to 15 title, description, Open Graph, and Twitter meta values capped at 300 characters each, up to three JSON-LD blocks capped at 2,000 characters each, and up to 20 script summaries with an ID, type, and byte length. Script summaries cover JSON scripts, scripts with IDs, and inline assignments such as `window.__STATE__ = {...}`. Use `sourceFind` to inspect the block contents. The tools mark returned page data as untrusted and redact known secrets from persistent page summaries and snippets.

By default each browse call opens a fresh anonymous context and page in the task’s Chromium process. The tool adds structured post data for Threads and X, reports direct reply coverage, and can use X’s public embed fallback. The `mediaUrls` entries provide each media item’s `kind` and direct `url`. The `streams` count reports video sources that were served as streams. When a browse result has fewer than 200 readable characters and contains no structured posts, it returns `incomplete: true` with a hint to check `pageData`, use `sourceFind`, or take a screenshot before reporting missing content or answering from search results. The tool waits for page text to stop changing, up to 8 seconds. The optional `wait` adds a minimum delay of 0 to 5,000 milliseconds before that check and is rarely needed. Calls have a 48-second deadline including queue time. At most two anonymous browsers run per gateway process. Their pages stay open until the task ends, the browser reaches its 10-minute limit, or another task needs its slot.

Use `web.download` for public file URLs and media links returned by `web.browse`. It writes a temporary file to the chat workdir and returns the final URL, MIME type, size, path, and source. It uses a copy of the response from a page in the same task when available and makes a guarded GET otherwise. A download can take up to 60 seconds, with a limit of 50 MiB per file and 100 MiB of recorded browser responses per task. Supported images appear directly in the tool result and use the same limits as chat image attachments. Process audio, video, and other downloaded files with `exec.run` in the workdir.

Use `web.media` first for video or audio page URLs. It returns metadata, a timestamped subtitle excerpt when available, and labelled JPEG contact sheets with evenly spaced video frames by default. Use `frames.mode: "interval"` with `frames.every` for fixed spacing, `frames.mode: "scene"` for cut-heavy videos, or `layout: "single"` for up to 12 individual JPEGs. Use `exec.run` to inspect the local file in more detail. Audio speech is available to the agent through subtitles. Set `download: false` for metadata and subtitles, or pass a time range such as `"10:00-15:00"` or `"90-150"` to download a section. Pass `subtitles` to set language preferences. The default order starts with the media language, followed by `zh-Hant`, `zh`, `en`, and `ja`. Manual tracks take priority over automatic tracks.

By default, [yt-dlp](plugins/yt-dlp/README.md) runs first, followed by [Chromium](plugins/browser-chromium/README.md) when enabled. The tool reports the selected extractor and any earlier errors. Use its `extractor` argument to select one explicitly. Both extractors use guarded egress. yt-dlp uses the current route for destinations that match a site in `plugins["browser-chromium"].sites`. The logged-in profile applies only to sites approved in `plugins["browser-chromium"].sites`. Subtitle files and downloads live under `media/<id>/` in the chat workdir. Request the media again if a later task needs it.

| Setting                    | Default                                                  | Effect                                                                     |
| -------------------------- | -------------------------------------------------------- | -------------------------------------------------------------------------- |
| `web.media.extractors`     | `["yt-dlp", "browser"]` filtered to available extractors | Default extraction order                                                   |
| `web.media.domains`        | `{}`                                                     | Domain suffix to ordered extractor list. The longest matching suffix wins  |
| `web.media.maxBytes`       | `209715200`                                              | Per-download byte limit                                                    |
| `web.media.timeoutMs`      | `600000`                                                 | Overall timeout in milliseconds                                            |
| `web.media.cleanupDelayMs` | `1800000`                                                | Time from task completion to media removal. Use zero for immediate cleanup |

The gateway removes expired media from finished tasks when it starts. Each completed task schedules one cleanup for its own files.

Enable anonymous browsing with `"plugins": { "browser-chromium": {} }` in `tsugimori.json`. Run `tsugimori setup <workspace> --yes` as the gateway service user to install the headless shell and required Linux libraries. At startup the plugin attempts to launch the shell. A failed launch hides the browser tools and shows the fix command in `/status`. See the [browser plugin setup](plugins/browser-chromium/README.md) for runtime paths and migration.

#### Logged-in browsing

Set `display` to the gateway’s local X display and add at least one site under `plugins["browser-chromium"]` to start a headed Chromium alongside the anonymous browsers. If the display uses X authentication, give the gateway service user access to it and set `XAUTHORITY` in the service environment. The browser window fills a 1920×1080 display. The optional Selkies plugin can run Xvfb and provide owner control on that display. The service user needs the full Chromium build in its Playwright cache, which it can install with `node app/current/plugins/browser-chromium/node_modules/playwright-core/cli.js install chromium --no-shell`. [Selkies setup and access configuration](plugins/handoff-selkies/README.md)

```json
{
  "plugins": {
    "browser-chromium": {
      "display": ":99",
      "sites": [
        { "match": "threads.com", "profile": "main", "concurrent": true }
      ]
    },
    "handoff-selkies": {
      "exposure": "during-handoff"
    }
  }
}
```

Each `match` is a domain name that covers the domain and its subdomains. The most specific match wins. All entries share one named profile, and `web.browse` reports the profile name or `anonymous` in `identity`. An unconfigured URL opened with `web.browse` uses the anonymous browser. Agent tabs in the logged-in profile refuse top-level navigation to unconfigured sites. When a task ends, its persistent tab stays open for 30 minutes. The next task to use the persistent browser from the same chat and thread adopts that tab at its current page. A newer parked tab replaces the previous one for that conversation. `concurrent` defaults to `true`. Set it to `false` to hold that site for one task at a time until the task ends.

When `web.browse` still lacks content because a site requires an account, or when a task needs to sign in, the agent can call `web.request_site` with a public hostname in `match`, a `reason` of up to 300 characters, and an optional named route from `web.routes`. The owner, or an operator with the `browser` system grant, approves through the regular approval card. An approved site joins the shared profile, or `main` if the list was empty, and is available to `web.browse` without restarting the gateway. Approval gives the profile access to the site. Signing in is a separate step. A blocked top-level navigation in the logged-in browser names the hostname and points the agent to `web.request_site`. The approval card includes this text.

> After approval: this site opens in the logged-in browser from now on. If it is not signed in yet, the agent signs in with a saved Bitwarden login or hands the tab to you. If there is no account, it asks you before signing up.

If a configured site shows a login page and has no saved login, the agent tells the owner and waits for them to choose sign-up, handoff, or removal before retrying in any task. The agent uses `web.signup` only if the owner chooses sign-up. When the owner asks to remove a site, `web.remove_site` removes the exact hostname in `match` from `plugins["browser-chromium"].sites` without an approval card or gateway restart. The profile, cookies, and vault entries are retained. If no other entry covers the hostname, `web.fetch` stops suggesting the logged-in browser and `web.browse` uses an anonymous session.

Set `plugins["browser-chromium"].sites[].route` to a name from `web.routes` to use a SOCKS5 tunnel by default for that site's domain and subdomains. For example, set `"route": "tpe"` on the site and configure the `tpe` route below. The gateway resolves DNS, checks that the addresses are public, and connects through the tunnel to a pinned IP address. `web.browse` reports the page's `route`. Pass `route: "tpe"` when the user asks for it or the default connection is blocked or geo-restricted. The route changes the visible IP address and region. The shared profile remembers the selection for the site until gateway restart or another explicit selection. Use `route: "direct"` to connect directly. `web.act` uses the site's current route. In an anonymous browse, the selection applies to the entire page session.

On a configured site, `web.browse` and `web.act` return up to 60 visible, enabled `controls` in page order, including controls in same-origin frames. `controlsTotal` counts all matching controls, and `controlsTruncated: true` means there are more after this page of results. Use `find` for a case-insensitive substring match on names or links, and `offset` to skip matching controls. Each control has a short `ref`, an accessible name or fallback, and relevant state such as its value, whether it is checked, or its select options. Control text is wrapped as untrusted page content, and password and one-time-code values are omitted. Links include a redacted `href` when available. Open it directly with `web.browse`, which resolves same-origin paths such as `/p/ABC123/` against the current persistent tab.

Use `web.act` on the current configured HTTPS page to click, fill, select, check, uncheck, or press a key using a control ref from `web.browse` or `web.act`. The next read or action replaces the refs. When a page asks for a decision the user has not made, describe the options in chat and ask the user first. This applies to consent, account recovery and security prompts, purchases, sending messages, deleting items, and changing settings. Act after the user replies. Agent clicks and Enter presses require gateway approval when a control's accessible name or submit label signals a consequential action such as Publish, Delete, Pay, Send, or Allow. The approval names the page origin, control, and action. Link targets are exempt from this approval, and fallback display names do not trigger it. Non-GET browser requests are audited and guarded separately. Use `web.login` to enter sign-in credentials and `web.signup` to enter a new account password.

If the control is missing from the list, use `action: "click"` with `x` and `y` from a full viewport screenshot. Coordinates are in CSS pixels, measured from the top-left corner. Set `button: "right"` for a right click or `double: true` for a double-click. The result reports the resolved `target` and always includes a full viewport screenshot. Coordinate clicks use the same approval, navigation, and stuck detection as ref clicks. After pointer movement, the click proceeds if the target is still the same element and its approval requirement and any approved label still match.

After a failed step, look at a screenshot once, try at most one reasonable alternative, then ask the user how to proceed. Repeating a click or the same key press on the same control twice without visible progress, or making six consecutive actions without progress, returns `stuck: true`, an instruction, and a viewport screenshot. Progress includes changes to the page URL (excluding the fragment), visible text, or the number of open tabs. For fill, select, check, and uncheck, a changed field value also counts. Further actions on the stuck page are blocked until its fingerprint changes, the owner takes over, or a new task starts. The agent can still read the page, send the screenshot, or request handoff.

Set `humanize: true` on `web.act` when the user asks for it or a site seems to ignore instant input. The browser moves the pointer before clicking and types fills character by character, up to 300 characters per fill. The default is `false`. Any required approval happens before the pointer moves.

Set `screenshot: true` on an anonymous or persistent `web.browse` read or a `web.act` action to capture the tab viewport after the page settles. Use `screenshot: { clip: { x, y, width, height } }` to capture viewport coordinates. On persistent pages, use `screenshot: { ref }` to capture an element from the current control refs with 16 CSS pixels of padding. Add `grid: true` to the screenshot object to draw labeled lines every 100 CSS pixels on the image. For a region screenshot of the current persistent tab with `web.browse`, pass its current URL to retain the page state. Regions are clamped to the viewport, and coordinate clips have a minimum size of 32 by 32 CSS pixels. The result includes the captured `clip`, the `viewport` size in CSS pixels, and the image’s workspace-relative path under `.tsugimori/browser/`. To read small text, take a region screenshot instead of processing the image yourself.

When asking about a page, the agent includes the screenshot in the chat using `send.image` with that path. It sends screenshots that show its own account details, and asks first when a screenshot shows more sensitive content such as card numbers or codes. The browser clears focus before capture. Screenshots can show visible page content, including sensitive information, and are sent to the chat without text redaction. Each capture replaces the task’s previous screenshot and removes screenshots older than one hour. Tool results in the records retain the screenshot path and capture dimensions without the image bytes.

The browser stores its profile in `runtime/browser-chromium/profile`, with `runtime` next to the workspace directory (`ws` in a standard deployment). The Selkies control stream holds `runtime/handoff-selkies/owner.lock` until the last control client disconnects. Chromium accepts downloads while Selkies reports an active owner, so Chrome Web Store extensions can install during a control session. Read-only viewers never hold the lock.

The gateway keeps task tabs open while the owner has control and waits to take screenshots until the owner releases the lock. Interrupted reads wait for release and resume on the same tab within their original deadline. If the owner keeps control past the 48-second deadline, `web.browse` reports that the browser is in use and the next call can reuse the tab. An interrupted sign-in or action stops so the agent can check the page before trying again.

Configure `ingress.endpoints["handoff.control"].hostname` to enable `web.handoff` for tasks with an open persistent tab. The stream is restricted to `owner` by default. The tool brings the tab to the front and sends the reason and viewer link to the task's chat. Use it for steps the agent cannot complete, such as a CAPTCHA or a code it does not have. It waits up to 15 minutes for the owner to connect and disconnect, then returns the tab's URL and title or reports that the owner closed the tab.

#### Bitwarden

Run `/setup add bitwarden` as the workspace owner to install the standalone CLI from Bitwarden’s GitHub releases and enter your vault credentials privately. The plugin adds `web.login` and `web.signup` for configured HTTPS sites in the task’s persistent tab. For new agent-dedicated accounts, `web.signup` generates a password, creates a vault item, and fills the sign-up fields. Use `web.act` to finish and submit the form. The plugin never edits or deletes vault items. For two-factor sign-in, store the TOTP secret in the Bitwarden login item and call `web.login` again on the two-factor page. You can also install the Bitwarden browser extension through the owner's remote viewer. [Bitwarden setup and configuration](plugins/bitwarden/README.md)

Browser pages can use any HTTP method and open WebSockets through the public-address proxy. Service workers are blocked, and the gateway closes agent popups. While the agent has control, the persistent browser guards passwords and one-time codes filled by `web.login`, `web.signup`, or `web.act`. It keeps those values in memory with the tab and blocks matching requests and page WebSocket messages to other sites. WebSockets opened directly by workers use Chromium’s native connection and bypass Playwright’s frame routing. Blocked attempts notify the owner with the task and destination. Sign-in waits up to 15 seconds after pressing Enter for the page to settle.

The console task page shows up to 500 persistent-browser non-GET/HEAD requests and page WebSocket connections, then counts additional entries. The audit shows the destination host and path, page origin, route, status, and response size. Yellow flags mark destinations outside configured sites and the page's site. Red flags mark blocked secrets. The audit omits queries, headers, and bodies.

### Context and summaries

The framework adds trusted authorization guidance to each chat task, including scheduled agent tasks. It uses the platform's configured or paired owner and the sender's effective operator grants to determine who can authorize actions. The agent calls the appropriate tool and leaves pending feedback to the gateway. If the agent mentions a pending action, it says only that the action needs a quick confirmation. Keep `AGENTS.md` focused on workspace-specific habits and tone.

A fresh session receives rules, any usable rolling summary, and recent raw messages. `context.recentMessages` defaults to 30. With summaries enabled and an applicable summary cursor, a fresh session can receive up to `recentMessages + 40` raw messages after that cursor, including when the summary text is still empty. Without an applicable cursor, the base limit applies. The database keeps raw messages without a retention limit.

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

The first summary can run as soon as the backlog reaches the threshold. When `maxBatchChars` cuts a batch and at least `minMessages` remain, the next batch skips the interval. The saved summary is capped at 4,000 characters. Summary settings reload while the gateway runs. Agent session compaction is separate and preserves space in the provider's session. [Codex compaction](plugins/agent-codex/README.md#compaction) · [Claude compaction](plugins/agent-claude-sdk/README.md#compaction)

Agents can use `history.search` to find literal text in the current conversation, including its topic when applicable. Pass one string or an array of 1–10 strings as `query`. Send synonyms and spelling variants together in one call. Search matches case-insensitively and accepts `match: "any"` (the default) or `match: "all"`. Results are newest first, include the `matched` terms in request order, and show an excerpt around the earliest match. Use `userId` to filter by sender or `fromTime` and `toTime` for inclusive recording times in Unix milliseconds. Reuse the search arguments with `next.beforeSeq` to get older matches.

After a search, use `history.read` with `seqs` to read up to 20 hits in one call. It returns the original text in ascending sequence order and lists unavailable sequence numbers in `missing`. For a single message or an inclusive range, supply `seq` with optional `throughSeq` and `offset`. Both tools return at most 50 messages per page. Read results stay within 40,000 characters. Pass `next.seqs` as `seqs` to fetch the rest of a batch. A `seq` and `offset` in `next` continue an oversized message. If a batch also has later messages, the oversized message's `seq` and `offset` appear in `continuation`. Results show recording times in the workspace time zone when available.

For Telegram and LINE, chat context includes attachment metadata and quoted
messages when available. Agents can use `attachment.get` with a message ID and
attachment index to download a file into the current chat workspace. Image
downloads made with this tool are removed when the task ends. With `ffmpeg` on
PATH, supported inbound images reach the model from memory. For LINE stickers
and stickers from named Telegram sets, later turns use a cached English
description when available. The agent can still load the original image with
`attachment.get`. The LINE content API serves attachments hosted by LINE.

Agents can send media in the current conversation using the tools supported by
its platform. `send.image`, `send.file`, and `send.audio` accept a chat workspace
path or `{ "attachment": { "messageId": "...", "index": 0 } }`. `send.image`
also accepts a public HTTP(S) URL, and `send.audio` accepts a public HTTPS URL,
in `url`. To send several images together, pass `images` with one source per
item, up to the platform's group limit. Put a short explanation or question
about the images in `caption`. `send.audio` needs `ffmpeg` on PATH to
decode and convert the audio. Telegram sends a voice message by default and an
audio track with `music: true`. LINE sends an AAC/M4A audio message. When a final
reply contains Markdown images, a failed download leaves the image's URL in
the text. On Telegram, the final reply can become the caption of an uncaptioned
`send.image` upload or the reply's Markdown images. Telegram sends up to ten
images in one album. Text over its 1,024-character caption limit goes in a
message after the images. LINE includes queued media with the final reply and
places an explicit `caption` in a text bubble after the images. [LINE delivery](plugins/platform-line/README.md#delivery-and-limits)

Telegram sticker sets are indexed in the background for `sticker.search`. The
index stores file IDs and descriptions without retaining image grids. The
default agent needs vision support and `ffmpeg` must be on PATH. Set
`stickers.model` in `tsugimori.json` to select a low-cost vision model for
that backend. The same model describes uncached stickers after a chat task.
By default the gateway uses the connector's economy model when available, then
the default agent's configured model. LINE searches its bundled official
sticker catalog.

## Chat commands

The permissions in this table apply equally to human and bot senders.

| Command                                                         | Who                                                         | What it does                                                                                                                                            |
| --------------------------------------------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/help`                                                         | Owner or members of an allowlisted chat                     | Lists the commands available in this chat.                                                                                                              |
| `/status`                                                       | Owner or granted operator                                   | Shows gateway health, chat activity, incognito mode, and system state.                                                                                  |
| `/update`, `/update auto on\|off`, `/update interval <minutes>` | Owner or system operator                                    | Checks now and shows the current and latest revisions, or changes automatic updates or the check interval. Changing either setting needs `update.auto`. |
| `/model [provider] [model]`                                     | Owner or granted operator                                   | Shows the current provider and model, then offers provider and model choices.                                                                           |
| `/thinking [level]`                                             | Owner or granted operator                                   | Shows or sets reasoning effort for this chat. Use `default` to clear the override.                                                                      |
| `/fast [on\|off\|default]`                                      | Owner or granted operator                                   | Shows or sets speed on a supported agent. `off` selects standard speed and `default` clears the override.                                               |
| `/parallel [1-10\|default]`                                     | Owner or granted operator                                   | Shows the task limit and running count, or sets the limit for this chat.                                                                                |
| `/sticker`                                                      | Owner or system operator                                    | Lists Telegram sets and block status, plus the number of cached single stickers.                                                                        |
| `/sticker block <set>`, `/sticker unblock <set>`                | Owner or system operator                                    | Blocks or unblocks a set for indexing and search across the workspace.                                                                                  |
| `/compact`                                                      | Owner or granted operator                                   | Requests compaction of this chat's current agent session.                                                                                               |
| `/context`                                                      | Owner or members of an allowlisted chat                     | Shows session counts, token usage, context and tool definition sizes, and incognito mode.                                                               |
| `/new`                                                          | Owner or members of an allowlisted chat                     | Resets the agent session and ends incognito mode. Ignores trailing text.                                                                                |
| `/incognito [on\|off]`                                          | Owner or members of an allowlisted chat                     | Toggles incognito mode. Use `on` or `off` to set it explicitly.                                                                                         |
| `/btw <message>`                                                | Owner or members of an allowlisted chat                     | Answers on an ephemeral fork of the active Codex session, or in a fresh session when a fork is unavailable.                                             |
| `/ask <message>`                                                | Owner or members of an allowlisted chat                     | Answers in a fresh one-off session with history tools available on demand.                                                                              |
| `/incognito <message>`                                          | Owner or members of an allowlisted chat                     | Starts a private reply thread, or sends a message in the active chat-wide incognito window.                                                             |
| `/stop`                                                         | Owner, granted operator, or requester                       | Stops eligible running and queued tasks. As a reply, targets only the matching task.                                                                    |
| `/allowlist`                                                    | Owner or system operator                                    | Shows whether this chat is on the allowlist.                                                                                                            |
| `/allowlist add`                                                | Owner or system operator                                    | Lets members trigger the bot in this chat.                                                                                                              |
| `/allowlist remove`                                             | Owner or system operator                                    | Removes this chat from the allowlist and cancels active approval waits here.                                                                            |
| `/setup pair <code>`                                            | Pairing code holder, in a DM to an unowned bot              | Claims ownership using an unexpired code.                                                                                                               |
| `/setup pair new <adapterId>`                                   | Owner in a DM to a bot they own, or system operator         | Issues a fresh pairing code for an unowned platform. An operator's code goes to the owner's DM.                                                         |
| `/setup add <agent\|platform> <kind> [--id <id>]`               | Owner or system operator                                    | Runs guided setup for a plugin instance.                                                                                                                |
| `/setup login <id>`                                             | Owner or system operator                                    | Signs a configured agent or platform in again.                                                                                                          |
| `/setup add ingress [provider]`                                 | Owner                                                       | Configures an ingress provider.                                                                                                                         |
| `/setup login ingress`                                          | Owner                                                       | Replaces the configured ingress provider's credentials.                                                                                                 |
| `/setup remove <platform\|agent> <id>`                          | Owner or system operator                                    | Lists categories or IDs when omitted, and asks for confirmation before removal.                                                                         |
| `/cancel`                                                       | Owner, or setup initiator with a `/cancel` grant or `setup` | Cancels guided setup or a pending removal.                                                                                                              |
| `/previews`                                                     | Owner or granted operator                                   | Lists open previews on this adapter.                                                                                                                    |
| `/preview close <id>`                                           | Owner or granted operator                                   | Closes a preview on this adapter.                                                                                                                       |
| `/trigger [always\|mention\|off]`                               | Owner or granted operator                                   | Shows or sets the group’s trigger mode.                                                                                                                 |
| `/memory` [on\|off]                                             | Allowlisted members, owner or granted operator              | Shows background consolidation status. The owner or a granted operator can change it.                                                                   |
| `/ingress [check]`                                              | Owner or system operator                                    | Lists publications and the webhook probe, or re-ensures the endpoints and reruns the probe.                                                             |
| `/operator chat`, `/operator system`, `/operator list`          | Owner                                                       | Manages and lists chat and system operator grants.                                                                                                      |

A requester’s `/stop` permission covers only the tasks they started, whether the requester is human or a bot. Owners and operators with a `/stop` grant can stop any task in the chat, including scheduled and background tasks.

On Telegram, tapping through command menus such as `/model` updates the same message, including when you tap **Previous** or **Next**. On LINE, each page or submenu arrives in a new quick-reply message.

Use `/trigger off` to pause message-triggered tasks in a group, including mentions and replies to the bot. The gateway still records messages for history and summaries. Slash commands, scheduled deliveries, and approval follow-ups still work, and running or queued tasks finish normally. Use `/trigger mention` to restore mention and reply triggers, or `/trigger always` to let eligible messages trigger without mentioning the bot.

Use `/model <agentId>` to list a provider's models, or `/model <agentId> <model>` to select both directly. With one argument, configured agent IDs take precedence over model names. Use `/model <model>` for other model names on the current provider. `/model <agentId> default` uses that provider's default model. `/model default` clears both chat overrides and restores the configured route. Switching providers starts a fresh session and reports any incompatible thinking or fast overrides it clears.

Claude model choices come from the Agent SDK using the configured account. The connector can use its last successful list from memory if discovery is slow or fails.

Use bare `/ask` or `/btw` as a reply to ask about that message. `/ask` includes the explicit reply thread and loads other history only when the agent requests it. Its questions and answers are part of ordinary history. `/btw` questions and answers stay out of ordinary recent history, history tools, and summaries. An explicit reply can include them in its thread.

A private reply thread started by `/incognito <message>` continues through explicit replies and keeps the chat's current session and incognito setting. Each turn in the thread starts fresh with the explicit reply chain. The thread stays out of ordinary history.

Incognito mode starts a fresh agent session. Recent history comes from the open window. With incognito on or off, an explicit reply can bring up to 20 messages and 12,000 characters from its thread into context, including messages and attachments from any incognito window. The quoted thread can also appear with the reply in later turns. Chat summaries, history tools, chat memory, and tools that create or update schedules are unavailable while incognito is on. The mode survives restarts, model and agent changes, and compaction.

Turning incognito off starts another fresh session and restores ordinary history. Closed windows remain visible in the admin console and stay out of ordinary history and summaries. While chat work is pending, the bot keeps the current state.

`/status` uses the workspace locale and time zone. The header shows health, build information when available, and uptime. **This chat** shows the agent implementation and effective model, effort, and speed. When available, it adds context usage, session age, cached quota, last compaction and count, summary coverage, running or queued work, approvals, and schedules. **System** lists platform and agent states, the rich message setting for each Telegram instance, sandbox availability, and the count of failed environment checks. The card uses cached provider information and local state, and shows today's timestamps without a date.

Sandbox commands run with an isolated network. `/sandbox network` shows the effective network mode and its source. The workspace owner sets the default in `tsugimori.json` at `exec.network.mode`. The owner, or an operator with the `sandbox` grant in that chat, can override it for the chat with `/sandbox network <mode>`. Use `/sandbox network default` to clear the override. The built-in default is `allowlist`. [Local sandbox network modes](plugins/exec-local-sandbox/README.md#network-modes)

`exec.request` uses a guarded proxy. In `allowlist`, uncovered domains need a card. In `auto-approve`, a separate reviewer can approve those domains for one run. In `open`, `domains` is optional and the proxy admits public hosts without a card. In `strict`, the tool refuses network requests. Owners can manage standing domain approvals with `/sandbox`. [Local sandbox tools and limits](plugins/exec-local-sandbox/README.md#tools-and-limits)

The Linux installer selects rootless Podman by default and sets `exec.kind: "podman"`. Podman runs each chat from its Debian package manifests and stops its offline container after `exec.idleMinutes` of inactivity (10 by default). The owner can set `exec.limits.pids` and `exec.limits.memoryMiB`. A failed Podman startup check disables sandbox tools. Set `exec.kind: "local-sandbox"` to use bubblewrap. An `exec` section without a `kind` also uses bubblewrap.

With Podman, `exec.request` accepts apt and pip packages. The owner and operators with a `sandbox` grant can approve once, approve for this chat, or deny. Replies and buttons from other bots count the same as from people. Only the owner can add packages for all chats. `/sandbox` shows both package manifests, image status, the idle setting, and pending requests. An operator with the grant can remove a chat package with `/sandbox remove <apt|pip> <name>`. The owner can edit base packages with `/sandbox base <add|remove> <apt|pip> <name>`. [Podman configuration and package approvals](plugins/exec-podman/README.md)

### Delegated operators

Operator grants come in two scopes. Chat grants cover chat commands and chat features. System grants cover adapter and gateway functions on one platform.

Use `/operator chat add [--global] [<target|all>] <items...>` and `/operator chat remove [--global] [<target|all>] [items...]` for chat grants. Use `/operator system add <target> <items...>` and `/operator system remove <target> [items...]` for system grants. `/operator list` shows chat grants for this chat, chat grants for all chats, and system grants in separate sections. The list shows the native user ID and, when known, the display name. Copy the ID or the `Name (ID)` label into an add or remove command. You can also paste a full list row after `/operator chat remove` or `/operator system remove` to remove the listed grant items.

A user target can also be a numeric ID with an `@` prefix or a platform mention that carries a native ID. Telegram resolves `@username` case-insensitively when retained sender metadata associates it with exactly one user in the current conversation. Reply to a message and omit the target to use its sender, for example `/operator chat add *` or `/operator chat remove`. Owners and Telegram's service account `777000` are ineligible. Bot users are eligible.

For chat grants, `all` applies to every eligible member in the current conversation. Add `--global` to add or remove a user grant across all conversations on that adapter. System grants always need a user target and always apply across the adapter. Removing a target without items removes all its grants in the selected scope. If the target has no grant for the requested items in that scope, the bot reports that no grant matches.

Operator messages retain member trust and ordinary messages follow the chat's usual trigger policy. The agent receives the sender's effective grants for that turn and treats them as already authorized by the owner. Separate tool approvals still apply.

Chat commands that can be granted are `/stop`, `/compact`, `/trigger`, `/memory`, `/model`, `/thinking`, `/fast`, and `/parallel`. The following chat commands require confirmation because they provide access to adapter or gateway functions. They are `/status`, `/preview`, `/previews`, `/sandbox`, and `/cancel`. The operator view of previews and chat details is confined to the conversation. The operator's `/status` shows cached account quota and rate-limit state. Counts are scoped to the originating chat. A grant to `all` also requires confirmation for `approvals`, `memory`, `rules`, or `schedules`. The owner must press **Confirm access** (**確認開放**) within ten minutes. A platform without choice buttons cannot confirm these changes in chat.

System items are:

| Item          | Allows                                                   |
| ------------- | -------------------------------------------------------- |
| `update`      | `/update` and pressing framework update approval cards.  |
| `update.auto` | `/update auto on\|off` and `/update interval <minutes>`. |
| `allowlist`   | `/allowlist`, `/allowlist add`, and `/allowlist remove`. |
| `sticker`     | `/sticker`, `/sticker block`, and `/sticker unblock`.    |
| `ingress`     | `/ingress` and `/ingress check`.                         |
| `workspace`   | Approving `workspace.edit` cards.                        |
| `browser`     | Approving `web.request_site` cards.                      |
| `setup`       | `/setup` and `/cancel` for its flows.                    |

Every system grant requires confirmation. In a system grant, `*` expands to every system item. A chat `*` covers no system item. Revoking a system item takes effect immediately, including for pending setup, removal confirmations, and approval presses.

Operators with `setup` can run guided setup, including signing in and entering credentials in a direct message. They can resume or cancel their own attempts. Setup stages their credentials and settings, then saves or activates them after every step and check passes, without a separate owner approval. Ingress setup and setup for workspace plugins remain owner-only. `/operator`, Codex command, file change, and permission approvals, and Claude `WebFetch` approvals are owner-only.

Owners can edit either permissions file directly. The following `.config/permissions.json` grants one Telegram user every chat item except `/status` and lets every chat member stop tasks.

```json
{
  "grants": [
    { "user": "telegram:123456", "items": ["*", "-/status"] },
    { "chat": true, "items": ["/stop"] }
  ]
}
```

The workspace-level file accepts user grants only. A system grant lives only in the workspace-level file and sets `"system": true`, for example `{ "user": "telegram:123456", "system": true, "items": ["update", "setup"] }`. User keys are `<percent-encoded-adapter-id>:<user-id>`, for example `telegram%3Amain:123456`. On startup the gateway converts unambiguous older keys in permissions files to this format. In a chat grant, `*` expands to every chat command, `approvals`, `memory`, `rules`, `sandbox`, and `schedules`. Exclusions such as `-rules` apply to that grant's wildcard only. Other applicable grants still contribute permissions. The gateway reloads changes and logs invalid files while keeping the last valid grants. A missing file contributes no grants. The sandbox mounts the whole chat `.config/` directory read-only, so editors can replace a file by rename while the sandbox is running.

### Approvals and schedules

The designated approver or platform owner can use **Approve** or **Deny** buttons where supported, or reply directly to the approval prompt with its displayed decision word. English replies also accept `allow once` and `always`. The requesting agent usually waits up to two minutes. Rule, skill, and workspace guideline edit requests return pending as soon as the approval card is sent. Pending requests survive restart. When the card appears in the requesting conversation, the gateway adds a reaction where supported. When the card goes to another conversation, the gateway also replies to the requester on every platform to say the action needs a quick confirmation. Schedule approvals expire at the first eligible run or after 24 hours, whichever comes sooner. Other approvals expire after 24 hours. Where supported, expiry edits the prompt and removes its buttons. Outcome replies use the workspace locale and tell the requester what happened. Standalone outcome notices require free push. On metered platforms the owner can see the latest decision in `/status` when available, or check the [admin UI](plugins/web/README.md).

Use `rules.write` to create, replace, or delete Markdown files under the current chat’s `rules/` and `skills/`. Supply a chat-relative `path` and either `text` (up to 1 MB of UTF-8) or `delete: true`. Include the required YAML frontmatter when writing a `SKILL.md`. The owner and operators with `rules` can make these changes directly. A `--global` user grant covers every chat on the adapter. Other members’ changes wait for approval. Claude built-in file tools reject these writes, and Codex and the execution sandbox keep both directories read-only. Revoking the sender’s rules grant cancels their pending rule and skill approvals that depended on that grant.

Only the verified platform owner can use `workspace.edit`. Supply a one-line `summary` and up to 20 changes with distinct workspace-relative paths. Each change takes full replacement `text`, up to 20 ordered `edits` with an exact `old` string that occurs once and its `new` replacement, or `delete: true`. Allowed paths are `AGENTS.md`, `SOUL.md`, `WORDING.md`, files under `skills/<name>/` and `references/`, and Markdown files directly under `platforms/`. Files must be UTF-8 and at most 1 MB. Paths with symlinks or dot-prefixed segments are rejected, and `skills/<name>/SKILL.md` requires valid YAML frontmatter.

Each batch requires one owner approval card with the summary and unified diffs. Long diffs are shortened on the card. With tool details enabled, the admin task page shows the full diff. If any target changed while approval was pending, the whole request is stale. Approved edits apply together and take effect on the next turn. In a Git workspace, the gateway records the changed paths in a local `docs(workspace): <summary>` commit under the requester's native ID. Git recording is skipped in workspaces without a repository, and the gateway never pushes.

An operator with `approvals` can press buttons for plain content writes in the same chat. Approving another member's rule or skill write requires both `rules` and `approvals`. At approval and write time, the gateway checks the requested and resolved paths. Dot-prefixed path segments such as `.config/`, files named `agents.json`, `permissions.json`, `AGENTS.md` or `tsugimori.json`, the chat’s `memory/` directory, and paths outside the chat workdir are excluded from delegated writes. Workspace-level files, settings, and other shell or exec approvals require the owner.

An operator with `schedules` can change existing schedules and press eligible delivery approval buttons when the source and current delivery destination are both the granted conversation. The gateway checks the grant at the time of the press. Designated recipients retain their own approval rights. Delivery to a different chat under delegated authority requires owner approval, and operator listings hide those destinations. Outside the owner's DM, schedule listings and approval cards show mention names for users known in the chat where the text appears. Other mentions use a localized placeholder. An operator's edit, including an edit to their own schedule, drops earlier approval and checks the updated schedule for approval again. When the requester could approve the resulting card, the gateway skips the card and records the requester as the approver. This covers every request from the owner, and requests from an operator with `schedules` whose card they could press in this conversation. A schedule the agent flags with `needsApproval` still shows a card. An edited agent action runs as the editor. Removing the grant pauses any still-open schedule that depends on that grant for an edit, delivery approval, or resume. An explicit owner approval authorizes the edited version independently of the editor's grant. Resuming an unchanged schedule in the current chat preserves its delivery approval.

Ask the agent to create or manage a schedule in the conversation where it belongs. It uses `schedule.create`, `schedule.list`, `schedule.update`, `schedule.pause`, and `schedule.cancel`. The creator and platform owner can manage it from that conversation. Fixed messages send directly. Agent tasks run the supplied instructions when due. Cancelling a schedule that still waits for approval withdraws the request and removes the buttons from its card.

- Use a `once` trigger with `at`, an `interval` trigger with `at` and `minutes`, or five-field `cron` with `expr` and optional `from`. Use Unix milliseconds for `at`, `from`, and an optional recurring `until`, which is inclusive. For cron, `from` must precede `until` when both are set. Cron uses the schedule's time zone (the workspace time zone by default), including daylight saving transitions.
- A one-time `at` must be in the future. A recurring schedule starts at its first occurrence after the current time. An interval keeps the cadence anchored to its requested `at` even if that time has passed.
- Self-delivery and untargeted one-time group delivery ordinarily proceed without approval. Other delivery scopes, frequent or high-cost jobs, cross-chat agent tasks, and jobs flagged by the agent can require approval. Recurring approval covers future runs and edits made without operator authority when the approved delivery scope stays the same and the edit passes resource checks, including for cross-chat reminders. Changing an agent task's instructions requires fresh approval for the edited task. Use native platform user IDs in `mentions`.
- Schedules persist in SQLite and stay due while their platform is unavailable. The default `missed: "latest"` delivers the latest missed occurrence with a delay note. Use `"skip"` to skip missed deliveries. Metered deliveries use quota and carry `push.metered=true` in traces. A reply-only platform cannot schedule delivery. Existing schedules fail on their next due run if the platform becomes reply-only.

## Guided setup

Run `/setup add <agent|platform> <kind> [--id <id>]` or `/setup login <id>` as the owner or with the `setup` system grant. In a terminal, use `corepack pnpm exec tsugimori add <agent|platform> <kind> [--id <id>] [--dir <dir>]` (also available as `tsugimori setup <agent|platform> <kind> ...`) or `corepack pnpm exec tsugimori setup login <id> [--dir <dir>]`. Run platform sign-in from a different platform or the terminal so the result can reach you if the target receiver restarts. An ID shared by an agent and a platform is ambiguous. Without `--id`, setup first asks for an instance name. Reply `default` or `-` to accept the suggestion: a random six-character hex ID for platforms, and the plugin kind for agents (`<kind>-2` and up when taken).

The wizard begins with a plan showing the steps, what each asks for, and when it saves credentials and configuration. Follow numbered progress in the originating conversation and reply directly to each prompt. Secret prompts go to the person running setup in a DM and identify the origin. The gateway excludes secret replies from message history and attempts deletion where supported. Enter secrets in an interactive terminal to hide input there.

Guided setup offers buttons for preset answers on supported platforms and displays typed choices on LINE, Teams Personal, and in the terminal.

Owners can rerun an interrupted `/setup add` with the same ID to resume from its saved checkpoint. Delegated setup starts a fresh sign-in when rerun. Rerun `/setup login` to start a fresh sign-in. To cancel, send `/cancel` in the originating chat or in the DM with the pending secret prompt. In a terminal, enter `/cancel` or press Ctrl+C.

During `/setup login`, the instance keeps its current credentials while sign-in and approval are pending. Setup installs the confirmed candidate in the instance’s private home, tests it, and restores the previous file if validation or startup fails. The confirmation shows both accounts when setup can identify them and they differ.

Guided setup writes credential files with mode `0600` in private homes with mode `0700`. Telegram and LINE use `data/platforms/<id>/home/credentials.json`. Teams Personal uses `refresh-token.json` in the same home. Claude setup tokens and API keys use `agents/<id>/home/credentials.json`. The agent CLIs use `auth.json` (Codex) and `.credentials.json` (Claude) in their configured homes. An agent home under `chats/` is rejected. To use a home outside the workspace, configure an absolute path to a private directory owned by the service user. Setup can create it with mode `0700` under an existing parent. Cloudflare ingress setup uses `data/ingress/cloudflare/home/credentials.json`.

A delegated `/setup add` or `/setup login` saves or activates the result after every step and check passes. A delegated setup never sets or changes an instance owner; the pairing code goes to the owner. Cancelling setup or revoking the operator’s `setup` grant before then discards the candidate.

### Remove an instance

Run `/setup remove <platform|agent> <id>` and confirm within 10 minutes: press **Delete** on platforms with buttons, or reply to the plan with `yes`. **Cancel**, any other reply, or `/cancel` cancels. To remove the platform you are currently using, switch to another platform or run `corepack pnpm exec tsugimori remove <platform|agent> <id> [--dir <dir>] [--yes]`. The CLI prints the plan and prompts unless you pass `--yes`. Run it under the gateway's OS account when the gateway is running.

Cancel an active setup for that instance before removing it. To remove the default agent, first set `defaultAgent` to another enabled agent in `tsugimori.json`. Without an explicit setting, the first enabled agent is the default. Chats whose agent override is removed fall back to the workspace default.

The gateway detaches the instance without a restart. Removal keeps credentials and runtime directories that other configured instances use. It saves a SQLite snapshot and the removed settings under `data/backups/remove-<category>-<id>-<timestamp>/` and moves the removed instance’s directories, including its credential home, into the same backup. Configured homes must share the backup filesystem so removal can move them. The backup includes credentials and chat data, so keep it private. You can delete it once you are satisfied with the removal. If removal stops partway through, use the completed steps and backup path in its report to check what changed.

## Configuration

See the [JSON Schema](schema/tsugimori.schema.json) and an [example workspace](examples/workspace/tsugimori.json).

| Key                     | Purpose and defaults                                                                                                                                                                                     |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `$schema`               | Optional schema reference for editors.                                                                                                                                                                   |
| `owner`                 | Native owner IDs keyed by adapter ID or kind. Defaults to an empty map.                                                                                                                                  |
| `notifications.startup` | Send one startup notice to the owner's direct chat. Defaults to `true` and reloads while the gateway is running.                                                                                         |
| `timezone`, `locale`    | Time zone for display and new schedules, default `Asia/Taipei`. Locale is `en` (default) or `zh-TW`.                                                                                                     |
| `storage`               | SQLite storage. Relative paths resolve from the workspace. The default is `data/tsugimori.db`.                                                                                                           |
| `plugins`               | Options for configured workspace plugins, keyed by plugin name.                                                                                                                                          |
| `platforms`, `agents`   | Plugin instances, both empty by default. Entries have an `id`, `kind`, and optional `enabled` (default `true`). See the plugin guides for additional fields.                                             |
| `defaultAgent`          | Default agent ID for chats with no selection. When omitted, the gateway normally uses the first available agent.                                                                                         |
| `approvals.review`      | Agent, model, and timeout settings for the reviewer used in `auto-approve` network mode. [Automatic approval review](plugins/exec-local-sandbox/README.md#automatic-approval-review)                     |
| `context`               | Recent message window and background summary settings. [Context and summaries](#context-and-summaries)                                                                                                   |
| `scheduler`             | Approval thresholds and limits. `minIntervalMinutes` defaults to 15 (1–1,440), `maxActivePerUser` to 20 (1–1,000), and `highCostModels` to an empty list.                                                |
| `exec`                  | Enable Linux sandbox execution. An `exec` section without a `kind` uses `local-sandbox`. The default network mode is `allowlist`. [Podman configuration](plugins/exec-podman/README.md)                  |
| `web`                   | Omit to disable, or add a section to enable the loopback admin UI by default at `127.0.0.1:8787`. Direct local access requires explicit opt-in. [Web configuration](plugins/web/README.md#configuration) |
| `ingress`               | Public hostnames, audiences, identities, and provider configuration. [Ingress](#ingress)                                                                                                                 |
| `preview`               | Omit to disable, or use `{}` to enable time-limited previews with a 60-minute TTL cap.                                                                                                                   |

The gateway watches `tsugimori.json` and can attach or detach platforms and agents without restart. The database path and admin web server configuration take effect at startup. Give the admin web listener, ingress router, and webhook listener distinct addresses. `doctor` reports address conflicts and the gateway rejects conflicting configuration.

Startup notices prefer Telegram when the gateway has a recorded owner DM there. A managed gateway includes the short revision and reports how the previous run stopped when there was one. An undelivered notice can still be sent when a platform attaches or a config reload makes an owner DM reachable. A startup check that sends a new manual update approval includes the card in the notice.

`web.routes` configures SOCKS5 routes for `web.browse` and works without a headed browser. For example, the endpoint map `{"tpe": {"socks5": "127.0.0.1:18080"}}` needs a `command` for `tpe`, as in this complete `web.routes` example.

```json
{
  "web": {
    "routes": {
      "tpe": {
        "socks5": "127.0.0.1:18080",
        "command": [
          "/usr/bin/ssh",
          "-N",
          "-o",
          "BatchMode=yes",
          "-o",
          "ExitOnForwardFailure=yes",
          "-o",
          "ServerAliveInterval=30",
          "-D",
          "127.0.0.1:18080",
          "browser@taipei.example.com"
        ]
      }
    }
  }
}
```

Route names use 1–32 lowercase letters, digits, or hyphens, start with a letter, and reserve `direct` for direct connections. Use a loopback SOCKS5 endpoint on `127.0.0.1` or `[::1]`. The command is an argument array that starts with an absolute executable path. The gateway starts it on first use and stops it after 10 minutes without connections, on shutdown, or when its route configuration changes. Reloads apply to new connections. DNS is resolved by the gateway, and route failures are reported by the browser tools.

## Ingress

The gateway uses Cloudflare Tunnel to publish loopback services. Use `/ingress`
in an owner chat to view the publications and the webhook probe, and
`/ingress check` to re-ensure the endpoints and rerun the public probe. Only
the owner configures ingress: `/setup add ingress` chooses a provider and
runs its setup, and `/setup login ingress` replaces the configured
provider's credentials. The `setup` system grant does not cover ingress.

Set `ingress.provider` to `cloudflare` to enable publication. The loopback
origin router defaults to `127.0.0.1:8788`. Set `ingress.listen` to
change it. Set each publication's hostname under `ingress.endpoints`.

When the Cloudflare account, zone, and tunnel are already configured,
`/setup login ingress` and `/setup add ingress cloudflare` ask only for a new API token. On first-time setup it
discovers the zone from the configured hostnames, starting with webhooks.
If there are no hostnames, it asks for the domain the endpoints live under.
It automatically selects the tunnel when exactly one healthy remotely
managed tunnel is available. Otherwise, it asks you to choose among the
available tunnels.

Setup verifies every configured publication and runs the public webhook
probe when a webhook hostname is configured. If verification fails, setup
restores the previous credentials and configuration, then reports whether
the previous publications could be re-ensured. Failed publications retry
with backoff. `/ingress check` retries immediately and shows the next retry
time if publication still fails.

| Endpoint          | Audience               | Service                             |
| ----------------- | ---------------------- | ----------------------------------- |
| `webhooks`        | `public`               | Shared platform webhook listener    |
| `web`             | `restricted`           | Admin console                       |
| `preview`         | `link` or `restricted` | Temporary previews of chat services |
| `handoff.control` | `restricted`           | Control the browser's display       |
| `handoff.viewer`  | `restricted`           | View the browser's display          |

- **Public** accepts connections without an ingress login. LINE verifies
  webhook request signatures at its own route.
- **Link** redeems a one-time URL token for a host-only
  `Secure; HttpOnly; SameSite=Lax` cookie. The redirect removes the
  token from the address bar.
- **Restricted** checks the verified identity against the endpoint's
  `allow` list. It defaults to `["owner"]` and accepts up to 32 entries.
  Set the workspace owner under `ingress.owner` with `email`, `sub`,
  or a Cloudflare `serviceToken` client ID. Any configured owner
  identifier can match. Other entries are literal emails or Cloudflare
  client IDs in the form of 32 lowercase hexadecimal characters followed
  by `.access`. The router signs the verified identity for the consumer,
  which applies its own permissions. The web console grants read-only
  access to verified identities outside the owner role.

A public or restricted endpoint needs an explicit hostname, with
`ingress.cloudflare.previewDomain` supplying the hostname pattern for
Cloudflare named previews. An empty allow list, a missing owner on a
restricted endpoint, or an audience the provider cannot enforce prevents
publication. The status includes the reason.

See [Cloudflare setup and configuration](plugins/tunnel-cloudflare/README.md)
for the provider settings. Use `/previews` to list active previews and
`/preview close <id>` to close one.

The webhook listener defaults to `127.0.0.1:8789` and is configurable
with `ingress.webhookListen`. The public probe at
`/.well-known/tsugimori/probe/<nonce>` returns 404 outside an active
challenge. The gateway checks after startup and every 30 minutes.
Adding LINE prompts for the webhook hostname if needed and requires
a successful probe. `/status`, `doctor`, and the admin overview show
ingress health.

## Self-update

The installer creates this layout under the installation root.

```text
bootloader.mjs     starts the active slot's launcher
app/repo.git       shared bare Git repository
app/slots/a        detached Git worktree
app/slots/b        detached Git worktree
app/current        relative symlink to the active slot
app/switch.json    handoff record during an update
app/failed/<sha>   reason a revision was marked as failed
runtime/bin/      installer-managed Node.js and Corepack
ws/                workspace config, SQLite database, and backups
```

The bootloader runs the active slot's launcher, which runs the gateway. You can select an installation root, repository, or Git ref with the installer and skip service creation with `--no-service`.

```sh
curl -fsSL https://raw.githubusercontent.com/tsugimori/tsugimori/main/install.sh | sh -s -- --dir /opt/tsugimori
```

For a system-wide service, adjust the account, `ExecStart`, and `PATH` in the example unit so both Node.js and Corepack are available. With the default installation root, run `PATH="$HOME/tsugimori/runtime/bin:$PATH" "$HOME/tsugimori/runtime/bin/node" "$HOME/tsugimori/bootloader.mjs"` to start the gateway directly. The bootloader accepts `--app` and `--workspace` for separate directories and `--branch` and `--remote` for a different Git source. [Example systemd unit](deploy/tsugimori.service)

The launcher checks for updates at boot and every 60 minutes by default. Set `update.checkMinutes` in `tsugimori.json` or send `/update interval <minutes>` to change the interval. The minimum is 5 minutes. The owner and operators with `update` can send `/update` to check now; the reply shows the running and latest revisions, the automatic update setting and the interval. The agent can also check with `system.check_update`, which also returns the running revision. An up-to-date result names that revision.

Automatic updates are off by default. The owner and operators with `update.auto` can send `/update auto on` or `/update auto off` to change the workspace setting in SQLite without restarting. With automatic updates off, the owner receives one approval card per new revision in their DM. It shows the old and new revisions, commit subjects, and migration status. A newer revision supersedes a pending card. With automatic updates on, the system records the approval and deploys without a card. A pending card can be superseded by a system approval at the next check. Turning automatic updates off leaves builds and deployments that already have approval in progress.

The launcher builds and checks the inactive slot while a manual approval is pending. After approval and a successful build, the launcher waits up to 30 minutes for the gateway to become idle.

The launcher stops the gateway, backs up SQLite to `ws/data/backups/<approval-id>/before.db`, and switches slots. The new gateway has two minutes to report the new revision, the expected database schema, and every enabled platform and agent attached. A failed health check restores the backup and restarts the previous slot. For manual updates, the launcher replies to the original approval with the outcome. For automatic updates, the owner receives a DM with the revision change and commit summary after a successful switch, or the reason for a build failure, deploy failure, or rollback. Checks skip revisions marked as failed. After a healthy switch, the launcher logs `update.switched` with both revisions. After a healthy switch or rollback, it clears the inactive slot's build files and keeps the three newest update backups. Removal backups (`remove-*`) are kept separately.

When the startup notice says the bootloader changed, re-run the installer with your installation options to refresh the bootloader from the current slot.

## Plugins

| Plugin                                                      | Purpose                                                                                      |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| [Telegram](plugins/platform-telegram/README.md)             | Telegram bots via long polling.                                                              |
| [Teams Personal](plugins/platform-teams-personal/README.md) | Teams Free chat and media with reactions, typing, presence, and device-code login.           |
| [LINE](plugins/platform-line/README.md)                     | LINE Messaging API via signed webhooks and metered push.                                     |
| [Codex](plugins/agent-codex/README.md)                      | Agent connector for Codex App Server.                                                        |
| [Claude Agent SDK](plugins/agent-claude-sdk/README.md)      | Agent connector for Claude through its bundled CLI.                                          |
| [Bitwarden](plugins/bitwarden/README.md)                    | Vault-backed sign-in on configured HTTPS sites in the persistent browser.                    |
| [Local sandbox](plugins/exec-local-sandbox/README.md)       | Linux command and file tools isolated per chat.                                              |
| [Rootless Podman sandbox](plugins/exec-podman/README.md)    | Linux command and file tools with Debian package manifests.                                  |
| [Cloudflare ingress](plugins/tunnel-cloudflare/README.md)   | Workspace endpoints on Cloudflare Tunnel and time-limited previews.                          |
| [Admin web UI](plugins/web/README.md)                       | Read-only overview, chat timelines, redacted tool details, traces, approvals, and schedules. |

## Operations

- **Service**. Run `corepack pnpm exec tsugimori start /absolute/path/to/workspace` in the foreground from the repository, for example under systemd with the repository as `WorkingDirectory`. Use a service user with access to the workspace and Node.js on its PATH. SIGINT or SIGTERM stops the gateway and flushes traces.
- **Health checks**. `corepack pnpm exec tsugimori doctor [dir] [--json]` checks Node.js, the database path, Git, configured listener conflicts, and enabled plugin capabilities. It exits with status 1 on failure. Startup logs failed checks and disables affected capabilities where it can. Startup failure notices go to an owner DM when a free-push channel is available.
- **Logs**. Capture stderr for structured gateway events, and use `/status` or the admin UI for persisted task traces and chat state.
- **Backups**. For a file copy, stop the service first and back up the workspace, including `data/tsugimori.db` (or your configured path) and any SQLite sidecar files still present. Include configured agent homes outside the workspace. Protect the backup as it can contain chat history and private credential homes.
- **Upgrades**. Managed installations use the self-update approval flow. `corepack pnpm exec tsugimori setup [dir] [--yes] [--upgrade]` prints commands for missing platform or agent configuration and system packages. Pass `--yes` to run the package installation commands. Setup also installs managed Codex releases and records their pins. Use `--upgrade` to update those pins. [Self-update](#self-update)

See [CONTRIBUTING.md](CONTRIBUTING.md) for development commands, or [LICENSE](LICENSE) for license terms.
