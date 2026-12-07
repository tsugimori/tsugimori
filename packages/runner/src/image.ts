/**
 * The runner image. Kept in code so the build ships it with the runner and
 * the image tag changes exactly when this text or the CLI pin changes.
 */

/** Same Claude Code version as the gateway's Agent SDK (`claudeCodeVersion`). */
export const claudeCodeVersion = '2.1.329';

export const containerfile = `FROM docker.io/library/node:24-trixie
RUN if [ -n "$HTTPS_PROXY$https_proxy" ]; then \\
      printf 'Acquire::https::Proxy "%s";\\nAcquire::http::Proxy "%s";\\n' \\
        "\${HTTPS_PROXY:-$https_proxy}" "\${HTTP_PROXY:-\${http_proxy:-\${HTTPS_PROXY:-$https_proxy}}}" \\
        > /etc/apt/apt.conf.d/90proxy; \\
    fi \\
 && apt-get update \\
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \\
      build-essential ca-certificates curl git jq openssh-client procps \\
      python3 ripgrep sqlite3 systemd \\
 && rm -rf /var/lib/apt/lists/* \\
 && corepack enable \\
 && npm install -g @anthropic-ai/claude-code@${claudeCodeVersion} \\
 && npm cache clean --force
ENV DISABLE_AUTOUPDATER=1 IS_SANDBOX=1
WORKDIR /root
`;
