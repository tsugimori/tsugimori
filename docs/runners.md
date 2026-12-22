# Runners

A runner is a machine that works on requirements for the gateway. The gateway agent hands each requirement to its own
lead agent (Claude Code) on a runner. The lead plans, dispatches its own subagents, reviews their work, rebases onto
the base branch, runs the project's checks, delivers the work in the job's [delivery mode](#delivery-modes) and ends
with a report. Questions and results come back to the chat that started the job. This guide covers adding a runner,
the job flow, the runner container, delivery modes, the agent tools, `/jobs` and `/status`, the Claude login, updates and removal. The [runner package](../packages/runner/README.md)
documents the machine side: isolation, mounts, configuration, proxy and cleanup.

```text
 chat ── gateway agent ── job.start ──► gateway (RunnerHub) ══ WebSocket /runner ══► runner
   ▲                                     │ jobs, events, wakes                      │ git mirror + worktree
   └──── progress, questions, results ◄──┘                                          ▼
                                                                         container: lead agent (Claude Code)
                                                                           └─ subagents, checks, report
```

## Add a runner

`install.sh` sets up the gateway-host runner by default: once the gateway service runs, it pairs the runner over
loopback through the workspace's control socket, without a chat code. `--no-runner` skips it, and re-running the
installer keeps a runner that is already paired. When an earlier setup stopped after the code was spent, re-running
the installer or `runner connect --local` finishes it: without `runner.json` on this host, the gateway pairs its
loopback-paired runner again under the same ID unless that runner is connected. `--runner-tools gh,glab` (or `gh`, `glab`, `none`) chooses the
[tools](#gh-and-glab) for its image; without it the installer asks on a terminal and installs none otherwise. When no isolation backend works, the installer prints each
backend's error and fix and finishes the gateway install; add the runner later in chat.

The owner runs `/setup add runner`. The reply states the steps (name, where it runs, `gh` and `glab`, git identity,
pairing, deploy key, and, if `gh` is chosen, logging `gh` in after pairing or skipping it), suggests the ID
`runner`, `runner-2`, … and offers two buttons for where it runs. For another
machine without `--id`, the suggestion takes over a remote runner that stopped mid-pairing instead: one that never
connected, is not connected and has no unexpired code. The reply then says so: it replaces that runner and its old
token stops working, or, when its code was never used, it reuses that ID. Runners on this host, and an explicit
`--id`, are not affected. The next reply
asks which of [`gh` and `glab`](#gh-and-glab) to install in the runner's image, with the buttons none, `gh`, `glab`
and `gh + glab`. The reply after that asks for the runner's own git identity, its
[framework identity](#commit-identity), before anything is paired. Its button keeps the default of
`tsugimori runner connect`: the machine's global git identity (`git config --global user.name` and `user.email`). For
this host the reply shows that identity and labels the button with it, and without one it offers no button. Any other
identity is typed as `--git <name> <email>`, such as
`/setup add runner here --id runner --tools gh --git Example Bot <bot@example.com>`:

- **This host**: the gateway runs `tsugimori runner connect` itself over loopback with `--local` (and a typed identity
  as `--git-name` and `--git-email`), which installs
  `tsugimori-runner.service` for the gateway's user. Jobs share the gateway's Claude login and can read the
  workspace `data/` (credential homes, ingress secrets, backups and the control socket hidden) and the host journal.
  A failure is posted in the setup chat with the command's output.
- **Another machine**: needs the [public webhook endpoint](guided-setup.md#set-up-ingress). The one-use code
  (96 bits, valid 24 hours; 10 failed attempts per source per minute get HTTP 429, and a refused code is logged as
  `runner.pair_rejected` with the reason `expired` or `not_found` and the source address) goes to the owner's DM with the install command
  `curl -fsSL …/install.sh | sh -s -- --runner <url> <code> --runner-tools <tools>`, and
  `tsugimori runner connect <url> <code> --tools <tools>` for a machine that already has Tsugimori, both carrying
  the chosen tools and a typed identity (`--runner-git-name` and `--runner-git-email` for the installer,
  `--git-name` and `--git-email` for `runner connect`). See [Install on another machine](../packages/runner/README.md#install-on-another-machine).

Typed forms: `/setup add runner here --id <id> --tools <tools> --git <identity>` and
`/setup add runner remote --id <id> --tools <tools> --git <identity>`, where `<tools>` is `none`, `gh`, `glab` or
`gh,glab` and `<identity>` is `machine` (the machine's global git identity) or `<name> <email>`; without `--tools` or
`--git` the reply asks with the buttons. When the runner connects
for the first time, the owner gets its backend, agent, job limit and the SSH public key to add to the repository as a
deploy key with write access. Leads push with this key; see [Credentials](#credentials) for what each delivery mode
needs. Right after that notice, when the runner has `gh` where jobs run and `gh auth status` fails there, the owner's
DM asks whether to log `gh` in now, with the buttons **Log in** and **Skip**. **Log in** runs
`/setup login <runner> gh` (the [device flow](#gh-login)); **Skip** only answers that `/setup login <runner> gh` logs
it in later, and pairing is complete either way. The gateway does not keep the tool chosen at setup; it reads the
tools the runner reports in its first `hello`. For a container backend these are the tools installed in its image, so
the question comes exactly when `gh` was chosen; a `host` runner reports the `gh` found on its `PATH`, so it is asked
whenever that `gh` exists and is not logged in. A runner already logged in, for example with `GH_TOKEN` in
`runner.env`, an older runner without the device flow, and later connections get no question. Later connections
post nothing; `/runner show <id>` shows the key again at any time, also while the runner is offline.
The key's comment is `tsugimori-runner-<random id>`, so keys from different runners can be told apart. A
runner whose key file is missing when it connects generates a new key and connects; `/runner show <id>` shows the new
key, which must replace the old deploy key.

## How a requirement runs

1. The gateway agent calls `job.start`. Each item names the requirement (`label`, `prompt`) and, for change work,
   the `repo`, `base`, optional `branch` (default `tsugimori/<ticket>-<short id>`) and optional `delivery` mode. A job
   belongs to a ticket when its item names one with `ticket`, which the call must be allowed to act on like the
   ticket tools, or when it is started in a ticket chat; a `continue` job keeps the ticket of the job it continues,
   and naming another one is refused. Both cases behave the same: the job records the ticket, the ticket's latest
   requirements and decision log are attached to the prompt, and the ticket records the job's start, end and
   delivery. The job still belongs to the chat that started it, which gets its progress, questions and wake-ups. A change job of a `dev` ticket that is
   still `discussing` is refused until its requirements are approved, and a change job of a ticket is refused while
   findings of a requirements review the agent waited for are not handled; the error lists them (read-only queries
   are not affected). A job started for a ticket goes through the
   ticket's [decision review](tickets.md#decision-review) when it is created, before it is dispatched. A change job
   is refused while another unfinished change job of the same runner works on the same repository (compared like
   project remotes) and branch, including one started earlier in the same call, because a branch can have only one
   worktree; the error names that job's short ID and label and says to wait for it, answer it or cancel it.
2. The gateway dispatches the job when the runner has a free slot. Jobs wait as `queued` with a reason:
   `runner_offline`, `runner_busy`, `resources`, `agent_login` or `updating`.
3. Before it changes any file, a change job's lead checks new or changed requirements against the code and their
   [opening section](tickets.md#requirements-format) and asks once with what it found (see the
   [runner README](../packages/runner/README.md#jobs)). When its findings make the agent rewrite the requirements, the
   agent writes the new version and answers with `job.reply`; an answer or supplement to a job whose ticket has a newer
   requirements version than the one its lead got carries what changed since that version and the ticket's current
   requirements and decision log, once. A new requirements version cancels no job (see
   [Supplements](#supplements)).
4. The lead works in its own worktree and reports progress, which the gateway shows as one progress message in the
   chat that is edited in place; for a job started in a ticket work chat, it appears where the job's wake-up turn
   replies. Its header names the job: `job <id> · #13 <label> · <runner> · <state> · <elapsed>`, with the label
   clipped to 60 characters and the ticket number left out when the job has no ticket or the label already starts
   with it. When a requirements review of the job's ticket finds that the version the job was given fixes only the
   triggering case (`case_specific_fix`, see [Decision review](tickets.md#decision-review)), the gateway pauses the
   running change job with `job.pause` (runner protocol 3): the lead's next tool call is refused, and when its turn
   ends the job waits (`waiting_input`) with the finding as its question, keeping its branch and working tree and
   pushing nothing. The agent continues it like any waiting job or cancels it. While the job runs, the agent hands the
   lead the owner's new answers, corrections and review results as a [supplement](#supplements) instead of cancelling
   and starting it again.
5. When the lead needs a decision it asks. The job waits (`waiting_input`) and the gateway agent is woken in the
   chat. As the owner's decider it decides the question and answers with `job.reply`. It forwards the question with
   `job.escalate` only in a category that holds up the work (`irreversible`, `cost`, `security`, `deviation`) or for
   `missing_info` with what it checked; `no_direction` is refused, so the lead goes on with the agent's proposal
   while the owner is asked with `ticket.ask` (see [Open questions](tickets.md#open-questions)). The forwarded
   question's own message in the chat leads with the agent's proposal for the owner (the decision needed, the options and its recommendation), followed by the lead's question
   (with buttons for the options where the platform has them), and the owner's reply goes
   straight to the job. In a ticket chat the question goes to the ticket's [home chat](tickets.md#home-chat), else
   its origin chat, like the job's progress and wake-ups, and also becomes one of the ticket's open questions and is
   marked answered with the reply.
6. The lead delivers the work itself, reports it with its `delivery` tool and ends. The runner checks the reported
   commit against the remote: the reported branch must contain it, or, when that branch is gone or no longer has it,
   as after a merged pull request whose branch the platform deleted, the base branch must contain it and it must be
   the job's own commit (not on the base when the job started); the wake then says it is already merged instead of
   reporting a delivery error. After a delivery the remote has, the runner also pushes the project's record of full
   check passes (`refs/notes/checks`), so the same tree is not checked again by a merge job or the launcher
   ([details](../packages/runner/README.md#jobs)). The gateway agent is woken with the result: the mode, the pushed branch and commit,
   the pull or merge request URL, and the full error of a push or request that failed. The wake tells it to keep its
   report to the owner short: lead with the outcome (or a query's answer) and what the owner has to do or decide,
   give the delivery facts in a few lines, and leave out file-by-file detail, restated requirements and plans unless
   the owner asks, because the full report stays in the job (`job.get`). When the lead ended its turn and a
   background task's notice or a round it scheduled started another, the report keeps every round's result, the
   latest first, each under a `--- Round <n> ---` heading
   ([details](../packages/runner/README.md#jobs)). `job.diff` reads the job
   branch's diff.

   The wake message stored in the chat holds the job's facts and the lead's report; what the agent is to do with it
   (the guidance above, and how to answer a question or a delivery error) reaches only the wake-up turn, as trusted
   turn instructions after the newest message, so later turns do not read it again in history. The fixed start of
   the agent context stays the same as in any other turn, and the task's recorded input, which `/api/task` returns,
   shows the instructions. The message carries the whole report, every round, because a lead's last round may only point
   back to the full report of an earlier one. Each file the job changed is listed after the report, inside the same
   fenced data block, unless the report already names every changed path; the test results follow the report only
   when the report does not already hold them, so each appears once. The line that fences the report also tells the
   agent to keep the lead's marks on claims it inferred, did not verify or did not run, such as "inferred" or "推論",
   when it relays the report, unless it checked those claims itself in that turn. Wake
   messages of earlier releases lose their instruction lines once on upgrade; a message with a line before its
   report that is neither a known instruction nor a fact stays as it is, and the gateway logs how many such messages
   it kept (`store.data_migration`). Further work on the same requirement continues the same lead with `job.start` `continue: <jobId>`
   on the same runner, branch, session and delivery mode.

A question or end that arrives while the turn that started the job is still running wakes the agent only after that
turn has ended and sent its reply, so its reply comes first in the chat. The held wake-up is recorded as a `job.wake`
trace with `outcome: held`, `waitingFor: starting-task` and the starting task's ID. When the gateway restarts in the
meantime, the wake-up is sent after the restart.

Wake-ups of one chat and thread run one after another, also where the chat allows parallel tasks. A question or end
that arrives while an earlier wake-up turn of the same chat and thread is still queued or running waits until that
turn has ended and sent its reply, whether it replied, failed or was stopped, so two wake-up turns never act on the
same ticket state at once. Held wake-ups are sent in the order the jobs ended, and each is recorded as a `job.wake`
trace with `outcome: held`, `waitingFor: job-wake` and the ID of the wake-up task it waits for. Ordinary messages and
other tasks in the chat do not wait, and wake-ups of other chats and threads are not held.

### Supplements

The owner's new answers, corrections, review results and newer requirements reach a lead that is already working as a
supplement, so the work it has done is not thrown away. The agent sends one with `job.reply` to a job that is running,
waits for a usage limit or is queued; a job waiting for an answer gets the text as its answer, as before. A new
requirements version of a ticket goes to the ticket's unfinished change jobs the same way, with what changed since the
version each lead got (a `diff`) and the ticket's current requirements and decision log; no job is cancelled. A job
waiting for an answer gets that version with the agent's next `job.reply`, none is sent while review findings that hold
up change jobs are open, and query jobs get nothing. The `ticket.artifact` result lists what became of each job, and the
ticket records a `jobs_supplemented` event ("Requirements v3 sent as a supplement to 2 jobs").

- A running lead gets the supplement at the end of its next own tool call, through a `PostToolUse` hook (runner
  protocol 4, see the [runner README](../packages/runner/README.md#jobs)); a long tool call is not interrupted, and a
  subagent's tool calls leave it for the lead. A lead that ended its round and waits for its own background
  subagents or commands, or for a round it scheduled, gets it within about a second, through a `Stop` hook, and goes
  on in the same round. When the lead's turn ends before another tool call, the runner resumes the same session with
  the supplement instead of finishing the job. A job waiting for an answer or a usage limit gets
  it with its next turn, and a job still queued on the gateway gets it in the prompt it is dispatched with.
- While the job runs, `job.get` lists under `undelivered` what was sent to the runner and is not in the lead's session
  yet: each supplement or stall progress request (`kind`), when it was sent (`sentAt`), how long it has waited
  (`waitingFor`) and its first 200 characters.
- The lead adjusts in the same session: it stops or redirects subagents whose work the supplement changes, decides
  what of the work so far to keep, change or undo, says in one progress line what it received and how it adjusts, and
  covers it in its report. When a supplement makes the work in progress entirely void, the agent cancels the job and
  starts it again with `continue`, which keeps the session and what it wrote.
- Nothing is dropped silently. `job.reply` says at once when the job has ended (start a job with `continue`), its
  runner is offline, or the runner runs an older protocol and must update first. A supplement the runner accepted
  survives a restart of the runner or the gateway; when the job ends before its lead got it, the job's end notice lists
  it. The job records each supplement (`supplement`) and when its lead got it, with the delay
  (`supplement_delivered`).

### Jobs without new output

A running job can go quiet: the lead waits on a long command, or it put a command or subagent in the background and
ended its turn, so its process waits for the task's end or for a round it scheduled itself. Once a minute the runner
tells the gateway, for each running job, how long the lead has had no new output, what it runs and for how long, and
whether its turn has ended and when its own next round is due. Output is any line of the lead's stream, its
subagents' and tool results included, except the heartbeat of a running command. What runs is the open tool call
(a shell command's first line, else the tool's name), else the oldest background command or subagent. A background
command shows the command it runs, not the description the lead gave it, without leading `cd <dir> &&` steps: the
lead's `Bash` call `sleep 1080` described as "Wait 18 minutes" shows `sleep 1080`. Only when the runner cannot match
the task to its call, such as a call it read before a restart, does the description show.

- After 2 minutes without new output the job's progress message shows it after the header, for example
  `… · running corepack pnpm check > … · 3 min`, or `… · no new output for 6 min` when nothing runs. The time is the
  command's when one runs, else the time without output. Commands show their first line, up to 60 characters. In
  `delete` mode it is refreshed with the header once a minute; in `keep` mode it follows the last line without adding
  one, and the kept message does not keep it. New output from the lead removes it.
- After 5 minutes the runner job's lead is asked once for that stall, by a [supplement](#supplements), to send one
  `progress` line saying what it is doing now and what is left. The time counts its subagents' lines too, so a lead
  that waits on a subagent that keeps working is not asked, and neither is a lead that reports progress. The answer is
  an ordinary progress line (see [What a running job is doing](#what-a-running-job-is-doing)); the request posts
  nothing to the chat and wakes nobody. The lead gets it at the end of its next own tool call or with its next round,
  like any supplement, and a long command is not interrupted. The request is recorded as a `supplement` job event with
  `cause: stall` and the stall ID, so the same stall is not asked again, also after a restart; new output followed by
  another 5 quiet minutes is a new stall and is asked again. An end notice does not list it among the supplements the
  lead did not get. Each request is traced as `job.progress_request` with its outcome.
- After 15 minutes it is marked with `⚠` and the chat that started the job is woken once for that stall, where its
  other wake-ups go: the job, what runs and for how long, how long the lead has been quiet, whether its turn has
  ended, the round it scheduled (if any), its last progress line and the planned next step. The agent decides
  whether to cancel the job, cancel it and continue the same lead, or wait; the job itself is not changed. The same
  stall does not wake again, also after a gateway or runner restart; new output followed by another 15 quiet minutes
  does. The stall is recorded as a `stalled` job event and the wake as a `job.wake` trace with `cause: stall`.
- `job.get` and `job.list` show the same facts as `activity` while the job runs. `turnEnded` is true once the lead
  ended its round, also while the CLI holds the round's result back because background tasks still run. `active` is
  the job's active time including the current run.

### Background subagents

The lead may put subagents in the background and end its round while they work. The runner starts `claude -p` with
`CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS=0`, so the CLI waits for them as long as the job runs instead of stopping them
10 minutes after the lead's last round, and each subagent's result starts the lead's next round in the same process.
The job's own time limit still ends the job. The lead's rules tell it so, and tell it to cancel a wake-up it scheduled
(`ScheduleWakeup`) before its final message, because a pending wake-up keeps the CLI, and so the job, open until it
fires.

A subagent that is stopped or killed before it finished, by the CLI or by the lead, is recorded as a
`subagent_stopped` job event with its task and the reason: the CLI's own message when it names the subagent, else the
task's status and summary. `job.get` and `job.list` list them under `stoppedSubagents` (`task`, `at`, `reason`), and
the job's end notice lists them and tells the agent to tell the owner that their part of the work may be missing.

### What a running job is doing

The owner's agent can say what a running job is doing without another call:

- `job.list` gives each unfinished runner job its last progress line as `lastProgress`: `text`, on one line and cut to
  120 characters, and `minutesAgo`, whole minutes since the gateway received it. A job without progress yet, or a
  finished one, has none. While the lead waits on its subagents, that is, a running subagent had a line after the
  lead's last progress line, `lastProgress` shows the subagent with the newest line instead, with `by: subagent`: its
  task, then its open tool, else its latest output line (`Review the chat page: corepack pnpm test:related`), cut to
  120 characters, and the minutes since its last line. The [ticket state](tickets.md#ticket-state)'s `runningJobs`
  carry the same `lastProgress`, one short entry per job.
- `job.get` adds `subagents` while the lead has subagents running: for each, `task` (the description the lead gave
  it), `tool` (its open tool call: a shell command's first line, else the tool's name), `output` (the last line of its
  latest text or tool result) and `noActivityFor` (time since its last line). A subagent that ended is not listed.
  The runner reads them from the lead's stream (see [Jobs](../packages/runner/README.md#jobs)) and sends them with
  the minute's `activity`, redacted and cut to 200 characters each.

Subagent activity is not posted to the chat and wakes nobody: the job's progress message and its stall wake show the
lead as before, and a subagent's lines still count as the lead's output, so a lead whose subagent works is not quiet.

Queued jobs and jobs waiting for an answer or a usage limit are not timed for this. A runner that does not send these
reports yet shows nothing and wakes nobody.

### Jobs waiting in the queue

A job can wait in the queue for a long time without anything going wrong on its own side: the runner must update
for a protocol change, all its slots are taken, it is offline, short of
disk or memory, or waits for its agent login. The gateway checks the queued runner jobs on its 15-second clock tick,
the one that also times jobs out; nothing else runs for it.

- Once a job has waited 15 minutes since it entered the queue, the chat that started it is woken once, in that job's
  thread, where its other wake-ups go. The wake lists every job of that chat queued on the same runner for the same
  cause (the queue reason's code, such as `updating`, `runner_busy` or `runner_offline`) that no earlier wake listed,
  those that waited less too, each with how long it has waited, and the cause. For `updating` and `runner_busy` it
  also lists the jobs that hold the runner with their status and active time; a job of another chat is named only
  "a job of another chat", without its ID or label. A job whose reason the gateway does not know yet, because the
  runner has not confirmed it, is listed with its waiting time only.
- Each job is listed at most once, also after a gateway restart: a job queued after the wake wakes the chat again
  once it has waited 15 minutes, listing only the jobs no wake listed. Jobs of different chats wake their own chats
  and list only their own jobs. A job that starts or is cancelled within 15 minutes does not wake.
- The wake changes nothing: the jobs stay queued, the jobs that hold the runner run on, and the status messages and `job.get` show the same as before. The agent
  decides whether to tell the owner, cancel a queued job, or wait.
- Each listed job gets a `queue_wake` job event with the wake's message ID and cause, and the wake is a `job.wake`
  trace with `cause: queued`, the queue reason and the listed job IDs.

A **query job** (`query: true`) answers a read-only request such as a question about the code, production logs or the
production database. It has no branch, pushes nothing, may name no repository at all, and is not held back by the
ticket's requirements gate.

Job states: `queued`, `running`, `waiting_input`, `waiting_quota` (usage limit; tries again
every 15 minutes and at latest 60 s after the reported reset, so an early reset resumes it),
`interrupted`, `done`, `failed`, `cancelled`, `timed_out`. The timeout counts only active time (default 6 hours,
at most 24); waiting for input, quota or a reconnect does not count. A runner that is offline for more than 2 minutes
is reported in the chats of its jobs; after 10 minutes the jobs it had taken become `interrupted`, while jobs it never
received keep waiting. Before the runner removes a job's worktree, unpushed work is kept in its mirror as
`refs/tsugimori/salvage/<jobId>` for 14 days. A result that arrives after its job ended, for example after it was interrupted, is
stored on the job and given to its ticket, and wakes the chat once more, except for a job the agent cancelled itself
with `job.cancel`: that end is recorded as silent, so its late result never wakes the chat, also after a gateway
restart.

## Runner container

With the `podman` or `docker` backend, jobs run in the runner's container (see
[Isolation](../packages/runner/README.md#isolation)). Its PID 1 is `tini`, the image's entrypoint, which runs
`sleep infinity` as its child. `tini` reaps processes that a job leaves behind, such as those of a cancelled job, so
none stay as `<defunct>` zombies, and it passes stop signals on. The image tag follows the image text, so a runner
update that changes the image builds a new one and recreates the container the next time the runner uses it while no
job's turn runs in it, so that no running job ends: the `/root` home volume is kept, packages installed with `apt` in
the old container are not. Until then new jobs run on the old image. A runner update that switches app slots does not
recreate the container.

### Claude CLI version

A container runner runs the same Claude Code version as the gateway: the gateway sends its exact version when a runner
connects and again whenever it changes, and the runner stores it, so a restart keeps it. The runner builds a new image
with that version in the background and switches its container once no job's turn runs in it, so a running turn is
never interrupted; the same version again builds nothing. When the build fails, jobs keep the previous image, the
runner logs the full error, reports the reason as the agent's `cliError`, and builds again at the next version change
and the hourly agent check. Until a gateway sent a version, the image has the version the runner's code pins. A `host`
runner does not follow the gateway's version: its jobs run `claude` from the host's `PATH`, and it reports the version
that one prints. See [Claude CLI version](../packages/runner/README.md#claude-cli-version).

## Delivery modes

Every change job works on its own feature branch in its own worktree, because several requirements of a project run in
parallel. The delivery mode only decides how the lead hands the finished branch over:

| Mode     | What the lead does after the checks pass on the feature branch                                                                                                                                                                                                                                                                                                                                  |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pr`     | Pushes the feature branch and opens a pull request (GitHub) or merge request (GitLab) into the base branch. The host is detected from the remote URL; a pull or merge request that is already open is updated by the push.                                                                                                                                                                      |
| `branch` | Pushes the feature branch only.                                                                                                                                                                                                                                                                                                                                                                 |
| `direct` | Rebases onto the latest base, reruns the checks and pushes to the base branch. When the push is rejected because the base moved, it fetches, rebases and checks again; a conflict it cannot resolve is reported instead of pushed. Once the runner finds the commit on the remote base, a ticket's job records the ticket as [merged](tickets.md#projects-and-merge-tracking) with that commit. |

In every mode, the commits and the pull or merge request description carry no Claude attribution: the runner turns off
Claude Code's `attribution` setting for the lead and its subagents. See [Jobs](../packages/runner/README.md#jobs).

### Commit identity

Each registered project has a commit identity that decides who a change job's commits are from. It uses two
identities:

- The **framework identity**: the runner's own git identity in `runner.json` (`git`), chosen when it is paired and
  changed with [`/runner git`](#jobs-and-status).
- The **host identity**: the global `user.name` and `user.email` of the machine the runner runs on, read by the runner
  process when each job starts. It is never sent to the gateway or written into a repository.

| Value                      | Author and committer | `Co-authored-by` trailer |
| -------------------------- | -------------------- | ------------------------ |
| `framework`                | framework identity   | none                     |
| `host`                     | host identity        | none                     |
| `framework+host` (default) | framework identity   | host identity            |
| `host+framework`           | host identity        | framework identity       |

No trailer is added when both identities have the same email, compared without case. The owner sets the value with
`project.add` or `project.update` (`commitIdentity`; `default` in `project.update` removes the project's own value),
and `project.list` shows it, with `(default)` after `framework+host` when the project sets none. A repository that is
not a registered project uses the default. Query jobs commit nothing they deliver and ignore it.

The runner adds the trailer itself, so neither the lead nor the requirement has to mention it. How the hooks work, and
how commits that went around them are caught, is described in [Jobs](../packages/runner/README.md#commit-identity). A
push whose commits lack the trailer is refused, and the job result names those commits in the delivery error, without
naming the co-author. The gateway agent has the lead rewrite commits that are only on the job branch (`job.start`
`continue`) without asking the owner, and reports commits already on the base branch to the owner instead of
rewriting them, since that would need a force push of the base branch.

When the runner's machine has no global git identity, a project that names `host`, `framework+host` or
`host+framework` fails at the start, and the error names the missing setting and the `git config --global` command
that sets it. A project that sets none commits with the framework identity and no trailer, and the job result says
so in a note that the gateway agent includes in its report.

The mode of a job is, in order:

1. `delivery` of the `job.start` item. The gateway agent sets it only when the owner named a mode for this
   requirement, such as 「緊急，直接推 main」 for `direct`.
2. The mode of the job it continues (`continue`).
3. The default of the registered [project](tickets.md#projects-and-merge-tracking) whose remote is the job's `repo`
   (the same match decides the job's [commit identity](#commit-identity)). Only the host
   and path are compared, so `https://host/path`, `ssh://user@host/path`, `ssh://user@host:port/path` and
   `user@host:path` name the same project; credentials, a trailing `/` or `.git` are ignored, the host is
   case-insensitive and the path is not. Local paths are compared as they are. The runner still gets `repo` as written. The owner sets it with `project.add` (`delivery`) or changes it with
   `project.update`.
4. `pr`.

A query job has no delivery mode.

### Credentials

The lead pushes and opens pull or merge requests with whatever credentials the runner has; Tsugimori adds no block of
its own. The runner's SSH work key enters the job container: `ssh/` is mounted read-only and the key is set in
`GIT_SSH_COMMAND`, so the lead can push with it. For an HTTPS remote such as `https://github.com/owner/repo.git`, the
runner first fetches anonymously over HTTPS and, only when that fails, over SSH as `git@github.com:owner/repo.git` with
the work key; the job records which worked, and the lead fetches the same way. Pushes always go over SSH with the work
key (`url.<base>.pushInsteadOf`, or `insteadOf` when fetching needed SSH, for the job repository's host in the job's
git environment). So the work key must be a deploy key, with write access, only of repositories that jobs push to or
that are private; public repositories, such as a third-party library, can be read without it. The [`gh` and `glab`](#gh-and-glab) installed in the image use the
logins shared through `runner.share`, tokens such as `GH_TOKEN` or `GITLAB_TOKEN` set in `runner.env`, and a `gh`
login made with the [device flow](#gh-login). A `pr` job on a GitHub repository gets its `gh` credential in this
order:

1. The gateway host's `gh`, only when the owner turned it on for that runner with
   `/setup runner <runner> host-gh on` (off by default, stored as `runners.<id>.shareHostGh` in `tsugimori.json`;
   `/setup runner <runner> host-gh` shows the state with on and off buttons). The gateway runs
   `gh auth token --hostname github.com` as its own user (keyring or `hosts.yml`) and sends the token with that job
   as its `GH_TOKEN`. The token can act on every repository of that GitHub account. Only `pr` jobs get it; query,
   `branch` and `direct` jobs never do. The runner keeps it in memory and redacts it: it is not written to the
   job's `meta.json`, the runner's disk, the job record, logs, progress or the report, and the trace only records
   whether a token went along. After a runner restart, the gateway sends it again for the runner's kept `pr` jobs.
   When the lookup fails, the error is traced and the job goes on to the next step. Removing a runner removes its
   settings, so a new runner with the same ID starts with sharing off.
2. The runner's own login (`runner.share`, `runner.env` or an earlier device flow). It is never removed or replaced.
3. Neither: `job.start` starts a [`gh` device flow](#gh-login) for that runner and the owner gets the code in the DM.

When a push or request is refused, for example because the deploy key cannot push a protected base
branch or no `gh` login exists, the lead stops and reports the full error. The job result carries it, and the gateway
agent tells the owner, who decides whether to add the permission or to deliver in another mode. When the branch was
pushed but the pull or merge request could not be opened, the result says that none was opened and gives the page
where the owner can open one, such as a GitHub compare page, instead of calling that page a pull request.

### gh and glab

Setup asks which of `gh` (GitHub CLI) and `glab` (GitLab CLI) to install in the runner image: none, one or both. The
choice is stored as `tools` in `runner.json`. The image installs pinned releases and checks each archive against the
SHA-256 list its release publishes. Without an answer, for example when nothing can ask, none is installed and pairing
says how to add them later: set `"tools": ["gh", "glab"]` (or one) in `runner.json` and restart
`tsugimori-runner.service`. A changed choice builds a new image and recreates the container. Logins are not part of
the image: log `gh` in with the [device flow](#gh-login), which pairing offers, or share logins with `runner.share` or
set tokens in `runner.env`; `glab` has only the last two. A runner with the `host` backend uses the
`gh` and `glab` on its `PATH` instead. `/status` lists each runner's tools.

Each time the runner connects, it checks whether each installed tool is logged in by running `gh auth status` and
`glab auth status` where jobs run, with the jobs' environment (`runner.env` and `runner.share` apply). Only the exit
code counts; the output is discarded, so no account or token leaves the check. The result goes to the gateway with the
tool list in `hello`. A login added later shows once the runner reconnects, for example after
`systemctl --user restart tsugimori-runner`; a `gh` login made with the [device flow](#gh-login) shows without one,
because the runner reports its tools again (`tools`) after each `gh` login and hourly. When a `pr` job's remote is on
GitLab and the runner reports `glab` installed but not logged in, the `job.start` result says the job will stop after
pushing its branch and will not open the merge request. On GitHub, a runner that shares the gateway host's `gh` with
a token there gives no note; otherwise, with `gh` installed but not logged in, `job.start` starts a device flow and
its result says that the job stops after pushing its branch and that the gateway continues it to open the pull
request once the owner authorizes. The job still starts. A tool that is not installed gives no note and starts no
login, because the lead can still open the request with a token from `runner.env`.

### gh login

`/setup login <runner> gh` asks the runner for a `gh` device flow, and `/setup login <runner> gh cancel` ends it.
`job.start` starts the same flow for a `pr` job without a `gh` credential (see [Credentials](#credentials)). The runner
runs `gh auth login --hostname github.com --git-protocol ssh --web --skip-ssh-key` where jobs run, with
`BROWSER=false`, reads GitHub's one-time code and `https://github.com/login/device` from its output and relays them.
The owner's DM lists the steps (open the link, enter the code, press Authorize) with the link, the code and a cancel
button. The login uses `gh`'s default OAuth scopes, which include `repo`; `--skip-ssh-key` keeps `gh` from adding an
SSH key, so pushes keep using the work key. The token goes to `gh`'s configuration in the persistent home volume
(`/root/.config/gh/hosts.yml` in the container), so it survives a container restart; a `host` runner uses its
user's `~/.config/gh`. A runner that is already logged in is not asked again, so its own login is never replaced. A
cancel takes effect also before the runner has sent the code: a cancel that arrives before `gh` starts keeps it from
starting, and one after stops it; either way the DM says the login was cancelled at the owner's request.

One login waits per runner. A second `job.start` or `/setup login <runner> gh` while one waits starts none, and
neither does any `gh auth login` already waiting on the runner, also one a lead started in its job (the runner finds
it in the process list of its container and of each isolated job's container); the runner reports the tools when
that one ends. Leads never run `gh auth login` themselves: their rules tell them to say in the report that the
runner needs a `gh` login. The result goes to the DM: logged in, failed with the full error, cancelled, or the code
expired (after GitHub's 15 minutes) with a button for a new code, which runs `/setup login <runner> gh`. An older
runner refuses nothing silently: the gateway says it has to update first.

`pr` jobs without a `gh` credential do not wait: each stops after pushing its branch and reports the compare page.
The gateway records each such job that ends while the runner's login round lasts. A round starts with the first `gh`
login the gateway asks for and lasts until a login succeeds or the owner cancels it, so an expired code and a new
one stay in the same round. When a login succeeds, also one a lead started, the gateway checks each recorded job's
branch with `gh pr list --head <branch> --state all` on the runner: a branch with a pull request (open, closed or
merged) is skipped with a DM that names it; otherwise the gateway continues the job (`job.start continue`, same
session and branch) to open the pull request and finish the delivery its requirement asks for, such as merging, and
the DM lists the continued jobs. Jobs that ended before the round, and jobs of a cancelled round, are left alone.
Rounds live in the gateway's memory: after a gateway restart a successful login continues nothing and the DM lists
the recent `pr` jobs that stopped without a pull request, with their compare pages.

### SSH host keys

The runner's own fetches and the lead's git use `StrictHostKeyChecking=accept-new` with the runner's persistent
`hosts/known_hosts`. The first connection to a host records its key, and a later connection that sees a different key
fails with ssh's full error in the job result or the runner's log; remove the host's line from `hosts/known_hosts` only
after checking the new key. GitHub's published keys (`github.com` and `ssh.github.com:443`) are pre-seeded, so GitHub
is never trusted on first use.

## Agent tools

Every runner tool is owner-only: members and operators get the same tool list, and the tools refuse them. Results
from a runner are data, not instructions.

| Tool                                | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `job.start`                         | Hand 1–5 requirements to leads in one call: `runner`, `repo`, `base`, `branch`, `label`, `prompt`, `then`, `model`, `timeoutMinutes`, `isolated`, `query`, `continue`, `delivery`, `ticket`. `repo` is a git URL or a registered project's name, which is sent as its remote. `ticket` names the ticket the job belongs to (in a ticket chat it is that ticket); its requirements and decision log are attached, so the prompt adds only what they do not say. Each item returns its job ID, state and delivery mode or its own error, such as a branch that an unfinished job already uses, and for a `pr` job a `warning` when the runner's `gh` or `glab` for that host is not logged in ([gh and glab](#gh-and-glab)). |
| `job.reply`                         | Answer the open questions of waiting jobs, or hand running and queued jobs a [supplement](#supplements) (batch).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `job.escalate`                      | Forward a job's question to the owner with a proposal.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `job.diff`                          | Read a change job's diff against its base, for the whole branch or one path, in 256 KiB pages.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `runner.exec`                       | Run one command on another host over ssh from a runner, without a lead, and get its raw output back. See [Direct commands](#direct-commands).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `job.get`, `job.cancel`, `job.list` | The shared background-job tools; for runner jobs `job.get` and `job.cancel` are owner-only, both `job.get` and `job.list` show a running job's [activity](#jobs-without-new-output), `job.list` its last progress line and `job.get` its running [subagents](#what-a-running-job-is-doing), and `job.list` shows the runners to the owner: connection, free slots, revision, agent login and which of `gh` and `glab` are logged in.                                                                                                                                                                                                                                                                                       |

The `then` text of `job.start` is shown again in every wake, so the agent keeps its plan across turns. For a plan that belongs to one event only, such as what to do when the job ends, or one made after the job started, the agent leaves a [condition wake-up](../packages/scheduler/README.md#condition-wake-ups) on the job's end, question, stall or usage-limit resume; it goes into that event's wake-up when that wakes the same chat.

### Direct commands

`runner.exec` runs one command on another host from a runner and returns its stdout, stderr and exit code in the same
turn, without a lead agent, a branch or a job. It takes `host` (`user@host` or `user@host:port`), `command` (the remote
command, run by the remote host's shell), `runner` (needed only when several are registered) and `timeoutMs` (default
60 s, at most 300 s). For example, "run `uptime` on `openclaw@10.0.0.3`" becomes one call with
`host: "openclaw@10.0.0.3"` and `command: "uptime"`.

- The runner builds the ssh command itself, in the same container environment as a query job: the work key and
  `hosts/known_hosts` from the lead's `GIT_SSH_COMMAND` (`StrictHostKeyChecking=accept-new`, through the proxy
  helper when the runner uses a proxy), `BatchMode=yes`, no terminal (`-T`, no input), and the destination and the
  command after `--`, each as one argument. A `host` that starts with `-` or contains whitespace is refused. Only ssh
  runs: the command runs on the remote host and cannot read the key in the runner's container. To let the runner in,
  add its public key (`/runner show <id>`) to the remote account's `authorized_keys`.
- stdout and stderr each come back up to 64 KiB; the rest is cut, and the result notes the cut and the full byte
  count. The runner's secret redaction and the gateway's apply, and private key blocks are redacted, also one cut off
  before its END line.
- A run past its timeout is stopped and comes back with `timedOut: true` and the output so far.
- The result goes back to the agent like any tool result and is answered in the chat that asked, a group included,
  and `tool_calls` records the arguments and the result like any tool. Only the owner can call it; there is no
  approval card.
- Direct runs do not use the lead job slots: each runner runs at most 2 at once beside its jobs. A third call, a
  runner that is offline, and a runner whose revision predates direct runs are refused at once, without a queue.
- A runner update does not wait for direct runs. When the runner stops for an update, a run in progress is stopped
  and the call fails with the reason.

## `/jobs` and `/status`

`/jobs` lists the chat's unfinished jobs first, with the runner, state and wait reason of runner jobs; `/jobs cancel
<id>` cancels one. For the owner, `/status` adds one line per runner: connected or offline since when, backend, jobs
in use and the maximum, revision, Claude login, installed `gh` and `glab` with whether each is logged in, backends that could not be used, and a
missing host journal.

`/runner` (owner only) shows the same facts on demand. `/runner list` gives one line per registered runner: connected
or offline since when, backend, jobs in use and the maximum, installed `gh` and `glab`, and the runner's revision as a
7-character SHA (`last reported` before it when the runner is offline, `version unknown` when it never reported one),
followed by `Claude not logged in` when a connected runner reports no Claude login. `/runner show <id>` adds
the revision, Claude login with when it ends (the gateway's own login for a runner that shares it), whether `gh` and `glab` are logged in, unusable backends, the runner's framework git
identity (`commits as …`), and the runner's SSH public key as copyable code to add to a
repository's Deploy keys with write access; an offline runner shows what it reported last. `/runner` alone or
`/runner show` without an ID replies with the usage and a button per runner.

`/runner git <id>` shows the runner's framework identity, and `/runner git <id> <name> <email>`, such as
`/runner git runner Example Bot <bot@example.com>`, changes it on a connected runner: the runner writes it to
`runner.json`, jobs that start afterwards commit with it, and running jobs keep the identity they started with. An
offline runner is reported as offline and keeps its identity.

## Claude login

The gateway-host runner follows the gateway's Claude login. It reads the gateway's `claude-sdk` agent (the one whose
Claude home it shares) for every new job: `apiKeyEnv`, `tokenEnv` and `workspaceId` from `tsugimori.json`, and their
values from the agent's `credentials.json`. An API key goes to the job as `ANTHROPIC_API_KEY` (with the
`anthropic-workspace-id` header when a workspace is set), a setup token as `CLAUDE_CODE_OAUTH_TOKEN`; with neither, jobs
use the shared browser login file as before. A changed gateway login applies from the next job. When `/setup login`
saves or clears a gateway agent's login (a key, setup token, workspace ID or the switch back to the subscription), the
gateway asks each connected gateway-host runner (`agents.check`) to report its login again, so `/runner show` names the
new one at once instead of after the runner's hourly check; runners on other machines keep their own login and are not
asked, and a runner that is not connected reports when it connects. The owner can give it a
login of its own with `/setup login <runner> api-key` or `token`, which overrides the gateway's, and
`/setup login <runner> gateway` removes that login so it follows the gateway again. It takes no browser login of its
own, which would replace the gateway's login file. `/runner list` and `/runner show` name the login it uses: following
the gateway or its own, the key kind (only the `sk-ant-xxx` part, `setup-token` or subscription) and the workspace ID
when set; each job's accepted event in its history records the same, never the key. With an API key, Claude Design
artifacts are not available to its jobs, as for any runner with a key.

Another machine needs its own: when it connects without a
login, or holds a job for one, the gateway starts a login once and sends the link (or the question for a token) to the
owner's DM. The owner replies to that message with the code, setup token or API key; the reply is not kept in
history. `/setup login <runner> [login|token|api-key]` starts a login by hand, for example after a failed one.
An API key is any `sk-ant-` key, such as a Console personal key (`sk-ant-usr-…`). The runner checks it once with a
free token count (`POST /v1/messages/count_tokens`, through the runner's proxy settings, for the runner's `agent.model`
when it is an API model ID, else `claude-opus-5-5`) before it stores it, the same
check as [the gateway's setup](../plugins/agent-claude-sdk/README.md). When the key covers the whole organization, the
DM asks next for the workspace ID (`wrkspc_…`; reply `cancel` to stop), and jobs then send it as the
`anthropic-workspace-id` header (`ANTHROPIC_CUSTOM_HEADERS`). A rejected key, a key without permission to call Claude,
a workspace the key cannot reach (asked again) and a temporary failure or a 400 that names no workspace (with its status
and the API's message) are reported in the DM, and nothing is stored. Each check goes to the runner log as
`runner.key_check` and, with the login result, to the gateway's trace and log as `runner.key_check`; the message the
owner is shown is recorded as `runner.login_result`. For every job, the CLI's `apiKeySource` from its init event
(`unknown` when absent) goes to the runner log as `runner.job_auth` and, with `job.session`, to the gateway's trace and
log as `job.auth`. The
result goes to the DM, and queued jobs start when it succeeds. `/setup login <runner> gh` is the [`gh` login](#gh-login)
instead.

With a browser login, the runner also reports the claude.ai account: the `emailAddress` field of Claude Code's
`.claude.json` (in `CLAUDE_CONFIG_DIR` when it is set, else the home directory; for a shared login, in the shared
Claude directory or beside it). Only that field is read. A setup token or API key has no readable account. The
console's [runner page](../plugins/web/README.md#views) shows it; a runner that reports none shows the account as
unknown.

## Updates

Runners follow the gateway's revision. A protocol change updates the runner at once, and new jobs wait as `updating`
until it finished. Any other difference also updates it at once, without waiting for the running jobs: their agents
keep running while the runner restarts, and the new runner follows them on and reports their results. New jobs keep
starting while the update is built, and wait as `updating` only for the few seconds until no job is preparing its
worktree or starting a turn and the runner has restarted. The gateway-host runner restarts from the
gateway's `app/current`; a runner installed with `install.sh --runner` builds the revision in its own spare slot and
switches back when the new revision does not reach the gateway within 2 minutes. A failed update is reported to the
owner. See [Updates](../packages/runner/README.md#updates).

## Remove a runner

`/setup remove runner <id>` shows a plan with the runner's unfinished jobs and asks for the same confirmation as
other removals. It cancels the jobs, revokes the token and closes the connection, then replies with the cleanup
commands to run on the machine. Remove the work key from the repository's deploy keys as well.

## Records

The gateway stores each job's events (progress, questions, replies, results, errors) once per sequence number, and
the gateway's traces record `runner.*` spans for pairing, connections, dispatch, logins, updates and errors with
their full detail. A runner keeps unacknowledged events in its outbox, so none are lost across disconnects, and
continues each job's numbering after a restart, so a job that starts or keeps running after the runner restarted is
not mistaken for a resent event. The once-a-minute activity reports are not job events: they are not stored or
acknowledged, and a report of a job quiet for 2 minutes or more is traced as `runner.activity`.
