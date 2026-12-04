# Plugin SDK

## Plugin enablement and checks

Set `plugins.<name>.enabled` to `false` to disable a registered plugin. The
gateway skips its tools, task factories, extractors, services, and hooks. The
gateway calls `createTools` and `mediaExtractors` for configured plugins.

At startup, on config apply, and during `tsugimori doctor`, the gateway runs
`checks` for enabled plugins that contribute tools or services. Return `startup: true`
on a check item whose failure should hide the plugin's tools and task services.
`/status` shows the failed check and its fix command when one is supplied.
A successful recheck restores access. Running doctor in a gateway workspace updates
the running gateway's tool health. Use public diagnostics in check titles,
details, and fixes.

`checks`, `install`, `createTools`, and `createTaskTools` receive `runtimeDir`,
the plugin's path at `<root>/runtime/<plugin-name>`. The runtime directory
is a sibling of the workspace directory. The plugin creates its directory
when it needs it.

## Gateway lifecycle

- `config.applied` runs after the initial config and each reload. Use the
  plugin's current `options` to configure its resources.
- `gateway.started` runs once after the initial configuration and gateway
  startup. Start gateway-wide work here.
- `gateway.stopping` runs during shutdown and when config disables an active
  plugin. Close resources here. On disable, the hook receives its last enabled
  options.

The gateway awaits lifecycle hooks in both hook modes. Sync hooks use their
declared deadline. Async lifecycle hooks get five seconds. Stopping hooks
run concurrently with a five-second maximum. Honor the hook's abort signal
when its deadline expires. Lifecycle events include `workspace` and
`runtimeDir` alongside `options`.

## Task tools and services

`createTaskTools(ctx)` runs once when the gateway first builds tools for a
chat task. Return `{ tools, dispose }`, with `dispose` optional. The task
signal covers the task lifetime, including agent retries. The gateway aborts
the signal and awaits disposal when the task finishes, fails, or is stopped.

`TaskToolContext` carries `chat`, `taskId`, `signal`, `locale`, `options`,
`workspace`, and `runtimeDir`. Use `workdir(chat)` to open the chat's workdir,
`registerTemporaryFile(path)` to remove a file at task end, and
`registerRedactor(fn)` to redact text in browser output and browser tool
details. `sendAllowed` and `webAllowed` describe the task's capabilities.
`sendMessage(text)` sends to the task's chat using its delivery rules, and
`notifyOwner(text)` sends an owner notice.

Publish services under unique names in `PluginDefinition.services`. A
factory receives the current `chat`, `taskId`, and `signal`. Tools and task
factories resolve a service with `getService(name)`. A workspace tool factory
can check for a provider with `hasService(name)` and consult `webAllowed`
before offering its tools. Handle an unavailable service before doing work.
For example, Bitwarden resolves `browser.credentials` when a login or signup
tool runs.

Resolve the `ingress` workspace service in lifecycle hooks to publish
a loopback HTTP(S) or WebSocket service.

```ts
const publication = await ctx.getService('ingress')?.publish({
  name: 'example',
  port,
  audience: 'restricted',
  defaultAllow: ['owner'],
  signal,
});
```

A publication exposes `url`, `audience`, and `allow`.
`publication.identity(req)` validates the origin router's signed
identity for restricted requests and returns the verified identity or
`undefined`. A publication ends when its signal aborts, its optional
`until` expires, or `close()` is called. Use `status()` to see why
a publication is unavailable and `onChange(listener)` to subscribe
to status changes. Link publication URLs include a credential and
must stay out of logs and status output.

Provider plugins contribute `ingressProviders`. A provider declares
its enforceable audiences and setup steps. The gateway calls
`start(ctx)`, `ensure(endpoint)`, `remove(endpoint)`, and `stop()`
to manage routes. A restricted provider verifies requester claims
with `verify(req, endpoint)`. The router applies the allow list and
sends the verified identity to the consumer. Implement `openLink`
and `closeLink` for link endpoints with temporary hostnames. Provider
errors can supply a stable code and a Traditional Chinese message
using `IngressProviderError`.

The Selkies plugin publishes `display.handoff` in `workspaceServices`.
`display` identifies the X display. `controlUrl()` and `viewerUrl()`
report the published streams. `begin(signal)` opens a handoff and
returns its URL and `end()` action. `ownerActive()` reports whether a
control client holds the display. `onOwnerChange(listener)` subscribes
to ownership changes and returns an unsubscribe function.

Web tools can resolve `web.routes` to use the gateway's configured egress.
Call `resolve(hostname)` to select the current route for each connection
through `@tsugimori/egress`. An undefined result selects direct egress.
Use `onRefresh(proxy.refreshRoutes)` to refresh an active proxy when routes
change, and call the returned unsubscribe function when the proxy closes.

## Tool metadata and approvals

- `readOnly: true` marks tools that can run without precluding an automatic
  retry of the agent turn. Native connector tool events and activity reports
  can carry the same metadata.
- `webReader: true` makes a gateway tool subject to the agent's web-fetch
  policy and removes URL queries and fragments from recorded tool details.
- `details.redactResultUrls: true` applies the same result URL redaction
  independently of the fetch policy. Browser tools can also select how
  browser action input, snapshots, and screenshots are recorded through
  `details.input` and `details.result`.
- `details.input: 'reason'` records only the trimmed, redacted `reason`
  field from the tool arguments.
- `timeoutMs` declares how long a tool may run. Agent connectors that
  enforce a call timeout extend it to at least this value plus a margin.
- `ApprovalRequest.liveAction: true` requires a live approval and cancels a
  pending approval when the action ends or times out.

## Agent usage events

An agent's `usage` event reports `inputTokens` as total processed input, including tokens read from or written to the provider prompt cache. `cachedInputTokens` counts cache reads and `cacheWriteTokens` counts cache writes (Claude only). Divide `cachedInputTokens` by `inputTokens` when both are known and input is positive to get the prompt cache hit ratio. Leave unreported counters undefined and report zero when the provider supplies zero.

## Platform adapter choice methods

- `send(message, options?)` delivers a prompt with `OutboundMessage.buttons` and returns the message ID the buttons belong to.
- `respondToApproval(feedback)` acknowledges button taps and displays the result of a choice where the platform supports feedback.
- `updateChoices(update, signal?)` optionally replaces the text and buttons on an existing bot message. `ChoiceUpdate` includes the native `chatId`, `messageId`, optional `threadId`, text, buttons, and the same optional text formatting as `OutboundMessage`. Resolve once the edit is applied. Throw if the text cannot be edited, for example if it needs more than one message. Adapters without message editing can omit the method. The gateway then silently closes the current menu and sends the next one with `replyTo` set to the tapped menu's message ID.

## Platform presence

Declare `capabilities.presence` alongside `setPresence({ state, text? }, signal?)`.
The capability lists supported states from `online`, `idle`, `busy`, and
`offline`, plus a boolean for status text support. The gateway skips states
outside the list. It requests `online` after a successful start and `offline`
on graceful stop. It logs errors and gives the offline call up to one second.
Honor the call's abort signal. The adapter owns native state mapping, activity
refresh, and reapplying the requested state on reconnect. During graceful
shutdown the adapter's start-context signal may already be aborted when the
offline request runs.

## Images

Declare `images.maxCaption` to accept the `caption` and formatting options in
`ImageUpload`. An adapter can expose `imageCaptionLength` to measure the text
after rendering. Declare `images.maxGroup` for grouped images. Implement
`sendImageGroup` for native albums. Include every native message ID in the
receipt's `parts`, the shared `albumId` on each part when available, and the
caption text on the part that displays it.

Declare `images.queued` when `sendImage` prepares a handle for the next reply.
Resolve the handle when `send` receives it in `options.media`. Report its ID in
the delivered `SendPart.mediaId`, or report all the handle IDs in
`SendPart.mediaIds` when a single native message delivers several queued images.
Queued adapters can declare `images.maxGroup` to batch uploads through `send`.

## Adding a platform

Register an adapter factory in `definePlugin({ adapters: { … } })`. Set its
`label` for a display name in `/add` and `/status`. Declare
only the capabilities the adapter implements, with positive byte limits for
media. Use `sendImage`, `sendFile`, `sendAudio`, `sendReaction`, and
`sendSticker` for their corresponding capabilities. Stickers can be searched
natively or indexed from `getStickerSet`. Declare `deleteEvents` when the
adapter emits native inbound deletions. The gateway discovers outbound
`deleteMessage`, `editMessage`, `updateChoices`, and `typing` through their
methods. Stop typing when its task signal aborts. For presence, advertise the
supported states and see [Platform presence](#platform-presence).

Free-push adapters with both `editMessage` and `deleteMessage` support
temporary task progress. Send short plain text as a single native message
and return its ID so the gateway can update and delete it. `outboundRate`
can set task call and progress edit intervals, which default to 1 s and 3 s.
A rate-limit error can expose `retryAfterMs`. Wrap the error in `SendFailure`
if a send may have committed or returned partial receipts.

For adapters without free push, `send` can receive `options.parts` with
ordered text and queued media. Adapters that support multipart replies use
this list in place of `message.text` and `options.media` and return a receipt
for each native message. LINE uses the source message's reply token for the
first batch of up to five parts. Further batches use metered push and each
pushed part is marked `metered` in the task delivery record.

Set `factory.requires = ['webhook']` for inbound HTTPS routes, or
`['media-host']` if the platform fetches outbound media by URL. The latter
also requires public HTTPS webhook ingress and makes `ctx.mediaHost`
available. After startup, call
`mediaHost.publish(bytes, { mime, ttlMs }, signal)` for each file. It returns
`{ url, expires, release }`, where `expires` is an epoch timestamp in
milliseconds. Use `release()` when delivery is known to have failed. The
gateway retains publications for up to 14 days by default and evicts the
oldest as needed to keep each instance under 1 GiB and 4,096 files. It removes
expired files on startup and while the instance is attached.

Use `attachmentBytes` for bounded downloads, `attachmentMime` for the base
response media type, `attachmentSize` for non-negative integer metadata, and
`sniffImageMime` for JPEG, PNG, GIF, and WebP signatures. Keep provider
credentials, supported formats, dimension limits, and conversion rules in
the adapter.

Run `checkAdapterContract` from `@tsugimori/plugin-sdk/contract-test` in the
plugin's tests. Pass one `{ create, message, media, startupError }` object.
Have `create(scenario)` return a fresh adapter and its fake counters for
`normal`, `failed`, and `pending` startup. Add a `receive` hook to replay
native events and declare how the fixture handles its own echo. Teams Personal
suppresses its own echoes because the gateway records delivery from receipts.
Supply valid samples for advertised uploads and fake typing observations when
implemented.
Use `checkAgentContract` from the same entry point for connector lifecycle,
event shape, and provider failure checks.

LINE retains its existing `/line/<instance>/media/<token>` URLs and on-disk
metadata. Existing unexpired files remain available with the same instance
and public webhook URL, subject to the shared storage limits.

## Guided sign-in

Keep candidate credentials isolated through account confirmation and approval.
Register a candidate with `ctx.stageLogin`. Its optional `entry` overrides apply
to final checks and `ctx.testTurn()`. `activate` publishes the candidate and
returns a rollback function. Use `dispose` to release staging resources after
success or rollback. Use `ctx.writeConfig` for settings and `ctx.writeCredential(name, value)` for named credentials. The gateway stages these values and supplies saved credentials through `ctx.credential`. Declare the names in `credentialNames` so migration can identify the entries owned by each instance.

Use `credentialStore` to store validated JSON in an instance’s private home when a plugin needs its own payload or rotates credentials. Workspace homes must be outside `chats/` and have a symlink-free path from the workspace root. An outside home requires an absolute path. The store resolves its parent, checks that the resulting path stays outside the workspace, and requires the final directory to be owned by the service user with no group or other permissions. The final directory cannot be a symlink.

Pass the filename and a validator. `stage(value)` publishes an authorized candidate and returns a rollback action. `dispose(saved)` releases staging resources. `readVersion()`, `save()`, and `clear()` support conditional updates. Use `stageNativeLogin` for a CLI that creates a credential in its own home and needs that same filename at runtime.

Set `supportsDelegatedLogin` on sign-in and secret-input steps and on any
validation steps that run on re-login. Report the public identity and, when
available, the previous account with `ctx.reportAccount`. When `ctx.delegated`
is set, the owner’s approval card handles account confirmation. The operator
can answer secret prompts in a DM. The gateway keeps delegated credential
and configuration writes staged until approval. Setup activates credentials for the test turn when the CLI needs its runtime path, then commits the validated settings. A setup installer can opt in with
`supportsStagedInstall` and supply a private candidate using the installer’s
`stage` callback.
