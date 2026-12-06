# @tsugimori/config

`@tsugimori/config` loads, validates, watches, and safely rewrites a workspace's `tsugimori.json`. This README is for contributors; for the settings themselves, see the [configuration reference](../../docs/configuration.md).

## Where it fits

The gateway (`@tsugimori/core`) loads the file at startup, watches it for changes, and writes it during guided setup, instance removal, `/update interval`, approved `system.configure` requests, and plugin tools that change their own options (for example `web.request_site` and `web.remove_site`). The CLI (`@tsugimori/cli`) uses the same functions for `init`, `doctor`, `add`, `setup`, `pair`, and `remove`. `@tsugimori/egress` imports the route types, and `@tsugimori/ingress` imports the `Config` type.

Validation uses the JSON Schema in [`schema/tsugimori.schema.json`](../../schema/tsugimori.schema.json), compiled with Ajv. Plugins contribute their own option schemas and validators through the plugin registry (the `PluginKinds` argument). The package depends on `ajv` and `@tsugimori/plugin-sdk`.

## Public API

| Export                                                                         | Purpose                                                                                                                 |
| ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| `parseConfig(contents, kinds?)`                                                | Parse and validate JSON text. Returns a `Config` with schema defaults filled in, or throws `ConfigError`.               |
| `loadConfig(workspace, kinds?)`                                                | Read and validate `<workspace>/tsugimori.json`. Returns `{ config }` (`WorkspaceConfig`).                               |
| `loadSettings(workspace, kinds?)`                                              | Same as `loadConfig` but returns the `Config` directly.                                                                 |
| `watch(workspace, kinds, { onConfig, onError, debounceMs? })`                  | Watch the workspace directory and deliver each valid reload. Returns an async `close()` function.                       |
| `updateSettings(workspace, kinds, update)`                                     | Read, modify, revalidate, and atomically replace the file.                                                              |
| `configuredOwner(config, adapterId, kind?)`                                    | Look up the configured owner by adapter ID, then by platform kind.                                                      |
| `webhookListen(config)`                                                        | Effective webhook listener address (`ingress.webhookListen`, default `127.0.0.1:8789`).                                 |
| `ConfigError`                                                                  | Error type for invalid or unreadable configuration.                                                                     |
| `configFilename`                                                               | `tsugimori.json`.                                                                                                       |
| `defaultRecordsMaxBytes`, `defaultUpdateCheckMinutes`, `minUpdateCheckMinutes` | `2147483648` (2 GiB), `60`, and `5`.                                                                                    |
| `sandboxNetworkModes`, `SandboxNetworkMode`                                    | `strict`, `allowlist`, `auto-approve`, `open`.                                                                          |
| `noPluginKinds`                                                                | Empty `PluginKinds` for callers that validate without a plugin registry.                                                |
| Types                                                                          | `Config`, `WorkspaceConfig`, `PluginKinds`, `WatchOptions`, `WebRouteConfig`, `WebMediaConfig`, `ApprovalReviewConfig`. |

## Validation

`parseConfig` runs these checks in order and stops at the first failure:

1. The text must be valid JSON.
2. The document must match the schema. Unknown keys are rejected at every level the schema closes. Ajv fills in schema defaults (for example `locale`, `storage`, `context.recentMessages`, `notifications.startup`, and `update.checkMinutes`), so callers always see them.
3. `timezone` must be a time zone that `Intl.DateTimeFormat` accepts.
4. Platform and agent IDs must be unique within their list. Every enabled entry's `kind` must be provided by an installed plugin. Disabled entries may name an unknown kind.
5. Every key under `plugins` must name an installed plugin. Its `enabled` flag must be a boolean, and the remaining options must match that plugin's schema.
6. Each `web.routes` entry must use a loopback `socks5` address with a valid port, and its `command` must start with an absolute path and contain no NUL characters.
7. Plugin validators run with the list of route names, so a plugin can reject references to routes that do not exist (the Chromium plugin checks `sites[].route` this way).
8. `ingress.listen` and `ingress.webhookListen` must be loopback addresses with valid ports.

After validation, ingress endpoint hostnames and `allow` entries are lowercased and duplicate `allow` entries are removed.

Error messages name the JSON pointer and the failing keyword, for example `Invalid tsugimori.json: /scheduler/minIntervalMinutes maximum`. They never include values.

## Watching and reloading

`watch` observes the workspace directory and reacts to events for `tsugimori.json` (and to events with no file name). It waits 75 ms after the last event (`debounceMs`), loads the file, and calls `onConfig` with the snapshot. Reloads run one at a time. A load or `onConfig` failure goes to `onError`, and the caller keeps its previous configuration. `watch` also loads once right after it starts.

What the gateway does with a reload, and which settings need a restart, is described in [Reloading and restarts](../../docs/configuration.md#reloading-and-restarts).

## Writing the file

`updateSettings(workspace, kinds, update)` is the only supported way for code to change `tsugimori.json`:

- Writes to the same path are queued, so concurrent callers in one process never interleave.
- The target must be a regular file; a symlink is refused.
- The current file is parsed and validated, then passed to `update`. Return `false` from `update` to skip the write.
- The result is serialized as JSON with two-space indentation and a trailing newline, then validated again. An invalid result throws `ConfigError` and leaves the file untouched.
- The new text goes to a temporary file created with mode `0600` and is renamed over the original.

Because the file is rewritten from the validated object, schema defaults that were omitted in the original appear in the saved file, and the original formatting is not kept.
