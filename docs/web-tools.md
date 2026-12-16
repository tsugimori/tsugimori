# Web tools

This guide covers the web capabilities the gateway gives agents: native search, `web.fetch`, `web.download`, and `web.media`, and the workspace and per-agent settings that control them. It is for workspace owners who configure web access and for anyone who wants to know how the agent reads the web. Browser tools come from plugins; this page links to them.

## Tool overview

| Tool                                             | Provided by                                                                                                    | Purpose                                                  |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| Native search                                    | The agent provider (OpenAI for Codex, Anthropic for Claude)                                                    | Web search results                                       |
| `web.fetch`                                      | Gateway core                                                                                                   | Anonymous HTTP GET that returns page text                |
| `web.download`                                   | Gateway core                                                                                                   | Save a public file to the chat workdir                   |
| `web.media`                                      | Gateway core, with extractors from yt-dlp and Chromium                                                         | Metadata, subtitles, and frames for video or audio pages |
| `web.browse`                                     | [Chromium browser](../plugins/browser-chromium/README.md)                                                      | Read a page in Chromium, anonymous or logged in          |
| `web.read_posts`                                 | [Chromium browser](../plugins/browser-chromium/README.md)                                                      | Read X and Threads searches and posts with replies       |
| `web.act`, `web.request_site`, `web.remove_site` | [Chromium browser](../plugins/browser-chromium/README.md)                                                      | Operate the logged-in browser and manage its sites       |
| `web.handoff`                                    | [Chromium browser](../plugins/browser-chromium/README.md) with [Selkies](../plugins/handoff-selkies/README.md) | Hand the current tab to the owner                        |
| `web.login`, `web.signup`                        | [Bitwarden](../plugins/bitwarden/README.md)                                                                    | Sign in or sign up from the vault; owner's turn only     |

## Choosing a policy

`agentWeb.search` and `agentWeb.fetch` in `tsugimori.json` set the workspace defaults. Both default to `true`. An agent entry can override either field under `agents[].web`.

```json
{
  "agentWeb": { "fetch": false },
  "agents": [{ "id": "codex", "kind": "codex", "web": { "fetch": true } }]
}
```

Here gateway web tools are off by default and re-enabled for the `codex` agent.

| Setting  | Controls                                                                                                                                                                                                        |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `search` | The agent's native search. It takes effect only for agents with native search support.                                                                                                                          |
| `fetch`  | Every web-reading tool: `web.fetch`, `web.download`, `web.media`, the browser tools, the Bitwarden tools, and the [IMAP mail](../plugins/mail-imap/README.md) tools. Claude's native `WebFetch` follows it too. |

The chat's selected agent determines the policy for all members. Incognito chats, runs with tools disabled, and background purpose runs (such as summaries and sticker indexing) get neither search nor fetch.

## Native search

Native search runs at OpenAI for Codex and Anthropic for Claude. Codex uses its cached search mode. The gateway offers `web.fetch`, `web.download`, and `web.media` to both agents.

Claude's native `WebFetch` is available only outside gateway execution scopes. There it makes requests from the host, keeps its existing approval flow, and follows the `fetch` setting.

## Read a page with `web.fetch`

Try `web.fetch` first for ordinary URLs. Use `web.read_posts` for X and Threads searches and post links, and `web.browse` for pages that need JavaScript. Only turns of the owner or an operator with the `browser` grant use the logged-in browser; see [Who can use the logged-in browser](../plugins/browser-chromium/README.md#who-can-use-the-logged-in-browser).

`web.fetch` makes an anonymous HTTP or HTTPS GET from the gateway. It rejects URLs with credentials and non-public IP addresses, and validates DNS at every hop before connecting directly to a vetted address.

| Limit         | Value                      |
| ------------- | -------------------------- |
| Redirects     | 3                          |
| Deadline      | 10 seconds                 |
| Body          | 512 KiB                    |
| Returned text | 12,000 characters per call |
| Page title    | 512 characters             |

The tool extracts text from HTML and includes the page title when present. It returns plain text, JSON, and XML as text. Other media types and encoded bodies return metadata only. Results include the final URL, HTTP status, content type, a `truncated` flag, and `totalChars`, the length of the whole extracted text. The title and page text are marked as untrusted external content.

### Read long pages in parts

Each call returns at most 12,000 characters of text. Set `textOffset` (an integer of 0 or more, default 0) to start the returned text at that character of the extracted text; `web.browse` accepts the same argument. Offsets count UTF-16 code units, and a part never starts or ends inside a surrogate pair.

When text remains after the returned part, or the body was cut at 512 KiB, the result sets `truncated: true` and `incomplete: true` with a hint like this:

> This part is characters 0–12000 of 29998. Read the rest with textOffset 12000, 24000; you can call several of them in parallel in the same turn. Each call reads the page again, so a different totalChars means the page changed between calls. When the question is about the whole page, such as its conclusion, a comparison, a summary, or your opinion of it, read the remaining parts before answering. When you only need specific information, read only the parts that contain it. If you answer without reading every part, say in your reply which parts you did not read.

Each part is a separate request: there is no cache, so every call has the usual limits and checks. When the body was cut at 512 KiB, the hint adds that the text after that point was not downloaded and cannot be read with `textOffset`. A `textOffset` at or past the end returns empty content and a hint that gives the text length, without `incomplete`. `sourceFind` and `sourceOffset` search the whole body as before, whatever `textOffset` is.

### Hints in the result

| Field                     | When                                                                                                                                                                         | What the agent does                                                                                                                                                                    |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `loggedInAvailable: true` | The requested or final hostname matches a site in `plugins["browser-chromium"].sites` and the chat may use web tools. The flag does not check whether the browser is running | Uses `web.read_posts` for X and Threads, and `web.browse`, which is signed in only in turns that may use the logged-in browser                                                         |
| `incomplete: true`        | For other sites: HTTP 401 or 403, an HTML page with fewer than 200 characters of text, or a sign-in page (a password field or sign-in wording)                               | Tries `sourceFind` or anonymous `web.browse`, then asks the owner with `web.request_site` if an account is still needed                                                                |
| `incomplete: true`        | On any site: text remains after the returned part, or the body was cut at 512 KiB. The hint follows any hint above                                                           | Reads the parts listed in the hint with `textOffset`, in parallel; reads every part before answering about the whole page, and otherwise says in the reply which parts it did not read |

## Search the page source

`web.fetch` and `web.browse` accept `sourceFind`, a case-insensitive literal search of 1–200 characters. Each result gives the total `sourceMatchCount` and up to 10 `sourceMatches`. Each match has a block name or `html`, a character offset within that block or the HTML, and an untrusted snippet with up to 300 characters on each side of the match. Set `sourceOffset` to the number of matches to skip.

Searches decode JSON string escapes. `web.fetch` searches its decoded response body. `web.browse` searches the rendered DOM and up to 2 MiB of the original navigation response when available, and skips duplicate snippets across those sources.

### `pageData`

The tools return `pageData` when the readable text is shorter than 200 characters or when `sourceFind` is set.

| Part         | Contents                                                                                                                                            |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `meta`       | Up to 15 title, description, Open Graph, and Twitter values, 300 characters each                                                                    |
| `jsonLd`     | Up to 3 JSON-LD blocks, 2,000 characters each                                                                                                       |
| `dataBlocks` | Up to 20 script summaries with ID, type, and byte length: JSON scripts, scripts with IDs, and inline assignments such as `window.__STATE__ = {...}` |

Use `sourceFind` to read the contents of a listed block. The tools mark page data as untrusted and redact known secrets from persistent page summaries and snippets.

## Download files with `web.download`

Use `web.download` for public file URLs and media links returned by `web.browse`. For video or audio page URLs, use `web.media` first.

The tool writes a temporary file to the chat workdir and returns the final URL, MIME type, size, path, and `source`. When a page in the same task already received the file, it uses that copy (`source: "page"`). Otherwise it makes a guarded GET (`source: "network"`).

| Limit                               | Value      |
| ----------------------------------- | ---------- |
| Time per download                   | 60 seconds |
| File size                           | 50 MiB     |
| Recorded browser responses per task | 100 MiB    |

Supported images appear directly in the tool result and use the same limits as chat image attachments. Process audio, video, and other downloaded files with `exec.run` in the workdir.

## Watch or listen with `web.media`

Use `web.media` first for a video or audio page URL. It returns metadata, a timestamped subtitle excerpt when available, and labeled JPEG contact sheets of evenly spaced video frames. Audio speech reaches the agent only through subtitles. Use `exec.run` to inspect the downloaded file in more detail.

| Argument           | Default    | Effect                                                                                                     |
| ------------------ | ---------- | ---------------------------------------------------------------------------------------------------------- |
| `url`              | Required   | Media page URL                                                                                             |
| `download`         | `true`     | `false` returns metadata and subtitles only                                                                |
| `range`            | Whole file | Download a section, such as `"10:00-15:00"` or `"90-150"`                                                  |
| `frames.mode`      | `"even"`   | `"even"`, `"interval"` (fixed spacing set by `frames.every` in seconds), or `"scene"` for cut-heavy videos |
| `frames.count`     | `12`       | Frame count in even mode, 1–48                                                                             |
| `frames.threshold` | `0.3`      | Scene-change sensitivity in scene mode, 0–1                                                                |
| `layout`           | `"sheet"`  | `"sheet"` for contact sheets of up to 12 frames each, or `"single"` for up to 12 individual JPEGs          |
| `subtitles`        | See below  | Ordered language preferences, up to 30                                                                     |
| `extractor`        | See below  | Use one extractor only                                                                                     |

Without `subtitles`, the order starts with the media's language, followed by `zh-Hant`, `zh`, `en`, and `ja`. Manual tracks take priority over automatic tracks. The result lists other available subtitle languages.

When the file exceeds the size limit, the result says so; read the subtitles or description, then call again with `range`. Downloads and ranges need host ffmpeg, and frames need it too. If a site needs sign-in or a bot check and is not in the logged-in browser, the hint tells the agent to ask the owner with `web.request_site`. If it is in the logged-in browser but the turn may not use it, the hint says the page was read anonymously and not to ask anyone to sign in.

### Extractors

By default [yt-dlp](../plugins/yt-dlp/README.md) runs first, followed by [Chromium](../plugins/browser-chromium/README.md), each when enabled. The tool reports the selected extractor and the errors from earlier ones. Pass `extractor` to choose one explicitly.

Both extractors use guarded egress. yt-dlp uses the current route for destinations that match a site in `plugins["browser-chromium"].sites`. The logged-in profile and its cookies apply only to sites in that list, and only in turns of the owner or an operator with the `browser` grant.

### Settings

Set these under `web.media` in `tsugimori.json`.

| Key                        | Default                                                   | Effect                                                                    |
| -------------------------- | --------------------------------------------------------- | ------------------------------------------------------------------------- |
| `web.media.extractors`     | `["yt-dlp", "browser"]`, filtered to available extractors | Default extraction order                                                  |
| `web.media.domains`        | `{}`                                                      | Domain suffix to ordered extractor list. The longest matching suffix wins |
| `web.media.maxBytes`       | `209715200` (200 MiB)                                     | Per-download byte limit                                                   |
| `web.media.timeoutMs`      | `600000` (10 minutes)                                     | Overall timeout per call                                                  |
| `web.media.cleanupDelayMs` | `1800000` (30 minutes)                                    | Time from task completion to media removal. `0` removes files immediately |

```json
{
  "web": {
    "media": {
      "domains": { "example.com": ["browser"] },
      "maxBytes": 104857600
    }
  }
}
```

### Media cleanup

Each call stores its subtitle and media files in a new directory under `media/` in the chat workdir. These files are temporary; request the media again if a later task needs it. Each completed task schedules one cleanup for its own files after `cleanupDelayMs`. When the gateway starts, it removes expired media from finished tasks and schedules cleanup for the rest.
