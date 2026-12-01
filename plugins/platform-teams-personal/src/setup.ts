import type { CheckContext, CheckItem, SetupStep } from '@tsugimori/plugin-sdk';

import {
  platformHome,
  setupCode,
  SetupError,
  yesNoChoices,
} from '@tsugimori/plugin-sdk';

import { microsoftAuth } from './auth.ts';
import { credentialStore } from './credentials.ts';

export function loginCheck(id: string, signedIn = false): CheckItem {
  return {
    id: 'teams-personal-login',
    title: 'Teams Personal sign-in',
    detail: signedIn
      ? 'Teams Personal sign-in is saved.'
      : 'Teams Personal sign-in required.',
    login: signedIn ? 'signed-in' : 'required',
    status: signedIn ? 'ok' : 'fail',
    capabilities: ['platform'],
    fix: signedIn
      ? undefined
      : { hint: `Run /login ${id} from another platform or the terminal.` },
    localized: {
      'zh-TW': {
        title: 'Teams 個人版登入',
        detail: signedIn
          ? 'Teams 個人版登入已儲存。'
          : '需要登入 Teams 個人版。',
        hint: signedIn
          ? 'Teams 個人版登入已儲存。'
          : `請從另一個平台或終端機執行 /login ${id}。`,
      },
    },
  };
}

export async function checks({ entry, workspace }: CheckContext) {
  const store = credentialStore(workspace, platformHome(workspace, entry.id));
  try {
    const saved = await store.read();
    return [
      loginCheck(
        entry.id,
        Boolean(saved && saved.account === entry.options?.accountMri),
      ),
    ];
  } catch {
    return [
      {
        ...loginCheck(entry.id),
        detail:
          'The saved Teams Personal login could not be read. Sign in again.',
      },
    ];
  }
}

export function teamsPersonalLogin(wait?: Parameters<typeof microsoftAuth>[2]) {
  return {
    id: 'login',
    supportsDelegatedLogin: true,
    title: 'Sign in to Teams Personal',
    localized: { 'zh-TW': '登入 Teams 個人版' },
    asks: [
      {
        text: 'Confirm the Teams Personal account',
        localized: { 'zh-TW': '確認 Teams 個人版帳號' },
      },
    ],
    saves: {
      text: 'saves the confirmed Teams Personal sign-in and restores the previous login if the replacement cannot start',
      localized: {
        'zh-TW':
          '儲存已確認的 Teams 個人版登入；若新登入無法啟動，則還原原本的登入',
      },
    },
    async run(ctx) {
      const { delegated, entry, fetch, locale, signal, workspace } = ctx;
      const zh = locale === 'zh-TW';
      const signedIn = await microsoftAuth(fetch, Date.now, wait).signIn(
        (url, code) =>
          ctx.show(
            zh
              ? `請開啟 ${url.href} 並輸入以下代碼：`
              : `Open ${url.href} and enter this code:`,
            { code },
          ),
        signal,
      );
      const existing =
        typeof entry.options?.accountMri === 'string'
          ? entry.options.accountMri
          : undefined;
      const account = `${signedIn.displayName} (${signedIn.account})`;
      ctx.reportAccount({
        current: existing === signedIn.account ? account : existing,
        signedIn: account,
      });
      if (!delegated) {
        const identity = `${signedIn.displayName} (${setupCode(signedIn.account)})`;
        const answer = await ctx.prompt({
          choices: yesNoChoices,
          text:
            existing && existing !== signedIn.account
              ? zh
                ? `已登入 ${identity}。要將 Teams 個人版從 ${setupCode(existing)} 改為此帳號嗎？`
                : `Signed in as ${identity}. Switch Teams Personal from ${setupCode(existing)} to this account?`
              : zh
                ? `已登入 ${identity}。要確認此 Teams 個人版帳號嗎？`
                : `Signed in as ${identity}. Confirm this Teams Personal account?`,
        });
        if (answer.trim().toLowerCase() !== 'yes')
          throw new SetupError(
            zh
              ? '未確認 Teams 個人版帳號。請重新執行設定以登入。'
              : 'Teams Personal account was declined. Run setup again to sign in.',
          );
      }
      signal.throwIfAborted();
      const store = credentialStore(
        workspace,
        platformHome(workspace, entry.id),
      );
      ctx.stageLogin(store.stage(signedIn));
      ctx.writeConfig({
        entry: {
          options: { ...entry.options, accountMri: signedIn.account },
        },
      });
    },
  } satisfies SetupStep;
}
