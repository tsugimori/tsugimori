import type { Config } from '@tsugimori/config';
import type {
  ChatRef,
  InboundMessage,
  OutboundMessage,
  PlatformAdapter,
} from '@tsugimori/plugin-sdk';
import type { Store } from '@tsugimori/storage';

import { setupCode as c, chatSetupText } from '@tsugimori/plugin-sdk';

import type { ChatChoices } from './chat-choices.ts';
import type { Operators, OperatorTarget } from './operators.ts';

import { supportsChoices } from './chat-choices.ts';
import {
  isOperatorItem,
  operatorGrantItems,
  parseOperatorItems,
} from './operators.ts';
import { reply } from './tasks.ts';

const usage = (target: string, items: string) =>
  [
    `${c('/operator chat add')} [--global] [<${target}|all>] <${items}…>`,
    `${c('/operator chat remove')} [--global] [<${target}|all>] [${items}…]`,
    `${c('/operator system add')} <${target}> <${items}…>`,
    `${c('/operator system remove')} <${target}> [${items}…]`,
    c('/operator list'),
  ].join('\n');

const messages = {
  en: {
    all: 'All chat members',
    unavailable:
      'This grant requires confirmation on a platform with choice buttons.',
    cancel: 'Cancel',
    cancelled: 'Cancelled. No grants were changed.',
    confirm: 'Confirm access',
    grant: (target: string, scope: string, items: string, guarded: string) =>
      `Confirm operator grant\nTarget: ${target}\nScope: ${scope}\nItems: ${items}\nRequires confirmation: ${guarded}`,
    invalidTarget: 'A valid target is required.',
    invalidUsername:
      'That username does not identify exactly one user in this chat.',
    invalidItems: 'Invalid grant items or scope options.',
    ineligible:
      'The owner and platform service accounts cannot receive grants.',
    invalidGlobal: `The ${c('all')} target applies only to this chat.`,
    scope: {
      chat: 'This chat',
      global: 'All chats',
      system: 'System (this platform)',
    },
    none: 'No grants.',
    missing: 'No matching grant in the selected scope.',
    saved: 'Operator grants saved.',
    targets: `Use a native user ID, @ followed by a numeric ID, a name mention, a name and ID copied from the list, @username unique in this chat, or ${c('all')} for this chat. You can also reply to a message and omit the target. System grants need a user.\nFor example, use ${c('/operator chat remove 9176769336')}.`,
    items: `Chat items: ${c('rules')} for chat rules and skills, ${c('approvals')} for other approval buttons, ${c('sandbox')} for sandbox network approval buttons, ${c('memory')} to view or edit other people’s memory, ${c('schedules')} for schedules, ${c('forgot')} to delete any of the chat’s records with ${c('/forgot')}, a delegable command, or ${c('*')} for all chat items.\nSystem items: ${c('update')}, ${c('update.auto')}, ${c('allowlist')}, ${c('sticker')}, ${c('ingress')}, ${c('workspace')}, ${c('browser')}, ${c('setup')}, or ${c('*')} for all system items.`,
    usage: usage('target', 'items'),
  },
  'zh-TW': {
    all: '此聊天室的所有成員',
    unavailable: '此授權需要在支援選擇按鈕的平台上確認。',
    cancel: '取消',
    cancelled: '已取消，授權沒有變更。',
    confirm: '確認開放',
    grant: (target: string, scope: string, items: string, guarded: string) =>
      `請確認代理操作授權\n對象：${target}\n範圍：${scope}\n項目：${items}\n需要確認：${guarded}`,
    invalidTarget: '請指定有效的授權對象。',
    invalidUsername: '這個使用者名稱在此聊天室找不到唯一對應的使用者。',
    invalidItems: '授權項目或範圍選項無效。',
    ineligible: '主人和平台服務帳號無法接受授權。',
    invalidGlobal: `${c('all')} 只能用於此聊天室的授權。`,
    scope: { chat: '此聊天室', global: '所有聊天室', system: '系統（此平台）' },
    none: '沒有授權。',
    missing: '指定範圍內沒有符合的授權。',
    saved: '已儲存代理操作權限。',
    targets: `可使用平台使用者 ID、@ 加數字 ID、姓名提及、從清單複製的姓名與 ID、在此聊天室有唯一對應的 @使用者名稱，或以 ${c('all')} 指定此聊天室的所有成員。也可以回覆訊息並省略對象。系統授權須指定使用者。\n例如可使用 ${c('/operator chat remove 9176769336')}。`,
    items: `聊天室項目：${c('rules')} 可編輯聊天室規則與技能，${c('approvals')} 可使用其他核准按鈕，${c('sandbox')} 可核准或拒絕沙箱網路請求，${c('memory')} 可查看或編輯他人的記憶，${c('schedules')} 可管理排程，${c('forgot')} 可用 ${c('/forgot')} 刪除聊天室的任何紀錄。也可指定可授權的指令，或用 ${c('*')} 指定所有聊天室項目。\n系統項目：${c('update')}、${c('update.auto')}、${c('allowlist')}、${c('sticker')}、${c('ingress')}、${c('workspace')}、${c('browser')}、${c('setup')}，或用 ${c('*')} 指定所有系統項目。`,
    usage: usage('對象', '項目'),
  },
};

/** The standing grant record subject of an /operator grant target. */
export function operatorSubject(target: OperatorTarget, system = false) {
  return (system ? 'system:' : '') + ('chat' in target ? 'chat' : target.user);
}

interface Dependencies {
  authorized(): boolean;
  beforeChange(): void;
  /** Runs after a change, with the chat of a chat grant; global and system grants have none. */
  changed(scope: ChatRef | undefined): void;
  choices: ChatChoices;
  deliver(message: OutboundMessage): Promise<{ messageId: string }>;
  locale: Config['locale'];
  operators: Operators;
  store: Pick<
    Store,
    | 'getChatUserIdByUsername'
    | 'getUserDisplay'
    | 'recordStandingGrant'
    | 'removeStandingGrantRecords'
  >;
  workdir(): Promise<string>;
  workspace: string;
}

/** Forgets who added an /operator grant once no grant for its target remains. */
export function forgetOperatorGrant(
  deps: {
    operators: Pick<Operators, 'list'>;
    store: Pick<Store, 'removeStandingGrantRecords'>;
  },
  scope: ChatRef | undefined,
  target: OperatorTarget,
  system: boolean,
) {
  const subject = operatorSubject(target, system);
  const remains = deps.operators
    .list(scope)
    .some(
      (grant) =>
        Boolean(grant.system) === system &&
        operatorSubject(
          'chat' in grant ? { chat: true } : { user: grant.user },
          system,
        ) === subject,
    );
  if (!remains)
    deps.store.removeStandingGrantRecords('operator', scope ?? null, subject);
}

export async function operatorCommand(
  deps: Dependencies,
  adapter: PlatformAdapter,
  chat: ChatRef,
  message: InboundMessage,
  raw: InboundMessage,
  args: string,
) {
  const m = messages[deps.locale];
  const send = (text: string) =>
    deps.deliver({ ...reply(message, ''), ...chatSetupText(text) });
  const targetLabel = (userId?: string) => {
    if (userId === undefined) return m.all;
    const name = (
      deps.store.getUserDisplay({ adapterId: chat.adapterId, userId }) ??
      (userId === adapter.botIdentity?.id
        ? adapter.botIdentity.displayName
        : undefined)
    )
      ?.replace(/[\s\p{Cc}]+/gu, ' ')
      .trim();
    return name ? `${name} (${userId})` : userId;
  };
  const [kind, action = '', ...tokens] = args.split(/\s+/u);
  if (kind === 'list' && !args.slice(kind.length).trim()) {
    const { local, global, system } = deps.operators.forChat(chat);
    const list = (grants: typeof local) =>
      grants
        .map(
          ({ userId, items }) => `${targetLabel(userId)} · ${items.join(' ')}`,
        )
        .join('\n') || m.none;
    await deps.deliver({
      ...reply(
        message,
        `${m.scope.chat}\n${list(local)}\n\n${m.scope.global}\n${list(global)}\n\n${m.scope.system}\n${list(system)}`,
      ),
      parseTextMentions: false,
    });
    return;
  }
  if (
    (kind !== 'chat' && kind !== 'system') ||
    (action !== 'add' && action !== 'remove')
  ) {
    await send(`${m.usage}\n\n${m.targets}\n\n${m.items}`);
    return;
  }
  const system = kind === 'system';
  // Entity offsets are UTF-16 indices into the full inbound text. Locate the
  // target there before tokenizing so spaces inside a mention stay intact.
  const prefix = /^\s*\S+\s+(?:chat|system)\s+(?:add|remove)\s+/u.exec(
    raw.text,
  )?.[0];
  const mention = prefix
    ? raw.userMentions?.find(({ offset, length }) => {
        const end = offset + length;
        return (
          offset >= prefix.length &&
          /^(?:--global\s+)?$/u.test(raw.text.slice(prefix.length, offset)) &&
          length > 0 &&
          end <= raw.text.length &&
          (end === raw.text.length || /\s/u.test(raw.text[end]!))
        );
      })
    : undefined;
  const argumentsText = args.replace(/^\S+\s+\S+/u, '').trim();
  const label = mention
    ? undefined
    : /^(--global\s+)?.+ \(([^@\s\p{Cc}]+)\)(?=\s|$)/u.exec(argumentsText);
  const operands =
    prefix && mention
      ? [
          ...(mention.offset === prefix.length ? [] : ['--global']),
          ...(raw.text.slice(mention.offset + mention.length).match(/\S+/gu) ??
            []),
        ]
      : label
        ? [
            ...(label[1] ? ['--global'] : []),
            ...(argumentsText.slice(label[0].length).match(/\S+/gu) ?? []),
          ]
        : tokens;
  const global = system || operands.includes('--global');
  const scope = global ? undefined : chat;
  const itemsAndTarget = operands.filter((token) => token !== '--global');
  const firstOperand = itemsAndTarget[0];
  const repliedTo =
    !firstOperand || isOperatorItem(firstOperand, system)
      ? (message.replyTo?.sender ?? raw.replyTo?.sender)
      : undefined;
  const first =
    mention || label || repliedTo ? undefined : itemsAndTarget.shift();
  const numeric = first?.match(/^@(\d+)$/u)?.[1];
  const username = !numeric && first?.match(/^@([a-z\d_]+)$/iu)?.[1];
  let userId =
    mention?.userId ?? label?.[2] ?? repliedTo?.id ?? numeric ?? first;
  if (username) userId = deps.store.getChatUserIdByUsername(chat, username);
  const ineligible =
    userId !== undefined && !deps.operators.eligible(chat, userId);
  const target: OperatorTarget | undefined =
    first === 'all'
      ? scope
        ? { chat: true }
        : undefined
      : userId &&
          !userId.startsWith(deps.operators.userKey(chat.adapterId, '')) &&
          !/^[^:]*%[\da-f]{2}[^:]*:/iu.test(userId) &&
          (
            deps.operators.platformUsers(chat.adapterId)?.userIdPattern ??
            /^[^@\s\p{Cc}]+$/u
          ).test(userId) &&
          !ineligible
        ? { user: deps.operators.userKey(chat.adapterId, userId) }
        : undefined;
  if (!target) {
    let reason = m.invalidTarget;
    if (username && !userId) reason = m.invalidUsername;
    else if (first === 'all') reason = m.invalidGlobal;
    else if (ineligible) reason = m.ineligible;
    await send(`${reason}\n${m.targets}`);
    return;
  }
  let items: ReturnType<typeof parseOperatorItems> | undefined;
  try {
    const flags = operands.filter((token) => token === '--global').length;
    // System grants always apply to the whole platform.
    if (flags > (system ? 0 : 1)) throw new Error('Invalid scope option');
    // A pasted row includes the granted items and any wildcard exclusions.
    if (action === 'remove' && itemsAndTarget[0] === '·')
      items = parseOperatorItems(itemsAndTarget.slice(1), system).filter(
        (item) => !item.startsWith('-'),
      );
    else if (action === 'add' || itemsAndTarget.length)
      items = parseOperatorItems(itemsAndTarget, system);
    if (action === 'remove' && items?.some((item) => item.startsWith('-')))
      throw new Error('Expected permissions to remove');
  } catch {
    await send(`${m.invalidItems}\n${m.items}`);
    return;
  }
  const authorized = () =>
    deps.authorized() &&
    ('chat' in target ||
      Boolean(userId && deps.operators.eligible(chat, userId)));
  const change = async () => {
    const directory = scope ? await deps.workdir() : deps.workspace;
    const result = await deps.operators.change(
      scope,
      directory,
      target,
      items,
      action === 'add',
      authorized,
      deps.beforeChange,
      system,
    );
    if (result === 'changed') {
      if (action === 'add')
        deps.store.recordStandingGrant({
          kind: 'operator',
          scope: scope ?? null,
          subject: operatorSubject(target, system),
          grantedBy: { adapterId: chat.adapterId, userId: message.userId },
          grantedAt: Date.now(),
        });
      else forgetOperatorGrant(deps, scope, target, system);
      deps.changed(scope);
    }
    return result;
  };
  const { expanded, guarded } = operatorGrantItems(
    target,
    action === 'add' ? items : undefined,
    system,
  );
  if (!guarded.length) {
    const result = await change();
    if (result) await send(result === 'changed' ? m.saved : m.missing);
    return;
  }
  if (
    !supportsChoices(adapter) ||
    (adapter.capabilities.maxInlineButtons ?? Infinity) < 2
  ) {
    await send(m.unavailable);
    return;
  }
  const text = m.grant(
    targetLabel('chat' in target ? undefined : userId),
    system ? m.scope.system : global ? m.scope.global : m.scope.chat,
    expanded.join(', '),
    guarded.join(', '),
  );
  await deps.choices.send(
    adapter,
    { ...reply(message, text), parseTextMentions: false },
    message.userId,
    [
      { label: m.confirm, value: 'confirm' },
      { label: m.cancel, value: 'cancel' },
    ],
    async ({ value }, finish) => {
      if (value === 'cancel') await finish(m.cancelled);
      else if ((await change()) === 'changed') await finish(m.saved);
    },
    { canChoose: authorized, deliver: deps.deliver, expires: true },
  );
}
