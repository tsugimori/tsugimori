# Discord

The Discord plugin connects a Discord bot to the gateway through the Discord gateway (a WebSocket connection) and the REST API. Each platform entry runs its own bot. It handles server text channels, threads, and direct messages, with buttons, reactions, images, files, message edits and deletes.

## Requirements

- A Discord application with a bot user, created in the [Discord Developer Portal](https://discord.com/developers/applications).
- **Message Content Intent** turned on for the bot (see below). Without it, Discord closes the connection.
- The owner's Discord user ID.
- Outbound HTTPS and WebSocket access to `discord.com` and `gateway.discord.gg`. The plugin needs no inbound listener or ingress.

## Create the bot

1. In the [Discord Developer Portal](https://discord.com/developers/applications), choose **New Application** and give it a name.
2. Open the **Bot** page. Choose **Reset Token** and copy the token; Discord shows it only once.
3. On the same **Bot** page, under **Privileged Gateway Intents**, turn on **Message Content Intent** and save. The bot asks for no other privileged intent.
4. To find your own user ID, turn on **Developer Mode** in Discord under **User Settings → Advanced**, then right-click your name and choose **Copy User ID**.

## Setup

For the first bot, run guided setup in a terminal:

```sh
corepack pnpm exec tsugimori add platform discord --dir ./ws
```

From an existing owner chat, send `/setup add platform discord [--id <id>]`. Setup lists its three steps before it starts, and you can cancel at any step.

1. Enter the bot token in the terminal's hidden prompt, or reply to the bot's secret prompt in a DM. Setup checks the token with `GET /users/@me` and saves it in `data/adapters/<id>/home/credentials.json` under `DISCORD_BOT_TOKEN_<ID_HEX>`, where `ID_HEX` is the uppercase UTF-8 hex encoding of the instance ID.
2. Enter the owner's Discord user ID, a number of 17 to 20 digits.
3. Setup reads the application ID with `GET /applications/@me` and shows the invite link, `https://discord.com/oauth2/authorize?client_id=<application id>&scope=bot&permissions=274878024768`. Open it to add the bot to a server. The permissions are View Channels, Send Messages, Send Messages in Threads, Read Message History, Add Reactions, Attach Files and Embed Links.

You can also set the owner later in the top-level `owner` map or pair from a DM. See [Guided setup](../../docs/guided-setup.md) for owners, pairing, and credential files.

## Configuration

Add an entry under `platforms` in `tsugimori.json`:

```json
{
  "id": "discord-main",
  "kind": "discord",
  "enabled": true,
  "tokenEnv": "DISCORD_BOT_TOKEN"
}
```

| Key        | Default    | Description                                                                                                                                                        |
| ---------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `id`       | (required) | Unique among platform entries, such as `discord-main`.                                                                                                             |
| `kind`     | (required) | `discord`.                                                                                                                                                         |
| `enabled`  | `true`     | Set to `false` to detach the bot.                                                                                                                                  |
| `tokenEnv` | (none)     | Required when enabled. Names a credential in the instance's private store, with the process environment as fallback. `DISCORD_BOT_TOKEN` is a manual example name. |

The adapter defines no settings under `options`.

## Chats and threads

- A server channel is a group chat with the channel ID as its chat ID. A DM is a direct chat whose chat ID is the other person's user ID, so the owner's DM has the owner's ID. The adapter opens the DM channel itself when it sends to a user.
- A thread message has the parent channel as its chat ID and the thread as its thread ID, so each thread has its own conversation, history and agent session.
- The bot reads messages of other bots and marks them as bot messages; the gateway decides whether they trigger it. It ignores its own messages and Discord's system notices, such as members joining.
- `<@id>` mentions in a message reach the agent as readable `@name`. A reply carries the replied message's text, sender and attachments.
- An edited message arrives as an edit; a deleted one, including a bulk delete, as a deletion.
- The adapter links server messages as `https://discord.com/channels/<server>/<channel>/<message>`. DMs have no links.

### Threads

A thread follows its parent channel until it has a value of its own. See [Threads and topics](../../docs/chat-commands.md#threads-and-topics) for the commands.

- **Allowlist**: a thread with no allowlist entry of its own uses its parent channel's. `/allowlist add` or `/allowlist remove` in a thread sets the thread's own entry, which then applies instead of the parent's, so a removed thread stays off the allowlist even when the parent channel is on it. `/allowlist reset` in a thread clears its own entry, so it follows the parent again.
- **Settings**: a thread uses the parent channel's value of a setting, such as the model or the trigger mode, until it sets its own. Setting commands in a thread, such as `/model`, change only that thread.
- **Memory**: a thread keeps its own memory and history, and also reads the parent channel's memory without changing it.

## Messages and formatting

- Agent replies are sent as Discord Markdown: bold, italic, strikethrough, inline code, code blocks, quotes, headings of levels 1 to 3 (deeper headings become bold), lists and `[text](URL)` links. Discord has no tables, so a Markdown table is sent as a code block. Text without Markdown is escaped, so it shows as written.
- Text is split into messages of at most 2,000 characters, at line breaks where possible. A code block cut in two is closed and opened again with its language in the next message.
- Every message allows only user mentions. `@everyone`, `@here` and role mentions never notify anyone. The adapter's agent guidance tells the agent to tag a person with `[Name](discord://user?id=ID)`, which the adapter sends as `<@ID>`. The plugin declares this link as its mention syntax.
- A reply to a message uses Discord's reply and does not fail when the original was deleted. It does not ping the replied person.
- A message sent with `linkPreview: false` goes out with Discord's `SUPPRESS_EMBEDS` flag.
- The gateway records the Discord Markdown each message was sent with as its text.
- Progress messages are sent and then edited in place, and the bot shows a typing indicator while it works.

## Buttons and approvals

- Choice and approval buttons are Discord buttons, in rows of up to five and at most 25 per message.
- When someone presses a button, the adapter acknowledges the press to Discord at once, before the gateway handles it, so Discord never shows "This interaction failed". The gateway then edits the card through the interaction, and a short notice, such as why the press was refused, appears as a message only the presser sees. After the 15 minutes an interaction lasts, or for an expired or cancelled card, the bot edits its message directly.
- The bot reacts to a request with ⏳ while its task waits in the chat's queue, 👀 while an approval waits, 👍 on approval and 👎 on denial, and replaces its previous status reaction. See [Approvals](../../docs/chat-commands.md#approvals).

## Media

| Tool         | Discord behavior                                                                               |
| ------------ | ---------------------------------------------------------------------------------------------- |
| `send.image` | Images up to 20 MiB, with an optional caption of up to 2,000 characters and buttons.           |
| `send.file`  | Files up to 20 MiB.                                                                            |
| Reactions    | Agent tools can react to messages with a Unicode emoji. Custom server emoji are not supported. |

20 MiB is Discord's default upload limit for each file ([Uploading files](https://docs.discord.com/developers/reference#uploading-files)). Servers with boosts allow more, but the adapter keeps to the limit every chat has.

Inbound attachments reach the agent with their name, type, size and image size, and `attachment.get` downloads them. Discord's attachment links expire; when one has, the adapter reads the message again for a fresh link and retries once.

## Connection

- The bot asks for the gateway intents `GUILDS`, `GUILD_MESSAGES`, `DIRECT_MESSAGES` and `MESSAGE_CONTENT` (the only privileged one). Button presses need no intent.
- The connection resumes by itself after a dropped socket. When no gateway event has arrived for 4 hours, the adapter opens a new connection.
- Rate limits and server errors are not retried by the plugin. A rate-limited call reports Discord's wait time, so the gateway retries it.

## Checks and status

The plugin checks that Discord accepts the bot token. At startup, the adapter reports these failures with the fix, in English and Traditional Chinese, and does not reconnect until the platform is started again:

| Failure                                     | Fix                                                                                                        |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Token refused (HTTP 401 or close code 4004) | In the Developer Portal, open the application's **Bot** page, choose **Reset Token**, and run setup again. |
| Intents refused (close code 4013 or 4014)   | On the **Bot** page, under **Privileged Gateway Intents**, turn on **Message Content Intent**.             |

If Discord refuses the connection later, while the bot runs, the adapter logs the same failure and stays disconnected.

## Not supported yet

- Slash commands and the command menu; send commands as text, such as `/status`.
- Forum and media channels, voice and stage text chats were not tested; messages in them may arrive like those of other channels.
- Forwarded messages arrive marked as forwards, without the forwarded content.
- Several images in one message (albums), stickers, polls, presence and voice.
- Messages sent while the bot was offline are not fetched after a restart.
- Sharding for bots in more than 2,500 servers was not tested.
