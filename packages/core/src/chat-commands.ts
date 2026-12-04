import type { Config } from '@tsugimori/config';

import { setupCode as c, plainSetupText } from '@tsugimori/plugin-sdk';

import { systemMessages } from './system-messages.ts';

const descriptions = {
  add: {
    en: 'Add an agent or platform ([--id <id>])',
    'zh-TW': '新增代理或平台（[--id <id>]）',
  },
  allowlist: {
    en: `Show allowlist status, or ${c('add')} or ${c('remove')} this chat`,
    'zh-TW': `查看允許清單狀態，或用 ${c('add')}、${c('remove')} 加入或移出此聊天室`,
  },
  ask: {
    en: 'Ask a one-off question without preloaded history (text or reply)',
    'zh-TW': '不預先載入對話紀錄，詢問單次問題（輸入訊息或回覆）',
  },
  btw: {
    en: 'Ask a side question about this conversation (text or reply)',
    'zh-TW': '詢問目前對話的延伸問題（輸入訊息或回覆）',
  },
  cancel: { en: 'Cancel guided setup', 'zh-TW': '取消引導設定' },
  compact: {
    en: 'Compact this chat’s context',
    'zh-TW': '壓縮目前對話的上下文',
  },
  context: {
    en: 'Show session context and token usage',
    'zh-TW': '查看工作階段的上下文與 token 用量',
  },
  fast: {
    en: 'Show or set fast mode (on, off, default)',
    'zh-TW': '查看或設定快速模式（on、off、default）',
  },
  help: { en: 'Show available commands', 'zh-TW': '查看可用指令' },
  incognito: {
    en: `Toggle incognito (on or off), or start a thread with ${c('/incognito')} <message>`,
    'zh-TW': `切換無痕模式（on 或 off），或用 ${c('/incognito')} <訊息> 開始無痕串`,
  },
  ingress: {
    en: 'Configure or check ingress',
    'zh-TW': '設定或檢查入口',
  },
  login: { en: 'Sign in to an agent or platform', 'zh-TW': '登入代理或平台' },
  memory: {
    en: 'Show or set background memory consolidation (on or off)',
    'zh-TW': '查看或設定背景記憶整理（on 或 off）',
  },
  model: {
    en: `Choose a provider and model (${c('default')} to reset)`,
    'zh-TW': `選擇供應商和模型（${c('default')} 還原）`,
  },
  new: {
    en: 'Start a new conversation',
    'zh-TW': '開始新對話',
  },
  operator: {
    en: 'Manage operator grants',
    'zh-TW': '管理代理操作權限',
  },
  pair: {
    en: `Get a new pairing code in DM (${c('/pair new')} <adapterId>)`,
    'zh-TW': `在私訊取得新配對碼（${c('/pair new')} <adapterId>）`,
  },
  parallel: {
    en: 'Show or set how many tasks run at once in this chat',
    'zh-TW': '查看或設定這個聊天室同時處理幾個任務',
  },
  preview: { en: 'Close a preview', 'zh-TW': '關閉預覽' },
  previews: { en: 'List open previews', 'zh-TW': '列出開啟中的預覽' },
  remove: {
    en: `Remove an instance (${c('/remove')} <platform|agent> <id>)`,
    'zh-TW': `移除實例（${c('/remove')} <platform|agent> <id>）`,
  },
  sandbox: {
    en: systemMessages('en').sandbox.command,
    'zh-TW': systemMessages('zh-TW').sandbox.command,
  },
  status: { en: 'Show status', 'zh-TW': '查看狀態' },
  sticker: {
    en: 'List, block or unblock sticker sets',
    'zh-TW': '查看、封鎖或解除封鎖貼圖集',
  },
  stop: {
    en: 'Stop this chat’s tasks, or reply to stop only the matching task',
    'zh-TW': '停止此聊天室的任務，或回覆訊息來停止對應的單一任務',
  },
  thinking: {
    en: `Show or set reasoning effort (${c('default')} to reset)`,
    'zh-TW': `查看或設定推理強度（${c('default')} 還原）`,
  },
  trigger: {
    en: 'Show or set group message triggers (always, mention, off)',
    'zh-TW': '查看或設定群組訊息觸發模式（always、mention、off）',
  },
  update: {
    en: 'Check for updates or set automatic updates (auto on or off)',
    'zh-TW': '檢查更新或設定自動更新（auto on 或 off）',
  },
};

export type Command = { args: string; name: keyof typeof descriptions };

export const commandScopes = {
  // Available to members of allowlisted chats without delegation.
  ask: 'member',
  btw: 'member',
  context: 'member',
  help: 'member',
  incognito: 'member',
  new: 'member',
  // Delegation applies to the conversation where the command is issued.
  compact: 'chat',
  fast: 'chat',
  memory: 'chat',
  model: 'chat',
  parallel: 'chat',
  stop: 'chat',
  thinking: 'chat',
  trigger: 'chat',
  // These commands can read or change adapter-wide or gateway-wide state.
  cancel: 'global',
  preview: 'global',
  previews: 'global',
  sandbox: 'global',
  status: 'global',
  // System grants cover these commands; see systemCommandItem.
  add: 'system',
  allowlist: 'system',
  ingress: 'system',
  login: 'system',
  pair: 'system',
  remove: 'system',
  sticker: 'system',
  update: 'system',
  // Grant management stays with the owner.
  operator: 'owner',
} as const satisfies Record<
  Command['name'],
  'chat' | 'global' | 'member' | 'owner' | 'system'
>;

export type SystemItem =
  | 'allowlist'
  | 'browser'
  | 'ingress'
  | 'setup'
  | 'sticker'
  | 'update'
  | 'update.auto'
  | 'workspace';

/** Returns the system grant item that authorizes a system-scope command. */
export function systemCommandItem(
  name: Command['name'],
  args: string,
): SystemItem | undefined {
  switch (name) {
    case 'add':
    case 'login':
    case 'pair':
    case 'remove':
      return 'setup';
    case 'allowlist':
    case 'ingress':
    case 'sticker':
      return name;
    case 'update':
      return /^auto(?:\s|$)/u.test(args) ? 'update.auto' : 'update';
  }
}

export function canRunCommand(
  name: Command['name'],
  owner: boolean,
  allowlisted: boolean,
) {
  return owner || (allowlisted && commandScopes[name] === 'member');
}

export function parseCommand(
  text: string,
  botUsername?: string,
): Command | 'other-bot' | undefined {
  const match = /^\/([a-z0-9_]+)(?:@([a-z0-9_]+))?(?:\s+([\s\S]*))?$/i.exec(
    text.trim(),
  );
  if (!match) return;
  const [, command, recipient, args] = match;
  if (!command) return;
  if (recipient) {
    if (!botUsername) return;
    if (recipient.toLowerCase() !== botUsername.toLowerCase())
      return 'other-bot';
  }
  const name = command.toLowerCase();
  if (Object.hasOwn(descriptions, name))
    return { name: name as Command['name'], args: args?.trim() ?? '' };
}

export function chatCommands(
  locale: Config['locale'],
  mode: 'help' | 'menu' = 'menu',
) {
  const describe = (name: Command['name']) => ({
    name,
    description:
      mode === 'help'
        ? descriptions[name][locale]
        : plainSetupText(descriptions[name][locale]),
  });
  const names = Object.keys(descriptions) as Command['name'][];
  return {
    member: names
      .filter((name) => commandScopes[name] === 'member' || name === 'memory')
      .map(describe),
    owner: names.map(describe),
    pair: [
      {
        name: 'pair',
        description:
          locale === 'zh-TW'
            ? '配對並成為機器人主人'
            : 'Pair with the bot as its owner',
      },
    ],
  };
}
