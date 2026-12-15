# Agent guide

This file lists the project principles and development rules for anyone changing this repository, including coding agents and Tsugimori developing itself. For setup, checks, commit format, repository layout, and tests, follow [CONTRIBUTING.md](CONTRIBUTING.md).

## Product principles

- Put speed first. Do not add waits, extra round trips, or extra agent turns to the reply path, because a slow conversation is the failure this project exists to fix.
- Give the agent the context it needs to answer what the user actually means, including the replied-to message, its attachments, and the reply chain, because an off-topic reply is a failure.
- Design tools and flows so the agent can do several things at once, such as batched inputs or parallel calls, because each agent turn adds latency.
- Keep the fixed start of the agent context identical across turns and senders, for example the same tool list for the owner and for members, because a changing prefix breaks provider prompt caching and Codex threads.
- Keep the core small and ship features as plugins, including platforms, agents, sandboxes, the browser, handoff, and tunnels, so each one installs, fails, and is checked on its own.
- Keep the core platform-agnostic. A feature must not depend on one platform's mechanism, such as Telegram topics, because other platforms such as LINE cannot provide it.
- Let adapters declare what the platform can do and let the core decide behavior from those capabilities, and put shared services in the SDK or core, because otherwise every new platform repeats the same work.
- Use each platform's native features, such as rich text, buttons, polls, and message edits, and degrade gracefully where they are missing, because a lowest-common-denominator bot feels broken.
- Solve problems for the whole feature, not for one site, platform, or incident, because special cases do not cover the next one.
- Design for a general user installing from scratch, not for our own deployment, because guessing host paths or environment variables breaks everyone else.

## Permissions and safety

- Treat bots like any other sender in permission checks: they can trigger the agent, run commands, hold operator grants, and approve cards under the same owner, operator, and allowlist rules. Only loop prevention in `always` trigger mode and background memory may skip bot messages. Remove any other bot gate you find, because the owner tests and delegates through bots.
- Enforce permissions in code through the shared approval flow instead of a per-feature mechanism or prompt text, because prompts cannot hold a boundary and separate mechanisms drift apart.
- Ask for approval only for actions that affect other people, use notable resources, or carry real risk, because approving routine work makes the agent unusable.
- When the agent must wait for approval, tell the requester politely that the action needs a quick confirmation, without saying it was blocked by the owner, because blunt refusals from a person with authority feel hostile.
- Keep everything private by default: publish a host, file, or service only when the configuration names it, and fail closed when a check cannot run, because an opt-out exposure is easy to miss.
- Keep a chat's memory and history inside that chat. Only global memory that the owner adds and cross-chat reads that the owner requests may cross chats, and a person's own memory is visible to that person and to those with permission, because members expect a group's content to stay in the group.
- Keep untrusted message text separate from framework instructions in the agent context, because concatenated text lets members forge instructions.

## Records and failures

- Keep original messages; summaries are a lossy view, so the agent must still be able to search the originals.
- Record what is needed to debug a task, including the input sent to the agent, tool arguments and results, and the reason for every skipped reply, refusal, or block, and show it in the admin console, because a record with only times and IDs cannot explain anything.
- Store records compactly, for example only the new content of each turn, so they can be kept for a long time.
- Record every error in full, including its message, cause chain, and stack, after redacting secrets, in logs and traces, and keep chat text short, because short or missing errors made failures impossible to trace.
- Never fail or withhold silently. When the agent or gateway skips, blocks, or holds back something, tell the user why, because silence looks like a bug. Staying quiet is expected when the sender is not allowed to trigger the agent or the chat has turned triggering off; record those cases in `trigger_decisions` instead.
- Put retries in the framework, not in each agent or tool, so every agent recovers the same way.
- Start resource-heavy helpers such as containers or browsers on demand and stop them when idle, because an always-on service wastes memory on a small host.

## User-facing behavior

- Localize every user-visible gateway message in both `en` and `zh-TW` through the gateway's message catalogs, such as `packages/core/src/system-messages.ts`, instead of hard-coded prose, because the workspace `locale` must hold everywhere.
- Keep messages short and readable: lead with the result, label values, and put long technical detail after the summary.
- Avoid extra chatter, such as a separate "sent, waiting" message, but send separate topics as separate messages so each can be answered on its own.
- Prefer buttons and in-place edits over typed answers and new messages where the platform supports them, because they keep the chat clean.
- Show values the user copies, such as codes, IDs, and command names, as inline code, but leave argument descriptions as plain text.
- When setup text sends the user to an outside site or console, such as the Discord Developer Portal or BotFather, include a URL that opens that page, or the closest page with the steps from there when the exact one needs the user's own ID, because a page name alone leaves the user searching for it. `scripts/setup-links.test.mjs` flags setup text that names a known site without a URL; add new site names to its list.
- State every step of a multi-step flow, such as setup, before it starts, and let the user cancel it at any point.
- Design user-facing pages, including the admin console, for phones as well as desktops, because they are used from both.

## Scope and design

- Build only what the owner approved. A list of proposals, silence, or approval of a different item is not approval. After an approved change, report it and do not pick up unapproved items.
- Put in a spec only the components that were discussed. Raise a new component, provider, or option as a proposal first, because unapproved additions have to be removed again.
- Raise concerns, conflicts with earlier decisions, and side effects of a request before building, instead of building silently.
- Before designing a feature, study how comparable projects solve it, then implement it to this project's own standards instead of copying their code.
- Inside an approved task, decide minor details yourself and list the decisions in the report, so the work does not stall waiting for answers.
- Do not keep backward-compatibility layers. Change code, config, and data to the newest shape, and convert existing data once with a migration instead of deleting it, because compatibility paths accumulate and user data must survive.
- Verify claims against the code, the data, logs, or official documentation before stating them, and label anything you infer, because claims from memory have caused wrong decisions, such as an invented platform limit.
- Prefer the simplest design that meets the need. Drop options, state, and abstractions that can be derived or are not needed yet, and delete code that nothing uses.
- When you find a mistake in your own output, whoever finds it, find the instruction that failed to stop it and rewrite that instruction at the right level: fix the general cause instead of adding a narrow check for the last incident. Do not send a separate correction message in the chat, but do correct a record that holds the mistake, such as requirements, a ticket record or a lead's instructions, because a correction sent after the reply was read only adds another message, while the record is what later work reads.
- Name things for what they do, because a misleading name causes wrong use later.
- Ask for a decision only after you checked the messages, records, traces, code, and logs yourself and they still do not settle it, never ask in a reply, and write the proposal in plain language with concrete examples, the full picture, what you checked, and a diagram for structural changes, so the decision can be made from the proposal alone and the owner is never asked what the records already answer.

## Development workflow

- While you develop, run `corepack pnpm test:related`; run the full `corepack pnpm check` once before you open a pull request and make it pass, because the full suite on every change slows each update for everyone.
- Do not push a feature to `main` while the owner is still discussing it, because `main` deploys through self-update.
- Write Conventional Commits and fix a rejected message instead of bypassing the hook, as described in [CONTRIBUTING.md](CONTRIBUTING.md#commits).
- Run independent work in parallel, such as separate worktrees for separate changes, and do not leave approved work queued without starting it.
- Ship every change through the self-update path: push to `main` and let the launcher build, run the check or reuse a recorded full-suite pass for the same tree, switch, and roll back. Do not add deployment steps that only work from one machine, and make sure every file read at runtime, such as migrations, schema, and package exports, is part of the build.
- After a change is deployed, test it yourself in a test chat before you report it, and do not ask the owner to test what you can test. Test agent-facing changes on the agent they affect, and on both the Claude and Codex agents when their behavior can differ. If a part needs a person, say which part is untested.
- Do every step your own access allows, such as commands, settings, and update checks, instead of handing it to the owner.
- Update the documentation in the same change as the behavior. Keep plugin and package details in their own README and cross-cutting topics in [`docs/`](docs/README.md). When the docs and the code disagree, check what the code does, and raise logic problems for discussion instead of silently picking one.
