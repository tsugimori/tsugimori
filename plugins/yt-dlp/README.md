# yt-dlp

The yt-dlp plugin extracts metadata, subtitles, and media files for the gateway's
`web.media` tool. Enable it in `tsugimori.json`.

```json
{
  "plugins": {
    "yt-dlp": {}
  }
}
```

Run `tsugimori setup --upgrade` to install the standalone yt-dlp executable or
check for a newer stable release manually. The gateway also checks once in the
background when it starts. A failed startup check logs a warning and keeps the
installed version. `tsugimori doctor` reports the installed version and how it
compares with the latest release the gateway has seen.

The installer verifies the executable against the release's `SHA2-256SUMS`
before publishing it under `runtime/yt-dlp/<version>/`. It retains the two
newest installed versions. Managed binaries support Linux and macOS on x64 and
arm64. The plugin uses the gateway's Node executable and host ffmpeg. [Official yt-dlp assets](https://github.com/yt-dlp/yt-dlp#release-files)

Each extraction uses the gateway's guarded proxy, which looks up the current
route for each destination through the `web.routes` service. For a site in
`plugins["browser-chromium"].sites`, the gateway exports that site's cookies to a private temporary
file for the extraction and removes it afterward.

See [Agent web capabilities](../../README.md#agent-web-capabilities) for the
tool arguments, extractor overrides, and temporary file settings.
