import type {
  ForwardOrigin,
  InboundMessage,
  PlatformInboundEvent,
} from '@tsugimori/plugin-sdk';

import { nativeId, record } from './api.ts';
import { telegramAttachments, telegramText } from './inbound-media.ts';

export interface BotIdentity {
  displayName?: string;
  id: string;
  username: string;
}

function address(message: Record<string, unknown>) {
  const chat = record(message.chat);
  const chatId = nativeId(chat?.id);
  const messageId = nativeId(message.message_id);
  let chatKind: InboundMessage['chatKind'];
  switch (chat?.type) {
    case 'private':
      chatKind = 'dm';
      break;
    case 'group':
    case 'supergroup':
      chatKind = chat.type;
      break;
    default:
      return;
  }
  if (chatId === undefined || messageId === undefined) return;
  return {
    chatId,
    chatKind,
    chatTitle: typeof chat.title === 'string' ? chat.title : undefined,
    messageId,
    threadId:
      message.is_topic_message === true
        ? nativeId(message.message_thread_id)
        : undefined,
  };
}

function mentions(entities: unknown, text: string, bot: BotIdentity) {
  if (!Array.isArray(entities)) return false;
  return entities.some((value: unknown) => {
    const entity = record(value);
    if (entity?.type === 'text_mention')
      return nativeId(record(entity.user)?.id) === bot.id;
    const { length, offset } = entity ?? {};
    return (
      entity?.type === 'mention' &&
      typeof offset === 'number' &&
      Number.isSafeInteger(offset) &&
      offset >= 0 &&
      typeof length === 'number' &&
      Number.isSafeInteger(length) &&
      length > 0 &&
      offset + length <= text.length &&
      text.slice(offset, offset + length).toLowerCase() === `@${bot.username}`
    );
  });
}

/** Original sender, chat and time of a forwarded message from Telegram's MessageOrigin. */
export function forwardOrigin(value: unknown): ForwardOrigin | undefined {
  const origin = record(value);
  if (!origin) return;
  const title = (chat: Record<string, unknown> | undefined) =>
    typeof chat?.title === 'string'
      ? chat.title
      : displayName(chat) || undefined;
  const date = origin.date;
  const at =
    typeof date === 'number' && Number.isSafeInteger(date * 1000)
      ? date * 1000
      : undefined;
  const signature =
    typeof origin.author_signature === 'string'
      ? origin.author_signature
      : undefined;
  const result: ForwardOrigin = {};
  if (at !== undefined) result.at = at;
  switch (origin.type) {
    case 'user': {
      const user = record(origin.sender_user);
      result.sender = {
        id: nativeId(user?.id),
        name: displayName(user) || undefined,
      };
      break;
    }
    case 'hidden_user':
      if (typeof origin.sender_user_name === 'string')
        result.sender = { name: origin.sender_user_name };
      break;
    case 'chat': {
      const chat = record(origin.sender_chat);
      result.chat = { id: nativeId(chat?.id), title: title(chat) };
      if (signature) result.sender = { name: signature };
      break;
    }
    case 'channel': {
      const chat = record(origin.chat);
      result.chat = { id: nativeId(chat?.id), title: title(chat) };
      const messageId = nativeId(origin.message_id);
      if (messageId) result.messageId = messageId;
      if (signature) result.sender = { name: signature };
      break;
    }
  }
  return result;
}

function displayName(user: Record<string, unknown> | undefined) {
  return [user?.first_name, user?.last_name]
    .filter((part): part is string => typeof part === 'string')
    .join(' ');
}

export function mapUpdate(
  update: Record<string, unknown>,
  bot: BotIdentity,
): PlatformInboundEvent | undefined {
  const callback = record(update.callback_query);
  if (callback) {
    const source = record(callback.message);
    const room = source && address(source);
    const from = record(callback.from);
    const userId = nativeId(from?.id);
    if (room && userId !== undefined && typeof callback.id === 'string') {
      const userDisplay = displayName(from);
      return {
        type: 'callback',
        raw: callback,
        callbackId: typeof callback.data === 'string' ? callback.data : '',
        queryId: callback.id,
        chatId: room.chatId,
        threadId: room.threadId,
        messageId: room.messageId,
        userId,
        userDisplay: userDisplay || undefined,
        userUsername: typeof from?.username === 'string' ? from.username : null,
      };
    }
    return;
  }

  const edited = record(update.edited_message);
  const message = edited ?? record(update.message);
  if (!message) return;
  const room = address(message);
  if (!room) return;
  const fromChatId = nativeId(message.migrate_from_chat_id);
  const toChatId = nativeId(message.migrate_to_chat_id);
  const migration =
    room.chatKind === 'group' && toChatId !== undefined
      ? { chatId: room.chatId, newChatId: toChatId }
      : room.chatKind === 'supergroup' && fromChatId !== undefined
        ? { chatId: fromChatId, newChatId: room.chatId }
        : undefined;
  const inbound = mapMessage(message, room, bot, edited !== undefined);
  return migration
    ? {
        ...migration,
        type: 'chat-migrated',
        title: room.chatTitle,
        message: inbound,
      }
    : inbound;
}

function mapMessage(
  message: Record<string, unknown>,
  room: NonNullable<ReturnType<typeof address>>,
  bot: BotIdentity,
  edited: boolean,
): InboundMessage | undefined {
  const sender = record(message.from);
  const userId = nativeId(sender?.id);
  if (userId === undefined) return;
  const attachments = telegramAttachments(message);
  const text =
    telegramText(message) ||
    (attachments.length ? `[${attachments[0]!.kind}]` : '');
  const entities =
    typeof message.text === 'string'
      ? message.entities
      : message.caption_entities;
  const userMentions = Array.isArray(entities)
    ? entities.flatMap((value: unknown) => {
        const entity = record(value);
        if (entity?.type !== 'text_mention') return [];
        const { offset, length } = entity;
        const userId = nativeId(record(entity.user)?.id);
        return userId &&
          typeof offset === 'number' &&
          Number.isSafeInteger(offset) &&
          typeof length === 'number' &&
          Number.isSafeInteger(length) &&
          offset >= 0 &&
          length > 0 &&
          offset + length <= text.length
          ? [{ offset, length, userId }]
          : [];
      })
    : [];
  const replySnapshot = record(message.reply_to_message);
  const replyId = nativeId(replySnapshot?.message_id);
  // Telegram supplies the topic root even when the sender did not reply.
  const reply = replyId === room.threadId ? undefined : replySnapshot;
  const replySender = record(reply?.sender_chat) ?? record(reply?.from);
  const replySenderId = nativeId(replySender?.id);
  const quote = record(message.quote)?.text;
  // A quote reply to another topic or chat comes as `external_reply`. Only a
  // message in this chat is a reply target here; for one elsewhere the reply
  // carries just the quoted text.
  const external = reply ? undefined : record(message.external_reply);
  const externalId =
    nativeId(record(external?.chat)?.id) === room.chatId
      ? nativeId(external?.message_id)
      : undefined;
  const date = message.date;
  const repliesToBot = nativeId(record(reply?.from)?.id) === bot.id;
  const mentionsBot = mentions(entities, text, bot);
  const addressedToOther =
    !mentionsBot && !repliesToBot && replySender?.is_bot === true;
  const userDisplay = displayName(sender);
  const senderChat = record(message.sender_chat);
  const senderChatId = nativeId(senderChat?.id);
  return {
    ...room,
    ...(attachments.length && { attachments }),
    ...(typeof message.media_group_id === 'string' && {
      albumId: message.media_group_id,
    }),
    ...(typeof date === 'number' &&
      Number.isSafeInteger(date * 1000) && { at: date * 1000 }),
    type: 'message',
    raw: message,
    ...((sender?.is_bot === true || userId === bot.id) && { botMessage: true }),
    ...(addressedToOther && { addressedToOther: true }),
    edited,
    ...(record(message.forward_origin) && {
      forwarded: true,
      forwardOrigin: forwardOrigin(message.forward_origin),
    }),
    sender:
      senderChatId === undefined
        ? { id: userId, name: userDisplay || undefined }
        : {
            id: senderChatId,
            name:
              typeof senderChat?.title === 'string'
                ? senderChat.title
                : undefined,
          },
    userId,
    userDisplay: userDisplay || undefined,
    ...(userMentions.length && { userMentions }),
    userUsername: typeof sender?.username === 'string' ? sender.username : null,
    text,
    ...(reply &&
      replyId !== undefined && {
        replyTo: {
          id: replyId,
          sender:
            replySenderId === undefined
              ? undefined
              : {
                  id: replySenderId,
                  name:
                    displayName(replySender) ||
                    (typeof replySender?.title === 'string'
                      ? replySender.title
                      : undefined),
                },
          text: telegramText(reply),
          attachments: telegramAttachments(reply),
          albumId:
            typeof reply.media_group_id === 'string'
              ? reply.media_group_id
              : undefined,
          quote: typeof quote === 'string' ? quote : undefined,
        },
      }),
    ...(external &&
      typeof quote === 'string' && {
        replyTo:
          externalId === undefined
            ? { quote }
            : {
                id: externalId,
                attachments: telegramAttachments(external),
                quote,
              },
      }),
    repliesToBot,
    mentionsBot,
  };
}
