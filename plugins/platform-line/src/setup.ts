import type {
  CheckContext,
  CheckItem,
  PluginInstanceConfig,
  SetupCompletion,
  SetupStep,
} from '@tsugimori/plugin-sdk';

import {
  credentialKey,
  linkPart,
  setupCode,
  SetupError,
  untilAborted,
  yesNoChoices,
} from '@tsugimori/plugin-sdk';

import type { LineAdapter } from './index.ts';

import { LineApi } from './api.ts';
import { webhookPath } from './webhook.ts';

const envPattern = '^[A-Za-z_][A-Za-z0-9_]*$';
export const defaultSecretEnv = 'LINE_CHANNEL_SECRET';
const lineConsole = 'https://developers.line.biz/console/';

export const defaultTokenEnv = 'LINE_CHANNEL_ACCESS_TOKEN';
export const defaultReplyTokenTtlMs = 50_000;

export const linePushModes = ['auto', 'ask', 'never'] as const;

/** What the adapter does when a reply is not possible. */
export function linePushMode(
  entry: PluginInstanceConfig,
): (typeof linePushModes)[number] {
  const mode = 'push' in entry ? entry.push : undefined;
  return linePushModes.find((item) => item === mode) ?? 'auto';
}

const optionProperties = {
  push: { type: 'string', enum: linePushModes, default: 'auto' },
  replyTokenTtlMs: {
    type: 'integer',
    minimum: 1,
    maximum: 60_000,
    default: defaultReplyTokenTtlMs,
  },
  secretEnv: { type: 'string', pattern: envPattern, default: defaultSecretEnv },
  tokenEnv: { type: 'string', pattern: envPattern, default: defaultTokenEnv },
};

export const lineConfigSchema = {
  type: 'object',
  properties: optionProperties,
};

export function lineCredentials(entry: PluginInstanceConfig) {
  const secretEnv = 'secretEnv' in entry ? entry.secretEnv : undefined;
  const tokenEnv = 'tokenEnv' in entry ? entry.tokenEnv : undefined;
  return [
    typeof secretEnv === 'string' ? secretEnv : defaultSecretEnv,
    typeof tokenEnv === 'string' ? tokenEnv : defaultTokenEnv,
  ] as const;
}

const identity = {
  id: 'line-token',
  title: 'LINE channel access token',
  capabilities: ['platform'],
};

export const lineIdentityFailure: CheckItem = {
  ...identity,
  status: 'fail',
  detail:
    'LINE bot info failed. Check the channel access token and LINE connectivity.',
  localized: {
    'zh-TW': {
      title: 'LINE 頻道存取權杖',
      hint: '請檢查頻道存取權杖以及與 LINE 的連線。',
    },
  },
};

const tokenSyntax = /^[\x21-\x7E]+$/;
export function validToken(token: string | undefined): token is string {
  return !!token && tokenSyntax.test(token);
}

const listenItem = {
  id: 'line-listen',
  title: 'LINE webhook listener',
  capabilities: ['platform'],
};

export function lineListenFailure(error: unknown): CheckItem {
  const busy = recordCode(error) === 'EADDRINUSE';
  return {
    ...listenItem,
    status: 'fail',
    detail: busy
      ? 'LINE webhook listen address is already in use. Choose another loopback port.'
      : 'LINE could not bind the webhook listener. Check the loopback address and port.',
    localized: {
      'zh-TW': {
        title: 'LINE Webhook 監聽位址',
        hint: busy
          ? '連接埠已被使用，請選擇其他本機連接埠。'
          : '請檢查本機監聽位址和連接埠。',
      },
    },
  };
}

function recordCode(error: unknown) {
  return error instanceof Error && 'code' in error ? error.code : undefined;
}

export async function lineChecks(ctx: CheckContext): Promise<CheckItem[]> {
  const [secretEnv, tokenEnv] = lineCredentials(ctx.entry);
  const token = ctx.credential(tokenEnv);
  const items: CheckItem[] = [];
  if (!ctx.credential(secretEnv)?.trim()) {
    items.push({
      id: 'line-secret',
      title: 'LINE channel secret',
      capabilities: ['platform'],
      status: 'fail',
      detail:
        'Run guided setup or set the process environment variable named by secretEnv.',
      localized: {
        'zh-TW': {
          title: 'LINE 頻道密鑰',
          hint: '請執行引導設定或設定 secretEnv 指定的程序環境變數。',
        },
      },
    });
  }
  let tokenAccepted = false;
  const api = validToken(token) ? new LineApi(ctx.fetch, token) : undefined;
  if (!api) {
    items.push(lineIdentityFailure);
  } else if (!ctx.startup) {
    try {
      await api.identity(AbortSignal.timeout(8000));
      tokenAccepted = true;
      items.push({
        ...identity,
        status: 'ok',
        detail: 'LINE accepted the channel access token.',
        localized: {
          'zh-TW': {
            title: 'LINE 頻道存取權杖',
            detail: 'LINE 已接受頻道存取權杖。',
          },
        },
      });
    } catch (error) {
      ctx.logError?.('line.identity_check_failed', error);
      items.push(lineIdentityFailure);
    }
  }
  const ingress = ctx.webhookIngress?.status();
  // The gateway probes its ingress right after startup checks and reports its
  // own failures; skip this item until that first probe settles.
  if (ctx.startup && ingress?.state === 'checking') return items;
  const path = webhookPath(ctx.entry.id);
  const url =
    ingress?.state === 'ok' && ingress.baseUrl
      ? ingress.baseUrl + path
      : undefined;
  let status: CheckItem['status'] = 'fail';
  let reason = ingress?.reason;
  let message:
    'ingress' | 'missing' | 'mismatch' | 'unknown' | 'matched' | 'disabled' =
    'ingress';
  if (url) {
    status = 'warn';
    message = 'unknown';
    if (api && tokenAccepted) {
      try {
        const endpoint = await api.webhookEndpoint(AbortSignal.timeout(8000));
        if (!endpoint?.endpoint) message = 'missing';
        else if (endpoint.endpoint !== url) message = 'mismatch';
        else if (endpoint.active === false) message = 'disabled';
        else {
          status = 'ok';
          message = 'matched';
        }
      } catch (error) {
        // Keep the endpoint check at warn when LINE cannot report its settings.
        ctx.logError?.('line.webhook_endpoint_check_failed', error);
      }
    }
    if (ctx.startup) return items;
    reason = undefined;
  }
  const en = reason ?? messages.en[message];
  const zh = reason ?? messages['zh-TW'][message];
  items.push({
    id: 'line-webhook',
    capabilities: ['webhook'],
    title: 'LINE webhook endpoint',
    status,
    detail: en,
    localized: {
      'zh-TW': { title: 'LINE Webhook 網址', detail: zh, hint: zh },
    },
  });
  return items;
}

const messages = {
  en: {
    secret: `Enter the LINE channel secret, shown on the channel’s Basic settings tab in the LINE Developers Console: ${linkPart(lineConsole)}`,
    invalidSecret: 'Enter a LINE channel secret.',
    token: `Enter the long-lived LINE channel access token, issued on the channel’s Messaging API tab in the LINE Developers Console: ${linkPart(lineConsole)}`,
    invalidToken: 'Enter a valid LINE channel access token.',
    rejectedToken:
      'LINE bot info failed. Check the channel access token and try again.',
    confirm: (name: string) =>
      `LINE identified the bot as ${name}. Type yes to confirm or no to decline.`,
    unconfirmed: 'LINE bot identity was not confirmed.',
    ingress: 'Gateway webhook ingress is unavailable.',
    missing: 'LINE has no configured webhook endpoint.',
    mismatch: `The webhook endpoint configured in LINE differs. The running LINE platform sets it again on the next ingress check, or restart the LINE platform to set it now. The gateway log records each change as ${setupCode('line.webhook_endpoint_updated')} and each failure as ${setupCode('line.webhook_endpoint_failed')}.`,
    unknown: 'Could not read the configured webhook endpoint from LINE.',
    matched: 'The webhook endpoint configured in LINE matches.',
    disabled: 'The endpoint matches, but “Use webhook” is disabled in LINE.',
    replaced: (previous: string) =>
      `Replaced the earlier endpoint: ${linkPart(previous)}`,
    saveFailed: 'LINE could not save the webhook endpoint.',
    testFailed: 'The LINE webhook test failed.',
    passed: (url: string) =>
      `Connected. Webhook URL: ${linkPart(url)} (LINE test passed).`,
    reminder: `Enable “Use webhook” on the channel’s Messaging API tab in the LINE Developers Console: ${linkPart(lineConsole)}`,
    saved: (reason: string) =>
      `Saved, but the webhook is disconnected and cannot receive LINE messages: ${reason} Fix the issue, then run ${setupCode('/ingress check')} or verify the URL in the LINE Developers Console: ${linkPart(lineConsole)}`,
    push: `Replies use LINE's free reply token. When a reply is not possible, for example after the token expires, LINE needs a push, which counts against the messaging quota. Choose ${setupCode('auto')} to push, ${setupCode('ask')} to push only after you approve each one, or ${setupCode('never')} to drop the message and log it.`,
    invalidPush: `Enter ${setupCode('auto')}, ${setupCode('ask')}, or ${setupCode('never')}.`,
    pushModes: {
      auto: 'auto: push',
      ask: 'ask: ask me first',
      never: 'never: do not push',
    },
  },
  'zh-TW': {
    secret: `請輸入 LINE 頻道密鑰，可在 LINE Developers Console 中頻道的 Basic settings 分頁找到：${linkPart(lineConsole)}`,
    invalidSecret: '請提供 LINE 頻道密鑰。',
    token: `請輸入 LINE 頻道的長效存取權杖，可在 LINE Developers Console 中頻道的 Messaging API 分頁發行：${linkPart(lineConsole)}`,
    invalidToken: '請輸入有效的 LINE 頻道存取權杖。',
    rejectedToken: '無法取得 LINE 機器人資訊。請檢查頻道存取權杖後重試。',
    confirm: (name: string) =>
      `LINE 機器人名稱為 ${name}。請輸入 yes 確認或 no 拒絕。`,
    unconfirmed: '尚未確認 LINE 機器人身分。',
    ingress: '閘道器的 Webhook 尚未就緒。',
    missing: 'LINE 尚未設定 Webhook 網址。',
    mismatch: `LINE 已設定的 Webhook 網址不同。執行中的 LINE 平台會在下次 ingress 檢查時重新設定，也可以重新啟動 LINE 平台立即設定。閘道記錄以 ${setupCode('line.webhook_endpoint_updated')} 記錄每次變更，以 ${setupCode('line.webhook_endpoint_failed')} 記錄失敗。`,
    unknown: '無法從 LINE 讀取已設定的 Webhook 網址。',
    matched: 'LINE 已設定的 Webhook 網址相符。',
    disabled: 'Webhook 網址相符，但 LINE 尚未啟用「Use webhook」。',
    replaced: (previous: string) => `已取代原本的網址：${linkPart(previous)}`,
    saveFailed: 'LINE 無法儲存 Webhook 網址。',
    testFailed: 'LINE Webhook 測試未通過。',
    passed: (url: string) =>
      `已接上。Webhook 網址：${linkPart(url)} （LINE 測試通過）`,
    reminder: `請在 LINE Developers Console 中頻道的 Messaging API 分頁啟用「Use webhook」：${linkPart(lineConsole)}`,
    saved: (reason: string) =>
      `已儲存，但 webhook 還沒接通，現在收不到 LINE 訊息：${reason}修好後執行 ${setupCode('/ingress check')}，或在 LINE Developers Console 驗證網址：${linkPart(lineConsole)}`,
    push: `回覆會使用 LINE 免費的回覆權杖。無法回覆時（例如權杖已過期），LINE 需要改用推播，推播會計入訊息額度。選 ${setupCode('auto')} 直接推播，選 ${setupCode('ask')} 每次推播前先經你核准，選 ${setupCode('never')} 不推播，捨棄訊息並記錄在日誌。`,
    invalidPush: `請輸入 ${setupCode('auto')}、${setupCode('ask')} 或 ${setupCode('never')}。`,
    pushModes: {
      auto: 'auto：直接推播',
      ask: 'ask：先問我',
      never: 'never：不推播',
    },
  },
};

export const lineSetup: SetupStep[] = [
  {
    id: 'credentials',
    supportsDelegatedLogin: true,
    title: 'Verify LINE channel credentials',
    localized: { 'zh-TW': '驗證 LINE 頻道憑證' },
    asks: [
      {
        text: 'Channel secret',
        localized: { 'zh-TW': '頻道密鑰' },
        secret: true,
      },
      {
        text: 'Long-lived access token',
        localized: { 'zh-TW': '長效存取權杖' },
        secret: true,
      },
      {
        text: 'Confirm the bot name (yes/no)',
        localized: { 'zh-TW': '確認機器人名稱（yes/no）' },
      },
    ],
    saves: {
      text: 'saves the channel secret and access token in the instance’s private home after you confirm the bot name',
      localized: {
        'zh-TW':
          '在你確認機器人名稱後將頻道密鑰與存取權杖儲存至執行個體的私有目錄',
      },
    },
    async run(ctx) {
      const m = messages[ctx.locale ?? 'en'];
      const secret = (
        await ctx.prompt({ text: m.secret, secret: true })
      ).trim();
      if (!secret || /[\r\n]/.test(secret))
        throw new SetupError(m.invalidSecret);
      const token = (await ctx.prompt({ text: m.token, secret: true })).trim();
      if (!validToken(token)) throw new SetupError(m.invalidToken);
      let bot;
      try {
        bot = await new LineApi(ctx.fetch, token).identity(
          AbortSignal.any([ctx.signal, AbortSignal.timeout(8000)]),
        );
      } catch {
        ctx.signal.throwIfAborted();
        throw new SetupError(m.rejectedToken);
      }
      const name = bot.displayName.replace(/[\r\n\u2028\u2029]+/gu, ' ');
      if (!ctx.delegated) {
        const answer = await ctx.prompt({
          choices: yesNoChoices,
          text: m.confirm(name),
        });
        if (answer.trim().toLowerCase() !== 'yes')
          throw new SetupError(m.unconfirmed);
      }
      const secretEnv = credentialKey(defaultSecretEnv, ctx.entry.id);
      const tokenEnv = credentialKey(defaultTokenEnv, ctx.entry.id);
      ctx.writeCredential(secretEnv, secret);
      ctx.writeCredential(tokenEnv, token);
      ctx.writeConfig({ entry: { secretEnv, tokenEnv } });
    },
  },
  {
    id: 'push',
    supportsDelegatedLogin: true,
    title: 'Choose whether to push when a reply is not possible',
    localized: { 'zh-TW': '選擇無法回覆時是否改用推播' },
    asks: [
      {
        text: 'Push mode (auto/ask/never)',
        localized: { 'zh-TW': '推播模式（auto/ask/never）' },
      },
    ],
    saves: {
      text: `saves ${setupCode('push')} in the instance options`,
      localized: { 'zh-TW': `將 ${setupCode('push')} 儲存至執行個體選項` },
    },
    async run(ctx) {
      const m = messages[ctx.locale ?? 'en'];
      const answer = (
        await ctx.prompt({
          choices: linePushModes.map((value) => ({
            value,
            label: messages.en.pushModes[value],
            localized: { 'zh-TW': messages['zh-TW'].pushModes[value] },
          })),
          text: m.push,
        })
      )
        .trim()
        .toLowerCase();
      const push = linePushModes.find((mode) => mode === answer);
      if (!push) throw new SetupError(m.invalidPush);
      ctx.writeConfig({ entry: { push } });
    },
  },
];

export const lineCompletion: SetupCompletion = {
  title: 'Set the webhook endpoint in LINE after saving',
  localized: { 'zh-TW': '儲存設定後在 LINE 設定 Webhook 網址' },
  asks: [],
  async run(ctx) {
    const m = messages[ctx.locale ?? 'en'];
    const ingress = ctx.webhookIngress;
    const url = ingress?.url(webhookPath(ctx.entry.id));
    if (!url) return m.saved(ingress?.status().reason ?? m.ingress);
    const token = ctx.credential(lineCredentials(ctx.entry)[1]);
    if (!validToken(token)) return m.saved(m.unknown);
    const api = new LineApi(ctx.fetch, token);
    const signal = () =>
      AbortSignal.any([ctx.signal, AbortSignal.timeout(8000)]);
    // The started adapter sets the endpoint too; wait for it and keep what it replaced.
    const adapter = ctx.adapter as
      Partial<Pick<LineAdapter, 'webhookEndpointSettled'>> | undefined;
    const replaced = await untilAborted(ctx.signal, async () =>
      adapter?.webhookEndpointSettled?.(),
    );
    let current;
    try {
      current = await api.webhookEndpoint(signal());
    } catch (error) {
      ctx.signal.throwIfAborted();
      ctx.logError?.('line.webhook_endpoint_failed', error);
      return m.saved(m.unknown);
    }
    if (current?.endpoint !== url) {
      try {
        await api.setWebhookEndpoint(url, signal());
      } catch (error) {
        ctx.signal.throwIfAborted();
        ctx.logError?.('line.webhook_endpoint_failed', error);
        return m.saved(m.saveFailed);
      }
    }
    try {
      if (!(await api.testWebhookEndpoint(url, signal())))
        return m.saved(m.testFailed);
    } catch (error) {
      ctx.signal.throwIfAborted();
      ctx.logError?.('line.webhook_test_failed', error);
      return m.saved(m.testFailed);
    }
    const previous =
      current?.endpoint && current.endpoint !== url
        ? current.endpoint
        : replaced !== url
          ? replaced
          : undefined;
    return [
      m.passed(url),
      previous ? m.replaced(previous) : undefined,
      current?.active === true ? undefined : m.reminder,
    ]
      .filter(Boolean)
      .join('\n');
  },
};
