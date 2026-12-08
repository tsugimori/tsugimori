# @tsugimori/context

Builds the context blocks an agent receives for a chat turn: framework guidance, workspace and chat rules, the skill catalog, the rolling summary, and recent messages in the shared message model. It also resolves per-chat working directories inside the workspace.

For the user-facing behavior, see [Memory and context](../../docs/memory-and-context.md).

## Where it fits

`@tsugimori/core` creates one `ContextAssembler` per gateway and calls it for every agent task, including scheduled ones. Core adds memory notes, supplements, and turn-specific blocks around the assembled entries, records them in the task record, and passes them to the agent connector.

The package depends on `@tsugimori/plugin-sdk` for the `ContextBlock`, `ContextMessage`, and `ChatRef` types, and on `@tsugimori/storage` for the `Store` interface it reads messages and albums from. It does not write to storage. Rolling summaries come from a `SummaryProvider` that core implements.

## Public API

| Export                                    | Purpose                                                                                                                                                                 |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ContextAssembler`                        | Assembles guidance, rules, skills, summary, and messages for a `ContextRequest`. Also resolves chat working directories and skill directories.                          |
| `ContextRequest`                          | Input for one assembly: chat, platform kind, locale, owner ID, sender grants, `recentMessages`, `throughSeq`, and optional `afterSeq`, incognito, and history settings. |
| `AssembledEntry`                          | An assembled block with its reference (rule path, skill versions, system block name, summary revision, or message sequence and revision) for execution records.         |
| `SummaryProvider`                         | Interface that returns the current summary block and the sequence it covers.                                                                                            |
| `messageContext`                          | Converts a stored message row into a `ContextMessage` with sender, time, attachments, reply target, reply chain, and mention flags.                                     |
| `messageAlbumLookup`, `albumAttachments`  | Group album members so a message's attachments carry album-wide indexes.                                                                                                |
| `skillFrontmatter`                        | Validates `SKILL.md` frontmatter for a folder name and returns its description and declared tools.                                                                      |
| `pathId`, `chatSkillsDirectory`           | Encode adapter and chat IDs as workspace path segments, and return a chat's `skills` directory.                                                                         |
| `guidelineBlock`, `privateGuidelineBlock` | Framework guidelines for regular and incognito turns.                                                                                                                   |
| `authorizationBlock`                      | Framework authorization guidance.                                                                                                                                       |
| `replyLanguageBlocks`                     | Reply-language guidance for the `en` and `zh-TW` locales.                                                                                                               |
| `readsEveryMessageBlock`                  | Guidance for chats that send every message to the agent.                                                                                                                |
| `guidelineFileBlock`                      | Wraps a rule file's content in a labeled block with the right trust level.                                                                                              |

## Context assembly

`assembleGuidance` returns the parts that make up the session instructions, in this order:

1. Framework guidelines (`guidelines`, or `private-guidelines` for incognito turns) and authorization guidance.
2. Reply-language guidance when the locale is `en` or `zh-TW`.
3. The bot's identity on the platform, when the adapter reports a display name or username, and the every-message note when the chat triggers on every message.
4. The adapter's `agentGuidance`, passed as `platformGuidance`, as a stable trusted `platform` entry.
5. Workspace rule files `AGENTS.md`, `SOUL.md`, `WORDING.md`, and `platform-guides/<kind>.md`.
6. The workspace skill list, then the chat skill list.
7. Chat rules: Markdown files directly in `chats/<adapter-id>/<chat-id>/rules/`, sorted by name.

`assembleWithRefs` adds history to the guidance:

- On a fresh session (no `afterSeq`), it loads the summary from the `SummaryProvider` unless history is disabled or the turn is incognito. When a summary cursor applies, raw history after it may grow to `recentMessages + 40` messages.
- On a resumed session (`afterSeq` set), it omits chat rules, which the session already has, and loads only messages after `afterSeq`.
- It adds each message as a history or new-input block, marked `owner` or `member` trust by asking `isOwner` about the sender's native user ID.
- When the sender of the current message is not the owner and has operator grants, it adds a turn note that the owner has already authorized actions within those grants.

Workspace files and workspace skills are `stable` blocks so connectors can keep them in a cached system prompt. Chat rules and chat skills carry `member` trust.

Rule files are read with `O_NOFOLLOW` and must resolve to their own path, so symlinks are ignored. File content is cached by device, inode, modification time, and size.

## Skills discovery

The skill catalog scans `skills/` and the chat's `skills/` directory. A skill is valid when:

- Its folder name is lowercase and hyphenated (`^[a-z0-9]+(-[a-z0-9]+)*$`) and does not start with `.`.
- `SKILL.md` is a regular file, not a symlink, and starts with `---` frontmatter.
- Every frontmatter line is a single-line `key: value` pair. The frontmatter has a `name` equal to the folder name and a single-line `description`, each appearing once; other keys are ignored.
- An optional `tools` line lists the tools the skill covers, separated by commas, such as `tools: web.fetch, job.start, WebSearch`. Each name uses letters, digits, `_`, `.` and `-`; an empty or malformed entry makes the skill invalid.

`ContextAssembler.skillTools(workspace, chat)` returns the skills that declare tools, resolved like `skillDirectory`: a chat skill replaces a workspace skill of the same name, even when only the workspace copy declares tools.

The catalog truncates descriptions to 200 characters, lists at most 50 skills sorted by name, and lets a chat skill override a workspace skill with the same name. Invalid skills are logged as `skills.invalid` and the cap as `skills.cap_exceeded`. Each skill's version is the SHA-256 of its `SKILL.md`, which feeds the session instruction hash.

## Chat working directories

`ContextAssembler.workdir(chat)` returns `chats/<adapter-id>/<chat-id>` under the workspace, creating it if needed. `pathId` (from the plugin SDK) percent-encodes every special character, including `:`, and encodes `.` and `..`, so every chat gets one directory that stays inside the workspace. The same helper names person memory files and the adapter part of permission keys.
