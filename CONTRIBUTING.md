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

### Test stability

A test must wait for the specific event its own step causes. Tests that wait for a stand-in pass alone on an idle machine and fail in the deploy check, which runs the whole suite on a loaded host. Do not:

- sleep a fixed time, or poll until a `Date.now()` deadline;
- wait for any event or log line of the same kind, such as any `config.reloaded`, when one from before your step can match;
- compare against a count read before the action, when messages the action did not cause can still arrive;
- order events by the real clock, or expect work to finish inside a fixed time window;
- spin on `setImmediate` until a state appears.

Review every new or changed test for:

- a count read before the action;
- a wait that can match an event from before the action;
- a fixed time window;
- the order of teardown hooks: `t.after` hooks run in the order they were registered, so register the hook that stops a process before the one that removes the directory it writes into (`0808b27`: the directory was removed while the gateway still wrote to it, failed with `ENOTEMPTY` and hung);
- a test that inherits the runner job's environment, such as `GIT_CONFIG_*` with a `core.hooksPath` (`dedf4f7`, #40).

### Stress tests

Before you push or open a pull request that adds or changes asynchronous tests, run:

```sh
git fetch origin
corepack pnpm stress-tests
```

The command compares the work tree, including uncommitted and untracked files, with its merge base with `origin/main`. Pass `--base <ref>` to compare with another ref. It then:

1. Lists the lines added to `*/test/*.ts` files that sleep a fixed time (`setTimeout(resolve, 20)`, `sleep(50)`), compute a `Date.now()` deadline, or spin on `setImmediate`.
2. Selects every `test(...)` or `it(...)` the change adds or edits by name. A change to a helper, constant or import at the top of a test file selects every test of that file that uses it, also through other helpers; a change to another top-level statement, such as a hook, selects the whole file. A `${}` part of a template name matches anything, so every test the template creates runs. Changed test helper files without tests, such as `test/helpers.ts`, are listed for you to stress by hand.
3. Waits for running `node --test` processes to end, up to 10 minutes, then starts four CPU burner processes.
4. Runs each selected test in 10 rounds of 4 parallel copies, each with `--test-name-pattern` and a 60-second limit; a copy that hangs counts as failed. Each test takes about 11 to 35 seconds.
5. Stops the burners and prints the runs, failures and time of each test, and the output of each test's first failure.

It exits non-zero when any run fails or a fixed wait is listed. Report the runs and failures in the pull request description, or in the commit body or work report when you push straight to `main`. The command is not part of `check` or the deploy build.

Some tests must wait on purpose, for example to check that a message does not arrive. Exempt such a line with a comment that gives the reason, on the line itself or on a comment line right above it:

```ts
// stress-tests-allow: checks that no second wake arrives
await new Promise((resolve) => setTimeout(resolve, 50));
```

A marker without a reason does not exempt the line.

To measure ticket routing, ticket context size, and latency on a real exported thread with a real model, use the replay harness: `corepack pnpm replay`. See [Chat replay](docs/replay.md).

## Secrets

- Keep deployment data and credentials in a separate workspace, never in the framework checkout.
- Keep secrets out of logs, trace attributes, and test fixtures.
- In guided setup, pass credentials through `ctx.writeCredential` and keep them out of configuration, progress text, message storage, and trace data. Setup checkpoints contain only configuration and step progress.
- Keep the Cloudflare API token and Quick Tunnel redemption tokens out of subprocess environments and trace data.
- Use public, safe diagnostics in check titles, details, and fixes.
