# Reply review

Reply review checks the agent's replies in the background and proposes guideline changes for the claims a reply could not back up. It is off unless `tsugimori.json` has a `replyReview` block. It never sends anything to the reviewed chat: its proposals reach the owner as approval cards, and the gateway problems it finds become ticket events.

The scheduler is `ReplyReviewer` in [`packages/core/src/reply-review.ts`](../packages/core/src/reply-review.ts).

## Scope

Every chat is reviewed — groups and direct chats on every platform, including other people's direct chats, and ticket work chats — except incognito and migrated chats. `inReviewScope` in `reply-review.ts` is the one place that decides it. Memory's allowlist and `/memory` setting do not apply.

## When a review runs

The gateway checks a chat when the bot sends a message there and once a minute for every chat. A review starts when all of these hold:

- The chat has been quiet for 30 minutes (no message in either direction), the same wait as [memory](memory-and-context.md).
- The chat's last completed review started at least 6 hours ago (`replyReviewGapMs`).
- There are replies the chat's review cursor has not passed yet.
- The [weekly budget](#weekly-budget), when set, is not spent.

When review first sees a chat it sets the chat's cursor to its newest message, so history from before review was on is never reviewed. Only bot messages that a turn delivered count as replies; approval cards, notices and other gateway messages are passed over. The messages one turn delivered form one reviewed reply. Each completed review moves the cursor past its replies, so a reply is reviewed once. With no new reply, the cursor moves past the other bot messages and no task starts.

One review task reads at most 20 replies and about 150,000 input tokens; more replies are split into consecutive tasks within the same check. One review runs at a time across the gateway. A failed review is retried after 30 minutes; after two failures for the same replies the cursor moves past them and the log records `review.batch_skipped`.

## What the reviewer reads

Each review is a task with purpose `review` in the reviewed chat, run as an ephemeral one-off turn of the agent `replyReview.agent` (default: the default agent) with model `replyReview.model` (default: that agent's default model). Its input, tool calls and outcomes are in the task record and trace like any task.

- **Guidance**: check every factual sentence of each reply against the turn's own evidence; runner report sentences marked as inferred, unverified or not run must keep the mark unless the turn checked them; for each gap, first find every guideline sentence on the same topic across `AGENTS.md`, `WORDING.md`, the skills and the chat's rules, and decide whether none covers the gap or one covers it (even a general sentence in a broader file) and the reply did not follow it; a covered gap never adds a list item, kind of fact, clause or example to that sentence or anywhere else: the review rewrites the sentence into a step the agent can carry out, such as what to check before sending, or, when it already is one, proposes nothing and says so in its final text, which the task record keeps; propose a new rule or skill only when none covers the topic; keep each topic in one place, deleting a sentence that repeats it in another file or replacing it with a pointer; write the rule for the error type, so proposed text carries no subject, names, numbers or dates of the case and any example is a general kind that holds across topics; write in the workspace `locale`; never quote messages, name people or describe what happened in this or any other chat or direct message, so cards, ticket events and ticket titles hold only the instruction change, an abstract error type, a gateway location and the chat name. The guidance also lists the workspace guideline files (`AGENTS.md`, `SOUL.md`, `WORDING.md`, `skills/**`, `platform-guides/*.md`, `references/**`), the chat's `rules/` and `skills/`, and the review cards still waiting for the owner: a new proposal for such a file replaces its card, so the review proposes nothing for the file when the waiting change already settles the gap and otherwise merges its change into the waiting one, never opening a second card.
- **One data block per reply**, fenced by a random `REVIEW_DATA_<hex>` marker per run and labelled as data, not instructions: the delivered text (up to 6,000 characters), the time, the trigger (a message from the owner or a member, or a job wake with the runner report), and the turn's tool calls with arguments and results. No names or user IDs are included. When record retention pruned the turn, only the text is reviewed and the block says so.
- **Evidence cap**: the trigger and tool calls of one reply are capped at 8,000 tokens (`replyReviewEvidenceTokens`), counting one token per three UTF-8 bytes. For a job wake, every runner report line or sentence with an inference, unverified or not-run mark is kept first; then the rest of the trigger and the tool calls fill the cap in order, each cut marked `[truncated N chars]`.

The gap and the cap are exported constants in `reply-review.ts`, not configuration.

## Tools and outcomes

The reviewer has three tools and can approve nothing itself:

| Tool               | Does                                                                                                                                                                                                                   |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `review.read`      | Reads guideline files: the workspace paths `workspace.edit` may change, and `chat:rules/…` or `chat:skills/…` of the reviewed chat.                                                                                    |
| `review.propose`   | Proposes one change to a workspace guideline file or a chat rule or skill, as whole text, exact edits or a deletion, with a one-line summary and an abstract error type. It is checked at once; one proposal per file. |
| `review.framework` | Reports a problem in the gateway itself, with an error type, a location and the replies that show it.                                                                                                                  |

After the review ends successfully, each proposal becomes an approval card in the owner's direct chat: `workspace.edit` for workspace files and `rules.write` for chat rules, whose card names the chat. A new card for the same file replaces the earlier review card. Each framework issue becomes a `reply_review` event on the tickets of the replies it names, or else on the ticket `replyReview.ticket`; see [Tickets](tickets.md). The trace of the review task records each card (`review.proposal`) and issue (`review.framework`) with its outcome. The reviewer's own text is not shown to anyone.

## Weekly budget

With `replyReview.weeklyBudgetUsd` set, review adds up the cost of the last 7 days of review runs from their `agent.usage` records before each review task starts, including each later batch of one check. A record uses the cost the agent reported (`costUsd`; the Claude connector reports it for review runs, Codex when its usage carries one) or else its tokens at the list prices in `replyReviewPrices`. When the total reaches the budget, no review starts and the check stops between batches; the replies not reviewed yet stay behind the cursor and are reviewed first once reviews resume. A `reply_review` pause event is recorded on the review ticket (one waiting event at a time, updated in place) and the log and trace record `review.paused`; reviews resume by themselves once the total falls below the budget. When a record has neither a cost nor a known price, the spend cannot be computed and reviews pause the same way with reason `price_unknown`. A batch that has started runs to its end, so the 7-day total can exceed `weeklyBudgetUsd` by up to one batch: at most 20 replies (`replyReviewBatchReplies`) or about 150,000 input tokens (`replyReviewBatchTokens`).

## Configuration

| Key                           | Default                   | Description                                                                  |
| ----------------------------- | ------------------------- | ---------------------------------------------------------------------------- |
| `replyReview`                 | none (off)                | Present turns reply review on; `{}` uses every default.                      |
| `replyReview.agent`           | the default agent         | Agent ID that runs reviews.                                                  |
| `replyReview.model`           | the agent's default model | Model for reviews.                                                           |
| `replyReview.ticket`          | none                      | Ticket that collects framework issues no reply ties to.                      |
| `replyReview.weeklyBudgetUsd` | none (no limit)           | In USD: no review starts once the last 7 days of review runs cost this much. |

Review runs' usage is recorded in `agent.usage` spans with `purpose: "review"`, so the admin console's usage views can show it apart from chat turns.
