import type { Config } from '@tsugimori/config';
import type {
  ChatRef,
  InboundMessage,
  PlatformAdapter,
} from '@tsugimori/plugin-sdk';

import type { ChatChoices } from './chat-choices.ts';
import type { Operators, OperatorTarget } from './operators.ts';

import { supportsChoices } from './chat-choices.ts';
import { guardedOperatorItems, parseOperatorItems } from './operators.ts';
import { reply } from './tasks.ts';

const messages = {
  en: {
    all: 'All chat members',
    unavailable:
      'This grant requires confirmation on a platform with choice buttons.',
    confirm: 'Confirm access',
    guard: (items: string) => `Confirm granting access to ${items}.`,
    invalid: 'Invalid target or grant items.',
    list: (chat: string, global: string) =>
      `This chat\n${chat}\n\nAll chats\n${global}`,
    none: 'No grants.',
    saved: 'Operator grants saved.',
    usage:
      '/operator add [--global] <user ID|all> <items…>\n/operator remove [--global] <user ID|all> [items…]\n/operator list',
  },
  'zh-TW': {
    all: '此聊天室的所有成員',
    unavailable: '此授權需要在支援選擇按鈕的平台上確認。',
    confirm: '確認開放',
    guard: (items: string) => `請確認開放以下權限：${items}。`,
    invalid: '授權對象或項目無效。',
    list: (chat: string, global: string) =>
      `此聊天室\n${chat}\n\n所有聊天室\n${global}`,
    none: '沒有授權。',
    saved: '已儲存代理操作權限。',
    usage:
      '/operator add [--global] <使用者 ID|all> <項目…>\n/operator remove [--global] <使用者 ID|all> [項目…]\n/operator list',
  },
};

interface Dependencies {
  authorized(): boolean;
  changed(): void;
  choices: ChatChoices;
  deliver(message: ReturnType<typeof reply>): Promise<{ messageId: string }>;
  locale: Config['locale'];
  operators: Operators;
  workdir(): Promise<string>;
  workspace: string;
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
  const send = (text: string) => deps.deliver(reply(message, text));
  const [action, ...tokens] = args.split(/\s+/u);
  if (action === 'list' && !tokens.length) {
    const { local, global } = deps.operators.forChat(chat);
    const list = (grants: typeof local) =>
      grants
        .map(
          (grant) =>
            `${'chat' in grant ? m.all : grant.user} · ${grant.items.join(' ')}`,
        )
        .join('\n') || m.none;
    await send(m.list(list(local), list(global)));
    return;
  }
  if (action !== 'add' && action !== 'remove') {
    await send(m.usage);
    return;
  }
  // Entity offsets are UTF-16 indices into the full inbound text. Locate the
  // target there before tokenizing so spaces inside a mention stay intact.
  const prefix = /^\s*\S+\s+(?:add|remove)\s+/u.exec(raw.text)?.[0];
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
  const operands =
    prefix && mention
      ? [
          ...(mention.offset === prefix.length ? [] : ['--global']),
          ...(raw.text.slice(mention.offset + mention.length).match(/\S+/gu) ??
            []),
        ]
      : tokens;
  const global = operands.includes('--global');
  const scope = global ? undefined : chat;
  const itemsAndTarget = operands.filter((token) => token !== '--global');
  const first = mention ? undefined : itemsAndTarget.shift();
  const userId = mention?.userId ?? (first?.match(/^@(\d+)$/u)?.[1] || first);
  const target: OperatorTarget | undefined =
    first === 'all' && !mention
      ? scope
        ? { chat: true }
        : undefined
      : userId &&
          /^[^@\s\p{Cc}]+$/u.test(userId) &&
          deps.operators.eligible(chat, userId)
        ? { user: deps.operators.userKey(chat.adapterId, userId) }
        : undefined;
  let items: ReturnType<typeof parseOperatorItems> | undefined;
  try {
    if (!target || operands.filter((token) => token === '--global').length > 1)
      throw new Error('Invalid target');
    if (action === 'add' || itemsAndTarget.length)
      items = parseOperatorItems(itemsAndTarget);
    if (action === 'remove' && items?.some((item) => item.startsWith('-')))
      throw new Error('Expected permissions to remove');
  } catch {
    await send(m.invalid);
    return;
  }
  if (!target) return;
  const authorized = () =>
    deps.authorized() &&
    ('chat' in target ||
      Boolean(userId && deps.operators.eligible(chat, userId)));
  const change = async () => {
    const directory = scope ? await deps.workdir() : deps.workspace;
    const changed = await deps.operators.change(
      scope,
      chat,
      directory,
      target,
      items,
      action === 'add',
      authorized,
    );
    if (changed) deps.changed();
    return changed;
  };
  const guarded =
    action === 'add' && items ? guardedOperatorItems(target, items) : [];
  if (!guarded.length) {
    if (await change()) await send(m.saved);
    return;
  }
  if (
    !supportsChoices(adapter) ||
    adapter.capabilities.maxInlineButtons === 0
  ) {
    await send(m.unavailable);
    return;
  }
  const text = m.guard(guarded.join(', '));
  await deps.choices.send(
    adapter,
    reply(message, text),
    message.userId,
    [{ label: m.confirm, value: 'confirm' }],
    async (_choice, finish) => {
      if (await change()) await finish(m.saved);
    },
    { canChoose: authorized, deliver: deps.deliver, expires: true },
  );
}
