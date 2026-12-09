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

Cancelling a schedule that still waits for approval withdraws the request and removes the buttons from its card.

## Triggers

| Trigger    | Fields                               | Behavior                                                                                                            |
| ---------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| `once`     | `at`                                 | Runs once at `at`, which must be in the future.                                                                     |
| `interval` | `at`, `minutes` (1–525,600), `until` | Runs every `minutes`, anchored to `at`. If `at` has passed, the first run is the next aligned occurrence after now. |
| `cron`     | `expr`, `from`, `until`              | Five-field cron expression. `from` delays the start. When both are set, `from` must precede `until`.                |

`at`, `from`, and `until` are Unix milliseconds. `until` is inclusive and applies to recurring triggers. Every schedule must have a future occurrence when it is saved. A recurring schedule starts at its first occurrence after the current time. When the last occurrence has run, the schedule is done.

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

`action` is `{ "kind": "message", "text": ... }` or `{ "kind": "agent", "prompt": ..., "model"?: ... }`. `targetChatId` is a known chat on the same platform instance, including its topic suffix if applicable. `mentions` and `targets` take native platform user IDs. `id` is the six-character reference, with or without `#`, or the full schedule ID.

Outside the owner's direct chat, operators do not see destinations in other chats, and lists and cards show mention names only for users known in the chat where the text appears.

## Development

Verify schedules with a fake clock and a fake adapter. The `now` dependency replaces `Date.now`, and `tick()` runs one scheduling pass.
