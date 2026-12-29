# Teams Personal

The Teams Personal plugin connects a dedicated Microsoft personal account to the gateway through Teams Free (`teams.live.com`). It handles direct and group chats, images, files, reactions, typing, and presence, and signs in with a device code.

## Requirements

- A dedicated Microsoft personal account for the bot.
- A separate personal account that you use to message the bot as the owner.
- Another connected platform or a terminal to run sign-in. Run platform sign-in from a different platform or the terminal so the result can reach you if the Teams receiver restarts.

## Setup

1. From another connected platform, run:

   ```text
   /setup add platform teams-personal --id teams-personal-home
   ```

   In a terminal, run:

   ```sh
   corepack pnpm exec tsugimori add platform teams-personal --id teams-personal-home --dir ./ws
   ```

2. Open the Microsoft verification URL, enter the device code, and sign in as the account the bot should use.
3. Confirm the account's display name and MRI when prompted.
4. Pair the owner through Teams using the usual pairing flow. See [Guided setup](../../docs/guided-setup.md).

### Sign in again

Run `/setup login teams-personal-home` from another platform, or in a terminal:

```sh
corepack pnpm exec tsugimori setup login teams-personal-home --dir ./ws
```

The receiver keeps using its current login until you confirm the account. If the replacement receiver fails to start, setup restores the previous credentials and account. After a cancellation, run the command again to start a fresh attempt. The owner can confirm an account change. An operator with the `setup` system grant can refresh the configured account.

## Configuration

Setup writes the platform entry. A minimal entry looks like this:

```json
{
  "id": "teams-personal-home",
  "kind": "teams-personal",
  "options": { "accountMri": "8:live:example" }
}
```

| Key                  | Default    | Description                                                                |
| -------------------- | ---------- | -------------------------------------------------------------------------- |
| `id`                 | (required) | Unique among platform entries.                                             |
| `kind`               | (required) | `teams-personal`.                                                          |
| `enabled`            | `true`     | Set to `false` to detach the account.                                      |
| `options.accountMri` | (none)     | MRI of the confirmed account, in the form `8:<id>`. Setup writes this key. |

The refresh credential lives at `data/adapters/<id>/home/refresh-token.json` in the workspace. Keep that directory private. Changing accounts keeps the platform ID and its existing framework configuration.

## Features

| Feature   | Support                                                                                                                                                                                                                       |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Text      | Direct and group chats, native mentions and quoted replies, inbound edits and deletes, and text menus with typed choices. The adapter can update its own text menus and delete its own messages.                              |
| Images    | JPEG, PNG, GIF, and WebP inline images up to 5 MiB each. Outbound images are limited to 25 million pixels and share a message with the reply caption. They display within 400 × 250 pixels with the original aspect ratio.    |
| Files     | AMS originals and OneDrive or SharePoint shares for downloads. Outbound files are uploaded as AMS originals. The adapter limits both directions to 15 MiB per file.                                                           |
| Reactions | Outbound 👍 ❤️ 😆 😮 😢 😠 👎 🙌 🔥 ✋ 👊 ✔️ 👀.                                                                                                                                                                              |
| Typing    | Sends a Teams typing control every four seconds during a reply.                                                                                                                                                               |
| Presence  | Publishes Available while connected, refreshes activity every 60 seconds, and republishes on reconnect. Graceful shutdown removes this instance's endpoint. Other signed-in clients can affect the account's combined status. |

In Markdown messages, a blank line and the start of a title become one empty paragraph, however many blank lines the source has. A title is a heading or a paragraph that is one bold line. Lists become `<ul>` and `<ol>` with their nesting and written numbers, and table rows become bullet lists. An empty line (`<br>&nbsp;`) separates list items, because Microsoft documents `<br>` for chat messages but no margin styles. Text read back from Teams keeps the bullets and numbers and leaves out the added item spacing. Messages that are not Markdown keep their plain paragraphs.

Teams declares free outbound push and can edit and delete its own messages, so text that an agent writes before a tool call appears as a temporary progress message.

The adapter does not report the formatting Teams received, so the gateway's trace records the formatting of its messages as `not reported` (see [Check what a message showed](../../docs/messages-and-media.md#check-what-a-message-showed)).

The adapter's agent guidance tells the agent to tag people with a `[Name](teams://user?id=<sender id>)` link, because plain `@Name` text and `<at>` tags do not notify anyone. The plugin declares this link as its mention syntax, so the gateway treats it as a mention when it decides whether a new schedule needs approval and when it delivers a fixed reminder.

## Images and files

`send.image` accepts up to ten images per call. Teams includes the images, any tool `caption`, and the final reply text in the same message.

Teams Personal has no `send.audio`. Send audio as an original file with `send.file`.

OneDrive and SharePoint downloads use a separate Microsoft Graph token with the `Files.ReadWrite` scope. A Graph permission error is reported on the attachment download. The adapter restricts download hosts and rejects redirects. It recognizes up to 20 attachments per inbound message.

## Menus and confirmations

Command menus such as `/model` are text menus. Reply with the choice you want; the adapter updates the menu in place when you change pages or submenus.

Teams Personal has no choice buttons. Reply to an approval card with a decision word. When a card is declined and the agent no longer waits for it, the gateway edits the card to show `❌ Denied`. See [Declined approvals](../../docs/chat-commands.md#declined-approvals).

Operator grants that need the owner to press **Confirm access** cannot be confirmed in a Teams chat. See [Operators and grants](../../docs/chat-commands.md#operators-and-grants).

## Message recovery

At startup, the receiver loads up to 50 conversations with messages recorded by this adapter in the past seven days. On reconnect or reported message loss, it can scan up to five history pages per conversation, including chats observed since startup. Catch-up recovers only messages from the current startup onward.

If the result of a send is uncertain, the adapter checks history for the reserved client message ID and reports any remaining uncertainty.

## Checks and status

`tsugimori doctor` and `/status` report whether the saved sign-in matches the configured `accountMri`. When sign-in is required, the fix is to run `/setup login <id>` from another platform or the terminal.

## Limits

- The adapter has no inbound reaction event.
- The spacing of paragraphs and lists is covered by offline tests only and has not been checked on the phone and web clients.
- Presence supports only the framework's `online` and `offline` states. The gateway skips `idle` and `busy`, and the adapter rejects status text.
- Live uploads and downloads, Graph consent and share redemption, reaction rendering, typing visibility, menu edits, and presence behavior across clients are covered by offline tests only and still need verification with a Teams Free account.
- The plugin uses internal Teams web client endpoints that Microsoft can change independently of Tsugimori.
