# Claude Agent SDK

The Claude Agent SDK plugin is an agent connector for Claude. It runs Claude through the Agent SDK and the Claude Code CLI version that `plugins["agent-claude-sdk"].cliVersion` names (by default npm's `latest`, downloaded in the background), keeps one session per chat, and exposes the gateway's tools. It starts the SDK with local settings sources and skill discovery disabled.

## Requirements

- One of: a Claude account for browser sign-in, a Claude Code OAuth token from `claude setup-token`, or an Anthropic API key.
- The plugin's dependencies installed. The SDK bundles a Claude Code CLI that runs until the configured version is downloaded, and whenever it cannot be. See [Claude CLI version](#claude-cli-version).

## Setup

Run guided setup as the owner:

```sh
corepack pnpm exec tsugimori add agent claude-sdk --dir ./ws
```

In chat, send `/setup add agent claude-sdk [--id <id>]`.

1. Choose `login`, `token`, or `api-key`.
   - `login`: follow the browser link, provide the one-time authorization code if prompted, then type `yes` to confirm the reported account. The bundled CLI signs in inside a temporary private directory.
   - `token`: generate a token with `claude setup-token`, enter it at the secret prompt, then confirm the verified token.
   - `api-key`: enter and confirm your Anthropic API key.
2. Setup publishes the confirmed credential for a test turn and final checks, and restores the previous file if they fail.

Browser sign-in requires a CLI that writes a credential file. Use `token` or `api-key` if Claude saves the browser credential only in the macOS Keychain.

### Sign in again

Use `/setup login <id>` or:

```sh
corepack pnpm exec tsugimori setup login <id> --dir ./ws
```

The current login stays active through confirmation and validation. An operator with the `setup` system grant can refresh a browser login for the verified current account. Account switches, setup tokens, and refreshes where the current identity cannot be verified go to the owner.

## Configuration

Add an entry under `agents` in `tsugimori.json`:

```json
{
  "id": "claude",
  "kind": "claude-sdk",
  "enabled": true,
  "model": "default",
  "thinking": "low",
  "serviceTier": "default",
  "compactAt": 250000,
  "options": {
    "claudeHome": "agents/claude/home",
    "apiKeyEnv": "ANTHROPIC_API_KEY"
  }
}
```

| Key                           | Default                 | Description                                                                                                                                                |
| ----------------------------- | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                          | (required)              | Unique agent ID.                                                                                                                                           |
| `kind`                        | (required)              | `claude-sdk`.                                                                                                                                              |
| `enabled`                     | `true`                  | Set to `false` to detach the agent.                                                                                                                        |
| `model`                       | SDK default             | Model override. `default` uses the SDK default.                                                                                                            |
| `thinking`                    | SDK default             | Effort: `low`, `medium`, `high`, `xhigh`, or `max`.                                                                                                        |
| `serviceTier`                 | (none)                  | `fast` enables SDK fast mode; `default` selects standard speed. Other tier names are ignored. Availability depends on the model and account.               |
| `compactAt`                   | `250000`                | Target context size in tokens. Must be a positive safe integer. See [Compaction](#compaction).                                                             |
| `web`                         | Workspace `agentWeb`    | Per-agent override of `search` and `fetch`. See [Web capabilities](#web-capabilities).                                                                     |
| `options.claudeHome`          | `agents/<id>/home`      | Login directory. Use a path in the workspace outside `chats/`, or an absolute path to a private directory outside the workspace owned by the service user. |
| `options.apiKeyEnv`           | `ANTHROPIC_API_KEY`     | Credential name of an Anthropic API key. The implicit name applies when neither credential option is set.                                                  |
| `options.tokenEnv`            | (none)                  | Credential name of a Claude Code OAuth token. Set it explicitly for manual token authentication.                                                           |
| `options.workspaceId`         | (none)                  | Workspace ID (`wrkspc_…`) for an API key scoped to the whole organization. When set, the CLI sends it as the `anthropic-workspace-id` header.              |
| `options.imageMaxEdge`        | `1568`                  | Longest edge in pixels for inbound images sent to the model.                                                                                               |
| `options.imageMaxBytes`       | `7500000`               | Maximum raw bytes per image sent to the model.                                                                                                             |
| `options.imageMaxPixels`      | `1229312` (1,568 × 28²) | Pixel budget per image.                                                                                                                                    |
| `options.imageSourceMaxBytes` | 32 MiB                  | Maximum download per source attachment for automatic previews.                                                                                             |

Use the credential option for your authentication method and omit the other. Setup writes named credentials to `agents/<id>/home/credentials.json`. A named credential falls back to the process environment when the store lacks it. For browser sign-in, setup sets both credential options to `null`, and the CLI uses `.credentials.json` in the configured home.

Setup with `api-key` accepts any key that starts with `sk-ant-`, such as a Console personal key (`sk-ant-usr-…`), and verifies it with one free token-counting request (`POST /v1/messages/count_tokens`) before it saves anything; chat turns never repeat this request. The request names the agent's `model` when it is an API model ID (`claude-…`), else `claude-opus-5-5`; if the API does not know that model ID, setup says so instead of blaming the key or workspace. A 400 that names a workspace in any wording asks for the workspace ID; a 400 that does not is reported as not verifiable, with the status and the API's message. Each check is recorded as `claude.key_check` in the trace and the log: HTTP status (or transport error code), API error type and message with keys removed, model, whether the workspace header was sent, and the branch taken (`result`). The final setup message is recorded as `setup.result`.

Each turn records the CLI's `apiKeySource` from its init event (`ANTHROPIC_API_KEY`, `none`, `oauth`, or `unknown` when the CLI leaves it out) on the turn's `agent.run` trace and in the log as `agent.auth`, so the console shows which credential the turn used. No key is recorded. When the key is scoped to the whole organization, the API asks for a workspace, so setup asks for the workspace ID (`wrkspc_…`) and saves it as `options.workspaceId`; send `/cancel` to stop. A rejected key (401), a key without permission to call Claude (403, with the API error), a workspace the key cannot reach (404, asked again), and a temporary failure (network error, 429 or 5xx, with the status) are reported and nothing is saved. Logging in with another method removes `options.workspaceId`.

For manual API-key authentication, configure the key before you start the gateway.

### Claude CLI version

The Claude Code CLI that the gateway's Claude agents and every [runner](../../docs/runners.md) run is set once for the workspace, in the plugin's options:

```json
{ "plugins": { "agent-claude-sdk": { "cliVersion": "latest" } } }
```

| Key          | Default  | Description                                                                                                       |
| ------------ | -------- | ----------------------------------------------------------------------------------------------------------------- |
| `cliVersion` | `latest` | `latest` follows npm's `latest` tag of `@anthropic-ai/claude-code`; an exact version, such as `2.1.352`, pins it. |

The owner can also change it with `system.configure` (`["plugins", "agent-claude-sdk", "cliVersion"]`). An agent entry takes no `version`: the gateway moved any such value here once (the `claude-cli-version` data migration, the default agent's value first) and refuses it since.

How the version is applied:

- In the background, at gateway start, when the setting changes and every six hours, the gateway resolves `latest` on the npm registry and downloads that version's platform package (such as `@anthropic-ai/claude-code-linux-x64`) into `runtime/claude-cli/<version>/` beside the workspace. The tarball is checked against the registry's `sha512` integrity and the binary must report its version before it is used. A turn only reads which version is ready and passes it to the SDK as `pathToClaudeCodeExecutable`: it never contacts npm or waits for a download. A turn that already started keeps its CLI.
- The cache keeps the version in use and the one before it (about 320 MB each) and removes the others.
- When a lookup or download fails, the version that already runs stays, with the reason; the CLI the SDK bundles runs only when no version was downloaded yet. The bundled CLI also runs when `latest` resolves to an older version than it, and when `latest` resolves to the bundled version nothing is downloaded. An exact version runs even when it is older than the bundled one, and one already in the cache runs without contacting npm.
- Each turn's `agent.run` trace records `cliVersion`, the version the CLI reported, and `cliFallback`, the reason when it is not the configured version. Failed checks are logged in full as `claude.cli_resolve_failed`, `claude.cli_install_failed` and `claude.cli_cache_failed`.
- The gateway sends the version it runs to its runners, and only when that version changes. A container runner builds its image with it and switches once no turn runs; a runner with `backend: host` keeps the `claude` on its host's PATH. See [Runners](../../docs/runners.md).
- The admin console shows the version each Claude agent runs, with the reason when it is not the configured version or failed to update, on the overview, and each runner's version on the Runners page.

To go back to an earlier version, set `cliVersion` to it; set `latest` again to follow npm.

## Choosing Claude in a chat

Run `/model` and choose the Claude instance and model, or send `/model <agentId> <model>`. Use `/model <agentId> default` to select Claude's default model. The connector passes `default` to the CLI as is, so a resumed session follows the CLI's current default model too; without it, the CLI resumes on the model the session started with. The CLI takes its default from the organization's model catalog, which it caches in the Claude home (`cache/model-catalog/`) for about an hour, so a new default can take that long to appear. Model, thinking, and speed changes apply on the next turn of the existing session. See [Chat commands](../../docs/chat-commands.md#command-reference).

### Model discovery

Model choices come from the Agent SDK for the configured account. The connector fetches the list in the background at startup, and each `/model` menu refreshes it. If the refresh fails or takes longer than 1.5 seconds, the menu uses the last successful list held in memory.

## Web capabilities

Set `agentWeb.search` and `agentWeb.fetch` for the workspace, or override either under this agent's `web` object. Both default to `true`.

- Native `WebSearch` runs at Anthropic when search is enabled, including in gateway execution scopes.
- The gateway provides `web.fetch`, `web.download`, and `web.media` with public-address checks and response limits.
- Claude's native `WebFetch` is available only outside gateway execution scopes and only when fetch is enabled. It makes requests from the host and keeps its existing approval flow, which only the owner can approve.
- Native searches are recorded as `web_search` with the query, outcome, duration, and result counts and URLs when the SDK supplies them.

See [Web tools](../../docs/web-tools.md).

## Deferred tools

Gateway tools that most turns do not use declare a `deferred` summary (see the [plugin SDK](../../packages/plugin-sdk/README.md#tools-and-approvals)). The connector leaves their definitions out of the tool list. Every turn instead lists each deferred tool by name and summary in the `tsugimori` MCP server instructions, with two loader tools:

- `tool.load` returns the full definitions of one or more deferred tools as a tool result.
- `tool.call` runs a deferred tool by name with its arguments.

A deferred tool runs through the same gateway wrapper as any other tool, so its permission checks, approvals, skills and records do not change. The tool record keeps the deferred tool's own name; `tool.load` is recorded as a read-only `tool.load` call, and `tool.call` adds no record of its own. Because the model's API does not check `tool.call` arguments against the deferred tool's schema, the gateway checks them before the tool runs and returns the schema errors, such as `Invalid tool arguments: arguments/at must be integer`.

The tool list and the instructions stay the same for the whole session, so loading a tool never changes the prompt prefix. A loaded definition stays in the conversation, including after the session resumes; after a compaction the model loads it again when it needs it. The connector sets `ENABLE_TOOL_SEARCH=false` because the CLI's own tool search would also defer Claude's `WebSearch` and `WebFetch`. The Codex connector sends every tool with its full definition.

## Compaction

After each chat turn, the connector reports the UUID of the turn's last main-chain assistant message as a checkpoint, which the gateway saves with the chat's session. When a task reruns after its attempt ran in that session, the connector resumes the session at the checkpoint with `resumeSessionAt` and `forkSession`, so the rerun continues in a new copy without the stopped attempt. See [Reruns](../../docs/memory-and-context.md#reruns).

After a completed turn reports a context above `compactAt`, the connector queues a background `/compact`. Further turns on that session wait for it. The owner can also send `/compact` for the current session. The gateway records native, manual, and post-turn compaction, with before and after token counts when supplied.

Native auto-compaction is a safety net for long turns. Claude receives `CLAUDE_CODE_AUTO_COMPACT_WINDOW` as the larger of `compactAt × 1.6` (rounded up) and `compactAt + 150,000`, capped at the known model context window and subject to Claude's own limits.

Rolling chat summaries are separate; see [Memory and context](../../docs/memory-and-context.md).

## Inbound images

Visual inputs are sent as base64 image content in the SDK streaming prompt. The defaults are a 1,568 px long edge and a standard-tier pixel budget of 1,568 × 28² pixels. The Claude API accepts 10 MB per base64-encoded image, so the connector limits the raw image to 7,500,000 bytes. Use the `options.image*` keys to lower these limits.

References: [Claude vision limits](https://platform.claude.com/docs/en/build-with-claude/vision#request-limits) · [Agent SDK streaming input](https://code.claude.com/docs/en/agent-sdk/streaming-vs-single-mode)

## Background models

The connector uses `haiku` as its economy model for sticker indexing and as the default model for one-shot approval reviews.

## Refusals and failures

When Claude reports a safeguard refusal, the gateway fails the task, discards the buffered reply, and sends a failure notice. For a regular chat turn, it clears the active session so the next message starts fresh. Side questions, one-off questions, and schedules keep the main session. The gateway removes any progress message on failure; messages already sent stay visible.

The task record keeps the refusal category, explanation, request ID, and model when the SDK supplies them. A main-session reset adds a `session.reset` trace with reason `refusal`. For other SDK assistant errors, the record keeps the error code, redacted API error text, and request ID when available. Other failed agent runs on a regular chat turn also clear the chat session.

## Checks and status

`tsugimori doctor` checks that the platform-specific bundled CLI runs and that its home is writable or can be created. It checks for configured authentication and reports whether the CLI advertises a configurable native compaction window. With an explicit key or token, the authentication check confirms that the credential is present; guided setup's test turn exercises provider access.

A browser login ends at the `refreshTokenExpiresAt` time in the home's `.credentials.json`; refreshing the access token does not move it, and only a new `/setup login <id>` does, for about 30 more days. `doctor` reads only that time field, never a token, and adds a **Claude login expiry** line in the workspace time zone:

| State                                                                                     | Status | Detail                                                                |
| ----------------------------------------------------------------------------------------- | ------ | --------------------------------------------------------------------- |
| More than 7 days left                                                                     | ok     | The end time and the days left.                                       |
| 7 days or fewer left                                                                      | warn   | The end time and the days left, with `/setup login <id>` as the hint. |
| Ended                                                                                     | fail   | When it ended, with `/setup login <id>` as the hint.                  |
| A setup token, no `.credentials.json` (such as a login in the keychain), or no such field | warn   | "Cannot confirm when the Claude login expires" and the reason.        |
| An API key                                                                                | —      | No line: an API key does not expire.                                  |

The line does not stop the agent from starting, and startup checks leave it out, so an ended login is not repeated in the startup environment notice. The connector reports the same end through `loginExpiry()`, and the gateway reminds the owner before it; see [Login expiry reminders](../../docs/operations.md#login-expiry-reminders).

For a chat routed to Claude, `/status` shows the effective model, reasoning, and speed when known, with context usage and the reported model window when available. It shows compaction timing and session count from traces. When the SDK reports subscription rate-limit events, the card shows cached five-hour and seven-day quota windows and reset times. The CLI sends them in successful turns too, with every window's usage in `unifiedWindows`; each event replaces the windows it names, so a window it names without usage shows as unknown instead of keeping an older percentage. The card uses cached state. **System** shows whether the Claude instance is attached.

## Execution records

- Claude reports the active model and reasoning effort from the SDK initialization message through the `model` event.
- It emits `reasoning` events for visible thinking text from the SDK.
- Usage events count cache reads and writes in `inputTokens`. Earlier releases reported only uncached input. The task record keeps cache read and write counts from the SDK's aggregate turn result when reported.
- After the reply, the connector reads what the Claude CLI added to the turn's model input from the session file in its Claude home (`<home>/projects/<project>/<session>.jsonl`), once and without a model call. It uses the API requests the CLI records there: the CLI's own system prompt without the gateway instructions, `<system-reminder>` blocks in user messages, such as the user email hint at the start of a session, and the CLI's system messages. The task page shows them under **Added by the agent CLI**. This needs a CLI that records its API requests, such as the bundled 2.1.354; otherwise the task records the reason.
