# Rootless Podman sandbox

This execution backend runs each chat's commands in rootless Podman containers built from Debian package manifests. It provides the same agent tools as the [local sandbox](../exec-local-sandbox/README.md) (`exec.run`, `exec.request`, `exec.read`, `exec.write`, `exec.stop`) and adds apt and pip package requests with owner or operator approval.

## Requirements

- Linux, with Podman run as the gateway's unprivileged service user.
- Working subordinate UID/GID mappings for that user (`/etc/subuid`, `/etc/subgid`).
- Cgroups that support the configured memory and process limits.

The installer installs `podman`, `uidmap` (`shadow-utils` on dnf), and `passt` when missing and adds a subordinate ID range (`100000-165535`) for the service user if it has none. When the systemd user manager runs without a user D-Bus socket (`$XDG_RUNTIME_DIR/bus`), which happens when installing Podman brings in `dbus-user-session` after the manager started, the installer starts `dbus.socket` so crun can reach systemd without a new login. The backend uses the systemd cgroup manager when it can reach a systemd user session and cgroupfs otherwise.

## Setup

The Linux installer selects rootless Podman by default and writes `exec.kind` as `["podman"]`. Pass `--sandbox podman` to select it explicitly, or set `TSUGIMORI_SANDBOX=podman` for a new install. You can also select it in the workspace's owner-managed `tsugimori.json`:

```json
{
  "exec": {
    "kind": ["podman"],
    "idleMinutes": 10,
    "limits": { "pids": 256, "memoryMiB": 1024 },
    "network": { "mode": "allowlist" }
  }
}
```

To use the package-free bubblewrap backend instead, set `exec.kind` to `["local-sandbox"]`. To fall back to it when Podman's checks fail, list both: `["podman", "local-sandbox"]`, which is the default. See [Sandbox backend](../../docs/configuration.md#sandbox-backend).

## Configuration

| Key                     | Default                       | Description                                                                                                     |
| ----------------------- | ----------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `exec.kind`             | `["podman", "local-sandbox"]` | Sandbox backends in order of preference. Include `podman` to use this backend.                                  |
| `exec.idleMinutes`      | `10`                          | Minutes of inactivity before the chat's container stops, 1–1,440.                                               |
| `exec.limits.pids`      | `256`                         | Process limit per container, 16–32,768.                                                                         |
| `exec.limits.memoryMiB` | `1024`                        | Memory limit per container in MiB, 64–65,536.                                                                   |
| `exec.denyRead`         | `[]`                          | Extra paths hidden from the sandbox, as for the [local sandbox](../exec-local-sandbox/README.md#configuration). |
| `exec.network.mode`     | `allowlist`                   | Workspace default network mode. See [Network modes](../exec-local-sandbox/README.md#network-modes).             |

## How commands run

Each chat gets an offline container from its manifest image, and commands run in it with `podman exec`. After `exec.idleMinutes` of inactivity, Podman stops the container and starts it again on demand. An image change recreates the container. Network commands and one-time installs use disposable containers.

Every container has:

- a private network namespace with no network, a read-only root filesystem, and a writable `/tmp`;
- all capabilities dropped, `no-new-privileges`, and `--userns=keep-id`;
- the configured process and memory limits.

The host chat workdir is the only writable host mount, at `/workspace`. The shared references, chat rules, skills, and configuration are read-only. The same private Node worker used by bubblewrap connects network runs to the guarded Unix-socket proxy, so network modes, domain rules, approvals, and limits match the [local sandbox](../exec-local-sandbox/README.md#tools-and-limits). See [Podman runtime options](https://docs.podman.io/en/v5.4.2/markdown/podman-run.1.html).

## Packages

The base image starts from `docker.io/library/debian:trixie-slim`. Its default apt packages are `ca-certificates curl git jq python3 python3-venv ffmpeg unzip xz-utils file`.

The workspace keeps the base manifest in `sandbox-packages.json` and the per-chat manifests in `sandbox-chat-packages.json`, beside `sandbox-egress.json`. pip packages install in `/opt/venv`, which is on the sandbox's `PATH`. Chat pins take precedence over base pins. Images are cached by manifest hash and the upstream image ID. To pick up an updated Debian base, pull it as the service user; the next use rebuilds from the saved manifests.

If an image build fails during `exec.run`, the agent gets `The sandbox image build failed.` followed by the redacted error message and the message and code of each cause, without the stack. The gateway logs `sandbox.build_failed` with the full redacted error, including its cause chain and stack.

### Request packages

`exec.request` accepts up to 20 apt names and 20 pip names. pip names may include an exact `==version`. For example, send this with the command and reason:

```json
{ "packages": { "apt": ["jq"], "pip": ["rich==14.2.0"] } }
```

Omit `domains` for an offline command, including in `strict` mode. Builds use a dedicated proxy that allows only `deb.debian.org`, `security.debian.org`, `pypi.org`, and `files.pythonhosted.org`. Command network access follows the chat's [network mode](../exec-local-sandbox/README.md#network-modes).

### Approve packages

| Choice             | Who                                            | Effect                                                                 |
| ------------------ | ---------------------------------------------- | ---------------------------------------------------------------------- |
| **This time only** | Owner, or an operator with the `sandbox` grant | Adds the packages to an image for a single disposable run.             |
| **This chat**      | Owner, or an operator with the `sandbox` grant | Adds them to the chat manifest after the build succeeds.               |
| **All chats**      | Owner                                          | Adds them to the owner-managed base manifest after the build succeeds. |
| **Deny**           | Owner, or an operator with the `sandbox` grant | Declines. A reply such as `no: reason` includes the reason.            |

Replies and buttons from other bots count the same as from people. Unanswered requests expire as denied. A standing manifest entry covers later requests for that package. In `auto-approve` mode, the reviewer can approve a one-time installation. On build failure the tool returns the end of the build log and keeps the previous manifests.

### Manage manifests

| Command                                  | Who                                            | Effect                                                                               |
| ---------------------------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------ |
| `/sandbox`                               | Owner, or an operator with the `sandbox` grant | Shows the base and chat manifests, image status, idle setting, and pending requests. |
| `/sandbox remove <apt\|pip> <name>`      | Owner, or an operator with the `sandbox` grant | Removes a package from this chat's manifest.                                         |
| `/sandbox base add <apt\|pip> <name>`    | Owner                                          | Adds a package to the base manifest.                                                 |
| `/sandbox base remove <apt\|pip> <name>` | Owner                                          | Removes a package from the base manifest.                                            |

Each changed manifest takes effect after a successful rebuild. See the [command reference](../../docs/chat-commands.md#command-reference) for all commands.

## Troubleshooting

At startup the gateway checks the Podman binary, rootless operation, the Debian base build, and what the installer set up for rootless Podman. A failed check disables the sandbox tools until it passes; with the default `exec.kind`, the gateway uses bubblewrap instead. `corepack pnpm exec tsugimori doctor` and the **System** section of `/status` report the result.

| Check             | Fix                                                                                                                                            |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Podman            | Install Podman on Linux.                                                                                                                       |
| Rootless Podman   | Check the service user, its subordinate ID mappings, and the Podman setup.                                                                     |
| Podman base image | Check the base manifest, access to the Debian and PyPI mirrors, and Podman storage.                                                            |
| newuidmap         | Install `uidmap` (`shadow-utils` on dnf).                                                                                                      |
| passt             | A warning only: the sandbox starts every container with `--network=none`, which needs no pasta. Install `passt` for containers with a network. |
| Subordinate IDs   | Run the `usermod --add-subuids … --add-subgids …` command that `doctor` prints.                                                                |
| User D-Bus socket | Run `systemctl --user start dbus.socket`.                                                                                                      |

When the base image build fails, `doctor` prints the failure, then the hint, then the last 10 lines that Podman printed. The `exec.backend_unavailable` log event records the whole error with Podman's full standard error and its cause chain, with secrets removed. When the user D-Bus socket is missing, the hint is to run `systemctl --user start dbus.socket`; without it crun fails with `sd-bus call: Interactive authentication required`.
