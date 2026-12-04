import type { CheckContext } from '@tsugimori/plugin-sdk';

import { execFile, spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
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

const packages = [
  { id: 'git', target: 'core', name: 'git', executable: 'git' },
  {
    id: 'bubblewrap',
    target: 'exec/local-sandbox',
    name: 'bubblewrap',
    executable: 'bwrap',
  },
];

// Chromium headless shell libraries and fonts for the supported Linux package
// managers. Debian 13 and Ubuntu 24.04 renamed the time64 packages.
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
];

type Manager = (typeof packageManagers)[number]['executable'];
type SystemContext = Pick<CheckContext, 'platform' | 'runCommand'>;
type PackageReport = Pick<CheckReport, 'id' | 'target' | 'status' | 'fix'>;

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
  { browser = false, installer = false } = {},
) {
  const missing = packages
    .filter(
      ({ id, target, name }) =>
        (name !== 'bubblewrap' || ctx.platform === 'linux') &&
        reports.some(
          (item) =>
            item.id === id && item.target === target && item.status === 'fail',
        ),
    )
    .map(({ id, target, name }) => ({ id, target, name }));
  const chromium = browser && ctx.platform === 'linux';
  if (!missing.length && !chromium) return { missing };
  for (const manager of packageManagers) {
    const { executable } = manager;
    if (
      (installer || chromium) &&
      executable !== 'apt-get' &&
      executable !== 'dnf'
    )
      continue;
    try {
      if ((await ctx.runCommand([executable, '--version'])).exitCode !== 0)
        continue;
    } catch {
      continue;
    }
    if (chromium) missing.push(...(await chromiumPackages(ctx, executable)));
    if (!missing.length) return { missing };
    const sudo = manager.sudo && process.getuid?.() !== 0;
    const program: [string, ...string[]] =
      executable === 'apt-get'
        ? ['env', 'DEBIAN_FRONTEND=noninteractive', executable]
        : [executable];
    const install: [string, ...string[]] = sudo
      ? ['sudo', ...program, ...manager.install]
      : [...program, ...manager.install];
    const command: [string, ...string[]] = [
      ...install,
      ...missing.map(({ name }) => name),
    ];
    for (const entry of missing) {
      const item = reports.find(
        ({ id, target }) => id === entry.id && target === entry.target,
      );
      // Keep the browser's headless shell fix command in doctor output.
      if (item && entry.target !== 'plugin/browser-chromium')
        item.fix = { ...item.fix, command: [...install, entry.name], sudo };
    }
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

// The installer can import this file with private Node before Git and the app
// dependencies are present. All imports other than Node built-ins are types.
export async function installSystemPackages(
  browser: boolean,
  terminal: boolean,
) {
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
  const reports = await Promise.all(
    packages.map(async ({ executable, id, target }) => ({
      id,
      target,
      status:
        (await ctx.runCommand([executable, '--version'])).exitCode === 0
          ? ('ok' as const)
          : ('fail' as const),
    })),
  );
  const { command, missing, sudo } = await systemInstallPlan(ctx, reports, {
    browser,
    installer: true,
  });
  if (!missing.length) return [];
  const names = missing.map(({ name }) => name);
  if (!command)
    throw new Error(
      'Install ' +
        names.join(', ') +
        ' with apt-get or dnf, then rerun the installer.',
    );
  const apt = command.includes('apt-get');
  // Refresh apt metadata and install under the same elevation.
  const aptInstall = [
    '-c',
    'export DEBIAN_FRONTEND=noninteractive; apt-get update && exec "$@"',
    'sh',
    ...command.slice(sudo ? 1 : 0),
  ];
  const [bin, ...args] = !apt
    ? command
    : sudo
      ? ['sudo', '/bin/sh', ...aptInstall]
      : ['/bin/sh', ...aptInstall];
  const result = spawnSync(bin, args, {
    stdio: [terminal ? 'inherit' : 'ignore', 2, 2],
  });
  if (result.status !== 0)
    throw new Error(
      'System package installation failed. Run ' +
        command.join(' ') +
        ' and rerun the installer.',
    );
  return names;
}
