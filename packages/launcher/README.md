# @tsugimori/launcher

The launcher keeps a managed installation up to date. It runs the gateway as a child process, checks the configured Git branch for new revisions, builds them in a spare slot, switches after approval, and rolls back when the new revision fails its health check. This page is for operators of an installer-managed deployment and for contributors changing the update flow.

## Where it fits

The installer (`install.sh`) creates the installation layout and copies `bootloader.mjs` to the installation root. The bootloader starts the launcher from the active slot, and the launcher starts the gateway with `packages/cli/dist/index.js start <workspace>`. The gateway (`@tsugimori/core`) owns the approval cards, `/update` command, startup notices, and the `system.check_update` tool. It talks to the launcher over the Node.js IPC channel defined in `src/protocol.ts`.

A gateway started without the launcher, for example with `corepack pnpm exec tsugimori start`, has no update connection. It runs normally but cannot check for or deploy updates.

## Entry points

| Entry                          | Purpose                                                                                                                                                                                                |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `bootloader.mjs`               | Installed at the installation root. Restarts the active slot's launcher and rolls back an interrupted switch.                                                                                          |
| `src/main.ts`                  | Launcher process. Requires `--app`, `--workspace`, and `--root`; accepts `--branch` (default `main`) and `--remote` (default `origin`).                                                                |
| `@tsugimori/launcher/protocol` | IPC contract shared with the gateway: `connectToLauncher`, `connectToGateway`, the update report and health types, `deploymentAction` (`system.deploy_update`), and the installer command for notices. |

## Installation layout

The installer creates this layout under the installation root, `~/tsugimori` by default.

```text
bootloader.mjs     starts the active slot's launcher
app/repo.git       shared bare Git repository
app/slots/a        detached Git worktree
app/slots/b        detached Git worktree
app/current        relative symlink to the active slot
app/switch.json    handoff record during an update
app/failed/<sha>   reason a revision was marked as failed
runtime/bin/       installer-managed Node.js and Corepack
ws/                workspace config, SQLite database, and backups
```

[Operations](../../docs/operations.md#directory-layout) describes the rest of the installation, including plugin runtimes and workspace data.

## Bootloader

The bootloader runs `app/current/packages/launcher/dist/main.js` with the installation root, app directory, and workspace. It accepts these options:

| Option        | Default             | Purpose                                     |
| ------------- | ------------------- | ------------------------------------------- |
| `--app`       | `<root>/app`        | App directory with the slots and repository |
| `--workspace` | `<root>/ws`         | Workspace directory                         |
| `--branch`    | `main` (launcher)   | Branch that update checks follow            |
| `--remote`    | `origin` (launcher) | Git remote that update checks fetch         |

When the launcher exits with status 75, the bootloader starts the launcher of the slot that `app/current` now points to. This is how a switch or rollback hands over to the other slot. When the launcher exits with any other status during a switch, or does not finish the switch within five minutes, the bootloader points `app/current` back to the previous slot, records the reason in `app/switch.json`, and starts the previous launcher to complete the rollback. SIGINT and SIGTERM stop the launcher and the gateway.

The bootloader itself changes only when you re-run the installer, which copies it from the active slot. At startup the launcher compares the installed bootloader with the active slot's copy. When they differ, the startup notice says that the bootloader changed and shows the installer command. Re-run the installer with your installation options to refresh it.

## Running the gateway

The launcher starts the gateway from the active slot with `--conditions=production` and passes it the running revision. The gateway forwards its stderr to the launcher, which keeps the last 2,500 characters for health reports.

If the gateway exits unexpectedly, the launcher restarts it after a delay that starts at one second and doubles up to one minute. The delay resets after the gateway has run for ten minutes. To stop the gateway, the launcher sends SIGTERM and sends SIGKILL after 60 seconds. The gateway logs `gateway.stop_requested` with the signal, or `disconnect` when the update channel closed, before it starts stopping.

The launcher logs `gateway.exited` for every gateway exit, planned or not, with `pid`, `code`, `signal`, `planned` (whether the launcher asked it to stop), `uptimeMs`, `stopMs` (time from the stop request to the exit, for a planned stop), `killed` (whether SIGKILL was needed), and a readable `reason`. A planned exit with `killed: true` and no `gateway.stopped` line means the gateway did not finish stopping within 60 seconds.

## Update checks

The launcher checks for updates at boot and then every 60 minutes. Set `update.checkMinutes` in `tsugimori.json` or send `/update interval <minutes>` to change the interval; the minimum is 5 minutes. A changed interval applies without restarting.

The installer passes `--branch` to the bootloader when you install a branch other than `main` with `--version`. A tag or commit installed with `--version` keeps following `main`, so the next check can propose the head of `main`.

Each check fetches the configured branch from the remote into `app/repo.git` and compares its head with the running revision. The result is one of:

| Result            | What happens                                                                                                                                                                                      |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Up to date        | Nothing to deploy. A requested check returns the running revision as the latest.                                                                                                                  |
| Previously failed | The revision has an entry in `app/failed/` and is skipped.                                                                                                                                        |
| Update available  | The launcher proposes the update to the gateway with the commit count, up to 20 commit subjects, whether `packages/storage-sqlite/drizzle` changed, and a GitHub compare link for GitHub remotes. |

The owner and operators with the `update` grant can send `/update` to check now. The reply shows the running and latest revisions, the automatic update setting, and the check interval. The agent can check with the `system.check_update` tool, which returns the result with the running revision: `checked` with the latest revision, `busy` when a check or deployment is already running, or `failed` with the error. The agent tells the chat that result itself, so the gateway sends no separate message for it. Only what the result cannot say goes to the chat as a report: a latest revision that previously failed and is skipped, an update waiting for the owner's approval, or a failure after the result was returned. Such a report replies to the message that started the agent's turn; a turn that a job wake-up, an update result, or a schedule started has no platform message, so the report goes to the same chat without replying. When the check leads to a deployment, the chat is woken with its final result; see [Waking the chats that asked](#waking-the-chats-that-asked). See the [command reference](../../docs/chat-commands.md#command-reference) for `/update` and [operators and grants](../../docs/chat-commands.md#operators-and-grants) for the `update` and `update.auto` grants.

### Checks after a merge

The gateway also checks right after a commit lands on the branch the launcher updates from, without waiting for the interval or for an agent to call `system.check_update`. The launcher's `hello` names its update source: the remote's URL (from `git remote get-url`, or the `--remote` value itself when it is a URL or path) and the branch. The gateway compares repositories as `host/path`, so the SSH and HTTPS forms of one repository match, and starts a check when:

- a runner job's delivery reached the job's base branch on that repository: the runner found the delivered commit on the base after a merged pull request (`merged`), or the job pushed straight to the base in `direct` mode; or
- the agent records a merge with `ticket.delivery` for a ticket whose project is that repository, on the project's default branch.

Merges of other repositories or branches, and older merges that `/tickets` or opening a ticket finds in git, start no check. Each commit starts at most one check. A check that comes while another check or an update runs makes the launcher run one more check after it, however many arrive. No chat asked, so the result goes out as the usual update notice and approval card and wakes no chat. A launcher that does not name its source gets no such check. The gateway logs each one as `update.merge_check`, its answer as `update.merge_check_result`, and a failed request in full as `update.merge_check_failed`.

## Approval and automatic updates

Automatic updates are off by default. The owner and operators with the `update.auto` grant can send `/update auto on` or `/update auto off`. The setting is stored in SQLite and takes effect without a restart.

With automatic updates off, the owner receives one approval card per new revision in their direct chat. The card shows the old and new revisions, commit subjects, whether the update includes database migrations, and the compare link when available. On platforms without buttons, reply `yes` or `no`. The owner and operators with `update` can approve. A card expires after 24 hours. A newer revision supersedes a pending card. A check that runs at boot and finds a new revision sends the card together with the startup notice.

With automatic updates on, the gateway records a system approval and deploys without a card. A pending manual card can be superseded by a system approval at the next check. Turning automatic updates off does not stop builds or deployments that already have approval.

A manual approval needs an owner direct chat on a platform that can push messages. Without one, no card is sent and the launcher logs `update.error` with the reason.

## Building the new revision

The launcher builds the update in the inactive slot as soon as it is proposed, including while a manual approval is pending. The build steps are:

1. Fetch the branch again, and `refs/notes/checks`, the record of trees that passed the full check (see [CONTRIBUTING.md](../../CONTRIBUTING.md#run-the-checks)). When the remote has no such ref or the notes fetch fails, the build runs the full check.
2. Check out the revision detached and run `git clean -ffdx`.
3. Run `corepack pnpm install --frozen-lockfile`. Then, when the revision's tree already passed the full check, run only `corepack pnpm -s build`; otherwise run `corepack pnpm -s check`, which ends with the build. Each command has a 30-minute limit.
4. Run the revision's own `tsugimori update-runtimes <workspace>`, which installs what its enabled plugins need at runtime, such as the Chromium builds of its Playwright release, so they are ready before the switch. It has a 30-minute limit.

The launcher logs `update.built` with the slot, the revision, `check` (`reused` or `ran`) and, when the notes fetch failed, its full error in `notesError`. Skipping the check does not change the health check after the switch. A failed `update-runtimes` does not stop the update: the launcher logs `update.runtimes_failed` with its output in `logTail`, and the gateway repeats the installs at startup and reports what is still missing.

When a build fails, the launcher logs `update.build_failed` with the failing step and the end of the output. The owner receives a shortened report: the failing tests from a Node.js test run, or the last lines of output. When the failure report arrives, the gateway closes a manual approval card for that revision that is still pending. An automatically approved revision is marked as failed.

## Slot switching

After approval and a successful build, the launcher waits up to 30 minutes for the gateway to become idle. The gateway is idle when no tasks, schedule runs, incoming messages, configuration reloads, instance removals, or setup runs are in progress. Messages that arrive while the switch holds the gateway are queued and processed afterward. If the gateway does not become idle in time, the owner receives an idle timeout report. The launcher does not retry that approval until it restarts; a newer revision gets a new approval.

To switch, the launcher:

1. Writes `app/switch.json` with both slots, both revisions, the approval, the database path, and a five-minute deadline.
2. Stops the gateway.
3. Backs up SQLite to `ws/data/backups/<approval-id>/before.db` with mode `0600`.
4. Points `app/current` at the new slot and exits with status 75 so the bootloader starts the new launcher.

If the backup or the symlink change fails, the launcher removes the switch record, restarts the gateway on the current revision, and reports a deploy failure. An automatically approved revision is then marked as failed.

## Health check and rollback

The new launcher starts the gateway and gives it two minutes to report the new revision, the expected database schema, and every enabled platform and agent attached. The launcher asks for the gateway's status, waits up to five seconds for each answer, and asks again two seconds later. When the two minutes end without a healthy answer, the failure is the gateway's last answer or error; a request cut short by the end of the window does not replace it. After a healthy switch, the launcher logs `update.switched` with both revisions, clears the inactive slot's build files, and prunes update backups.

A failed health check causes a rollback:

1. The launcher stops the new gateway and copies the current database (with any WAL file) to `failed.db` next to `before.db`.
2. It restores `before.db` and marks the new revision as failed in `app/failed/<sha>`.
3. It points `app/current` back to the previous slot and hands over to the previous launcher.
4. The previous launcher starts the previous revision and reports the rollback with the health failure and the end of the gateway's log.

If the previous revision is also unhealthy, the owner receives a report that the rollback did not recover. Checks skip revisions marked as failed. Delete the file under `app/failed/` to retry a revision.

## Startup hold

A gateway started by the launcher holds incoming messages, schedule runs, startup notices, and updates until the launcher sends `resume`. The launcher sends it after startup recovery, and after a drain that did not switch. If the request fails, the launcher logs `update.resume_failed` and retries with doubling delays, up to six attempts, until that gateway process acknowledges or exits. The last failed attempt is logged with `gaveUp: true`.

If the gateway is still held ten minutes after it started, it releases the hold itself, logs `gateway.startup_hold_expired`, and tells the owner in a direct message that it resumed without the launcher's confirmation and that the launcher log has the cause.

## Update reports

For manual updates, the gateway replies to the original approval card with the outcome. For automatic updates, the owner receives a direct message with the revision change and commit summary after a successful switch, or with the reason for a build failure, deploy failure, idle timeout, or rollback.

### Waking the chats that asked

When an agent turn calls `system.check_update` and that check finds the revision, or calls it while an update is already being built, approved, or deployed, the launcher tells the gateway which task asked (the `watch` request). The gateway stores the task's chat, thread, and user with the update's approval in SQLite, so the list survives the switch restart and a rollback, which restores the database from the backup taken after it was stored. The launcher does not wait for the gateway's answer, so this adds no wait to the update.

When the launcher reports the attempt's final result (switched, build or check failed, rolled back, or another failure such as a deploy failure or idle timeout), the gateway wakes each of those chats once, in addition to the owner's notice, which does not change. The wake is a turn the gateway starts, like a job wake-up: it does not reply to any message, it is recorded in `trigger_decisions` with the reason `update`, and a repeated report does not wake the chat again. While the switch still holds the gateway, the wake waits for `resume`. The agent receives the result, the old and new revisions, the revision the gateway runs now, each paired runner's last reported revision, and the launcher's report with secrets removed, such as the failing tests of a build. A wake that cannot start logs `update.wake_skipped` with the reason, for example `not-allowlisted` when the chat is no longer allowed and the user is not the owner.

An update that a periodic or boot check found wakes no chat. No chat asked about that revision, so waking one would show deployment messages to a chat the update has nothing to do with; the owner receives the usual notice. A chat that calls `system.check_update` while that update is running is woken with its result. A manual approval that the owner denies or that expires has no result report, so it wakes no chat.

A chat can also leave a startup [condition wake-up](../scheduler/README.md#condition-wake-ups) before the update, with what to do once the new revision runs. The gateway records when each attempt's result arrives; when the restarted gateway finds the latest approved update without a result and the chat among its watchers, the startup wake-up waits for that result, up to 3 minutes, and goes into the same turn.

## Backups

The launcher keeps the three newest update backups, counted by directories under `ws/data/backups/` that contain `before.db`. Removal backups (`remove-*`) do not contain `before.db` and are kept separately. See [Operations](../../docs/operations.md#backups) for what to copy for a full backup.

## Logs

The launcher writes one JSON object per line to stdout. Events include `update.check`, `update.approval_requested`, `update.built`, `update.runtimes_failed`, `update.build_failed`, `update.switching`, `update.switched`, `update.rollback`, `update.rollback_failed`, `update.idle_timeout`, `update.drain_failed`, `update.resume_failed`, `update.approval_poll_failed`, `update.deploy_failed`, `update.report_failed`, `update.error`, `update.backups_pruned`, and `gateway.exited`. Events about a failure carry the full error in `reason`: the stack, every `Caused by:` error, and the members of an aggregate error. The launcher's errors come from git, builds, and the update channel, so they are not redacted. Under systemd these lines appear in the service journal together with the gateway's stderr. Only the error message crosses the update channel, so when the gateway cannot send a report it also logs `update.report_failed` with the report kind and its full error, secrets redacted, and records an `update.report_failed` trace span.

## Development

Launcher tests use `fixtures/gateway.mjs` as a fake gateway and `fixtures/runner.mjs` as a stand-in for `git` and `corepack`. The test fixture holds `Date.now` from a gateway's first status request until the gateway answers or exits, so a slow gateway start on a busy host does not use up the short test health window. The bootloader runs the launcher from `dist/main.js`, so run `corepack pnpm build` before trying the bootloader by hand.
