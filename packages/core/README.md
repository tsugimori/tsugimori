# @tsugimori/core

`@tsugimori/core` is the gateway runtime. It attaches platform and agent plugins, decides which messages start agent tasks, runs and records those tasks, handles slash commands, approvals and guided setup, and delivers replies. This README maps the package for contributors; user-facing behavior lives in the [guides](../../docs/README.md).

## Where it fits

The [CLI](../cli/README.md) builds a `PluginRegistry` with the bundled plugins, opens the store, and starts a `Gateway`. The [launcher](../launcher/README.md) supervises that process and talks to it over the update protocol.

Core depends on:

| Package                                            | Used for                                                                      |
| -------------------------------------------------- | ----------------------------------------------------------------------------- |
| [`@tsugimori/plugin-sdk`](../plugin-sdk/README.md) | Plugin, adapter, agent connector, tool and setup contracts.                   |
| [`@tsugimori/config`](../config/README.md)         | Loading, validating, watching and updating `tsugimori.json`.                  |
| [`@tsugimori/auth`](../auth/README.md)             | Owners, allowlist, pairing codes and approval decisions.                      |
| [`@tsugimori/storage`](../storage/README.md)       | The `Store` interface for chats, messages, sessions, approvals and schedules. |
| [`@tsugimori/context`](../context/README.md)       | Assembling agent context from rules, summaries and history.                   |
| [`@tsugimori/scheduler`](../scheduler/README.md)   | Schedule tools and due-run dispatch.                                          |
| [`@tsugimori/egress`](../egress/README.md)         | Guarded outbound network access for web tools and the sandbox proxy.          |
| [`@tsugimori/ingress`](../ingress/README.md)       | Public endpoint publications and route tunnels.                               |
| [`@tsugimori/trace`](../trace/README.md)           | Spans and timings for tasks and setup.                                        |
| [`@tsugimori/launcher`](../launcher/README.md)     | The update protocol (`connectToLauncher`).                                    |

## Public API

| Export                                            | Purpose                                                                                                  |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `Gateway`                                         | The runtime. See below.                                                                                  |
| `PluginRegistry`                                  | Registers plugins and resolves agent, platform, ingress and workspace plugin kinds.                      |
| `GuidedSetup`, `SetupCancelled`                   | Runs setup flows for chat and terminal (`SetupIO` adapts the prompts).                                   |
| `Removal`, `formatRemovalPlan`, `removalMessages` | Plans and executes instance removal; used by the gateway and `tsugimori remove`.                         |
| `EnvironmentChecks`, `systemInstallPlan`          | Environment checks for `doctor` and `setup`, and the system package install plan they produce.           |
| `Webhooks`                                        | Webhook listener, ingress publications and the public probe.                                             |
| `decideTrigger`, `shouldTrigger`                  | The trigger decision (with reason) and its boolean form.                                                 |
| `runCommand`                                      | The default `CommandRunner` for spawning processes.                                                      |
| `connectToLauncher`                               | Re-export from `@tsugimori/launcher/protocol`.                                                           |
| `plainSetupText`, `SetupError`                    | Re-exports from the plugin SDK.                                                                          |
| Types                                             | `CheckReport`, `Logger`, `RemovalPlan`, `RemovalTarget`, `SetupIO`, `SetupRequest`, `SetupDependencies`. |

### `Gateway`

```ts
const gateway = new Gateway({
  store,
  workspace,
  registry,
  trace,
  log,
  setup,
  updates,
});
await gateway.start();
```

Only `store` and `workspace` are required. `log` defaults to JSON lines on stderr. `updates` connects the gateway to the launcher.

| Member                                     | Purpose                                                                                                         |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| `start(initial?)`                          | Loads configuration, attaches plugins and starts processing. Can be called once.                                |
| `stop()`, `idle()`                         | Stops the gateway, or waits until no work is running.                                                           |
| `doctor()`                                 | Reruns environment checks in the running gateway.                                                               |
| `promptReport()`                           | Builds the data behind `tsugimori prompt-report`.                                                               |
| `speedReport(days)`                        | Builds the data behind `tsugimori speed-report` from the trace spans of recent turns.                           |
| `removeInstance(plan, actor?, adapterId?)` | Executes a confirmed removal plan while running, detaching the instance first.                                  |
| `activateLogin(target, signal?, write?)`   | Runs `write`, then restarts an instance in the same config update after `setup login` installs new credentials. |
| `waitForPlatformDetach(id)`                | Resolves when a platform has detached.                                                                          |
| `ingress`, `webhookInfo(platformId?)`      | Ingress publications and webhook status.                                                                        |
| `removal`, `admin`                         | The `Removal` instance and the read model used by the [web admin UI](../../plugins/web/README.md).              |

## Module map

The gateway class in `src/index.ts` wires the modules below together and routes inbound events. Each row names the main files.

### Messages and tasks

| Area            | Files                                                                                                               | Responsibility                                                                                                                                                                                                                                                                                       |
| --------------- | ------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Inbound         | `index.ts`, `inbound-message.ts`, `trigger.ts`                                                                      | Records every inbound message, redacts pairing codes and private command arguments, resolves reply targets, and decides whether to trigger.                                                                                                                                                          |
| Task queue      | `tasks.ts`, `supplements.ts`, `follow-through.ts`, `task-classifier.ts`, `parallel-writes.ts`, `rerun-summary.ts`   | Per-chat queue with a parallel limit, session resume and forks, follow-up supplements, classifying mentions during running tasks, write checks between parallel tasks, retries, reruns from the pre-task session with a summary of the stopped attempt, `/stop` and `task.stop`, and approval waits. |
| Agent runs      | `agent-run.ts`, `agent-settings.ts`, `agent-timing.ts`, `agent-web.ts`                                              | Runs one agent turn, resolves model, effort, speed and web policy, and protects tools.                                                                                                                                                                                                               |
| Recording       | `task-recorder.ts`, `task-progress.ts`, `turn-status.ts`, `job-progress.ts`, `tool-details.ts`, `record-context.ts` | Task records, task and background job progress messages, the gateway's own status while a task runs, redacted tool details, and reconstructing recorded context.                                                                                                                                     |
| Background work | `summary.ts`, `background-memory.ts`                                                                                | Rolling chat summaries and background memory consolidation.                                                                                                                                                                                                                                          |

Behavior: [Memory and context](../../docs/memory-and-context.md).

### Commands, setup and authority

| Area           | Files                                                                              | Responsibility                                                                                                        |
| -------------- | ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Slash commands | `chat-commands.ts`, `command-menus.ts`, `chat-choices.ts`, `status.ts`             | Command names, scopes and descriptions; platform command menus; paged choice buttons; `/status` and `/context` cards. |
| Operators      | `operators.ts`, `operator-command.ts`                                              | Permissions files, grant items and `/operator`.                                                                       |
| Approvals      | `approval-messages.ts`, `approval-review.ts`                                       | Approval cards, buttons, outcome text, and automatic sandbox approval review.                                         |
| Guided setup   | `setup.ts`, `chat-setup.ts`, `pairing.ts`, `checks.ts`, `system-setup.ts`          | Setup steps, checkpoints and staging; chat prompts and secrets; pairing links; environment checks.                    |
| Removal        | `removal.ts`, `chat-removal.ts`, `removal-files.ts`, `removal-messages.ts`         | Removal plans, confirmation, backups and execution.                                                                   |
| Configuration  | `runtime.ts`, `registry.ts`, `hooks.ts`, `system-configure.ts`, `startup-state.ts` | Applying configuration and attaching plugins, plugin lifecycle hooks, the `system.configure` tool, and startup state. |
| Text           | `system-messages.ts`, `errors.ts`                                                  | Localized gateway messages (`en`, `zh-TW`) and error descriptions.                                                    |

Behavior: [Chat commands](../../docs/chat-commands.md) and [Guided setup](../../docs/guided-setup.md).

### Agent tools

| Area               | Files                                                                                           | Responsibility                                                                                          |
| ------------------ | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Memory             | `memory.ts`                                                                                     | `memory.*` tools for global, chat and personal notes.                                                   |
| History and guides | `history.ts`, `guides.ts`                                                                       | `history.*` for this chat and owner-only reads of other chats, and `guide.read`.                        |
| Workspace files    | `content-write.ts`, `workspace-edit.ts`, `workspace-files.ts`                                   | `rules.write`, chat content writes, `workspace.edit`, and Git recording of workspace changes.           |
| Sandbox            | `executions.ts`, `sandbox-egress.ts`, `sandbox-packages.ts`                                     | Execution environments per chat, network modes and standing domains, package manifests, and `/sandbox`. |
| Web                | `web-fetch.ts`, `web-download.ts`, `web-media.ts`, `web-media-storage.ts`, `web-image.ts`       | `web.fetch`, `web.download`, `web.media`, and media cleanup.                                            |
| Send and media     | `send-tools.ts`, `attachments.ts`, `media.ts`, `markdown-images.ts`, `stickers.ts`, `lottie.ts` | `send.*` tools, `attachment.get`, image and audio conversion, Markdown images, and the sticker index.   |
| Previews           | `previews.ts`                                                                                   | Preview publications behind `/previews` and `/preview close`.                                           |

Behavior: [Web tools](../../docs/web-tools.md), [Messages and media](../../docs/messages-and-media.md), and the sandbox plugins ([Podman](../../plugins/exec-podman/README.md), [local sandbox](../../plugins/exec-local-sandbox/README.md)).

### Delivery and endpoints

| Area                 | Files                                                                          | Responsibility                                                                                           |
| -------------------- | ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| Outbound delivery    | `outbound.ts`, `outbound-rate.ts`                                              | Sending, splitting and rate-limiting replies, secret delivery to direct messages, and delivery receipts. |
| Webhooks and ingress | `webhooks.ts`, `webhook-listener.ts`                                           | The local webhook listener, ingress publications and the public probe.                                   |
| Diagnostics          | `prompt-report.ts`, `speed-report.ts`, `admin.ts`, `version.ts`, `commands.ts` | Prompt size and speed reports, the admin read model, build information, and process spawning.            |

## Plugin lifecycle hooks

Core runs the `gateway.started`, `config.applied` and `gateway.stopping` hooks that enabled plugins declare. A lifecycle hook has five seconds to finish unless it is a `sync` hook with its own `timeoutMs`; `gateway.stopping` is always capped at five seconds. Other hooks, such as `inbound.received` for each recorded message, run in the background unless declared `sync`. Failures and timeouts are logged as `hook.failed` and do not stop the gateway. See the [plugin SDK](../plugin-sdk/README.md) for hook signatures.
