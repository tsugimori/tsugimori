# Chat replay

The replay harness feeds an exported chat thread through the gateway's real turn pipeline, with a real agent and model, and reports for every message which ticket it ended up in, how much context the ticket blocks added to its turn, and how long the turn took. It is a developer tool for measuring [ticket](tickets.md) routing against real usage, for example before and after a change to the ticket guidance. It is not part of the gateway build.

## What it runs

- A throwaway workspace in the system temp directory (`TMPDIR`), deleted when the run ends. It holds its own SQLite database, so the replay never touches the source workspace's data.
- The configured agent of a source workspace: its `tsugimori.json` entry, its sign-in home (`agents/<id>/home` or the configured `claudeHome`/`codexHome`), used in place rather than copied, so a token refresh in the replay updates the source agent's login instead of signing it out; agents refuse linked credential files, so the home cannot be copied with links. Session files the replay agent writes there sit under the throwaway workspace's path, and the managed runtime directory next to the workspace (linked, for pinned agent releases). The workspace guideline files `AGENTS.md`, `SOUL.md`, `WORDING.md`, `skills/`, `references/`, and `memory/global.md` are copied when present. Chat rules are not copied, because the replay chat has its own ID.
- A fake platform adapter (`replay-main`, from the core test fixtures), so nothing is sent to a real platform. Agent web search and web tools are turned off, so the only network traffic is to the model provider.
- One group chat that is allowlisted and uses trigger mode `always`, so every fed message, from the owner or a member, starts a turn as in a work group.

Messages are fed one at a time: the next message is sent after every turn of the previous one has finished. A turn that waits for an approval card would never finish, because nobody answers cards in a replay; the harness records the pending approval in `stoppedApprovals` and sends `/stop` as the owner.

## Run it

```sh
corepack pnpm replay --input thread.json --workspace /path/to/ws --owner <username> --root <id>
```

| Option                   | Meaning                                                                                                                                                                                       |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--input <file>`         | The exported thread (required).                                                                                                                                                               |
| `--workspace <dir>`      | The source workspace whose agent is used (required).                                                                                                                                          |
| `--owner <username>`     | The owner's username in the export (required). Every other non-bot sender is a member.                                                                                                        |
| `--root <id>`            | The thread root, such as the topic's first message. A reply to it counts as no reply.                                                                                                         |
| `--from`, `--to <id>`    | First and last message to replay, inclusive. Both must be in the input.                                                                                                                       |
| `--limit <n>`            | Feed at most `n` messages.                                                                                                                                                                    |
| `--agent <id>`           | Agent of the source workspace. Defaults to its default agent.                                                                                                                                 |
| `--model <model>`        | Model for that agent. Defaults to the agent's configured model.                                                                                                                               |
| `--dev current\|on\|off` | Dev mode of the replay chat, applied with the `/dev` chat command before the first message. `current` (default) sends nothing; the other values fail when the checkout has no `/dev` command. |
| `--out <file>`           | JSON report path, default `replay-report.json`. The Markdown summary is written next to it with the extension `.md`.                                                                          |
| `--expected <file>`      | Labels to count misclassifications; see [Expected tickets](#expected-tickets).                                                                                                                |
| `--ticket-map <file>`    | Explicit ticket key mapping for `--expected`.                                                                                                                                                 |

Progress goes to standard error, one line per message. A failed run prints the full error with its cause chain and stack.

## Input

A JSON array of messages in thread order:

```json
[
  {
    "id": 4685,
    "from": "owner_name",
    "date": "2026-12-06T09:12:00Z",
    "replyTo": 1293,
    "text": "..."
  },
  {
    "id": 4686,
    "from": "bot:tsugimori",
    "date": "2026-12-06T09:12:30Z",
    "replyTo": 4685,
    "text": "..."
  }
]
```

`id` and `replyTo` are numbers or strings, `replyTo` may be `null`, and `from` is a username or `bot:<name>`. Bot messages are not fed; the replayed agent writes its own replies. Each fed message keeps its original ID on the fake platform, so `ticket.attach_messages` and `ticket.move` use the same IDs as the export. Replies are mapped like this:

| Original reply target                    | Replayed reply target                                                                                                                     |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| The `--root` message                     | None.                                                                                                                                     |
| A fed message                            | That message.                                                                                                                             |
| A bot message                            | The first reply of the turn that answered the last user message before it, or none if that turn sent nothing or that message was not fed. |
| A message outside the input or the range | None.                                                                                                                                     |

The original dates are kept in the report only; the replay runs in real time.

## Report

The JSON report has `run` (agent, model, dev mode, range, times), `tickets` (every ticket the replay created, with number, title, kind, status, and parent), `messages`, `totals`, the optional `comparison`, and `logs` (gateway warnings and errors in full). Each message entry has:

| Field                         | Meaning                                                                                                                                                                                                                                                                                                                |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tickets`, `ticketsAfterTurn` | The ticket the message belongs to at the end of the run and right after its own turn, read from the database. A later `ticket.move` changes the first but not the second.                                                                                                                                              |
| `tasks`                       | Each turn the message started, including one in a ticket work chat, with its status, timing, recorded error, and `ticket.*` tool calls with their arguments and results.                                                                                                                                               |
| `context`                     | `inputBytes`: the turn's new context blocks as recorded for the task, rendered as the agent receives them. `ticketBytes`: the part of that which ticket context added (the open-ticket list or the ticket header). `withoutTicketsBytes`: the same turn without those blocks. Token counts are estimated as bytes / 4. |
| `latency`                     | From the `inbound.received` trace span to the end of the first `outbound.send` span of the message's turns (`firstReplyMs`), and to the latest task finish time (`finishedMs`).                                                                                                                                        |
| `replies`                     | The replayed agent's replies to the message.                                                                                                                                                                                                                                                                           |
| `stoppedApprovals`            | Approvals the harness stopped.                                                                                                                                                                                                                                                                                         |

`totals` counts messages, turns, replies, and messages in tickets, and gives the count, sum, p50, p90, and maximum of ticket bytes, turn input bytes, and both latencies, plus the ticket share of all turn input. The Markdown summary shows the same totals, the ticket list, and one row per message with its ID, sender, a text snippet, tickets, ticket and input bytes, and latencies.

## Expected tickets

`--expected` takes labels in the form `{ "<messageId>": ["<ticket key>", ...] }`. An empty list expects no ticket; messages without a label are not compared. Ticket numbers differ between runs, so a key names a ticket in one of two ways:

1. `--ticket-map` maps the key to a ticket number of this run: `{ "<ticket key>": 3 }`. Write it from the `tickets` list of a first run.
2. Otherwise the key matches the ticket with the most similar title, if the similarity is at least 0.5. Similarity is the Dice coefficient of character bigrams after lowercasing and removing spaces and punctuation, so it works for Chinese and English titles.

A message is correct when the set of matched tickets equals its final tickets. `comparison` reports the labeled, correct, and misclassified counts, keys that matched no ticket, and every compared message; the Markdown summary marks misclassified messages with ✗.

## Code and tests

The harness lives in [`packages/core/test-support/replay.ts`](../packages/core/test-support/replay.ts), and the command in [`packages/cli/test-support/replay.ts`](../packages/cli/test-support/replay.ts), which loads the CLI's default plugins. [`packages/core/test/replay.test.ts`](../packages/core/test/replay.test.ts) tests input validation, reply mapping, aggregation, expected-ticket matching, and a full run with a fake agent; it needs no model.
