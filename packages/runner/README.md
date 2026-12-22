# @tsugimori/runner

The runner executes delegated coding jobs for a Tsugimori gateway. It connects to the gateway over a WebSocket, runs
each job as a detached Claude Code session in its own git worktree, and reports progress, questions and results back.
The gateway never loads this package; the CLI loads it only for `tsugimori runner`.

## Commands

| Command                                                                                                                                         | Purpose                                                                                                                                                                       |
| ----------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tsugimori runner connect <gateway URL> <code> [--dir <dir>] [--local <workspace>] [--tools <tools>] [--git-name <name>] [--git-email <email>]` | Pair with a code from `/setup add runner`, run first-time setup, then install and start `tsugimori-runner.service` (or run in the foreground without a systemd user manager). |
| `tsugimori runner connect [--dir <dir>]`                                                                                                        | Run the runner loop with the saved state. The service uses this form.                                                                                                         |

`--dir` defaults to `~/tsugimori-runner`. `--tools` is `none`, `gh`, `glab` or `gh,glab`: the tools to install in the
image, asked on the terminal when it is missing (none without a terminal). `--git-name` and `--git-email` set the
runner's own git identity, which `/setup add runner` passes when the owner typed one. `--local` is set by the gateway's "this
host" setup path. The gateway marks
a runner local only when it paired over loopback. `install.sh` runs `runner connect --local <workspace>` without a
code: a runner without `runner.json` then gets a code from that workspace's running gateway through its control
socket (`data/run/gateway.sock`), waiting up to 2 minutes for a gateway that is still starting. When the gateway
already lists a local runner, it issues the code for the same ID if that runner is not connected (an earlier setup
stopped after its code was spent) and keeps a connected one.

Pairing steps, printed before they start (Ctrl+C cancels at any step):

1. Probe the isolation backends. When none works, stop with each backend's error and fix before the code is spent.
2. Take `--git-name` and `--git-email`, or ask for the runner's own git author name and email, with the machine's
   global git identity (`git config --global`) as the default, also without a terminal. Without one, stop before the
   code is spent; set the identity and run the same command again.
3. Take `--tools` or ask which of `gh` and `glab` to install in the image. Without an answer none is installed, and
   the step prints how to add them later.
4. Exchange the code (`POST /runner/pair`) and write `runner.json` (mode 0600). A code the gateway refuses (spent,
   expired or unknown) prints "The pairing code is invalid or has expired" with `/setup add runner` as the next step.
5. Generate the work SSH key (comment `tsugimori-runner-<random id>`) and print its public key. Add it to the
   repository as a deploy key with write access; `/runner show <id>` on the gateway shows it again later. An existing
   key is kept. When the key is missing later, `runner connect` generates a new one the same way, logs
   `runner.work_key_created` and connects; `/runner show <id>` then shows the new key to add.
   Seed `hosts/known_hosts` with GitHub's published host keys.
6. Gateway host only: find the Claude home of the gateway's `claude-sdk` agent and the host journal.
7. Build the runner image, create the missing mount sources and create the container.
8. Install `tsugimori-runner.service`.

## Install on another machine

`/setup add runner` with "another machine" sends the owner a one-use code and this command:

```sh
curl -fsSL https://raw.githubusercontent.com/tsugimori/tsugimori/main/install.sh | sh -s -- --runner <gateway URL> <code> --runner-tools <tools>
```

`--runner-tools` passes the `gh` and `glab` choice made in chat to `runner connect --tools`, and
`--runner-git-name` and `--runner-git-email`, when the owner typed an identity in chat, pass it to `--git-name` and
`--git-email`.

`install.sh --runner` installs the private Node.js runtime, rootless Podman with its packages and subordinate IDs,
and the app slots (`app/repo.git`, `app/slots/a|b`, `app/current`) under `~/tsugimori-runner` (`--dir` changes it),
then runs `runner connect` with the code; the runner's own state goes to `~/tsugimori-runner/runner`. There is no
workspace, gateway service, browser or bootloader. When pairing fails, the summary says to ask for a new code and
shows the command to run again.

## Updates

The gateway compares the runner's revision with its own in `welcome` (§16 of the design):

- A protocol outside the gateway's accepted range must update at once (close code `4426`), and new jobs wait as
  `updating` until it finished. Any other revision difference updates at once too, without waiting for running jobs:
  their agents run detached, so they keep running while the runner restarts, and the new runner process follows them
  on from `jobs/<jobId>/meta.json` and reports their output and results. New jobs keep starting while the update is
  built; once it is ready they wait as `updating` only until no job is in a runner step, such as preparing its
  worktree or starting a turn, and the runner exits with 75 then.
- On the gateway host the runner runs from the gateway's `app/current`. It exits with status 75 once that holds the
  gateway's revision, and systemd starts it again from there. The gateway's launcher does the build.
- A runner installed with `install.sh --runner` fetches the gateway's revision into `app/repo.git`, builds and checks
  it in the spare slot like the launcher (`pnpm install --frozen-lockfile`, `build`, `check`), switches
  `app/current` and exits with 75. When the new revision does not reach `welcome` within 2 minutes, it switches back;
  the old revision reports the failure to the gateway, which tells the owner. A failed revision is recorded in
  `app/failed/<sha>` and not built again.
- A runner started from a plain checkout cannot update itself. It logs `runner.update_unavailable` and keeps running
  jobs.

The service unit runs `app/current/packages/cli/dist/index.js`, so it always starts the active slot. Detached agents
keep running across the restart: on the host through `setsid` and `KillMode=process`, in a container because the
container is not part of the runner process. The container mounts `app/slots`, which holds both revisions, so a switch
between slots leaves its mounts and the container unchanged, and each turn's `mcp.json` names the helper of the
revision that starts the turn.

## Isolation

`runner.isolation` is an ordered list, default `["podman", "docker"]`. The runner uses the first backend that passes
its probe and reports it to the gateway (`/status`). `host` runs jobs directly as the runner user and is used only
when listed; there is no silent fallback.

- `podman` must run rootless; root in the container maps to the runner user.
- `docker`: with rootful Docker, root in the container is real root, so the agent has host-root-equivalent access to
  the mounted paths (`work/`, `jobs/`, shares). Files the agent writes there belong to host root, so the runner runs
  `chown` inside the container before its own git steps and cleanup and hands them back to the runner user.

One long-lived container `tsugimori-runner-<id>` serves all jobs and stops after 30 minutes without a job; its
writable layer keeps `apt` installs. The image `tsugimori-runner:<hash>` is built from `node:24-trixie` with the
Claude Code version the gateway sent (see [Claude CLI version](#claude-cli-version)), `DISABLE_AUTOUPDATER=1` and `IS_SANDBOX=1` (Claude Code refuses
`--dangerously-skip-permissions` as root outside a sandbox). Its entrypoint `tini` is PID 1: it runs
`sleep infinity`, reaps orphaned processes, such as a cancelled job's, and passes stop signals on. The `gh` and `glab` releases chosen in `tools` are
pinned in `src/image.ts`; the build downloads each archive with its release's published checksum list and stops when
the SHA-256 does not match. The hash covers the image text, so a new pin or tool choice builds a new image and
recreates the container, but only once no job's turn runs in it, because recreating it would end the turn: until
then new jobs run in the container on the old image, and the runner logs `runner.container_kept` once. Jobs with
`isolated: true` get a fresh container that is removed afterwards; it waits for its own job's turn the same way.

### Claude CLI version

A container runner's image installs the exact Claude Code version the gateway runs. The gateway sends it in
`welcome.claudeCli` and, when it changes, in `claude.cli`; the runner stores the last one in `claude-cli.json` in its
directory, so a restart keeps it before the gateway sends it again. Until a gateway sent one, the image installs
`claudeCodeVersion` from `src/image.ts`, the version the gateway's Agent SDK bundles. A version whose image exists,
such as the same one again with each reconnect, builds nothing.

A new version's image is built in the background at once, while jobs keep running on the old image, and the container
is recreated as soon as no turn runs in it (checked at each job poll), as for any new image, so a running turn is never
interrupted. Jobs with `isolated: true` start on the newest image that is built. When the build fails, jobs keep the
previous image, the runner logs `runner.image_build_failed` with the full error, reports the reason as the agent's
`cliError`, and builds again at the next new version and at the hourly agent check. After a switch it reports the agent
again, with the new `version`.

The `host` backend does not follow the gateway's version: its jobs run `claude` from the `PATH`, and the runner
reports the version that one prints.

Mounts: the home volume `tsugimori-runner-<id>-home` at `/root`; `work/`, `jobs/` and the runner code at their host
paths (git worktrees record absolute paths), for an installation its `app/slots`, read-only; `ssh/` (the work key) read-only, so the lead can fetch and push;
`hosts/` (the persistent `known_hosts`) writable, so a host the lead reaches first is recorded; `runner.share` entries
read-only. A container is recreated when its mounts change, which follows a configuration change and not an update,
also while turns run, and when its image changes, as above. On the gateway host also the Claude home
of the gateway's agent (read-write, `CLAUDE_CONFIG_DIR`), the workspace `data/` read-only with `platforms`,
`ingress`, `backups`, `.remove`, `gh` and `credentials` hidden, and the host journal read-only when readable.
Before it creates or starts the container, and when the service starts, the runner creates any missing mount source
it owns (`jobs/`, `work/`, `work/repos/`, `work/trees/`, `ssh/`, `hosts/`, and on the gateway host the Claude home
and `data/`), because Podman refuses a missing source. On a machine without a Claude agent yet, the Claude home
starts empty, as the agent itself would create it. Existing directories keep their mode, owner and content; share
paths are never created.

## Jobs

Each job is one requirement for its own lead agent (Claude Code). The appended system prompt (`src/rules.ts`) makes
it the lead: it plans, dispatches its own subagents when useful, reviews their work, rebases onto the base branch,
reruns the project's checks, delivers the work in the job's [delivery mode](../../docs/runners.md#delivery-modes)
(`pr`, `branch` or `direct`), reports progress, asks only when a decision is missing, checks before it asks or reports
what it can find out itself with the job's access (without going beyond its permissions or touching production
resources), states nothing about the owner's environment without evidence, and ends with a report. A follow-up
job (`continue`) resumes the same session on the same branch.

Before a change job's lead changes any file, it checks new or changed requirements against the code and their
opening section (see [Requirements format](../../docs/tickets.md#requirements-format)) in the same job: what cannot be
done, what is extra, which premise does not hold, which requirement does not trace back to the opening section, what
the work needs beyond the list of what it adds, whether something in the code already does what "can what exists do
it?" says it cannot, and which behavior that must not change is not listed. It asks once with everything it found,
except that it adds missing behavior that must not change itself without stopping; with nothing found it goes ahead
and says so in the report. It writes one test per behavior that must not change, and its report starts with the
opening section: whether each point of "after this ships" is done and how it was checked, or what blocked the check
and what checking it needs, and what was actually added compared with the list. Work that only continues the same requirements, and query jobs, do
not check again.

- A change job gets `work/trees/<jobId>` on its branch, created from a bare mirror under `work/repos/<host>/<path>.git`.
  A query job (read-only request) has no branch: a detached worktree at the base, or an empty directory when it names
  no repository. It commits and pushes nothing.
- The lead's `TMPDIR` is `/tmp/tsugimori-<first 8 characters of the job ID>` where the agent runs: outside the
  worktree, so a project's linters and formatters never see the caches that tools write there, and short, so Unix
  socket paths under it stay within the 108-byte limit. It is removed with the worktree.
- The mirror is fetched before each later turn, so the lead can rebase onto the current `origin/<base>`.
- Jobs that start together on one mirror update and fetch it one at a time, so they do not change its configuration at
  once; different mirrors still run in parallel. When a git command of the runner finds a lock file of the mirror, such
  as `config.lock`, already there, it retries 5 times over about 6 seconds and then fails with git's error as before.
  The runner never deletes a lock file. The one-at-a-time order holds only inside the runner process; there is no lock
  file of its own, because the lead's plain git in a worktree, which shares the mirror, would not take it. The retries
  cover the lead's locks instead.
- The agent runs detached (`setsid claude -p --output-format stream-json …`), so runner restarts and updates do not
  stop it; the runner follows `jobs/<jobId>/agent.jsonl` from a stored offset.
- Every turn passes `--settings` with Claude Code's `attribution` set to empty `commit` and `pr` text and
  `sessionUrl: false`, so the lead and its subagents add no Claude attribution (`Co-Authored-By` trailer,
  "Generated with Claude Code" line or session link) to commit messages and pull or merge request descriptions. The
  setting is passed inline, so a running job picks it up on its next turn after a runner update. The same settings add
  a `PreToolUse` hook for every tool (`matcher: "*"`, which also covers subagents' tool calls) that refuses the call
  with exit status 2 while the job's `jobs/<jobId>/pause` file exists, printing the pause reason and an instruction to
  end the turn, which Claude Code hands to the lead as the tool's error. A `PostToolUse` hook for every tool hands the
  lead its waiting supplements (see `job.supplement` below); while none waits it only runs the shell's `test` and a
  `cat` that reads its input, so a tool call starts no Node process. A `Stop` hook (`lead-hook --stop`) runs when the
  lead ends a round; see `job.supplement` below. Every hook reads its whole input, because Claude Code counts a hook
  that exits before taking it as failed (EPIPE, status 1), which would drop the pause's refusal or a supplement's
  handover.
- Every turn runs with `CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS=0`: `claude -p` waits for the lead's background
  subagents and commands without its default 10-minute ceiling, and their end notices start the lead's next round in
  the same process. The job's time limit still applies. A subagent whose task ends `killed` or `stopped` is sent as a
  `job.subagent_stopped` event with its description and reason (the CLI's `agent.err` line that names it, else the
  status and the task's summary).
- The job's MCP server `tsugimori` offers `progress`, `ask` and `delivery`. Commentary before tool calls becomes progress until
  the agent uses `progress`; at most one progress event is sent every 3 s.
- The runner follows what the lead does in its stream and keeps it in `meta.json`, so a restart continues it: when
  its last output came (any line except a running command's `tool_progress` heartbeat, using the line's own
  `timestamp` when it has one), its open tool calls, its background tasks (`background_tasks_changed`), whether the
  lead ended its round (the turn's `result`, or the `Stop` hook's `lead-stop` time after the lead's own last line,
  since the CLI holds the result back while background tasks run; a subagent's lines do not reopen the round), the
  lead's own background tasks (those without `parent_task_id`), and the round it scheduled with `ScheduleWakeup`. A background
  task shows the `input.command` of the `Bash` call that `task_started` names by `tool_use_id`, without leading
  `cd <dir> &&` steps, else its description. It also follows the lead's running subagents: a `task_started` of type
  `local_agent` starts one under its description, the lines whose `parent_tool_use_id` is the call that started it
  give its open tool calls and the last line of its latest text or tool result, and `task_notification`, a
  `task_updated` that ends it, or the lead's result for a foreground subagent's call ends it. Once a minute,
  on the resource check, it sends the gateway an `activity` message with each running job's quiet time, what runs and
  for how long, its running subagents, and a stall ID that changes with every output and every new turn. Commands and subagents' texts are redacted, then cut to
  their first 200 characters, a background task's to its first 60 and `…`. `activity` is not a job event and does not go through the outbox. See
  [Jobs without new output](../../docs/runners.md#jobs-without-new-output). The liveness check still counts every
  line, heartbeats included.
- The job's report is the result of the lead's last round. When a background task's notice or a round the lead
  scheduled itself starts another round in the same process, the earlier rounds' results stay in the report: the
  latest round first under `--- Round <n> (latest) ---`, then the earlier ones, newest first, each under
  `--- Round <n> ---`. A job with one round reports its result without a heading. The earlier results are kept in
  `meta.json`, so they survive a runner restart, and a reply to a question or a resume after a usage limit starts a
  new process whose report starts afresh. The report is cut to its first 16 KiB, so the oldest rounds go first. The
  test tail comes from the `Tests` heading of the latest round's result only; success or failure and the error
  message also follow the latest round.
- A question pauses the job (`waiting_input`) until the reply resumes the session. A usage limit pauses it
  (`waiting_quota`) and resumes the session 60 s after the reported reset. Limits can reset earlier, so the job also
  tries to resume every 15 minutes: a request the limit rejects uses no quota, the job keeps waiting without telling
  the gateway, and only a retry that gets through (an assistant reply without `error` or an `allowed`
  `rate_limit_event`) reports the job as resumed.
- `job.pause` (protocol 3) pauses a running job at its lead's next tool call: the runner writes the reason to the
  job's `pause` file and `meta.pause` and answers `done`; a job that is not running, or that this runner does not
  have, ignores it. The hook above refuses the lead's tool calls from then on, so it ends its turn. When the turn ends
  with a result, the job waits for input (`waiting_input`) with a `job.question` whose text is the reason and whose
  ID is `pause-<turn>`, unless the lead asked its own question in that turn, which is sent instead. Nothing is
  collected, pushed or cleaned up: the branch and working tree stay as they are. A turn that hit a usage limit waits
  for the reset first and keeps the pause for the turn after it; a turn that ended without a result fails as before.
  The pause survives a runner restart. The `job.reply` that answers removes the pause file and `meta.pause` before
  its turn starts, so the resumed lead runs freely; `job.cancel` ends a paused job like any other.
- `job.supplement` (protocol 4) hands the lead of an unfinished job more information without stopping it. The runner
  writes the text, after a header that tells the lead to adjust in this session, report it in one progress line and
  cover it in its report, to `jobs/<jobId>/supplements/<accepted time>-<id>.md`, records it in `meta.supplements` and
  answers `done`; a job that has ended, or that this runner does not have, is refused with `job_finished`. The lead's
  `PostToolUse` hook (`lead-hook.(ts|js)`, next to `job-mcp`) moves every waiting supplement to `supplements-taken/`
  and returns them as the tool call's `additionalContext`, so the lead reads them at the end of its next own tool call;
  a call with `agent_id` in the hook input is a subagent's and leaves them for the lead. A turn that starts (the first,
  an answer's or a resume after a usage limit) takes the waiting supplements into its prompt instead, and a turn that
  ends with a result while supplements wait starts another turn in the same session with them (its earlier rounds
  stay in the report) instead of finishing the job. Each taken supplement is appended to `supplements.jsonl`, and the
  runner reports it as a `job.supplement` event with the delay since it accepted it. The files and `meta.json`
  survive a runner restart.
- A lead that ended its round while its process waits gets supplements through its `Stop` hook. In `claude -p` the
  hook runs before the round's end takes effect, and nothing else reaches the lead while it runs. It writes the time
  to `lead-stop`, then every 500 ms takes the waiting supplements and, when there are any, exits with status 2 and
  them as its message, which Claude Code hands the lead to go on with. The runner keeps `lead-waits` in the job
  directory, refreshed every 10 s, while the lead's own background tasks run or its scheduled round is pending and no
  end notice of one of those tasks has come since the lead's last line. The hook exits 0 at once when the job is
  paused, and otherwise once `lead-waits` is gone (after 1.5 s at the start, for a task the runner has not read yet)
  or older than 30 s, so a notice or a scheduled round starts the next round within about a second, and a lead with
  nothing to wait for ends its turn 1.5 s later.
- The lead fetches and pushes itself with the runner's credentials: the work key through `GIT_SSH_COMMAND` (behind a
  proxy through the same CONNECT tunnel), and `gh` or `glab` from the image with logins or tokens from `runner.share`
  and `runner.env`, or the `gh` login the owner relayed (see [gh login](#gh-login)). A `pr` job that comes with a
  `ghToken` (the gateway host's `gh` token, on a runner with `shareHostGh` on) gets it as the lead's `GH_TOKEN`. The
  runner keeps that token in memory only and adds it to its redactor: it is left out of `meta.json`, logs, results and
  progress, dropped when the job ends, and given again by the gateway in `welcome.ghTokens` for kept jobs after a
  restart. A lead that needs `gh` logged in never runs `gh auth login` itself; its report says the runner needs a
  `gh` login. The runner fetches an HTTPS remote of the job's repository anonymously first and over SSH
  (`git@<host>:`) with the work key only when that fails, and records in the job which worked. The lead's git
  environment pushes over SSH with the work key through `url.git@<host>:.pushInsteadOf https://<host>/`, or fetches
  and pushes over SSH through `insteadOf` when fetching needed SSH. The delivery check fetches the same way. Git over SSH, for the runner and the lead, uses `StrictHostKeyChecking=accept-new` with
  `hosts/known_hosts`: the first connection to a host records its key, and a later different key fails with ssh's
  full error. GitHub's published keys are pre-seeded there. Before its
  final message it reports the pushed ref and commit, the base it rebased onto, the URL of the pull or merge request it
  opened (or, when it pushed but could not open one, `compareUrl`: the page where the owner can open it) and the full
  error of anything that failed with the `delivery` tool. The runner then fetches and checks that the remote
  branch contains the reported commit; the result carries the report, the check and the commits counted from the
  reported base (else `origin/<base>`). When the reported base is older than where the branch leaves `origin/<base>`,
  as when the lead rebased onto a newer base but reported the one it started from, they are counted from that fork
  point instead, so the newer base's commits are left out; a branch that `origin/<base>` already contains, as after a
  `direct` push, keeps the reported base. `job.diff` shows `origin/<base>...<branch>` from the mirror. When the branch is gone or no longer has the commit, such as after a pull request merge that deleted
  the branch, a commit of the job (one the base did not have when the job started) that the remote base branch has
  counts as delivered and the result marks it `merged`. Only this case adds git queries (two ancestry checks); it
  reuses the fetch the check already made.
  A missing report or a commit the remote does not have is added to the delivery error.
  After a delivery the remote has, in every delivery mode, the runner pushes the mirror's `refs/notes/checks` (the
  record of trees that passed the project's full check, which `corepack pnpm check` writes; see
  [CONTRIBUTING.md](../../CONTRIBUTING.md#run-the-checks)) to `origin`, so a merge job or the launcher's build of the
  same tree skips the check. When the remote has passes the mirror lacks, it fetches them, merges both sides with
  `git notes merge -s cat_sort_uniq` and pushes once more. A mirror without the ref, as in a project that does not
  record passes, pushes nothing. A failed push is logged as `runner.check_notes_failed` with git's full error and
  added to the delivery error; the job still counts as delivered.
- Cancel sends `TERM` to the process group, `KILL` after 15 s, and kills processes whose working directory is inside
  the worktree. Unpushed work is saved to `refs/tsugimori/salvage/<jobId>` in the mirror before the worktree is
  removed. Salvage refs and finished job directories are kept for 14 days.
- Job events wait in `outbox/<jobId>.jsonl` until the gateway acknowledges them, so none are lost across
  disconnects and restarts. Each job numbers its events 1, 2, 3, …; once all of them are acknowledged,
  `outbox/<jobId>.seq` keeps the last number, so after a restart the job continues the numbering instead of reusing
  numbers the gateway already stored and would skip as duplicates.

### Direct runs

`runner.exec` from the gateway runs one ssh command without a lead (see
[Direct commands](../../docs/runners.md#direct-commands)). `src/exec.ts` runs it through the backend's `interactive`
in the shared container (or on the host for `host`), with `runner.env`, the stored Claude secrets and the lead's
`GIT_SSH_COMMAND`. The script writes its process ID to `jobs/exec-<id>.pid` and runs
`timeout -k 2 <seconds + 2> <ssh> -o BatchMode=yes -T [-p <port>] -- <user@host> <command> < /dev/null`. At the
deadline, or when the runner stops, the runner sends `TERM` to that process where it runs (`timeout` passes it on to
ssh) and `KILL` to its local client 2 s later; `timeout` itself ends ssh 2 s after the deadline in case the runner
died. The runner keeps the first 64 KiB of each stream, counts every byte, and redacts the kept text with its
`Redactor` and then private key blocks, also one cut off at the end. At most 2 direct runs run at once, outside
`maxJobs` and outside the update's wait for running jobs; a third gets the error `exec_busy` at once. `stop` ends
each running one with the error `runner_stopping` before the socket closes.

### Commit identity

The gateway sends each change job its project's [commit identity](../../docs/runners.md#commit-identity) (`null` when
the project sets none). When the job starts, the runner reads the machine's global git identity
(`git config --global user.name` and `user.email`, as the runner's user, since a job's container cannot see it),
resolves the author and the co-author, and keeps them in `jobs/<jobId>/meta.json`. The lead gets the author as
`GIT_AUTHOR_NAME`, `GIT_AUTHOR_EMAIL`, `GIT_COMMITTER_NAME` and `GIT_COMMITTER_EMAIL`. Query jobs always use the
runner's own identity.

When the job has a co-author, the runner writes `jobs/<jobId>/hooks/`, one script per git hook name, and the lead's git
environment adds `core.hooksPath=<that directory>` to the command-line configuration (`GIT_CONFIG_COUNT`, after the
`insteadOf` rules), with `TSUGIMORI_CO_AUTHOR` (`Name <email>`) and `TSUGIMORI_BASE_REF`
(`refs/remotes/origin/<base>`). Command-line configuration beats a repository's own `core.hooksPath`, such as the
`.githooks` that a `prepare` script sets, so this works for every repository without changing it, and nothing is
written into the mirror, which can be deleted and fetched again. Git uses only one hooks directory, so every script
first does its own part and then runs the repository's hook of the same name from where git would find it without the
job's setting: the last `core.hooksPath` outside the command line, else `<common dir>/hooks`. A repository hook that
fails still fails the commit or push.

- `prepare-commit-msg`, which `--no-verify` does not skip, removes `Co-authored-by` lines with the co-author's email
  and adds the trailer once with `git interpret-trailers`. Commit, amend, merge, `merge --squash`, cherry-pick, revert
  and the default rebase backend (including squash and fixup) all run it, so a rewritten commit keeps exactly one
  trailer; other co-authors stay.
- `pre-push` refuses a push when a commit the push adds lacks the trailer. A commit counts as
  added when no remote-tracking ref of the pushed-to remote, `TSUGIMORI_BASE_REF` or the updated ref's current commit
  reaches it, so commits others already pushed, such as a release branch's hand-made and CI release commits that a
  merge of the base brings along, or the commits of a remote branch the job continues, are not checked. The message names
  those commits and the `git rebase --exec 'git commit --amend --no-edit' <base>` that adds it. Pushes to
  `refs/notes/*`, such as the record of passed checks, are not checked.
- Commits made without the hook (`git commit-tree`, `git rebase --apply`, or a push with `--no-verify`) are caught at
  the end of the job: the runner lists the job's own commits, from the base the lead reported (else `origin/<base>`)
  to the delivered commit (else `HEAD`), that lack the trailer in the delivery error, in two groups: those only on the
  job branch, which the lead can still rewrite, and those already on `origin/<base>`, where rewriting needs a force
  push. Neither these lists nor the `pre-push` message names the co-author, because the job result is stored on the
  gateway, which never keeps the machine's identity. A commit is the job's own when the job's author identity
  committed it at or after the job started (every commit, amend, rebase and cherry-pick in the job sets both), so a
  newer base's commits, such as a platform's merge commits or someone else's pushes, are not listed even when the
  reported base is older than the one the lead rebased onto. Commits that the same identity committed elsewhere while
  the job ran cannot be told apart, and commits from an earlier job that this one continues are not checked again.
- Without a co-author (`framework`, `host`, or both identities with the same email) no hooks are written and nothing
  is checked.
- A project that needs the host identity on a machine without one fails the job at the start with the code
  `commit_identity`; with no project setting the job falls back to the runner's own identity without a trailer and
  says so in the result's `notes`.

The gateway's `runner.git` message (from `/runner git`) changes `git` in `runner.json` and the identity of jobs that
start afterwards.

### Design artifacts

Jobs run with `CLAUDE_CODE_ARTIFACT=1`, because `claude -p` leaves Claude Design artifacts off by default, so the lead
has the `Artifact`, `ArtifactComments` and `ArtifactData` tools and the `/design` command. It publishes an artifact
only when the request asks for a design:

1. The design job publishes it with `/design` and reports its URL; the gateway agent stores the URL as the ticket's
   `design` artifact and sends it to the owner.
2. The owner comments on claude.ai and says when done. The gateway agent continues the job: the lead reads the
   comments and the latest version itself, revises, and publishes to the same URL. Comments are not polled.
3. When the design is final, the implementation job saves the artifact's source in the repository where its docs say
   designs live, otherwise at `docs/design/<ticket>.html`, and builds from it.

Artifacts need a claude.ai account login. With a setup token or API key the lead publishes nothing and its report says
"Artifact cannot be published: the runner is not logged in with a claude.ai account"; the runner logs
`runner.artifact_unavailable` when such a job starts. Any other failure to publish is reported with its error.

## Claude login

On the gateway host the runner follows the gateway's Claude login: for each new job it reads the gateway's
`claude-sdk` agent whose Claude home it shares (`apiKeyEnv`, `tokenEnv` and `workspaceId` in `tsugimori.json`, the
values from that agent's `credentials.json`) and passes an API key or setup token as below; with neither it keeps the
shared login file. Its own `token` or `api-key` login overrides the gateway's, `/setup login <runner> gateway`
(`login.start` with `method: 'gateway'`) deletes it again, and a browser `login` is refused with `login_shared`. It
reports the login it uses as `auth` in its agents' state and in each job's `job.accepted` event, and logs
`runner.job_login`: the source (`gateway` or `runner`), the type, the `sk-ant-xxx` prefix of a key and the workspace
ID, never the key. Elsewhere a job needs a stored setup token, API
key or `claude auth login` credentials (kept in the `/root` volume or, with `host`, the user's Claude config). When a
runner without a login connects or holds a job for it, the gateway starts a login once and sends the link or the
question to the owner's DM; `/setup login <runner> [login|token|api-key]` starts one by hand, for example after a
failed attempt.

- `login` runs `claude auth login` where jobs run, relays its link, and passes the code from the owner's reply.
- `token` and `api-key` take the value from the reply and keep it in `secrets/claude.json` (mode 0600); jobs get it
  as `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY`.
- A login ends after 10 minutes without an answer. The result, with Claude's output when it fails, goes to the DM.
  Queued jobs start when it succeeds.

A browser login also reports when it ends (`loginExpiresAt`), from the `refreshTokenExpiresAt` field of
`.credentials.json`: the runner prints only that field (`grep -o`) where jobs run, and the gateway-host runner reads the
shared file on the host. A stored token or API key reports no end. The runner sends its agents' state again
(`agents`) when it changed, checked hourly, after a relayed login and, on the gateway host, when the gateway sends
`agents.check` because its own agent login changed. The gateway shows the end in `/runner show` and
the admin console and reminds the owner before it, with `/setup login <runner>` for a runner's own login; see
[Login expiry reminders](../../docs/operations.md#login-expiry-reminders).

## gh login

A runner with `gh` installed where jobs run can log `gh` in through the owner's DM (`login.start` with
`tool: 'gh'`, from `/setup login <runner> gh`). The runner never starts one by itself, also not for a job, and a `gh`
login from `runner.share` or `runner.env` is left as it is.

- The runner runs `gh auth login --hostname github.com --git-protocol ssh --web --skip-ssh-key` in its backend, with
  the jobs' environment minus `GH_TOKEN` and `GITHUB_TOKEN`, and relays GitHub's one-time code and
  `https://github.com/login/device` (`login.prompt` with `needsCode: false`). `gh` then waits until the owner
  authorizes it and writes its login to the `/root` volume (or the user's `gh` config with `host`). The runner stops
  `gh` through a PID file, because `podman exec` and `docker exec` do not pass a signal on.
- The login ends with `login.result` (`tool: 'gh'`): ok when `gh auth status` passes afterwards, else `login_check`;
  `login_expired` when the 15-minute device code runs out; `login_cancelled` after `login.cancel`; `login_failed`
  with `gh`'s output, redacted and without the code, for any other failure. The runner logs `runner.gh_login_done` or
  `runner.gh_login_failed`.
- One `gh` login runs at a time. A new one is refused with `login_running` while any `gh auth login` runs in the
  runner's backend or an isolated job's container (found with `pgrep`), such as one a lead started; the runner then
  checks every 5 seconds until it is gone, for at most the device code's lifetime, and reports the tools.
- `login.cancel` with no `gh` login running is refused with `no_login`; `login.start` for `gh` with a method other
  than `login` with `bad_method`, and on a runner without `gh` with `no_gh`.

The runner sends the logged-in tools again (`tools`) when they changed since its `hello`: after each `gh` login ends,
after a lead's `gh auth login` it watched ends, and hourly.

`pr.find` lists a branch's pull requests in any state with the runner's own `gh` login and the jobs' environment
(`gh pr list --repo <repo> --head <branch> --state all --json url,state --limit 10`, at most 30 seconds) and answers
with `pr.found`; a failure is refused with `pr_find_failed` and `gh`'s redacted output.

## Configuration (`runner.json`)

| Key           | Default                                      | Meaning                                                                                      |
| ------------- | -------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `gateway`     | from pairing                                 | `url`, `runnerId`, `token`                                                                   |
| `git`         | from pairing                                 | The runner's own (framework) git `name` and `email`; see [Commit identity](#commit-identity) |
| `isolation`   | `["podman", "docker"]`                       | Ordered backends; add `"host"` explicitly                                                    |
| `maxJobs`     | `10`                                         | Concurrent jobs (1–50)                                                                       |
| `resources`   | `{"minDiskMiB": 2048, "minMemoryMiB": 1024}` | Jobs wait (`resources`) below these                                                          |
| `share`       | `[]`                                         | `[{path, target?}]` read-only mounts of non-rotating logins                                  |
| `env`         | `{}`                                         | `{NAME: "value"}` or `{NAME: {fromEnv: "HOST_NAME"}}` for every job; values are redacted     |
| `agent.model` | `null`                                       | Default Claude model; a job's model overrides it                                             |
| `tools`       | from pairing                                 | `gh` and `glab` to install in the image; a change rebuilds it at the next start              |

## Proxy

`HTTPS_PROXY`, `HTTP_PROXY` and `NO_PROXY` (either case) apply to pairing and the WebSocket through an HTTP `CONNECT`
tunnel; credentials in the proxy URL become `Proxy-Authorization` and are never logged. They are saved to
`proxy.env` for the service and passed into containers. Behind a proxy, git over SSH, for the runner and for the lead,
goes through the same tunnel, to `ssh.github.com:443` for GitHub (also for its HTTPS remotes). `NODE_EXTRA_CA_CERTS` is honored and mounted into containers.

## Removal

`/setup remove runner <id>` on the gateway cancels the runner's jobs and revokes its token. The runner then exits
and prints the cleanup commands:

```sh
systemctl --user disable --now tsugimori-runner
podman rm -f tsugimori-runner-<id>
podman volume rm tsugimori-runner-<id>-home
rm -r ~/tsugimori-runner
```

Also remove the work key from the repository's deploy keys.
