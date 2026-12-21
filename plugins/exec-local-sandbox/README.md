# Local sandbox

This execution backend uses bubblewrap on Linux to give each chat isolated command and file tools: `exec.run`, `exec.request`, `exec.read`, `exec.write`, and `exec.stop`. Commands, files, and background services are isolated per conversation, and each chat has a persistent workdir. This page also describes the network modes and approval flow that the [rootless Podman sandbox](../exec-podman/README.md) shares.

## Requirements

- Linux with bubblewrap (`bwrap`), a required [host program](../../docs/operations.md#host-programs). The backend's own **Local sandbox** check reports it.
- Unprivileged user namespaces. Host namespace policy or AppArmor can block them.

The backend needs no credentials. It does not install packages; for apt and pip package approvals, use the [rootless Podman backend](../exec-podman/README.md).

## Setup

The Linux installer selects Podman by default. To choose bubblewrap, pass `--sandbox bubblewrap`, set `TSUGIMORI_SANDBOX=bubblewrap` for a new install, or answer `bubblewrap` at the installer prompt. The installer adds `bubblewrap` to the system package batch if needed and writes `exec.kind` as `["local-sandbox"]`.

For a manually configured workspace, add an `exec` section. An `exec` section without a `kind` tries Podman first and uses bubblewrap when Podman's checks fail; see [Sandbox backend](../../docs/configuration.md#sandbox-backend).

```json
{
  "exec": {
    "kind": ["local-sandbox"],
    "denyRead": ["~/private", "private-data"],
    "network": { "mode": "allowlist" }
  }
}
```

`corepack pnpm exec tsugimori setup [dir]` prints the package-manager command when bubblewrap is missing and a supported manager is present. Add `--yes` to run it.

## Configuration

| Key                 | Default                       | Description                                                                                                                                   |
| ------------------- | ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `exec.kind`         | `["podman", "local-sandbox"]` | Sandbox backends in order of preference. The first one whose checks pass runs. `podman` is the [Podman backend](../exec-podman/README.md).    |
| `exec.denyRead`     | `[]`                          | Up to 64 distinct extra paths hidden from the sandbox. Relative paths resolve from the workspace; `~/` resolves from the service user's home. |
| `exec.network.mode` | `allowlist`                   | Workspace default network mode: `strict`, `allowlist`, `auto-approve`, or `open`. See [Network modes](#network-modes).                        |

Built-in read restrictions cover workspace credentials, agent login directories, `~/.ssh`, `~/.aws`, `~/.cloudflared`, `~/.codex`, `~/.claude`, the workspace `.env`, the permission, egress, and package manifest files, backups, plugin and ingress homes, and private host and chat paths.

## Tools and limits

| Agent tool                          | Behavior                                                                                                                                                                                                                                                                |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `exec.run`                          | Runs an argument vector `cmd` with no network. Optional `timeoutMs`, and `backgroundPort` or `background`. The default timeout is 30 seconds for a foreground command and 10 seconds to start a background service. An explicit foreground timeout can be 1–300,000 ms. |
| `exec.request`                      | Runs one command through a per-run HTTP proxy. Takes `cmd`, a `reason` of up to 300 characters, optional `domains`, `timeoutMs`, and `background`. Domain filtering requires 1–20 entries in `domains`. `open` makes `domains` optional. `strict` refuses at once.      |
| `exec.read`, `exec.write`           | Read and write UTF-8 files inside the current chat's workdir, subject to path restrictions.                                                                                                                                                                             |
| `exec.stop`                         | Cancels this chat's running background jobs, then stops its execution session and background services.                                                                                                                                                                  |
| `job.list`, `job.get`, `job.cancel` | List this chat's last 20 background jobs, read one job with its output tail, or cancel one. Jobs belong to the chat that started them.                                                                                                                                  |

| Limit               | Value                                        |
| ------------------- | -------------------------------------------- |
| Command argv        | 1–128 arguments, each up to 4,096 characters |
| Command output      | 1 MiB of combined stdout and stderr          |
| File write          | 1 MiB                                        |
| Background services | 8 per chat                                   |

Commands run with a minimal environment and an isolated network. Persistent writes go to the chat workdir, mounted as `/workspace` inside the sandbox. The chat's `rules` and `skills` directories are mounted read-only inside it. Rule and skill edits can be recorded by the gateway when Git is available. Agent connectors have their own built-in tool policies in addition to these gateway tools.

### Background services and previews

### Background jobs

`background: true` starts the command as a background job after the usual approval and returns its `jobId` at once, so the agent finishes the rest of the request and replies without waiting. When the job finishes, the gateway wakes the agent in the same chat and thread as the user who started it, with the status, exit code, duration, and the last 16 KiB of output marked as data. The wake-up waits behind running tasks in the chat, and a job that ends before the turn that started it wakes the agent only after that turn has sent its reply, so the wake-up's reply never arrives first.

- On platforms that show progress messages, a running job has its own progress message with its label and elapsed time, updated at most once a minute and never showing output. [`tasks.progress.keep`](../../docs/configuration.md#tasks) decides whether it stays after the job ends.
- Background runs default to a one-hour timeout and allow up to six hours.
- Each chat can run 4 jobs at once, and the gateway 16.
- Ending a task or `/stop` leaves background jobs running. Cancel them with `/jobs cancel <id>`, `job.cancel`, or `exec.stop`.
- A job that the agent cancels with `job.cancel` or `exec.stop` ends without waking the agent, because the agent already knows. A job cancelled with `/jobs cancel <id>` still wakes it.
- After a gateway restart, jobs that were running are reported as interrupted.
- Self-updates wait until running jobs finish.

`exec.run` with `backgroundPort` starts a persistent HTTP service on that port inside the sandbox. The service counts as started when it first writes to stdout. The agent can then publish it with `preview.open`; see [Previews](../../packages/ingress/README.md#previews).

### Shared files and chat configuration

The backend creates `.config/` in the chat workdir and mounts it read-only at `/workspace/.config`. It holds the chat's `settings.json` and `permissions.json` when configured. Files replaced by an editor on the host remain read-only in running sandboxes. The writable mount covers only the chat workdir.

Place shared reference files in `references/` next to the workspace's `AGENTS.md` and list them there. Every chat can read them at `/references` with `exec.run`. The mount is read-only and subject to `denyRead`.

### Network requests

Every command runs in an isolated network namespace without a direct route to the host or internet. `exec.request` connects the command to a guarded proxy through the standard HTTP proxy environment variables, with an empty `NO_PROXY`. Commands that require direct network connections fail.

Entries in `domains` can be exact hostnames such as `api.example.com` or wildcards such as `*.example.com`, which cover the base domain and its subdomains. Hostnames need at least two labels. IP literals, ports, and URLs are invalid. Broad wildcards such as `*.co.uk` are accepted, so review the domain list on the approval card.

When domain filtering is active, the proxy checks each HTTP request and HTTPS `CONNECT` tunnel against the requested domains. In every mode it blocks private, loopback, and link-local addresses, pins connections to checked IPs, and caps transferred bytes. The tool result reports the mode and lists up to ten distinct hosts the proxy denied. The gateway logs the mode with each decision.

### Approvals and standing domains

The approval card shows the full argv, reason, requested domains, and domains without standing approval.

| Choice                  | Who                                            | Effect                                                                          |
| ----------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------- |
| **This time only**      | Owner, or an operator with the `sandbox` grant | Runs this request.                                                              |
| **Allow all this turn** | Owner                                          | Runs it, and later requests in the same task run for any domain without a card. |
| **This chat**           | Owner, or an operator with the `sandbox` grant | Runs it and saves the domains for this chat.                                    |
| **All chats**           | Owner                                          | Runs it and saves the domains for every chat.                                   |
| **Deny**                | Owner, or an operator with the `sandbox` grant | Declines. A reply to the card can explain why.                                  |

**Allow all this turn** appears only on a card from a turn the owner started with their own message. Job and update wake-ups, scheduled runs, and turns other people start show the card without it. The approval ends with the task, so the next turn asks again. It is not saved, and after it any page the agent reads in that turn can lead it to send data to any domain without another card. Remote and paid backends and package installs still ask each time.

On platforms with linked replies, reply `yes`, `this chat`, `all chats`, or `no`. Requests expire after two minutes and are not run; the tool result says the card expired, not that it was declined. A declined card is handled like other [declined approvals](../../docs/chat-commands.md#declined-approvals): another card in the same task waits for the requester's next message. Standing domains are saved in `sandbox-egress.json` at the workspace root.

In `allowlist` and `auto-approve`, a later request skips the card when the chat and global grants together cover all its domains. The proxy still limits each run to the domains requested for that run.

## Network modes

The owner sets the workspace default with `exec.network.mode` in `tsugimori.json`. The built-in default is `allowlist`.

| Mode           | Behavior                                                                                                                                                                                                                                                                 |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `strict`       | Refuses network requests immediately without a card.                                                                                                                                                                                                                     |
| `allowlist`    | The built-in default. Standing domain grants allow requests through the domain-filtered proxy. Uncovered domains require a card.                                                                                                                                         |
| `auto-approve` | Uses the same proxy and standing grants. Sends uncovered domains to the reviewer before opening a card.                                                                                                                                                                  |
| `open`         | The guarded proxy admits any public host without a card. `domains` is optional. On a backend with [packages](../exec-podman/README.md#request-packages), requested packages also install without a card for one run, and the log records the mode, packages and command. |

A chat can override the default. The override is saved in `sandbox-egress.json`, and changing the effective mode invalidates pending network requests in that chat.

[Script schedules](../../packages/scheduler/README.md#script-actions) run in the destination chat's sandbox under the same mode without ever showing a card: `open` admits any public host, `allowlist` and `auto-approve` admit only domains with standing approval for that chat or all chats, and `strict` runs them offline. A blocked host fails the run instead of asking.

| Command                             | Who                                                            | Effect                                                                                                                   |
| ----------------------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `/sandbox network`                  | Owner, operators with the `sandbox` grant, allowlisted members | Shows the effective mode and its source.                                                                                 |
| `/sandbox network <mode>`           | Owner, or an operator with the `sandbox` grant in that chat    | Sets this chat's override.                                                                                               |
| `/sandbox network default`          | Owner, or an operator with the `sandbox` grant in that chat    | Clears the override.                                                                                                     |
| `/sandbox`                          | Owner, or an operator with the `sandbox` grant in that chat    | Shows the backend, network mode, and pending requests. The owner also sees standing domains for this chat and all chats. |
| `/sandbox remove <domain>`          | Owner                                                          | Removes a standing domain from this chat.                                                                                |
| `/sandbox remove --global <domain>` | Owner                                                          | Removes a standing domain from all chats.                                                                                |

To revoke a wildcard, pass the stored wildcard itself. Only the owner can change the workspace default. See the [command reference](../../docs/chat-commands.md#command-reference) for all commands.

## Automatic approval review

Use `auto-approve` as the workspace default or a chat override to enable automatic review.

The gateway checks standing domain grants first. For an uncovered request, it sends the command, requested domains, stated reason, chat identifiers, and triggering message text to a separate tool-free model run. Approval applies to that request only. If the reviewer escalates, fails, or times out, the usual approval card shows the reason in the workspace locale. Each review is logged and traced as `approval.review` with its verdict; a failed review also records the full redacted error, including its cause chain and stack. The agent receives the review verdict and reason with the tool result.

| Key                          | Default             | Description                                                                                                                                                        |
| ---------------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `approvals.review.agent`     | the chat's provider | Configured agent ID for the reviewer.                                                                                                                              |
| `approvals.review.model`     | provider default    | Reviewer model. Codex uses `codex-auto-review` when its catalog lists it, otherwise a small text model (`nano`, `mini`, then `luna`). Claude Agent SDK uses Haiku. |
| `approvals.review.timeoutMs` | `30000`             | Review deadline in milliseconds.                                                                                                                                   |

## Troubleshooting

`corepack pnpm exec tsugimori doctor` checks the host platform, bubblewrap availability, and whether bubblewrap can create isolated namespaces. If a check fails, the gateway disables its shell and file tools while chat remains available. The **System** section of `/status` shows sandbox availability.

| Message                                                              | Fix                                                                                                          |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Bubblewrap is unavailable.                                           | Install bubblewrap; `tsugimori setup` prints the command.                                                    |
| Bubblewrap cannot create isolated namespaces.                        | Check the distribution's user namespace and AppArmor configuration.                                          |
| Command not found in the chat sandbox.                               | The sandbox uses the host's `/usr`, `/bin`, and `/lib`; install the tool on the host or use Podman packages. |
| Sandbox permissions changed. Stop this chat execution session first. | Ask the agent to run `exec.stop` so the next command picks up the change.                                    |
| The sandbox service limit or port is already in use.                 | Stop a service or use another port.                                                                          |
