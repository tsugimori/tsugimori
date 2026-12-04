# Bitwarden

The Bitwarden plugin adds `web.login` and `web.signup` to chats that can use the persistent
browser. The tool looks up vault items for the current tab’s HTTPS origin and
fills the visible login fields in that tab. When several items match, the
agent receives the candidate usernames and can call again with the intended
username. For two-step sign-ins, it can call again after the page advances.
On the two-factor page, call `web.login` again with the same username if
several items match. When the selected vault item has a TOTP secret,
`web.login` gets the code from the Bitwarden CLI and submits it. This is
intended for accounts dedicated to the agent, with their TOTP secrets stored
alongside their passwords in Bitwarden.

While the agent has control, the browser blocks requests and page WebSocket
messages that carry a password or one-time code filled by the gateway to a
site outside the configured entry where it was filled. The browser sends an
owner notification when it blocks an attempt.
After pressing Enter, `web.login` waits for a new document to load and gives
the network up to two seconds to go idle. A client-side URL change gets two
seconds to settle. The wait ends after at most 15 seconds from Enter or
when the call is canceled or the owner takes over. A successful call returns
the tab's final URL.

For a new agent-dedicated account, open the sign-up page with `web.browse` and
call `web.signup` with the username or email you are registering. The plugin
generates a password and creates a Bitwarden login item before filling the
new-password field, the confirmation field if present, and an empty username
field if present. Use `web.act` to finish and submit the form, then use
`web.login` for future sign-ins. The plugin can create vault items only and
never edits or deletes existing items.

## Setup

1. Configure the [persistent browser](../../README.md#logged-in-browsing) with
   the sites the agent may sign in to.
2. Run `/setup add bitwarden` as the workspace owner. The guided setup installs the
   CLI and asks in your DM for the personal API `client_id`, `client_secret`,
   and master password. The gateway deletes the replies and saves the values
   in the private runtime credential store. From a terminal, use
   `corepack pnpm exec tsugimori add bitwarden --dir /path/to/ws`. [Find your personal API key in Bitwarden](https://bitwarden.com/help/personal-api-key/)
3. Open the login page with `web.browse`, then use `web.login` in the same
   task. If the owner takes over the browser, reopen the page with
   `web.browse` after the owner disconnects.

Setup downloads the standalone open-source CLI from Bitwarden’s GitHub
releases and verifies its SHA-256 checksum before extraction. The managed
installer supports Linux and macOS on x64 and arm64, and Windows on x64.
It saves the binary as `runtime/bitwarden/<version>/bw` (`bw.exe` on Windows),
next to the workspace, and records the version in `plugins.bitwarden.version`.
Run `tsugimori setup` to install the managed CLI in an existing workspace or
`tsugimori setup --upgrade` to update the managed version. The gateway falls
back to `bw` on its PATH when the managed binary is unavailable. The CLI uses
`runtime/bitwarden/data` for app data. The gateway keeps the unlocked session
key in memory and passes credentials to the CLI through its environment.

## Configuration

Setup creates `plugins.bitwarden` in `tsugimori.json`. Omit `server` to use
Bitwarden’s default US server. Use an HTTPS URL for an EU or self-hosted server.

```json
{
  "plugins": {
    "bitwarden": {
      "server": "https://vault.bitwarden.eu"
    }
  }
}
```

## Browser extension

Enable [Chromium logged-in browsing](../browser-chromium/README.md). Connect to the headed browser through the owner's remote viewer and install the Bitwarden
extension from the Chrome Web Store. Chromium saves it in the persistent
profile. Set the extension to lock on idle, and keep the owner lock in place
while you use the extension or enter secrets through the viewer. Agent tabs
cannot navigate to Chromium’s internal or extension pages.
