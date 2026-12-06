# Operations

This guide covers installing Tsugimori on a server, running it as a service, checking its health, reading logs, backing it up, and upgrading it. It is for the person who runs the gateway host.

## Install

Run the installer as the user who will run the gateway. On Debian or Ubuntu (x64 or arm64), have `curl` and access to `sudo`.

```sh
curl -fsSL https://raw.githubusercontent.com/tsugimori/tsugimori/main/install.sh | sh
```

The installer prints one plan covering the system packages, Chromium, sandbox backend, subordinate IDs, private runtime, app and workspace directories, setup wizards, user service, and linger. In a terminal it asks whether to set up Chromium and which sandbox backend to use, then asks whether to proceed. On Linux, the default sandbox backend is rootless Podman.

### System packages

Podman uses `podman`, `uidmap` (`shadow-utils` on dnf), and `passt`. The bubblewrap fallback uses `bubblewrap`. The installer batches missing packages for the selected backend, Git, and the selected Chromium libraries in one `apt-get` or `dnf` install command. If the service user needs a Podman mapping in `/etc/subuid` or `/etc/subgid`, the installer adds the missing range `100000-165535` in the same elevated invocation. Existing entries are kept.

### Private runtime

The installer uses a private Node.js and Corepack under `~/tsugimori/runtime/bin`. If the private runtime is missing or unsuitable, it downloads the latest Node.js 24 release for Linux x64 or arm64 from nodejs.org and verifies the archive checksum before extracting it. On other systems, install Node.js 24 or later with Corepack yourself.

### Installer flags

Pass flags after `sh -s --` when piping the installer. Flags override their environment equivalents. Set boolean environment values to `yes` or `no` (`true`/`false` and `1`/`0` also work).

```sh
curl -fsSL https://raw.githubusercontent.com/tsugimori/tsugimori/main/install.sh | sh -s -- --dir /opt/tsugimori
```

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

| Path               | Contents                                                                               |
| ------------------ | -------------------------------------------------------------------------------------- |
| `bootloader.mjs`   | Starts the active slot's launcher. See [the launcher](../packages/launcher/README.md). |
| `app/repo.git`     | Shared bare Git repository.                                                            |
| `app/slots/a`, `b` | Detached Git worktrees, one active and one used to build updates.                      |
| `app/current`      | Relative symlink to the active slot.                                                   |
| `app/switch.json`  | Handoff record while an update switches slots.                                         |
| `app/failed/<sha>` | Reason a revision was marked as failed.                                                |
| `runtime/bin/`     | Installer-managed Node.js and Corepack.                                                |
| `runtime/<name>/`  | Plugin runtimes, such as managed agent CLIs and the browser.                           |
| `ws/`              | The workspace: `tsugimori.json`, `data/`, rules, skills, and chat directories.         |

Inside the workspace, these paths matter for operations:

| Path                          | Contents                                                                        |
| ----------------------------- | ------------------------------------------------------------------------------- |
| `tsugimori.json`              | Configuration. See [Configuration](configuration.md).                           |
| `data/tsugimori.db`           | Default SQLite database, with `-wal` and `-shm` sidecar files while it is open. |
| `data/backups/`               | Update backups (`<approval-id>/`) and removal backups (`remove-*`).             |
| `data/platforms/<id>/home/`   | Private platform credential homes.                                              |
| `agents/<id>/home/`           | Private agent credential homes.                                                 |
| `data/gateway/clean-shutdown` | Marker written on a clean stop and read at the next start.                      |
| `data/.remove/gateway.sock`   | Local socket that CLI commands use to reach the running gateway.                |

[Memory and context](memory-and-context.md) describes the rest of the workspace, and [Guided setup](guided-setup.md) describes credential files.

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

Use a service user with access to the workspace and Node.js 24 on its `PATH`, and set the repository as `WorkingDirectory` under systemd. SIGINT or SIGTERM stops the gateway, waits for running work, flushes traces, and writes the clean-shutdown marker.

## Run CLI commands

Run CLI commands from the active slot as the gateway's OS account. Commands that talk to the running gateway, such as `doctor`, `prompt-report`, `remove`, and `setup login`, use the workspace's local socket, which only that account can open.

```sh
cd ~/tsugimori/app/current
PATH="$HOME/tsugimori/runtime/bin:$PATH" corepack pnpm exec tsugimori doctor ~/tsugimori/ws
```

See the [CLI reference](../packages/cli/README.md) for every command.

## Health checks

```sh
corepack pnpm exec tsugimori doctor [dir] [--json]
```

`doctor` checks Node.js, the database path, Git, configured listener conflicts, ingress, enabled plugin capabilities, and each enabled platform and agent. Each line shows the status, target, title, and detail, followed by a fix command or hint when one applies. It exits with status 1 when any check fails. When the gateway is running in the workspace, `doctor` runs the checks inside the gateway so the results match what it sees.

At startup, the gateway logs each failed check as an `environment.check` event and disables the affected capabilities where it can. For example, without Git the gateway disables workspace version recording, and a plugin whose checks fail has its tools hidden. Startup failure notices go to an owner direct chat on a platform with free push messages. `/status` also lists failed checks, and `/status`, `doctor`, and the admin overview show ingress health.

## Startup notices

After each start, the gateway sends one startup notice to the owner's direct chat. Set `notifications.startup` to `false` to turn it off; the setting reloads while the gateway runs.

- Startup notices prefer Telegram when the gateway has a recorded owner direct chat there, and skip platforms that can only reply.
- A managed gateway includes the short revision.
- The notice reports whether the previous run shut down normally or stopped unexpectedly, for example after a crash or a forced stop. The first start reports neither.
- An undelivered notice can still be sent when a platform attaches or a configuration reload makes an owner direct chat reachable.
- A boot update check that sends a new manual update approval includes the approval card in the notice.
- When the installed bootloader differs from the active slot's copy, the notice says that the bootloader changed and shows the installer command.

## Logs

The gateway writes structured events to stderr as one JSON object per line, with `level` and `event` fields. The launcher writes its `update.*` events to stdout as one JSON object per line with an `event` field. Under the installer's user service, read both with `journalctl --user -u tsugimori.service`.

Use `/status` or the [admin web UI](../plugins/web/README.md) for persisted task traces and chat state. `corepack pnpm exec tsugimori prompt-report [dir] [--json]` reports prompt sizes and cache usage from the running gateway; see [Memory and context](memory-and-context.md).

## Backups

For a file copy, stop the service first and back up the workspace, including `data/tsugimori.db` (or your configured `storage.path`) and any SQLite sidecar files (`-wal`, `-shm`) still present. Include configured agent homes outside the workspace. Protect the backup: it contains chat history and private credential homes.

The gateway and launcher also create backups of their own under `data/backups/`:

| Backup                                | Created when                        | Kept                                                |
| ------------------------------------- | ----------------------------------- | --------------------------------------------------- |
| `<approval-id>/before.db`             | Before every update switch          | The three newest. `failed.db` is added on rollback. |
| `remove-<category>-<id>-<timestamp>/` | When you remove a platform or agent | Until you delete it                                 |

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
