import type {
  ContextBlock,
  InboundAttachment,
  PlatformAdapter,
  PlatformCapabilities,
  ToolContext,
  ToolDefinition,
} from '@tsugimori/plugin-sdk';
import type { MessageRecord, Store } from '@tsugimori/storage';
import type { Tracer } from '@tsugimori/trace';

import { albumAttachments } from '@tsugimori/context';
import {
  mediaExtensions,
  safeExtension,
  writeDownloadFile,
} from '@tsugimori/egress/download-file';
import { ToolFailure } from '@tsugimori/plugin-sdk';

import {
  itemFailureTrace,
  itemResults,
  mapLimit,
  maxBatchItems,
  runItem,
} from './batch-items.ts';
import { inSource } from './work-adapter.ts';

/** Downloads per `attachment.get` call that run at once, to bound memory and platform requests. */
const parallelDownloads = 3;

export interface AttachmentReference {
  index: number;
  messageId: string;
}

export const attachmentReferenceSchema = {
  type: 'object',
  properties: {
    messageId: { type: 'string', minLength: 1, maxLength: 512 },
    index: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
  },
  required: ['messageId', 'index'],
  additionalProperties: false,
};

export function visual(
  attachment: Pick<
    InboundAttachment,
    'kind' | 'mime' | 'name' | 'stickerFormat'
  >,
) {
  return (
    attachment.kind === 'image' ||
    (attachment.kind === 'file' &&
      (/^image\/(?:jpeg|png|webp|gif|bmp|tiff|avif|heic)$/i.test(
        attachment.mime ?? '',
      ) ||
        ((!attachment.mime || attachment.mime === 'application/octet-stream') &&
          /\.(?:jpe?g|png|webp|gif|bmp|tiff?|avif|heic)$/i.test(
            attachment.name ?? '',
          )))) ||
    (attachment.kind === 'sticker' && Boolean(attachment.stickerFormat))
  );
}

/** A sticker the adapter can fetch from its sticker ID alone, without a file ID. */
function stickerById(
  capabilities: PlatformCapabilities,
  attachment: Pick<InboundAttachment, 'kind' | 'stickerId'>,
) {
  return (
    capabilities.stickerDownloadById === true &&
    attachment.kind === 'sticker' &&
    Boolean(attachment.stickerId)
  );
}

/** Whether the adapter can download this attachment's content. */
export function attachmentDownloadable(
  adapter: Pick<PlatformAdapter, 'capabilities'>,
  attachment: Pick<InboundAttachment, 'fileId' | 'kind' | 'stickerId'>,
) {
  return (
    Boolean(attachment.fileId) || stickerById(adapter.capabilities, attachment)
  );
}

export type QuotedAttachmentSources = Map<string, Set<number>>;

export function rememberQuotedAttachments(
  sources: QuotedAttachmentSources,
  message: ContextBlock['message'],
  seq: number,
) {
  for (const target of message?.replyTo?.replyChain ?? []) {
    if (!target.attachments) continue;
    let quoting = sources.get(target.id);
    if (!quoting) sources.set(target.id, (quoting = new Set()));
    quoting.add(seq);
  }
}

export function attachmentTool(
  {
    redact,
    store,
    trace,
    workdir,
  }: {
    redact(text: string): string;
    store: Store;
    trace: Pick<Tracer, 'record'>;
    workdir(chat: Pick<MessageRecord, 'adapterId' | 'chatId'>): Promise<string>;
  },
  adapter: PlatformAdapter,
  temporaryFiles?: Set<string>,
  quotedSources?: QuotedAttachmentSources,
  incognitoThreadId?: number,
  sourcePrefix?: string,
): ToolDefinition {
  const download = async (
    { messageId, index }: AttachmentReference,
    { chat, signal }: Pick<ToolContext, 'chat' | 'signal'>,
  ) => {
    const attachment = findAttachments(
      store,
      chat,
      messageId,
      '',
      quotedSources,
      incognitoThreadId,
      sourcePrefix,
    ).find((item) => item.attachment.index === index)?.attachment;
    if (!attachment)
      throw new ToolFailure('Attachment not found in this conversation');
    if (
      !adapter.downloadAttachment ||
      !attachmentDownloadable(adapter, attachment)
    )
      throw new ToolFailure(
        'The platform does not provide a download for this attachment',
      );
    const { bytes, mime } = await adapter.downloadAttachment(
      attachment,
      signal,
    );
    signal.throwIfAborted();
    const contentType = mime ?? attachment.mime ?? 'application/octet-stream';
    const ephemeral =
      incognitoThreadId !== undefined ||
      store.getChat(chat)?.incognitoId != null ||
      visual({ ...attachment, mime: contentType }) ||
      contentType.startsWith('image/');
    if (ephemeral && !temporaryFiles)
      throw new ToolFailure('Temporary downloads require an active chat task');
    const suffix =
      safeExtension(attachment.name ?? '') ||
      mediaExtensions.get(contentType) ||
      '';
    const path = await writeDownloadFile(
      await workdir(chat),
      'attachment-',
      suffix,
      bytes,
      signal,
      ephemeral ? temporaryFiles : undefined,
    );
    return { path, mime: contentType, size: bytes.byteLength };
  };
  return {
    name: 'attachment.get',
    deferred: {
      summary:
        'Download a file, photo, or other attachment from this chat into the workspace to open it (e.g. "look at the PDF I sent earlier", "what was in that file").',
    },
    readOnly: true,
    description: `Download attachments from this conversation into the chat workspace. Pass items with a message ID and attachment index from chat history, up to ${maxBatchItems} per call. Results follow the order of items. An item that cannot be downloaded has an error instead of a path, and the call fails only when every item fails. Image files are available until the task ends.`,
    schema: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          items: attachmentReferenceSchema,
          minItems: 1,
          maxItems: maxBatchItems,
        },
      },
      required: ['items'],
      additionalProperties: false,
    },
    async run(args, { chat, signal, taskId }) {
      const { items } = args as { items: AttachmentReference[] };
      const context = { chat: store.resolveChat(chat), signal };
      const results = await mapLimit(items, parallelDownloads, (item) =>
        runItem(signal, 'Attachment download failed', async () => ({
          ...item,
          ...(await download(item, context)),
        })),
      );
      return {
        items: itemResults(
          results,
          (index) => attachmentLabel(items[index]!),
          itemFailureTrace(trace, redact, {
            ...context.chat,
            taskId,
            tool: 'attachment.get',
          }),
          redact,
        ).map((result, index) =>
          'error' in result ? { ...items[index]!, ...result } : result,
        ),
      };
    },
  };
}

export function attachmentLabel({ messageId, index }: AttachmentReference) {
  return `Attachment ${index} of message ${messageId}`;
}

export function findAttachments(
  store: Store,
  chat: Pick<MessageRecord, 'adapterId' | 'chatId'>,
  id: string,
  migratedFromChatId = '',
  quotedSources?: QuotedAttachmentSources,
  incognitoThreadId?: number,
  sourcePrefix?: string,
) {
  // A turn limited to one source chat cannot reach other chats' messages.
  if (!inSource(id, sourcePrefix)) return [];
  const row =
    store.getMessage(chat, id, migratedFromChatId, false) ??
    (migratedFromChatId === ''
      ? store.getMessage(chat, id, undefined, false)
      : undefined);
  const sourceChatId = row?.migratedFromChatId ?? migratedFromChatId;
  const threadAttachments = () => {
    for (const sourceSeq of quotedSources?.get(id) ?? []) {
      const quoted = store.quotedAttachmentMessage(
        chat,
        id,
        sourceChatId,
        sourceSeq,
        incognitoThreadId,
      );
      const target = quoted?.metadata?.replyTo?.replyChain?.find(
        (part) => part.id === id,
      );
      if (target?.attachments) return target.attachments;
    }
  };
  const items = (attachments: readonly InboundAttachment[] = []) =>
    attachments.map((attachment) => ({
      attachment,
      id,
      albumFirstSeq: undefined,
    }));
  if (
    row?.deleted ||
    !store.messageVisible(chat, id, sourceChatId, incognitoThreadId) ||
    store.isSetupSecret(chat, id, sourceChatId)
  )
    return items(threadAttachments());
  const albumId = row?.albumId;
  if (albumId) {
    const members = store.messageAlbum(
      chat,
      albumId,
      row.migratedFromChatId,
      incognitoThreadId,
    );
    if (members.length)
      return albumAttachments(members).map(({ attachment }) => ({
        albumFirstSeq: members[0]?.seq,
        attachment,
        id,
      }));
  }
  const stored = row?.metadata?.attachments;
  if (stored?.length) return items(stored);
  return items(
    store.quotedAttachmentMessage(
      chat,
      id,
      sourceChatId,
      undefined,
      incognitoThreadId,
    )?.metadata?.replyTo?.attachments ?? threadAttachments(),
  );
}

export function turnAttachments(
  store: Store,
  chat: Pick<MessageRecord, 'adapterId' | 'chatId'>,
  capabilities: PlatformCapabilities,
  blocks: readonly ContextBlock[],
  migratedFromChatId: string,
  afterSeq: number | undefined,
  includeReplies: boolean,
  quotedSources: QuotedAttachmentSources,
  incognitoThreadId?: number,
) {
  // Some stickers carry only a sticker ID without a format; the adapter can still fetch them.
  const isVisual = (attachment: InboundAttachment) =>
    visual(attachment) || stickerById(capabilities, attachment);
  const ids = new Map<string, Set<number>>();
  for (const { message } of blocks) {
    for (const part of [
      message,
      includeReplies ? message?.replyTo : undefined,
      ...(message?.replyTo?.replyChain?.filter(
        (part) =>
          part.attachments !== undefined &&
          (includeReplies ||
            !store.messageVisible(
              chat,
              part.id,
              migratedFromChatId,
              incognitoThreadId,
            )),
      ) ?? []),
    ]) {
      if (part?.id === undefined) continue;
      for (const attachment of part.attachments ?? []) {
        if (!isVisual(attachment)) continue;
        let described = ids.get(part.id);
        if (!described) ids.set(part.id, (described = new Set()));
        if (attachment.kind === 'sticker' && attachment.description)
          described.add(attachment.index);
      }
    }
  }
  const groups = new Set<number>();
  return [...ids].flatMap(([id, described]) => {
    const items = findAttachments(
      store,
      chat,
      id,
      migratedFromChatId,
      quotedSources,
      incognitoThreadId,
    );
    const album = items[0]?.albumFirstSeq;
    const images = items.filter(
      ({ attachment }) =>
        isVisual(attachment) &&
        !described.has(attachment.index) &&
        attachmentDownloadable({ capabilities }, attachment),
    );
    if (album === undefined) return images;
    if (groups.has(album) || (afterSeq !== undefined && album <= afterSeq))
      return [];
    groups.add(album);
    return images.slice(0, 4);
  });
}
