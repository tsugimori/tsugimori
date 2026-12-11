# @tsugimori/cli

The `tsugimori` command creates workspaces, runs the gateway, checks the environment, and runs guided setup and removal from a terminal. This page is a reference for every command and flag.

## Where it fits

The CLI wires the official plugins into a `PluginRegistry` and starts `Gateway` from `@tsugimori/core` with a `SqliteStore` from `@tsugimori/storage-sqlite` and the admin server from `@tsugimori/web`. The [launcher](../launcher/README.md) runs `packages/cli/dist/index.js start <workspace>` for managed installations, and the installer runs `setup` to prepare the workspace.

Run commands from the repository root, or from `app/current` in a managed installation, through Corepack:

```sh
corepack pnpm exec tsugimori <command> [arguments]
```

In a managed installation, put the private runtime first on `PATH`: `PATH="$HOME/tsugimori/runtime/bin:$PATH"`. Run commands as the gateway's OS account. Commands that reach a running gateway use the workspace socket at `data/run/gateway.sock`, which only that account can open.

## Entry points

| Export / file     | Purpose                                                                                                 |
| ----------------- | ------------------------------------------------------------------------------------------------------- |
| `tsugimori` (bin) | `src/cli.ts`; runs `main` with the process arguments.                                                   |
| `main(argv)`      | Parses a command line and returns the exit status. Accepts a registry and setup dependencies for tests. |
| `defaultRegistry` | Registry with the official platform, agent, execution, tunnel, browser, and tool plugins.               |
| `reportError`     | Prints a `cli.failed` JSON event with a safe reason to stderr.                                          |

## Commands

`[dir]` is the workspace directory and defaults to the current directory. `--dir <dir>` does the same for commands that take other positional arguments.

| Command                                                    | Purpose                                                                                                   |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `init [dir]`                                               | Create a workspace.                                                                                       |
| `start [dir]`                                              | Run the gateway in the foreground.                                                                        |
| `doctor [dir] [--json]`                                    | Run environment checks. Exits with status 1 when a check fails.                                           |
| `setup [dir] [--yes] [--upgrade]`                          | Print or run the remaining installation steps and install managed releases.                               |
| `update-runtimes [dir]`                                    | Install what enabled plugins update at startup, such as yt-dlp and Chromium builds. The launcher runs it. |
| `add <agent\|platform> <kind> [--id <id>] [--dir <dir>]`   | Add an agent or platform instance with guided setup.                                                      |
| `add <plugin> [--dir <dir>]`                               | Set up a workspace plugin: `bitwarden`, `browser-chromium`, `handoff-selkies`, `mail-imap`, or `yt-dlp`.  |
| `setup <agent\|platform> <kind> [--id <id>] [--dir <dir>]` | Same as `add <agent\|platform> <kind>`.                                                                   |
| `setup login <id> [--dir <dir>]`                           | Replace the credentials of an existing agent or platform instance.                                        |
| `remove <platform\|agent> <id> [--dir <dir>] [--yes]`      | Remove an instance after confirming the plan.                                                             |
| `pair [dir] --adapter <id>`                                | Print a pairing code that claims ownership of a platform instance.                                        |
| `previews [dir]`                                           | Print active previews, one JSON object per line.                                                          |
| `prompt-report [dir] [--json]`                             | Report prompt sizes and cache usage from the running gateway.                                             |
| `speed-report [dir] [--days <n>] [--json]`                 | Measure recent turns against the speed targets from trace spans in the running gateway.                   |
| `runner connect [<url> <code>] [--dir <dir>]`              | Pair this machine as a runner, or run the paired runner. See [the runner](../runner/README.md).           |
| `--help`, `-h`                                             | Print the usage line.                                                                                     |

An unknown command or invalid argument prints the usage line as a `cli.failed` error and exits with status 1.

### init

Creates `data/`, `rules/`, `platform-guides/`, and `chats/` and writes `tsugimori.json` with mode `0600` when it does not exist. The new configuration has an empty `owner` map, the `Asia/Taipei` time zone, SQLite storage at `data/tsugimori.db`, no platforms or agents, and `context.recentMessages` set to 30. `init` then opens the database, which applies migrations, and records the workspace as already in the current layout. An existing `tsugimori.json` is left unchanged.

### start

Converts a workspace from an earlier layout once (see [Operations](../../docs/operations.md#layout-migration)), loads the workspace, opens the database, starts the gateway, and starts the admin web server when `web` is configured and not disabled. SIGINT or SIGTERM stops the gateway and flushes traces. When the launcher starts the command, it also connects to the launcher for updates. See [Operations](../../docs/operations.md#run-as-a-service).

### doctor

Checks Node.js, the database path, Git, listener conflicts, ingress, enabled plugins, and every enabled platform and agent, and adds system package install commands to failed items. When the gateway is running in the workspace, the checks run inside it. `--json` prints the check items as JSON. See [Health checks](../../docs/operations.md#health-checks).

### setup

Without a target, `setup` prepares the workspace:

- Creates the workspace with `init` defaults when `tsugimori.json` is missing.
- Prints `setup platform telegram --dir <dir>` when no platform is configured, and one `setup agent <kind> --dir <dir>` line per available agent kind (Codex first) when no agent is configured.
- Prints the system package install command for failed checks. With `--yes`, runs it (up to 30 minutes) and reports a failure with exit status 1.
- Installs managed releases for enabled agents and workspace plugins, such as the Codex CLI and the Chromium headless shell, and records the installed version in `tsugimori.json`. `--upgrade` moves those pins to the latest release.
- Prints the remaining failed checks.

The installer calls `setup <ws> --guided --yes --remaining-file <file>`. `--guided` offers the Telegram and agent wizards in a terminal, and `--remaining-file` collects the remaining commands for the install summary. Both are meant for the installer.

### add, setup login

These run the same guided setup as `/setup add` and `/setup login` in chat, with prompts in the terminal. Secret prompts require an interactive terminal and hide input. Enter `/cancel` or press Ctrl+C to cancel. A platform that needs a webhook reads the webhook status from the running gateway, or checks it directly when no gateway is running. After saving, a running gateway attaches the instance when it reloads the workspace. See [Guided setup](../../docs/guided-setup.md) for the steps, instance IDs, and credential files.

### remove

Prints the removal plan and asks you to type `yes`; any other answer cancels. `--yes` skips the prompt. When the gateway is running, the CLI sends the removal to it so the instance is detached without a restart; otherwise the CLI removes the instance directly. See [Guided setup](../../docs/guided-setup.md) for what removal keeps and backs up.

### pair

Prints `Send /setup pair <code> to the bot in a direct message. The code expires in 24 hours.` The command fails when the instance already has an owner. See [Guided setup](../../docs/guided-setup.md).

### prompt-report

Reads the report from the running gateway and fails when no gateway is running in the workspace. The text output lists framework tool sizes per platform, the `/new` carry-over summary limit, recent runs per chat with token and cache usage, and p50, p90, and maximum values across chats. `--json` prints the raw report. See [Memory and context](../../docs/memory-and-context.md).

### speed-report

Reads the report from the running gateway and fails when no gateway is running in the workspace. `--days` sets the period, a whole number from 1 to 365; the default is 7. The report covers answered turns started by a person's message in that period; scheduled turns and job wakes are left out. The text output lists the speed targets, queue waits, turns grouped by tool calls, model times, span durations, the slowest turns, and the turns that missed the first-feedback target. `--json` prints the raw report. See [Speed report](../../docs/operations.md#speed-report).

## Exit status

Commands exit with status 0 on success and 1 on failure. `doctor` returns 1 when any check fails, and `setup` returns 1 when an installation command or managed release install fails. Errors are printed to stderr as `{"level":"error","event":"cli.failed","reason":...}`.
