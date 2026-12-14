# @tsugimori/scheduler

The scheduler stores reminders and agent tasks for later delivery and runs them when they are due. It provides the agent tools `schedule.create`, `schedule.list`, `schedule.update`, `schedule.pause`, and `schedule.cancel`, decides when a schedule needs approval, and handles missed runs. This page is for workspace owners who want to know how schedules behave and for contributors.

## Where it fits

`@tsugimori/core` creates one `Scheduler` per gateway and supplies its dependencies: the store, owner and operator lookups, the approval flow, delivery, and the `scheduler` settings from `tsugimori.json`. Schedules and their runs persist in SQLite through `@tsugimori/storage`. Delivery, approval cards, and the agent run for an agent task live in core; the scheduler decides what to run and when.

## Public API

| Export                                                                           | Purpose                                                                                       |
| -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `Scheduler`                                                                      | Ticks every second, fires due schedules, exposes `tools()`, `canRun()`, `busy`, and `idle()`. |
| `scheduleRef`                                                                    | Six-character reference for a schedule ID.                                                    |
| `scheduleTime`, `scheduleRecordTime`, `recurringScheduleTime`, `scheduleCadence` | Localized timing and cadence text for lists, cards, and the admin UI.                         |
| `scheduleChatName`, `scheduleMentionAudience`, `scheduleReplyStyle`              | Localized destination, audience, and reply guidance text.                                     |
| `prepareReminder`, `reminderEntities`, `containsMention`                         | Reminder text with native mentions.                                                           |

## Manage schedules from chat

Ask the agent to create or manage a schedule in the conversation where it belongs. The creator and the platform owner can manage it from that conversation. An operator with the `schedules` grant can manage existing schedules whose source and delivery are both in the granted conversation. Schedules are listed and addressed by a six-character reference such as `#3fa2c1`.

Two kinds of action are available:

- **Message**: fixed text, sent directly when due. Mentions use native platform user IDs.
- **Agent task**: instructions the agent runs when due, with an optional model. Without a model, the chat's current model is recorded. The task runs as the creator, or as the last editor of the action. Its reply is delivered like a reply to a person, mentions included; only the recipients in `mentions` go through schedule approval.

Both kinds take an optional `linkPreview`. Set to `false`, the message, or the agent task's final reply and every `send.message` of that run, goes out without link previews on platforms that show them, such as Telegram; other platforms ignore it. Only `false` is stored, so a schedule without it sends as before. An update that leaves `linkPreview` out keeps the current setting, and `true` turns previews back on. `schedule.list` marks such a schedule with "no link previews". A condition wake-up refuses `linkPreview`, because it replies as an ordinary turn of the chat.

Cancelling a schedule that still waits for approval withdraws the request and removes the buttons from its card.

## Triggers

| Trigger     | Fields                               | Behavior                                                                                                            |
| ----------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| `once`      | `at`                                 | Runs once at `at`, which must be in the future.                                                                     |
| `interval`  | `at`, `minutes` (1–525,600), `until` | Runs every `minutes`, anchored to `at`. If `at` has passed, the first run is the next aligned occurrence after now. |
| `cron`      | `expr`, `from`, `until`              | Five-field cron expression. `from` delays the start. When both are set, `from` must precede `until`.                |
| `condition` | `event`, `jobId`                     | Wakes the chat when a gateway event happens; see [Condition wake-ups](#condition-wake-ups).                         |

`at`, `from`, and `until` are Unix milliseconds. `until` is inclusive and applies to recurring triggers. Every time-based schedule must have a future occurrence when it is saved. A recurring schedule starts at its first occurrence after the current time. When the last occurrence has run, the schedule is done.

### Condition wake-ups

A `condition` trigger wakes the chat when an event the gateway already knows about happens, instead of at a time. It suits work the agent plans to do after such an event, for example to test and report a change once the update that ships it has restarted the gateway. The agent writes its to-do as the prompt of an agent action, and the wake-up hands that to-do back to it.

| Event               | Fields             | Fires                                                                                                                                                                                 |
| ------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `startup`           | —                  | Once, at the next gateway start after it was set: a manual restart, a host reboot, or an update switch.                                                                               |
| `job_ended`         | `jobId`            | Once, when the job ends. A question does not fire it.                                                                                                                                 |
| `job_question`      | `jobId`            | Once, at the job's next question.                                                                                                                                                     |
| `job_stalled`       | `jobId`            | Each time the gateway marks the runner job stalled (no output from its lead for 15 minutes), once per stall, until it ends.                                                           |
| `job_no_progress`   | `jobId`, `minutes` | Each time the runner job's lead and its subagents have had no new output for `minutes` (1–1,440, default 10), once per quiet stretch, until it ends. New output starts a new stretch. |
| `job_quota_resumed` | `jobId`            | Each time the runner job resumes after waiting for its usage limit, until it ends.                                                                                                    |

`jobId` is a job of this chat, or one linked to it through a ticket, that has not ended; a short ID is stored in full. `job_stalled`, `job_no_progress` and `job_quota_resumed` take runner jobs only, and only `job_no_progress` takes `minutes`. The gateway checks the conditions on its own events and calls no model until one holds; each occurrence runs one turn. It checks `job_no_progress` at each activity report of the runner, about once a minute, against the quiet time the runner counts over the lead and its subagents, so a lead that waits for a working subagent is not quiet. The gateway's own [progress request](../../docs/runners.md#jobs-without-new-output) to a lead quiet for 5 minutes and its stall wake-up at 15 minutes stay as they are.

A condition wake-up runs only in the chat that sets it and needs no approval, like a reminder to oneself: it takes an agent action, and `targetChatId`, `mentions`, `targets`, `needsApproval`, and a model from `scheduler.highCostModels` are refused. When it fires, it becomes a turn of that chat that continues the chat's agent session, like a job wake-up, recorded in `trigger_decisions` with the reason `condition`. The message names the condition, the time it held, the to-do, and for a job condition the job ID, its status, and when it last reported progress.

When the same event already wakes the same chat, the to-do goes into that turn instead of a second one:

- a job's end, question, or stall wake-up carries the to-dos set on that event in its chat;
- a startup wake-up of a chat that waits for the result of an approved update holds for up to 3 minutes; when the update's result wakes the chat (see [Waking the chats that asked](../launcher/README.md#waking-the-chats-that-asked)), the to-do goes into that turn. When the result does not come in time, for example because the restart cut off the update, the wake-up runs on its own. Other chats wake as soon as the gateway starts.

When that other wake-up does not run, for example when a job ends without a wake-up because the agent cancelled it, the to-do runs as its own turn. `schedule.list` and the admin API list condition wake-ups with their condition and to-do; one that fired once is listed as completed, and `schedule.cancel` cancels one before it fires. A repeating one ends when its job ends.

Cron fields are minute (0–59), hour (0–23), day of month (1–31), month (1–12), and day of week (0–7, where 0 and 7 are Sunday). Each field accepts `*`, numbers, ranges (`1-5`), steps (`*/15`, `0-30/10`), and comma-separated lists. Names such as `MON` are not accepted. When both day fields are restricted, a day matches either one.

Cron uses the schedule's time zone, including daylight saving transitions. A schedule takes the workspace `timezone` (default `Asia/Taipei`) unless the agent passes an IANA `timezone`.

## Approval

Self-delivery and untargeted one-time group delivery ordinarily proceed without approval. Other schedules can require approval for these reasons:

| Reason     | When                                                                                                                                                      |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Delivery   | The schedule mentions other people in `mentions`, in a message's text or in an agent task's instructions, delivers to other people, or recurs in a group. |
| Frequency  | An interval is shorter than `scheduler.minIntervalMinutes`, or cron occurrences are closer than that.                                                     |
| Model      | An agent task uses a model listed in `scheduler.highCostModels`.                                                                                          |
| Cross-chat | An agent task delivers to another chat, or someone other than the owner points an edit or an operator request at another chat.                            |
| Agent      | The agent flags the schedule with `needsApproval` (with an optional `reason`), or an approved agent task's instructions change.                           |

Delivery approval covers the recipients in `mentions` and the mentions in a message's fixed text. Mentions that an agent task's reply writes when it runs are delivered as in a reply to a person and do not need this approval.

Frequency, model, cross-chat, and agent reasons require the owner. A delivery-only approval goes to the recipient of a direct message or the single mentioned user in a group. Otherwise it appears as approval buttons in the same chat when the platform supports them, or goes to the owner. When the requester could approve the resulting card, the scheduler skips the card and records the requester as the approver. This covers every request from the owner, and requests from an operator with `schedules` whose card they could press in this conversation. A schedule flagged with `needsApproval` still shows a card.

Recurring approval covers future runs. It also covers edits made without operator authority when the approved delivery scope stays the same and the edit passes the resource checks (frequency, model, and the other owner-only reasons above), including for cross-chat reminders. Changing an agent task's instructions requires fresh approval. An operator's edit, including an edit to their own schedule, drops earlier approval and checks the updated schedule again.

A schedule approval request expires after 24 hours or at the schedule's next due time, whichever comes first. See [Approvals](../../docs/chat-commands.md#approvals) for who can press approval buttons, how operator grants apply to schedules, and what happens when a grant is removed.

## Limits

| Key                            | Default | Range   | Effect                                                                      |
| ------------------------------ | ------- | ------- | --------------------------------------------------------------------------- |
| `scheduler.minIntervalMinutes` | `15`    | 1–1,440 | Schedules that run more often than this need owner approval.                |
| `scheduler.maxActivePerUser`   | `20`    | 1–1,000 | Active and paused schedules each creator can have on one platform instance. |
| `scheduler.highCostModels`     | `[]`    | —       | Model IDs whose agent tasks need owner approval.                            |

Other limits from the tool schemas: message text and agent instructions are at most 10,000 characters, `mentions` holds at most 20 native user IDs, `reason` at most 300 characters, and a cron expression at most 128 characters. See [Configuration](../../docs/configuration.md#top-level-keys) for the `scheduler` section.

## Missed runs and availability

Schedules persist in SQLite and stay due while their platform is unavailable. The scheduler checks every second and runs at most two schedules at a time. A run is delayed when it starts more than two seconds late, when it was due before the gateway started, or when it was due before its platform became available.

The `missed` setting controls delayed runs:

- `"latest"` (default) delivers only the latest missed occurrence, prefixed with a note such as `[Delayed schedule, originally due <time>]`. Earlier missed occurrences are dropped.
- `"skip"` skips delayed deliveries and records them as skipped.

Each run is claimed together with the next due time before delivery, so a restart does not deliver the same occurrence twice. Runs that were still claimed when the gateway stopped are recorded as `delivery-unknown` at the next start and are not retried.

## Metered and reply-only platforms

Metered deliveries, such as LINE push messages, use the platform's quota and carry `push.metered=true` in traces. A reply-only platform cannot schedule delivery. Existing schedules fail on their next due run if the platform becomes reply-only, and the trace records `schedule.push_unavailable`.

## Agent tools

| Tool              | Arguments                                                                                                            | Effect                                                                                     |
| ----------------- | -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `schedule.create` | `action`, `trigger`, optional `targetChatId`, `mentions`, `targets`, `timezone`, `missed`, `needsApproval`, `reason` | Creates a schedule and starts any required approval.                                       |
| `schedule.list`   | none                                                                                                                 | Lists schedules created in this conversation that the caller can manage.                   |
| `schedule.update` | `id` plus the `schedule.create` fields                                                                               | Replaces the timing and action of a schedule. Fails while the schedule waits for approval. |
| `schedule.pause`  | `id`, optional `paused` (`false` resumes)                                                                            | Pauses or resumes a schedule.                                                              |
| `schedule.cancel` | `id`                                                                                                                 | Cancels a schedule, withdrawing a pending approval.                                        |

`action` is `{ "kind": "message", "text": ..., "linkPreview"?: false }` or `{ "kind": "agent", "prompt": ..., "model"?: ..., "linkPreview"?: false }`. `targetChatId` is a known chat on the same platform instance, including its topic suffix if applicable. `mentions` and `targets` take native platform user IDs. `id` is the six-character reference, with or without `#`, or the full schedule ID.

Outside the owner's direct chat, operators do not see destinations in other chats, and lists and cards show mention names only for users known in the chat where the text appears.

## Development

Verify schedules with a fake clock and a fake adapter. The `now` dependency replaces `Date.now`, and `tick()` runs one scheduling pass.
