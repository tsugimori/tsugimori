# Selkies browser handoff

This workspace plugin runs a 1920×1080 Xvfb display, the Selkies control
stream, and an optional read-only stream with an in-process proxy. The
gateway restarts failed processes with backoff and stops them on shutdown.
Chromium uses the `display.handoff` workspace service to pause agent
actions and allow owner downloads while a control client is connected.

## Setup

Add this example to the workspace's `tsugimori.json` and configure the
Chromium plugin with the same display.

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
    "handoff-selkies": {
      "exposure": "during-handoff",
      "viewer": { "port": 6081 }
    }
  }
}
```

Run `tsugimori setup <workspace> --yes` as the gateway service user on
Debian or Ubuntu. Setup installs the `xvfb` and `python3-venv` system
packages and installs Selkies 2.2.1 into `runtime/handoff-selkies/selkies`.
At startup, the gateway checks the executables and the control port.
`/status` shows fixes for failed checks, and the handoff tool is unavailable
until the checks pass.

| Option        | Default    | Meaning                                                                                                     |
| ------------- | ---------- | ----------------------------------------------------------------------------------------------------------- |
| `display`     | `":99"`    | Local X display shared with Chromium.                                                                       |
| `xvfb`        | `true`     | Start Xvfb on that display. Set to `false` to use an existing 1920×1080 display.                            |
| `controlPort` | `6080`     | Loopback port for the Selkies control stream.                                                               |
| `exposure`    | `"always"` | Publish while the streams run, or select `"during-handoff"` to publish until the handoff ends or times out. |
| `viewer`      | Off        | Set `{ "port": 6081 }` to expose the optional read-only viewer on that port.                                |

All HTTP and WebSocket listeners bind to `127.0.0.1`. The read-only
Selkies process uses a dynamically selected internal port. The proxy
forwards HTTP and WebSocket requests with view-only credentials. The
gateway creates and reuses the private `runtime/handoff-selkies/viewer-secret`
file with mode `0600`.

Configure the provider's authentication before publishing the endpoints.
Both endpoints are restricted, with an allow list of `["owner"]` by
default. Anyone on `handoff.control` can operate the browser with the
accounts it is logged into. `handoff.viewer` is read-only and lets the
allow list view logged-in pages. See [Ingress](../../README.md#ingress)
for provider settings.

The control stream creates `runtime/handoff-selkies/owner.lock` on
connection and removes it after the last control client disconnects.
Read-only connections leave the lock alone.

## Retire the previous systemd units

The first config load moves the legacy control hostname to
`ingress.endpoints["handoff.control"].hostname`. Configure the provider
and optional viewer endpoint before exposing either stream.

On the deployment host, list the previous units.

```sh
systemctl list-unit-files 'tsugimori-xvfb.service' 'tsugimori-selkies*.service'
```

Before starting the upgraded gateway, pass all four unit names to
`sudo systemctl disable --now`. These are `tsugimori-xvfb.service` and the
three `tsugimori-selkies*` units for control, read-only streaming, and
the view proxy. Then run setup and start the gateway. The browser plugin
removes the obsolete `runtime/browser-chromium/owner.lock` during startup.
