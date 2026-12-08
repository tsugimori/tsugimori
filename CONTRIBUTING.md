# Contributing

This guide covers how to set up a development checkout, run the checks, and where code and tests belong. For package-specific development notes, follow the links to each package README. For the project principles and development rules that every change must follow, read [AGENTS.md](AGENTS.md).

## Prerequisites

- Node.js 24 or later.
- pnpm through Corepack. The root `package.json` pins the pnpm version in `packageManager`.
- Git, for the commit hooks.

## Install

```sh
corepack pnpm install
```

Installing also points Git at the repository's `.githooks` directory (through the `prepare` script), which enables the commit message hook.

## Run the checks

```sh
corepack pnpm check
```

`check` runs these root scripts in order and stops at the first failure:

| Script         | Runs                                                                    |
| -------------- | ----------------------------------------------------------------------- |
| `typecheck`    | `tsc --noEmit` for the workspace, then the admin UI's Nuxt type check.  |
| `lint`         | ESLint with zero warnings allowed.                                      |
| `format:check` | Prettier in check mode.                                                 |
| `test`         | Node's test runner (`node --test`), two test files at a time.           |
| `build`        | `tsc -b tsconfig.build.json` for the packages, then the admin UI build. |

Run any of them on its own with `corepack pnpm <script>`.

## Formatting

Prettier formats every file type it supports, including Markdown. Apply formatting with:

```sh
corepack pnpm format
```

## Commits

Write commit messages in [Conventional Commits](https://www.conventionalcommits.org/) form, for example `feat(line): add quick-reply buttons`. The `commit-msg` hook in `.githooks` runs commitlint with `@commitlint/config-conventional`.

To check every commit between `origin/main` and `HEAD`:

```sh
corepack pnpm lint:commits
```

## Repository layout

| Path        | Contents                                                                              |
| ----------- | ------------------------------------------------------------------------------------- |
| `packages/` | Core libraries and the CLI. See each package's README.                                |
| `plugins/`  | Official plugins: platforms, agents, execution backends, browser, tunnel, and web UI. |
| `schema/`   | JSON schema for `tsugimori.json`.                                                     |
| `examples/` | An example deployment workspace.                                                      |
| `deploy/`   | An example systemd unit.                                                              |
| `scripts/`  | Repository scripts, such as the Git hook installer.                                   |

### Where code belongs

- Keep platform and agent implementations out of the core packages. Put them in a plugin under `plugins/`.
- Plugins import framework contracts from `@tsugimori/plugin-sdk`. Define a plugin with `definePlugin` and register its factories by kind. See [`packages/plugin-sdk/README.md`](packages/plugin-sdk/README.md) for how to write a plugin.
- Keep SQL and SQLite details in `@tsugimori/storage-sqlite`. See [`packages/storage-sqlite/README.md`](packages/storage-sqlite/README.md) for schema changes and migrations.
- Record timing through `Tracer` from `@tsugimori/trace`.
- Execution plugins must isolate each chat and expose only services started in that chat's own execution session.
- The admin UI uses the gateway's read-only data interface. See [`plugins/web/README.md`](plugins/web/README.md) for building and previewing the UI.

## Testing

Tests live in the `test/` directory of each package and plugin and run under `node --test`. Keep tests deterministic and offline: inject dependencies and replace external systems with fakes.

Tests that create git repositories must not depend on the git environment they run in, such as a runner job's `GIT_CONFIG_*` with a `core.hooksPath` that adds trailers. The runner's `test/helpers.ts` clears every `GIT_*` variable and the job hooks' inputs from `process.env` and turns off the global and system git configuration for the tests that import it.

| To test                             | Use                                                                                                                   |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Platform adapters                   | `checkAdapterContract` from `@tsugimori/plugin-sdk/contract-test`, with a fake platform API.                          |
| Agent connectors                    | `checkAgentContract` from the same entry point, and fake connectors in gateway tests.                                 |
| Background summaries                | Fake connectors. Keep summary generation off the task queue.                                                          |
| Schedules                           | A fake clock and a fake adapter. The scheduler writes a run's claim and the next due time together before delivery.   |
| Execution backends                  | Fake processes or disposable workspaces.                                                                              |
| Checks, installers, and sign-in     | The injected command runner and `fetch` from the check or setup context, for package managers, archives, and sign-in. |
| Access verification in the admin UI | Locally generated signing keys and a fake JWKS response.                                                              |
| Previews and the Cloudflare tunnel  | Fake DNS requests and fake `cloudflared` processes.                                                                   |

To measure ticket routing, ticket context size, and latency on a real exported thread with a real model, use the replay harness: `corepack pnpm replay`. See [Chat replay](docs/replay.md).

## Secrets

- Keep deployment data and credentials in a separate workspace, never in the framework checkout.
- Keep secrets out of logs, trace attributes, and test fixtures.
- In guided setup, pass credentials through `ctx.writeCredential` and keep them out of configuration, progress text, message storage, and trace data. Setup checkpoints contain only configuration and step progress.
- Keep the Cloudflare API token and Quick Tunnel redemption tokens out of subprocess environments and trace data.
- Use public, safe diagnostics in check titles, details, and fixes.
