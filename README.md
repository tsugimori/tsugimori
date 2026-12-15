# Tsugimori

Tsugimori is a self-hosted gateway that connects chat platforms to AI agents. It routes messages from Telegram, LINE, Microsoft Teams personal chats, and Discord to a Claude or Codex agent, decides who may trigger the agent and approve its actions, and runs agent commands in a per-chat sandbox. SQLite stores chat history, sessions, approvals, schedules, and traces, and a launcher keeps the installation up to date.

## Features

- **Chat platforms**: Telegram, LINE, Teams Personal, and Discord, with any number of instances per workspace.
- **Agents**: Claude (Agent SDK) and Codex, selectable per chat with `/model`, `/thinking`, and `/fast`.
- **Permissions**: an owner per platform, allowlisted chats, delegated operator grants, and approval cards for sensitive actions.
- **Memory and context**: workspace and chat rules and skills, global, chat, and personal memory, rolling summaries, and history search.
- **Sandboxed execution**: rootless Podman or bubblewrap per chat, with a guarded network proxy and approved packages.
- **Web capabilities**: native search, guarded fetch and download, video and audio inspection, and a Chromium browser with logged-in profiles, Bitwarden sign-in, and owner handoff, plus read-only IMAP mail search for verification codes and links.
- **Schedules**: one-time, interval, and cron reminders and agent tasks.
- **Operations**: guided setup from chat or terminal, an admin web console, Cloudflare Tunnel ingress, health checks, and approved self-updates with rollback.

## Quick start

Run the installer as the user who will run the gateway, on Debian or Ubuntu (x64 or arm64) with `curl` and `sudo`:

```sh
curl -fsSL https://raw.githubusercontent.com/tsugimori/tsugimori/main/install.sh | sh
```

The installer prints a plan, then installs the system packages, a private Node.js runtime, the app, a workspace, and a user service. It then offers Telegram setup and an agent, so have your Telegram bot token and numeric Telegram user ID ready. See [Operations](docs/operations.md#install) for installer flags and unattended installs.

When setup finishes, send `/status` to the bot in a direct message, then send any message to start a conversation.

Next steps:

- [Add more platforms and agents](docs/guided-setup.md) with `/setup add`.
- [Let people in a group use the bot](docs/chat-commands.md) with `/allowlist add` and operator grants.
- [Tune the workspace](docs/configuration.md) in `tsugimori.json`.

## Documentation

| Guide                                            | Read it to                                                                         |
| ------------------------------------------------ | ---------------------------------------------------------------------------------- |
| [Operations](docs/operations.md)                 | Install, run, monitor, back up, and upgrade a deployment.                          |
| [Guided setup](docs/guided-setup.md)             | Add, sign in, pair, and remove platform and agent instances.                       |
| [Configuration](docs/configuration.md)           | Look up any `tsugimori.json` key and its default.                                  |
| [Chat commands](docs/chat-commands.md)           | Use slash commands, delegate operators, and approve agent actions.                 |
| [Memory and context](docs/memory-and-context.md) | Understand the workspace, rules, skills, memory, sessions, summaries, and records. |
| [Messages and media](docs/messages-and-media.md) | Control how replies, attachments, images, audio, and stickers are delivered.       |
| [Web tools](docs/web-tools.md)                   | Configure agent search, fetch, download, and media inspection.                     |
| [Contributing](CONTRIBUTING.md)                  | Build, test, and change the code.                                                  |

## Repository layout

Core packages live in `packages/`. Official plugins live in `plugins/` and build on the plugin SDK.

| Package                                               | Purpose                                                                    |
| ----------------------------------------------------- | -------------------------------------------------------------------------- |
| [`core`](packages/core/README.md)                     | Gateway runtime: tasks, triggers, commands, approvals, setup, agent tools. |
| [`cli`](packages/cli/README.md)                       | The `tsugimori` command: `start`, `doctor`, `setup`, `pair`, and more.     |
| [`launcher`](packages/launcher/README.md)             | Bootloader and self-update with A/B slots and rollback.                    |
| [`runner`](packages/runner/README.md)                 | Runs lead agents for delegated requirements on this or another machine.    |
| [`config`](packages/config/README.md)                 | Loads, validates, and watches `tsugimori.json`.                            |
| [`auth`](packages/auth/README.md)                     | Owners, operator grants, and approval decisions.                           |
| [`context`](packages/context/README.md)               | Message model, skill discovery, and agent context assembly.                |
| [`scheduler`](packages/scheduler/README.md)           | Schedules, triggers, approval thresholds, and the schedule tools.          |
| [`ingress`](packages/ingress/README.md)               | Publishes webhooks, the console, previews, and handoff on public hosts.    |
| [`egress`](packages/egress/README.md)                 | Guarded outbound HTTP, the sandbox proxy, and SOCKS5 routes.               |
| [`storage`](packages/storage/README.md)               | Storage interfaces shared by the gateway and plugins.                      |
| [`storage-sqlite`](packages/storage-sqlite/README.md) | SQLite storage, migrations, and record retention.                          |
| [`trace`](packages/trace/README.md)                   | Timing traces with secret redaction.                                       |
| [`plugin-sdk`](packages/plugin-sdk/README.md)         | Contracts and helpers for writing plugins.                                 |

| Plugin                                                                 | Purpose                                                           |
| ---------------------------------------------------------------------- | ----------------------------------------------------------------- |
| [`platform-telegram`](plugins/platform-telegram/README.md)             | Telegram bots via long polling.                                   |
| [`platform-line`](plugins/platform-line/README.md)                     | LINE Messaging API via signed webhooks and metered push.          |
| [`platform-teams-personal`](plugins/platform-teams-personal/README.md) | Teams Free chats on a personal Microsoft account.                 |
| [`platform-discord`](plugins/platform-discord/README.md)               | Discord bots via the gateway, in servers, threads and DMs.        |
| [`agent-claude-sdk`](plugins/agent-claude-sdk/README.md)               | Claude through the Agent SDK and its bundled CLI.                 |
| [`agent-codex`](plugins/agent-codex/README.md)                         | Codex through the Codex App Server.                               |
| [`exec-podman`](plugins/exec-podman/README.md)                         | Rootless Podman sandbox with Debian package manifests.            |
| [`exec-local-sandbox`](plugins/exec-local-sandbox/README.md)           | Bubblewrap sandbox with per-chat isolation and network modes.     |
| [`browser-chromium`](plugins/browser-chromium/README.md)               | Anonymous and logged-in Chromium browsing for agents.             |
| [`handoff-selkies`](plugins/handoff-selkies/README.md)                 | Owner view and control of the browser display.                    |
| [`bitwarden`](plugins/bitwarden/README.md)                             | Vault-backed sign-in and sign-up in the logged-in browser.        |
| [`yt-dlp`](plugins/yt-dlp/README.md)                                   | Video and audio extraction for `web.media`.                       |
| [`mail-imap`](plugins/mail-imap/README.md)                             | Read-only IMAP mailbox search for verification mail and codes.    |
| [`tunnel-cloudflare`](plugins/tunnel-cloudflare/README.md)             | Cloudflare Tunnel ingress and time-limited previews.              |
| [`web`](plugins/web/README.md)                                         | Admin console for chats, tasks, traces, approvals, and schedules. |

Other directories: [`schema/`](schema/tsugimori.schema.json) holds the configuration JSON Schema, [`examples/workspace/`](examples/workspace/tsugimori.json) an example workspace, and [`deploy/`](deploy/tsugimori.service) an example systemd unit.

## License

[MIT](LICENSE)
