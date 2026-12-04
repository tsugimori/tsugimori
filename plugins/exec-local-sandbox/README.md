# Local sandbox

This execution backend uses bubblewrap on Linux to isolate commands, files, and background services by conversation. Each chat has a persistent workdir.

## Configuration

Add the top-level `exec` section in `tsugimori.json`.

```json
{
  "exec": {
    "kind": "local-sandbox",
    "denyRead": ["~/private", "private-data"],
    "network": { "mode": "allowlist" }
  }
}
```

`"exec": {}` enables the backend with kind `local-sandbox` and an empty list of additional read restrictions. `denyRead` accepts up to 64 distinct paths. Relative paths resolve from the workspace, and `~/` resolves from the service user's home. Built-in restrictions cover workspace credentials, agent login directories, and private host and chat paths. The backend needs no credentials. Bubblewrap refuses the `packages` field in `exec.request`. For apt and pip package approvals, select the [rootless Podman backend](../exec-podman/README.md).

## Setup, checks, and status

Select bubblewrap in the Linux installer with `--sandbox bubblewrap` or set `TSUGIMORI_SANDBOX=bubblewrap` for a new install. The installer adds `bubblewrap` to the system package batch if needed and writes `exec.kind` as `local-sandbox`. The host also needs unprivileged user namespaces. For a manually configured workspace, `corepack pnpm exec tsugimori setup [dir]` prints the package-manager command when bubblewrap is missing and a supported manager is present. Add `--yes` to run it.

在 Linux 上，可用 `--sandbox bubblewrap` 選用此後端，首次安裝也可設定 `TSUGIMORI_SANDBOX=bubblewrap`。安裝程式會視需要將 `bubblewrap` 加入系統套件安裝清單，並將 `exec.kind` 設為 `local-sandbox`。

`tsugimori doctor` checks the host platform, bubblewrap availability, and whether bubblewrap can create isolated namespaces. Host namespace policy or AppArmor can block that check. If these checks fail, the gateway disables its shell and file tools while chat remains available. The **System** section of `/status` shows sandbox availability.

## Tools and limits

| Agent tool                | Behavior                                                                                                                                                                                                                                                 |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `exec.run`                | Takes an argument vector `cmd`, optional `timeoutMs`, and optional `backgroundPort`. The default timeout is 30 seconds for a foreground command and 10 seconds to start a background service. An explicit timeout can be 1–300,000 ms.                   |
| `exec.request`            | Requests one command through a per-run HTTP proxy. Takes `cmd`, a `reason` of up to 300 characters, and optional `timeoutMs`. Active domain filtering requires 1–20 entries in `domains`. `open` makes `domains` optional. `strict` refuses immediately. |
| `exec.read`, `exec.write` | Read and write UTF-8 files inside the current chat's workdir, subject to path restrictions.                                                                                                                                                              |
| `exec.stop`               | Stops this chat's execution session and its background services.                                                                                                                                                                                         |

Commands run with a minimal environment and isolated network. Persistent writes go to the chat workdir, mounted as `/workspace` inside the sandbox. A service started with `exec.run` and `backgroundPort` can be published from that chat through the [preview plugin](../tunnel-cloudflare/README.md). Rule and skill edits can be recorded by the gateway when Git is available. Agent connectors have their own built-in tool policies in addition to these gateway tools.

Every command runs in an isolated network namespace without a direct route to the host or internet. Entries in `domains` can be exact hostnames such as `api.example.com` or wildcards such as `*.example.com`, which cover the base domain and its subdomains. Hostnames need at least two labels. IP literals, ports, and URLs are invalid as domain entries. Broad wildcards such as `*.co.uk` are accepted, so review the domain list on the approval card. The proxy checks each HTTP request and HTTPS CONNECT tunnel against the requested domains when domain filtering is active. In every proxy mode it blocks private, loopback, and link-local addresses, pins connections to checked IPs, and caps transferred bytes. The sandbox sets standard HTTP proxy environment variables with an empty `NO_PROXY`. Commands that require direct network connections fail. The tool result reports the mode and lists up to ten distinct hosts the proxy denied. The gateway logs the mode with each decision.

The approval card shows the full argv, reason, requested domains, and domains without standing approval. An owner or an operator with the `sandbox` grant can approve **This time only**, approve **This chat**, or deny a local sandbox request. **All chats** requires the owner. On platforms with linked replies, use `yes`, `this chat`, `all chats`, or `no`. Requests expire after two minutes. Standing domains are saved in `sandbox-egress.json` at the workspace root. In `allowlist` and `auto-approve`, a later request skips the card when its domains are all covered by the chat and global grants together. The proxy limits each run to the domains requested for that run.

The owner can use `/sandbox` to see the effective network mode, pending requests, and standing domains for this chat and all chats. Use `/sandbox remove <domain>` to remove a standing entry from the current chat, or `/sandbox remove --global <domain>` to remove a global entry. To revoke a wildcard, pass the stored wildcard itself.

The backend creates `.config/` in the chat workdir and mounts the directory read-only at `/workspace/.config`. It contains the chat's `agents.json` and `permissions.json` when configured. Files replaced by an editor on the host remain read-only in running sandboxes. The writable mount covers only the chat workdir.

Place shared reference files in `references/` next to the workspace's `AGENTS.md` and list them there. Every chat can use `exec.run` to read the files at `/references`. The mount is read-only and subject to `denyRead`.

## Network modes

The owner sets the workspace default with `exec.network.mode` in `tsugimori.json`. `/sandbox network` reports the effective mode and its source. Use `/sandbox network <mode>` to save an override for the current chat in `sandbox-egress.json` and `/sandbox network default` to clear the override. Changing the effective mode invalidates pending network requests in that chat. Only the owner can change the workspace default. The owner and operators with the `sandbox` grant in that chat can change or clear the chat override.

| Mode           | Behavior                                                                                                                         |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `strict`       | Refuses `exec.request` immediately without a card.                                                                               |
| `allowlist`    | The built-in default. Standing domain grants allow requests through the domain-filtered proxy. Uncovered domains require a card. |
| `auto-approve` | Uses the same proxy and standing grants. Sends uncovered domains to the reviewer before opening a card.                          |
| `open`         | The guarded proxy admits any public host without a card. `domains` is optional.                                                  |

### 網路模式

工作區擁有者可在 `tsugimori.json` 的 `exec.network.mode` 設定全域預設。`/sandbox network` 會顯示目前生效的模式和來源。擁有者或在該聊天室有 `sandbox` 權限的 operator 可用 `/sandbox network <模式>` 覆寫目前聊天室的模式，設定會儲存在 `sandbox-egress.json`。用 `/sandbox network default` 清除覆寫。生效模式變更時，此聊天室待核准的網路請求會失效。只有擁有者可變更全域預設；擁有者和在該聊天室有 `sandbox` 權限的 operator 可變更或清除聊天室覆寫。

| 模式           | 行為                                                                                   |
| -------------- | -------------------------------------------------------------------------------------- |
| `strict`       | 立即拒絕 `exec.request`，不顯示核准卡片。                                              |
| `allowlist`    | 內建預設。已獲長期核准的網域可透過篩選網域的代理伺服器使用。其餘網域需要透過卡片核准。 |
| `auto-approve` | 使用相同的代理伺服器與長期網域授權。未獲長期核准的網域會先交由模型審核。               |
| `open`         | 代理伺服器允許連線至任何公開主機，不顯示核准卡片。可省略 `domains`。                   |

代理伺服器會封鎖私有、回送與連結本地位址，並限制傳輸量。工具結果與閘道紀錄都會顯示生效的模式。

## Automatic approval review

Use `auto-approve` as the workspace default or chat override to enable automatic review.

The gateway checks standing domain grants first. For an uncovered request, it sends the command, requested domains, stated reason, chat identifiers, and triggering message text to a separate tool-free model run. Approval applies to that request only. If the reviewer escalates, fails, or times out, the usual approval card shows the reason in the workspace locale. The agent receives the review verdict and reason with the tool result.

- `approvals.review.agent` selects a configured agent ID for the reviewer. By default the gateway uses the chat's provider.
- `approvals.review.model` overrides the reviewer model. Codex defaults to `codex-auto-review` when its catalog lists it, otherwise to a small text model (`nano`, `mini`, then `luna`). Claude Agent SDK defaults to Haiku.
- `approvals.review.timeoutMs` sets the deadline in milliseconds. It defaults to 30,000.

### 自動審核

將工作區預設或聊天室覆寫設為 `auto-approve` 即可啟用自動審核。已有長期網域授權的請求會直接執行。其餘請求的指令、網域、申請原因、聊天室識別資料及觸發訊息會交由獨立且無工具的模型審核。

自動同意只適用於當次請求。需要人工確認、審核失敗或逾時時，系統會顯示原本的核准卡片，並以工作區語言附上審核原因。工具結果也會提供審核判定和原因。

- `approvals.review.agent` 可指定已設定的代理程式 ID。預設使用聊天室的供應商。
- `approvals.review.model` 可指定審核模型。Codex 預設使用模型目錄中的 `codex-auto-review`；目錄裡沒有時，改用小型文字模型（依序找 `nano`、`mini`、`luna`）。Claude Agent SDK 預設使用 Haiku。
- `approvals.review.timeoutMs` 是審核期限，單位為毫秒，預設為 30,000。

Bubblewrap 不支援 `exec.request` 的 `packages` 欄位。若需要 apt 或 pip 套件核准，請選用[無根權限 Podman 後端](../exec-podman/README.md)。
