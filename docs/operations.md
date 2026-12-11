# Operations

This guide covers installing Tsugimori on a server, running it as a service, checking its health, reading logs, backing it up, and upgrading it. It is for the person who runs the gateway host.

## Install

Run the installer as the user who will run the gateway. On Debian or Ubuntu (x64 or arm64), have `curl` and access to `sudo`.

```sh
curl -fsSL https://raw.githubusercontent.com/tsugimori/tsugimori/main/install.sh | sh
```

The installer prints one plan covering the system packages, Chromium, sandbox backend, subordinate IDs, private runtime, app and workspace directories, setup wizards, user service, and linger. In a terminal it asks whether to set up Chromium and which sandbox backend to use, then asks whether to proceed. On Linux, the default sandbox backend is rootless Podman.

### System packages

Podman uses `podman`, `uidmap` (`shadow-utils` on dnf), and `passt`. The bubblewrap fallback uses `bubblewrap`. The installer batches missing packages for the selected backend, Git, and the selected Chromium libraries and fonts in one `apt-get` or `dnf` install command. The fonts include emoji and CJK fonts (`fonts-noto-cjk`, or `google-noto-sans-cjk-fonts` on dnf), so Chinese, Japanese, and Korean pages render as text instead of empty boxes. If the service user needs a Podman mapping in `/etc/subuid` or `/etc/subgid`, the installer adds the missing range `100000-165535` in the same elevated invocation. Existing entries are kept.

The package plan comes from `packages/core/src/system-setup.ts` of the version being installed:

- An installer run from a checkout uses the checkout's file.
- Without `--version`, it downloads the file from the official repository's `main` branch.
- With `--version` and the official repository, it downloads the file at that branch, tag, or commit from GitHub.
- With `--version` and `--repo`, it reads the file at the same commit it installs, from `--repo`, so a commit that exists only in a local bare repository works. Without Git, a GitHub `--repo` URL serves the file directly; any other repository makes the installer install Git alone first (`apt-get` or `dnf`), then batch the rest. A re-run reads from the existing `app/repo.git`, whose origin is the repository of the first install unless the re-run names another `--repo`.

### Private runtime

The installer uses a private Node.js and Corepack under `~/tsugimori/runtime/bin`. If the private runtime is missing or unsuitable, it downloads the latest Node.js 24 release for Linux x64 or arm64 from nodejs.org and verifies the archive checksum before extracting it. On other systems, install Node.js 24 or later with Corepack yourself.

### Installer flags

Pass flags after `sh -s --` when piping the installer. Flags override their environment equivalents. Set boolean environment values to `yes` or `no` (`true`/`false` and `1`/`0` also work).

```sh
curl -fsSL https://raw.githubusercontent.com/tsugimori/tsugimori/main/install.sh | sh -s -- --dir /opt/tsugimori
```

| Flag                           | Environment                  | Effect                                                                                                                                                                                                                                                                        |
| ------------------------------ | ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `-y`, `--yes`                  | `TSUGIMORI_YES`              | Accept defaults, including Chromium, and skip interactive installer prompts and wizards.                                                                                                                                                                                      |
| `--no-onboard`                 | `TSUGIMORI_NO_ONBOARD`       | Skip platform and agent wizards. System packages, the selected browser, and the service are still installed.                                                                                                                                                                  |
| `--dry-run`                    | `TSUGIMORI_DRY_RUN`          | Print the plan and exit successfully without making changes.                                                                                                                                                                                                                  |
| `--browser`, `--no-browser`    | `TSUGIMORI_BROWSER`          | Select or skip Chromium. With no terminal, Chromium is skipped unless selected or defaults are accepted with `--yes`.                                                                                                                                                         |
| `--sandbox podman\|bubblewrap` | `TSUGIMORI_SANDBOX`          | Choose the sandbox backend for a new Linux install. Defaults to `podman`. The installer writes it as a one-item `exec.kind` list, such as `["podman"]`. Use the flag to change an existing install.                                                                           |
| `--version <ref>`              | `TSUGIMORI_VERSION`          | Install a Git branch, tag, or commit. A fresh install defaults to `main`.                                                                                                                                                                                                     |
| `--dir <path>`                 | `TSUGIMORI_DIR`              | Set the installation root, which defaults to `~/tsugimori`.                                                                                                                                                                                                                   |
| `--repo <url>`                 | `TSUGIMORI_REPO`             | Set the Git repository. On a re-run, a different repository replaces the origin of `app/repo.git` after a successful fetch; without it the origin stays.                                                                                                                      |
| `--no-service`                 | `TSUGIMORI_NO_SERVICE`       | Skip the user service and linger and print the manual start command.                                                                                                                                                                                                          |
| `--no-runner`                  | `TSUGIMORI_NO_RUNNER`        | Skip the gateway-host [runner](runners.md). By default the installer pairs it with the gateway over loopback once the service runs and keeps a runner that is already paired. When no backend works, it prints each backend's error and fix and finishes the gateway install. |
| `--runner <url> <code>`        |                              | Install a [runner](runners.md) instead of a gateway: runtime, rootless Podman and app slots under `~/tsugimori-runner`, no workspace, gateway service, browser or bootloader. Then pairs with the code.                                                                       |
| `--runner-git-name <name>`     | `TSUGIMORI_RUNNER_GIT_NAME`  | The git author name of the runner (gateway-host or `--runner`), passed to `runner connect --git-name`. Without it, pairing asks on a terminal and takes the machine's global `user.name` otherwise.                                                                           |
| `--runner-git-email <email>`   | `TSUGIMORI_RUNNER_GIT_EMAIL` | The git author email of the runner (gateway-host or `--runner`), passed to `runner connect --git-email`, like `--runner-git-name`.                                                                                                                                            |
| `--runner-tools <list>`        | `TSUGIMORI_RUNNER_TOOLS`     | `none`, `gh`, `glab` or `gh,glab`: the tools the runner (gateway-host or `--runner`) installs in its image. Without it, pairing asks on a terminal and installs none otherwise.                                                                                               |

### Onboarding

Have your Telegram bot token and numeric Telegram user ID ready. After you accept the plan, the installer offers Telegram setup first, then asks you to choose an agent. The Codex wizard downloads a managed release and starts device sign-in. With no terminal, or with `--yes` or `--no-onboard`, the installer skips the wizards and lists the commands for the remaining steps. See [Telegram setup](../plugins/platform-telegram/README.md) and [Codex setup](../plugins/agent-codex/README.md).

### Install summary

The summary shows the packages installed during the run, the sandbox backend, any subordinate IDs added, the private runtime path and Node.js version, the app and workspace directories, the active slot and revision, the user unit path, the service state, and linger status. When the user service can run, the installer attempts to enable linger so the service survives logout. If authorization is needed in a later session, the summary lists the command to run under **Remaining steps**. The installer exits with status 1 when workspace setup or the service fails.

### Re-running the installer

Re-run the installer to repair missing packages or the runtime and resume setup with the same workspace. Use `--version` to select a different app revision; the installer builds it in the inactive slot and switches to it without changing workspace data. On a re-run, `--no-browser` skips Chromium provisioning and preserves existing browser settings. The workspace keeps its configured sandbox backend unless you pass `--sandbox`. Concurrent runs wait for each other through a lock file in the installation root.

### First message

Send `/status` to the bot in a direct message, then send a message to start a conversation. A workspace can also start with zero platforms or zero agents. With a platform and zero agents, the gateway still records ordinary incoming messages and tells the owner when a triggered message has no agent.

## Directory layout

An installer-managed installation has this layout under the installation root.

| Path               | Contents                                                                                                                    |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| `bootloader.mjs`   | Starts the active slot's launcher. See [the launcher](../packages/launcher/README.md).                                      |
| `app/repo.git`     | Shared bare Git repository.                                                                                                 |
| `app/slots/a`, `b` | Detached Git worktrees, one active and one used to build updates.                                                           |
| `app/current`      | Relative symlink to the active slot.                                                                                        |
| `app/switch.json`  | Handoff record while an update switches slots.                                                                              |
| `app/failed/<sha>` | Reason a revision was marked as failed.                                                                                     |
| `runtime/bin/`     | Installer-managed Node.js and Corepack.                                                                                     |
| `runtime/<name>/`  | Plugin runtimes, such as managed Codex releases in `runtime/codex/<version>/` and the browser. Sandboxes cannot write here. |
| `ws/`              | The workspace: `tsugimori.json`, `data/`, rules, skills, and chat directories.                                              |

A runner added with "this host" keeps its state in `~/tsugimori-runner` (`runner.json`, the work SSH key, job
directories, git mirrors and worktrees) and runs as `tsugimori-runner.service` from `app/current`. See the
[runner package](../packages/runner/README.md).

Inside the workspace, these paths matter for operations:

| Path                          | Contents                                                                                 |
| ----------------------------- | ---------------------------------------------------------------------------------------- |
| `tsugimori.json`              | Configuration. See [Configuration](configuration.md).                                    |
| `data/tsugimori.db`           | Default SQLite database, with `-wal` and `-shm` sidecar files while it is open.          |
| `data/backups/`               | Database backups from updates (`<approval-id>/`), removals (`remove-*`), and migrations. |
| `data/adapters/<id>/home/`    | Private credential home of one platform instance.                                        |
| `data/adapters/<id>/media/`   | Media the platform instance hosts for its platform to fetch by URL.                      |
| `data/adapters/<id>/state/`   | Adapter state, such as LINE postback data.                                               |
| `agents/<id>/home/`           | Private agent credential homes.                                                          |
| `data/gateway/clean-shutdown` | Marker written on a clean stop and read at the next start.                               |
| `data/run/gateway.sock`       | Local socket that CLI commands use to reach the running gateway.                         |
| `data/migrations/`            | State that a one-time migration keeps, such as the layout migration's ID map.            |

Sandboxes, including `exec.run` and the setup test turn, cannot read anything under `data/adapters/`. [Memory and context](memory-and-context.md) describes the rest of the workspace, and [Guided setup](guided-setup.md) describes credential files.

### Layout migration

The first start after an update to this layout converts the workspace once. It runs after the gateway claims `data/run/gateway.sock` and before it loads the configuration, and it refuses to run while a gateway of an earlier release still answers on `data/.remove/gateway.sock`. Until a start has converted the workspace, other commands such as `setup`, `add`, `pair`, and `doctor` stop and ask you to run `tsugimori start` once.

1. It saves the old-to-new platform and agent ID maps to `data/migrations/workspace-layout.json` and backs up the database to `data/backups/workspace-layout/tsugimori.db`. Just before the first database change, the file records that the renames have started. Until then, every attempt replaces the backup with a fresh copy; after that, the backup is never replaced, even when a later step fails and the next start finishes the renames. So the backup is always the database right before the renames.
2. It renames platform instance IDs to `<kind>-<name>` in the database. For example, `telegram:main` becomes `telegram-main`, a LINE instance `5d1dc2` becomes `line-5d1dc2`, `LINE-6cfb83` becomes `line-6cfb83`, and a Teams instance `e05404109:52` becomes `teams-personal-e05404109-52`. Agent IDs with `:` use `-` instead, such as `claude:work` becoming `claude-work`. Operator schedules keep the grant that approved them. Agent sessions of chats whose directory moves are cleared and logged as `workspace.layout_sessions_reset`, so their next turn starts a new session.
3. It moves each instance's files from `data/platforms/<id>/home`, `data/hosted-media/adapter-<id>`, and `data/platform-line/adapter-<id>` into `data/adapters/<id>/`, moves `agents/<old-id>/` to `agents/<new-id>/`, and renames saved credentials. Agent options that point into `agents/<old-id>/`, such as `claudeHome`, follow the move and keep their form: relative, `./` relative, or absolute.
4. It re-encodes chat directories and person memory files, and renames IDs in chat settings, permission and sandbox files, global memory, and the mirrored message IDs that work chat memory cites.
5. It renames `platforms/` to `platform-guides/` and removes the old `data/.remove/` socket directory. It moves each managed Codex release from the workspace's `runtime/codex/<version>/` to `runtime/codex/<version>/` in the installation root, next to the workspace; a version already there wins and the workspace copy is deleted. If the installation's `runtime/` cannot be created or written, for example because the workspace's parent belongs to another user, the release stays in the workspace, `workspace.codex_runtime_kept` is logged with the full error, and the start goes on; Codex uses only the installation's copy, so install it again once that directory is writable. It then removes the workspace `runtime/` directory, or keeps it and logs `workspace.runtime_kept` if it holds anything else. It moves SQLite copies found in the workspace root or directly in `data/` into `data/backups/`. The live database and any database with a `-wal` file next to it stay in place.
6. It rewrites `tsugimori.json` last, then records the migration in the database and keeps the ten newest plain database backups in `data/backups/`, as described in [Backups](#backups).

A failed run logs `workspace.layout_migration_failed` with the full error and stops the start, and nothing is pruned. `tsugimori.json` keeps the earlier IDs unless the failure happens while it is rewritten. The next start continues where it stopped. The database renames come from the saved maps, so a database restored from before the migration, for example by an update rollback, converges on the next start even though the files are already converted. Directories that an earlier build recreated under a converted ID in its old places merge into the new layout. Earlier releases cannot run on the converted layout; there is no rollback to it.

A LINE instance whose ID changed has a new webhook path, `/line/<new-id>/`. When the LINE platform starts with a known ingress base URL, it sets the new URL in LINE itself and logs `line.webhook_endpoint_updated`; see [LINE](../plugins/platform-line/README.md#webhook-endpoint). Earlier paths, hosted media URLs, and IDs are not read after the migration.

### Sandbox backend list migration

Right after the layout migration, the first start converts a single `exec.kind` string in `tsugimori.json` to a list with the same backend, so `"kind": "podman"` becomes `["podman"]`. It adds no other backend. It records the migration in the database, logs `workspace.exec_kind_migrated`, and does not run again. A failure logs `workspace.exec_kind_migration_failed` with the full error and stops the start. Until a start has converted the file, other commands ask you to run `tsugimori start` once. See [Sandbox backend](configuration.md#sandbox-backend).

## Run as a service

The installer writes a systemd user unit to `~/.config/systemd/user/tsugimori.service`, enables it, and starts it. The unit runs the private Node.js with `bootloader.mjs`, sets `PATH` so Corepack is available, restarts on failure after 5 seconds, and allows 90 seconds for a clean stop.

```sh
systemctl --user status tsugimori.service
systemctl --user restart tsugimori.service
journalctl --user -u tsugimori.service -f
```

If the systemd user manager is unavailable, or you pass `--no-service`, the installer prints the command to start the gateway yourself. With the default installation root it is:

```sh
PATH="$HOME/tsugimori/runtime/bin:$PATH" "$HOME/tsugimori/runtime/bin/node" "$HOME/tsugimori/bootloader.mjs"
```

The bootloader accepts `--app` and `--workspace` for separate directories and `--branch` and `--remote` for a different Git source.

### System-wide service

For a system-wide service, start from the [example systemd unit](../deploy/tsugimori.service). It runs as the `tsugimori` user with `UMask=0077` and starts `/opt/tsugimori/bootloader.mjs`. Adjust the account, `ExecStart`, and `PATH` so both Node.js and Corepack are available.

### Running without the launcher

To run the gateway without managed updates, run it in the foreground from a repository checkout:

```sh
corepack pnpm exec tsugimori start /absolute/path/to/workspace
```

Use a service user with access to the workspace and Node.js 24 on its `PATH`, and set the repository as `WorkingDirectory` under systemd. SIGINT or SIGTERM stops the gateway, waits for running work, flushes traces, and writes the clean-shutdown marker. The gateway logs `gateway.stop_requested` when the signal arrives and `gateway.stopped` when it is done.

## Run CLI commands

Run CLI commands from the active slot as the gateway's OS account. Commands that talk to the running gateway, such as `doctor`, `prompt-report`, `speed-report`, `remove`, and `setup login`, use the workspace's local socket, which only that account can open.

```sh
cd ~/tsugimori/app/current
PATH="$HOME/tsugimori/runtime/bin:$PATH" corepack pnpm exec tsugimori doctor ~/tsugimori/ws
```

See the [CLI reference](../packages/cli/README.md) for every command.

## Health checks

```sh
corepack pnpm exec tsugimori doctor [dir] [--json]
```

`doctor` checks Node.js, the database path, Git, configured listener conflicts, the installer's service and linger, ingress, enabled plugin capabilities, and each enabled platform and agent. Each line shows the status, target, title, and detail, followed by a fix command or hint when one applies, and for a failed command its last output lines. It exits with status 1 when any check fails. When the gateway is running in the workspace, `doctor` runs the checks inside the gateway so the results match what it sees.

At startup, the gateway logs each failed check as an `environment.check` event and disables the affected capabilities where it can. For example, without Git the gateway disables workspace version recording, and a plugin whose checks fail has its tools hidden. Startup failure notices go to the owner like other [owner notices](#owner-notices). `/status` also lists failed checks, and `/status`, `doctor`, and the admin overview show ingress health.

### Installation steps and their checks

`doctor` verifies the result of each installation step, so a host that missed one, such as after a move to a new machine, fails with the missing piece and its fix. Each check lives with the part that performs the step and runs only when that part is in use: a plugin's checks run only when the plugin is enabled, and the service checks only where `install.sh` wrote the unit that starts this workspace's bootloader.

| Step                                         | Performed by                            | Check (`target` · title)                                                                            |
| -------------------------------------------- | --------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Private Node.js runtime                      | `install.sh`                            | `core` · Node.js                                                                                    |
| Git                                          | `install.sh`, `setup`                   | `core` · Git                                                                                        |
| User unit `tsugimori.service`, enabled       | `install.sh`                            | `core` · Gateway service                                                                            |
| Linger for the service user                  | `install.sh`                            | `core` · Linger                                                                                     |
| Podman                                       | `install.sh`                            | `exec/podman` · Podman, Rootless Podman                                                             |
| `uidmap` (`shadow-utils` on dnf)             | `install.sh`                            | `exec/podman` · newuidmap                                                                           |
| `passt`                                      | `install.sh`                            | `exec/podman` · passt (a warning, because sandbox containers have no network)                       |
| Subordinate UID and GID ranges               | `install.sh`                            | `exec/podman` · Subordinate IDs                                                                     |
| User D-Bus socket                            | `install.sh`                            | `exec/podman` · User D-Bus socket                                                                   |
| Sandbox base image                           | Gateway, on first use                   | `exec/podman` · Podman base image                                                                   |
| bubblewrap                                   | `install.sh`, `setup`                   | `exec/local-sandbox` · Bubblewrap, Unprivileged user namespaces                                     |
| Chromium system libraries and headless shell | `install.sh`, browser setup             | `plugin/browser-chromium` · Chromium headless shell (launches it)                                   |
| CJK and other fonts                          | `install.sh`, browser setup             | `plugin/browser-chromium` · CJK fonts                                                               |
| Full Chromium build for logged-in browsing   | Browser setup, startup, and self-update | `plugin/browser-chromium` · Chromium for logged-in browsing, Chromium launch for logged-in browsing |
| Codex CLI and login                          | Codex agent setup                       | `agent/<id>` · Codex CLI, Codex login                                                               |
| Claude CLI (bundled) and login               | Claude agent setup                      | `agent/<id>` · Claude Agent SDK bundled CLI, Claude home directory, Claude authentication           |
| Bitwarden CLI and credentials                | Bitwarden setup                         | `plugin/bitwarden` · Bitwarden CLI, Bitwarden credentials                                           |
| Xvfb and Selkies                             | Selkies setup                           | `plugin/handoff-selkies` · Xvfb executable, Selkies executable                                      |
| yt-dlp                                       | yt-dlp setup and startup                | `plugin/yt-dlp` · yt-dlp (a warning, because startup installs it again)                             |
| Cloudflare token and tunnel                  | Cloudflare setup                        | `ingress` · the Cloudflare token, tunnel, and route checks                                          |
| Platform tokens and logins                   | Platform setup                          | `platform/<id>` · each platform's token or login check                                              |

Steps without a check, and why:

| Step                                                            | Why `doctor` does not check it                                                                                                                                                  |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Corepack, the app slots, and their build                        | `doctor` runs from the active slot with the private runtime, so it cannot run without them. The [launcher](../packages/launcher/README.md) rolls back a slot whose build fails. |
| `bootloader.mjs`                                                | The launcher reports a stale bootloader in its startup notice.                                                                                                                  |
| Gateway-host runner (`runner.json`, `tsugimori-runner.service`) | The runner is a separate role with its own state; `/status` shows whether it is connected and its tool logins.                                                                  |
| `cloudflared`                                                   | No installer installs it; the ingress check for it warns when it is missing.                                                                                                    |
| `python3-venv` for Selkies                                      | Only the Selkies install uses it; the Selkies check covers the result.                                                                                                          |

## Owner notices

The first entry in `platforms` is the primary platform. Messages meant only for the owner go to the owner's direct chat on that platform:

- startup notices, startup hold, environment check, and platform outage or recovery notices
- update approval cards and update results that do not answer a card
- notices from plugins, such as a browser egress notice
- pairing codes from `/setup pair new` run by an operator, or from setup run outside the owner's direct chat
- private cards and prompts raised by a request in a chat: `workspace.edit` cards, secret prompts from `/setup` run by the owner in a group, private ticket cards, and push approval cards from a LINE platform with `push: "ask"`

With `notifications.privatePlatform` set to `"origin"`, the last group goes to the owner's direct chat on the platform of the request instead, such as the owner's LINE chat for a `workspace.edit` request in a LINE group. The other messages always start at the primary platform.

When the primary platform cannot take the message, the gateway tries the next platforms in config order. A platform is passed over when it is not running or being removed, has no owner, has no recorded owner direct chat, or can only reply. A send that fails moves to the next platform, unless it may have been delivered, which stops the fallback so the owner does not get the message twice.

Every fallback is logged:

| Event                           | Fields                                                                                                                                                            |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gateway.owner_route_skipped`   | `target` (the message kind), `adapterId`, and `reason`: `not_running`, `removing`, `no_owner`, `no_owner_dm`, or `no_push`.                                       |
| `gateway.owner_delivery_failed` | `target`, then `adapterId`, `outcome` (`failed` or `delivery_unknown`), and the full `error`; or `reason: "no_owner_dm"` when no platform could take the message. |

Approval cards and prompts for an action in a chat stay in that chat. Only cards that go to the owner's direct chat use the route above.

Only the owner approves a card in the owner's direct chat. When the card is on another platform than the request, the gateway checks the person who answers against the owner configured or paired for the platform where the card is answered, and checks the requester on the platform of the request. A secret answered in the owner's direct chat on the primary platform is saved for the platform or plugin whose setup asked for it.

## Login expiry reminders

An agent connector that knows when its login ends reports it through `loginExpiry()`, such as the [Claude agent](../plugins/agent-claude-sdk/README.md#checks-and-status) from its browser login file, and a [runner](runners.md#claude-login) reports the end of its own or the shared Claude login. The gateway reads these times at start, after each `doctor` run, and hourly; reading them calls no model.

The owner gets a direct message, like other [owner notices](#owner-notices), when 7 days are left, when 1 day is left, and once the login has ended. Each message names the end in the workspace time zone and locale, what stops working (the chats the agent answers and the jobs of gateway-host runners that share the login, or the runner's jobs), and the `/setup login <id>` command, with a **Log in again** button where the platform has buttons. The button runs the same command for the owner; it lasts until the gateway stops, and the command in the text works after that.

Each threshold is sent once per end time: the gateway records it in the database, so a restart does not send it again, and a new login changes the end time and starts the thresholds over. A message that found no owner direct chat is tried again at the next check. When the end cannot be read, such as with a setup token, `doctor` says why and no message is sent. Each send is traced as `login_expiry.notice` with the target, threshold, end time and outcome.

## Startup notices

After each start, the gateway sends one startup notice to the owner's direct chat on the primary platform, as described in [Owner notices](#owner-notices). Set `notifications.startup` to `false` to turn it off; the setting reloads while the gateway runs.

- A managed gateway includes the short revision.
- The notice reports whether the previous run shut down normally or stopped unexpectedly, for example after a crash or a forced stop. The first start reports neither.
- An undelivered notice can still be sent when a platform attaches or a configuration reload makes an owner direct chat reachable.
- A boot update check that sends a new manual update approval includes the approval card in the notice.
- When the installed bootloader differs from the active slot's copy, the notice says, in the configured locale, that the bootloader changed and shows the installer command as inline code.

## Logs

The gateway writes structured events to stderr as one JSON object per line, with `level` and `event` fields. The launcher writes its `update.*` events to stdout as one JSON object per line with an `event` field. Under the installer's user service, read both with `journalctl --user -u tsugimori.service`.

Use `/status` for chat state. The [admin web UI](../plugins/web/README.md) lists tasks at `/tasks` and shows each persisted task record and trace at `/task/<id>`; `/api/task` and `/api/trace` return the same data. `corepack pnpm exec tsugimori prompt-report [dir] [--json]` reports prompt sizes and cache usage from the running gateway; see [Memory and context](memory-and-context.md).

## Speed report

`corepack pnpm exec tsugimori speed-report [dir] [--days <n>] [--json]` measures the answered turns of the last 7 days, or `--days` days, against the speed targets. It reads the trace spans of each task through the running gateway. A turn is a task that a person's message started and that finished with status `sent` or `completed`; scheduled turns and job wakes are left out.

| Target                     | Measured as                                                                                                                                              | Met when                         |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| First feedback within 1 s  | From receiving the message to the first typing request, or to the first message, progress message, or reaction that the platform accepted.               | Every turn is within 1000 ms.    |
| Framework time under 0.5 s | From receiving the message to the end of the task, minus queue waits, agent runs (model and tools), model classification, platform calls, and approvals. | The 95th percentile is < 500 ms. |

- A task that starts while another task in the same conversation already shows the typing indicator records a zero-length `outbound.typing` span with `shared: true`. Traces written before this span existed count such turns as late.
- Queue waits are listed on their own, because a queued task waits for another task's model time. A queued task starts typing when it is queued and records the reaction or queued text it shows as a `task.queued_feedback` span, which counts as first feedback unless nothing could be shown; see [Parallel tasks](memory-and-context.md#parallel-tasks).
- Model times are recorded for comparison only: the time to the first text and the run time per agent, model, and purpose. The time to the first text includes any tool calls before it.
- Turns are grouped by tool calls (0, 1-2, 3-5, 6+), with p50 and p95 of the total, model, tool, platform, and framework time, so turns with several rounds of searching can be compared with plain answers.
- The report also lists each timed span name with its kind and durations, the 10 slowest turns, and up to 10 turns that missed the first-feedback target, each with the time spent per kind.

## Backups

For a file copy, stop the service first and back up the workspace, including `data/tsugimori.db` (or your configured `storage.path`) and any SQLite sidecar files (`-wal`, `-shm`) still present. Include configured agent homes outside the workspace. Protect the backup: it contains chat history and private credential homes.

The gateway and launcher also create backups of their own under `data/backups/`:

| Backup                                | Created when                                   | Kept                                                |
| ------------------------------------- | ---------------------------------------------- | --------------------------------------------------- |
| `<approval-id>/before.db`             | Before every update switch                     | The three newest. `failed.db` is added on rollback. |
| `remove-<category>-<id>-<timestamp>/` | When you remove a platform or agent            | Until you delete it                                 |
| `workspace-layout/tsugimori.db`       | Before the layout migration's database renames | Until you delete it                                 |

The layout migration also moves stray SQLite copies into `data/backups/`. Once it is recorded, it keeps the ten newest plain database backups there and deletes older ones. A plain backup is a SQLite file, such as a stray copy, or a directory that holds only SQLite files, such as `<approval-id>/`. It never deletes removal backups, `workspace-layout/`, or a directory that holds any other file.

A removal backup includes a SQLite snapshot, the removed settings, and the instance's directories, including its credential home. Keep it private and delete it once you are satisfied with the removal. See [Guided setup](guided-setup.md) for removal.

## Upgrades

Installer-managed installations update themselves. The launcher checks the configured branch at boot and every `update.checkMinutes` (default 60, minimum 5), builds new revisions in the inactive slot, asks the owner for approval (or deploys automatically when `/update auto on` is set), backs up the database, switches slots, and rolls back when the health check fails. Send `/update` to check now. See [the launcher](../packages/launcher/README.md) for the full flow.

To move to a specific revision, re-run the installer with `--version <ref>`.

`setup` keeps system packages and managed tools current:

```sh
corepack pnpm exec tsugimori setup [dir] [--yes] [--upgrade]
```

It prints commands for missing platform or agent configuration and missing system packages. Pass `--yes` to run the package installation commands. Setup also installs managed agent and plugin releases, such as the Codex CLI, and records their version pins in `tsugimori.json`. Use `--upgrade` to update those pins.

## Troubleshooting

| Symptom                                                          | What to do                                                                                                                                                      |
| ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The installer stops with "Sandbox must be podman or bubblewrap." | Pass `--sandbox podman` or `--sandbox bubblewrap`.                                                                                                              |
| The installer cannot read the existing sandbox configuration.    | Fix `ws/tsugimori.json` or select a backend with `--sandbox`.                                                                                                   |
| "Node.js archive checksum verification failed."                  | The download was corrupted or altered. Re-run the installer.                                                                                                    |
| The summary lists `sudo loginctl enable-linger <user>`.          | Run it once so the user service keeps running after logout.                                                                                                     |
| The service failed to start.                                     | Run `systemctl --user daemon-reload && systemctl --user enable --now tsugimori.service`, then read the journal.                                                 |
| A tool or plugin is missing in chat.                             | Run `doctor`. Failed checks disable the affected capability; follow the fix command or hint.                                                                    |
| `doctor` reports "Listener addresses".                           | Give `web.listen`, `ingress.listen`, and `ingress.webhookListen` distinct addresses. The gateway rejects a conflicting configuration.                           |
| The startup notice says the bootloader changed.                  | Re-run the installer with your installation options.                                                                                                            |
| The startup notice says the gateway did not shut down normally.  | Read the journal around the previous stop. The gateway writes its clean-shutdown marker only after a complete stop.                                             |
| An update was rolled back.                                       | The rollback report includes the health failure and the end of the gateway log. The revision is skipped until you delete its file under `app/failed/`.          |
| An update reports an idle timeout.                               | The gateway stayed busy for 30 minutes. The launcher does not retry that approval while it runs. Restart the service to retry it, or wait for a newer revision. |
| "Could not open the workspace SQLite database."                  | Check `storage.path` and the service user's write permission.                                                                                                   |
| `prompt-report` says to start the gateway.                       | Start the gateway in that workspace and run the command as its OS account.                                                                                      |
