import type {
  CheckContext,
  HostProgram,
  PackageManager,
} from '@tsugimori/plugin-sdk';

import { execFile, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

import type { CheckReport } from './checks.ts';

const packageManagers = [
  { executable: 'apt-get', install: ['install', '-y'], sudo: true },
  { executable: 'dnf', install: ['install', '-y'], sudo: true },
  {
    executable: 'pacman',
    install: ['-S', '--needed', '--noconfirm'],
    sudo: true,
  },
  { executable: 'brew', install: ['install'], sudo: false },
] as const;

// The installer runs this file before the app is checked out, so it cannot
// read the host program declarations. A test keeps these lists equal to the
// required programs that core and the bundled plugins declare.
const git = {
  id: 'git',
  target: 'core',
  name: 'git',
  probe: ['git', '--version'],
} as const;
const ffmpeg = {
  id: 'ffmpeg',
  target: 'core',
  name: 'ffmpeg',
  probe: ['ffmpeg', '-version'],
} as const;
const bubblewrap = {
  id: 'bubblewrap',
  target: 'exec/local-sandbox',
  name: 'bubblewrap',
  probe: ['bwrap', '--version'],
} as const;
const podman = [
  {
    id: 'podman',
    target: 'exec/podman',
    name: 'podman',
    probe: ['podman', '--version'],
  },
  {
    id: 'uidmap',
    target: 'exec/podman',
    name: 'uidmap',
    packages: { dnf: 'shadow-utils' },
    probe: ['sh', '-c', 'command -v newuidmap'],
  },
  {
    id: 'passt',
    target: 'exec/podman',
    name: 'passt',
    probe: ['passt', '--version'],
  },
] as const;

type Sandbox = 'podman' | 'bubblewrap' | '';

/** The packages the installer adds for each choice, keyed by check target. */
export const installerPackages = { git, ffmpeg, bubblewrap, podman };

// Chromium headless shell libraries and fonts for the supported Linux package
// managers. Debian 13 and Ubuntu 24.04 renamed the time64 packages. The CJK
// fonts keep Chinese, Japanese, and Korean pages from rendering as empty boxes.
const aptChromium = [
  'libasound2',
  'libatk-bridge2.0-0',
  'libatk1.0-0',
  'libatspi2.0-0',
  'libcairo2',
  'libcups2',
  'libdbus-1-3',
  'libdrm2',
  'libgbm1',
  'libglib2.0-0',
  'libnspr4',
  'libnss3',
  'libpango-1.0-0',
  'libwayland-client0',
  'libx11-6',
  'libxcb1',
  'libxcomposite1',
  'libxdamage1',
  'libxext6',
  'libxfixes3',
  'libxkbcommon0',
  'libxrandr2',
  'libfontconfig1',
  'libfreetype6',
  'fonts-liberation',
  'fonts-noto-color-emoji',
  'fonts-noto-cjk',
];
const time64Packages = new Set([
  'libasound2',
  'libatk-bridge2.0-0',
  'libatk1.0-0',
  'libatspi2.0-0',
  'libcups2',
  'libglib2.0-0',
]);
const dnfChromium = [
  'alsa-lib',
  'at-spi2-core',
  'cairo',
  'cups-libs',
  'dbus-libs',
  'libdrm',
  'mesa-libgbm',
  'glib2',
  'nspr',
  'nss',
  'pango',
  'libX11',
  'libxcb',
  'libXcomposite',
  'libXdamage',
  'libXext',
  'libXfixes',
  'libxkbcommon',
  'libXrandr',
  'fontconfig',
  'freetype',
  'liberation-fonts',
  'google-noto-color-emoji-fonts',
  'google-noto-sans-cjk-fonts',
];

type Manager = (typeof packageManagers)[number]['executable'] & PackageManager;
type SystemContext = Pick<CheckContext, 'platform' | 'runCommand'>;
type PackageReport = Pick<CheckReport, 'id' | 'target' | 'status' | 'fix'> &
  Pick<CheckReport, 'hostProgram'>;
type Package = {
  id: string;
  name: string;
  packages?: HostProgram['packages'];
  target: string;
};

/** The package name that `manager` installs for a missing program. */
function packageName({ name, packages }: Package, manager: Manager) {
  return (manager !== 'apt-get' && packages?.[manager]) || name;
}

async function available(ctx: SystemContext, command: [string, ...string[]]) {
  return (await ctx.runCommand(command).catch(() => undefined))?.exitCode === 0;
}

async function chromiumPackages(ctx: SystemContext, manager: Manager) {
  const os = await readFile('/etc/os-release', 'utf8').catch(() => '');
  const id = /^ID="?([^"\n]+)"?$/m.exec(os)?.[1];
  const version = Number(/^VERSION_ID="?([0-9]+)/m.exec(os)?.[1]);
  const time64 =
    (id === 'debian' && version >= 13) ||
    ((id === 'ubuntu' || id === 'linuxmint' || id === 'pop') && version >= 24);
  const names =
    manager === 'dnf'
      ? dnfChromium
      : aptChromium.map((name) =>
          time64 && time64Packages.has(name) ? name + 't64' : name,
        );
  const missing = await Promise.all(
    names.map(async (name) => {
      const query: [string, ...string[]] =
        manager === 'dnf'
          ? ['rpm', '-q', name]
          : ['dpkg-query', '-W', '-f=${db:Status-Status}', name];
      const result = await ctx.runCommand(query).catch(() => undefined);
      const installed =
        result?.exitCode === 0 &&
        (manager === 'dnf' || result.stdout.trim() === 'installed');
      return installed
        ? []
        : [{ id: 'headless-shell', target: 'plugin/browser-chromium', name }];
    }),
  );
  return missing.flat();
}

export async function systemInstallPlan(
  ctx: SystemContext,
  reports: PackageReport[],
  { browser = false, sandbox }: { browser?: boolean; sandbox?: Sandbox } = {},
) {
  const linux = ctx.platform === 'linux';
  const installer = sandbox !== undefined;
  const candidates: (Package & { probe: readonly string[] })[] = [
    git,
    ffmpeg,
    ...(linux && sandbox === 'podman' ? podman : []),
    ...(linux && (sandbox === 'bubblewrap' || !installer) ? [bubblewrap] : []),
  ];
  const missing: Package[] = (
    await Promise.all(
      candidates.map(async ({ probe, ...entry }) => {
        const needed = installer
          ? !(await available(ctx, probe as [string, ...string[]]))
          : reports.some(
              (item) =>
                item.id === entry.id &&
                item.target === entry.target &&
                item.status === 'fail',
            );
        return needed ? [entry] : [];
      }),
    )
  ).flat();
  // Doctor also gives commands for every missing declared host program;
  // the batched command installs only the required ones.
  const optional: Package[] = [];
  for (const { hostProgram, id, status, target } of reports)
    if (
      hostProgram &&
      status !== 'ok' &&
      !missing.some((entry) => entry.id === id && entry.target === target)
    )
      (status === 'fail' ? missing : optional).push({
        id,
        target,
        name: hostProgram.debian,
        ...(hostProgram.packages && { packages: hostProgram.packages }),
      });
  const chromium = browser && linux;
  if (!missing.length && !optional.length && !chromium) return { missing };
  for (const manager of packageManagers) {
    const { executable } = manager;
    if (
      (installer || chromium) &&
      executable !== 'apt-get' &&
      executable !== 'dnf'
    )
      continue;
    if (!(await available(ctx, [executable, '--version']))) continue;
    for (const entry of [...missing, ...optional])
      entry.name = packageName(entry, executable);
    if (chromium) missing.push(...(await chromiumPackages(ctx, executable)));
    const sudo = manager.sudo && process.getuid?.() !== 0;
    const program: [string, ...string[]] =
      executable === 'apt-get'
        ? ['env', 'DEBIAN_FRONTEND=noninteractive', executable]
        : [executable];
    const install: [string, ...string[]] = sudo
      ? ['sudo', ...program, ...manager.install]
      : [...program, ...manager.install];
    for (const entry of [...missing, ...optional]) {
      const item = reports.find(
        ({ id, target }) => id === entry.id && target === entry.target,
      );
      // Keep the browser's headless shell fix command in doctor output.
      if (item && entry.target !== 'plugin/browser-chromium')
        item.fix = { ...item.fix, command: [...install, entry.name], sudo };
    }
    if (!missing.length) return { missing };
    const command: [string, ...string[]] = [
      ...install,
      ...missing.map(({ name }) => name),
    ];
    return { command, missing, sudo };
  }
  if (chromium)
    missing.push({
      id: 'headless-shell',
      target: 'plugin/browser-chromium',
      name: 'Chromium libraries',
    });
  return { missing };
}

/**
 * Starts the user's D-Bus socket when the systemd user manager runs without
 * one. Installing Podman can bring in dbus-user-session after the manager
 * started, and crun then cannot reach systemd until the next login.
 * Returns whether it started the socket, or `failed` when the start failed.
 */
export async function startUserBus(
  ctx: SystemContext,
  runtimeDir = process.env.XDG_RUNTIME_DIR,
) {
  if (!runtimeDir || existsSync(join(runtimeDir, 'bus'))) return false;
  if (!(await available(ctx, ['systemctl', '--user', 'cat', 'dbus.socket'])))
    return false;
  return (await available(ctx, ['systemctl', '--user', 'start', 'dbus.socket']))
    ? true
    : 'failed';
}

// The installer can import this file with private Node before Git and the app
// dependencies are present. All imports other than Node built-ins are types.
export async function installSystemPackages({
  browser,
  sandbox,
  terminal,
  user,
  uid,
}: {
  browser: boolean;
  sandbox: Sandbox;
  terminal: boolean;
  uid: string;
  user: string;
}) {
  const execute = promisify(execFile);
  const ctx: SystemContext = {
    platform: process.platform,
    async runCommand([bin, ...args]) {
      try {
        return {
          ...(await execute(bin, args, { timeout: 10_000 })),
          exitCode: 0,
        };
      } catch {
        return { exitCode: 1, stdout: '', stderr: '' };
      }
    },
  };
  const {
    command,
    missing,
    sudo = process.getuid?.() !== 0,
  } = await systemInstallPlan(ctx, [], { browser, sandbox });
  const names = missing.map(({ name }) => name);
  if (missing.length && !command)
    throw new Error(
      'Install ' +
        names.join(', ') +
        ' with apt-get or dnf, then rerun the installer.',
    );
  const subidFilter = '$1 == user || $1 == uid { print "yes"; exit }';
  const podman = ctx.platform === 'linux' && sandbox === 'podman';
  const needsSubids =
    podman &&
    (
      await Promise.all(
        ['/etc/subuid', '/etc/subgid'].map((file) =>
          ctx.runCommand([
            'awk',
            '-F:',
            '-v',
            'user=' + user,
            '-v',
            'uid=' + uid,
            subidFilter,
            file,
          ]),
        ),
      )
    ).some(({ stdout }) => stdout.trim() !== 'yes');
  if (!command && !needsSubids) {
    await userBus(ctx, podman);
    return { names, subids: '' };
  }

  const install = command?.slice(sudo ? 1 : 0) ?? [];
  // Recheck mappings after installing packages and immediately before usermod.
  // Pass the package arguments and account as positional parameters.
  const args = [
    '-c',
    `
      user=$1 uid=$2
      shift 2
      if [ "$1" = env ]; then
        DEBIAN_FRONTEND=noninteractive apt-get update >&2 || exit
      fi
      if [ "$#" -gt 0 ]; then "$@" >&2 || exit; fi
      [ -n "$user" ] || exit 0
      subid_entry() {
        awk -F: -v "user=$user" -v "uid=$uid" '${subidFilter}' "$1" 2>/dev/null ||
          [ ! -e "$1" ]
      }
      subuid=$(subid_entry /etc/subuid) || exit
      subgid=$(subid_entry /etc/subgid) || exit
      set --
      added=
      if [ -z "$subuid" ]; then
        set -- "$@" --add-subuids 100000-165535
        added=subuid
      fi
      if [ -z "$subgid" ]; then
        set -- "$@" --add-subgids 100000-165535
        added=\${added:+"$added, "}subgid
      fi
      if [ "$#" -gt 0 ]; then
        usermod "$@" -- "$user" >&2 || exit
      fi
      printf '%s' "$added"
    `,
    'sh',
    podman ? user : '',
    uid,
    ...install,
  ];
  const [bin, ...runArgs] = sudo
    ? ['sudo', '/bin/sh', ...args]
    : ['/bin/sh', ...args];
  const result = spawnSync(bin, runArgs, {
    encoding: 'utf8',
    stdio: [terminal ? 'inherit' : 'ignore', 'pipe', 2],
  });
  if (result.status !== 0)
    throw new Error('System package or subordinate ID setup failed.', {
      cause: result.error,
    });
  await userBus(ctx, podman);
  return { names, subids: result.stdout };
}

async function userBus(ctx: SystemContext, podman: boolean) {
  if (!podman) return;
  const started = await startUserBus(ctx);
  if (started === true)
    console.error('Started the user D-Bus socket (dbus.socket) for Podman.');
  else if (started === 'failed')
    console.error(
      'Could not start the user D-Bus socket. Run systemctl --user start dbus.socket before using the Podman sandbox.',
    );
}
