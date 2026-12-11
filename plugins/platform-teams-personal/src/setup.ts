import type { CheckContext, CheckItem, SetupStep } from '@tsugimori/plugin-sdk';

import {
  linkPart,
  platformHome,
  setupCode,
  SetupError,
  yesNoChoices,
} from '@tsugimori/plugin-sdk';

import { microsoftAuth } from './auth.ts';
import { credentialStore } from './credentials.ts';

const messages = {
  en: {
    openCode: (url: string) => `Open ${linkPart(url)} and enter this code:`,
    switchAccount: (identity: string, existing: string) =>
      `Signed in as ${identity}. Switch Teams Personal from ${existing} to this account?`,
    confirmAccount: (identity: string) =>
      `Signed in as ${identity}. Confirm this Teams Personal account?`,
    declined:
      'Teams Personal account was declined. Run setup again to sign in.',
    unreadable:
      'The saved Teams Personal login could not be read. Sign in again.',
  },
  'zh-TW': {
    openCode: (url: string) => `請開啟 ${linkPart(url)} 並輸入以下代碼：`,
    switchAccount: (identity: string, existing: string) =>
      `已登入 ${identity}。要將 Teams 個人版從 ${existing} 改為此帳號嗎？`,
    confirmAccount: (identity: string) =>
      `已登入 ${identity}。要確認此 Teams 個人版帳號嗎？`,
    declined: '未確認 Teams 個人版帳號。請重新執行設定以登入。',
    unreadable: '無法讀取已儲存的 Teams 個人版登入，請重新登入。',
  },
};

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
      : {
          hint: `Run /setup login ${id} from another platform or the terminal.`,
        },
    localized: {
      'zh-TW': {
        title: 'Teams 個人版登入',
        detail: signedIn
          ? 'Teams 個人版登入已儲存。'
          : '需要登入 Teams 個人版。',
        hint: signedIn
          ? 'Teams 個人版登入已儲存。'
          : `請從另一個平台或終端機執行 /setup login ${id}。`,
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
    const check = loginCheck(entry.id);
    const zh = check.localized?.['zh-TW'];
    return [
      {
        ...check,
        detail: messages.en.unreadable,
        localized: zh && {
          'zh-TW': { ...zh, detail: messages['zh-TW'].unreadable },
        },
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
      const m = messages[locale ?? 'en'];
      const signedIn = await microsoftAuth(fetch, Date.now, wait).signIn(
        (url, code) => ctx.show(m.openCode(url.href), { code }),
        signal,
      );
      const existing =
        typeof entry.options?.accountMri === 'string'
          ? entry.options.accountMri
          : undefined;
      if (!delegated) {
        const identity = `${signedIn.displayName} (${setupCode(signedIn.account)})`;
        const answer = await ctx.prompt({
          choices: yesNoChoices,
          text:
            existing && existing !== signedIn.account
              ? m.switchAccount(identity, setupCode(existing))
              : m.confirmAccount(identity),
        });
        if (answer.trim().toLowerCase() !== 'yes')
          throw new SetupError(m.declined);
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
