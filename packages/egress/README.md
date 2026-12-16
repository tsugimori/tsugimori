# @tsugimori/egress

`@tsugimori/egress` makes every outbound connection the gateway opens on behalf of an agent: guarded HTTP(S) requests to public addresses, the proxies that sandboxes and browsers use, and the SOCKS5 route tunnels configured in `web.routes`. Read this if you configure routes or work on code that fetches from the web.

## Where it fits

| Consumer                                                            | What it uses                                                                                                                                                     |
| ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@tsugimori/core` web tools                                         | `web.fetch`, `web.download`, and `web.media` use `requestPublicWeb`, the download helpers, and the page-source search. See [Web tools](../../docs/web-tools.md). |
| `@tsugimori/core` sandbox execution                                 | `exec.request` network access and Podman package builds run through a Unix-socket proxy with a domain allowlist.                                                 |
| `@tsugimori/core` media extraction                                  | [yt-dlp](../../plugins/yt-dlp/README.md) receives a loopback HTTP proxy that follows `web.routes`.                                                               |
| [Chromium browser plugin](../../plugins/browser-chromium/README.md) | Anonymous and logged-in browsers connect through a loopback proxy. The plugin also uses the download and page-source helpers.                                    |

The gateway owns a single `RouteTunnels` instance, configures it from `web.routes` on every configuration load, and exposes it to plugins as the `web.routes` workspace service when web access is allowed for the task. The package depends on `@tsugimori/config` (route types) and `@tsugimori/plugin-sdk`.

## Public API

Main entry (`@tsugimori/egress`):

| Export                                                            | Purpose                                                                                                                            |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `requestPublicWeb`                                                | Make a guarded GET with DNS validation, address pinning, redirects, and a deadline, then hand the response to a consumer callback. |
| `readWebBody`                                                     | Read a response body up to a byte limit and report truncation.                                                                     |
| `parsePublicWebUrl`                                               | Parse an HTTP(S) URL, optionally HTTPS only, and reject URLs with credentials.                                                     |
| `resolvePublicWebAddresses`                                       | Resolve a hostname and fail with `BlockedPublicWebAddress` if any address is non-public.                                           |
| `connectPublicSocket`                                             | Open a TCP connection to vetted addresses, alternating address families, with an optional handshake (used for SOCKS5).             |
| `BlockedPublicWebAddress`                                         | Tool failure thrown for blocked destinations.                                                                                      |
| `startEgressProxy`                                                | Start the sandbox proxy (Unix socket with an allowlist) or a browser proxy (loopback TCP with optional routes).                    |
| `unavailableRouteHeader`                                          | Response header (`x-tsugimori-browser-route-unavailable`) the browser proxy sets when a route cannot connect.                      |
| `RouteTunnels`, `RouteUnavailable`                                | Manage `web.routes` SOCKS5 tunnels and per-site route selection.                                                                   |
| `matchesDomain`, `siteFor`, `siteForHostname`                     | Match a hostname against a domain and its subdomains; pick the most specific configured browser site.                              |
| `normalizeSandboxDomain`, `sandboxDomains`, `coversSandboxDomain` | Validate and compare sandbox allowlist entries such as `example.com` and `*.example.com`.                                          |

Subpath exports:

| Subpath                                 | Exports                                                                                                                                                                                                                                                            |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `@tsugimori/egress/web-download`        | `requestWebDownload` (guarded GET with a browser-like user agent, 60-second default deadline), `downloadMime` (content sniffing), `maxDownloadBytes` (50 MiB).                                                                                                     |
| `@tsugimori/egress/download-file`       | `writeDownloadFile` (exclusive create, mode `0600`), `removeTemporaryFiles`, `safeExtension`, `mediaExtensions` (MIME type to file extension).                                                                                                                     |
| `@tsugimori/egress/web-media-files`     | `downloadMedia`, `clipMedia` (ffmpeg through the proxy, including HLS and DASH), `inspectMedia`, `sampleMediaFrames`, `composeMediaSheets`, `MediaSizeLimit`.                                                                                                      |
| `@tsugimori/egress/web-media-subtitles` | `mediaSubtitleText` (timestamped excerpt from WebVTT or SRT, 12,000 characters by default), `mediaTimestamp`.                                                                                                                                                      |
| `@tsugimori/egress/web-page-source`     | `inspectPageSource` (`sourceFind` matches and `pageData`), `pageSourceProperties` (tool schema fragment), `textOffsetProperties`, `textPageStart`, `textPageEnd`, and `textPageNotice` (paging readable text), HTML entity and attribute helpers, `renderWebText`. |

## Guarded HTTP requests

`requestPublicWeb` applies the same checks to every hop:

- Only `http:` and `https:` URLs are accepted (or only `https:` when the caller asks), and URLs with a user name or password are rejected.
- The gateway resolves the hostname itself. If any resolved address is non-public, the request fails. Blocked ranges include private, loopback, link-local, carrier-grade NAT, documentation, benchmarking, multicast, and reserved IPv4 networks; IPv6 must be global unicast and excludes 6to4, Teredo, documentation, and scoped addresses.
- The connection goes to a vetted IP address. The HTTP `Host` header and TLS server name still use the URL's hostname, and TLS certificates are verified.
- Up to three redirects (301, 302, 303, 307, 308) are followed. Each redirect target is parsed, resolved, and checked again before connecting.
- Connection attempts alternate IPv4 and IPv6 addresses, start a new attempt every 250 ms, try each address up to three times (at least six attempts), and give up after 10 seconds. The TLS handshake has its own 10-second limit.
- The caller sets the overall deadline. Requests send `Accept-Encoding: identity`, so bodies arrive unencoded.

Failures surface as tool failures with short messages such as "download timed out" or "download failed (ECONNREFUSED)".

## Sandbox and browser proxies

`startEgressProxy` runs an HTTP proxy that clients reach without any direct network path. It accepts plain HTTP requests and `CONNECT` tunnels, checks each request (including requests that follow a redirect), resolves the destination, rejects non-public addresses, and pins the upstream connection to a vetted address. Hop-by-hop and proxy headers are stripped, and HTTP upgrade requests are refused.

| Mode    | Listener                                | Used by                                                                    | Behavior                                                                                                                                                                                                                                                                                                  |
| ------- | --------------------------------------- | -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sandbox | Unix socket in a private temp directory | `exec.request` runs and Podman package builds                              | Only allowlisted domains pass (all public hosts in `open` network mode). A denied or blocked HTTP request gets `403`, a denied `CONNECT` is closed, and up to 10 denied hosts per run are reported back to the agent. Traffic is capped at 64 MiB per run in both directions (1 GiB for a package build). |
| Browser | `127.0.0.1` on a random port            | Chromium (anonymous and logged-in), yt-dlp, browser-based media extraction | Optional `resolveRoute` sends a destination through a `web.routes` tunnel. When the route cannot connect, the proxy answers `502`; plain HTTP responses also carry `x-tsugimori-browser-route-unavailable: <route>`. A shared proxy leaves byte limits to its callers.                                    |

When the selected route for a hostname changes, `refreshRoutes()` closes the proxy's open connections that use the previous route, so the next request uses the new one. Sandbox network modes and approvals are described in the [local sandbox plugin](../../plugins/exec-local-sandbox/README.md#network-modes).

## SOCKS5 routes

`web.routes` in `tsugimori.json` defines named SOCKS5 tunnels. A route changes the IP address and region that a site sees. Browser sites select a route with `plugins["browser-chromium"].sites[].route`, the agent can pass `route` to `web.browse`, and [yt-dlp](../../plugins/yt-dlp/README.md) uses the current route for hosts that match a configured browser site. Routes work without a headed browser. See the [Chromium browser plugin](../../plugins/browser-chromium/README.md) for per-site route selection.

```json
{
  "web": {
    "enabled": false,
    "routes": {
      "tpe": {
        "socks5": "127.0.0.1:18080",
        "command": [
          "/usr/bin/ssh",
          "-N",
          "-o",
          "BatchMode=yes",
          "-o",
          "ExitOnForwardFailure=yes",
          "-o",
          "ServerAliveInterval=30",
          "-D",
          "127.0.0.1:18080",
          "browser@taipei.example.com"
        ]
      }
    }
  }
}
```

A `web` section turns on the admin web UI unless it sets `"enabled": false`, as in this example. Omit `enabled` if you also want the admin UI. See [Web configuration](../../plugins/web/README.md#configuration).

| Field            | Rules                                                                                                                                    |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Route name (key) | 1–32 characters: lowercase letters, digits, or hyphens, starting with a letter. `direct` is reserved for a direct connection.            |
| `socks5`         | Required. Loopback endpoint `127.0.0.1:<port>` or `[::1]:<port>` with a valid port.                                                      |
| `command`        | Required. Argument array that starts with an absolute executable path. It runs without a shell. Arguments cannot contain NUL characters. |

### Tunnel lifecycle

- **Start.** The gateway starts the command on the first connection that needs the route. It first checks that nothing already listens on the endpoint and that no other route is using it, then polls the endpoint every 200 ms for up to 15 seconds until it accepts connections.
- **Connect.** DNS is resolved by the gateway, and every address must pass the public-address check. The gateway then sends a SOCKS5 `CONNECT` (no authentication) for the vetted IP address, so the tunnel never resolves names.
- **Idle stop.** After 10 minutes without open connections, the gateway stops the command.
- **Failures.** A start that fails or times out counts as a failure. After three failed starts within five minutes, the route reports unavailable until the window passes. Browser tools report the unavailable route to the agent.
- **Stop.** The gateway sends `SIGTERM` and then `SIGKILL` after 5 seconds. It stops every tunnel on shutdown.
- **Logs.** `browser.route_started`, `browser.route_stopped` (with the reason `idle`, `exit`, `start_failed`, `config_changed`, or `shutdown`, and the exit code), and `browser.route_set` when a site's selected route changes. Command output can contain arguments or credentials, so the gateway keeps at most the last 4 KiB in memory and logs only its size.

### Reloading routes

Route changes apply when the gateway reloads `tsugimori.json`. A route whose settings are unchanged keeps its running tunnel. A changed or removed route stops, its open connections close, and new connections wait until it has stopped. A changed route starts again with the new settings on its next use.

A per-site route chosen at run time (for example `route: "tpe"` on `web.browse`) is kept in memory until the gateway restarts or another selection is made. Without a selection, a site uses its configured `route`, or `direct`.

### Troubleshooting routes

| Symptom                                 | Check                                                                                                                                                       |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Browser route "<name>" is unavailable` | Run the command by hand as the service user. With SSH, `BatchMode=yes` fails instead of prompting, so the key must be usable without a passphrase prompt.   |
| Route never starts                      | Another process already listens on the `socks5` port, or two routes share the same endpoint. Pick a free port and match it in `command` (for example `-D`). |
| Configuration rejected                  | The `command` does not start with an absolute path, the endpoint is not loopback, or a browser site names a route that is not in `web.routes`.              |
| Route stops working after three tries   | The route is paused after three failed starts in five minutes. Fix the command and wait, or change the route to restart it.                                 |

## Download and media helpers

- `writeDownloadFile` creates files with an exclusive open and mode `0600`, adds them to the task's temporary-file set, and removes partial files on failure.
- `downloadMime` sniffs images, PDF, Ogg, WebM, MP4/M4A, AVIF, HEIC, and MP3 before falling back to the response `Content-Type`.
- `downloadMedia` streams a media URL to disk, rejects HTML or JSON pages, partial (`206`) responses, empty bodies, and files over the byte limit.
- `clipMedia` runs ffmpeg with the browser proxy as its HTTP proxy, restricted protocols and demuxers, and an optional time range.
- `sampleMediaFrames` and `composeMediaSheets` produce JPEG frames and labeled contact sheets: 12 frames per sheet in four columns and up to four sheets, or up to 12 single frames. Frame selection is evenly spaced by default, or fixed-interval, or scene-based with a default threshold of `0.3`.

The tools built on these helpers, and their limits, are described in [Web tools](../../docs/web-tools.md).
