import type { CheckItem } from '@tsugimori/plugin-sdk';

import { linkPart } from '@tsugimori/plugin-sdk';

/** The Developer Portal's application list; the bot's own page needs its application ID. */
const portal = 'https://discord.com/developers/applications';

/** Text the plugin shows to people, in every workspace locale. */
export const discordMessages = {
  en: {
    setup: {
      token: `Enter the Discord bot token from the Bot page of your application in the Discord Developer Portal: open ${linkPart(portal)}, choose your application, then open Bot.`,
      invalidToken: 'Enter a valid Discord bot token.',
      rejectedToken:
        'Discord did not accept the bot token. Check the token and try again.',
      unavailable:
        'Discord could not be reached to check the bot token. Try again later.',
      owner:
        'Enter the owner’s Discord user ID: turn on Developer Mode under User Settings → Advanced, then right-click your name and choose Copy User ID.',
      invalidOwner: 'A Discord user ID is a number of 17 to 20 digits.',
      inviteFailed:
        'Discord did not return the application ID, so the invite link cannot be built. Check the bot token and run setup again.',
      invite:
        'Open this link to add the bot to your server. It asks for View Channels, Send Messages, Send Messages in Threads, Read Message History, Add Reactions, Attach Files and Embed Links:',
    },
    checks: {
      tokenTitle: 'Discord bot token',
      tokenOk: 'Discord accepted the bot token.',
      tokenMissing:
        'Run guided setup or set the process environment variable named by tokenEnv.',
      tokenRejected: 'Discord rejected the bot token.',
      tokenFix: `In the Discord Developer Portal (${portal}), open your application, go to the Bot page, choose Reset Token, and run guided setup again with the new token.`,
      unavailableTitle: 'Discord connection',
      unavailable: 'Discord is unavailable. The /users/@me request failed.',
      intentsTitle: 'Discord Message Content Intent',
      intentsRejected:
        'Discord refused the gateway intents the bot needs, including Message Content.',
      intentsFix: `In the Discord Developer Portal (${portal}), open your application, go to the Bot page, and under Privileged Gateway Intents turn on Message Content Intent, then save the change.`,
      gatewayTitle: 'Discord gateway',
      gatewayClosed: (code: number) =>
        `Discord closed the gateway connection with code ${code} and does not accept it again.`,
      gatewayFix: `Check the bot in the Discord Developer Portal (${portal}) and the gateway logs, then restart the platform.`,
    },
  },
  'zh-TW': {
    setup: {
      token: `請輸入 Discord 機器人權杖，可在 Discord Developer Portal 中應用程式的 Bot 頁面取得：開啟 ${linkPart(portal)}，選擇你的應用程式後進入 Bot。`,
      invalidToken: '請輸入有效的 Discord 機器人權杖。',
      rejectedToken: 'Discord 未接受此機器人權杖。請確認權杖後重試。',
      unavailable: '目前無法連線到 Discord 檢查機器人權杖。請稍後再試。',
      owner:
        '請輸入主人的 Discord 使用者 ID：在「使用者設定 → 進階」開啟開發者模式，然後在自己的名稱上按右鍵並選擇「複製使用者 ID」。',
      invalidOwner: 'Discord 使用者 ID 是 17 到 20 位數字。',
      inviteFailed:
        'Discord 未回傳應用程式 ID，無法產生邀請連結。請確認機器人權杖後重新執行設定。',
      invite:
        '請開啟此連結將機器人加入你的伺服器。它會要求檢視頻道、傳送訊息、在討論串中傳送訊息、讀取訊息歷史、新增反應、附加檔案與嵌入連結權限：',
    },
    checks: {
      tokenTitle: 'Discord 機器人權杖',
      tokenOk: 'Discord 已接受機器人權杖。',
      tokenMissing: '請執行引導設定或設定 tokenEnv 指定的程序環境變數。',
      tokenRejected: 'Discord 拒絕了機器人權杖。',
      tokenFix: `請在 Discord Developer Portal（${portal}）開啟你的應用程式，進入 Bot 頁面並選擇 Reset Token，再用新權杖重新執行引導設定。`,
      unavailableTitle: 'Discord 連線',
      unavailable: 'Discord 目前無法使用，/users/@me 請求失敗。',
      intentsTitle: 'Discord 訊息內容權限（Message Content Intent）',
      intentsRejected:
        'Discord 拒絕了機器人需要的 Gateway Intents，其中包括 Message Content。',
      intentsFix: `請在 Discord Developer Portal（${portal}）開啟你的應用程式，進入 Bot 頁面，在 Privileged Gateway Intents 下開啟 Message Content Intent 並儲存。`,
      gatewayTitle: 'Discord Gateway',
      gatewayClosed: (code: number) =>
        `Discord 以代碼 ${code} 關閉了 Gateway 連線，且不會再接受相同的連線。`,
      gatewayFix: `請在 Discord Developer Portal（${portal}）檢查機器人並查看 Gateway 記錄，然後重新啟動此平台。`,
    },
  },
} as const;

const en = discordMessages.en.checks;
const zh = discordMessages['zh-TW'].checks;

function failure(
  id: string,
  title: [string, string],
  detail: [string, string],
  hint?: [string, string],
): CheckItem {
  return {
    id,
    title: title[0],
    status: 'fail',
    capabilities: ['platform'],
    detail: detail[0],
    ...(hint && { fix: { hint: hint[0] } }),
    localized: {
      'zh-TW': {
        title: title[1],
        detail: detail[1],
        ...(hint && { hint: hint[1] }),
      },
    },
  };
}

export const tokenCheckId = 'discord-token';

/** Discord refused the bot token: a 401 answer or gateway close code 4004. */
export const tokenFailure = failure(
  tokenCheckId,
  [en.tokenTitle, zh.tokenTitle],
  [en.tokenRejected, zh.tokenRejected],
  [en.tokenFix, zh.tokenFix],
);

/** Gateway close code 4013 or 4014: Message Content Intent is not enabled. */
export const intentsFailure = failure(
  'discord-intents',
  [en.intentsTitle, zh.intentsTitle],
  [en.intentsRejected, zh.intentsRejected],
  [en.intentsFix, zh.intentsFix],
);

export function closeFailure(code: number): CheckItem {
  if (code === 4004) return tokenFailure;
  if (code === 4013 || code === 4014) return intentsFailure;
  return failure(
    'discord-gateway',
    [en.gatewayTitle, zh.gatewayTitle],
    [en.gatewayClosed(code), zh.gatewayClosed(code)],
    [en.gatewayFix, zh.gatewayFix],
  );
}

export const tokenMissing = failure(
  tokenCheckId,
  [en.tokenTitle, zh.tokenTitle],
  [en.tokenMissing, zh.tokenMissing],
);

export const unavailable = failure(
  'discord-connection',
  [en.unavailableTitle, zh.unavailableTitle],
  [en.unavailable, zh.unavailable],
);

export const tokenOk: CheckItem = {
  id: tokenCheckId,
  title: en.tokenTitle,
  status: 'ok',
  capabilities: ['platform'],
  detail: en.tokenOk,
  localized: { 'zh-TW': { title: zh.tokenTitle, detail: zh.tokenOk } },
};
