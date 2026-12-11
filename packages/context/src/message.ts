import type {
  ContextMessage,
  ContextSender,
  InboundAttachment,
  MessageSender,
  ReplyTarget,
} from '@tsugimori/plugin-sdk';
import type { AlbumMessage, MessageRecord, Store } from '@tsugimori/storage';

import { attachmentMetadata } from '@tsugimori/plugin-sdk';

type AlbumSource = Partial<Pick<Store, 'messageAlbum'>>;
type Row = Pick<
  MessageRecord,
  | 'albumId'
  | 'displayName'
  | 'messageId'
  | 'metadata'
  | 'migratedFromChatId'
  | 'recordedAt'
  | 'replyTo'
  | 'userId'
>;

export function albumAttachments(members: readonly AlbumMessage[]) {
  return members
    .filter(({ deleted }) => !deleted)
    .flatMap((message) =>
      (message.metadata?.attachments ?? []).map((attachment, index) => ({
        message,
        attachment: { ...attachment, index: message.attachmentOffset + index },
      })),
    );
}

/** Attachments for agent context, left out when there are none. */
function publicAttachments(attachments: readonly InboundAttachment[] = []) {
  return attachments.length
    ? { attachments: attachments.map(attachmentMetadata) }
    : undefined;
}

/** The compact `[id, name]` sender of agent context. */
function contextSender(
  id: string | null | undefined,
  name: string | null | undefined,
): ContextSender {
  if (id == null && name == null) return null;
  return name == null ? [id ?? null] : [id ?? null, name];
}

function replySender(sender: MessageSender | undefined) {
  return sender && { from: contextSender(sender.id, sender.name) };
}

function publicReply(
  reply: Omit<ReplyTarget, 'replyChain'>,
  attachments = reply.attachments,
) {
  const { albumId, id, quote, sender, systemMessage, text } = reply;
  return {
    ...(albumId !== undefined && { albumId }),
    id,
    ...replySender(sender),
    text,
    ...publicAttachments(attachments),
    quote,
    ...(systemMessage && { systemMessage }),
  };
}

export function messageContext(
  message: Row,
  album?: (
    albumId: string,
    migratedFromChatId: string,
  ) => ReturnType<typeof albumAttachments>,
  wholeAlbum = false,
): ContextMessage {
  const { metadata, messageId, migratedFromChatId } = message;
  const reply =
    metadata?.replyTo ??
    (message.replyTo ? { id: message.replyTo } : undefined);
  const attachments =
    message.albumId && album
      ? album(message.albumId, migratedFromChatId)
          .filter(
            ({ message }) => wholeAlbum || message.messageId === messageId,
          )
          .map(({ attachment }) => attachment)
      : metadata?.attachments;
  const repliedAlbum =
    reply?.albumId && album
      ? album(reply.albumId, migratedFromChatId)
      : undefined;
  const replyAttachments = repliedAlbum?.some(
    ({ message }) => message.messageId === reply?.id,
  )
    ? repliedAlbum.map(({ attachment }) => attachment)
    : reply?.attachments;
  return {
    ...(message.albumId != null && { albumId: message.albumId }),
    id: messageId,
    at: metadata?.at ?? message.recordedAt,
    from: contextSender(
      metadata?.sender?.id ?? message.userId,
      metadata?.sender
        ? metadata.sender.name
        : (metadata?.userDisplay ?? message.displayName),
    ),
    replyTo: reply && {
      ...publicReply(reply, replyAttachments),
      ...(reply.replyChain && {
        replyChain: reply.replyChain.map((part) => {
          const members =
            part.albumId && album
              ? album(part.albumId, migratedFromChatId)
              : [];
          const attachments = members
            .filter(({ message }) => message.messageId === part.id)
            .map(({ attachment }) => attachment);
          return {
            ...publicReply(
              part,
              attachments.length ? attachments : part.attachments,
            ),
            id: part.id,
          };
        }),
      }),
    },
    ...publicAttachments(attachments),
    ...(metadata?.forwarded === true && {
      forwarded: metadata.forwardOrigin ?? true,
    }),
    ...(metadata?.mentionsBot === true && { mentionsYou: true }),
    ...(metadata?.repliesToBot === true && { repliesToYou: true }),
  };
}

export function messageAlbumLookup(
  store: AlbumSource,
  chat: Pick<MessageRecord, 'adapterId' | 'chatId'>,
  incognitoThreadId?: number,
) {
  const cache = new Map<string, ReturnType<typeof albumAttachments>>();
  return (albumId: string, migratedFromChatId: string) => {
    const key = JSON.stringify([albumId, migratedFromChatId]);
    let album = cache.get(key);
    if (!album) {
      album = albumAttachments(
        store.messageAlbum?.(
          chat,
          albumId,
          migratedFromChatId,
          incognitoThreadId,
        ) ?? [],
      );
      cache.set(key, album);
    }
    return album;
  };
}
