import type {
  InboundAttachment,
  InboundMessage,
  ReplyTarget,
} from '@tsugimori/plugin-sdk';

import { attachmentSize } from '@tsugimori/plugin-sdk';

import type { MentionedUser } from './text.ts';

import { inboundText } from './text.ts';

export interface DiscordUser {
  bot?: boolean;
  global_name?: string | null;
  id: string;
  username: string;
}

export interface DiscordAttachment {
  content_type?: string;
  filename: string;
  height?: number | null;
  id: string;
  size?: number;
  url: string;
  width?: number | null;
}

export interface DiscordMessage {
  attachments?: DiscordAttachment[];
  author?: DiscordUser;
  channel_id: string;
  content?: string;
  edited_timestamp?: string | null;
  flags?: number;
  guild_id?: string;
  id: string;
  member?: { nick?: string | null };
  mentions?: MentionedUser[];
  message_reference?: { message_id?: string; type?: number };
  referenced_message?: DiscordMessage | null;
  timestamp?: string;
  type?: number;
}

export interface DiscordChannel {
  guild_id?: string;
  id: string;
  name?: string | null;
  parent_id?: string | null;
  recipients?: { id: string }[];
  type: number;
}

/** What the adapter knows about a guild channel or thread. */
export interface ChannelInfo {
  guildId?: string;
  name?: string;
  /** The channel a thread belongs to. Set only for threads. */
  parentId?: string;
}

/** Announcement, public and private threads. */
const threadTypes = new Set([10, 11, 12]);
/** The DM channel type. */
export const dmChannelType = 1;
/** Default messages and replies; the other types are system notices. */
const userMessageTypes = new Set([0, 19]);
const voiceMessageFlag = 1 << 13;
const forwardReference = 1;

export function channelInfo(channel: DiscordChannel, guildId?: string) {
  return {
    guildId: channel.guild_id ?? guildId,
    ...(channel.name && { name: channel.name }),
    ...(threadTypes.has(channel.type) &&
      channel.parent_id && { parentId: channel.parent_id }),
  } satisfies ChannelInfo;
}

/** Everything `downloadAttachment` needs to fetch the file again later. */
export interface AttachmentRef {
  a: string;
  c: string;
  m: string;
  u: string;
}

export function attachmentRef(fileId: string): AttachmentRef | undefined {
  try {
    const value = JSON.parse(fileId) as Partial<AttachmentRef>;
    if (
      typeof value.a === 'string' &&
      typeof value.c === 'string' &&
      typeof value.m === 'string' &&
      typeof value.u === 'string'
    )
      return value as AttachmentRef;
  } catch {
    return;
  }
}

function attachmentKind(
  attachment: DiscordAttachment,
  flags: number,
): InboundAttachment['kind'] {
  const mime = attachment.content_type?.split(';', 1)[0] ?? '';
  if (mime.startsWith('audio/'))
    return flags & voiceMessageFlag ? 'voice' : 'audio';
  if (mime === 'image/gif') return 'animation';
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  return 'file';
}

export function inboundAttachments(
  message: DiscordMessage,
): InboundAttachment[] {
  return (message.attachments ?? []).map((attachment, index) => {
    const mime = attachment.content_type?.split(';', 1)[0];
    const ref: AttachmentRef = {
      c: message.channel_id,
      m: message.id,
      a: attachment.id,
      u: attachment.url,
    };
    return {
      index,
      kind: attachmentKind(attachment, message.flags ?? 0),
      fileId: JSON.stringify(ref),
      name: attachment.filename,
      ...(mime && { mime }),
      ...(attachmentSize(attachment.size) !== undefined && {
        size: attachment.size,
      }),
      ...(typeof attachment.width === 'number' && { width: attachment.width }),
      ...(typeof attachment.height === 'number' && {
        height: attachment.height,
      }),
    };
  });
}

export function displayName(
  user: Pick<DiscordUser, 'global_name' | 'username'>,
  member?: { nick?: string | null },
) {
  return member?.nick || user.global_name || user.username;
}

export function isUserMessage(message: DiscordMessage) {
  return userMessageTypes.has(message.type ?? 0);
}

function replyTarget(message: DiscordMessage): {
  repliedAuthor?: string;
  replyTo?: ReplyTarget;
} {
  const reference = message.message_reference;
  if (!reference?.message_id || reference.type === forwardReference) return {};
  const replied = message.referenced_message;
  if (!replied?.author) return { replyTo: { id: reference.message_id } };
  const attachments = inboundAttachments(replied);
  return {
    repliedAuthor: replied.author.id,
    replyTo: {
      id: replied.id,
      text: inboundText(replied.content ?? '', replied.mentions ?? []).text,
      sender: {
        id: replied.author.id,
        name: displayName(replied.author, replied.member),
      },
      ...(attachments.length && { attachments }),
    },
  };
}

/**
 * Map a MESSAGE_CREATE or MESSAGE_UPDATE payload. A DM's chat ID is the other
 * person's user ID, so the owner's DM is the owner's ID; a thread's chat ID is
 * its parent channel and `threadId` is the thread.
 */
export function inboundMessage(
  message: DiscordMessage & { author: DiscordUser },
  {
    botId,
    channel,
    edited,
  }: { botId: string; channel?: ChannelInfo; edited: boolean },
): InboundMessage {
  const { author } = message;
  const dm = !message.guild_id;
  const { text, userMentions } = inboundText(
    message.content ?? '',
    message.mentions ?? [],
  );
  const { replyTo, repliedAuthor } = replyTarget(message);
  const attachments = inboundAttachments(message);
  const display = displayName(author, message.member);
  const thread = !dm && channel?.parentId !== undefined;
  const at = Date.parse(message.timestamp ?? '');
  return {
    type: 'message',
    chatId: dm ? author.id : thread ? channel.parentId! : message.channel_id,
    ...(thread && { threadId: message.channel_id }),
    chatKind: dm ? 'dm' : 'group',
    ...(!dm && channel?.name && { chatTitle: '#' + channel.name }),
    messageId: message.id,
    userId: author.id,
    userDisplay: display,
    userUsername: author.username,
    sender: { id: author.id, name: display },
    text,
    ...(userMentions.length && { userMentions }),
    mentionsBot: (message.mentions ?? []).some((user) => user.id === botId),
    ...(replyTo && { replyTo }),
    ...(repliedAuthor !== undefined && {
      repliesToBot: repliedAuthor === botId,
    }),
    ...(attachments.length && { attachments }),
    ...(author.bot && { botMessage: true }),
    ...(edited && { edited: true }),
    ...(message.message_reference?.type === forwardReference && {
      forwarded: true,
    }),
    ...(Number.isFinite(at) && { at }),
  };
}
