# Codex

The Codex plugin is an agent connector for Codex App Server. It keeps one Codex thread per chat, exposes the gateway's tools to it, and applies chat-level model, reasoning effort, and speed changes on the next turn of the same thread.

## Requirements

- A ChatGPT account for device sign-in, or `OPENAI_API_KEY` or `CODEX_API_KEY` in the service environment.
- A Codex CLI: either a managed release that setup installs (Linux, macOS, or Windows on x64 or arm64 when a matching package exists) or a `codex` executable on PATH.

## Setup

Run guided setup as the owner:

```sh
corepack pnpm exec tsugimori add agent codex --dir ./ws
```

In chat, send `/setup add agent codex [--id <id>]`.

1. Setup installs the full managed release archive for the host and verifies its published SHA-256 digest.
2. Setup runs `codex login --device-auth` in a temporary private directory. Open the sign-in URL, enter the device code, then type `yes` to confirm the reported ChatGPT account.
3. Setup places the confirmed credential at `CODEX_HOME/auth.json`, runs a test turn and final checks, then saves the agent entry with its installed version. If testing or activation fails, it restores the previous auth file.

### Sign in again

Use `/setup login <id>` or:

```sh
corepack pnpm exec tsugimori setup login <id> --dir ./ws
```

The current auth file stays active through confirmation and owner approval. An operator with the `setup` system grant can complete device sign-in; the owner approves saving the candidate, including when it switches accounts.

### Upgrade the managed release

```sh
corepack pnpm exec tsugimori setup ./ws --upgrade
```

This refreshes managed release pins and their helper executables, and repairs a managed install that is missing the `codex-code-mode-host` helper.

## Configuration

Add an entry under `agents` in `tsugimori.json`:

```json
{
  "id": "codex",
  "kind": "codex",
  "enabled": true,
  "version": "1.2.3",
  "model": "default",
  "thinking": "medium",
  "serviceTier": "default",
  "compactAt": 250000,
  "options": {
    "command": "codex",
    "codexHome": "agents/codex/home",
    "asyncCompaction": true
  }
}
```

Replace the example `version` with an installed release, or omit it.

| Key                           | Default                 | Description                                                                                                                                                                                                                                                                                                         |
| ----------------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                          | (required)              | Unique agent ID.                                                                                                                                                                                                                                                                                                    |
| `kind`                        | (required)              | `codex`.                                                                                                                                                                                                                                                                                                            |
| `enabled`                     | `true`                  | Set to `false` to detach the agent.                                                                                                                                                                                                                                                                                 |
| `version`                     | (none)                  | Managed release pin. The gateway runs the entrypoint recorded in `runtime/codex/<version>/codex-package.json` next to the workspace (the installation root's `runtime/`, such as `~/tsugimori/runtime`), falling back to `bin/codex` or `bin/codex.exe` in that directory. Takes precedence over `options.command`. |
| `model`                       | Codex default           | Model override.                                                                                                                                                                                                                                                                                                     |
| `thinking`                    | Codex default           | Reasoning effort: `minimal`, `low`, `medium`, `high`, or `xhigh`.                                                                                                                                                                                                                                                   |
| `serviceTier`                 | Codex default           | Provider tier, such as `fast` or `default` (standard speed). Codex accepts any provider tier name.                                                                                                                                                                                                                  |
| `compactAt`                   | `250000`                | Target context size in tokens. Must be a positive safe integer. See [Compaction](#compaction).                                                                                                                                                                                                                      |
| `web`                         | Workspace `agentWeb`    | Per-agent override of `search` and `fetch`. See [Web capabilities](#web-capabilities).                                                                                                                                                                                                                              |
| `options.command`             | `codex`                 | Executable to run when no `version` is pinned. Paths that contain a slash or backslash resolve from the workspace.                                                                                                                                                                                                  |
| `options.codexHome`           | `agents/<id>/home`      | Login and configuration directory, passed as `CODEX_HOME`. Use a path in the workspace outside `chats/`, or an absolute path to a private directory outside the workspace owned by the service user.                                                                                                                |
| `options.asyncCompaction`     | `true`                  | Use Codex async compaction when the CLI supports it. Set to `false` to use post-turn compaction instead.                                                                                                                                                                                                            |
| `options.imageMaxEdge`        | `2048`                  | Longest edge in pixels for inbound images sent to the model.                                                                                                                                                                                                                                                        |
| `options.imageMaxBytes`       | `10000000`              | Maximum bytes per image sent to the model.                                                                                                                                                                                                                                                                          |
| `options.imageMaxPixels`      | `2560000` (2,500 × 32²) | Pixel budget per image.                                                                                                                                                                                                                                                                                             |
| `options.imageSourceMaxBytes` | 32 MiB                  | Maximum download per source attachment for automatic previews.                                                                                                                                                                                                                                                      |

Image options must be positive integers.

### Native defaults and environment

Codex's native defaults come from the top-level `model`, `model_reasoning_effort`, and `service_tier` keys in `config.toml` in its home directory. The gateway refreshes those values on workspace reload.

The Codex process receives a fixed set of environment variables: `HOME`, `PATH`, `USER`, `LOGNAME`, `LANG`, `LC_ALL`, `TMPDIR`, `SystemRoot`, `USERPROFILE`, `CODEX_HOME`, `OPENAI_BASE_URL`, proxy variables (`HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY`), and certificate variables (`SSL_CERT_FILE`, `SSL_CERT_DIR`). Without a saved login file, Codex can use `OPENAI_API_KEY` or `CODEX_API_KEY` from the process environment. When a login file is present, those keys are withheld.

## Choosing Codex in a chat

Run `/model` and choose the Codex instance and a model, or send `/model <agentId> <model>`. Use `/thinking` and `/fast` for effort and speed. Model, thinking, and speed changes apply on the next turn of the existing thread. See [Chat commands](../../docs/chat-commands.md#command-reference).

Codex supports session forks. `/btw` answers on an ephemeral fork of the chat's active Codex thread, and overlapping tasks in the same chat fork the stored session.

The connector reports no session checkpoints. When a task reruns after its attempt ran in the chat's thread itself, the rerun starts a new thread whose context is rebuilt from the chat history; a rerun of an overlapping task forks the stored session again. See [Reruns](../../docs/memory-and-context.md#reruns).

## Web capabilities

Set `agentWeb.search` and `agentWeb.fetch` for the workspace, or override either under this agent's `web` object. Both default to `true`.

- Search runs at OpenAI. The connector sets `config.web_search` on its App Server threads to `cached`, or `disabled` when search is off.
- The gateway's `web.fetch`, `web.download`, and `web.media` tools apply their own public-address checks and response limits.
- A policy change that alters the thread's tool set makes the gateway rebuild context in a fresh thread.
- Native searches are recorded as `web_search` with the query, outcome, duration, and result counts and URLs when Codex supplies them.

See [Web tools](../../docs/web-tools.md).

## Compaction

The gateway configures Codex's async compaction on CLIs that support it, and post-turn compaction on CLIs that support only that. Set `options.asyncCompaction` to `false` to use post-turn compaction even when async compaction is available. Both modes derive a percentage threshold from `compactAt` and the model's context window. With an unknown context window or unsupported timing, native auto-compaction is the fallback.

The native safety net uses `model_auto_compact_token_limit`. Its value is the larger of `compactAt × 1.6` (rounded up) and `compactAt + 150,000`, capped at the known model context window and subject to Codex's own limits.

Owners can send `/compact` to compact the existing session. Traces record compaction timing and before and after context counts when reported. Rolling chat summaries are separate; see [Memory and context](../../docs/memory-and-context.md).

## Inbound images

Images are sent as inline data URLs in App Server `turn/start`. The defaults are a 2,048 px long edge and a high-detail pixel budget of 2,500 × 32² pixels. The OpenAI vision guide documents a 512 MB total image payload and up to 1,500 images per request; the connector uses a 10,000,000-byte per-image default to keep App Server messages small. Use the `options.image*` keys to change these limits.

References: [OpenAI image input requirements](https://developers.openai.com/api/docs/guides/images-vision) · [Codex App Server turn input](https://developers.openai.com/codex/app-server#turns)

## Background models

- For sticker indexing, the connector offers a small vision-capable model from the Codex catalog (a `nano`, `mini`, or `luna` tier) as its economy model.
- For one-shot approval reviews, it prefers Codex's `codex-auto-review` model when listed, then a small text model.

## Checks and status

`tsugimori doctor` checks the executable, the version and `codex-code-mode-host` helper for managed installs, login status, and the CLI's supported compaction timing. Unsupported compaction timing is a warning.

For a chat routed to Codex, `/status` shows the implementation, effective model, effort and speed, context usage, session age, and cached provider quota and compaction details when available. The gateway uses reported session information and the configured or native defaults it knows. **System** lists the agent's attachment state.

## Execution records

- Codex reports the active model and reasoning effort through the `model` event when the App Server supplies them.
- It emits `reasoning` events for visible reasoning summaries from the server.
- Usage events include `cachedInputTokens` when the App Server reports them in `tokenUsage.last`. Codex's `inputTokens` already includes these tokens. The task console calculates the cache hit ratio from task totals and shows the final context size separately on the task page.
- After the reply, the connector reads what Codex added to the turn's model input from the thread's rollout file in its Codex home (`<home>/sessions/YYYY/MM/DD/rollout-*-<thread>.jsonl`), once and without a model call: the base instructions, developer messages such as `<permissions instructions>`, and context such as `<environment_context>` and AGENTS.md instructions, as the history stands after the latest compaction. The task page shows them under **Added by the agent CLI**. A compressed or missing rollout records the reason instead.
