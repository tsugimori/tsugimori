# Telegram

The Telegram plugin connects Telegram bots to the gateway through Bot API long polling. Each platform entry runs its own bot. It handles private chats, groups, supergroups, and forum topics, with inline buttons, reactions, stickers, images, files, voice messages, and native Markdown tables.

## Requirements

- A bot token from [@BotFather](https://t.me/BotFather).
- The owner's numeric Telegram user ID.
- Outbound HTTPS access to the Bot API. The plugin needs no inbound listener or ingress.
- `ffmpeg` on PATH for `send.audio`, inbound image previews, and sticker indexing. It is a core [host program](../../docs/operations.md#host-programs) that the installer installs and `doctor` checks.

## Setup

For the first bot, run guided setup in a terminal:

```sh
corepack pnpm exec tsugimori add platform telegram --dir ./ws
```

From an existing owner chat, send `/setup add platform telegram [--id <id>]`. Telegram shows inline buttons for setup choices, and you can also type your answers.

1. Enter the bot token in the terminal's hidden prompt, or reply to the bot's secret prompt in a DM. Setup validates the token with `getMe` and saves it in `data/adapters/<id>/home/credentials.json` under `TELEGRAM_BOT_TOKEN_<ID_HEX>`, where `ID_HEX` is the uppercase UTF-8 hex encoding of the instance ID.
2. Enter the owner's numeric user ID. Setup checks the instance, then writes the platform entry and owner mapping to `tsugimori.json`. A running gateway attaches the bot on reload.

You can also set the owner later in the top-level `owner` map or pair from a DM. See [Guided setup](../../docs/guided-setup.md) for owners, pairing, and credential files.

## Configuration

Add an entry under `platforms` in `tsugimori.json`:

```json
{
  "id": "telegram-main",
  "kind": "telegram",
  "enabled": true,
  "richMessages": false,
  "tokenEnv": "TELEGRAM_BOT_TOKEN"
}
```

| Key            | Default    | Description                                                                                                                                                         |
| -------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`           | (required) | Unique among platform entries.                                                                                                                                      |
| `kind`         | (required) | `telegram`.                                                                                                                                                         |
| `enabled`      | `true`     | Set to `false` to detach the bot.                                                                                                                                   |
| `tokenEnv`     | (none)     | Required when enabled. Names a credential in the instance's private store, with the process environment as fallback. `TELEGRAM_BOT_TOKEN` is a manual example name. |
| `richMessages` | `false`    | Send agent Markdown tables as native Telegram rich messages. With `false`, tables appear as bullet groups.                                                          |

The adapter defines no settings under `options`.

### Rich messages

The adapter's agent guidance tells the agent how tables render for the current `richMessages` setting and how to tag a person with a `[Name](tg://user?id=ID)` link. It also tells the agent to write every URL as a Markdown link `[text](URL)` or an autolink `<URL>`: Telegram guesses where a bare URL ends and can include the text that follows it, such as full-width punctuation or Chinese text. The adapter sends both forms as a `text_link` entity that covers exactly the link, and leaves a bare URL as text for Telegram to detect. Telegram still detects bare URLs in the rest of a message that has explicit entities, but drops a detected link that overlaps one of them.

With `richMessages: true`, the bot sends native tables to clients that support Telegram rich messages. Clients without that support may show these replies as unsupported. A table reply uses a single rich message. It falls back to bullet groups if it exceeds Telegram's rich message limits or Telegram rejects the send with a bad request.

The gateway applies a changed setting on configuration reload, without a restart. The owner can also approve a change requested by the agent through `system.configure`, which covers `platforms.<id>.richMessages`. `/status` shows the setting for each Telegram instance.

## Chats, topics, and commands

- Forum topics have their own history, agent sessions, workdirs, and memory. A topic uses its group's allowlist and chat settings unless it has its own, and reads the group's memory read-only, so a new topic in an allowlisted group needs no `/allowlist add`. `/allowlist add` or `/allowlist remove` in a topic sets the topic's own entry, which applies instead of the group's, and `/allowlist reset` makes the topic follow the group again. See [Threads and topics](../../docs/chat-commands.md#threads-and-topics).
- Forum topics run their own tasks. Send `/stop` on its own in a topic to stop all tasks there, or reply with `/stop` to target one task.
- Telegram's group privacy mode controls which group messages the bot receives. In a group, `/cmd@botusername` addresses a particular bot. Command and recipient matching are case-insensitive.
- The command menu follows the workspace locale. Before ownership is established, it offers `/setup` in private chats. Once owned, it shows owner commands in the owner's DM and for that owner in groups the bot has seen.
- Command menus such as `/model` replace their text and buttons in place when you open a submenu or tap **Previous** or **Next**. If the edit fails or the next menu needs several Telegram messages, the bot closes the current menu and sends the next one as a new message. [Bot API message editing](https://core.telegram.org/bots/api#editmessagetext)
- Owners can reply to the bot to trigger it even in chats outside the allowlist.
- The adapter links messages in supergroups and channels as `https://t.me/c/<channel>/<message>`, or `https://t.me/c/<channel>/<topic>/<message>` in a forum topic, and a topic on its own as `https://t.me/c/<channel>/<topic>`. Private chats and basic groups have no message links. [Message links](https://core.telegram.org/api/links#message-links)

See [Chat commands](../../docs/chat-commands.md#command-reference) for the full command list.

## Messages and formatting

- Agent replies and scheduled agent output render supported Markdown as Telegram formatting. Fixed reminders keep the source Markdown characters.
- Ordinary text is split into messages of at most 4,096 UTF-16 code units.
- A message sent with `linkPreview: false` (from `send.message` or a schedule) goes out with `link_preview_options.is_disabled` on every part, so links stay clickable without a preview. `sendRichMessage` has no such option, so a table in such a message is sent as bullet groups instead of a rich message. [LinkPreviewOptions](https://core.telegram.org/bots/api#linkpreviewoptions)
- Each send and edit reports the text and Telegram entities the Bot API received, so the gateway's trace shows the formatting and buttons of every bot message (see [Check what a message showed](../../docs/messages-and-media.md#check-what-a-message-showed)). A message that Telegram took only without its entities is reported without formatting. Native tables sent as rich messages are reported without their formatting.
- Forwarded messages carry the original sender, chat or channel, message ID, and time from Telegram's `forward_origin`. Hidden senders keep only their name. In a group, a mention or command in a forward does not trigger the bot (see [Control group triggers](../../docs/chat-commands.md#control-group-triggers)).
- Text that an agent writes before a tool call appears as a temporary progress message, which the bot edits and deletes as the task proceeds. A task without such a status shows the gateway's own status with the elapsed time after 10 seconds, edited every 5 seconds; the tasks in one chat share 15 of these edits a minute. The bot also shows a typing indicator while it works.
- Reminders and approval prompts use a known `@username` where available and can link display names to native user IDs. Schedule callers can write `[name](tg://user?id=123)` to place a native mention. The plugin declares this link and `t.me/` links as its mention syntax, so the gateway treats them as mentions when it decides whether a new schedule needs approval. Message links such as `https://t.me/c/123/45` point to a message, not a person, and do not count.

## Media

| Tool         | Telegram behavior                                                                                                                                                                                                                                                       |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `send.image` | Images up to 10 MiB. Pass up to ten sources in `images` to send an album. `caption` holds up to 1,024 characters after Markdown rendering.                                                                                                                              |
| `send.file`  | Documents and MP4 videos up to 50 MiB.                                                                                                                                                                                                                                  |
| `send.audio` | Encodes an Ogg/Opus voice message with `ffmpeg` by default. Set `music: true` on an item to send an AAC/M4A track in Telegram's music player. Source and encoded audio are each capped at 50 MiB. [Bot API audio methods](https://core.telegram.org/bots/api#sendaudio) |
| Reactions    | Agent tools can react to messages.                                                                                                                                                                                                                                      |
| Stickers     | `sticker.search` finds stickers from indexed sticker sets. See [Stickers](#stickers).                                                                                                                                                                                   |

Media goes to the current chat and topic. The final reply can become the caption of uncaptioned images queued in the turn, including Markdown images in the reply. Text over the 1,024-character caption limit goes in a separate message after the images.

Inbound files are subject to the Bot API's 20 MiB download limit, including files an agent loads with `attachment.get` or sends back from an inbound attachment. Chat context includes attachment metadata and quoted messages. A quote reply puts the highlighted text in `replyTo.quote`. Telegram sends a quote reply to a message in another topic or chat as `external_reply`: one in another topic of the same chat names that message like any reply, and one from another chat carries only the quoted text, without that message's ID, sender or content. An `external_reply` without a quote adds no reply target. See [Messages and media](../../docs/messages-and-media.md) for the cross-platform tools.

## Stickers

The gateway indexes Telegram sticker sets in the background for `sticker.search`. The index stores file IDs and descriptions and keeps no image grids. Indexing needs a default agent with vision support and `ffmpeg` on PATH.

Set `stickers.model` in `tsugimori.json` to choose a low-cost vision model for that agent. The same model describes uncached single stickers after a chat task. Without it, the gateway uses the connector's economy model when available, then the default agent's configured model. Later turns use a cached English description for stickers from named sets, and the agent can still load the original image with `attachment.get`.

The owner and operators with the `sticker` system grant can list sets with `/sticker` and block or unblock a set for indexing and search across the workspace with `/sticker block <set>` and `/sticker unblock <set>`.

## Operator grants

The plugin declares Telegram's service account `777000`, which posts channel messages forwarded into discussion groups, so it cannot receive `/operator` grants. Typed `/operator` targets must be numeric Telegram user IDs.

## Approvals

Telegram declares free outbound push, so approval cards, outcome notices, and scheduled deliveries use no quota. Bot API rate limits still apply. Tap **Approve** or **Deny**, or reply to the prompt with its decision word.

Telegram declares `images.buttons`, so a card with an image, such as a browser action screenshot, is one photo with the card text as its caption and the buttons below it. When the text exceeds the 1,024-character caption limit, the photo is sent first and the text card follows. After a decision or expiry, the gateway edits the caption, shortened to fit the limit, and removes the buttons.

Where possible, the bot reacts to the original schedule request with 👀 when it asks for approval, 👍 on approval, or 👎 on denial, and clears its reaction on expiry. See [Approvals](../../docs/chat-commands.md#approvals). A message whose task waits in the chat's queue gets 😴 until the task starts or is cancelled; see [Parallel tasks](../../docs/memory-and-context.md#parallel-tasks).

## Group upgrades

When a group becomes a supergroup, the gateway carries its allowlist, chat agent settings, histories, sessions, schedules, and pending approvals to the new chat. It reposts pending approval prompts and registers the command menu there. If the original message is no longer addressable, outcomes can arrive as standalone notices.

A send that receives a migration response is retried once at the new chat ID. Command-menu scopes that are unavailable are retried when traffic from that chat returns.

## Checks and status

`tsugimori doctor` calls `getMe` to check the bot token and Telegram connectivity.

The gateway retries temporary startup failures with exponential backoff and honors Telegram's retry delays. An invalid token stops startup retries for that configuration. After five minutes of continuous retry, the gateway queues an outage notice and later sends a recovery notice. Notices go to the owner's DM on the primary platform, falling back in config order; see [Owner notices](../../docs/operations.md#owner-notices).

In `/status`, **System** shows each Telegram instance's rich message setting and its running, retry, or failure state. **This chat** reports the current conversation or forum topic.

## Limits

- The adapter receives no message deletion events.
- Long polling needs outbound access to the Bot API.
- Bot API limits apply: 4,096 UTF-16 code units per text message, 1,024 characters per caption, 10 images per album, 20 MiB per inbound download.
