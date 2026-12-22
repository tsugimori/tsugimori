# LINE

The LINE plugin connects a LINE Messaging API channel to the gateway through signed webhooks. It handles direct messages, groups, and rooms, and sends text, approval and choice buttons, stickers, images, MP4 video, and audio. Replies use LINE reply tokens when available; other sends use metered push, depending on the [push mode](#push-mode).

## Requirements

- A LINE Messaging API channel with its channel secret and long-lived channel access token.
- Verified public HTTPS ingress for the gateway. See [`@tsugimori/ingress`](../../packages/ingress/README.md).
- `ffmpeg` on PATH for `send.audio`, video previews, large image previews, and GIF or WebP conversion. It is a core [host program](../../docs/operations.md#host-programs) that the installer installs and `doctor` checks.

## Setup

1. Configure the gateway's ingress provider, then create a LINE Messaging API channel.
2. In an owner chat, run `/setup add platform line [--id <id>]`. Without `--id`, setup suggests the ID `line-<name>` with a random six-digit hex name; `--id` takes the full ID, such as `line-shop`. Setup asks for the public webhook hostname if needed and verifies it before it continues.
3. Enter the channel secret and the channel access token at the secret prompts, then confirm the bot name that LINE reports. Setup saves verified credentials to `data/adapters/<id>/home/credentials.json`, appending the uppercase UTF-8 hex instance ID to the credential names.
4. Setup gets the webhook URL from the gateway, for example `https://hooks.example.com/line/line-main/`, and sets it as the channel's webhook endpoint through the LINE Messaging API, replacing any different endpoint and naming the one it replaced. It runs a LINE webhook test and reports the connection only if the test passes. If the test fails, read the reason; the full error is in the gateway log.
5. When prompted, enable **Use webhook** on the channel's **Messaging API** tab in the [LINE Developers Console](https://developers.line.biz/console/). To receive group and room messages, also enable **Allow bot to join group chats**.
6. Set the owner's native user ID in `owner` by adapter ID or platform kind, or pair in a DM once the webhook is live.

Terminal setup also requires verified ingress:

```sh
corepack pnpm exec tsugimori add platform line --dir ./ws
```

See [Guided setup](../../docs/guided-setup.md) for owners and pairing.

### Webhook endpoint

You never enter the webhook URL in LINE by hand. Whenever the LINE platform starts, and whenever the gateway's ingress status changes, including the periodic ingress check about every 30 minutes, the adapter reads the channel's endpoint from LINE once. If it is missing or differs from the instance's URL, the adapter sets the instance's URL and logs `line.webhook_endpoint_updated` with the old and new values. This also updates LINE after an instance ID changes, for example after the [layout migration](../../docs/operations.md#layout-migration), and takes the endpoint back if something else, such as another gateway using the same channel, replaced it.

- The log entry is a warning when the replaced endpoint was not this gateway's own: neither a URL on its current ingress base URL nor one the adapter set earlier since it started.
- When chat setup finishes, its summary names the endpoint that was replaced, including one the started adapter replaced first.

- Start does not wait for LINE; the update runs in the background.
- While the ingress base URL is unknown, the adapter changes nothing. `tsugimori doctor` and `/status` report the unavailable ingress, and the update runs once the base URL is known.
- A failed read or update is logged in full as `line.webhook_endpoint_failed` and does not stop the platform. The next ingress status change retries it, and `doctor` reports the differing endpoint.

## Configuration

Add an entry under `platforms` in `tsugimori.json`. The example shows the defaults for the optional fields:

```json
{
  "id": "line-main",
  "kind": "line",
  "enabled": true,
  "secretEnv": "LINE_CHANNEL_SECRET",
  "tokenEnv": "LINE_CHANNEL_ACCESS_TOKEN",
  "replyTokenTtlMs": 50000,
  "push": "auto"
}
```

| Key               | Default                     | Description                                                                                       |
| ----------------- | --------------------------- | ------------------------------------------------------------------------------------------------- |
| `id`              | (required)                  | Unique among platform entries. Also appears in the webhook path.                                  |
| `kind`            | (required)                  | `line`.                                                                                           |
| `enabled`         | `true`                      | Set to `false` to detach the channel.                                                             |
| `secretEnv`       | `LINE_CHANNEL_SECRET`       | Credential name of the channel secret.                                                            |
| `tokenEnv`        | `LINE_CHANNEL_ACCESS_TOKEN` | Credential name of the channel access token.                                                      |
| `replyTokenTtlMs` | `50000`                     | Age in milliseconds after which the adapter stops using an inbound reply token. Accepts 1–60,000. |
| `push`            | `auto`                      | What to do when a reply is not possible: `auto`, `ask`, or `never`. See [Push mode](#push-mode).  |

Guided setup asks for `push` after the credentials.

The instance looks up `secretEnv` and `tokenEnv` in its private credential store first, then in the process environment. Use separate credential names for multiple instances.

## Delivery and limits

### Webhook

- The listener accepts signed POSTs at `/line/<id>`, `/line/<id>/`, and `/line/<id>/webhook`. It ignores query strings and limits bodies to 1 MiB.
- Non-text inbound messages appear as type placeholders. Standby messages and messages without a sender ID are ignored.
- An `unsend` event reports the withdrawn message to the gateway as a deletion, which cancels a task that message started and has not yet replied to. See [Withdrawn messages](../../docs/memory-and-context.md#withdrawn-messages). Other non-message events, such as join and follow, are ignored.

### Reply tokens and metered push

- The first batch of a reply can use a fresh reply token from the matching inbound message or quick-reply tap.
- Later batches, messages without a usable token, and replies rejected for an invalid reply token need a metered push. Push counts against the LINE account's messaging quota, including scheduled messages. The task delivery record marks each pushed part as `metered`. The `push` option decides whether the push happens.

### Push mode

Delivery always tries a reply first. When a reply is not possible, `push` decides what happens to the content the reply could not carry:

| `push`           | Behavior                                                                                                                                                                                                                          |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `auto` (default) | Push.                                                                                                                                                                                                                             |
| `ask`            | Send the owner an approval card with the target chat, the reason, the length, and the start of the message. **Approve** pushes only that one delivery; **Deny** or expiry drops it. A pending card survives a restart; see below. |
| `never`          | Do not push. Drop the content.                                                                                                                                                                                                    |

A reply is not possible when there is no reply token (for example scheduled messages or sends without a source message), when the token is older than `replyTokenTtlMs`, when LINE rejects the token, or for content beyond the five objects of one reply. Parts that fit in the reply are still delivered.

The gateway log records every withheld push as `outbound.push_withheld` with the mode, the reason (`no-reply-token`, `reply-token-expired`, `reply-failed`, or `reply-limit`), the withheld text length, the media count, and the parts already delivered. The trace records the same as an error span, and the task shows the failed delivery. With `ask`, `outbound.push_approved`, `outbound.push_denied`, and `outbound.push_dropped` record the outcome.

The push approval card goes to the owner's direct message on the [primary platform](../../docs/operations.md#owner-notices), like other private owner cards. For example, with Telegram as the primary platform, the card asking to push to LINE arrives in the owner's Telegram chat. The held message is stored with the card, so a pending card survives a gateway restart. Queued media, such as stickers and images, live only in memory: after a restart, or after the LINE platform reloads, **Approve** pushes the text, tells the owner how many media were lost, and logs their IDs as `outbound.push_media_lost`.

Approval cards always push, in every mode, so no approval card waits behind a push approval. Decision feedback on approval cards is not worth a card of its own: with `ask` or `never`, feedback that cannot use a reply token is dropped and logged as `line.push_withheld`. A typed denial that nothing else in the chat reports, because the agent no longer waits for the card, uses the reply token of the message that typed it, so LINE still answers `❌ Denied`.

- LINE shows no temporary progress messages. The gateway uses them only on free-push platforms that can edit and delete messages.

### Bubbles

- Queued text, stickers, images, video, and audio are delivered in tool-call order, followed by the final answer text.
- Text is sent without formatting, and each text part reports so for the gateway's trace (see [Check what a message showed](../../docs/messages-and-media.md#check-what-a-message-showed)).
- When the turn fits in five message objects, each text or media item keeps its own bubble.
- For longer turns, the adapter joins each run of adjacent text with blank lines and splits runs over 5,000 UTF-16 code units, preferring paragraph breaks, then line breaks. Media separate text runs and stay in order.
- The reply holds up to five objects, including on media-only turns. Any remaining overflow needs metered push; see [Push mode](#push-mode).

### Buttons and menus

- Approval and choice buttons use [LINE quick replies](https://developers.line.biz/en/docs/messaging-api/using-quick-reply/) on the last text chunk. Approval prompts use two buttons. Longer command menus are paginated to fit 13 buttons per message.
- Labels longer than 20 UTF-16 code units are shortened with an ellipsis. The selection shown in chat can use up to 300 code units.
- In command menus such as `/model`, use **Previous** and **Next** to browse longer lists. Each tap sends the destination page or submenu as a new quick-reply message.
- The adapter keeps the most recent 4,096 prompt links for up to 48 hours, including across restarts.

### Media

| Tool             | LINE behavior                                                                                                                                                                                                                                      |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `send.image`     | JPEG or PNG up to 10 MiB. Pass up to four sources in `images`. `caption` becomes a text bubble immediately after the images in the reply batch. Web GIF and WebP images up to 10 MiB are converted to a still JPEG with `ffmpeg`.                  |
| `send.file`      | MP4 video up to 200 MiB.                                                                                                                                                                                                                           |
| `send.audio`     | Encodes AAC in M4A with `ffmpeg` and measures the duration. Source and encoded audio are each capped at 20 MiB, within LINE's 200 MB audio limit. [Audio message reference](https://developers.line.biz/en/reference/messaging-api/#audio-message) |
| `sticker.search` | Searches the bundled catalog of official stickers. See [Stickers](#stickers).                                                                                                                                                                      |

- LINE needs a JPEG or PNG preview of at most 1 MiB for video and images. The preview of a video, or of a JPEG or PNG image over 1 MiB, is made with host `ffmpeg`, a core host program (see [Host programs](../../docs/operations.md#host-programs)). Without `ffmpeg`, these are still sent with a bundled default preview image, and the tool result tells the agent so. Web GIF and WebP images cannot be sent without `ffmpeg`, and the tool result names the missing program.
- Web JPEG and PNG images use the final URL after redirects when it is HTTPS and at most 2,000 characters. LINE uses the same URL for the preview when the image is at most 1 MiB. Larger images use a hosted preview.
- LINE includes queued media with the final reply.

### Hosted media

- Hosted images, videos, audio, and previews use the gateway's shared media host at `/media/adapter-<id>/<token>` on the existing HTTPS ingress. Each hosted part has its own 192-bit random token and supports repeated GET and HEAD requests.
- Media survives restarts in the workspace under `data/adapters/<id>/media/`. Retention is 14 days by default, with a 1 GiB cap per adapter that evicts the oldest files first. Postback state lives in `data/adapters/<id>/state/postbacks.json`.
- Each sent message records its hosted files, so `/forgot` deletes them with the message. See [Delete records](../../docs/chat-commands.md#delete-records-with-forgot).
- Logs record direct delivery and served or missed requests without URLs or tokens.

### Inbound attachments

- Chat context includes attachment metadata and quoted messages when available. The agent loads a file with `attachment.get`, which uses the LINE content API for attachments hosted by LINE.
- The adapter fetches static PNGs for received stickers from LINE's unofficial sticker CDN (`stickershop.line-scdn.net`), without channel credentials. If an image is unavailable, the agent still receives the sticker placeholder and any keywords from LINE. Later turns use a cached English description when available.

## Stickers

`sticker.search` uses the bundled catalog of 456 official stickers, with package keywords and action keywords for common stickers. The catalog was fetched on 2026-11-27 from the [LINE Messaging API sticker list](https://developers.line.biz/en/docs/messaging-api/sticker-list/). LINE needs no sticker indexing.

## Approvals

Tap **Approve** or **Deny**. If the quick replies disappear or your client shows only the text, quote the approval prompt and reply with `approve` or `deny` (`同意` or `拒絕` with the Traditional Chinese locale). The gateway checks who may decide, including in groups and rooms. LINE sends the decision as a new text message, using the tap's reply token when available.

Because LINE uses metered push, standalone outcome notices are not pushed. **This chat** in `/status` can show the latest approval decision. See [Approvals](../../docs/chat-commands.md#approvals).

## Checks and status

`tsugimori doctor` checks the channel secret and access token, reads the gateway's ingress status, and compares LINE's configured endpoint with the gateway URL when ingress is healthy.

`/status` shows gateway ingress and LINE attachment state in **System**. Send `/help` for a plain-text list of the commands you can use in the current chat.
