# Messages and media

This guide explains how the agent's replies reach the chat: silent turns, progress text, extra messages, reply language, incoming attachments, outgoing images, files and audio, Markdown images, and stickers. It is for workspace owners who want to understand or tune what the bot sends.

Platform limits and formatting details live in the platform plugins: [Telegram](../plugins/platform-telegram/README.md), [LINE](../plugins/platform-line/README.md#delivery-and-limits), [Teams](../plugins/platform-teams-personal/README.md), and [Discord](../plugins/platform-discord/README.md). For what the agent sees and remembers, see [Memory and context](memory-and-context.md).

## Links

Agent replies and the gateway's own messages mark each URL explicitly, so a platform never guesses where a link ends. Agents write a Markdown link `[text](URL)` or an autolink `<URL>`; the Telegram platform's agent guidance asks for this. The gateway's messages that carry a URL, such as the update notice's compare link, setup and login links, the pairing link, `/ingress`, `/status` and `/previews`, send it as an autolink that shows the URL itself. Telegram and Teams link exactly the URL, LINE shows the URL as text, and the terminal shows it without brackets. A bare URL is sent as written, and the platform detects it as before.

## Reply delivery

The agent's final answer is sent as a reply to the message that started the task. The agent can shape delivery in a few ways.

### Stay silent

An agent stays silent by returning `NO_REPLY: <short reason>` on a single line. A bare `NO_REPLY` also works. The task record keeps the reason, and `/api/task` returns it; the [admin console](../plugins/web/README.md) shows it on the task page `/task/<id>`. Any required approval notice still goes out. A `NO_REPLY` paragraph inside a longer answer is dropped and the rest is sent.

Agents use this when the latest message needs no reply, when a send tool already delivered the whole reply, or, in chats that send every message to the agent, when a message is not addressed to it.

### Show progress

On platforms that support it, text the agent writes before tool calls appears as a temporary status, not as a chat message. Status display needs a platform with free push messages that can edit and delete messages, such as Telegram.

On those platforms the agent also has `send.progress`, which shows or updates one short status line of up to 160 characters during long work. After the agent calls `send.progress`, only its own updates are shown. The status is reused across retries and removed when the task ends. With [`tasks.progress.keep`](configuration.md#tasks) set to `"keep"`, each new status is appended as a line and the message stays in the chat. The status appears where the turn's reply goes, also for a turn in a [ticket work chat](tickets.md). The status is Markdown like a reply, so inline code and bold show as the platform's formatting; the same holds for the progress lines of a runner job's lead.

When a task has run for 10 seconds without a status from the agent, the gateway shows its own in the same progress message, with the time since the task started running (`m:ss`, or `h:mm:ss` from one hour; time in the queue does not count), updated every 5 seconds or at the platform's edit interval when that is longer:

```
Thinking… 0:12
Preparing job.start… 0:47
Reading the current state of #25, then assigning the work… · 1:05
```

- `Thinking…` shows while the model thinks or writes.
- `Preparing <tool>…` shows from the moment the model starts writing a tool call until the tool finishes; `send.progress` itself is not shown. This needs an agent whose stream names the tool before its arguments are complete: the Claude agent does, the Codex agent does not and shows only `Thinking…`.
- Once the agent writes a status, with `send.progress` or as text before a tool call, only its text shows. When it stays unchanged for 30 seconds, the elapsed time follows it, as in the third line, until the agent writes again.
- When the task ends, a message that showed only the gateway's status is deleted, even with `"keep"`. A kept message keeps the agent's lines without the elapsed time.
- All tasks whose status shows in one chat share the gateway's status edits, including ticket turns whose status shows there: 3 at once, then one every 4 seconds on average, 15 a minute, so several tasks running in a chat do not run into the platform's rate limit. Telegram allows a bot 20 messages a minute in a group and does not say whether edits count. A task whose update does not fit is skipped, without a queue, and goes first at its next update. The agent's own status and the replies do not count and do not wait.
- A failed or rate-limited edit is skipped and the next update tries again; after a rate limit, the next edit also waits out the platform's retry delay. A status that fails to send before the agent writes anything does not stop the agent's own status, which then starts a new message. The task is not affected.
- A turn the agent started only because the chat sends every message to it, without a mention or reply, gets no gateway status; the agent's own `send.progress` still shows.

The trace records each send, edit, and deletion of a progress message as `outbound.progress_send`, `outbound.progress_edit`, and `outbound.progress_delete`, so what a chat showed can be checked without looking at it. This covers a task's progress message, its queued message, and the progress message of a background or runner job. Each span has these attributes:

| Attribute             | Value                                                                                                                                                                                                                                                           |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kind`                | `status` when the message shows only the gateway's status, such as `Thinking… 0:12` or the queue position; `progress` when it shows the agent's `send.progress` lines, with the gateway's status after them while it shows; `job` for a job's progress message. |
| `text`                | The whole text the message shows or was asked to show, with secrets redacted, before it is converted to the platform's format. A deletion records the text the message last showed. Missing when redaction failed.                                              |
| `messageId`           | The platform message ID. A send records the ID once the platform accepts it.                                                                                                                                                                                    |
| `taskId`              | The task's ID, or `job:<jobId>` for a runner job's message. A job's span also has `jobId`.                                                                                                                                                                      |
| `adapterId`, `chatId` | The platform and the conversation.                                                                                                                                                                                                                              |
| `error`               | The redacted error, with its cause chain and stack, when the platform refused the call; the span's status is then `error`.                                                                                                                                      |

The spans follow the retention of the other trace spans. Recording never delays or fails the message: the spans are written in the background, and a text that cannot be redacted is left out. `/api/trace` returns them in a task's trace, together with the spans of the runner jobs the task started, and the [admin console](../plugins/web/README.md)'s task page `/task/<id>` shows that trace. To read them with SQL, for example every step of one runner job's message:

```sql
SELECT datetime(started_at / 1000, 'unixepoch') AS at, name, status,
  json_extract(attrs, '$.kind') AS kind,
  json_extract(attrs, '$.messageId') AS message_id,
  json_extract(attrs, '$.text') AS text,
  json_extract(attrs, '$.error') AS error
FROM trace_spans
WHERE name LIKE 'outbound.progress_%'
  AND json_extract(attrs, '$.taskId') = 'job:<jobId>'
ORDER BY started_at, id;
```

Use the task's ID for a task's progress and queued messages. The task record keeps only the agent's lines, and progress messages never enter the chat history.

### Send extra messages

| Tool              | Use                                                                                                                                                                                                                                               |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `send.message`    | Leave a separate message in the current turn, for example when asked for a message first. With free push it goes out immediately; otherwise it is delivered at the end of the turn. Optional `linkPreview: false` sends it without link previews. |
| `send.reaction`   | React with an emoji to a message in this chat, by default the triggering message. Available on platforms with reactions, such as Telegram and Teams.                                                                                              |
| `schedule.create` | Deliver something in the future. The agent mentions later delivery only when such a schedule exists.                                                                                                                                              |

After a send tool, the agent adds text only if it adds something, and ends with `NO_REPLY` when the send completed the reply.

`linkPreview` defaults to the platform's behavior. When it is `false`, platforms that show link previews leave them out (Telegram sends `link_preview_options.is_disabled`) and the links stay clickable; platforms without link previews, such as LINE and Teams, ignore it. Schedules take the same field on their action (see [Scheduler](../packages/scheduler/README.md)).

LINE keeps separate bubbles when the turn fits in five message objects. For longer turns, it joins each run of adjacent text and splits oversized runs at paragraph or line breaks where possible. Any remaining overflow uses metered push, or waits for the owner's approval or is dropped, depending on the LINE [push mode](../plugins/platform-line/README.md#push-mode). See [LINE delivery](../plugins/platform-line/README.md#delivery-and-limits).

### Check what a message showed

The trace records what each bot message showed in the chat, so formatting and buttons can be checked without looking at the chat. An `outbound.send` span covers each send of a reply, a command reply, a menu, or a notice the gateway sends on its own, such as a runner's first connection. An `outbound.edit` span covers each edit of such a message, such as a menu that a button press replaces. Besides the platform, chat, and task, each span has these attributes:

| Attribute   | Value                                                                                                                                                                                                                                                                                                                             |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `messageId` | The platform ID of the first message.                                                                                                                                                                                                                                                                                             |
| `parts`     | One entry per platform message: `messageId`, `text`, and `entities`. `text` is what the platform received, with secrets redacted. `entities` lists the formatting runs in the platform's own terms, such as Telegram's `bold`, `code`, `pre`, or `text_link`, each with its `offset` and `length` in UTF-16 code units of `text`. |
| `buttons`   | The labels of the buttons the message shows, when it has buttons.                                                                                                                                                                                                                                                                 |
| `error`     | The redacted error, with its cause chain and stack, when the platform refused the call; the span's status is then `error`. Parts that were still delivered are listed.                                                                                                                                                            |

`entities` is an empty list for a message without formatting, such as every LINE message. It is `not reported` when the formatting was not recorded: Teams does not report it, and Telegram does not report the formatting of a table sent as a native table. Such a record says nothing about whether the message had formatting, so check those messages in the chat. It is `redacted` when a secret crossed the edge of a run, so only the redacted text is kept.

Recording costs no model calls and never delays or fails the message: the spans are written in the background, and a text that cannot be redacted is left out. The records stay out of the chat history, so the agent sees the same history as before. Private messages with a secret, such as a pairing code, are not recorded, and the step and status messages of the `/setup` flow are not recorded either. When `/forgot` deletes a bot message, it also deletes the spans that recorded it, including spans still waiting to be written when it runs. An edit of a deleted message that the platform finishes later, such as a menu that a button press was replacing, records nothing. Progress messages keep their own spans, described in [Show progress](#show-progress).

To read them with SQL, for example the last messages the bot sent or edited in one chat, with their formatting and buttons:

```sql
SELECT datetime(started_at / 1000, 'unixepoch') AS at, name, status,
  json_extract(part.value, '$.messageId') AS message_id,
  json_extract(part.value, '$.text') AS text,
  json_extract(part.value, '$.entities') AS entities,
  json_extract(attrs, '$.buttons') AS buttons
FROM trace_spans, json_each(trace_spans.attrs, '$.parts') AS part
WHERE name IN ('outbound.send', 'outbound.edit')
  AND json_extract(attrs, '$.adapterId') = '<platform id>'
  AND json_extract(attrs, '$.chatId') = '<chat id>'
ORDER BY started_at DESC, trace_spans.id DESC
LIMIT 20;
```

## Reply language

The workspace `locale` in `tsugimori.json` sets the default reply language for fresh agent sessions, as well as the language of gateway messages and rolling summaries.

| `locale`       | Reply language                                                                                                                         |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `en` (default) | English.                                                                                                                               |
| `zh-TW`        | Traditional Chinese with Taiwanese wording. Agents are also instructed never to switch to Simplified Chinese or Japanese on their own. |

With either locale, agents are instructed to reply in the sender's language when the sender writes in another language. Changing the locale changes the session instructions, so the next regular turn in each chat starts a fresh session (see [Sessions](memory-and-context.md#sessions)).

## Incoming attachments

Chat context includes attachment metadata and replied-to messages when the platform provides them. Album members are grouped with their message.

- With `ffmpeg` on PATH, supported inbound images reach the model directly from memory, without a file in the workspace.
- Without `ffmpeg`, a JPEG or PNG that already fits the agent's image limits reaches the model as the original file. Other images, stickers, and videos are not passed, and one system notice in the agent context names each of them by message ID and attachment number. See [Host programs](operations.md#host-programs).
- `attachment.get` downloads attachments into the current chat workspace. It takes `items`, up to 20 per call, each with a message ID and attachment index from chat history, for example `{ "items": [{ "messageId": "...", "index": 0 }, { "messageId": "...", "index": 1 }] }`. Up to three downloads run at once, and results follow the order of `items`. An item that cannot be downloaded has an `error` instead of a `path`, and the call fails only when every item fails. The task trace records the cause of each failed item as a `tool.item_failed` span. It works on platforms that provide attachment downloads, such as Telegram, LINE, and Teams. On LINE, the LINE content API serves attachments hosted by LINE.
- Image downloads made with `attachment.get`, and every download in an incognito chat or thread, are removed when the task ends.
- For LINE stickers and stickers from named Telegram sets, later turns use a cached English description when available. The agent can still load the original image with `attachment.get`.

## Sending media

Agents send media to the current conversation with the tools its platform supports.

| Tool         | Sources                                                                                 | Notes                                                                                                                                                                                     |
| ------------ | --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `send.image` | Chat workspace `path`, chat `attachment`, or a public HTTP(S) `url`.                    | Pass `images` with one source per item to send several together, up to the platform's group limit. Put a short explanation or question about the images in `caption`.                     |
| `send.file`  | Per item in `items`: chat workspace `path` or chat `attachment`.                        | Sends files or MP4 videos. On platforms that accept only MP4 video, such as LINE, only MP4 video.                                                                                         |
| `send.audio` | Per item in `items`: chat workspace `path`, chat `attachment`, or a public HTTPS `url`. | Needs `ffmpeg` on PATH to decode and convert the audio. Telegram sends a voice message by default and an audio track for an item with `music: true`. LINE sends an AAC/M4A audio message. |

An attachment source has the form `{ "attachment": { "messageId": "...", "index": 0 } }`. With a sandbox backend, a path can also be an absolute path under the sandbox root. Media over the platform's size limit is rejected.

`send.file` and `send.audio` take `items`, up to 10 per call, with one source per item, for example `{ "items": [{ "path": "report.pdf" }, { "attachment": { "messageId": "...", "index": 0 } }] }`. The gateway sends items in order and loads and converts the next item while the current one is sent, so at most two prepared items are held in memory. On platforms that queue media for the reply, such as LINE, the items go out in one reply batch; elsewhere each item is its own message. The result lists one entry per item: the message IDs, `queued: true`, or an `error`. When a send fails in a way that may still have reached the chat, the item's error says the delivery status is unknown, so the agent checks the chat instead of resending. The call fails only when every item fails, and the task trace records the cause of each failed item as a `tool.item_failed` span.

To share a picture from the web, agents use `send.image` with its URL and leave Markdown images out of the text.

### Platform behavior

- **Telegram** sends up to ten images in one album. The final reply can become the caption of an uncaptioned `send.image` upload or of the reply's Markdown images. Text over the 1,024-character caption limit goes in a message after the images. See [Telegram](../plugins/platform-telegram/README.md).
- **LINE** includes queued media with the final reply and places an explicit `caption` in a text bubble after the images. See [LINE delivery](../plugins/platform-line/README.md#delivery-and-limits).

## Markdown images

When a final reply contains Markdown images with HTTP(S) URLs outside code, the gateway downloads them and sends them as images on platforms that support images. The image syntax is removed from the text. A failed download leaves the image's URL in the text. On platforms without image support, each image is replaced by its URL.

## Stickers

Agents find stickers with `sticker.search` and send them with `send.sticker`. The search index is in English, so the agent translates the request into a few English keywords. An empty query lists stickers, and emoji also match.

- **Telegram** sticker sets are indexed in the background when someone sends a sticker from a set. The index stores file IDs and descriptions without retaining the image grids.
- **LINE** searches its bundled official sticker catalog.

Indexing and descriptions need a vision-capable default agent and `ffmpeg` on PATH. Without `ffmpeg`, `sticker.search` returns what is already indexed with a note that new stickers stay unindexed because host `ffmpeg` is missing. The same model describes uncached single stickers after a chat task, so later turns see a description.

| Key              | Default                                                                                  | Effect                                                 |
| ---------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| `stickers.model` | The connector's economy model when available, then the default agent's configured model. | Selects a low-cost vision model for the default agent. |

Send `/sticker` to list indexed sets and the number of cached single stickers. `/sticker block <set>` stops indexing a set and drops its pending jobs; `/sticker unblock <set>` allows it again. See the [command reference](chat-commands.md#command-reference) for who may run it.
