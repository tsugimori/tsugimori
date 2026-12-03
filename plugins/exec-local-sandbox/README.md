# Local sandbox

This execution backend uses bubblewrap on Linux to isolate commands, files, and background services by conversation. Each chat has a persistent workdir.

## Configuration

Add the top-level `exec` section in `tsugimori.json`.

```json
{
  "exec": {
    "kind": "local-sandbox",
    "denyRead": ["~/private", "private-data"]
  }
}
```

`"exec": {}` enables the backend with kind `local-sandbox` and an empty list of additional read restrictions. `denyRead` accepts up to 64 distinct paths. Relative paths resolve from the workspace, and `~/` resolves from the service user's home. Built-in restrictions cover workspace credentials, agent login directories, and private host and chat paths. The backend needs no credentials.

## Setup, checks, and status

The one-shot installer enables the local sandbox in new Linux workspaces and offers to install bubblewrap after guided setup. The host also needs unprivileged user namespaces. For a manually configured workspace, `corepack pnpm exec tsugimori setup [dir]` prints the package-manager command when bubblewrap is missing and a supported manager is present. Add `--yes` to run it.

`tsugimori doctor` checks the host platform, bubblewrap availability, and whether bubblewrap can create isolated namespaces. Host namespace policy or AppArmor can block that check. If these checks fail, the gateway disables its shell and file tools while chat remains available. The **System** section of `/status` shows sandbox availability.

## Tools and limits

| Agent tool                | Behavior                                                                                                                                                                                                                               |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `exec.run`                | Takes an argument vector `cmd`, optional `timeoutMs`, and optional `backgroundPort`. The default timeout is 30 seconds for a foreground command and 10 seconds to start a background service. An explicit timeout can be 1–300,000 ms. |
| `exec.request`            | Runs one command through a per-run HTTP proxy. Requires `cmd`, a `reason` of up to 300 characters, and `domains` with 1–20 entries. Takes optional `timeoutMs`.                                                                        |
| `exec.read`, `exec.write` | Read and write UTF-8 files inside the current chat's workdir, subject to path restrictions.                                                                                                                                            |
| `exec.stop`               | Stops this chat's execution session and its background services.                                                                                                                                                                       |

Commands run with a minimal environment and isolated network. Persistent writes go to the chat workdir, mounted as `/workspace` inside the sandbox. A service started with `exec.run` and `backgroundPort` can be published from that chat through the [preview plugin](../tunnel-cloudflare/README.md). Rule and skill edits can be recorded by the gateway when Git is available. Agent connectors have their own built-in tool policies in addition to these gateway tools.

Every command runs in an isolated network namespace without a direct route to the host or internet. For `exec.request`, use an exact hostname such as `api.example.com` or a wildcard such as `*.example.com`, which covers the base domain and its subdomains. A name needs at least two labels; IP literals, ports, and URLs are invalid. Broad wildcards such as `*.co.uk` are accepted, so review the domain list on the approval card. The proxy checks each HTTP request and HTTPS CONNECT tunnel against the requested domains, rejects private addresses, pins the connection to a checked IP, and caps transferred bytes. The sandbox sets standard HTTP proxy environment variables with an empty `NO_PROXY`. Commands that require direct network connections fail. The result lists up to ten distinct hosts the proxy denied.

The approval card shows the full argv, reason, requested domains, and domains without standing approval. An owner or an operator with the `sandbox` grant can approve **This time only**, approve **This chat**, or deny a local sandbox request. **All chats** requires the owner. On platforms with linked replies, use `yes`, `this chat`, `all chats`, or `no`. Requests expire after two minutes. Standing domains are saved in `sandbox-egress.json` at the workspace root. A later request skips the card when its domains are all covered by the chat and global grants together. Its proxy still allows only the domains requested for that run.

The owner can use `/sandbox` to see pending requests and standing domains for this chat and all chats. Use `/sandbox remove <domain>` to remove a standing entry from the current chat, or `/sandbox remove --global <domain>` to remove a global entry. To revoke a wildcard, pass the stored wildcard itself.

The backend creates `.config/` in the chat workdir and mounts the directory read-only at `/workspace/.config`. It contains the chat's `agents.json` and `permissions.json` when configured. Files replaced by an editor on the host remain read-only in running sandboxes. The writable mount covers only the chat workdir.

Place shared reference files in `references/` next to the workspace's `AGENTS.md` and list them there. Every chat can use `exec.run` to read the files at `/references`. The mount is read-only and subject to `denyRead`.
