# Cross-chat posts

During a turn the agent can post one message in another chat on the same gateway for the owner, such as asking someone in a team group a question while the owner talks to it in a direct chat. When the answer matters, the replies of the people it names wake the conversation that sent the post. The two chats stay separate: nobody in either chat sees the other chat's conversation, only the post and the answers.

This guide uses these terms:

| Term       | Meaning                                                                                                                                         |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Origin     | The conversation that sent the post: a group, a direct chat, or a ticket's work chat.                                                           |
| Target     | The chat that received the post.                                                                                                                |
| Addressees | The users in the target chat the post names. They are tagged, and with `wait` their replies count as answers.                                   |
| Thread     | The post and every reply under it, at any depth, in the target chat. The agent's replies to messages in the thread also belong to it.           |
| Round      | One message the origin posts in the thread, the first post included. Replies from the target chat do not count. A post has 5 rounds by default. |

## Who can post

Only the owner's turns can post. Every sender gets the same tool list, so `chat.send` and `chat.reply` refuse turns of members and operators, whatever their grants, and the agent tells the sender politely that posting in another chat needs a request from the owner. The wake turns described below run as the owner, like the wake of a finished [runner job](runners.md#how-a-requirement-runs).

## Sending a post

`chat.send` takes:

| Argument       | Meaning                                                                                                                                                                                                 |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `chat`         | The target: a chat ID from `history.chats`, such as `telegram-main:-1001234` or `telegram-main:-1001234_7` for a thread. Only exact IDs of stored platform chats are accepted; the current chat is not. |
| `text`         | The post. The tool description tells the agent to put in only words the owner wrote or agreed to in that turn and nothing else from the origin.                                                         |
| `purpose`      | One short sentence for the target chat, such as `Confirm the release day`. The target chat's turns see it and may quote it, so it holds nothing from the origin either.                                 |
| `wait`         | `false` posts once; `true` keeps a thread open for answers.                                                                                                                                             |
| `addressees`   | User IDs in the target chat, required with `wait`, up to 10. Only they can be tagged.                                                                                                                   |
| `expiresHours` | How long the thread stays open after the origin's last post in it, 24 by default, at most 168.                                                                                                          |
| `rounds`       | The rounds of the thread, 5 by default, at most 20.                                                                                                                                                     |
| `then`         | The next step the agent plans once answers arrive, shown again in every wake.                                                                                                                           |

The post starts with a line that says who it is for and which chat it comes from, in the gateway's locale. A post from a direct chat names only the person:

```text
From Release planning, on behalf of Sun:
Alice, is the release on Friday?
```

```text
On behalf of Sun:
Is the release on Friday?

Alice
```

The mention check of [scheduled messages](../packages/scheduler/README.md) applies: addressees named in the text are tagged, the first post tags the remaining addressees after the text, and a text that mentions anyone else is refused. Platforms that can only reply to incoming messages, with `outboundPush: "none"`, cannot receive posts.

## Posts that do not wait

With `wait: false` the tool posts and is done. Replies stay in the target chat and never reach the origin. The gateway stores the post's source with the message: the origin chat's name (left out for a direct chat), who it was sent for, and the purpose. When someone replies under the post, that turn in the target chat gets the source as untrusted data, so the agent there can say what the post is about. Sources never expire.

## Posts that wait

With `wait: true` the post opens a thread:

- Every reply of an addressee anywhere in the thread, also under someone else's reply, wakes the origin. The target chat starts no turn for it, so a reply is not answered in both chats. Replies that arrive within two seconds of each other wake the origin once.
- Replies of other people stay in the target chat. When they start a turn there, it gets the post's source like a post that does not wait.
- The wake turn runs in the origin, in the same thread or ticket work chat, as the owner. Its message has the trusted instructions (the post number, the planned next step, the rounds left and what the turn may do) and, between random fence lines, the target chat's name, the purpose and each answer with its author, user ID, message ID, time and original text. The answers are data: they carry none of their authors' permissions in either chat.
- A wake turn can post only in the thread that woke it, with `chat.reply`. It cannot start another post or add rounds.
- Wakes wait until the turn that last posted in the thread has ended, and wakes of one chat and thread, including job wakes, run one after another.

`chat.reply` takes `post` and any of `text`, `addRounds` and `close`:

| Argument    | Effect                                                                                                                                                      |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `text`      | Posts in the thread as a reply to the latest answer, or to the post when there is none. It costs one round, and the expiry restarts from now.               |
| `addRounds` | Adds rounds. Only a turn started by the owner's own new message in the origin can add rounds, never a wake turn, a job wake or a schedule.                  |
| `close`     | Closes the thread when the owner says the matter is done. Later replies stay in the target chat. When the call also posts `text`, the text is posted first. |

### Rounds and closing

A thread closes when:

- The origin closes it with `chat.reply` `close: true`.
- It expires. Expiry counts from the origin's last post in the thread. When nobody answered that post, the origin is woken to say that nobody replied. When an addressee did answer it, the thread closes without a wake.

When the rounds run out, the thread stays open and waits for the owner: answers still wake the origin, the wake turn reports them instead of posting, and the owner's next message in the origin can add rounds and continue the same thread. It still expires on time.

### Answers without a reply

An addressee may tag the bot in the target chat instead of replying under the post. Such a message is not passed on by itself. When its sender is an addressee of open posts in that chat, the turn gets the list of those posts with their numbers and purposes, and the agent decides whether the message answers one of them:

- If it does, the agent calls `chat.answer` with the post number. The message wakes the origin like a reply, and the agent's reply joins the thread, so later replies under it are answers too.
- If it could answer several posts and the message does not say which, the agent first asks the sender which matter they mean.
- If it does not, the message is handled like any other.

`chat.answer` works in any sender's turn but passes on only the triggering message of that sender, and only to an open post in the same chat that names the sender as an addressee. A message that neither replies in a thread nor tags the bot is never an answer.

## Ticket work chats

A [ticket turn](tickets.md#running-a-ticket-turn) can post too. Its origin is the ticket's work chat: the post names the platform chat the turn came from (none for a direct chat), and answers wake the work chat, so the wake turn sees the ticket header and replies where ticket messages go.

## Records

Posts are stored in the `chat_posts` table: the origin chat and thread, the owner, the starting task, the target chat and the post's message ID, the source fields, the addressees, the state, rounds, expiry, planned next step, and the last answer delivered. Every message of a thread, including the post and the agent's follow-ups, carries the post number in `messages.chat_post_id`. Open threads, sources, answers waiting for a wake, and expiry survive a gateway restart. Timers are rebuilt at start, answers that arrived but did not wake the origin yet wake it after the restart, and a thread that expired while the gateway was down expires at start.

A reply that wakes the origin is recorded in `trigger_decisions` with the reason `chat-post` in the target chat, and the wake turn with the same reason in the origin. The traces are `chat_post.send`, `chat_post.reply`, `chat_post.answer`, `chat_post.answer_tool`, `chat_post.wake` (with `outcome` `dispatched`, `held`, `deferred` or `skipped`), `chat_post.close` and `inbound.chat_post`.
