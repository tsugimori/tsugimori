import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { run, runChecked } from './backends.ts';

export const runnerServiceName = 'tsugimori-runner.service';

/**
 * The systemd user unit (§10.3). `KillMode=process` keeps detached host jobs
 * alive across runner restarts; exit 75 after an update restarts it.
 */
export function runnerUnit({
  cli,
  dir,
  node,
}: {
  cli: string;
  dir: string;
  node: string;
}) {
  return `[Unit]
Description=Tsugimori runner
Wants=network-online.target
After=network-online.target

[Service]
Type=simple
ExecStart=${node} ${cli} runner connect --dir ${dir}
Environment=PATH=${dirname(node)}:/usr/local/bin:/usr/bin:/bin
Environment=NODE_ENV=production
EnvironmentFile=-${join(dir, 'proxy.env')}
Restart=on-failure
RestartSec=5
KillMode=process
TimeoutStopSec=30

[Install]
WantedBy=default.target
`;
}

export function unitPath() {
  return join(
    process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'),
    'systemd',
    'user',
    runnerServiceName,
  );
}

/**
 * Points `systemctl --user` and rootless podman at the user's runtime
 * directory when the caller has none, as under the gateway's system service.
 */
export function useUserRuntimeDir() {
  if (process.env.XDG_RUNTIME_DIR || !process.getuid) return;
  const dir = `/run/user/${process.getuid()}`;
  if (existsSync(dir)) process.env.XDG_RUNTIME_DIR = dir;
}

/** Whether `systemctl --user` reaches a user manager. */
export async function hasUserSystemd() {
  try {
    const result = await run('systemctl', ['--user', 'show-environment'], {
      timeoutMs: 10_000,
    });
    return result.code === 0;
  } catch {
    return false;
  }
}

export async function installService(unit: string) {
  const path = unitPath();
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, unit);
  await runChecked('systemctl', ['--user', 'daemon-reload']);
  await runChecked('systemctl', ['--user', 'enable', runnerServiceName]);
  // Restart so a re-pair picks up the new token.
  await runChecked('systemctl', ['--user', 'restart', runnerServiceName]);
}

/** Proxy settings given at connect time, for the service (`proxy.env`). */
export async function writeProxyEnv(file: string, env: NodeJS.ProcessEnv) {
  const lines = Object.entries(env)
    .filter(
      ([name, value]) =>
        value && /^(https?_proxy|no_proxy|node_extra_ca_certs)$/i.test(name),
    )
    .map(([name, value]) => `${name}=${value}`);
  await writeFile(file, lines.join('\n') + (lines.length ? '\n' : ''), {
    mode: 0o600,
  });
}
