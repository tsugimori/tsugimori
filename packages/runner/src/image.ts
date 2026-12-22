/**
 * The runner image. Kept in code so the build ships it with the runner and
 * the image tag changes exactly when this text, a pinned version, the Claude
 * CLI version or the runner's tool choice changes.
 */
import type { RunnerTool } from '@tsugimori/core/runner-protocol';

/**
 * The Claude Code version jobs run until the gateway first sends its own
 * (`welcome.claudeCli`, `claude.cli`): the one the gateway's Agent SDK
 * bundles (`claudeCodeVersion`). Only a fallback; the runner follows the
 * gateway's version from then on.
 */
export const claudeCodeVersion = '2.1.354';

/**
 * Pinned `gh` and `glab` releases. Each archive is checked against the
 * SHA-256 list its release publishes before it is unpacked.
 */
export const toolReleases: Record<
  RunnerTool,
  { archive: string; checksums: string; version: string }
> = {
  gh: {
    version: '2.106.1',
    archive:
      'https://github.com/cli/cli/releases/download/v{version}/gh_{version}_linux_{arch}.tar.gz',
    checksums:
      'https://github.com/cli/cli/releases/download/v{version}/gh_{version}_checksums.txt',
  },
  glab: {
    version: '1.135.0',
    archive:
      'https://gitlab.com/api/v4/projects/gitlab-org%2Fcli/packages/generic/glab/{version}/glab_{version}_linux_{arch}.tar.gz',
    checksums:
      'https://gitlab.com/api/v4/projects/gitlab-org%2Fcli/packages/generic/glab/{version}/checksums.txt',
  },
};

/** One shell step that downloads, verifies and installs a pinned tool. */
function installTool(tool: RunnerTool) {
  const release = toolReleases[tool];
  // `{arch}` is resolved in the build (amd64 or arm64), the version here.
  const url = (template: string) =>
    template
      .replaceAll('{version}', release.version)
      .replaceAll('{arch}', '$arch');
  return [
    `dir=$(mktemp -d)`,
    `archive=$(basename "${url(release.archive)}")`,
    `curl -fsSL -o "$dir/$archive" "${url(release.archive)}"`,
    `curl -fsSL -o "$dir/checksums" "${url(release.checksums)}"`,
    `grep " $archive\\$" "$dir/checksums" > "$dir/sum"`,
    `(cd "$dir" && sha256sum -c sum)`,
    `tar -xzf "$dir/$archive" -C "$dir"`,
    `install -m 0755 "$(find "$dir" -type f -path '*/bin/${tool}' | head -n 1)" /usr/local/bin/${tool}`,
    `rm -rf "$dir"`,
    `${tool} --version`,
  ].join(' \\\n && ');
}

/** The image with `tools` and Claude Code `claudeVersion`, an exact version. */
export function containerfile(
  tools: readonly RunnerTool[],
  claudeVersion: string,
) {
  const install = tools.length
    ? `RUN set -eu; arch=$(dpkg --print-architecture) \\
 && ${tools.map(installTool).join(' \\\n && ')}
`
    : '';
  return `FROM docker.io/library/node:24-trixie
RUN if [ -n "$HTTPS_PROXY$https_proxy" ]; then \\
      printf 'Acquire::https::Proxy "%s";\\nAcquire::http::Proxy "%s";\\n' \\
        "\${HTTPS_PROXY:-$https_proxy}" "\${HTTP_PROXY:-\${http_proxy:-\${HTTPS_PROXY:-$https_proxy}}}" \\
        > /etc/apt/apt.conf.d/90proxy; \\
    fi \\
 && apt-get update \\
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \\
      build-essential ca-certificates curl git jq openssh-client procps \\
      python3 ripgrep sqlite3 systemd tini \\
 && rm -rf /var/lib/apt/lists/* \\
 && corepack enable \\
 && npm install -g @anthropic-ai/claude-code@${claudeVersion} \\
 && npm cache clean --force
${install}ENV DISABLE_AUTOUPDATER=1 IS_SANDBOX=1
WORKDIR /root
# PID 1 reaps orphaned processes, such as a cancelled job's, and forwards stop
# signals; \`sleep\` would leave them as zombies.
ENTRYPOINT ["/usr/bin/tini", "--"]
`;
}
