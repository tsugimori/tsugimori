import type { OutboundMessage, SendReceipt } from './index.ts';

export type MediaDestination = Pick<
  OutboundMessage,
  'chatId' | 'replyTo' | 'threadId'
>;

export interface MediaFile extends AttachmentContent {
  name: string;
}

export interface QueuedMedia {
  id: string;
  /** Sent with a fallback because this host program is missing; core adds a note to the tool result. */
  missingProgram?: string;
  queued: true;
}

export type MediaReceipt = QueuedMedia | SendReceipt;

export interface MediaUpload extends MediaDestination {
  /** Encoded audio duration in milliseconds when supplied for playback. */
  audioDurationMs?: number;
  file: MediaFile;
  preview(maxBytes: number): Promise<AttachmentContent>;
  /** Final URL of a downloaded web image, after redirects. */
  sourceUrl?: string;
}

export type ImageCaption = Pick<
  OutboundMessage,
  'entities' | 'format' | 'mentions' | 'parseTextMentions'
> & { caption?: string };

/** `buttons` requires the `images.buttons` capability. */
export type ImageUpload = MediaUpload &
  ImageCaption &
  Pick<OutboundMessage, 'approval' | 'buttons'>;

export type ImageGroupUpload = MediaDestination &
  ImageCaption & {
    images: readonly Omit<MediaUpload, keyof MediaDestination>[];
  };

export interface StickerChoice {
  description: string;
  emoji?: string;
  fileId: string;
  packageId?: string;
}

export interface PlatformSticker extends InboundAttachment {
  fileId: string;
  kind: 'sticker';
  stickerFormat: NonNullable<InboundAttachment['stickerFormat']>;
  thumbnail?: InboundAttachment;
  uniqueId: string;
}

export interface MessageSender {
  id: string;
  name?: string;
}

export interface AttachmentMetadata {
  description?: string;
  emoji?: string;
  height?: number;
  index: number;
  keywords?: string[];
  kind:
    'animation' | 'audio' | 'file' | 'image' | 'sticker' | 'video' | 'voice';
  mime?: string;
  name?: string;
  set?: string;
  size?: number;
  stickerFormat?: 'lottie' | 'static' | 'video';
  stickerId?: string;
  stickerResourceType?: string;
  width?: number;
}

export interface InboundAttachment extends AttachmentMetadata {
  /** Opaque platform reference. Kept out of agent context. */
  fileId?: string;
}

export interface ReplyTarget {
  albumId?: string;
  attachments?: readonly InboundAttachment[];
  /**
   * The replied message in this chat. A quote of a message outside this chat,
   * such as a Telegram `external_reply` from another chat, has no ID and
   * carries only `quote`.
   */
  id?: string;
  /** The part of the replied message the sender quoted, as the sender's own text. */
  quote?: string;
  /** Resolved thread, oldest first, including the immediate reply target. */
  replyChain?: readonly ReplyChainPart[];
  sender?: MessageSender;
  /**
   * Set by the gateway when the replied message is a bot system message kept
   * out of the chat history, such as a progress message or a menu. It is
   * framework text, apart from the message's own `text`.
   */
  systemMessage?: ReplySystemMessage;
  text?: string;
}

export interface ReplySystemMessage {
  /** What kind of system message it is, in the workspace locale. */
  description: string;
  /** The kind code, such as `menu`. */
  kind: string;
  /**
   * Set when the message's text was deliberately not kept because it may
   * hold sensitive data; `text` is then absent.
   */
  notSaved?: string;
}

/** A message of a resolved reply thread, which is always in this chat. */
export type ReplyChainPart = Omit<ReplyTarget, 'id' | 'replyChain'> & {
  id: string;
};

export interface AttachmentContent {
  bytes: Uint8Array;
  mime?: string;
}

export interface AgentImage {
  /** Base64 without a data URL prefix. */
  data: string;
  mime: 'image/jpeg' | 'image/png';
  source?: { index: number; messageId: string };
}

export interface ImageLimits {
  maxBytes: number;
  maxEdge: number;
  maxPixels?: number;
  sourceMaxBytes?: number;
}

export function imageLimits(
  defaults: ImageLimits,
  options?: Record<string, unknown>,
): ImageLimits {
  const read = (key: string, fallback?: number) => {
    const value = options?.[key];
    if (value === undefined) return fallback;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1)
      throw new Error(`${key} must be a positive integer`);
    return value;
  };
  return {
    ...defaults,
    maxBytes: read('imageMaxBytes') ?? defaults.maxBytes,
    maxEdge: read('imageMaxEdge') ?? defaults.maxEdge,
    maxPixels: read('imageMaxPixels', defaults.maxPixels),
    sourceMaxBytes: read('imageSourceMaxBytes', defaults.sourceMaxBytes),
  };
}

/**
 * A sender in agent context, as `[id, name]`. The name is left out when
 * unknown, and a message without a sender, such as the agent's own reply, has
 * `null`.
 */
export type ContextSender = [id: string | null, name?: string] | null;

type ContextReply = Omit<
  ReplyTarget,
  'attachments' | 'replyChain' | 'sender'
> & {
  /** Left out when the message has no attachments. */
  attachments?: AttachmentMetadata[];
  from?: ContextSender;
};

/** Where a forwarded message was originally sent, when the platform reports it. */
export interface ForwardOrigin {
  /** Original send time in epoch milliseconds. */
  at?: number;
  /** The chat or channel the message was first posted in. */
  chat?: { id?: string; title?: string };
  /** The original message ID in `chat`, when known. */
  messageId?: string;
  /** The original author. Hidden users have only a name. */
  sender?: { id?: string; name?: string };
}

export interface ContextMessage {
  albumId?: string;
  /** Send time in Unix milliseconds. */
  at: number | null;
  /** Left out when the message has no attachments. */
  attachments?: AttachmentMetadata[];
  /** Set on forwarded messages, with the original sender, chat and time when known. */
  forwarded?: ForwardOrigin | true;
  from: ContextSender;
  id: string;
  mentionsYou?: true;
  repliesToYou?: true;
  replyTo?: ContextReply & {
    replyChain?: (ContextReply & { id: string })[];
  };
}

/** A reply part whose full text is already in the same context: its ID and sender, and the sender's quote. */
export interface ContextReplyReference {
  from?: ContextSender;
  id: string;
  quote?: string;
}

type ContextReplyPart = (ContextReply & { id: string }) | ContextReplyReference;

/** A context message as rendered for the agent, with repeated reply targets shortened. */
export type RenderedContextMessage = Omit<ContextMessage, 'replyTo'> & {
  replyTo?: (ContextReply | ContextReplyReference) & {
    replyChain?: ContextReplyPart[];
  };
};

/**
 * Shortens the reply targets of `message` whose full text is already in the
 * same context. `known` maps message IDs to the full text the context already
 * holds: messages of the context, and reply targets shown earlier. A target is
 * shortened to its ID, sender and quote only when that text contains its text;
 * otherwise it stays whole and becomes known. The reply chain leaves out the
 * immediate reply target, which `replyTo` itself already shows.
 */
export function compactReplies(
  message: ContextMessage,
  known: Map<string, string>,
): RenderedContextMessage {
  const { replyTo } = message;
  if (!replyTo) return message;
  const compact = <T extends ContextReply>(part: T, id = part.id) => {
    // A part without text or attachments, such as a ticket work chat target, has nothing to drop.
    if (
      id === undefined ||
      (part.text === undefined && !part.attachments?.length)
    )
      return part;
    const full = known.get(id);
    if (full !== undefined && full.startsWith(part.text ?? ''))
      return {
        id,
        ...(part.from !== undefined && { from: part.from }),
        ...(part.quote !== undefined && { quote: part.quote }),
      };
    if (full === undefined || (part.text ?? '').length > full.length)
      known.set(id, part.text ?? '');
    return part;
  };
  const { replyChain, ...head } = replyTo;
  const chain = replyChain
    ?.filter(({ id }) => id !== replyTo.id)
    .map((part) => compact(part, part.id));
  return {
    ...message,
    replyTo: {
      ...compact(head),
      ...(chain && chain.length > 0 && { replyChain: chain }),
    },
  };
}

/**
 * Renders each message block with `compactReplies`, sharing what one block
 * shows with the blocks after it. Every message block in `blocks` counts as
 * shown with its full content, so pass only the blocks the agent receives.
 * Other blocks and messages without a reply target keep their identity.
 */
export function compactContextReplies<
  T extends { content: string; message?: ContextMessage },
>(blocks: readonly T[]) {
  const known = new Map<string, string>();
  for (const { content, message } of blocks)
    if (message) known.set(message.id, content);
  return blocks.map((block) =>
    block.message?.replyTo
      ? { ...block, message: compactReplies(block.message, known) }
      : block,
  );
}

export function attachmentMetadata(
  attachment: InboundAttachment,
): AttachmentMetadata {
  const metadata = { ...attachment };
  delete metadata.fileId;
  return metadata;
}

export async function attachmentBytes(
  response: Response,
  maxBytes?: number,
  limitMessage = 'Attachment exceeds the download size limit',
) {
  if (maxBytes === undefined)
    return new Uint8Array(await response.arrayBuffer());
  if (Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel();
    throw new Error(limitMessage);
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, size);
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw new Error(limitMessage);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}

/** An instance-scoped public URL for media that the platform fetches. */
export interface HostedMediaReceipt {
  /** Expiry in milliseconds since the Unix epoch. */
  expires: number;
  /** Remove a publication when delivery is known to have failed. */
  release(): Promise<void>;
  url: string;
}

export interface MediaHost {
  /** Throws when public HTTPS ingress is unavailable. */
  checkAvailable(): void;
  publish(
    bytes: Uint8Array,
    options: { mime: string; ttlMs?: number },
    signal?: AbortSignal,
  ): Promise<HostedMediaReceipt>;
}

/** Recognize the file signature only. Callers decide which formats and bounds to accept. */
export function sniffImageMime(bytes: Uint8Array) {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (data.length >= 8 && data.readBigUInt64BE(0) === 0x89504e470d0a1a0an)
    return 'image/png';
  if (data.length >= 3 && data.readUInt16BE(0) === 0xffd8 && data[2] === 0xff)
    return 'image/jpeg';
  if (/^GIF8[79]a$/.test(data.toString('latin1', 0, 6))) return 'image/gif';
  if (
    data.toString('latin1', 0, 4) === 'RIFF' &&
    data.toString('latin1', 8, 12) === 'WEBP'
  )
    return 'image/webp';
}

/** Platform size metadata may be absent or malformed. */
export function attachmentSize(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

/** Return the response media type without its parameters. */
export function attachmentMime(response: Response) {
  return response.headers.get('content-type')?.split(';', 1)[0];
}

interface Dimensions {
  height: number;
  width: number;
}

/** Pixel size and format read from an image file header. */
export type ImageDimensions = Dimensions & {
  subtype: 'gif' | 'jpeg' | 'png' | 'webp';
};

function jpegSize(data: Buffer): Dimensions | undefined {
  let offset = 2;
  while (offset + 4 <= data.length && data[offset++] === 0xff) {
    while (data[offset] === 0xff) offset++;
    const marker = data[offset++];
    if (
      !marker ||
      marker === 0xda ||
      marker === 0xd9 ||
      offset + 2 > data.length
    )
      return;
    const length = data.readUInt16BE(offset);
    if (length < 2 || offset + length > data.length) return;
    if (
      marker >= 0xc0 &&
      marker <= 0xcf &&
      ![0xc4, 0xc8, 0xcc].includes(marker) &&
      length >= 8
    )
      return {
        width: data.readUInt16BE(offset + 5),
        height: data.readUInt16BE(offset + 3),
      };
    offset += length;
  }
}

function webpSize(data: Buffer): Dimensions | undefined {
  // The first chunk is the image header in all three WebP containers.
  if (data.length < 25) return;
  const length = data.readUInt32LE(16);
  if (length > data.length - 20) return;
  switch (data.toString('ascii', 12, 16)) {
    case 'VP8X':
      if (length >= 10)
        return {
          width: data.readUIntLE(24, 3) + 1,
          height: data.readUIntLE(27, 3) + 1,
        };
      return;
    case 'VP8L': {
      if (length < 5 || data[20] !== 0x2f) return;
      const bits = data.readUInt32LE(21);
      return {
        width: (bits & 0x3fff) + 1,
        height: ((bits >>> 14) & 0x3fff) + 1,
      };
    }
    case 'VP8 ':
      if (
        length >= 10 &&
        data.readUIntBE(23, 3) === 0x9d012a &&
        (data[20]! & 1) === 0
      )
        return {
          width: data.readUInt16LE(26) & 0x3fff,
          height: data.readUInt16LE(28) & 0x3fff,
        };
      return;
  }
}

/** Read the pixel size from a JPEG, PNG, GIF, or WebP header without decoding it. */
export function imageDimensions(
  bytes: Uint8Array,
): ImageDimensions | undefined {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const mime = sniffImageMime(data);
  if (
    data.length >= 24 &&
    mime === 'image/png' &&
    data.readUInt32BE(8) === 13 &&
    data.toString('ascii', 12, 16) === 'IHDR'
  )
    return {
      subtype: 'png',
      width: data.readUInt32BE(16),
      height: data.readUInt32BE(20),
    };
  if (data.length >= 10 && mime === 'image/gif')
    return {
      subtype: 'gif',
      width: data.readUInt16LE(6),
      height: data.readUInt16LE(8),
    };
  if (mime === 'image/jpeg') {
    const size = jpegSize(data);
    if (size) return { ...size, subtype: 'jpeg' };
  }
  if (mime === 'image/webp') {
    const size = webpSize(data);
    if (size) return { ...size, subtype: 'webp' };
  }
}
