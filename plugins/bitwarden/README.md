# Bitwarden

The Bitwarden plugin lets the agent sign in to and create accounts on sites in the logged-in [Chromium browser](../browser-chromium/README.md). It adds `web.login` and `web.signup`, which use the Bitwarden CLI to read and create vault items for the current tab's HTTPS origin. It is meant for accounts dedicated to the agent.

Only the owner's turn can use `web.login` and `web.signup`. In any other turn, such as a group member's message, the tool refuses before it reads the vault or touches the page, and the agent tells the user that the site is not signed in and that the owner needs to sign in. Operator grants do not count as the owner. Turns without a sender, such as a schedule run or a job wake-up, run as the person who created the schedule (or the operator who last changed it) or who started the job, so they can sign in only when that person is the owner.

## Requirements

- [Chromium logged-in browsing](../browser-chromium/README.md#logged-in-browsing) with the sites the agent may sign in to.
- A Bitwarden account with a [personal API key](https://bitwarden.com/help/personal-api-key/).
- Linux or macOS on x64 or arm64, or Windows on x64, for the managed CLI. When the managed binary is unavailable, the gateway uses `bw` from its `PATH`.

## Setup

Run `/setup add bitwarden` as the workspace owner. Guided setup installs the CLI and asks in your DM for the personal API `client_id`, `client_secret`, and master password. The gateway deletes your replies and saves the values in the private runtime credential store. See [Guided setup](../../docs/guided-setup.md) for how private prompts work.

From a terminal, run:

```sh
corepack pnpm exec tsugimori add bitwarden --dir /path/to/ws
```

Setup downloads the standalone open-source CLI from Bitwarden's GitHub releases and verifies its SHA-256 checksum before extraction. It saves the binary as `runtime/bitwarden/<version>/bw` (`bw.exe` on Windows), next to the workspace, and records the version in `plugins.bitwarden.version`.

| Task                                             | Command                                                    |
| ------------------------------------------------ | ---------------------------------------------------------- |
| Install the managed CLI in an existing workspace | `corepack pnpm exec tsugimori setup <workspace>`           |
| Update the managed CLI                           | `corepack pnpm exec tsugimori setup <workspace> --upgrade` |

Once setup has recorded a version, `doctor` checks both setup steps: **Bitwarden CLI** runs the managed CLI with `--version`, and **Bitwarden credentials** checks that the API client and master password are saved. The CLI check is a warning when the managed CLI is missing but a `bw` on `PATH` runs, because the vault then falls back to it.

## Configuration

Setup creates `plugins.bitwarden` in `tsugimori.json`.

| Key       | Default                       | Description                                         |
| --------- | ----------------------------- | --------------------------------------------------- |
| `server`  | Bitwarden's default US server | HTTPS URL of an EU or self-hosted server.           |
| `version` | Set by setup                  | Managed CLI version. `setup --upgrade` replaces it. |

```json
{
  "plugins": {
    "bitwarden": {
      "server": "https://vault.bitwarden.eu"
    }
  }
}
```

The CLI keeps its app data in `runtime/bitwarden/data`. The gateway keeps the unlocked session key in memory and passes credentials to the CLI through its environment.

## Sign in with `web.login`

1. Open the sign-in page with `web.browse`.
2. Call `web.login` in the same task. The tool looks up vault items for the tab's HTTPS origin and fills the visible login fields.
3. If several items match, the tool returns the candidate usernames. Call again with `username`.
4. If sign-in uses two steps, call again after the page advances.

After pressing Enter, `web.login` waits for a new document to load and gives the network up to two seconds to go idle. A client-side URL change gets two seconds to settle. The wait ends at most 15 seconds after Enter, or when the call is canceled or the owner takes over. A successful call returns the tab's final URL.

If the site has no saved login, the agent tells the owner the site is not signed in and offers sign-up, handoff, or removal of the site. It does not retry until the owner answers.

If the owner takes over the browser, reopen the page with `web.browse` after the owner disconnects.

### Two-factor codes

Store the TOTP secret in the Bitwarden login item, next to the password. On the two-factor page, call `web.login` again (with the same `username` if several items match). The tool gets the code from the Bitwarden CLI and submits it.

## Create an account with `web.signup`

For a new agent-dedicated account, open the sign-up page with `web.browse` and call `web.signup` with the username or email being registered. The tool generates a 24-character password and creates a Bitwarden login item before filling the new-password field, the confirmation field if present, and an empty username field if present. It does not submit the form. Use `web.act` to finish and submit, then `web.login` for future sign-ins.

If filling fails after the item is saved, the error says `saved: true`; use `web.login` next time.

The agent uses `web.signup` only when the owner chooses sign-up. The plugin only creates vault items; it never edits or deletes existing items.

## Secret guarding

While the agent has control, the browser blocks requests and page WebSocket messages that carry a password or one-time code filled by the gateway to a site outside the configured entry where it was filled. The owner gets a notification for each blocked attempt. See [Request guarding](../browser-chromium/README.md#request-guarding).

## Browser extension

You can also install the Bitwarden browser extension for your own use. Connect to the headed browser through the owner's [Selkies control stream](../handoff-selkies/README.md) and install the extension from the Chrome Web Store; Chromium saves it in the persistent profile. Set the extension to lock on idle, and keep control while you use the extension or enter secrets through the viewer. Agent tabs cannot navigate to Chromium's internal or extension pages.

## Limits

- `web.login` and `web.signup` each time out after 40 seconds.
- Both work only in the owner's turn, on configured HTTPS sites in the task's current persistent tab.
- The tools are missing when the Chromium plugin's logged-in browser is unavailable; the gateway logs a warning.
