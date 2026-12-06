import type {
  CheckContext,
  CheckItem,
  PluginDefinition,
} from '@tsugimori/plugin-sdk';

import { SetupError } from '@tsugimori/plugin-sdk';
import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { createServer } from 'node:net';
import { delimiter, join } from 'node:path';

import { handoffOptions, loopback } from './config.ts';

const version = '2.2.1';

export function selkiesExecutable(runtimeDir: string) {
  return join(runtimeDir, 'selkies', 'bin', 'selkies');
}

async function executable(path: string) {
  try {
    await access(path, constants.X_OK);
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

async function xvfbAvailable() {
  for (const directory of (process.env.PATH ?? '').split(delimiter)) {
    if (directory && (await executable(join(directory, 'Xvfb')))) return true;
  }
  return false;
}

async function localPort(port: number) {
  const server = createServer();
  return new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, loopback, () => {
      const address = server.address();
      server.close(() =>
        resolve(address && typeof address === 'object' ? address.port : port),
      );
    });
  });
}

export async function viewerPort(excluded: number) {
  let port: number;
  do port = await localPort(0);
  while (port === excluded);
  return port;
}

export async function handoffChecks(
  ctx: CheckContext,
  ownsPort: (port: number) => boolean,
): Promise<CheckItem[]> {
  const { controlPort, xvfb } = handoffOptions(ctx.entry.options ?? {});
  const [displayReady, selkiesReady, portReady] = await Promise.all([
    !xvfb || xvfbAvailable(),
    executable(selkiesExecutable(ctx.runtimeDir)),
    ownsPort(controlPort) ||
      localPort(controlPort).then(
        () => true,
        () => ownsPort(controlPort),
      ),
  ]);
  const install = { command: ['tsugimori', 'setup', ctx.workspace, '--yes'] };
  return [
    ...(xvfb
      ? [
          {
            id: 'xvfb',
            title: 'Xvfb executable',
            startup: true,
            status: displayReady ? 'ok' : 'fail',
            detail: displayReady ? 'Xvfb is available.' : 'Xvfb is missing.',
            ...(!displayReady && { fix: install }),
            localized: {
              'zh-TW': {
                title: 'Xvfb 執行檔',
                detail: displayReady ? 'Xvfb 可以使用。' : '缺少 Xvfb。',
              },
            },
          } as const,
        ]
      : []),
    {
      id: 'selkies',
      title: 'Selkies executable',
      startup: true,
      status: selkiesReady ? 'ok' : 'fail',
      detail: selkiesReady
        ? 'Selkies is available.'
        : 'The Selkies virtual environment is missing its executable.',
      ...(!selkiesReady && { fix: install }),
      localized: {
        'zh-TW': {
          title: 'Selkies 執行檔',
          detail: selkiesReady
            ? 'Selkies 可以使用。'
            : 'Selkies 虛擬環境缺少執行檔。',
        },
      },
    },
    {
      id: 'control-port',
      title: 'Selkies control port',
      startup: true,
      status: portReady ? 'ok' : 'fail',
      detail: portReady
        ? `Control port ${controlPort} is available to the gateway.`
        : `Control port ${controlPort} is in use.`,
      ...(!portReady && {
        fix: {
          command: ['ss', '-ltnp', 'sport', '=', ':' + controlPort],
          hint: 'Stop the service using the port or configure a different controlPort.',
        },
      }),
      localized: {
        'zh-TW': {
          title: 'Selkies 控制連接埠',
          detail: portReady
            ? `控制連接埠 ${controlPort} 可供 gateway 使用。`
            : `控制連接埠 ${controlPort} 已被占用。`,
          ...(!portReady && {
            hint: '請停止占用此連接埠的服務，或設定其他 controlPort。',
          }),
        },
      },
    },
  ];
}

export const installHandoff: NonNullable<PluginDefinition['install']> = async (
  ctx,
  { runSystemInstall, signal, upgrade },
) => {
  signal?.throwIfAborted();
  const packages = ['xvfb', 'python3-venv'];
  const status = await ctx
    .runCommand(['dpkg-query', '-W', '-f=${Status}\\n', ...packages], {
      signal,
      timeoutMs: 5_000,
    })
    .catch(() => undefined);
  signal?.throwIfAborted();
  if (
    status?.exitCode !== 0 ||
    status.stdout
      .trim()
      .split('\n')
      .filter((line) => line === 'install ok installed').length !==
      packages.length
  ) {
    if (!runSystemInstall)
      throw new SetupError(
        'Run tsugimori setup --yes to install Xvfb and python3-venv.',
      );
    const sudo = process.getuid?.() !== 0;
    const command: [string, ...string[]] = sudo
      ? ['sudo', 'apt-get', 'install', '-y', ...packages]
      : ['apt-get', 'install', '-y', ...packages];
    if (!(await runSystemInstall(command, sudo))) return;
  }
  signal?.throwIfAborted();
  const executable = selkiesExecutable(ctx.runtimeDir);
  if (
    !upgrade &&
    (await ctx
      .runCommand([executable, '--version'], {
        signal,
        timeoutMs: 5_000,
      })
      .then(
        (result) =>
          result.exitCode === 0 &&
          result.stdout.trim() === 'selkies ' + version,
        () => false,
      ))
  )
    return;

  const run = async (command: [string, ...string[]]) => {
    signal?.throwIfAborted();
    if (runSystemInstall) return runSystemInstall(command, false);
    const result = await ctx.runCommand(command, {
      interactive: true,
      signal,
      timeoutMs: 30 * 60_000,
    });
    if (result.exitCode !== 0)
      throw new SetupError('Selkies installation failed.');
    return true;
  };
  const venv = join(ctx.runtimeDir, 'selkies');
  if (!(await run(['python3', '-m', 'venv', venv]))) return;
  await run([
    join(venv, 'bin', 'python'),
    '-m',
    'pip',
    'install',
    'selkies==' + version,
  ]);
  return undefined;
};
