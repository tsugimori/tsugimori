# Chromium browser

This optional plugin adds `web.browse` and the `browser` extractor for `web.media`. Logged-in browsing adds `web.act`, `web.request_site`, `web.remove_site`, and `web.handoff` when the Selkies control service is available. Bitwarden can use the logged-in browser for `web.login` and `web.signup`.

## Setup

For anonymous browsing, add the following entry to the workspace's `tsugimori.json`.

```json
{
  "plugins": {
    "browser-chromium": {}
  }
}
```

Run `tsugimori setup <workspace> --yes` as the gateway service user. Setup installs the headless shell in `runtime/browser-chromium/chromium` and prompts before using sudo to install Linux system libraries when running through the installer. Linux requires unprivileged user namespaces for the Chromium sandbox. The gateway tests the headless shell at startup. If it fails, `/status` reports the fix command and the gateway hides the browser tools until a health check passes.

Set `enabled: false` on the plugin entry to disable it. `web.fetch` and `web.download` remain available to agents allowed to fetch from the web. `web.media` can use any other enabled extractor, such as [yt-dlp](../yt-dlp/README.md).

## Logged-in browsing

In the plugin entry, set `display` to the gateway's local X display and list permitted domains in `sites`. Each site has a `match` hostname and a `profile` name. All sites share one profile. A site can select a named route from `web.routes` and can set `concurrent: false` to give one task at a time access.

Install the full browser as the gateway service user from a standard deployment directory.

```sh
node app/current/plugins/browser-chromium/node_modules/playwright-core/cli.js install chromium --no-shell
```

The profile lives in `runtime/browser-chromium/profile`. For owner handoff, configure the Selkies plugin with the same display and a restricted `handoff.control` ingress endpoint. Chromium pauses agent actions and accepts downloads only while the Selkies service reports an active owner. [Selkies setup](../handoff-selkies/README.md)

An existing top-level `browser` block moves to the enabled plugin entry the first time the workspace config is loaded. When the plugin starts, it moves the legacy profile from `runtime/browser` if a new profile does not already exist. The browser removes its obsolete `owner.lock` during startup. The Selkies plugin owns the new lock at `runtime/handoff-selkies/owner.lock`.
