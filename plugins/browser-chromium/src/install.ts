import type { CheckContext, CheckItem } from '@tsugimori/plugin-sdk';

import { SetupError } from '@tsugimori/plugin-sdk';
import { fileURLToPath } from 'node:url';

import {
  browserCache,
  browserStartupWarning,
  headedBrowserMissing,
  launchBrowser,
} from './browser-session.ts';
import { browserOptions } from './config.ts';

const cli = fileURLToPath(
  new URL('../node_modules/playwright-core/cli.js', import.meta.url),
);
const dependencies = [
  process.execPath,
  cli,
  'install-deps',
  'chromium',
] as const;

/**
 * Installs browser builds of the pinned Playwright release in the plugin's
 * browser cache, where both the anonymous and the logged-in browser launch
 * them. Builds of other Playwright releases stay, such as the one the
 * previous self-update slot uses, so a rollback still finds its browser.
 */
function browserInstall(
  runtimeDir: string,
  build: '--only-shell' | '--no-shell',
): [string, ...string[]] {
  return [
    'env',
    'PLAYWRIGHT_SKIP_BROWSER_GC=1',
    'PLAYWRIGHT_BROWSERS_PATH=' + browserCache(runtimeDir),
    process.execPath,
    cli,
    'install',
    'chromium',
    build,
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

// Logged-in browsing launches the full build; anonymous tools keep working without it.
async function headedBrowserCheck(ctx: CheckContext): Promise<CheckItem[]> {
  if (!browserOptions(ctx.entry.options ?? {}).display) return [];
  const missing = await headedBrowserMissing(ctx.runtimeDir);
  return [
    {
      id: 'headed-browser',
      title: 'Chromium for logged-in browsing',
      status: missing ? 'fail' : 'ok',
      detail: missing
        ? 'The Chromium build for this Playwright release is not installed.'
        : 'The Chromium build for this Playwright release is installed.',
      ...(missing && {
        fix: {
          command: browserInstall(ctx.runtimeDir, '--no-shell'),
          hint: 'Run tsugimori setup --yes as the gateway service user.',
        },
      }),
      localized: {
        'zh-TW': {
          title: '登入瀏覽用的 Chromium',
          detail: missing
            ? '尚未安裝這個 Playwright 版本對應的 Chromium。'
            : '已安裝這個 Playwright 版本對應的 Chromium。',
          ...(missing && {
            hint: '請以 gateway 服務使用者身分執行 tsugimori setup --yes。',
          }),
        },
      },
    },
  ];
}

export async function browserChecks(ctx: CheckContext): Promise<CheckItem[]> {
  const headed = headedBrowserCheck(ctx);
  let running = false;
  let failure: unknown;
  try {
    const browser = await launchBrowser(
      AbortSignal.timeout(4_000),
      ctx.runtimeDir,
      2_000,
    );
    await browser.close();
    running = true;
  } catch (error) {
    // The gateway records the full error with secrets removed; the chat shows the fix.
    failure = error;
  }
  return [
    {
      id: 'headless-shell',
      title: 'Chromium headless shell',
      startup: true,
      status: running ? 'ok' : 'fail',
      detail: running ? 'Chromium can launch.' : 'Chromium could not launch.',
      ...(!running && {
        error: failure,
        fix: {
          command: browserInstall(ctx.runtimeDir, '--only-shell'),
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
    ...(await headed),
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
  const installs: [[string, ...string[]], string][] = [];
  if (await browserStartupWarning(ctx.runtimeDir))
    installs.push([
      browserInstall(ctx.runtimeDir, '--only-shell'),
      'Chromium headless shell installation failed.',
    ]);
  // Logged-in browsing needs a display; sites can be added without a restart.
  if (
    browserOptions(ctx.entry.options ?? {}).display &&
    (await headedBrowserMissing(ctx.runtimeDir))
  )
    installs.push([
      browserInstall(ctx.runtimeDir, '--no-shell'),
      'Chromium installation failed.',
    ]);
  for (const [command, failure] of installs) {
    signal?.throwIfAborted();
    if (runSystemInstall) {
      if (!(await runSystemInstall(command, false))) return;
      continue;
    }
    const result = await ctx.runCommand(command, {
      interactive: true,
      signal,
      timeoutMs: 30 * 60_000,
    });
    if (result.exitCode !== 0) throw new SetupError(failure);
  }
  return;
}
