import type { CheckItem } from '@tsugimori/plugin-sdk';

import { setupCode } from '@tsugimori/plugin-sdk';

import {
  type ClaudeExpiryUnknown,
  claudeLoginExpiry,
  type ClaudeLoginExpiry,
} from './credentials.ts';

const day = 86_400_000;
/** Doctor warns from this many days before the login ends. */
export const expiryWarnDays = 7;

const unknownReasons: Record<
  ClaudeExpiryUnknown,
  { en: string; 'zh-TW': string }
> = {
  token: {
    en: 'A setup token is in use, and it does not record when it expires.',
    'zh-TW': '目前用設定權杖登入，權杖沒有記錄到期時間。',
  },
  'no-file': {
    en: 'The Claude home has no .credentials.json; the login may be kept in the system keychain.',
    'zh-TW': 'Claude 主目錄沒有 .credentials.json，登入可能存在系統鑰匙圈。',
  },
  'no-field': {
    en: 'The Claude login file has no refreshTokenExpiresAt field.',
    'zh-TW': 'Claude 登入檔沒有 refreshTokenExpiresAt 欄位。',
  },
};

/** The workspace time of `at`, such as `2026-12-23 21:05 (Asia/Taipei)`. */
export function formatExpiry(at: number, timezone = 'UTC') {
  const text = new Intl.DateTimeFormat('sv-SE', {
    dateStyle: 'short',
    timeStyle: 'short',
    timeZone: timezone,
  }).format(at);
  return `${text} (${timezone})`;
}

/**
 * The doctor item for when the Claude login ends: ok with the date while more
 * than {@link expiryWarnDays} days remain, warn within them, fail once it has
 * ended, and warn with the reason when the end cannot be read. An API key
 * does not expire, so it gets no item.
 */
export async function loginExpiryCheck(
  {
    entryId,
    home,
    now = Date.now(),
    timezone,
    workspace,
  }: {
    entryId: string;
    home: string;
    now?: number;
    timezone?: string;
    workspace: string;
  },
  auth: { apiKey?: string; token?: string },
): Promise<CheckItem | undefined> {
  let expiry: ClaudeLoginExpiry;
  try {
    expiry = await claudeLoginExpiry(workspace, home, auth);
  } catch (error) {
    return {
      ...unknownItem({
        en: `The Claude login file could not be read: ${(error as Error).message}`,
        'zh-TW': `無法讀取 Claude 登入檔：${(error as Error).message}`,
      }),
      error,
    };
  }
  if (expiry.state === 'none') return;
  if (expiry.state === 'unknown')
    return unknownItem(unknownReasons[expiry.reason]);
  const at = formatExpiry(expiry.expiresAt, timezone);
  const command = setupCode(`/setup login ${entryId}`);
  if (expiry.expiresAt <= now)
    return {
      ...base,
      status: 'fail',
      detail: `The Claude login expired at ${at}.`,
      fix: { hint: `Log in again with ${command}.` },
      localized: {
        'zh-TW': {
          title: base.localized['zh-TW'].title,
          detail: `Claude 登入已在 ${at} 到期。`,
          hint: `請用 ${command} 重新登入。`,
        },
      },
    };
  const days = Math.floor((expiry.expiresAt - now) / day);
  const soon = expiry.expiresAt - now <= expiryWarnDays * day;
  return {
    ...base,
    status: soon ? 'warn' : 'ok',
    detail: `The Claude login lasts until ${at}, ${days} days from now.`,
    ...(soon && { fix: { hint: `Log in again with ${command} before then.` } }),
    localized: {
      'zh-TW': {
        title: base.localized['zh-TW'].title,
        detail: `Claude 登入到 ${at} 到期，還有 ${days} 天。`,
        ...(soon && { hint: `請在到期前用 ${command} 重新登入。` }),
      },
    },
  };
}

const base = {
  id: 'claude-login-expiry',
  title: 'Claude login expiry',
  localized: { 'zh-TW': { title: 'Claude 登入到期時間' } },
  // Not an agent capability: an ending login must not stop the agent starting.
  capabilities: [] as string[],
};

function unknownItem(reason: { en: string; 'zh-TW': string }): CheckItem {
  return {
    ...base,
    status: 'warn',
    detail: `Cannot confirm when the Claude login expires. ${reason.en}`,
    localized: {
      'zh-TW': {
        title: base.localized['zh-TW'].title,
        detail: `無法確認 Claude 登入到期時間。${reason['zh-TW']}`,
      },
    },
  };
}
