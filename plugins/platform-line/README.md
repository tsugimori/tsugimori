# LINE

The LINE adapter receives signed Messaging API webhooks for direct messages, groups, and rooms. It sends text, approval and choice buttons, stickers, images, and MP4 video. It uses LINE reply tokens when available. Other sends use metered push.

## Configuration

Add an entry under `platforms` in `tsugimori.json`.

```json
{
  "id": "main",
  "kind": "line",
  "enabled": true,
  "secretEnv": "LINE_CHANNEL_SECRET",
  "tokenEnv": "LINE_CHANNEL_ACCESS_TOKEN",
  "replyTokenTtlMs": 50000
}
```

The example shows the defaults for the optional fields. `id` must be unique among platform entries. The instance looks up `secretEnv` and `tokenEnv` in its private credential store first, then in the process environment. Use separate credential names for multiple instances. `replyTokenTtlMs` accepts 1–60,000 milliseconds.

## Guided setup and webhook

1. Configure the [gateway ingress provider](../../README.md#ingress). Create a LINE Messaging API channel, then run `/setup add platform line` in an owner chat. Without `--id`, setup suggests a random six-character hex instance ID. Setup asks for the public webhook hostname if needed and verifies it before proceeding.
2. Enter the channel secret and long-lived channel access token at the secret prompts. Confirm the bot name reported by LINE. Setup saves verified credentials to `data/platforms/<id>/home/credentials.json` with the uppercase UTF-8 hex instance ID appended to the credential names.
3. Setup gets the URL from the gateway, for example `https://hooks.example.com/line/main/`. It sets an empty LINE endpoint automatically and asks before replacing a different endpoint. Setup runs a LINE webhook test and reports the connection only if that test passes. If the test fails, see the reason and verify the endpoint in the LINE Developers Console.
4. Enable **Use webhook** in the LINE Developers Console when prompted. To receive group and room messages, also enable **Allow bot to join group chats**. Set the owner's native user ID in `owner` by adapter ID or platform kind, or pair in a DM once the webhook is live. See [owner configuration](../../README.md#workspace-and-conversations).

Terminal setup with `corepack pnpm exec tsugimori add platform line --dir ./ws` also requires verified ingress. If the gateway is stopped, set and verify the LINE endpoint in the LINE Developers Console after the gateway starts.

## Checks and status

Send `/help` for a plain-text list of commands you can use in this chat. In command menus such as `/model`, use **Previous** and **Next** to browse longer lists. Each navigation tap sends the destination page or submenu as a single new quick-reply message.

`tsugimori doctor` checks the channel secret and access token, reads the gateway's ingress status, and compares LINE's configured endpoint with the gateway URL when ingress is healthy. `/status` shows gateway ingress and LINE attachment status in **System**. In **This chat**, the card can show the latest approval decision because LINE uses metered push.

## Delivery and limits

- The listener accepts signed POSTs at `/line/<id>`, `/line/<id>/`, and `/line/<id>/webhook`. It ignores query strings and limits bodies to 1 MiB.
- The first batch can use a fresh reply token from the matching inbound message or quick-reply tap. Later batches, messages without a usable token, and replies rejected for an invalid reply token use metered push. Push counts against the LINE account's messaging quota, including scheduled messages.
- Queued text, stickers, images, video, and audio are delivered in tool-call order, followed by the final answer text. Each text or media item keeps its own bubble when the turn fits in five message objects. For longer turns, the adapter joins each run of adjacent text with blank lines. It splits runs over 5,000 UTF-16 code units, preferring paragraph breaks, then line breaks. Media separate text runs and stay in order. The reply can contain up to five objects, even on media-only turns, and any remaining overflow uses metered push.
- Approval and choice buttons use [LINE quick replies](https://developers.line.biz/en/docs/messaging-api/using-quick-reply/) on the last text chunk. Approval prompts use two buttons and longer command menus are paginated to fit 13 per message. Labels longer than 20 UTF-16 code units are shortened with an ellipsis. The selection shown in chat can use up to 300 code units. The adapter keeps the most recent 4,096 prompt links for up to 48 hours, including across restarts.
- `send.image` accepts JPEG or PNG up to 10 MiB. Pass up to four sources in `images` and use `caption` for a text bubble immediately after them in the reply batch. Web GIF and WebP images up to 10 MiB are converted to a still JPEG with `ffmpeg`. `send.file` accepts MP4 video up to 200 MiB. Video and JPEG or PNG images over 1 MiB need `ffmpeg` to make a preview.
- `send.audio` uses `ffmpeg` to encode AAC in M4A and measure the duration. The source and encoded audio are each capped at 20 MiB, within LINE's 200 MB audio limit. [LINE audio message reference](https://developers.line.biz/en/reference/messaging-api/#audio-message)
- Web JPEG and PNG images use the final URL after redirects when it is HTTPS and at most 2,000 characters. LINE uses the same URL for the preview when the image is at most 1 MiB. Larger images use a hosted preview.
- Hosted images, videos, audio, and previews use `/line/<id>/media/<token>` on the existing HTTPS ingress. Each hosted part has its own 192-bit random token and supports repeated GET and HEAD requests. Media survives restarts in the workspace under `data/platform-line/adapter-<encoded-id>/`. The default retention is 14 days, with a 1 GiB cap per adapter that evicts the oldest files first. Logs record direct delivery and served or missed requests without URLs or tokens.
- `sticker.search` uses the bundled catalog of 456 official stickers, with package keywords and action keywords for common stickers. The catalog was fetched on 2026-11-27. [LINE Messaging API sticker list](https://developers.line.biz/en/docs/messaging-api/sticker-list/)
- The adapter fetches static PNGs for received stickers from LINE's unofficial sticker CDN (`stickershop.line-scdn.net`), without channel credentials. If an image is unavailable, the agent still receives the sticker placeholder and any keywords from LINE.
- Non-text inbound messages appear as type placeholders. Standby messages and messages without a sender ID are ignored.
- Tap **Approve** or **Deny**. If the quick replies disappear or your client only displays the text, quote the approval prompt and reply with “approve” or “deny” (“同意” or “拒絕” for Traditional Chinese). The gateway checks who is allowed to decide, including in groups and rooms. LINE sends the decision as a new text message, using the tap's reply token when available. See the [gateway approval and scheduling rules](../../README.md#approvals-and-schedules).
