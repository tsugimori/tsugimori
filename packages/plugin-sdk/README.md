# @tsugimori/plugin-sdk

`@tsugimori/plugin-sdk` defines the contracts between the gateway and its plugins: platform adapters, agent connectors, tools, services, sandboxes, ingress providers, checks, and guided setup. Read this if you write or maintain a plugin.

## Where it fits

Every official plugin under `plugins/` imports framework contracts from this package and nothing from `@tsugimori/core`. The core packages depend on the SDK for the same types, so a plugin and the gateway agree on shapes without depending on each other. The SDK also ships shared helpers that several plugins need: Markdown parsing, attachment downloads, credential stores, hosted media, and contract tests.

The CLI registers the official plugins in `defaultRegistry()` in [`packages/cli/src/index.ts`](../cli/src/index.ts). A plugin's `name` is its key under `plugins` in `tsugimori.json`, where its options live.

## Entry points

| Import                                | Contents                                                                                                             |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `@tsugimori/plugin-sdk`               | `definePlugin`, all contracts and types, and the shared helpers listed in the API reference.                         |
| `@tsugimori/plugin-sdk/contract-test` | `checkAdapterContract`, `checkAgentContract`, and their fixtures, for plugin tests.                                  |
| `@tsugimori/plugin-sdk/hosted-media`  | `HostedMedia`, the instance-scoped media host used for platforms that fetch media by URL.                            |
| `@tsugimori/plugin-sdk/sandbox-local` | Helpers shared by the local execution backends: `createRelay`, `referenceMount`, `inside`, `existing`, `workerFile`. |

## Write a plugin

### A minimal plugin

A plugin is a default-exported `definePlugin(...)` call. This one adds a single read-only tool:

```ts
import { definePlugin, type ToolDefinition } from '@tsugimori/plugin-sdk';

const now: ToolDefinition<{ timeZone?: string }> = {
  name: 'clock.now',
  description: 'Return the current date and time.',
  readOnly: true,
  schema: {
    type: 'object',
    properties: { timeZone: { type: 'string' } },
    additionalProperties: false,
  },
  async run({ timeZone }) {
    return { now: new Date().toLocaleString('en-US', { timeZone }) };
  },
};

export default definePlugin({
  name: 'clock',
  tools: [now],
});
```

To ship it, create a workspace package under `plugins/`, depend on `@tsugimori/plugin-sdk`, and add the default export to `defaultRegistry()`.

### What a plugin can contribute

`PluginDefinition` fields are all optional except `name`. Combine the ones you need.

| Field                                                                    | Contributes                                                                                                            |
| ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `adapters`                                                               | Platform adapter factories, keyed by platform `kind`. See [Platform adapters](#platform-adapters).                     |
| `agents`                                                                 | Agent connector factories, keyed by agent `kind`. See [Agent connectors](#agent-connectors).                           |
| `tools`                                                                  | Static workspace tools.                                                                                                |
| `createTools(ctx)`                                                       | Workspace tools built from the plugin's current options.                                                               |
| `createTaskTools(ctx)`, `deferredTaskTools`                              | Tools built per chat task. See [Task tools](#task-tools).                                                              |
| `services`, `workspaceServices`, `webReaderServices`, `serviceAvailable` | Named services for other plugins. See [Services](#services).                                                           |
| `hooks`                                                                  | Lifecycle and event hooks. See [Hooks](#hooks).                                                                        |
| `execBackends`                                                           | `SandboxBackend` implementations for command execution.                                                                |
| `ingressProviders`                                                       | `IngressProvider` implementations. See [Ingress](#ingress).                                                            |
| `mediaExtractors(ctx)`                                                   | `MediaExtractor` implementations for `web.media`.                                                                      |
| `checks(ctx)`, `install(ctx, options)`                                   | Environment checks and installers. See [Checks](#checks-and-installers).                                               |
| `setupSteps`, `setupComplete`, `workspaceSetup`                          | Guided setup. See [Guided setup](#guided-setup).                                                                       |
| `configSchema`, `validateConfig`, `requiresConfig`                       | Validation of `plugins.<name>` options. With `requiresConfig`, the plugin is active only when `plugins.<name>` exists. |
| `credentialNames(entry)`                                                 | Names of the credentials an instance owns, so migration and removal can find them.                                     |
| `managedRuntimePaths`, `updateOnStartup`, `supportsStagedInstall`        | Managed runtimes. `updateOnStartup` runs the installer once in the background at gateway startup.                      |

Kind names are global. Use a distinct kind for each platform integration, such as `teams-personal` for Microsoft personal accounts.

### Enable and disable

Set `plugins.<name>.enabled` to `false` to disable a registered plugin. The gateway then skips its tools, task factories, extractors, services, and hooks. The gateway calls `createTools` and `mediaExtractors` for configured plugins.

### Runtime directory

`checks`, `install`, `createTools`, and `createTaskTools` receive `runtimeDir`, the plugin's directory at `<root>/runtime/<plugin-name>`. The runtime directory is a sibling of the workspace directory. The plugin creates it when it needs it.

### Checks and installers

`checks(ctx)` returns read-only `CheckItem`s with `id`, `title`, `status` (`ok`, `warn`, `fail`, or `info`), `detail`, and optional `fix`, `capabilities`, and `localized` text. A failed item can carry the `error` behind it, which the gateway records in full with secrets removed for logs and the owner, and `output`, the last lines a failed command printed, which `doctor` shows after the hint and chat messages leave out. Every user-visible check, including `ok` items that doctor and setup show, needs `localized['zh-TW']` with a `title`, a `detail`, and a `hint` when `fix.hint` is set; plugins keep their own `en`/`zh-TW` message objects because the SDK has no shared catalog. A zh-TW workspace never shows the English `fix.hint` for a translated check: without a translated `hint`, it shows `fix.command` or the translated `detail` instead. Return safe, public diagnostics in titles, details, and fixes, and list affected capabilities so the gateway can degrade features independently.

The gateway runs `checks` at startup, on config apply, and during `tsugimori doctor`, for enabled plugins that contribute tools or services and for configured workspace-setup plugins. Set `startup: true` on an item whose failure should hide the plugin's tools and task services. `/status` shows the failed check and its fix command when one is supplied. A successful recheck restores access. Running doctor in a gateway workspace updates the running gateway's tool health.

`CheckContext` provides `runCommand` and `fetch`. Use them, not globals, so tests can inject fakes for package managers, archives, and sign-in.

### Tools and approvals

A `ToolDefinition` has `name`, `description`, a JSON `schema`, and `run(args, ctx)`. Throw `ToolFailure` with a message written for the agent. Pass the underlying error as `{ cause }`: the tool call record and trace keep the error's name, message, code, stack, and cause chain, with secrets redacted. The agent sees the message followed by each cause's message and code, also redacted, but no stack, for example `Web page download failed — caused by: getaddrinfo ENOTFOUND example.invalid (ENOTFOUND)`. The same text goes into the per-item `error` of batched tools and the output of a failed background job. A message may use `setupCode()` marks, such as one shared with a chat reply: the chat shows the value as inline code, and the agent gets it as plain text. Any other error a tool throws reaches the agent the same way, with its own message and causes. In a batched item, any other error gives the tool's short per-item text followed by the error's message and causes, for example `Delivery failed — caused by: socket hang up (ECONNRESET)`. Aborts are not rewritten. Metadata changes how the gateway treats a tool:

| Field                      | Effect                                                                                                                                                                                                                       |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `deferred.summary`         | One line on when to use the tool and how people ask for it. Agents that support deferred tools list only the name and this line each turn and load the full definition when needed. Leave it unset for tools most turns use. |
| `readOnly: true`           | A call does not prevent an automatic retry of the agent turn. Native connector tool events and activity reports can carry the same metadata.                                                                                 |
| `webReader: true`          | The tool follows the agent's web-fetch policy, and URL queries and fragments are removed from recorded tool details.                                                                                                         |
| `incognito: false`         | The tool is not offered in incognito chats.                                                                                                                                                                                  |
| `details.redactResultUrls` | Applies the same result URL redaction regardless of the fetch policy.                                                                                                                                                        |
| `details.input`            | `'reason'` records only the trimmed, redacted `reason` argument. `'browserAction'` records browser action input.                                                                                                             |
| `details.result`           | `'browserSnapshot'`, `'browserScreenshot'`, or `'omit'` controls how results are recorded.                                                                                                                                   |
| `timeoutMs`                | How long the tool may run. Connectors that enforce a call timeout allow at least this value plus a margin.                                                                                                                   |
| `returnsImages: true`      | The tool may attach images with `toolResultWithImages`.                                                                                                                                                                      |
| `permission`               | Declares an approval: `action`, `resource(args, ctx)`, and optional `describe`, `authorize`, `preflight`, `targets`, `pendingSummary`, `reuseGrant`.                                                                         |

Inside `run`, a tool can ask for approval itself with `ctx.requestApproval(request)`. An `ApprovalRequest` names the `action` and `resource`. Put the complete reviewed content in `description` without shortening it: a string shows as one code block, and an `ApprovalText` shows as text with its `code` ranges as code blocks and its `quotes` ranges collapsed where the platform declares `collapsibleText`. When it is longer than a card holds, the card shows its start, or `preview` when given, and the gateway sends the [complete content](../../docs/chat-commands.md#long-content) before the card. Set `liveAction: true` when a saved grant must not authorize the action; the gateway then cancels a pending approval when the action ends or times out. Return `pendingApprovalResult` when a request stays pending: it tells the agent that the action is applied once confirmed, not to retry it or do it another way, to finish the rest of the request, and to say briefly that this part is waiting for confirmation. A pending result does not end the turn.

Set `image` to show an image with the card, as `{ data, mime, path }` with JPEG or PNG bytes and the workspace-relative file that holds them. The approval record keeps `path`, not the bytes. When the image cannot be prepared, set `image: { failed: reason }` instead; the gateway logs the reason and sends the text card. An image never blocks the approval: if the platform cannot show it or the upload fails, the gateway sends the text card.

For an owner-only tool without an approval card, offer the tool to everyone so the tool list stays the same for every sender, say "Owner only" in its description, and refuse other principals at the start of `run`. A workspace tool factory receives `isOwner(principal)` for this, as does a task tool factory; check `ctx.principal`, which is the sender of the message, the creator (or last editor) of a scheduled task, or the user whose task started a job. Declaring `permission` always asks for approval, so it does not fit this case. The IMAP mail plugin follows this pattern.

Offer a tool whose use depends on runtime state, such as an open browser tab or a running helper, from the start of the task as well, and refuse a call made too early with a `ToolFailure` that says what is missing. Decide whether to offer it from configuration only, so the tool list does not change during a session. Connectors list every tool they receive.

When a provider asks an agent connector to approve a native operation, such as a command, file change, or native web fetch, the connector must await `AgentIO.requestApproval` before the operation runs.

## Task tools

`createTaskTools(ctx)` runs once, when the gateway first builds tools for a chat task. Return `{ tools, dispose }`; `dispose` is optional. The task signal covers the task's lifetime, including agent retries. The gateway aborts the signal and awaits disposal when the task finishes, fails, or is stopped. List in `deferredTaskTools` the task tools that can be rebuilt to finish a persisted approval.

`TaskToolContext` provides:

| Member                                                                     | Purpose                                                                                                                                                           |
| -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `chat`, `taskId`, `signal`, `locale`, `options`, `workspace`, `runtimeDir` | Task and plugin context.                                                                                                                                          |
| `workdir(chat)`                                                            | Opens the chat's working directory.                                                                                                                               |
| `registerTemporaryFile(path)`                                              | Removes a file when the task ends.                                                                                                                                |
| `registerRedactor(fn)`, `redact(text)`                                     | Redacts text in browser output and browser tool details.                                                                                                          |
| `sendAllowed`, `webAllowed`                                                | The task's capabilities.                                                                                                                                          |
| `sendMessage(text)`                                                        | Sends to the task's chat under its delivery rules.                                                                                                                |
| `notifyOwner(text)`                                                        | Sends an owner notice to the owner's DM on the primary platform, falling back in config order.                                                                    |
| `jobs`                                                                     | Starts, completes, cancels, and lists background jobs for the task's chat. See [Background jobs](#background-jobs).                                               |
| `principal`                                                                | Whose rights the turn carries: the sender, a schedule's creator or last editor, or the user whose task started a job or asked for an update that wakes the chat.  |
| `isOwner(principal)`, `hasSystemGrant(principal, item)`                    | Authority checks, for example the `browser` system grant. `usesSignedInBrowser(ctx, ctx.principal)` combines them for the logged-in browser; call it on each use. |
| `getService(name)`                                                         | Resolves a service. See [Services](#services).                                                                                                                    |
| `updateOptions(fn)`, `reloadConfig()`                                      | Changes the plugin's options in `tsugimori.json` and reloads.                                                                                                     |

### Background jobs

`jobs.start({ provider, label, timeoutMs, run })` records a job for the task's chat and calls `run(signal)` without waiting. `run` resolves to `{ status, exitCode, output }`. For work that finishes elsewhere, omit `run` and report the result later with `jobs.complete(id, result)`; pass `cancel` to stop that work when the job is cancelled.

- `start` throws a `ToolFailure` when the chat already runs 4 jobs or the gateway 16.
- The timeout defaults to one hour and can be up to six hours.
- When a job ends, the gateway wakes the agent in the same chat as the user who started it, with the output tail marked as data. When the job ends before the turn that started it, the wake-up waits until that turn has ended and sent its reply, however the turn ends (replied, failed, or stopped), so the two replies arrive in order. A gateway restart in the meantime loses nothing: the wake-up is sent after the restart, because the starting turn no longer runs.
- `jobs.get`, `jobs.list`, and `jobs.cancel` only reach jobs of the same chat.
- A job started in a ticket work chat records the ticket in `ticketId`. A new requirements version of the ticket cancels its running jobs.
- In a ticket work chat only the owner's turns can start or cancel jobs; `start` and `cancel` throw a `ToolFailure` for other senders.

## Services

Publish services under unique names in `services`. A factory receives the current `chat`, `taskId`, and `signal`. Tools and task factories resolve a service with `getService(name)`. A workspace tool factory can check for a provider with `hasService(name)` and consult `webAllowed` before it offers its tools. Handle an unavailable service before doing work. For example, Bitwarden resolves `browser.credentials` when a login or sign-up tool runs.

Services listed in `webReaderServices` are offered only when web fetching is allowed. `serviceAvailable(name)` can hide a service at runtime.

Workspace services are available outside tasks, through `workspaceServices` and the lifecycle context's `getService`:

| Service           | Provider         | Use                                                                                                                                                                                                                                                                                                                                         |
| ----------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ingress`         | Gateway          | Publish a loopback HTTP(S) or WebSocket service. See [Ingress](#ingress).                                                                                                                                                                                                                                                                   |
| `web.routes`      | Gateway          | Use the configured egress. Call `resolve(hostname)` to select the current route for each connection through `@tsugimori/egress`; `undefined` selects direct egress. Use `onRefresh(proxy.refreshRoutes)` to refresh an active proxy when routes change, and call the returned function when the proxy closes.                               |
| `browser.sites`   | Chromium browser | The configured logged-in sites.                                                                                                                                                                                                                                                                                                             |
| `display.handoff` | Selkies handoff  | `display` names the X display. `controlUrl()` and `viewerUrl()` report the published streams. `begin(signal)` opens a handoff and returns its URL and an `end()` action. `ownerActive()` reports whether a control client holds the display. `onOwnerChange(listener)` subscribes to ownership changes and returns an unsubscribe function. |

Task services defined by official plugins are `browser.credentials`, `browser.downloads`, and `browser.mediaCookies`; their types are in `PluginServices`.

## Hooks

Register hooks in `hooks` by event name. Each hook is either `{ mode: 'sync', timeoutMs, run }` or `{ mode: 'async', run }`, and `run(event, signal)` receives the event and an abort signal.

| Event                                                | Runs                                                                                                                                      |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `config.applied`                                     | After the initial configuration and each reload. Configure resources from the plugin's current `options`.                                 |
| `gateway.started`                                    | Once, after the initial configuration and gateway startup. Start gateway-wide work here.                                                  |
| `gateway.stopping`                                   | During shutdown, and when config disables an active plugin. Close resources here. On disable, the hook receives the last enabled options. |
| `inbound.received`, `trigger.decided`                | For each inbound message and its trigger decision.                                                                                        |
| `context.assembled`, `agent.before`                  | Before an agent run.                                                                                                                      |
| `tool.before`, `tool.after`                          | Around each gateway tool call.                                                                                                            |
| `outbound.before`, `outbound.sent`                   | Around each outbound message.                                                                                                             |
| `schedule.fired`, `preview.opened`, `preview.closed` | For schedules and previews.                                                                                                               |

The gateway awaits lifecycle hooks (`config.applied`, `gateway.started`, `gateway.stopping`) in both modes. Sync hooks use their declared deadline; async lifecycle hooks get five seconds. Stopping hooks run concurrently with a five-second maximum. Honor the abort signal when the deadline expires. Lifecycle events carry `options`, `workspace`, `runtimeDir`, `getService`, and `warn`.

## Ingress

Resolve the `ingress` workspace service in a lifecycle hook to publish a loopback service:

```ts
const publication = await ctx.getService('ingress')?.publish({
  name: 'example',
  port,
  audience: 'restricted',
  defaultAllow: ['owner'],
  signal,
});
```

A publication exposes `url`, `audience`, and `allow`. `publication.identity(req)` validates the origin router's signed identity for restricted requests and returns the verified identity or `undefined`. A publication ends when its signal aborts, its optional `until` expires, or `close()` is called. Use the service's `status()` to see why a publication is unavailable and `onChange(listener)` to subscribe to status changes. Link publication URLs include a credential and must stay out of logs and status output.

Provider plugins contribute `ingressProviders`. A provider declares its enforceable `audiences` and its `setupSteps`. The gateway calls `start(ctx)`, `ensure(endpoint)`, `remove(endpoint)`, and `stop()` to manage routes. A restricted provider verifies requester claims with `verify(req, endpoint)`; the router applies the allow list and sends the verified identity to the consumer. Implement `openLink` and `closeLink` for link endpoints with temporary hostnames. Throw `IngressProviderError` to supply a stable code and a Traditional Chinese message.

See [`@tsugimori/ingress`](../ingress/README.md) for how the gateway routes publications.

## Platform adapters

Register an adapter factory in `definePlugin({ adapters: { <kind>: factory } })`. The factory receives the platform entry and a `PluginFactoryContext` with `credential(name)`, `workspace`, `logError(event, error)`, and, when requested, `webhookIngress` and `mediaHost`. Agent factories receive the same context. Set `factory.label` for the display name in `/setup add`, setup messages, and `/status`.

Declare platform facts that the gateway needs before an adapter starts as factory properties:

| Property        | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mentionSyntax` | The Markdown link that places a native user mention, as `{ linkPrefix, userId, otherLinks? }`, for example `{ linkPrefix: 'tg://user?id=', userId: '[1-9]\\d{0,19}' }`. `userId` and `otherLinks` are regular expression sources. The gateway applies only the syntax of the chat's own platform, so a `teams://` link in a Telegram reminder stays plain text. Registering the plugin compiles both patterns and rejects the plugin when one is invalid. |
| `richMessages`  | The platform accepts the `richMessages` instance option. `/status` reports its value for each instance.                                                                                                                                                                                                                                                                                                                                                   |

### Capabilities

Declare only what the adapter implements in `capabilities`, with positive byte limits for media:

| Capability                          | Meaning                                                                                                                                                                                                                                                          |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `images`, `files`, `audio`          | Upload limits for `sendImage`, `sendFile`, and `sendAudio`. `audio.voice` accepts Ogg/Opus voice messages in addition to AAC/M4A. `files.mp4Only` limits `send.file` to MP4 video and says so in the tool description.                                           |
| `reactions`, `stickers`             | Enables `sendReaction` and `sendSticker`. Stickers can be searched natively (`searchStickers`) or indexed from `getStickerSet`.                                                                                                                                  |
| `stickerDownloadById`               | `downloadAttachment` fetches a received sticker from its `stickerId` alone, so stickers without a `fileId` still reach the agent.                                                                                                                                |
| `inlineButtons`, `maxInlineButtons` | Choice buttons on outbound prompts.                                                                                                                                                                                                                              |
| `outboundPush`                      | `free` (default), `metered` (sends outside a current inbound reply use quota), or `none` (replies only).                                                                                                                                                         |
| `maxReplyParts`                     | Maximum native text and media parts that can use one inbound reply token.                                                                                                                                                                                        |
| `maxTextLength`                     | Longest text message the platform accepts. Progress messages that keep their lines continue in a new message before this length.                                                                                                                                 |
| `outboundRate`                      | Minimum interval between task calls in a chat and between progress edits. Defaults to 1 s and 3 s.                                                                                                                                                               |
| `ownerReplyTriggers`                | Owner replies to the bot trigger it even outside the allowlist.                                                                                                                                                                                                  |
| `deleteEvents`                      | The adapter emits native inbound deletions.                                                                                                                                                                                                                      |
| `presence`                          | Supported presence states and whether status text is supported.                                                                                                                                                                                                  |
| `richText`, `poll`                  | Rich text and polls.                                                                                                                                                                                                                                             |
| `collapsibleText`                   | The platform can show a text range collapsed until the reader opens it. Core sends such ranges as `expandableQuote` entities only to adapters that declare it.                                                                                                   |
| `threadsFollowParent`               | A thread (an inbound `threadId`) keeps its own history, session and memory but uses its parent chat's allowlist and unset chat settings, and reads the parent chat's memory read-only. See [Threads and topics](../../docs/chat-commands.md#threads-and-topics). |

The gateway discovers `deleteMessage`, `editMessage`, `updateChoices`, `typing`, and `setPresence` through the methods themselves. Stop typing when its signal aborts.

Implement `contactLink()` to return a public link that opens a direct chat with the bot, and `messageLink({ chatId, messageId, threadId })` to return a link that opens a chat, or one message in it, for members of that chat. Take the same native address and message ID the adapter sends to, and return `undefined` where the platform has no such link, such as a private chat.

### Sticker descriptions

The gateway describes received stickers once and reuses the description. Two optional methods tell it which stickers it may share across chats:

- `publicStickerId(attachment)` returns the sticker ID when the same ID shows the same image in every chat and can be fetched apart from the conversation. The gateway caches the description under the platform kind and this ID. LINE returns numeric sticker IDs; Telegram returns the ID of stickers from a named set.
- `stickerSetName(attachment)` returns the normalized set name when `getStickerSet` can list that set. The gateway indexes whole sets by this name and honors `/sticker block`.

Without these methods, received stickers are still shown to the agent but their descriptions are not cached.

### Platform users

Two optional factory properties describe native user IDs:

- `factory.serviceUserIds` lists IDs that belong to the platform rather than a person, such as Telegram's `777000`. They cannot receive operator grants.
- `factory.userIdPattern` matches a whole native user ID, such as `/^\d+$/u` on Telegram. `/operator` uses it to reject typed targets that cannot be user IDs. Registering the plugin rejects a pattern with the `g` or `y` flag, because those flags make `test()` depend on earlier calls. Without it, any ID without spaces, `@`, or control characters is accepted.

The gateway resolves a grant's platform from the configured adapter. A grant for an adapter that is no longer configured matches no one.

### Agent guidance

Set `agentGuidance` to short trusted text that tells the agent how this platform behaves, such as how Markdown tables render or how to tag a person. The gateway adds it to the stable part of the agent context after the bot identity, and the task record shows it as "Platform guidance". Keep it fixed for the adapter instance, for example by deriving it from the instance configuration in the factory, because a changing text breaks provider prompt caching and resumed sessions.

### Inbound messages

Set `forwarded: true` on a forwarded message, and `forwardOrigin` with what the platform reports about the original: the sender (`id` and `name`, or only `name` for hidden users), the chat or channel (`id` and `title`), the original `messageId`, and the original time `at` in epoch milliseconds. Ticket evidence uses these details; see [Tickets](../../docs/tickets.md#forwarded-evidence). Report `mentionsBot` from the text as usual: the gateway decides that in a group a forward's text does not address the bot, so its mentions and commands do not trigger (see [Control group triggers](../../docs/chat-commands.md#control-group-triggers)).

The gateway's built-in ticket adapter uses the ID `~work`, which no configured adapter ID can collide with.

### Sending and progress

Free-push adapters that implement both `editMessage` and `deleteMessage` support temporary task progress. Send short text as a single native message and return its ID so the gateway can update and delete it. `editMessage` receives the new `text` and its `format`; render `markdown` the same way `send` does, or as plain text where the platform has no formatting. A rate-limit error can expose `retryAfterMs`. Wrap the error in `SendFailure` if a send may have committed or returned partial receipts.

`OutboundMessage.linkPreview` is `false` when the sender asked for no link previews, for example from `send.message` or a schedule. Turn previews off for every part where the platform can, such as Telegram's `link_preview_options`, and ignore the field otherwise. It is absent when nobody asked, so keep the platform default then.

Report what the platform received, so the gateway can record what the chat shows (see [Check what a message showed](../../docs/messages-and-media.md#check-what-a-message-showed)). Set each `SendPart`'s `text` to the text the platform received and its `entities` to the formatting runs sent with it, as `SentEntity` values in the platform's own terms (`type`, `offset`, `length`, and `url`, `language`, or `userId` where they apply). Use an empty list for a part sent without formatting, including a retry without the formatting the platform rejected. `editMessage` and `updateChoices` resolve to a `SentText` with the same `text` and `entities`, and a `respondToApproval` that edits the message reports it as `shown`. Leave them out when the adapter cannot report them; the gateway then records the formatting as `not reported`.

`setStatusReaction(message, reaction, signal)` replaces the bot's own reaction on a source message with one emoji per `StatusReaction`: `queued` while the task waits in the chat's queue, `pending`, `approved` or `denied` for an approval, and `none` to clear it. Implement it only when the platform can set and remove that reaction; otherwise the gateway shows a queued task through its progress message.

For adapters without free push, `send` can receive `options.parts` with ordered text and queued media. Adapters that support multipart replies use this list in place of `message.text` and `options.media` and return a receipt for each native message. LINE, for example, uses the source message's reply token for the first batch of up to five parts; further batches use metered push, and each pushed part is marked `metered` in the task delivery record.

An adapter with a setting that holds back pushes, such as LINE's `push` option, throws `PushWithheld` when a reply is not possible. The error carries the parts already delivered, the `mode` (`ask` or `never`), the `reason` (`no-reply-token`, `reply-token-expired`, `reply-failed`, or `reply-limit`), and the undelivered content as `remaining` parts with queued media handles kept available. The gateway logs and traces it as `outbound.push_withheld`. For `ask`, it sends the owner a one-time approval card and, once approved, calls `send` again with `options.parts` set to `remaining` and `options.approvedPush: true`, which the adapter must push regardless of its setting. The held content is stored with the card; queued media handles exist only in the adapter instance, so after a restart or reload the gateway resends only the text parts and records the lost media. Approval cards (`message.approval`) must always push, whatever the setting, so no card waits behind a push approval.

### Choices and menus

- `send(message, options?)` delivers a prompt with `OutboundMessage.buttons` and returns the message ID the buttons belong to.
- `respondToApproval(feedback)` acknowledges button taps and displays the result of a choice where the platform supports feedback. When it shows the result as new messages, such as LINE's reply with the decision, it returns their IDs as `sent`, so the gateway records them as bot messages and a reply to one still reaches the bot.
- `updateChoices(update, signal?)` optionally replaces the text and buttons on an existing bot message. `ChoiceUpdate` includes the native `chatId`, `messageId`, optional `threadId`, text, buttons, and the same optional text formatting as `OutboundMessage`. Resolve once the edit is applied. Throw if the text cannot be edited, for example if it needs more than one message. Without this method, the gateway closes the current menu and sends the next one with `replyTo` set to the tapped menu's message ID.

### Images

Declare `images.maxCaption` to accept the `caption` and formatting options in `ImageUpload`. An adapter can implement `imageCaptionLength` to measure the text after rendering. Declare `images.maxGroup` for grouped images and implement `sendImageGroup` for native albums. Include every native message ID in the receipt's `parts`, the shared `albumId` on each part when available, and the caption text on the part that displays it.

Declare `images.queued` when `sendImage` prepares a handle for the next reply. Resolve the handle when `send` receives it in `options.media`. Report its ID in the delivered `SendPart.mediaId`, or report all handle IDs in `SendPart.mediaIds` when one native message delivers several queued images. Queued adapters can declare `images.maxGroup` to batch uploads through `send`.

Declare `images.buttons` when an image message can carry inline buttons. It requires `inlineButtons`, `images.maxCaption`, and a direct (not queued) `sendImage`. The gateway then sends an approval card with an image as one `sendImage` call with `approval: true`, `buttons`, and the card text as the caption, when the caption fits. Return `approvalEntities` as `send` does. Decision feedback for that card has `image: true`; edit the caption instead of the text. Without the capability, the gateway sends the image first and then the card, passing a queued image in `options.media` and `options.parts` so batching adapters deliver both together.

### Presence

Declare `capabilities.presence` and implement `setPresence({ state, text? }, signal?)`. The capability lists supported states from `online`, `idle`, `busy`, and `offline`, plus whether status text is supported. The gateway skips states outside the list. It requests `online` after a successful start and `offline` on graceful stop, logs errors, and gives the offline call up to one second. Honor the abort signal. The adapter owns native state mapping, activity refresh, and reapplying the requested state on reconnect. During graceful shutdown, the start context's signal may already be aborted when the offline request runs.

### Webhooks and hosted media

Set `factory.requires = ['webhook']` for inbound HTTPS routes, or `['media-host']` if the platform fetches outbound media by URL. `media-host` also requires public HTTPS webhook ingress and makes `ctx.mediaHost` available. After startup, call `mediaHost.publish(bytes, { mime, ttlMs }, signal)` for each file. It returns `{ url, expires, release }`, where `expires` is an epoch timestamp in milliseconds. Call `release()` when delivery is known to have failed. List the URLs a sent message uses in its `SendPart.hostedMedia`; the gateway stores them with the message and deletes the files with `HostedMedia.remove(urls)` when `/forgot` deletes the message.

Every platform's publications use `/media/adapter-<id>/<token>` and live in `data/adapters/<id>/media/`. The gateway retains publications for up to 14 days by default and evicts the oldest as needed to keep each instance under 1 GiB and 4,096 files. It removes expired files on startup and while the instance is attached.

### Attachments

Use `attachmentBytes` for bounded downloads, `attachmentMime` for the base response media type, `attachmentSize` for non-negative integer metadata, and `sniffImageMime` for JPEG, PNG, GIF, and WebP signatures. Keep provider credentials, supported formats, dimension limits, and conversion rules in the adapter.

## Agent connectors

Register a connector factory in `definePlugin({ agents: { <kind>: factory } })`. Set `factory.implementation` to the connector's display name. An `AgentConnector` implements `run(request, io)`, an async iterable of `AgentEvent`s, and optionally `start`, `stop`, `compact`, `listModels`, `describeDefaults`, `describeQuota`, `describeSession`, `economyModel`, `loginExpiry`, `readCliAdditions`, `reviewerModel`, and `thinkingLevels`. `loginExpiry` reads when the login ends (`known` with the time, `none` for a login that does not expire, or `unknown` with the reason) without a model call; the gateway uses it for the owner's [login expiry reminders](../../docs/operations.md#login-expiry-reminders).

`readCliAdditions(request)` returns the segments the agent's CLI added to a turn's model input that the gateway did not send, such as reminders and the CLI's own system prompt, each with its location. The gateway calls it once after the reply with the session ID, working directory, the turn's start and end times, and the gateway's stable instruction blocks, so the connector can leave its own instructions out. Read the CLI's own session record, and throw with the reason when it cannot be read; the gateway records that reason. The record location and format stay inside the connector.

Yield `tool.generating` with the call ID and the tool's name when the model begins writing a tool call, before its arguments are complete, if the backend's stream names the tool that early. Use the documented name of a gateway tool, such as `job.start`, and the agent's own name for a built-in tool. The gateway shows it in the task's status, for example `Preparing job.start… 0:47`. Do not emit it later than that; a backend that names tools only with complete arguments omits it.

`settings` declares which of `model`, `thinking`, and `serviceTier` can change between turns of the same session (`perTurn`), the supported thinking levels, and the accepted service tiers.

### AgentIO

The gateway passes `AgentIO` to `run`:

| Member                                                 | Purpose                                                                                                                                                         |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `requestApproval(request, callId?)`                    | Ask for approval. Await it before performing the operation.                                                                                                     |
| `supplements`                                          | Follow-up messages for the active turn.                                                                                                                         |
| `contextSupplements(signal)`, `contextFinished()`      | Context-only follow-ups and edits, and what the chat’s other running tasks did, while the model waits on a tool. Set `acceptsSupplements` to receive them.      |
| `reportCompaction(event)`                              | Record a compaction.                                                                                                                                            |
| `reportFileRead(path)`                                 | Report a file the agent reads with its own tools, before the read when the backend waits for the connector.                                                     |
| `toolSkills(tool)`                                     | The skill text to show with a successful built-in tool result, or nothing. See [Skills bound to tools](../../docs/memory-and-context.md#skills-bound-to-tools). |
| `reportToolActivity(tool)`, `reportToolDenial(callId)` | Report native tool effects and denials.                                                                                                                         |
| `sessionSignal`                                        | Lifetime of an ephemeral session that can be reused within the task.                                                                                            |

### Sessions and checkpoints

A connector reports the session it used with a `sessionId` event. A connector that sets `supportsSessionFork` accepts `forkSessionId` to start a child of a session.

A connector that sets `supportsResumeAt` emits a `checkpoint` event at the end of each chat turn with an opaque point in the session after that turn, and accepts `resumeAt` together with `resumeSessionId`. It then continues in a new session that holds the resumed session only up to that checkpoint, and reports the new session's ID. The gateway saves the checkpoint with the chat's session and uses it when a task reruns, so the rerun starts from the session before the task instead of the stopped attempt's (see [Reruns](../../docs/memory-and-context.md#reruns)). Do not emit checkpoints for runs with a `purpose` or `ephemeral`.

Requests with a `purpose` are background runs without the chat's tools. `isOneShotPurpose(purpose)` is true for `approval-review`, `task-classifier`, and `rerun-summary`, which ask for one reply and read it verbatim.

### Usage events

An agent's `usage` event reports `inputTokens` as total processed input, including tokens read from or written to the provider prompt cache. `cachedInputTokens` counts cache reads and `cacheWriteTokens` counts cache writes (Claude only). The prompt cache hit ratio is `cachedInputTokens / inputTokens` when both are known and input is positive. Leave unreported counters undefined and report zero when the provider supplies zero.

### Compaction

`defaultCompactAt` is 250,000 tokens. `nativeCompactionLimit(compactAt, contextWindow?)` returns the native safety-net limit: the larger of `compactAt × 1.6` (rounded up) and `compactAt + 150,000`, capped at the context window.

## Guided setup

`setupSteps` is an ordered list of `SetupStep`s with `id`, `title`, `asks` (questions in plan order; an empty list marks an automatic step), `saves`, and `run(ctx)`. `SetupContext` adds `prompt`, `show`, `runCheck`, `testTurn`, `writeConfig`, `writeCredential`, `stageLogin`, `record`, and `recordCredential` to the check context. `record(event, attrs)` writes what a step checked, such as an API status and branch, to the trace and the log under `event`, with the step and target added; string values are redacted against configured secrets and the credentials the run entered, but pass no secret. Chat setup also records the final text it shows as `setup.result` (`outcome`, `message`) in the trace and the log. Use `setupCode(value)` to mark a value the user may copy; the gateway's sends and edits turn the marks in plain text into Markdown inline code with `renderCodeMarks`; in text with explicit `entities` each marked value becomes a `code` entity and the other entities move to match, and platforms without formatting get the text without marks. Wrap Markdown that an agent wrote, such as a ticket question, a job's proposal or a progress line, in `markdownPart(value)` when gateway text quotes it: the part stays Markdown and the platform formats it like an agent reply, while the gateway's own text around it is escaped and shows as written; text with explicit `entities` shows the part as is. Wrap a URL in gateway text in `linkPart(url)`: chat gets it as a Markdown autolink `<url>`, so the platform links exactly the URL and shows the URL itself instead of guessing where it ends, for example before full-width punctuation; text with explicit `entities` and approval cards, which platforms do not read as Markdown, get a `text_link` entity on the URL instead, and the terminal shows the URL as is. When a prompt sends the user to an outside site or console, put the page's URL in it with `linkPart(url)`; check hints, which reach the terminal and status text without mark handling, carry the plain URL. An agent's `model` event may carry `apiKeySource`, the credential source the backend reports (never a key); the gateway puts it on the turn's `agent.run` trace and logs it as `agent.auth`. Throw `SetupError` for a message the user should see. Pass the underlying error as `{ cause }` to have the gateway log it as `setup.failed` and record it on the `setup.step` trace in full; a `SetupError` without a cause is treated as an expected answer problem and is not logged.

Setup checkpoints contain configuration and step progress. Pass credentials through `ctx.writeCredential(name, value)` and keep them out of configuration, progress text, message storage, and trace data.

### Credentials

Keep candidate credentials isolated through account confirmation and approval. Register a candidate with `ctx.stageLogin`. Its optional `entry` overrides apply to final checks and `ctx.testTurn()`. `activate` publishes the candidate and returns a rollback function. `dispose` releases staging resources after success or rollback. Use `ctx.writeConfig` for settings and `ctx.writeCredential(name, value)` for named credentials. The gateway stages these values and supplies saved credentials through `ctx.credential`. Declare the names in `credentialNames` so migration can identify the entries each instance owns.

Use `credentialStore(workspace, home, { filename, validate })` to store validated JSON in an instance's private home when a plugin needs its own payload or rotates credentials. `stage(value)` returns a candidate with `activate` and `dispose`. `read()`, `readVersion()`, `save()`, and `clear()` support conditional updates. Use `stageNativeLogin` for a CLI that creates a credential in its own home and needs the same filename at runtime. `namedCredentialStore` manages the `credentials.json` files that hold named credentials.

Credential homes inside the workspace must be outside `chats/` and have a symlink-free path from the workspace root. A home outside the workspace needs an absolute path. The store resolves its parent, checks that the result stays outside the workspace, and requires the final directory to be owned by the service user with no group or other permissions. The final directory cannot be a symlink.

### Delegated setup

Set `supportsDelegatedLogin` on sign-in and secret-input steps and on validation steps that run on re-login. When `ctx.delegated` is set, an operator with the `setup` system grant runs the setup, so skip owner-facing account confirmations. The operator can answer secret prompts in a DM. The gateway keeps delegated credential and configuration writes staged until every step and check passes. Setup activates credentials for the test turn when the CLI needs its runtime path, then commits the validated settings.

An installer can opt in with `supportsStagedInstall` and supply a private candidate through the installer's `stage` callback.

### Workspace plugins

Set `workspaceSetup: { label }` to offer the plugin in `/setup add` and `tsugimori add <plugin>`. `setupComplete.run(ctx)` runs after the workspace configuration is saved and returns a setup summary.

## Errors

Pass errors that a plugin handles without throwing to `logError(event, error)` on the factory or adapter context. The gateway logs the full error, including its cause chain and stack, after removing secrets. To build the same text yourself, call `errorDetail(error, redact)`. Keep chat text short, and put the full error only in logs and traces.

## Testing

Run `checkAdapterContract` from `@tsugimori/plugin-sdk/contract-test` in the plugin's tests. Pass one `{ create, message, media, startupError }` object.

- `create(scenario)` returns a fresh adapter and its fake counters for the `normal`, `failed`, and `pending` startup scenarios.
- Add a `receive` hook to replay native events and declare how the fixture handles its own echo. Teams Personal suppresses its own echoes because the gateway records delivery from receipts.
- Supply valid samples in `media` for advertised uploads, and fake typing observations when `typing` is implemented.

Use `checkAgentContract` from the same entry point for connector lifecycle, event shape, web-policy, and provider failure checks. `agentWebFetchFixture`, `agentWebBrowseFixture`, and `agentWebSearchSample` supply the web fixtures.

## API reference

### Plugin definition

| Export                                                                   | Purpose                                            |
| ------------------------------------------------------------------------ | -------------------------------------------------- |
| `definePlugin`, `PluginDefinition`                                       | Define a plugin.                                   |
| `PluginInstanceConfig`, `PlatformInstanceConfig`, `AgentInstanceConfig`  | Platform and agent entries from `tsugimori.json`.  |
| `PluginFactoryContext`, `PluginRuntimeContext`, `PluginLifecycleContext` | Contexts passed to factories and hooks.            |
| `Hooks`, `Hook`, `HookEvents`, `HookName`                                | Hook registration.                                 |
| `errorDetail`                                                            | Full error text with code, cause chain, and stack. |

### Tools and approvals

| Export                                                                                                                                | Purpose                         |
| ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| `ToolDefinition`, `ToolMetadata`, `ToolContext`, `ToolResult`, `ToolFailure`                                                          | Gateway tools.                  |
| `toolResultWithImages`, `splitToolResult`, `toolResultText`, `ToolResultImage`                                                        | Tool results with images.       |
| `WorkspaceToolContext`, `TaskToolContext`, `TaskTools`                                                                                | Tool factory contexts.          |
| `ApprovalRequest`, `ApprovalText`, `ApprovalImage`, `ApprovalDecision`, `StatusReaction`, `ApprovalFeedback`, `pendingApprovalResult` | Approvals and status reactions. |
| `ScheduleApprovalRequest`, `ScheduleApproval`, `ScheduleApprovalReason`                                                               | Schedule approvals.             |
| `ResourceRef`, `ResourcePattern`, `Grant`, `ChatRef`, `PrincipalRef`                                                                  | Resources and principals.       |
| `ServiceLookup`, `ServiceFactory`, `ServiceContext`, `PluginServices`, `WorkspaceServices`, `WorkspaceServiceLookup`                  | Services.                       |
| `BrowserCredentialContext`, `BrowserDownloadService`, `BrowserMediaCookieService`, `DisplayHandoffService`, `browserDisplaySize`      | Browser services.               |
| `webFetchToolName`, `webBrowseToolName`, `webActToolName`, `webMediaToolName`, `webDownloadToolName`                                  | Web tool names.                 |

### Platforms

| Export                                                                                                           | Purpose                                                                                                            |
| ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `PlatformAdapter`, `PlatformFactory`, `PlatformCapabilities`, `AdapterContext`, `AdapterCursor`, `PresenceState` | Adapter contract.                                                                                                  |
| `InboundMessage`, `InboundEvent`, `PlatformInboundEvent`, `ScheduledInboundEvent`, `ChatMigration`               | Inbound events.                                                                                                    |
| `OutboundMessage`, `OutboundPart`, `ChoiceUpdate`, `MessageTarget`, `TextEntity`, `TextRange`                    | Outbound messages.                                                                                                 |
| `SendReceipt`, `SendPart`, `SentEntity`, `SentText`, `SendFailure`, `outboundRetryAfterMs`, `retryableSend`      | Delivery receipts, what the platform received, and send errors.                                                    |
| `PlatformStartError`, `PlatformCommand`, `PlatformCommandScope`, `PlatformCommandErrorDetails`                   | Startup errors and command menus.                                                                                  |
| `parseMarkdown`, `renderMarkdown`, `renderMarkdownBlocks`, `MarkdownBlock`, `MarkdownEntity`, `MarkdownText`     | Markdown parsing and rendering.                                                                                    |
| `containsMention`, `textMentionMatches`, `userMentionLinks`, `MentionSyntax`, `MentionLink`                      | Mentions in text for one platform's syntax. Pass `undefined` for a platform without one; only `@name` then counts. |
| `compileMentionSyntax`                                                                                           | Compiles a syntax and throws when a pattern is invalid.                                                            |

### Media

| Export                                                                                                                                                                                                                           | Purpose                    |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- |
| `attachmentBytes`, `attachmentMime`, `attachmentSize`, `attachmentMetadata`, `sniffImageMime`, `imageLimits`                                                                                                                     | Attachment helpers.        |
| `InboundAttachment`, `AttachmentMetadata`, `AttachmentContent`, `ReplyTarget`, `ReplyChainPart`, `MessageSender`, `ContextMessage`, `ContextSender`                                                                              | Inbound media and context. |
| `MediaUpload`, `ImageUpload`, `ImageGroupUpload`, `ImageCaption`, `MediaFile`, `MediaDestination`, `MediaReceipt`, `QueuedMedia`                                                                                                 | Outbound media.            |
| `MediaHost`, `HostedMediaReceipt`, `AgentImage`, `ImageLimits`, `PlatformSticker`, `StickerChoice`                                                                                                                               | Hosting, images, stickers. |
| `MediaExtractor`, `MediaExtractionRequest`, `MediaExtractionContext`, `MediaExtractionResult`, `MediaExtractionError`, `MediaExtractionFailure`, `MediaRange`, `MediaSubtitleTrack`, `mediaSubtitleOrder`, `chooseMediaSubtitle` | `web.media` extractors.    |

### Agents

| Export                                                                                                                                                                                                                                                                   | Purpose                                                                                                                                         |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `AgentConnector`, `AgentFactory`, `AgentRequest`, `AgentIO`, `AgentEvent`, `AgentTool`, `AgentSettings`                                                                                                                                                                  | Connector contract.                                                                                                                             |
| `AgentDefaults`, `AgentQuota`, `AgentQuotaWindow`, `AgentSessionInfo`                                                                                                                                                                                                    | Status information.                                                                                                                             |
| `AgentCompactRequest`, `AgentCompaction`, `AgentCompactionEvent`, `AgentCompactResult`, `defaultCompactAt`, `nativeCompactionLimit`                                                                                                                                      | Compaction.                                                                                                                                     |
| `AgentFailure`, `AgentFailureDetails`, `agentConnectionFailure`                                                                                                                                                                                                          | Failures and retry classification.                                                                                                              |
| `ContextBlock`, `ContextSupplement`, `SupplementGate`, `isTrustedInstruction`, `isStableInstruction`, `renderContextLine`, `renderStableInstructions`, `renderTurnContext`, `compactReplies`, `compactContextReplies`, `RenderedContextMessage`, `ContextReplyReference` | Context rendering and supplements. `renderTurnContext` shows a replied-to message whose full text the turn already holds by ID and sender only. |
| `noReplyReason`, `finalAgentText`, `toolWireName`                                                                                                                                                                                                                        | Reply text and tool names.                                                                                                                      |
| `AgentWebPolicy`, `agentWebPolicy`, `webSearchTraceName`, `webSearchTraceStatus`, `webSearchHits`, `WebSearchTraceResult`                                                                                                                                                | Web policy and search traces.                                                                                                                   |

`renderContextLine` renders a block as one JSON line that starts with its `source` and `trust`, the framework's own fields, followed by the block's `ContextMessage` fields and its `content`. A message keeps its fields short: `at` is the send time in Unix milliseconds, as in the history and schedule tools, `from` is the sender as `[id, name]` (the name left out when unknown, `null` for the agent's own replies), and `attachments` appears only when the message has any.

### Execution

| Export                                                                                                                                                          | Purpose           |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- |
| `SandboxBackend`, `SandboxCapabilities`, `SandboxEnvironment`, `SandboxSpec`, `SandboxRun`, `SandboxImageSpec`, `SandboxPackages`, `RunResult`, `LocalEndpoint` | Sandbox backends. |

### Setup, checks, and credentials

| Export                                                                                                                                           | Purpose                                                                                                                                                  |
| ------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SetupStep`, `SetupContext`, `SetupCompletion`, `SetupPrompt`, `PromptChoice`, `SetupPatch`, `StagedLogin`, `StagedInstall`, `SetupDependencies` | Guided setup.                                                                                                                                            |
| `CheckContext`, `CheckItem`, `CommandRunner`, `CommandOptions`                                                                                   | Checks and command execution.                                                                                                                            |
| `SetupError`, `setupCode`, `markdownPart`, `linkPart`, `plainSetupText`, `chatSetupText`, `renderCodeMarks`, `yesNoChoices`                      | Setup text and errors.                                                                                                                                   |
| `credentialStore`, `credentialDirectory`, `namedCredentialStore`, `stageNativeLogin`, `credentialKey`                                            | Credential storage.                                                                                                                                      |
| `agentHome`, `platformHome`, `adapterDirectory`, `adaptersDirectory`, `pluginHomes`, `ingressHomes`                                              | Credential home and per-instance paths. A platform instance keeps `home/`, `media/`, and `state/` in `data/adapters/<id>/`, which sandboxes cannot read. |

### Workspace, ingress, and web

| Export                                                                                                                                                                                                                                                                   | Purpose                          |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------- |
| `chatConfigDirectory`, `chatMemoryDirectory`, `ensureChatConfigDirectory`, `withWorkspaceChanges`, `writeWorkspaceFile`                                                                                                                                                  | Chat workdir files.              |
| `Ingress`, `IngressProvider`, `IngressProviderContext`, `IngressProviderError`, `IngressConfig`, `IngressEndpoint`, `IngressEndpointConfig`, `Publication`, `PublicationRequest`, `PublicationStatus`, `Audience`, `IngressIdentity`, `VerifiedIdentity`, `IngressOwner` | Ingress.                         |
| `defaultIngressListen`, `ingressIdentityHeader`, `ingressHostnamePattern`, `ingressEmailPattern`, `serviceTokenPattern`                                                                                                                                                  | Ingress constants.               |
| `WebhookIngress`, `WebhookRoute`, `WebhookStatus`, `defaultWebhookListen`, `parseWebhookListen`, `webhookListenPattern`                                                                                                                                                  | Webhook listener.                |
| `WebRoutesService`, `WebRoute`, `WebRouteResolver`, `BrowserSite`                                                                                                                                                                                                        | Egress routes and browser sites. |
| `Preview`, `PreviewCloseReason`                                                                                                                                                                                                                                          | Previews.                        |
| `untilAborted`                                                                                                                                                                                                                                                           | Race a promise against a signal. |

### Admin data

`AdminReader` and the `Admin*`, `Task*`, `TriggerDecision`, `TriggerReason`, `ToolCallStatus`, and `BrowserEgressAudit` types describe the read-only data interface that the [admin web UI](../../plugins/web/README.md) consumes.
