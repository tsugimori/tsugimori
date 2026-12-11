# yt-dlp

The yt-dlp plugin is the default first extractor for the gateway's [`web.media`](../../docs/web-tools.md#watch-or-listen-with-webmedia) tool. It extracts metadata, subtitles, and media files from video and audio pages. The gateway installs and updates a managed yt-dlp binary for it.

## Requirements

- Linux or macOS on x64 or arm64 for the managed binary.
- Host ffmpeg for time ranges, merging video and audio, converting subtitles to SRT, and sampling frames in `web.media`. It is a core [host program](../../docs/operations.md#host-programs) that the installer installs and `doctor` checks. The yt-dlp binary itself is managed by the plugin, not a host program.

## Setup

Run `/setup add yt-dlp` as the workspace owner, or add the entry to `tsugimori.json`.

```json
{
  "plugins": {
    "yt-dlp": {}
  }
}
```

Install the binary, or check for a newer stable release, with:

```sh
corepack pnpm exec tsugimori setup <workspace> --upgrade
```

The installer verifies the executable against the release's `SHA2-256SUMS` before publishing it under `runtime/yt-dlp/<version>/`, and keeps the two newest installed versions. [Official yt-dlp assets](https://github.com/yt-dlp/yt-dlp#release-files)

The gateway also checks for a new release once in the background when it starts. A failed startup check logs a warning and keeps the installed version. `corepack pnpm exec tsugimori doctor` reports the installed version and how it compares with the latest release the gateway has seen.

## Configuration

| Key       | Default      | Description                                                 |
| --------- | ------------ | ----------------------------------------------------------- |
| `enabled` | `true`       | Set to `false` to disable the plugin and skip installation. |
| `version` | Set by setup | Installed version recorded by setup.                        |

Extractor order, per-domain overrides, size limits, and timeouts are set under `web.media`; see [`web.media` settings](../../docs/web-tools.md#settings).

## How extraction works

`web.media` tries yt-dlp before the [Chromium extractor](../browser-chromium/README.md) unless `web.media.extractors`, `web.media.domains`, or the tool's `extractor` argument says otherwise.

The plugin runs yt-dlp with the gateway's Node executable as its JavaScript runtime and with host ffmpeg. It ignores user configuration, plugins, playlists, and the cache. Video is limited to 480 pixels high, and downloads stop at `web.media.maxBytes`.

Each extraction goes through the gateway's guarded proxy, which looks up the current route for each destination through the `web.routes` service. For a site in `plugins["browser-chromium"].sites`, the gateway exports that site's cookies from the logged-in profile to a private temporary file for the extraction and removes it afterward.

## Troubleshooting

| Symptom                                             | Fix                                                                    |
| --------------------------------------------------- | ---------------------------------------------------------------------- |
| `doctor` warns that yt-dlp is behind or unavailable | Run `corepack pnpm exec tsugimori setup <workspace> --upgrade`.        |
| `web.media` says host ffmpeg is missing             | Run `doctor` and the install command it prints for `ffmpeg`.           |
| `web.media` asks for sign-in or a bot check         | The agent requests the site with `web.request_site`; approve the card. |
