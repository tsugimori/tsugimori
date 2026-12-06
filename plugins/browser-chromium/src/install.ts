import type { CheckContext, CheckItem } from '@tsugimori/plugin-sdk';

import { SetupError } from '@tsugimori/plugin-sdk';
import { fileURLToPath } from 'node:url';

import {
  browserCache,
  browserStartupWarning,
  launchBrowser,
} from './browser-session.ts';

const cli = fileURLToPath(
  new URL('../node_modules/playwright-core/cli.js', import.meta.url),
);
const dependencies = [
  process.execPath,
  cli,
  'install-deps',
  'chromium',
] as const;

function shellInstall(runtimeDir: string): [string, ...string[]] {
  return [
    'env',
    'PLAYWRIGHT_BROWSERS_PATH=' + browserCache(runtimeDir),
    process.execPath,
    cli,
    'install',
    'chromium',
    '--only-shell',
  ];
}

async function dependenciesAvailable(ctx: CheckContext) {
  if (ctx.platform !== 'linux') return true;
  const result = await ctx
    .runCommand([...dependencies, '--dry-run'], {
      timeoutMs: 5_000,
    })
    .catch(() => undefined);
  return result?.exitCode === 0;
}

export async function browserChecks(ctx: CheckContext): Promise<CheckItem[]> {
  let running = false;
  try {
    const browser = await launchBrowser(
      AbortSignal.timeout(4_000),
      ctx.runtimeDir,
      2_000,
    );
    await browser.close();
    running = true;
  } catch {
    // Report the fix without including Chromium diagnostics or environment data.
  }
  return [
    {
      id: 'headless-shell',
      title: 'Chromium headless shell',
      startup: true,
      status: running ? 'ok' : 'fail',
      detail: running ? 'Chromium can launch.' : 'Chromium could not launch.',
      ...(!running && {
        fix: {
          command: shellInstall(ctx.runtimeDir),
          hint: 'Run tsugimori setup --yes as the gateway service user.',
        },
      }),
      localized: {
        'zh-TW': {
          title: 'Chromium headless shell',
          detail: running ? 'Chromium 可以啟動。' : 'Chromium 無法啟動。',
          ...(!running && {
            hint: '請以 gateway 服務使用者身分執行 tsugimori setup --yes。',
          }),
        },
      },
    },
  ];
}

export async function installBrowser(
  ctx: CheckContext,
  {
    runSystemInstall,
    signal,
  }: {
    runSystemInstall?(
      command: [string, ...string[]],
      sudo: boolean,
    ): Promise<boolean>;
    signal?: AbortSignal;
  },
): Promise<undefined> {
  signal?.throwIfAborted();
  if (!(await dependenciesAvailable(ctx))) {
    if (!runSystemInstall)
      throw new SetupError(
        'Run tsugimori setup --yes to install the Chromium system libraries.',
      );
    if (!(await runSystemInstall([...dependencies], process.getuid?.() !== 0)))
      return;
  }
  if (!(await browserStartupWarning(ctx.runtimeDir))) return;
  const command = shellInstall(ctx.runtimeDir);
  if (runSystemInstall) {
    await runSystemInstall(command, false);
    return;
  }
  const result = await ctx.runCommand(command, {
    interactive: true,
    signal,
    timeoutMs: 30 * 60_000,
  });
  if (result.exitCode !== 0)
    throw new SetupError('Chromium headless shell installation failed.');
  return;
}
