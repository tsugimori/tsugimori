# Guided setup

Guided setup adds agents, platforms, workspace plugins and ingress to a running workspace, signs them in again, and removes them. This guide is for workspace owners and for operators with the `setup` system grant. It also covers how a platform gets its owner.

Run setup from chat with `/setup`, or from a terminal with the CLI. In a deployment, run CLI commands as `corepack pnpm exec tsugimori <command>` under the gateway's OS account.

## Owners and pairing

Each platform instance has an owner, identified by native platform user ID. The owner runs every command and approves agent actions; see [Chat commands](chat-commands.md#command-reference).

Set owners in `owner` in `tsugimori.json`, keyed by adapter ID or by platform kind. An adapter ID entry takes precedence over a kind entry, and a configured owner takes precedence over a paired one. An entry is one ID or a list of IDs; every listed ID is an owner, and the first one is the primary owner who receives notices, private cards, and direct messages. See [Owner](configuration.md#owner).

```json
{
  "owner": {
    "telegram": ["123456", "654321"],
    "line-main": "U0123456789abcdef"
  }
}
```

Pairing writes a single owner, and a guided setup step that asks for the owner replaces the entry with the one ID it is given.

Without a configured owner, claim ownership with a pairing code:

1. For the first owner, create a code in a terminal:

   ```sh
   corepack pnpm exec tsugimori pair ./ws --adapter <id>
   ```

2. Send the printed `/setup pair <code>` line to the new bot in a direct message within 24 hours.

Issuing a new code for the same adapter replaces the previous one. Pairing or configuring an owner invalidates any pending code. The gateway records pairing codes in history as `[redacted]`.

Once you own one platform, you can pair others from chat:

- When an owner adds a platform from chat, the gateway sends its pairing code privately once the unowned platform attaches.
- An owner can send `/setup pair new <id>` in a direct message to a bot they own to issue a replacement code. The reply includes a link to the new bot when the platform provides one.
- An operator with the `setup` system grant can run `/setup pair new <id>` in any chat. The code goes to the owner's direct message on the [primary platform](operations.md#owner-notices), never to the operator.

## Add an instance

| Where    | Command                                                                                                 |
| -------- | ------------------------------------------------------------------------------------------------------- |
| Chat     | `/setup add <agent\|platform> <kind> [--id <id>]`                                                       |
| Terminal | `corepack pnpm exec tsugimori add <agent\|platform> <kind> [--id <id>] [--dir <dir>]`                   |
| Terminal | `corepack pnpm exec tsugimori setup <agent\|platform> <kind> [--id <id>] [--dir <dir>]` (same as `add`) |

Send `/setup add` or `/setup add agent` without the rest to pick from the installed plugins. Platforms that need a public webhook, such as LINE, are marked until ingress passes its probe; setup stops with a pointer to `/setup add ingress` or `/ingress check` while the webhook is not reachable. When ingress is set up without a webhook hostname, chat setup for such a platform first asks for the public webhook hostname and verifies it. The platform's declared label names it in these messages. LINE setup then sets the channel's webhook URL in LINE itself, and the LINE platform sets it again whenever it starts with a different URL, so the URL is never entered by hand; see [LINE](../plugins/platform-line/README.md#setup).

Workspace plugins such as [Bitwarden](../plugins/bitwarden/README.md) and [IMAP mail](../plugins/mail-imap/README.md) are set up with `/setup add <plugin>` or `corepack pnpm exec tsugimori add <plugin> [--dir <dir>]`. Workspace plugin setup is owner-only.

### Instance IDs

Without `--id`, setup first asks for an instance name. Reply `default` or `-` to accept the suggestion:

| Category | ID                                                                                                                                 |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Platform | `<kind>-<name>` with the full platform kind, such as `telegram-main` or `line-5d1dc2`. The suggested name is random six-digit hex. |
| Agent    | The name itself. The suggestion is the plugin kind, or `<kind>-2`, `<kind>-3` and so on when taken.                                |

Names and IDs start with a letter, digit or underscore and may contain letters, digits, `_`, `.` and `-`. Agent and platform IDs never contain `:`, and the configuration rejects one that does. `--id` takes the full platform ID, such as `--id teams-personal-work`, and setup and the configuration reject an ID that does not start with its kind. The ID appears in paths and credential names. An ID shared by an agent and a platform is ambiguous for `/setup login`; rename one instance first.

### Follow the wizard

The wizard begins with a plan showing the steps, what each one asks for, and when it saves credentials and configuration. Follow numbered progress in the conversation where you started and reply directly to each prompt. On platforms that can edit and delete messages, the plan and current step stay in one status message that is removed once the result is sent.

Guided setup offers buttons for preset answers on supported platforms and shows typed choices on LINE, Teams Personal and in the terminal. Only one guided setup runs at a time; a second request is refused until the first finishes or is cancelled.

### Secret prompts

Secret prompts go to the person running setup in a direct message and name the conversation where setup started. When the owner runs setup in a group, the prompt goes to the owner's direct message on the [primary platform](operations.md#owner-notices), or on the group's platform with `notifications.privatePlatform` set to `"origin"`; the answer is saved for the platform or plugin being set up. An operator's prompts go to the operator's direct message on the group's platform. Reply to the prompt in that direct message. The gateway excludes secret replies from message history and attempts to delete them where the platform supports it. Messages that look like a bot token or Claude setup token are treated the same way in any chat. If the person running setup pastes a secret outside the direct message, the gateway deletes it where possible and asks for it in the direct message. In an interactive terminal, secret input is hidden.

### Resume or cancel

Owners can rerun an interrupted `/setup add` with the same ID to resume from its saved checkpoint. Delegated setup starts a fresh sign-in when rerun. Rerun `/setup login` to start a fresh sign-in.

To cancel, send `/cancel` in the chat where setup started, or in the direct message with the pending secret prompt. In a terminal, enter `/cancel` or press Ctrl+C. The cancel notice lists any credentials already saved in that run. The owner can also cancel a setup an operator started.

## Sign in again

| Where    | Command                                                       |
| -------- | ------------------------------------------------------------- |
| Chat     | `/setup login <id>`                                           |
| Terminal | `corepack pnpm exec tsugimori setup login <id> [--dir <dir>]` |

Run a platform's sign-in from a different platform or the terminal, so the result can reach you if the target receiver restarts. Setup refuses `/setup login` for the platform you are using.

During sign-in, the instance keeps its current credentials while sign-in and approval are pending. Setup installs the confirmed candidate in the instance's private home, tests it, and restores the previous file if validation or startup fails. The confirmation shows both accounts when setup can identify them and they differ.

The running gateway saves the new settings and restarts the instance in one configuration update, and does the same when it restores the previous login. The configuration watcher applies other edits of `tsugimori.json` only before or after that update, so it never restarts the instance with half-saved settings. A terminal sign-in asks the running gateway to do this through its control socket; without a running gateway it only saves the settings.

## Delegated setup

An operator with the `setup` system grant can run `/setup add`, `/setup login` and `/setup remove`, including signing in and entering credentials in a direct message. Setup stages their credentials and settings, then saves or activates them after every step and check passes, without a separate owner approval.

- A delegated setup never sets or changes an instance owner; the pairing code goes to the owner.
- Cancelling the setup, or revoking the operator's `setup` grant, before the final save discards the candidate.
- A plugin whose sign-in cannot be staged refuses delegated setup.
- Ingress setup and workspace plugin setup stay owner-only.

## Set up ingress

Ingress publishes the webhook and other public endpoints. Only the owner can set it up.

| Command                         | Effect                                                                        |
| ------------------------------- | ----------------------------------------------------------------------------- |
| `/setup add ingress [provider]` | Configures an ingress provider. Without a provider, lists the available ones. |
| `/setup login ingress`          | Replaces the configured provider's credentials.                               |
| `/ingress [check]`              | Shows publications and the webhook probe, or rechecks them.                   |

See the [ingress README](../packages/ingress/README.md) and the [Cloudflare Tunnel plugin](../plugins/tunnel-cloudflare/README.md).

## Add a runner

A runner works on requirements that the agent hands to it, on this host or another machine. `/setup add runner`
(owner only) states the steps, offers both places and asks which of `gh` and `glab` to install in the runner's image;
another machine needs ingress first. When the new runner connects with `gh` that is not logged in, the owner's DM asks
whether to log it in now, with **Log in** (the `/setup login <runner> gh` device flow) and **Skip** buttons; skipping
completes pairing, and `/setup login <runner> gh` logs it in later. `/setup login <runner>`
signs a runner in to Claude through the owner's DM, `/setup login <runner> gh` signs its `gh` in with a device flow,
`/setup runner <runner> host-gh on|off` shares the gateway host's `gh` with its `pr` jobs, and
`/setup remove runner <id>` removes one. See
[Runners](runners.md).

## Credentials

Guided setup saves credentials to private files: mode `0600` inside private homes with mode `0700`.

| Instance                      | Credential file                                                       |
| ----------------------------- | --------------------------------------------------------------------- |
| Telegram, LINE                | `data/adapters/<id>/home/credentials.json`                            |
| Teams Personal                | `data/adapters/<id>/home/refresh-token.json`                          |
| Claude setup token or API key | `agents/<id>/home/credentials.json`                                   |
| Codex CLI sign-in             | `auth.json` in the agent's configured home                            |
| Claude CLI sign-in            | `.credentials.json` in the agent's configured home                    |
| Ingress provider              | `data/ingress/<provider>/home/credentials.json`                       |
| Workspace plugin              | `runtime/plugins/<plugin>.json`, with `runtime` next to the workspace |

Paths are relative to the workspace unless noted. An agent's home defaults to `agents/<id>/home`. A credential home cannot be the workspace root or sit under `chats/`. To use a home outside the workspace, configure an absolute path to a private directory owned by the service user; setup can create it with mode `0700` under an existing parent.

Options such as `tokenEnv` name a credential. The gateway reads the saved value first and falls back to the variable of that name in the process environment. Container deployments can supply credentials through the service environment instead of setup.

## Remove an instance

| Where    | Command                                                                            |
| -------- | ---------------------------------------------------------------------------------- |
| Chat     | `/setup remove <platform\|agent> <id>`                                             |
| Terminal | `corepack pnpm exec tsugimori remove <platform\|agent> <id> [--dir <dir>] [--yes]` |

Send `/setup remove` or `/setup remove agent` without the rest to list removable instances; the list explains why the current platform or the default agent cannot be removed. The bot shows the removal plan. Confirm within 10 minutes: press **Delete** on platforms with buttons, or reply to the plan with `yes`. **Cancel**, any other reply, or `/cancel` cancels. The CLI prints the plan and prompts unless you pass `--yes`. When the gateway is running, run the CLI under the gateway's OS account.

Before removing:

- Cancel any active setup for that instance.
- To remove the platform you are using, switch to another platform or use the CLI.
- To remove the default agent, first set `defaultAgent` to another enabled agent in `tsugimori.json`. Without an explicit setting, the first enabled agent is the default.

When you confirm, removal checks the plan again and stops without changing anything if the configuration or the data it would delete changed; run the command again to review the new plan. The `trace_spans` count is not part of that check, because activity on the instance keeps adding diagnostic spans until it is detached.

The gateway detaches the instance without a restart and removes its configuration entry, its stored data, and its `owner` entry when no other platform relies on it. Chats whose agent override pointed at a removed agent fall back to the workspace default. Credentials and runtime directories that other configured instances use are kept, and credentials supplied through the process environment stay there; the plan lists them.

### Removal backups

Removal saves a backup under `data/backups/remove-<category>-<id>-<timestamp>/` before changing anything:

| Entry                    | Contents                                                                                                                                                                  |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tsugimori.db`           | A SQLite snapshot taken before removal.                                                                                                                                   |
| `entry.json`             | The removed configuration entry and its owner mapping.                                                                                                                    |
| `chat-defaults-<n>.json` | Each chat agent settings file that was changed.                                                                                                                           |
| `directory-<n>/`         | The removed instance's directories, moved in. For a platform, these are its chat directories and `data/adapters/<id>/` with its credential home, hosted media, and state. |

Configured homes must be on the same filesystem as the backup so removal can move them. The backup includes credentials and chat data, so keep it private, and delete it once you are satisfied with the removal. If removal stops partway through, its report lists the completed steps and the backup path so you can check what changed.
