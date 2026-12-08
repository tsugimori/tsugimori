# Tickets

Tickets give development and operations work its own record and its own agent context, independent of any chat platform. The owner keeps talking in the same topic, group, or DM and replies to a ticket message to continue that piece of work. This guide covers chat mode and dev mode, the home chat, how chat messages join tickets, how a ticket turn runs, open questions, the decision review, forwarded evidence, what members can do, the `/tickets` command, projects and merge tracking, the agent tools, and where tickets are stored.

## Terms

| Term        | Meaning                                                                                                                                                   |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ticket      | One piece of work, shown as `#N`. Numbers are global. The local record is the source of truth.                                                            |
| Kind        | `dev` for development work, `ops` for operations such as outages, configuration changes, backups, renewals.                                               |
| Origin chat | The platform conversation where the ticket was opened.                                                                                                    |
| Home chat   | The platform conversation the owner chose with `/tickets home` to discuss the ticket in.                                                                  |
| Work chat   | The ticket's own conversation on the built-in `~work` adapter, with the ticket number as its chat ID.                                                     |
| Question    | A point inside a ticket that needs an owner decision, shown as `#7-Q3`.                                                                                   |
| Artifact    | A versioned Markdown output of a ticket: requirements, design, mockup, diff, test report, deploy record...                                                |
| Event       | An entry in the ticket's append-only log: status changes, decisions, artifact versions, job starts and ends, home chat changes, decision review findings. |

## Statuses

| Status        | Meaning                                                                                                                                                                                                             |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `discussing`  | Opened, requirements under discussion.                                                                                                                                                                              |
| `todo`        | Requirements approved, or the owner said to do it.                                                                                                                                                                  |
| `in_progress` | Work has started.                                                                                                                                                                                                   |
| `done`        | Dev: deployed and self-tested in the test group with results read from the production database, or the owner confirmed the conclusion of a docs or discussion ticket. Ops: service restored and the record written. |
| `deferred`    | Paused on the owner's instruction.                                                                                                                                                                                  |
| `dropped`     | Not needed, or merged into another ticket.                                                                                                                                                                          |

The agent moves `discussing` → `todo` → `in_progress` → `done` as work progresses, in turns the owner triggered: `ticket.status` is owner-only (see [Member access](#member-access)). `deferred`, `dropped`, and reopening a `done` or `dropped` ticket (back to `discussing` or `todo`) happen only on the owner's instruction. A regression is a new ticket with a `regression_of` relation, not a reopen.

`dev` tickets need approved requirements before implementation. `ops` tickets skip that gate, but security and critical configuration changes still need the owner's explicit approval. A code fix found during ops work becomes a child `dev` ticket.

## The work chat

Each ticket has a work chat: adapter `~work`, chat ID `<N>`. It is an ordinary conversation for the gateway, so tasks, the queue, `/stop`, agent sessions, summaries, history tools, approvals, background jobs, and traces work unchanged. Its owner is the gateway owner, and the work chat has the kind of its origin chat (group or DM), so logic that depends on the chat kind behaves as in the origin chat. Every permission check for a turn or a button press that comes through a work chat uses the platform identity of the person who sent the message or pressed the button and, for chat-scoped grants, the ticket's origin chat: owners, operators, granted bots, and allowlisted users keep exactly the rights they have there, including approvals, memory, rules, schedules, and setup. The `~work` adapter has no external service of its own and no stickers, reactions, command menus, or member lists. It relays images, files, and audio to the platform it sends to, and downloads attachments of mirrored messages from the platform they came from. A ticket turn gets the platform kind, bot identity, platform guidance, buttons, button limit, rich text, and media features of the platform it replies to, while rules, skills, and agent settings come from the origin chat. The platform it replies to is the platform of the triggering message, or, for job wake-ups and schedules, the ticket's origin platform, or the owner's DM platform for a ticket without a platform origin. Each send still checks the platform it actually goes to: buttons are dropped where that platform has none, and media it cannot send, or can only queue, fail as an undelivered send.

Messages that belong to a ticket are mirrored into its work chat. A mirrored message keeps its text and metadata and has the ID `<adapter>/<chat>/<message>` of the platform message, URI-encoded per part. The work chat therefore holds the union of the ticket's messages from every chat, and the origin chat's other history stays out of the ticket's context.

Messages the agent sends in a work chat are relayed to the platform conversation of the message they reply to, or, without a reply target, to the ticket's origin chat as a reply to the message that opened the ticket. A ticket without a platform origin sends to the owner's DM on the primary platform, falling back in config order. When no chat can receive the message, the send fails instead of being dropped. The platform copy is tagged with the ticket, so replying to it continues the ticket. This includes approval cards: buttons and text replies on a relayed card decide the approval in the work chat. Private cards, such as `workspace.edit` cards with their diffs, go to the owner's DM like other [owner notices](operations.md#owner-notices): on the primary platform, or on the ticket's origin platform with `notifications.privatePlatform` set to `"origin"`, falling back in config order. They never go into the ticket thread; when the owner has no DM, the card is not sent and the request is not approved. Typing indicators and progress messages are relayed the same way.

When the owner set a [home chat](#home-chat), messages without a reply target go there instead of the origin chat.

The work adapter's ID is `~work`. Configured platform IDs have the form `<kind>-<name>` and cannot contain `~`, so no platform ID in `tsugimori.json` can take it; see [Configuration](configuration.md#platforms-and-agents).

## Home chat

The owner sends `/tickets home <number>` in the chat where they want to discuss a ticket, such as `/tickets home 7` in a project group. That chat becomes the ticket's home chat:

- The confirmation goes to the home chat as a reply to the command and is a ticket message, so replying to it continues the ticket there.
- From then on, every ticket message without a reply target goes to the home chat instead of the origin chat: the [open-questions message](#open-questions) of `ticket.ask`, job wake-ups and their replies, runner job questions forwarded with `job.escalate` and runner offline notices, and other notices and cards of turns without a platform trigger. A turn's ticket platform for buttons, rich text, and media is the home chat's platform when the turn has no platform trigger.
- The origin chat gets one short notice that names the home chat. The notice is a ticket message there, and a reply in the origin chat to any of the ticket's messages still continues the ticket as before; that turn answers in the origin chat, as a reply to the triggering message.
- The ticket becomes visible in the home chat (see [Privacy](#privacy)): replies there join it, its turns there see it, the owner's ordinary turns there get its [decision review](#decision-review) findings, and in dev mode it is listed among the chat's tickets. Choosing a home chat therefore shows the ticket to that chat's members, which is the owner's decision.

Running the command again in another chat moves the home again and notifies the origin chat again; running it in the origin chat sends no notice. The change is recorded as a `home` event. `/tickets home` is owner-only like the rest of `/tickets`. Private cards still go to the owner's DM as described in [The work chat](#the-work-chat).

## Chat mode and dev mode

Each chat has a ticket mode that the owner sets with `/dev on` or `/dev off`; `/dev` alone shows it. New chats start in chat mode. The mode is stored with the chat, like `/trigger` and `/memory`, and a ticket's work chat follows its origin chat.

| Behavior                              | Chat mode (`/dev off`, default)                                                                                                                                                                         | Dev mode (`/dev on`)                                                                                                                                                                  |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Open-ticket list in ordinary turns    | None. A member's turn lists only the status of tickets that member reported.                                                                                                                            | The open tickets visible in the chat (see [How a chat message joins a ticket](#how-a-chat-message-joins-a-ticket)).                                                                   |
| Ticket state block in ordinary turns  | None.                                                                                                                                                                                                   | In the owner's turns (see [Ticket state](#ticket-state)).                                                                                                                             |
| Filing messages into tickets          | The agent does not do it on its own. When a message looks like development or operations work, it answers and ends its reply by suggesting a ticket or `/dev on`, and acts only after the owner agrees. | The agent tags messages into the tickets they continue.                                                                                                                               |
| A member reports a problem or request | The agent asks whether to open a ticket and opens it only after the member agrees, or directly when the member explicitly asks to report it.                                                            | The agent opens a ticket or adds the report to an existing one.                                                                                                                       |
| Reply to a ticket message             | Joins that ticket and runs in its work chat.                                                                                                                                                            | A hint only: an ordinary turn whose context names the ticket, and the agent decides which tickets the message continues. A reply to the questions message still continues the ticket. |
| One message in several tickets        | No. Attaching a message that is in another ticket moves it.                                                                                                                                             | Yes. Attaching adds the message to the ticket and keeps it in its other tickets.                                                                                                      |

Both modes get the same tool list, so the agent's tools never change with the mode. The stable ticket guidance differs per mode; switching the mode therefore starts a new agent session for the chat once (the history stays), and every later turn in that mode shares the same instructions. The open-ticket list and the ticket state are per-turn blocks after the fixed start of the context, so they do not break prompt caching.

## How a chat message joins a ticket

No rule delays a turn: a message that starts a turn starts it as soon as it arrives. Messages in incognito mode or an incognito thread never join tickets.

1. **Reply to a ticket message.** In chat mode, a reply to a message that belongs to a ticket joins that ticket when it is recorded, if the ticket is visible in the reply's chat (see [Privacy](#privacy)); otherwise the reply is an ordinary message. A reply that cannot be mirrored into the work chat is logged and also gets an ordinary turn. Replying to the ticket's questions message continues the ticket in both modes (see [Open questions](#open-questions)). A reply that starts a turn runs as a task on the ticket's work chat instead of the origin chat; a reply that does not is mirrored for context only. A message in several tickets is continued in its first ticket. In dev mode any other reply to a ticket message starts an ordinary turn whose context names the tickets of the replied message as a hint.
2. **Any other message** starts an ordinary turn in its chat. In dev mode, when the chat has open tickets, the turn's context lists them with number, title, status, and last activity, this chat's tickets first; a member's turn gets a shorter list (see [Member access](#member-access)). A chat's tickets are those with a message in the chat and those opened there, such as a child split from one of its tickets that has no message yet. If the message continues one or more of them, the agent tags it with `ticket.attach_messages` for each and answers, one message per ticket that names that ticket's number; in the owner's turns it can read a ticket with `ticket.get` first. Each message the turn sends is tagged with a ticket as described in [Running a ticket turn](#running-a-ticket-turn), so a reply to it continues that ticket. A message tagged into the wrong ticket is fixed with `ticket.move`, which takes it out of all its tickets. In chat mode the agent tags messages only after the owner agreed.

## Running a ticket turn

A ticket turn sees its own session and summary, the work chat's history, and a ticket header. A member's turn gets a minimal header instead (see [Member access](#member-access)). The owner's header has two parts: trusted gateway instructions (which answered questions to record or that they wait for the owner, the IDs the latest message closed, whether to write the converged requirements, and tickets merged in), and a separate untrusted data block with the title, kind, status, project, parent, questions with their replies and answers, the plan, the latest artifact versions, children, relations, and autonomous decisions that wait for the owner. Everything that comes from chat text is in the data block, so a reply cannot pose as a gateway instruction.

A ticket turn behaves like a turn in its origin chat apart from the history: it uses that chat's agent, model, and reasoning settings, its chat rules and skills, and the platform's guidance and bot identity. Commands such as `/model` sent in the origin chat therefore also apply to its tickets. The agent uses its normal persona and workspace rules.

The reply goes to the origin chat as a reply to the triggering message, tagged with the ticket, and is recorded in the work chat as well. When a ticket message is edited on its platform, its copy in the work chat is updated and the edit reaches a running ticket turn as added context. When a ticket message is deleted, its copy is marked deleted and a turn it started is stopped. When older messages enter a ticket, through `ticket.move`, `ticket.attach_messages` of a message that was moved out before, or `ticket.merge`, the ticket's stored session and summary restart, so its next turn loads them from history. Background jobs started in a work chat record the ticket, add `job_started` and `job_finished` events, and wake the work chat when they finish; a runner job started elsewhere with `job.start` `ticket` records the ticket the same way and wakes the chat that started it. Only the owner's turns can start, list, read, or cancel jobs in a work chat.

In ordinary chat turns in dev mode the agent gets the open tickets visible in that chat, so a question such as "is that done yet" can be resolved; in chat mode it reads them with `ticket.list` and `ticket.get` when asked. Both modes get guidance on when to open a ticket (see [Chat mode and dev mode](#chat-mode-and-dev-mode)). The guidance and the tool list are the same for every sender; what a member's turn can see and do is set by its turn context and enforced by the tools. Each message the agent sends in an ordinary chat turn is tagged from the tickets the turn wrote to before the message was sent, with `ticket.open`, `ticket.attach_messages`, `ticket.status`, `ticket.ask`, `ticket.artifact`, `ticket.plan`, or `ticket.decide`:

- When the turn wrote to one ticket, every message is tagged with it.
- When the turn wrote to several tickets, a message is tagged with the one whose number it names, such as `#7` (also as part of `#7-Q2`), if it names exactly one of them. A message that names several of them, or none, stays untagged, because it cannot be attributed safely. For example, after `ticket.attach_messages` to #7 and #9, the messages "#7: fixed" and "#9 still needs a decision" are tagged with #7 and #9, and "#7 and #9 are both covered" is not tagged.

The ticket must be visible in the chat, and a message that already belongs to a ticket is not tagged again. Reading a ticket with `ticket.get` or `ticket.list` never tags a message.

`/stop` in a chat also stops queued and running turns of the tickets with messages in that chat or opened there. As a reply to a ticket message, it stops only the matching turn.

### Ticket state

The owner's ticket turns, in either mode, and the owner's ordinary turns in dev mode get a compact ticket state block after the fixed start of the context: the numbers of the open tickets by status, what waits on the owner (open and answered questions, pending approvals in work chats, autonomous decisions to review), the tickets changed since local midnight, and running background jobs of tickets with their labels. It covers only tickets visible in the chat (see [Privacy](#privacy)), lists at most 30 entries per field, and is left out when all fields are empty. Members' turns and chat mode ordinary turns never get it.

## Opening, splitting, and merging

- **Open.** The agent calls `ticket.open` and replies with the number, for example "開了 #7（討論中）". A parent must be visible in the triggering chat. The ticket belongs to the chat of the triggering message, also when that message already belongs to another ticket, for example a new ticket opened from a work chat turn. The triggering message joins the new ticket unless it is already in another one (in dev mode it joins in addition to that ticket), and the agent's reply in that turn is tagged with the new ticket. Earlier messages can join with `ticket.attach_messages`. If the owner says the ticket is not needed, it is dropped.
- **Split.** `ticket.split` creates a child ticket with the parent's kind and chat, so it is visible where the parent is. An unknown `question` number, or a question that is already decided (`accepted`, `changed`, or `deferred`), fails before anything is created, so a recorded answer is never replaced. The child's work chat starts with the summary and links to the source messages without copying them. Later messages in the parent stay in the parent. A question that grows into separate work is promoted the same way and marked deferred with a pointer to the child.
- **Merge.** `ticket.merge` moves the messages, artifacts (as new versions), open and answered questions (renumbered, with their replies), background jobs (which then wake the target's work chat), and children of one ticket into another, and copies its relations to the target. The merged ticket becomes `dropped`, so only the owner can merge. The target must be visible in the triggering chat, and the merged ticket must be visible to everyone who can see the target, so an `owner` ticket cannot be merged into a `chat` ticket. Both tickets record a `merged` event.

## Open questions

When the agent needs owner decisions, `ticket.ask` creates one question per point. A ticket has one live questions message in its chat (the [home chat](#home-chat), else the origin chat), instead of one message per question:

```text
#14 Export needs your decision

#14-Q1 CSV or JSON?
Proposal: CSV

#14-Q2 Run nightly?
Proposal: Yes

Reply to this message to answer. You can answer several at once, for example “Q1 a, Q2 ok”.
```

- **Asking again replaces the message.** When `ticket.ask` adds questions while earlier questions are still open, one new message lists every still-open question and the new ones, and the old message is deleted; where the platform cannot delete, it is edited to one line that points to the new message. The owner is notified once and one message is live. If the message cannot be delivered, the new questions are not created and the tool error says so.
- **Recorded answers are shown in place.** When an answer is recorded, by a reply, by `ticket.decide`, by a blanket answer, or by promoting a question to a child ticket, the message is edited: an answered question shows its answer after "Answered:" ("已回答：" in zh-TW), open ones stay as they are, and when none is open the last line says that all are answered. A reopened question is shown as open again. The agent therefore sends no separate acknowledgement for a recorded answer unless it has something else to say. On a platform that cannot edit messages the message stays as sent, and the `ticket.decide` result tells the agent to confirm the answer in its reply.
- **A reply to the questions message continues the ticket**, in chat mode and dev mode, and is mirrored into the work chat. The owner can answer several questions at once, such as "Q1 a, Q2 ok": the questions stay open, the ticket header tells the agent that the message replies to the questions message, and the agent maps the reply to the questions and records each answer with `ticket.decide`.
- When one question is open on the message, a reply from the owner that is a short agreement, such as "好" or "ok", closes it as `accepted`. Any other reply marks it `answered` with the reply recorded as its answer. The owner's ticket header lists it with the reply, and in a turn the owner triggered the agent records it with `ticket.decide` as `accepted` or `changed` (the reply is the default answer), or reopens it as `open` when the reply was a follow-up question.
- A reply from someone else, such as a member answering questions asked in their chat, marks every open question of the message `answered` with the reply as its answer. A member's turn is told only that their answer was recorded; the questions wait for the owner, and `/tickets waiting` lists them.
- A blanket answer from the owner that explicitly refers to the other questions, such as "其他沒意見", "剩下的都照建議", "the rest as proposed", or "no other comments", closes every open question of the ticket as `accepted`, also as a reply to the questions message. Everyday answers such as "都可以" or "沒意見" are not blanket answers. The gateway sends no message of its own: the ticket header names the closed IDs, and the agent's single reply lists them so the owner can correct them.
- A short acknowledgment that cannot be matched to one question, such as "好" with several open questions, with or without a reply to the questions message, is not applied to all of them; the agent asks which ones.
- Questions that a runner job forwards with `job.escalate` keep their own message each (see [Runner jobs](#runner-jobs)) and are not listed in the questions message.
- When no questions remain open or answered, the agent writes a new `requirements` version that contains the decisions. That version is the converged result.

## Decision review

A separate reviewer checks three ticket actions automatically: `ticket.decide`, a new `requirements` version from `ticket.artifact`, and the start of a background job of the ticket, from its work chat or a runner job that names it with `job.start` `ticket` (a runner job is reviewed when it is created as `queued`, before it is dispatched to the runner). It is one model request without tools in a fresh context, with the default agent and its main model (not the economy model). It reads only:

- the proposed action and its content: the decision text, its question answers and whether it is autonomous; the new requirements title and body; or the job label and provider;
- the ticket's decision log: its questions with proposals, statuses and answers, and its decisions, each with the text of the message it came from;
- the owner's own messages of the ticket: the message it was opened from and the messages attached or routed to it or sent in its work chat, but not members' or the agent's messages. They are listed oldest first; each is clipped to 2,000 characters, and when they exceed 12,000 characters in total the newest are kept and the record says older ones were left out;
- the owner's message this action responds to: the message that started the turn taking the action, also when the owner sent it in a chat outside the ticket. It is clipped like the other owner messages, always kept within the total, marked `actionRespondsTo`, and listed once when it is already among the ticket's owner messages. A turn started by a member, a job wake-up, or a scheduled task has none;
- the owner's recent messages in the chat where the ticket is discussed: the owner's own messages in the ticket's origin chat and [home chat](#home-chat) (the platform chats, not only the work chat), from 10 minutes before the ticket was opened until now, because in chat mode decisions are made there. They are labelled as messages that may also concern other matters, clipped and capped like the ticket's owner messages (2,000 characters each, the newest kept within 12,000 in total), and leave out the messages already listed above;
- the current requirements document, as it was before the action.

It reports four kinds of problems, each with a concrete proposed fix: extras nobody discussed, earlier decisions or promises dropped, conflicts with earlier decisions, and points that were never decided. What the owner wrote in the ticket's messages, in the message the action responds to, and in the chat where the ticket is discussed counts as discussed and decided: an action that restates it is not an extra. The reviewer reports only scope or behavior a user would notice that the owner did not ask for, a contradiction with a recorded decision or an owner message, and a real product choice left open. Engineering defaults that the requirements add are not findings: tests, documentation updates, error handling, keeping behavior consistent with existing flows, and passing the checks. Neither is a reference to a chat message the reviewer cannot see, nor the triggering message when it is about another matter handled in the same turn. A review reports at most 3 findings, the most important first. The reviewer edits nothing.

The review does not block: the action goes ahead at once, and the review runs next to it. It never posts to a chat. Its findings with their proposed fixes are recorded as a `review` event and given to the agent once, in its next turn that concerns the ticket:

- a turn of the owner on the ticket lists them in the ticket header (`decisionReviews`);
- an ordinary turn of the owner in the ticket's origin chat or [home chat](#home-chat), in chat mode and dev mode, including the wake-up of a job the owner started there, gets one block with the findings of that chat's tickets: the ticket number, the reviewed action, and per finding its type, the problem, and the proposed fix.

The turn is told to handle each finding itself: correct the requirements or the decision, add a finding to the ticket's open questions only when it is a product decision the owner must make, and not repeat the findings in the chat. The event records which turn took the findings, so no later turn lists them again; a turn that is retried lists them again. Members' turns never get them. Without findings nothing is recorded.

Every review is logged (`ticket.decision_review`) and traced in full: the action and its content, the ticket, the findings, the model, the duration, and any error. When the review fails, for example because no agent is available, the model errors, or its answer is not valid, the full error is logged and traced and recorded in a `review` event of the ticket, no chat message is sent, and the action is not affected. A review still running when the gateway stops is cancelled.

## Requirement changes

A new `requirements` version cancels the ticket's running background jobs, because they were started against the old version. The ticket records a `jobs_voided` event with the cancelled job IDs, and the tool result tells the agent to re-plan.

## Runner jobs

Implementation and project queries go to a lead agent on a [runner](runners.md) with `job.start`, one lead per requirement. In a work chat the job records the ticket; in any other chat the owner's turn names it with `ticket`, which must be a ticket the turn may act on like the ticket tools, and a `continue` job keeps the ticket of the job it continues. Either way the ticket's latest `requirements` and decision log are attached to the lead's prompt, the branch defaults to `tsugimori/<ticket>-<short id>`, and the job's start, end, review and delivery are recorded on the ticket, while its progress, questions and wake-ups go to the chat that started it. A change job of a `dev` ticket that is still `discussing` is refused until the requirements are approved; a query job (`query: true`) is not. When a lead asks a question, the agent answers it with `job.reply` if the decision log or earlier owner decisions settle it, and otherwise forwards it with `job.escalate`, which posts it in the job's chat (for a job started in the work chat, the ticket's [home chat](#home-chat), else the origin chat) and adds it to the ticket's open questions; the owner's reply goes to the job and marks the question answered. Follow-up work on the same requirement continues the same lead with `continue`.

## Autonomous decisions

`ticket.decide` logs a decision as a ticket event. With `autonomous`, the decision was made while the owner was away and waits for review: it appears under **Waiting on you** in `/tickets` and in the ticket header until the agent records the owner's acknowledgment with `acknowledge`.

## Forwarded evidence

A forwarded message and an instruction from the same sender each start a turn as soon as they arrive, in either order; Telegram sends a forward's comment before the forwarded messages. While that turn runs, later forwarded messages and instructions from the same sender join it as added context instead of starting another turn, when the agent accepts added context. This also holds when the instruction was a reply in a ticket thread and its turn runs in the ticket's work chat: a forward sent while that turn runs joins the ticket and the turn. In the other order, when an instruction replies to a ticket message while the sender's forward turn still collects context in the chat, the forwarded messages of that turn join the ticket ahead of the instruction, the forward turn stops if it has not sent anything yet, and the instruction runs as the ticket turn, with its header, question handling, and the forwards in its history. A forward turn that already replied keeps its reply. After the turn ends, the next turn sees the earlier messages in the chat history.

The agent treats forwarded messages as evidence; in a ticket turn it stores forwards that belong to the ticket with `ticket.attach_evidence`. In an ordinary turn in chat mode the agent suggests a ticket first and does the following only after the owner agrees; in dev mode it does it directly. The agent looks for an existing ticket with the same error. If it finds one, it attaches the evidence with `ticket.attach_evidence`; if that ticket is `done`, it opens a regression ticket with a `regression_of` relation. Otherwise it opens a new `ops` ticket with the evidence and replies "開了 #9（ops），在查".

Evidence is stored as an `evidence` artifact with each message's origin chat, original sender, and time. [`/forgot`](chat-commands.md#delete-records-with-forgot) removes a deleted message's entries from every evidence artifact. For Telegram forwards, the original sender, chat, and time come from `forward_origin`. Evidence from other chats, such as test group results, approval cards in a DM, or pasted logs, can be attached at any time with `ticket.attach_evidence`; messages from another chat use their `<adapter>/<chat>/<message>` ID and need the owner. A member's turn can attach only the member's own messages, and a regression ticket needs the owner.

## Privacy

A ticket's visibility derives from its origin chat. Tickets opened in the owner's DM, or with no platform origin, have visibility `owner`. Tickets opened in any other chat, including a group, a topic, or a member's DM, have visibility `chat`: they are visible in that chat and to the owner.

- The owner's DM sees every ticket.
- Another chat sees `chat` tickets opened in it and the tickets whose [home chat](#home-chat) it is.
- A work chat sees its own ticket, `owner` tickets when its ticket is an `owner` ticket, and `chat` tickets of its ticket's origin chat. A work chat is never treated as the owner's chat.

Ticket tools refuse tickets that are not visible in the current chat unless the requester is the owner, and a reply in a chat never joins a ticket that is not visible there. Putting messages or children into a ticket, with `ticket.open` (parent), `ticket.split`, `ticket.attach_messages`, or `ticket.move`, needs the ticket to be visible in the triggering chat, also for the owner; the owner can still read such a ticket with `ticket.get`.

A ticket's work chat can hold messages from several chats, for example when the owner adds a DM message to a group ticket or merges a ticket from another chat. Such a ticket is marked mixed, and it stays mixed after those messages are moved out or deleted, because the session, summary, and memory notes made meanwhile can still repeat them. In the work chat of a mixed ticket, a turn that a member causes, whether by a message or a schedule, sees only the messages that came from that member's chat, in its history and in `history.*` results. Message IDs from other chats are not found by `attachment.get`, by sending an attachment with `send.file`, `send.image`, or `send.audio`, or by reactions, and the member's messages never join a running turn of another scope, such as the owner's. The turn does not load the work chat's memory notes, and `memory.view` returns only the sender's own entries and global notes. It does not resume or save the ticket's session or summary. A work chat whose messages have always come from one chat resumes its session and summary normally.

Everything written into a `chat` ticket counts as published to its origin chat, wherever the turn that writes it runs: artifacts such as requirements and notes, status notes, plan items, questions, and proposals. Questions are sent there, and the owner's turns in that chat see and can repeat all of it. A turn that works on a `chat` ticket from another chat, such as the owner's DM, is told so in its turn context: its ticket header in the work chat, or the ticket list, where such tickets are marked `otherChat`. It is told not to copy private details from that chat into the ticket unless the owner wants them shown in the origin chat.

## Member access

Members are everyone except the owner, including operators and bots. Every sender gets the same tool list and the same stable guidance, so the start of the agent context stays identical; the ticket tools check the sender themselves and refuse what a member may not do with an owner-only error in the workspace locale. These rules hold the same in a group, in a topic, in a ticket thread, and in a member's own DM.

A member can:

- **Report a problem or request.** The agent opens a ticket with `ticket.open`, or adds the report to an existing ticket with `ticket.attach_messages` or `ticket.attach_evidence`. In chat mode it first asks the member whether to open a ticket and opens it only after they agree, unless the member explicitly asked to report it. A member's turn can only name the member's own messages from the chat they write in; other people's messages, the bot's messages, and messages from other chats are refused. `ticket.open` with `parent` or `regressionOf` is owner-only.
- **See the status of tickets they reported.** A ticket counts as reported by a member when it holds one of the member's messages from that chat. A member's ordinary turn lists the status of the tickets the member reported, including closed ones. In dev mode it also lists the chat's open tickets by number and title only, so a report can go into an existing ticket instead of a duplicate.
- **Answer questions asked in their chat.** A reply to the questions message is recorded as the answer of its open questions (see [Open questions](#open-questions)).

A member's turn in a ticket thread gets a minimal ticket context: the ticket's number, title, and status, the open questions sent to the member's chat, and which questions the triggering message answered. It gets no requirements, decisions, notes, proposals, plan, other people's answers or evidence, linked tickets, jobs, or history of the ticket record.

Everything else is owner-only: `ticket.get`, `ticket.list`, `ticket.status`, `ticket.split`, `ticket.merge`, `ticket.move`, `ticket.ask`, `ticket.artifact`, `ticket.plan`, `ticket.decide`, `ticket.delivery`, the `project.*` tools, and starting, listing, reading, or cancelling background jobs in a ticket thread. `/tickets` and `/dev` are owner-only as well. When a member asks for any of it, the agent tells them politely that it needs the owner.

## Cross-ticket views

`/tickets` (owner only) shows the first three views; name one to show only that view. `/tickets home <number>` sets a ticket's [home chat](#home-chat).

| Command              | View                                                                                                                                                                                                                                                         |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `/tickets remaining` | Open tickets grouped by status, with kind, project, and the latest recorded merge or deploy.                                                                                                                                                                 |
| `/tickets waiting`   | What waits on the owner: open and answered questions, pending approvals in work chats, and unreviewed autonomous decisions.                                                                                                                                  |
| `/tickets today`     | Ticket events since local midnight in the configured time zone, worded in the gateway locale.                                                                                                                                                                |
| `/tickets stale`     | `discussing`, `todo`, and `in_progress` tickets without activity for `tickets.staleDays` days (default 7, see [Configuration](configuration.md#tickets)), oldest first, with the last activity. `deferred` tickets are paused on purpose and are not listed. |

Activity is any ticket event or a message joining the ticket. The views list only tickets visible in the chat where the command runs. The agent answers the same questions with `ticket.list` and `ticket.get`.

## Projects and merge tracking

A ticket's `project` names a registered project: a name, the repository remote, its default branch, and the default [delivery mode](runners.md#delivery-modes) of its runner jobs (`pr`, `branch`, or `direct`; `pr` when not set). The owner registers projects through the agent with `project.add`, which reads the remote with `git ls-remote` and refuses a remote or branch it cannot read. Remotes are `https://` URLs without credentials, `ssh://` or `user@host:path` addresses, or local paths. Private GitHub repositories over `https://` use the `gh` login of the gateway host: when `gh` is on the `PATH`, every git call to `https://github.com` uses `gh auth git-credential` as its credential helper, so run `gh auth login` once as the service user. Without `gh`, a failed read of a `https://github.com` remote says that `gh` is missing, and the full git error is logged. SSH remotes use the host's SSH keys. Git never waits for input: `GIT_TERMINAL_PROMPT=0` turns off credential prompts, SSH runs with `-o BatchMode=yes` (added to `GIT_SSH_COMMAND` when the host sets one), and a git call that times out is stopped with every process it started. `project.list` lists projects, `project.update` changes a project's default delivery mode, and `project.remove` removes one that no ticket uses. `ticket.open` refuses an unregistered project and names the registered ones; a child ticket takes its parent's project.

Merges and deploys are recorded on the ticket as `delivery` events with the commit:

- **Direct deliveries record themselves.** When a ticket's runner job delivers in [`direct` mode](runners.md#delivery-modes) and the runner finds the reported commit on the remote base branch, the gateway records it as merged with that commit, the base branch and the job ID (`source: job`). This also holds for a result that arrives after the job ended.
- **Jobs record the rest.** When a job the agent started merges or deploys a ticket's commits otherwise, the agent records it with `ticket.delivery` when the job ends. Deploys outside jobs are recorded the same way, at self-test or when the owner says so. There is no polling of deployed versions.
- **Listing and opening find the rest.** Commits for a ticket carry a `Ticket: #N` trailer. The gap check runs only when `/tickets` or `/tickets remaining` lists the remaining tickets, when `ticket.open` opens a ticket with a project, and on the first turn of a ticket's work chat. It asks each project's remote for its default branch head with `git ls-remote`. Only when the head moved since the last check does it fetch the branch into `data/projects/<name>.git` and read the commits between the previous head and the new one (the whole branch on the first check, or when the previous head is no longer in the copy). Each commit with a `Ticket: #N` trailer is recorded as merged on ticket `#N` once, and only when `#N` belongs to that project. The merge event carries the commit time and does not count as ticket activity, so old trailers found on a first check do not change `/tickets stale`. There is no throttle and no scheduled scan. `/tickets` waits for the check; `ticket.open` and a ticket turn start at once and check in the background. `/tickets stale`, `ticket.list`, and `ticket.get` never run git and show what was recorded so far. A failed check is logged in full as `ticket.reconcile_failed`, named in the `/tickets` output, and runs again on the next trigger.

A recorded merge or deploy does not change the ticket status; the agent still moves it to `done` as described in [Statuses](#statuses).

Before projects were registered, `project` was free text. At the first start after the update, each distinct value is converted once: a value that names the gateway's own repository (the repository name of its `origin` remote, case-insensitive) becomes a registered project with that remote and its default branch (credentials in an `https://` origin URL are removed before the remote is stored or logged), and every other value is cleared and logged in full as `ticket.project_cleared` with the ticket numbers. When the gateway's remote cannot be read, the conversion is logged as `ticket.project_migration_failed` and runs again at the next start.

## Agent tools

Tools marked with a batch form accept one item as top-level fields or several in `items` (up to 20). Top-level fields outside `items` apply to every item that does not set them. A batch call returns `{ results }` in item order. Tickets are named by number, such as `7` or `"#7"`; in a work chat the ticket can be omitted. Message IDs are the IDs shown in the current conversation, or `<adapter>/<chat>/<message>` IDs for messages in other chats.

| Tool                     | Batch | Does                                                                                                                                          |
| ------------------------ | ----- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `ticket.open`            | yes   | Opens a ticket (`kind`, `title`, a registered `project`, `fromMessage`, `parent`, `regressionOf`, `evidence`).                                |
| `ticket.split`           | yes   | Creates a child ticket from `parent`, `title`, `summary`, and `sourceMessageIds`; `question` promotes an open question.                       |
| `ticket.merge`           | yes   | Merges `from` into `into` (owner only).                                                                                                       |
| `ticket.move`            | yes   | Moves `messageIds` to the ticket `to`, or out of tickets with `"none"`.                                                                       |
| `ticket.status`          | yes   | Sets `status` with an optional `note`.                                                                                                        |
| `ticket.list`            | no    | Lists visible tickets by `statuses` (open by default), `project`, and `kind`.                                                                 |
| `ticket.get`             | list  | Returns one `ticket`, or several with `tickets`, with questions, plan, latest artifacts, children, relations, jobs, events.                   |
| `ticket.attach_messages` | yes   | Adds messages to a ticket. In dev mode a message keeps its other tickets; in chat mode it moves.                                              |
| `ticket.attach_evidence` | yes   | Stores messages as a new `evidence` artifact version and adds them to the ticket.                                                             |
| `ticket.ask`             | list  | Creates `questions` (text and proposal) and lists every open question in one questions message.                                               |
| `ticket.artifact`        | yes   | Writes a new version of an artifact (`kind`, `title`, Markdown `body`, `approved`).                                                           |
| `ticket.plan`            | list  | Replaces the ordered plan with `items` (text and status `pending`, `doing`, `done`, or `skipped`).                                            |
| `ticket.decide`          | yes   | Logs a decision; `autonomous`, `acknowledge`, and `questions` answers (`accepted`, `changed` with `answer`, `deferred`, or `open` to reopen). |
| `ticket.delivery`        | yes   | Records that `commit` was `merged` or `deployed`, with an optional `note`; the same stage and commit is recorded once.                        |
| `project.add`            | yes   | Registers a project (`name`, `remote`, `branch`, which defaults to the remote's HEAD branch, and `delivery`, which defaults to `pr`).         |
| `project.list`           | no    | Lists registered projects with their default delivery mode.                                                                                   |
| `project.update`         | no    | Changes a project's default `delivery` mode.                                                                                                  |
| `project.remove`         | no    | Removes a project that no ticket uses.                                                                                                        |

In turns that a member caused, only `ticket.open` (without `parent` or `regressionOf`), `ticket.attach_messages`, and `ticket.attach_evidence` work, with the member's own messages; every other ticket and project tool refuses (see [Member access](#member-access)).

## Storage

Tickets live in the SQLite database with the rest of the chat history.

| Table              | Holds                                                                                                                                                                                                      |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tickets`          | Number, kind, title, status, parent, project, origin adapter, chat and message, home adapter and chat, visibility, and created, updated, and closed times.                                                 |
| `ticket_relations` | `(from_id, to_id, kind)` with kind `blocks`, `regression_of`, or `release`. Parent and child use `tickets.parent_id`.                                                                                      |
| `ticket_events`    | The append-only event log, with `needs_review` and `reviewed_at` for autonomous decisions and `delivered_to` for the turn that was given a decision review's findings.                                     |
| `ticket_questions` | Questions by ticket and number, with the proposal, status (`open`, `answered`, `accepted`, `changed`, `deferred`), answer, the questions message that lists the question and the message that answered it. |
| `ticket_artifacts` | Artifact versions by ticket, kind, and version. A new version never edits an old one. This stage stores Markdown bodies only.                                                                              |
| `ticket_plan`      | The ordered checklist.                                                                                                                                                                                     |
| `ticket_remotes`   | Links to external trackers. The table exists for later remote sync and is not used yet.                                                                                                                    |
| `projects`         | Registered projects: name, remote URL, default branch, default delivery mode, and the branch head the last merge check scanned.                                                                            |

`messages.ticket_id` marks a platform message's first ticket, the one a reply continues (indexed by ticket and by conversation). The message belongs to every ticket whose work chat holds a live copy of it, so a dev mode message in several tickets has one copy per ticket. `jobs.ticket_id` marks background jobs of a ticket, started from its work chat or naming it with `job.start` `ticket`, and `chats.dev_mode` holds the `/dev` setting.
