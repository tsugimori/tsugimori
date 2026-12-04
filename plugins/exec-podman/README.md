# Rootless Podman sandbox

The installer selects rootless Podman by default on Linux and writes `exec.kind` as `podman`. Use `--sandbox podman` to select it explicitly or `TSUGIMORI_SANDBOX=podman` for a new install. You can also select it in the workspace's owner-managed `tsugimori.json`.

```json
{
  "exec": {
    "kind": "podman",
    "idleMinutes": 10,
    "limits": { "pids": 256, "memoryMiB": 1024 },
    "network": { "mode": "allowlist" }
  }
}
```

Run Podman as the gateway's unprivileged service user on Linux. It needs working subordinate UID/GID mappings and cgroups that support the configured memory and process limits. The backend selects cgroupfs when it cannot reach a systemd user session. Startup checks the Podman binary, rootless operation, and the Debian base build. A failed check disables execution until it passes. For the package-free bubblewrap backend, explicitly set `exec.kind` to `local-sandbox`.

Each chat gets an offline container from its manifest image. Commands run via `podman exec`. After `exec.idleMinutes` of inactivity (10 by default), Podman stops the container and starts it again on demand. An image change recreates the container. Network commands and one-time installs use disposable containers. Commands always have a private network namespace and a read-only root filesystem. The host chat workdir is the only writable host mount. The shared references, chat rules, skills, and configuration are read-only. The same private Node worker used by bubblewrap connects network runs to the guarded Unix-socket proxy. See [Podman runtime options](https://docs.podman.io/en/v5.4.2/markdown/podman-run.1.html).

## Packages

The base starts from `docker.io/library/debian:trixie-slim`. Its default apt packages are `ca-certificates curl git jq python3 python3-venv ffmpeg unzip xz-utils file`. The workspace keeps the base manifest in `sandbox-packages.json` and the per-chat manifests in `sandbox-chat-packages.json` beside `sandbox-egress.json`. pip packages install in `/opt/venv`, on the sandbox's `PATH`. Chat pins take precedence over base pins. Images are cached by manifest hash and the upstream image ID. Pull an updated Debian base as the service user to rebuild from the saved manifests on subsequent use.

`exec.request` accepts up to 20 apt names and 20 pip names. pip names may include an exact `==version`. For example, send `packages: { "apt": ["jq"], "pip": ["rich==14.2.0"] }` with the command and reason. Omit `domains` for an offline command, including in `strict` mode. Builds use a dedicated proxy that allows only `deb.debian.org`, `security.debian.org`, `pypi.org` and `files.pythonhosted.org`. Command network access follows the chat's [network mode](../exec-local-sandbox/README.md#network-modes).

- **This time only** adds the packages to an image for a single disposable run.
- **This chat** adds them to the chat manifest after the build succeeds.
- **All chats** adds them to the owner-managed base manifest after the build succeeds.
- **Deny** declines the request. A reply such as `no: reason` includes the reason. Unanswered requests expire as denied.

The owner or an operator with a `sandbox` grant can approve once, approve for the chat, or deny. Only the owner can approve for all chats. A standing manifest entry covers subsequent requests for that package. In `auto-approve` mode, the reviewer can approve a one-time installation. On build failure the tool returns the end of the build log and retains the previous manifests.

`/sandbox` shows the base and chat manifests, image status, idle setting and pending requests. Use `/sandbox remove <apt|pip> <name>` with the `sandbox` grant to remove a chat entry. The owner can use `/sandbox base add <apt|pip> <name>` and `/sandbox base remove <apt|pip> <name>`. Each changed manifest takes effect after a successful rebuild.

## 繁體中文

Linux 安裝程式預設選用無根權限 Podman，並將 `exec.kind` 設為 `podman`。可用 `--sandbox podman` 明確選用。首次安裝也可設定 `TSUGIMORI_SANDBOX=podman`。

工作區擁有者可在 `tsugimori.json` 將 `exec.kind` 設為 `podman`，在 Linux 上以服務使用者的無根權限執行。沙箱根檔案系統唯讀，只有聊天室工作目錄可寫入主機。離線容器預設閒置 10 分鐘後停止，下次執行時重新啟動。需要網路或單次安裝時會使用一次性容器。

在 `exec.request` 提供 `packages.apt` 或 `packages.pip` 即可請求安裝套件，每種最多 20 個。pip 可使用 `==版本`。指令不需網路時可省略 `domains`。套件鏡像站只能在建置映像檔時使用。擁有者及持有 `sandbox` 授權的操作員可核准這一次、核准此聊天室或拒絕。只有擁有者可核准所有聊天室。逾時視同拒絕。建置失敗會回傳記錄末段，並保留原套件清單。

`/sandbox` 顯示基礎與聊天室套件清單、映像檔狀態、閒置設定及待核准請求。持有 `sandbox` 授權的操作員可用 `/sandbox remove <apt|pip> <名稱>` 移除聊天室套件。擁有者可用 `/sandbox base add <apt|pip> <名稱>` 或 `/sandbox base remove <apt|pip> <名稱>` 修改基礎套件清單。修改會在映像檔成功建置後生效。
