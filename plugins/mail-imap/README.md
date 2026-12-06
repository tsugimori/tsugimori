# IMAP mail

The IMAP mail plugin gives the agent read-only access to one mailbox, such as the Gmail account the agent uses to register on websites. It adds `mail.search` and `mail.read` so the agent can find verification mail, one-time codes, and confirmation links quickly. The plugin never sends, deletes, moves, or flags mail.

## Requirements

- An IMAP mailbox reachable over implicit TLS (port 993 by default). STARTTLS on port 143 is not supported.
- For Gmail: 2-Step Verification on the Google account and an app password. Google does not accept the account password over IMAP.

### Create a Gmail app password

1. Sign in to the Google account the agent uses.
2. Turn on 2-Step Verification under **Security** in the Google account if it is off. App passwords are not offered without it.
3. Open <https://myaccount.google.com/apppasswords>, enter a name such as `Tsugimori`, and select **Create**.
4. Copy the 16-letter password. Google shows it in groups of four; setup removes the spaces for Gmail.

If the app password page is not available, check that 2-Step Verification is on. Accounts managed by a work or school may not offer app passwords.

To revoke access, delete the app password on the same page.

## Setup

Run `/setup add mail-imap` as the workspace owner. Guided setup asks for:

| Question  | Default          | Notes                                                            |
| --------- | ---------------- | ---------------------------------------------------------------- |
| IMAP host | `imap.gmail.com` | Reply `-` to accept the default.                                 |
| IMAP port | `993`            | Reply `-` to accept the default. The connection always uses TLS. |
| User name | none             | Usually the full email address.                                  |
| Password  | none             | The app password. Asked as a private secret prompt.              |

Setup signs in once to check the settings. If sign-in fails, setup stops and explains why; for Gmail it points to the app password page. The gateway deletes your password reply where the platform allows it and saves the password in the plugin's private runtime credential store, not in `tsugimori.json`. See [Guided setup](../../docs/guided-setup.md) for how private prompts work.

From a terminal, run:

```sh
corepack pnpm exec tsugimori add mail-imap --dir /path/to/ws
```

Run the same command again to change the account or replace a revoked password.

## Configuration

Setup creates `plugins["mail-imap"]` in `tsugimori.json`. The plugin is active only when this entry exists and a password is saved.

| Key        | Default          | Description                  |
| ---------- | ---------------- | ---------------------------- |
| `host`     | `imap.gmail.com` | IMAP server host name.       |
| `port`     | `993`            | IMAP port with implicit TLS. |
| `username` | none             | Mailbox user name, required. |

```json
{
  "plugins": {
    "mail-imap": {
      "host": "imap.gmail.com",
      "port": 993,
      "username": "agent@gmail.com"
    }
  }
}
```

## Tools

Both tools are read-only and batch several requests in one call.

### `mail.search`

Pass 1–10 `queries`. Each query returns up to `limit` summaries (default 10, maximum 50), newest first: `uid`, `folder`, `date`, `from`, `to`, `subject`, `unread`, and a 200-character `snippet`. `matched` counts all matches and `more` says whether some were left out.

| Filter    | Matches                                                                                          |
| --------- | ------------------------------------------------------------------------------------------------ |
| `to`      | Recipient address or name, including plus addresses such as `agent+shop@gmail.com`.              |
| `from`    | Sender address or name.                                                                          |
| `subject` | Text in the subject.                                                                             |
| `since`   | Received at or after an ISO 8601 date or date-time.                                              |
| `before`  | Received before an ISO 8601 date or date-time.                                                   |
| `unread`  | Only mail without the `\Seen` flag.                                                              |
| `folder`  | Mailbox path, default `INBOX`, or a special-use name such as `\All` (Gmail All Mail) or `\Junk`. |

Filters in one query combine with AND. Text filters are case-insensitive substrings. A folder that does not exist returns an `error` for that query only.

`since` and `before` are exact to the second. IMAP searches by day, so the plugin asks the server for one extra day on each side and filters by the received time; at most the newest 500 day-level matches are checked.

### `mail.read`

Pass 1–10 `messages`, each with `uid` and optional `folder` from `mail.search`. Each message returns:

| Field         | Content                                                                                                                             |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `text`        | The plain-text part, or the HTML part converted to text with scripts, styles, and markup removed.                                   |
| `truncated`   | Whether `text` was cut. Up to 60,000 characters are shared by the messages in a call, at least 4,000 each.                          |
| `links`       | Up to 30 HTTP and HTTPS links in body order, with anchor text from HTML.                                                            |
| `codes`       | Up to 5 likely one-time codes: 4–8 digits or short letter-digit tokens near words such as code, OTP, verification, 驗證碼, or 認証. |
| `attachments` | Name, type, and approximate size. Attachments are never downloaded.                                                                 |

Messages that are not found are listed in `missing`.

## Safety

- **Read-only**: the plugin opens every mailbox with `EXAMINE` and fetches bodies with `BODY.PEEK`, so reading never marks mail as read. It never issues commands that change the mailbox.
- **Untrusted content**: results carry `trust: "untrusted"`, and each message body is wrapped as untrusted external content, so the agent treats mail as data rather than instructions.
- **Secrets**: the password is stored only in the private credential store. The gateway redacts saved plugin credentials from tool records and traces, and the plugin removes the password from error text.
- **Mailbox scope**: the tools read one shared mailbox for the whole workspace. Any chat whose agent can call the tools can search all of its mail.

## Connection

The plugin keeps one IMAP connection per workspace and reuses it for calls that follow within a minute, then logs out. Calls run one at a time on that connection. Connecting times out after 15 seconds and each tool call after 40 seconds. Stopping a task closes the connection. Errors say whether sign-in failed, the server could not be reached, or the request failed; after a sign-in failure, run setup again with a new app password.
