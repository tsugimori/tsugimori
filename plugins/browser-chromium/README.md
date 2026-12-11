# Chromium browser

This optional plugin gives agents a Chromium browser. It adds `web.browse` for anonymous reading, [`web.read_posts`](#read-x-and-threads-posts) for X and Threads posts, and the `browser` extractor for [`web.media`](../../docs/web-tools.md#watch-or-listen-with-webmedia). With a display and configured sites, it also runs a headed, logged-in browser and adds `web.act`, `web.request_site`, `web.remove_site`, and, with the [Selkies plugin](../handoff-selkies/README.md), `web.handoff`. The [Bitwarden plugin](../bitwarden/README.md) uses this browser for `web.login` and `web.signup`.

The browser tools follow the workspace's [web policy](../../docs/web-tools.md#choosing-a-policy): agents without `fetch` access do not get them.

## Requirements

- Linux with unprivileged user namespaces for the Chromium sandbox.
- The Chromium headless shell and its system libraries and fonts, including CJK fonts, installed by setup.
- For logged-in browsing: a local X display (1920×1080) and the full Chromium build, installed by setup when `display` is set.

## Setup

For anonymous browsing, run `/setup add browser-chromium` as the workspace owner, or add the entry to `tsugimori.json`.

```json
{
  "plugins": {
    "browser-chromium": {}
  }
}
```

Then run setup as the gateway service user.

```sh
corepack pnpm exec tsugimori setup <workspace> --yes
```

Setup installs the headless shell in `runtime/browser-chromium/chromium` and, when `display` is set, the full Chromium build for logged-in browsing in the same directory. Both browsers launch the builds there, at the paths Playwright names for its pinned release. When setup runs through the installer, it prompts before using sudo to install the Linux system libraries.

A new Playwright release needs new builds. The same install runs as the gateway service user when the [launcher](../../packages/launcher/README.md#building-the-new-revision) builds an update and again in the background at each gateway startup, and it downloads only builds that are missing. It keeps the builds of other Playwright releases, such as the one the previous release uses after a rollback.

At startup the gateway tries to launch the shell. If the launch fails, the gateway hides the browser tools, logs the full launch error, and `/status` shows the fix command until a health check passes. A missing full build fails the **Chromium for logged-in browsing** check, which the owner sees with the startup report, while the anonymous tools stay available. When the startup install fixes a failed check, the gateway checks again without waiting for `/doctor`.

`doctor` also checks the rest of what setup installs. Like the full build, these checks report a failure without hiding the anonymous tools:

| Check                                  | What it verifies                                                                                                                                                                                                   | Fix                                                                             |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------- |
| CJK fonts                              | On Linux, `fc-list :lang=zh-tw` finds a font, so Chinese, Japanese, and Korean pages do not render as empty boxes.                                                                                                 | Install `fonts-noto-cjk` with apt-get or `google-noto-sans-cjk-fonts` with dnf. |
| Chromium launch for logged-in browsing | With `display` set and the full build installed, the build launches once, headless and with a new temporary user data directory, so the check does not open a window or touch the persistent profile and its lock. | Run setup as above, which installs the system libraries.                        |

The headless shell check already launches the anonymous browser's build, also with a temporary profile. The launch of the full build runs in `doctor` and later rechecks, not at startup, where the logged-in browser itself starts and reports its own failure.

Set `enabled: false` on the plugin entry to disable it. `web.fetch` and `web.download` remain available to agents allowed to fetch from the web, and `web.media` can use any other enabled extractor, such as [yt-dlp](../yt-dlp/README.md).

### Logged-in browsing

Set `display` to the gateway's local X display and add at least one site. The headed browser starts alongside the anonymous browsers and fills a 1920×1080 display. If the display uses X authentication, give the gateway service user access to it and set `XAUTHORITY` in the service environment. The optional [Selkies plugin](../handoff-selkies/README.md) can run Xvfb on that display and give the owner control.

```json
{
  "plugins": {
    "browser-chromium": {
      "display": ":99",
      "sites": [
        { "match": "threads.com", "profile": "main", "concurrent": true }
      ]
    },
    "handoff-selkies": {
      "exposure": "during-handoff"
    }
  }
}
```

## Configuration

| Key                  | Default  | Description                                                                                                                |
| -------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------- |
| `enabled`            | `true`   | Set to `false` to disable the plugin.                                                                                      |
| `display`            | None     | Local X display such as `":99"`. Required when `sites` is not empty.                                                       |
| `sites`              | `[]`     | Sites that open in the logged-in browser.                                                                                  |
| `sites[].match`      | Required | Domain name. Covers the domain and its subdomains. The most specific match wins. IP addresses and duplicates are rejected. |
| `sites[].profile`    | Required | Profile name. All entries share one profile, and it cannot be `anonymous`.                                                 |
| `sites[].concurrent` | `true`   | Set to `false` to hold the site for one task at a time until that task ends.                                               |
| `sites[].route`      | Direct   | Name of a route in `web.routes` to use by default for the site. See [Routes](#routes).                                     |

The browser stores its profile in `runtime/browser-chromium/profile`, where `runtime` is next to the workspace directory (`ws` in a standard deployment).

Chromium locks the profile for one process on one host. Before it starts the logged-in browser, the gateway removes a lock that no running Chromium holds: one written on another host, such as a profile copied during a move or restored from a backup, or one left by a process on this host that no longer runs, such as after a crash. It removes only `SingletonLock`, `SingletonCookie`, and `SingletonSocket` and logs `web.profile_lock_released`; cookies and other profile files stay. A lock held by a running process on this host is kept, and the browser reports that process.

## Who can use the logged-in browser

The logged-in profile follows the person whose rights the turn carries: the sender of the message, the creator or last editor of a schedule, the person who started a job, or the person who asked for an update that wakes the chat. A bot is a sender like any other.

| Turn                                                                                     | Logged-in profile                                                                      |
| ---------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| The owner's                                                                              | Used for configured sites.                                                             |
| An operator's with the `browser` [system grant](../../docs/chat-commands.md#grant-items) | Used for configured sites. `web.login` and `web.signup` still work only for the owner. |
| Anyone else's, including an operator without the `browser` grant                         | Never used.                                                                            |

In a turn without the logged-in profile:

- `web.browse`, its screenshots, popups, and the [`web.media`](../../docs/web-tools.md#watch-or-listen-with-webmedia) browser extractor and cookies are anonymous on every site. The task never resumes a tab that another turn parked. A read of a configured site adds a `note` that the page was read anonymously because of the turn, so a sign-in wall there is expected.
- `web.act` and `web.handoff` refuse before they touch a tab or send an approval card. The refusal tells the agent that only the owner or an operator with the browser grant can have it operate the browser, so it can pass that on.
- `web.read_posts` still reads X and Threads posts with the logged-in profile, because it returns only post data.

The tool list and descriptions are the same in every turn. The check runs on each use, so a grant revoked during a turn takes effect on the next call.

## Browse pages

`web.browse` reads an HTTP or HTTPS page. A URL on a configured site uses the logged-in profile in turns that [may use it](#who-can-use-the-logged-in-browser); any other URL, and every URL in other turns, uses an anonymous session. The result reports `identity`: the profile name or `anonymous`.

| Argument                     | Description                                                                                           |
| ---------------------------- | ----------------------------------------------------------------------------------------------------- |
| `url`                        | HTTP or HTTPS URL, or a path starting with `/` on the current persistent tab.                         |
| `wait`                       | Extra minimum delay of 0–5,000 ms after load. Rarely needed.                                          |
| `screenshot`                 | Capture the viewport or a region. See [Screenshots](#screenshots).                                    |
| `sourceFind`, `sourceOffset` | Search the page source. See [Search the page source](../../docs/web-tools.md#search-the-page-source). |
| `find`, `offset`             | Filter and page through [controls](#controls) on persistent pages.                                    |
| `route`                      | A route name or `direct`. Present only when routes are configured.                                    |

The tool waits for page text to stop changing, up to 8 seconds. Each call has a 48-second deadline including queue time.

For Threads and X, the result adds structured post data and reports direct reply coverage, and can use X's public embed fallback. [`web.read_posts`](#read-x-and-threads-posts) reads searches and replies more completely and works in every turn. `mediaUrls` entries give each media item's `kind` and direct `url`. `streams` counts video sources that were served as streams. Pass media URLs to [`web.download`](../../docs/web-tools.md#download-files-with-webdownload).

When a result has fewer than 200 readable characters and no structured posts, it returns `incomplete: true` with a hint to check `pageData`, use `sourceFind`, or take a screenshot before reporting missing content or answering from search results.

### Anonymous sessions

By default each call opens a fresh anonymous context and page in the task's Chromium process. At most two anonymous browsers run per gateway process. Their pages stay open until the task ends, the browser reaches its 10-minute limit, or another task needs its slot.

### Persistent tabs

Agent tabs in the logged-in profile refuse top-level navigation to unconfigured sites. The error names the hostname and points the agent to `web.request_site`.

When a task ends, its persistent tab is parked for 30 minutes. The next task from the same chat that uses the persistent browser, in a turn that may use it, adopts the tab at its current page; it resumes without reloading when the URL matches. A newer parked tab replaces the previous one for that chat.

If a configured site shows a login page and has no saved login in a turn that uses the logged-in profile, the agent tells the owner and waits for them to choose sign-up (`web.signup`), handoff (`web.handoff`), or removal (`web.remove_site`). It does not retry the site in any task until the owner answers, and uses `web.signup` only if the owner chooses it.

## Read X and Threads posts

`web.read_posts` reads one X or Threads page and returns only its posts. It is offered in every turn, including turns that may not use the logged-in browser. It accepts only these URL forms; any other URL, such as a messages or settings page, is refused before a browser opens:

| Site    | Search                               | One post with its replies                     |
| ------- | ------------------------------------ | --------------------------------------------- |
| X       | `https://x.com/search?q=<query>`     | `https://x.com/<user>/status/<id>`            |
| Threads | `https://www.threads.com/search?q=…` | `https://www.threads.com/@<user>/post/<code>` |

`twitter.com` and `mobile.` hosts become `x.com`, and `threads.net` works like `threads.com`. Post URLs drop their query string; an X search keeps `q` and the `f` filter (`top`, `live`, or `media`).

When the site is configured, the tool reads with its logged-in profile in a tab of its own: the tab never resumes or parks the chat's tab, and it closes when the read ends. Otherwise it reads anonymously. Within a 25-second budget, it clicks buttons that only reveal more replies or posts (such as "Show more replies"), scrolls, and collects posts from the rendered page and from the JSON the page loads. It clicks nothing else.

The result has `identity`, `site`, `kind`, `extraction`, and either `post` and `replies` or `posts`, up to 40 each. Each post has its `id`, `url`, `author`, `time`, `text`, `media` URLs, and `links`; text is untrusted content. The result never includes other page text, such as notifications, messages, or side panels. The posts are what the bot account sees, so its blocks and sensitive-content settings apply. When no post can be read, `extraction` is `extraction-failed` with a `hint`, and `loginRequired: true` when the site asked to sign in.

## Add and remove sites

When `web.browse` still lacks content because a site needs an account, or a task needs to sign in, the agent calls `web.request_site`.

| Argument | Description                                                 |
| -------- | ----------------------------------------------------------- |
| `match`  | Public hostname. Local names such as `.local` are rejected. |
| `reason` | Why the site is needed, up to 300 characters.               |
| `route`  | Optional route name from `web.routes`.                      |

The owner, or an operator with the `browser` system grant, approves through the regular [approval card](../../docs/chat-commands.md#approvals). The approved site joins the shared profile (`main` if the list was empty) and is available to `web.browse` without a gateway restart. Approval gives the profile access to the site; signing in is a separate step. The card includes this text:

> After approval: this site opens in the logged-in browser from now on. If it is not signed in yet, the agent signs in with a saved Bitwarden login or hands the tab to you. If there is no account, it asks you before signing up.

When the owner asks to remove a site, the agent calls `web.remove_site` with the exact hostname in `match`. It removes the entry from `plugins["browser-chromium"].sites` without an approval card or restart. Only a request from the owner can remove a site. The profile, cookies, and vault entries are kept. If no other entry covers the hostname, `web.fetch` stops suggesting the logged-in browser and `web.browse` uses an anonymous session.

Both tools are available only when `display` is set.

## Controls

On a configured site, `web.browse` and `web.act` return up to 60 visible, enabled `controls` in page order, including controls in same-origin frames. `controlsTotal` counts all matching controls, and `controlsTruncated: true` means more follow. Use `find` for a case-insensitive substring match on names or links, and `offset` to skip matching controls.

Each control has a short `ref`, an accessible name or fallback, and relevant state such as its value, whether it is checked, or its select options. Control text is wrapped as untrusted page content. Password and one-time-code values are omitted. Links include a redacted `href` when available; open it directly with `web.browse`, which resolves same-origin paths such as `/p/ABC123/` against the current persistent tab.

## Act on pages

`web.act` operates the current configured HTTPS page with a control `ref` from the latest `web.browse` or `web.act` result. The next read or action replaces the refs. Agents get `web.act` and `web.handoff` from the start of every task, so the tool list stays the same for the whole session. In a turn that [may not use the logged-in browser](#who-can-use-the-logged-in-browser), both refuse. Otherwise, until `web.browse` opens a persistent tab in the task, a call fails and asks for `web.browse` first.

| Action             | `value`                                                                        |
| ------------------ | ------------------------------------------------------------------------------ |
| `click`            | None                                                                           |
| `fill`             | Text, up to 2,000 characters (300 with `humanize`)                             |
| `select`           | Exact option label or value                                                    |
| `check`, `uncheck` | None                                                                           |
| `press`            | `Enter`, `Tab`, `Escape`, `ArrowUp`, `ArrowDown`, `ArrowLeft`, or `ArrowRight` |

When a page asks for a decision the user has not made, the agent describes the options in chat and asks first. This covers consent, account recovery and security prompts, purchases, sending messages, deleting items, and changing settings. It acts after the user replies. Use `web.login` to enter sign-in credentials and `web.signup` to enter a new account password.

### Approval for consequential actions

Agent clicks and Enter presses need gateway approval when the control's accessible name or submit label signals a consequential action, such as Publish, Post, Delete, Buy, Pay, Send, Subscribe, Authorize, Allow, or Accept (and their Chinese equivalents). The approval names the page origin, the control, and the action. Links are exempt, and fallback display names do not trigger it.

The card also shows a viewport screenshot taken just before it is sent, with a red outline around the target control, or a red ring at the point of a coordinate click. The outline is removed right after the capture, so the page is left as it was. A ref target outside the viewport is scrolled into view first, as the click would do. The screenshot is saved as `.tsugimori/browser/<task>-approval.jpg` in the chat workspace and is deleted with the other browser screenshots when the turn ends; the approval record keeps only this path. It may show the agent's own account names. The capture is capped at 1.5 seconds. If it fails or times out, the card is sent as text and the gateway logs `approval.image_skipped` with the reason and the full redacted error. Non-GET browser requests are audited and guarded separately; see [Request guarding](#request-guarding).

### Coordinate clicks

If a control is missing from the list, use `action: "click"` with `x` and `y` from a full viewport screenshot. Coordinates are CSS pixels from the top-left corner. Set `button: "right"` for a right click or `double: true` for a double-click. The result reports the resolved `target` and always includes a full viewport screenshot.

Coordinate clicks use the same approval, navigation, and stuck detection as ref clicks. After the pointer moves, the click proceeds only if the target is still the same element and its approval requirement and any approved label still match.

### Stuck detection

After a failed step, the agent looks at a screenshot once, tries at most one reasonable alternative, then asks the user how to proceed.

Repeating a click or the same key press on the same control twice without visible progress, or six consecutive actions without progress, returns `stuck: true`, an instruction, and a viewport screenshot. Progress means a change to the page URL (ignoring the fragment), the visible text, or the number of open tabs. For `fill`, `select`, `check`, and `uncheck`, a changed field value also counts. Further actions on the stuck page are blocked until its fingerprint changes, the owner takes over, or a new task starts. The agent can still read the page, send the screenshot, or request handoff.

### Popups

A page in a persistent tab can open popups, for example a "Sign in with Google" window or a link with `target="_blank"`. The gateway keeps a popup only when it opens during the agent's own `click` or `press` (or while the owner has control). The popup gets the same request checks as the tab, and none of its requests leave the browser before those checks are attached:

1. Playwright reports a popup only after its first navigation has started, so the gateway refuses that first navigation and Chromium shows an error page.
2. Once the popup is reported, its requests are held until its request checks are attached.
3. The gateway then reads the refused address from the popup's navigation history and repeats that navigation in the popup. Chromium can refuse the read for a moment while it activates the new popup's page, so the gateway retries it for up to 2 seconds while the popup stays open. A first navigation that is not GET or HEAD, such as a form POST into a new window, is not repeated and is logged.

Popup navigation follows the same rules as the tab: a popup can only load configured sites, so an OAuth provider such as `accounts.google.com` must be added with `web.request_site` first.

While popups are open, every `web.browse`, `web.act`, and `web.handoff` result lists them in `popups`, each with its `id` (such as `popup-1`), the `opener` page (`main` for the tab's own page, or a popup id), its `url`, its `title`, and `active: true` on the page the agent acts on. `activePage` names that page. Use `web.act` to change pages:

| Action   | `pages`                                                                                                |
| -------- | ------------------------------------------------------------------------------------------------------ |
| `switch` | One page id. Later `web.browse` and `web.act` calls act on it. `main` goes back to the tab's own page. |
| `close`  | One or more popup ids. The tab's own page cannot be closed.                                            |

Both return the page now in use with its controls, like other `web.act` results. The gateway closes popups automatically when:

- the page opened them without the agent's click or key press,
- a fourth popup opens in the same tab (the oldest closes; popups opened from popups count towards the same tab),
- the agent has not used them for 5 minutes, or
- the task's tab closes.

When a popup closes while its tab stays open, including the site closing it after a sign-in finishes, the next result has a `notes` entry with the popup id, the reason, and its URL, in the workspace locale. If the agent was acting in that popup, it returns to the popup's opener (or the nearest opener still open), and the note says so, for example `Popup popup-1 closed (closed by the site): https://accounts.google.com/…. You are back on its opener page main.`

The gateway logs `browser.popup_opened` and `browser.popup_closed` with the popup id, who opened it or why it closed, and the redacted URL. Failures, such as checks that cannot attach, a repeated first navigation that fails, or a popup that cannot be closed, are logged as warnings with the redacted error in full, including its cause chain and stack. A popup whose request checks cannot attach is closed.

### Human-like input

Set `humanize: true` when the user asks for it or a site seems to ignore instant input. The browser moves the pointer before clicking and types fills character by character, up to 300 characters per fill. The default is `false`. Any required approval happens before the pointer moves.

## Screenshots

Set `screenshot` on an anonymous or persistent `web.browse` read, or on a `web.act` action, to capture the tab viewport after the page settles.

| Value                                      | Captures                                                                              |
| ------------------------------------------ | ------------------------------------------------------------------------------------- |
| `true`                                     | The viewport                                                                          |
| `{ "clip": { x, y, width, height } }`      | A region in viewport CSS pixels, at least 32 × 32                                     |
| `{ "ref": "<ref>" }`                       | A control from the current refs, with 16 CSS pixels of padding. Persistent pages only |
| `{ "grid": true }` (with any of the above) | Adds labeled lines every 100 CSS pixels                                               |

Regions are clamped to the viewport. For a region screenshot of the current persistent tab with `web.browse`, pass its current URL to keep the page state. The result includes the captured `clip`, the `viewport` size, and the image's workspace-relative path under `.tsugimori/browser/`. To read small text, take a region screenshot instead of processing the image.

When asking about a page, the agent sends the screenshot to the chat with `send.image` and that path. It sends screenshots that show its own account details, and asks first when a screenshot shows more sensitive content such as card numbers or codes. The browser clears focus before capture. Screenshots are sent without text redaction. Each capture replaces the task's previous screenshot, and the turn deletes its screenshots when it ends, in every turn. A later turn that needs the image takes a new screenshot. Files left behind by an interrupted gateway are removed after one hour. Task records keep the screenshot path and dimensions, not the image.

## Routes

A route sends browser traffic through a SOCKS5 tunnel defined in `web.routes`. See [`@tsugimori/egress`](../../packages/egress/README.md) for route configuration.

Set `sites[].route` to a route name to use it by default for that site's domain and subdomains. The gateway resolves DNS, checks that the addresses are public, and connects through the tunnel to a pinned IP address. `web.browse` reports the page's `route`.

The agent passes `route` to `web.browse` when the user asks for it or the default connection is blocked or geo-restricted. A route changes the visible IP address and region. On a configured site, the shared profile remembers the selection until a gateway restart or another explicit selection; `route: "direct"` connects directly. `web.act` uses the site's current route. In an anonymous browse, the selection applies to the whole page session.

## Request guarding

Browser pages can use any HTTP method and open WebSockets through the public-address proxy. Service workers are blocked. Popups get the tab's request checks before they load; see [Popups](#popups).

While the agent has control, the persistent browser guards passwords and one-time codes filled by `web.login`, `web.signup`, or `web.act`. It keeps those values in memory with the tab and blocks requests and page WebSocket messages that carry them to other sites. WebSockets opened directly by workers use Chromium's native connection and bypass Playwright's frame routing. Each blocked attempt notifies the owner with the task and destination.

Embedded frames that run in the page's renderer share the page's request checks. A cross-site frame in a separate renderer gets its own request checks when it loads. If the gateway cannot attach or enable those checks, it removes the frame from the page. If removal fails, it navigates only that frame to `about:blank`, and it closes the tab only when that also fails. Otherwise the rest of the page keeps working. The gateway logs `browser.frame_removed`, `browser.frame_blanked`, or `browser.frame_tab_closed` with the redacted frame host and path and every redacted error from the attempt in full, with its cause chain and stack, and adds a red `FRAME` entry for the frame to the [request audit](#request-audit). A frame that detaches on its own before the gateway can stop it is logged as `browser.frame_detached`, without an audit entry or note. The next `web.browse`, `web.act`, or `web.handoff` result gets a `notes` entry with the frame's origin in the workspace locale, for example `An embedded frame was removed because its network traffic could not be checked: https://ads.example`. If that call fails, for example because the tab closed, the notes follow the error message instead.

### Request audit

The task record keeps up to 500 persistent-browser requests other than GET and HEAD, plus page WebSocket connections, and counts any further entries; the [web plugin](../web/README.md)'s `/api/task` returns them and the console's task page `/task/<id>` lists them under browser egress. Each entry has the method, destination host and path, page origin, route, status, and response size. A yellow flag marks destinations outside the configured sites and the page's site. A red flag marks blocked secrets and removed frames. The audit omits queries, headers, and bodies.

## Owner control and handoff

With the [Selkies plugin](../handoff-selkies/README.md) on the same display, the owner can take control of the headed browser. Chromium accepts downloads only while Selkies reports an active owner, so Chrome Web Store extensions can install during a control session.

The gateway keeps task tabs open while the owner has control and waits to take screenshots until the owner releases control. Interrupted reads wait and resume on the same tab within their original deadline. If the owner keeps control past the 48-second deadline, `web.browse` reports that the browser is in use and the next call can reuse the tab. An interrupted sign-in or action stops so the agent can check the page before trying again.

`web.handoff` is available when Selkies has a usable `handoff.control` endpoint and the task has an open persistent tab, in a turn that [may use the logged-in browser](#who-can-use-the-logged-in-browser). It takes a `reason` of 1–200 characters, brings the page the agent acts on (the tab or an active [popup](#popups)) to the front, and sends the reason and control link to the task's chat. Use it for steps the agent cannot complete, such as a CAPTCHA or a code it does not have. It waits up to 15 minutes for the owner to connect and disconnect, then returns the URL and title of the page the agent now acts on, or reports that the owner closed the tab. Popups the owner opens while in control are kept, and a popup the owner closes returns the agent to its opener.

## Troubleshooting

| Symptom                                                         | Fix                                                                                                                                     |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Browser tools missing and `/status` shows a fix                 | Run `corepack pnpm exec tsugimori setup <workspace> --yes` as the gateway service user.                                                 |
| "Chromium headless shell is missing or inaccessible"            | Same as above.                                                                                                                          |
| "Headed Chromium could not start on DISPLAY=…: …"               | The text after the colon is Chromium's own cause. For display errors, check the X display and `XAUTHORITY`. The log has the full error. |
| "Chromium for logged-in browsing is not installed"              | Run setup as above.                                                                                                                     |
| "The logged-in browser profile is in use by Chromium process …" | Another Chromium on this host holds the profile. Stop that process, then try again.                                                     |
| `/display is required for logged-in browsing`                   | Set `display` when `sites` is not empty.                                                                                                |
| "Browser is in use by the owner"                                | Wait for the owner to disconnect from the control stream, then call again.                                                              |
