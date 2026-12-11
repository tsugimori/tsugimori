import type { CheckContext, CheckItem } from '@tsugimori/plugin-sdk';

import { SetupError } from '@tsugimori/plugin-sdk';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  browserCache,
  browserStartupWarning,
  headedBrowserMissing,
  headedBrowserPath,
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

/**
 * Launches the full build that the logged-in browser uses once, headless and
 * with a new temporary user data directory, so the check neither opens a
 * window on the display nor touches the persistent profile and its lock.
 */
async function headedBrowserLaunch(runtimeDir: string, timeout: number) {
  const { chromium } = await import('playwright-core');
  const directory = await mkdtemp(join(tmpdir(), 'tsugimori-chromium-check-'));
  try {
    const context = await chromium.launchPersistentContext(directory, {
      chromiumSandbox: true,
      env: { HOME: process.env.HOME, LANG: 'C.UTF-8', PATH: process.env.PATH },
      executablePath: headedBrowserPath(runtimeDir),
      headless: true,
      timeout,
    });
    await context.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function headedLaunchCheck(ctx: CheckContext): Promise<CheckItem[]> {
  let failure: unknown;
  const running = await headedBrowserLaunch(ctx.runtimeDir, 8_000).then(
    () => true,
    (error: unknown) => {
      failure = error;
      return false;
    },
  );
  return [
    {
      id: 'headed-browser-launch',
      title: 'Chromium launch for logged-in browsing',
      status: running ? 'ok' : 'fail',
      detail: running
        ? 'The Chromium build for logged-in browsing can launch.'
        : 'The Chromium build for logged-in browsing could not launch.',
      ...(!running && {
        error: failure,
        fix: {
          hint: 'Install the Chromium system libraries with tsugimori setup --yes as the gateway service user, then check again.',
        },
      }),
      localized: {
        'zh-TW': {
          title: '登入瀏覽用的 Chromium 啟動',
          detail: running
            ? '登入瀏覽用的 Chromium 可以啟動。'
            : '登入瀏覽用的 Chromium 無法啟動。',
          ...(!running && {
            hint: '請以 gateway 服務使用者身分執行 tsugimori setup --yes 安裝 Chromium 系統函式庫，再檢查一次。',
          }),
        },
      },
    },
  ];
}

// Logged-in browsing launches the full build; anonymous tools keep working without it.
async function headedBrowserCheck(ctx: CheckContext): Promise<CheckItem[]> {
  if (!browserOptions(ctx.entry.options ?? {}).display) return [];
  const missing = await headedBrowserMissing(ctx.runtimeDir);
  // The persistent browser itself launches at gateway startup and reports
  // its own failure, so only doctor and later rechecks launch this build.
  const launch = missing || ctx.startup ? [] : await headedLaunchCheck(ctx);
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
    ...launch,
  ];
}

/**
 * Setup installs CJK fonts with the Chromium libraries, so Chinese, Japanese,
 * and Korean pages do not render as empty boxes in screenshots.
 */
async function cjkFontCheck(ctx: CheckContext): Promise<CheckItem[]> {
  if (ctx.platform !== 'linux') return [];
  const result = await ctx
    .runCommand(['fc-list', ':lang=zh-tw', 'family'], { timeoutMs: 5_000 })
    .catch(() => undefined);
  const found = result?.exitCode === 0 && result.stdout.trim() !== '';
  return [
    {
      id: 'cjk-fonts',
      title: 'CJK fonts',
      status: found ? 'ok' : 'fail',
      detail: found
        ? 'Chromium has fonts for Chinese text.'
        : 'No font for Chinese text was found (fc-list :lang=zh-tw), so Chinese, Japanese, and Korean pages render as empty boxes.',
      ...(!found && {
        fix: {
          hint: 'Install fonts-noto-cjk with apt-get, or google-noto-sans-cjk-fonts with dnf.',
        },
      }),
      localized: {
        'zh-TW': {
          title: 'CJK 字型',
          detail: found
            ? 'Chromium 有可顯示中文的字型。'
            : '找不到可顯示中文的字型（fc-list :lang=zh-tw），中日韓文頁面會顯示成空白方框。',
          ...(!found && {
            hint: '請用 apt-get 安裝 fonts-noto-cjk，或用 dnf 安裝 google-noto-sans-cjk-fonts。',
          }),
        },
      },
    },
  ];
}

export async function browserChecks(ctx: CheckContext): Promise<CheckItem[]> {
  const headed = headedBrowserCheck(ctx);
  const fonts = cjkFontCheck(ctx);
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
    ...(await fonts),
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
