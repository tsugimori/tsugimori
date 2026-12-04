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
  "plugins": {
    "handoff-selkies": {
      "controlUrl": "https://control.example.com",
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

| Option        | Default | Meaning                                                                          |
| ------------- | ------- | -------------------------------------------------------------------------------- |
| `display`     | `":99"` | Local X display shared with Chromium.                                            |
| `xvfb`        | `true`  | Start Xvfb on that display. Set to `false` to use an existing 1920×1080 display. |
| `controlPort` | `6080`  | Loopback port for the Selkies control stream.                                    |
| `controlUrl`  | Omitted | HTTPS URL the owner opens. Required to offer `web.handoff`.                      |
| `viewer`      | Off     | Set `{ "port": 6081 }` to expose the optional read-only viewer on that port.     |

All HTTP and WebSocket listeners bind to `127.0.0.1`. The read-only
Selkies process uses a dynamically selected internal port. The proxy
forwards HTTP and WebSocket requests with view-only credentials. The
gateway creates and reuses the private `runtime/handoff-selkies/viewer-secret`
file with mode `0600`.

Publish `controlUrl` only behind owner-only access, such as a Cloudflare
Tunnel hostname protected by an owner-only Cloudflare Access policy.
The loopback control stream grants full desktop control and has no
Selkies login. Point the control tunnel at `controlPort`. For read-only
viewing, point a separate hostname at `viewer.port`. Use an access policy
appropriate for everyone who can see the browser's logged-in pages.

The control stream creates `runtime/handoff-selkies/owner.lock` on
connection and removes it after the last control client disconnects.
Read-only connections leave the lock alone.

## Retire the previous systemd units

The first config load moves the Chromium plugin's legacy `controlUrl`
to the enabled `handoff-selkies` entry and copies the display. Add the
optional `viewer` entry explicitly to keep the read-only hostname working.

On the deployment host, list the previous units.

```sh
systemctl list-unit-files 'tsugimori-xvfb.service' 'tsugimori-selkies*.service'
```

Before starting the upgraded gateway, pass all four unit names to
`sudo systemctl disable --now`. These are `tsugimori-xvfb.service` and the
three `tsugimori-selkies*` units for control, read-only streaming, and
the view proxy. Then run setup and start the gateway. The browser plugin
removes the obsolete `runtime/browser-chromium/owner.lock` during startup.
