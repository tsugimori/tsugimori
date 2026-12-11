import type { CheckContext, CheckItem } from '@tsugimori/plugin-sdk';

import { Bitwarden } from './client.ts';
import { installedBinary, managedBinary, pinnedVersion } from './install.ts';

const installHint = {
  en: 'Run tsugimori setup <workspace> as the gateway service user.',
  'zh-TW': '請以 gateway 服務使用者身分執行 tsugimori setup <workspace>。',
};
const credentialsHint = {
  en: 'Run /setup add bitwarden in chat as the owner.',
  'zh-TW': '請由擁有者在聊天中執行 /setup add bitwarden。',
};

async function runs(ctx: CheckContext, binary: string) {
  const result = await ctx
    .runCommand([binary, '--version'], { timeoutMs: 10_000 })
    .catch(() => undefined);
  return result?.exitCode === 0;
}

/**
 * Verifies the results of the plugin's setup steps: the managed CLI that the
 * install step saved under the runtime directory, and the saved credentials.
 */
export async function bitwardenChecks(ctx: CheckContext): Promise<CheckItem[]> {
  const version = pinnedVersion(ctx.entry.options?.version);
  // Setup records the version; without one, Bitwarden is not set up here.
  if (!version) return [];
  const binary =
    version && managedBinary(ctx.runtimeDir, version, ctx.platform);
  const [managed, configured] = await Promise.all([
    (await installedBinary(binary)) && (await runs(ctx, binary)),
    new Bitwarden(ctx.workspace).configured(),
  ]);
  // The vault falls back to a bw on PATH when the managed CLI is missing.
  const fallback = !managed && (await runs(ctx, 'bw'));
  const cli: CheckItem = {
    id: 'bitwarden-cli',
    title: 'Bitwarden CLI',
    status: managed ? 'ok' : fallback ? 'warn' : 'fail',
    detail: managed
      ? `Bitwarden CLI ${version} runs.`
      : fallback
        ? 'The managed Bitwarden CLI is missing; using bw from PATH.'
        : `The managed Bitwarden CLI ${version} is missing or cannot run.`,
    ...(!managed && { fix: { hint: installHint.en } }),
    localized: {
      'zh-TW': {
        title: 'Bitwarden CLI',
        detail: managed
          ? `Bitwarden CLI ${version} 可以執行。`
          : fallback
            ? '找不到受管理的 Bitwarden CLI，改用 PATH 上的 bw。'
            : `受管理的 Bitwarden CLI ${version} 不存在或無法執行。`,
        ...(!managed && { hint: installHint['zh-TW'] }),
      },
    },
  };
  const credentials: CheckItem = {
    id: 'bitwarden-credentials',
    title: 'Bitwarden credentials',
    status: configured ? 'ok' : 'fail',
    detail: configured
      ? 'Bitwarden credentials are saved.'
      : 'Bitwarden credentials are not saved, so web.login and web.signup are unavailable.',
    ...(!configured && { fix: { hint: credentialsHint.en } }),
    localized: {
      'zh-TW': {
        title: 'Bitwarden 憑證',
        detail: configured
          ? '已儲存 Bitwarden 憑證。'
          : '尚未儲存 Bitwarden 憑證，因此無法使用 web.login 和 web.signup。',
        ...(!configured && { hint: credentialsHint['zh-TW'] }),
      },
    },
  };
  return [cli, credentials];
}
