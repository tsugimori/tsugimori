# Tsugimori documentation

These guides cover topics that span several packages and plugins. Each package and plugin also documents itself in its own README; the [repository layout](../README.md#repository-layout) links all of them.

## Guides

| Guide                                       | Covers                                                                                                                                            |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Operations](operations.md)                 | Installer and flags, installation layout, running the service, health checks, logs, backups, and upgrades.                                        |
| [Guided setup](guided-setup.md)             | Owners and pairing, `/setup add` and `/setup login`, credential files, and removing instances.                                                    |
| [Configuration](configuration.md)           | Every `tsugimori.json` key with its default, live reload, and changing settings from chat.                                                        |
| [Chat commands](chat-commands.md)           | Every slash command, who may run it, operator grants, permissions files, and approvals.                                                           |
| [Memory and context](memory-and-context.md) | Workspace layout, rules and skills, memory, sessions and parallel tasks, summaries, history, retries, records.                                    |
| [Reply review](reply-review.md)             | Background review of the agent's replies: scope, when it runs, its input and evidence cap, review cards, framework issues, and the weekly budget. |
| [Messages and media](messages-and-media.md) | Reply delivery, reply language, attachments, sending images, files, and audio, and stickers.                                                      |
| [Web tools](web-tools.md)                   | Agent web policy, native search, `web.fetch`, `web.download`, and `web.media`.                                                                    |
| [Tickets](tickets.md)                       | Ticket work chats, how chat messages join tickets, open questions, forwarded evidence, member access, `/tickets`, and the `ticket.*` tools.       |
| [Runners](runners.md)                       | Adding runners, how a lead agent works on a requirement, query jobs, the `job.*` tools, `/jobs`, the Claude login, updates, and removal.          |
| [Chat replay](replay.md)                    | Developer harness that replays an exported thread through the real pipeline and measures ticket routing, ticket context size, and latency.        |

## Where to start

- **New deployment**: [Operations](operations.md#install), then [Guided setup](guided-setup.md).
- **Running a group chat**: [Chat commands](chat-commands.md), especially [Operators and grants](chat-commands.md#operators-and-grants).
- **Shaping the agent's behavior**: [Memory and context](memory-and-context.md).
- **Tracking development and operations work**: [Tickets](tickets.md).
- **Adding a platform or agent**: the plugin's README, for example [Telegram](../plugins/platform-telegram/README.md), [Discord](../plugins/platform-discord/README.md) or [Codex](../plugins/agent-codex/README.md).
- **Writing a plugin**: [Plugin SDK](../packages/plugin-sdk/README.md) and [Contributing](../CONTRIBUTING.md).
