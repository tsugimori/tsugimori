import type { Config } from '@tsugimori/config';
import type {
  ChatRef,
  PlatformAdapter,
  ReplyChainPart,
  ReplySystemMessage,
  ReplyTarget,
} from '@tsugimori/plugin-sdk';
import type { BotNoticeKind, MessageRecord, Store } from '@tsugimori/storage';

import type { Command } from './chat-commands.ts';

import { parseCommand } from './chat-commands.ts';
import { systemMessages } from './system-messages.ts';

const replyMessageLimit = 20;
const replyCharacterLimit = 12_000;
const pairingCode =
  /(\/setup(?:@[a-z0-9_]+)?\s+pair\s+)(?:[\w-]{16}(?![\w-])|\[redacted\])/gi;

export function hasPrivateArguments(name: string) {
  return name === 'setup' || name === 'operator';
}

/** The code in `tsugimori runner connect <url> <code>` (runner pairing). */
const runnerPairingCode =
  /((?:runner\s+connect|--runner)\s+\S+\s+)(?:[\w-]{16}(?![\w-])|\[redacted\])/gi;

export function redactPairingCodes(text: string) {
  return text
    .replace(pairingCode, '$1[redacted]')
    .replace(runnerPairingCode, '$1[redacted]');
}

export function isIncognitoPrompt(command: Command | undefined) {
  return (
    command?.name === 'incognito' &&
    command.args !== '' &&
    command.args !== 'on' &&
    command.args !== 'off'
  );
}

export function messageIncognitoThreadId(message: MessageRecord | undefined) {
  return message?.metadata?.incognitoThread
    ? (message.incognitoId ?? undefined)
    : undefined;
}

type ThreadMessage = ReplyChainPart;

/** The framework's description of a bot notice, in the workspace locale. */
export function describeBotNotice(
  locale: Config['locale'],
  kind: BotNoticeKind,
  saved: boolean,
): ReplySystemMessage {
  const m = systemMessages(locale).botNotices;
  return {
    kind,
    description: m.kinds[kind],
    ...(!saved && { notSaved: m.notSaved }),
  };
}

export function resolveReplyTarget(
  {
    store,
    bot,
    locale,
  }: {
    bot: PlatformAdapter['botIdentity'];
    locale: Config['locale'];
    store: Store;
  },
  chat: ChatRef,
  reply: ReplyTarget | undefined,
  migratedFromChatId = '',
): {
  incognitoThreadId?: number;
  /** The reply quotes a message the bot sent in this chat, as stored. */
  repliesToBot?: boolean;
  replyTo?: ReplyTarget;
  sensitiveReply?: boolean;
} {
  if (!reply) return {};
  const sensitive = (text: string | undefined, storedTarget = true) => {
    if (!text) return false;
    const command = parseCommand(text, bot?.username);
    return (
      text.search(pairingCode) !== -1 ||
      (command !== undefined &&
        command !== 'other-bot' &&
        (hasPrivateArguments(command.name) ||
          (!storedTarget &&
            (command.name === 'btw' ||
              command.name === 'ask' ||
              isIncognitoPrompt(command)))))
    );
  };
  const load = (id: string, sourceChatId = migratedFromChatId) => {
    const row = store.getReplyTarget(chat, id, sourceChatId || undefined);
    if (
      row?.migratedFromChatId === sourceChatId ||
      row?.metadata?.incognitoThread
    )
      return row;
  };
  const canQuote = (message: MessageRecord) =>
    !sensitive(message.text) &&
    store.replyTargetVisible(
      chat,
      message.messageId,
      message.migratedFromChatId,
    );
  const replyId = reply.id;
  // A quote of a message outside this chat carries only the quoted text.
  if (replyId === undefined) {
    if (reply.quote === undefined) return {};
    if (sensitive(reply.quote, false)) return { sensitiveReply: true };
    return { replyTo: { quote: clip(reply.quote, replyCharacterLimit) } };
  }
  let target = load(replyId);
  const notice = target?.metadata?.botNotice;
  // A bot message kept out of the history, such as a progress message or a
  // menu: only its kept text counts, never the platform's own copy, because
  // a kind without kept text may hold user input or secrets.
  if (notice) {
    const text = notice.saved ? clip(target!.text, replyCharacterLimit) : '';
    return {
      repliesToBot: true,
      replyTo: {
        id: replyId,
        ...(bot?.id
          ? { sender: { id: bot.id, name: bot.username ?? bot.displayName } }
          : reply.sender && { sender: reply.sender }),
        ...(text && { text }),
        ...(notice.saved &&
          reply.quote !== undefined && {
            quote: clip(reply.quote, replyCharacterLimit),
          }),
        systemMessage: describeBotNotice(locale, notice.kind, notice.saved),
      },
      ...(!notice.saved && { sensitiveReply: true }),
    };
  }
  const incognitoThreadId = messageIncognitoThreadId(target);
  // Platforms such as LINE do not say who sent a quoted message.
  const repliesToBot = target?.direction === 'outbound' || undefined;
  // A side question or incognito prompt from the platform needs a stored reply target.
  if (
    sensitive(reply.text, target !== undefined) ||
    sensitive(reply.quote, target !== undefined) ||
    (target
      ? !canQuote(target)
      : !store.messageVisible(chat, replyId, migratedFromChatId) ||
        store.isSetupSecret(chat, replyId, migratedFromChatId))
  )
    return {
      incognitoThreadId,
      repliesToBot,
      replyTo: { id: replyId },
      sensitiveReply: true,
    };

  let remaining = replyCharacterLimit;
  const fit = (value: string | undefined) => {
    if (value === undefined) return;
    const text = clip(value, remaining);
    remaining -= text.length;
    return text;
  };
  const toThreadMessage = (
    message: MessageRecord | undefined,
    live: ThreadMessage,
  ) => {
    const quote = fit(live.quote);
    return {
      ...replyDetails(store, chat, bot, message, live),
      text: fit(message?.text ?? live.text),
      quote,
    };
  };
  const immediate = toThreadMessage(target, { ...reply, id: replyId });
  if (!target) return { replyTo: immediate };
  const sensitiveReply =
    target.metadata?.sideQuestion === true ||
    !store.messageVisible(chat, replyId, target.migratedFromChatId);
  const chain = [immediate];
  const visited = new Set([replyId]);
  while (target.replyTo && chain.length < replyMessageLimit && remaining > 0) {
    const parentId = target.replyTo;
    if (visited.has(parentId)) break;
    const parent = load(parentId, target.migratedFromChatId);
    if (!parent || !canQuote(parent)) break;
    const saved = target.metadata?.replyTo;
    chain.push(
      toThreadMessage(parent, {
        id: parentId,
        ...(saved?.id === parentId && {
          albumId: saved.albumId,
          attachments: saved.attachments,
          sender: saved.sender,
        }),
      }),
    );
    visited.add(parentId);
    target = parent;
  }
  return {
    incognitoThreadId,
    repliesToBot,
    replyTo: { ...immediate, replyChain: chain.reverse() },
    sensitiveReply,
  };
}

/** The start of `value` up to `limit` UTF-16 units, without a split surrogate pair. */
function clip(value: string, limit: number) {
  return value.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, '');
}

function replyDetails(
  store: Store,
  chat: ChatRef,
  bot: PlatformAdapter['botIdentity'],
  quoted: MessageRecord | undefined,
  reply: ThreadMessage,
): ThreadMessage {
  let sender = quoted?.metadata?.sender ?? reply.sender;
  if (!sender && quoted?.userId) {
    const { userId } = quoted;
    sender = {
      id: userId,
      name:
        quoted.metadata?.userDisplay ??
        store.getUser({ adapterId: chat.adapterId, userId })?.display ??
        undefined,
    };
  }
  if (!sender && quoted?.direction === 'outbound' && bot?.id)
    sender = { id: bot.id, name: bot.username ?? bot.displayName };
  const attachments = quoted?.metadata?.attachments?.map((attachment) => {
    if (attachment.kind !== 'sticker' || attachment.stickerId)
      return attachment;
    const live = reply.attachments?.find(
      (item) =>
        item.kind === 'sticker' &&
        item.index === attachment.index &&
        item.set === attachment.set,
    );
    return live?.stickerId
      ? { ...attachment, stickerId: live.stickerId }
      : attachment;
  });
  return {
    id: reply.id,
    sender,
    attachments: attachments?.length ? attachments : reply.attachments,
    albumId: quoted?.albumId ?? reply.albumId,
  };
}
