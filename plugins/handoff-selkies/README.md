# Selkies browser handoff

This workspace plugin lets the owner see and control the logged-in [Chromium browser](../browser-chromium/README.md). It runs a 1920×1080 Xvfb display, the Selkies control stream, and an optional read-only viewer, and publishes them through [ingress](../../packages/ingress/README.md). With it, the Chromium plugin offers `web.handoff`, which hands the current tab to the owner for steps the agent cannot complete.

## Requirements

- Debian or Ubuntu, for the `xvfb` and `python3-venv` packages that setup installs.
- The [Chromium browser plugin](../browser-chromium/README.md) with logged-in browsing on the same display.
- An [ingress provider](../../packages/ingress/README.md) with authentication configured, to publish the streams.

## Setup

Run `/setup add handoff-selkies` as the workspace owner, or add the plugin and its ingress endpoints to `tsugimori.json`. Configure the Chromium plugin with the same display.

```json
{
  "ingress": {
    "provider": "cloudflare",
    "owner": { "email": "owner@example.com" },
    "endpoints": {
      "handoff.control": { "hostname": "control.example.com" },
      "handoff.viewer": { "hostname": "view.example.com" }
    }
  },
  "plugins": {
    "browser-chromium": {
      "display": ":99",
      "sites": [{ "match": "example.com", "profile": "main" }]
    },
    "handoff-selkies": {
      "exposure": "during-handoff",
      "viewer": { "port": 6081 }
    }
  }
}
```

Then run setup as the gateway service user.

```sh
corepack pnpm exec tsugimori setup <workspace> --yes
```

Setup installs the `xvfb` and `python3-venv` system packages and installs Selkies 2.2.1 into `runtime/handoff-selkies/selkies`. At startup the gateway checks the executables and the control port. `/status` shows fixes for failed checks, and handoff is unavailable until the checks pass.

## Configuration

| Key           | Default    | Description                                                                                                                  |
| ------------- | ---------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `display`     | `":99"`    | Local X display shared with Chromium.                                                                                        |
| `xvfb`        | `true`     | Start Xvfb on that display. Set to `false` to use an existing 1920×1080 display.                                             |
| `controlPort` | `6080`     | Loopback port for the Selkies control stream.                                                                                |
| `exposure`    | `"always"` | `"always"` publishes the streams while they run. `"during-handoff"` publishes them only until the handoff ends or times out. |
| `viewer`      | Off        | Set `{ "port": 6081 }` to run the read-only viewer on that port. It must differ from `controlPort`.                          |

### Ingress endpoints

| Endpoint                               | Purpose                                     |
| -------------------------------------- | ------------------------------------------- |
| `ingress.endpoints["handoff.control"]` | Control stream. Required for `web.handoff`. |
| `ingress.endpoints["handoff.viewer"]`  | Read-only viewer, when `viewer` is set.     |

Both endpoints are restricted, with an allow list of `["owner"]` by default. Configure the provider's authentication before publishing them. Anyone who can reach `handoff.control` can operate the browser with the accounts it is signed in to. `handoff.viewer` is read-only but still lets the allow list view signed-in pages. See [`@tsugimori/ingress`](../../packages/ingress/README.md) for endpoint and provider settings.

## How it runs

The gateway supervises Xvfb, the control stream, and the viewer. It restarts failed processes with backoff and stops them on shutdown.

Each process runs in its own process group, which the gateway records in `runtime/handoff-selkies/processes.json` and removes when the group stops normally. A gateway that is killed before its normal stop leaves these processes running, and they keep the display and the control port. Before the plugin starts its own processes, it stops every recorded group that still runs the recorded command: SIGTERM first, then SIGKILL after two seconds. It identifies a process by its ID, start time, and boot, so it never stops an unrelated process that reused the ID. Each stopped group is logged as `selkies.leftover_stopped` with its process ID, command, and reason, and a recorded process that is already gone is logged as `selkies.leftover_gone`.

All HTTP and WebSocket listeners bind to `127.0.0.1`. The read-only Selkies process uses a dynamically selected internal port behind an in-process proxy. The proxy forwards HTTP and WebSocket requests with view-only credentials. The gateway creates and reuses the private `runtime/handoff-selkies/viewer-secret` file with mode `0600`.

## Owner control

The control stream creates `runtime/handoff-selkies/owner.lock` when a control client connects and removes it after the last control client disconnects. Read-only viewers never hold the lock.

While the lock exists, Chromium pauses agent actions and accepts downloads, so the owner can install Chrome Web Store extensions such as Bitwarden. Agent reads wait for the owner to release control; see [Owner control and handoff](../browser-chromium/README.md#owner-control-and-handoff).

## Handoff

`web.handoff` is offered to every task that can reply in its chat when the Chromium plugin has a display and sites and both plugins use the same `display`. A call fails with a clear error until the task has an open persistent tab and the control endpoint is usable. The agent passes a reason; the tool brings the tab to the front and sends the reason and the control link to the task's chat. With `exposure: "during-handoff"`, the gateway publishes the control endpoint (and the viewer, when configured) for this handoff only. The handoff ends when the owner disconnects or after 15 minutes.

## Troubleshooting

| Symptom                                           | Fix                                                                                         |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `/status` reports a failed Xvfb or Selkies check  | Run `corepack pnpm exec tsugimori setup <workspace> --yes` as the gateway service user.     |
| The agent has no `web.handoff` tool               | Set the same `display` in both plugins and configure at least one Chromium site.            |
| `web.handoff` reports that handoff is unavailable | Configure `ingress.endpoints["handoff.control"]` and check the Selkies status in `/status`. |
| `/viewer/port must differ from controlPort`       | Choose a different viewer port.                                                             |
