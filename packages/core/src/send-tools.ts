import type {
  ChatRef,
  MediaDestination,
  MediaFile,
  PlatformAdapter,
  QueuedMedia,
  SandboxBackend,
  SandboxSpec,
  SendPart,
  ToolContext,
  ToolDefinition,
} from '@tsugimori/plugin-sdk';
import type { Store } from '@tsugimori/storage';
import type { Tracer } from '@tsugimori/trace';
import type { FileHandle } from 'node:fs/promises';

import {
  chatConfigDirectory,
  HostProgramMissing,
  ToolFailure,
} from '@tsugimori/plugin-sdk';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import {
  basename,
  extname,
  isAbsolute,
  posix,
  relative,
  resolve,
  sep,
} from 'node:path';

import type { AttachmentReference } from './attachments.ts';
import type { BeforeDelivery, Outbound, OutboundImage } from './outbound.ts';
import type { Runtime } from './runtime.ts';
import type { SessionCommand } from './supplements.ts';
import type { ToolDetails } from './tool-details.ts';

import {
  attachmentLabel,
  attachmentReferenceSchema,
  findAttachments,
} from './attachments.ts';
import {
  failed,
  itemFailureTrace,
  itemResults,
  runItem,
} from './batch-items.ts';
import { mediaUpload, prepareAudio } from './media.ts';
import { deliveryMayHaveSucceeded } from './outbound.ts';
import { systemMessages } from './system-messages.ts';
import { inSource } from './work-adapter.ts';

const string = { type: 'string', minLength: 1, maxLength: 1024 };
const id = { type: 'string', minLength: 1, maxLength: 512 };
const properties = (
  properties: Record<string, unknown>,
  required: string[],
) => ({ type: 'object', properties, required, additionalProperties: false });
const uploadSchema = (web: boolean, music = false) => {
  const sources = {
    path: string,
    attachment: attachmentReferenceSchema,
    ...(web && { url: { ...string, maxLength: 8192 } }),
  };
  return {
    ...properties(
      { ...sources, ...(music && { music: { type: 'boolean' } }) },
      [],
    ),
    oneOf: Object.keys(sources).map((source) => ({ required: [source] })),
  };
};
/** Audio and file uploads per call; each is a separate platform message. */
const maxUploads = 10;
const uploadsSchema = (web: boolean, music = false) =>
  properties(
    {
      items: {
        type: 'array',
        items: uploadSchema(web, music),
        minItems: 1,
        maxItems: maxUploads,
      },
    },
    ['items'],
  );
type Source = { attachment: AttachmentReference } | { path: string };
type ImageSource = Source | { url: string };

/** A send that may have reached the chat must not invite a duplicate resend. */
function deliveryFailure(cause: unknown) {
  return deliveryMayHaveSucceeded(cause)
    ? 'Delivery status unknown; check the chat before resending'
    : 'Delivery failed';
}

/** The host program whose absence failed a send, if any. */
function missingProgram(error: unknown) {
  for (let cause = error; cause instanceof Error; cause = cause.cause)
    if (cause instanceof HostProgramMissing) return cause.program;
}

function sourceLabel(source: ImageSource) {
  return 'path' in source
    ? source.path
    : 'url' in source
      ? 'URL'
      : attachmentLabel(source.attachment);
}

type QueuedUpload =
  | { caption?: string; media: readonly QueuedMedia[] }
  | { images: readonly OutboundImage[] };

interface Dependencies {
  backend(): SandboxBackend | undefined;
  outbound: Outbound;
  runtime: Pick<Runtime, 'config'>;
  scope(workdir: string): SandboxSpec;
  store: Store;
  toolDetails: Pick<ToolDetails, 'redactor'>;
  trace: Tracer;
  workdir(chat: ChatRef): Promise<string>;
}

interface Round {
  address: MediaDestination;
  beforeDelivery: BeforeDelivery;
  incognitoId?: number;
  incognitoThreadId?: number;
  onDelivery(ids: readonly string[], error?: unknown): void;
  onMedia(task: ToolContext): (upload: QueuedUpload) => void;
  onMessage(
    text: string,
    signal: AbortSignal,
    linkPreview?: boolean,
  ): Promise<unknown>;
  onParts(parts: readonly SendPart[]): void;
  onProgress(text: string, signal: AbortSignal): Promise<unknown>;
  onReplyRecorded(chat: ChatRef, seq: number): void;
  sessionCommand?: SessionCommand['mode'];
  source: string;
  /** The source chat prefix a scoped work chat turn is limited to. */
  sourcePrefix?: string;
}

type Scope = Pick<Round, 'incognitoThreadId' | 'sourcePrefix'>;

export function sendTools(
  deps: Dependencies,
  adapter: PlatformAdapter,
  round?: Round,
) {
  const tools: ToolDefinition[] = [];
  const sandboxRoot = deps.backend()?.sandboxRoot;
  const workspaceSource = sandboxRoot
    ? `a path relative to the chat workspace or an absolute path under ${sandboxRoot}/`
    : 'a path in the chat workspace';
  const current = () => {
    if (!round) throw new ToolFailure('Send tools require an active chat task');
    return round;
  };
  const hostPrograms = () =>
    systemMessages(deps.runtime.config.locale).hostPrograms;
  /** Runs one step of an item and names a missing host program in its error. */
  const namingMissing = async <T>(run: () => Promise<T>) => {
    try {
      return await run();
    } catch (error) {
      const program = missingProgram(error);
      if (program === undefined) throw error;
      throw new ToolFailure(hostPrograms().conversionNeeded(program), {
        cause: error,
      });
    }
  };
  const deliver = <T extends object>(
    task: ToolContext,
    run: () => Promise<T>,
  ) => runItem(task.signal, deliveryFailure, () => namingMissing(run));
  /** A queued receipt, noting a fallback the platform used for a missing host program. */
  const queuedResult = ({ missingProgram: program }: QueuedMedia) =>
    program === undefined
      ? { queued: true }
      : { queued: true, note: hostPrograms().previewDefault(program) };
  const send = async (
    task: ToolContext,
    text: string,
    run: Parameters<Outbound['sendMedia']>[4],
    onQueued: (upload: QueuedUpload) => void,
  ) => {
    const {
      address,
      beforeDelivery,
      incognitoId,
      incognitoThreadId,
      onDelivery,
      onParts,
      onReplyRecorded,
      sessionCommand,
      source,
    } = current();
    const result = await deps.outbound.sendMedia(
      adapter,
      { ...address, text },
      task.signal,
      task.taskId,
      run,
      onDelivery,
      {
        beforeDelivery,
        incognitoId,
        incognitoThreadId,
        onParts,
        onReplyRecorded,
        sessionCommand,
        threadReplyTo: source,
      },
    );
    if ('queued' in result) {
      onQueued({ media: [result] });
      return queuedResult(result);
    }
    return result;
  };
  /**
   * Delivers items in order and prepares the next item while the current one
   * is sent, so at most two prepared payloads are held at once. Queued media go
   * to the platform together with the reply; other platforms get one message each.
   */
  const sendItems = async <T extends ImageSource>(
    task: ToolContext,
    tool: string,
    items: readonly T[],
    text: string,
    prepareItem: (item: T) => Promise<Parameters<Outbound['sendMedia']>[4]>,
  ) => {
    const onQueued = current().onMedia(task);
    const prepare = (index: number) =>
      runItem(task.signal, 'Could not prepare this item', () =>
        namingMissing(async () => ({ run: await prepareItem(items[index]!) })),
      );
    const queued: QueuedMedia[] = [];
    const results = [];
    let next = prepare(0);
    try {
      for (let index = 0; index < items.length; index++) {
        const item = await next;
        if (index + 1 < items.length) next = prepare(index + 1);
        results.push(
          failed(item)
            ? item
            : await deliver(task, () =>
                send(task, text, item.run, (upload) => {
                  if ('media' in upload) queued.push(...upload.media);
                }),
              ),
        );
      }
    } finally {
      // An aborted delivery leaves the next preparation running; it fails on its own.
      next.catch(() => {});
    }
    if (queued.length) onQueued({ media: queued });
    const redact = deps.toolDetails.redactor();
    return {
      items: itemResults(
        results,
        (index) => sourceLabel(items[index]!),
        itemFailureTrace(deps.trace, redact, {
          ...task.chat,
          taskId: task.taskId,
          tool,
        }),
        redact,
      ),
    };
  };
  tools.push({
    name: 'send.message',
    deferred: {
      summary:
        'Send a separate chat message now, before the final reply (e.g. "tell them first, then look it up", "send that as its own message").',
    },
    description:
      'Send a separate message in this turn, delivered immediately with free push or at the end of the turn otherwise. For future delivery, use schedule.create when available.',
    schema: properties(
      {
        text: string,
        linkPreview: {
          type: 'boolean',
          description: 'false: no link previews.',
        },
      },
      ['text'],
    ),
    run: (args, task) => {
      const { linkPreview } = args as { linkPreview?: boolean; text: string };
      const text = (args as { text: string }).text.trim();
      if (!text) throw new ToolFailure('Message text is required');
      return current().onMessage(text, task.signal, linkPreview);
    },
  });
  if (canShowProgress(adapter)) {
    tools.push({
      name: 'send.progress',
      readOnly: true,
      description:
        'Show or update one short status line of what you are doing. ' +
        'When the work needs more than two tool calls or a slow command, call it with your first batch of tool calls, then at each new step, not on every call. ' +
        'Each update says what you found and what you do next, with concrete names, sites or numbers, in the user’s language, ' +
        'e.g. "The release notes (11/28) give no time, checking the official account…"; never send empty statuses such as "working". ' +
        'It returns at once, so call it alongside other tools. It is removed when the task finishes, so do not use it for the answer. ' +
        'Once you call it, only your own updates are shown.',
      schema: properties({ text: { ...string, maxLength: 160 } }, ['text']),
      run: (args, task) => {
        const text = (args as { text: string }).text
          .replace(/\s+/gu, ' ')
          .trim();
        if (!text) throw new ToolFailure('Progress text is required');
        return current().onProgress(text, task.signal);
      },
    });
  }
  if (adapter.capabilities.reactions && adapter.sendReaction) {
    const react = adapter.sendReaction.bind(adapter);
    tools.push({
      name: 'send.reaction',
      deferred: {
        summary:
          'React to a message with an emoji (e.g. "give it a thumbs up", "react with a heart").',
      },
      description:
        'React with a platform-supported emoji to a message in this chat. Omit messageId to react to the triggering message.',
      schema: properties(
        { emoji: { ...string, maxLength: 32 }, messageId: id },
        ['emoji'],
      ),
      async run(args, task) {
        const {
          address,
          beforeDelivery,
          source,
          incognitoThreadId,
          onDelivery,
          sourcePrefix,
        } = current();
        const { emoji, messageId = source } = args as {
          emoji: string;
          messageId?: string;
        };
        const chat = deps.store.resolveChat(task.chat);
        const target = deps.store.getMessage(chat, messageId, '');
        if (
          !target ||
          !inSource(messageId, sourcePrefix) ||
          !deps.store.messageVisible(chat, messageId, '', incognitoThreadId) ||
          target.threadId !== (address.threadId ?? null) ||
          deps.store.resolveChat({
            adapterId: adapter.id,
            chatId: address.chatId,
          }).chatId !== address.chatId
        )
          throw new ToolFailure(
            'Reaction target is unavailable in this conversation',
          );
        task.signal.throwIfAborted();
        let endDelivery: ReturnType<typeof beforeDelivery> | undefined;
        try {
          await deps.outbound.taskCall(
            adapter,
            address.chatId,
            task.signal,
            (active) => {
              endDelivery = beforeDelivery();
              return deps.trace.span(
                'outbound.agent_reaction',
                { ...chat, taskId: task.taskId },
                () => react({ ...address, emoji, messageId }, active),
              );
            },
          );
        } catch (error) {
          if (endDelivery) {
            endDelivery(deliveryMayHaveSucceeded(error));
            onDelivery([], error);
          }
          throw error;
        }
        endDelivery?.(true);
        onDelivery([messageId]);
        return { messageId };
      },
    });
  }
  if (adapter.capabilities.stickers && adapter.sendSticker) {
    const sticker = adapter.sendSticker.bind(adapter);
    tools.push({
      name: 'send.sticker',
      deferred: {
        summary:
          'Send a sticker found with sticker.search (e.g. "send a sticker", "reply with something cute").',
      },
      description:
        'Send a sticker to this chat. Use fileId from sticker.search and include packageId when returned.',
      schema: properties({ fileId: id, packageId: id }, ['fileId']),
      run: (args, task) => {
        const { fileId, packageId } = args as {
          fileId: string;
          packageId?: string;
        };
        return send(
          task,
          '[sticker]',
          (address, active) =>
            sticker({ ...address, fileId, packageId }, active),
          current().onMedia(task),
        );
      },
    });
  }
  if (adapter.sendAudio) {
    const upload = adapter.sendAudio.bind(adapter);
    const { maxBytes = 20 * 1024 ** 2, voice = false } =
      adapter.capabilities.audio ?? {};
    tools.push({
      name: 'send.audio',
      deferred: {
        summary:
          'Send voice messages or audio tracks to this chat (e.g. "send it as a voice message", "post the song").',
      },
      description:
        `Send audio to this chat. Pass items with one source each, up to ${maxUploads} per call: ${workspaceSource}, a chat attachment, or an HTTPS URL.` +
        (voice
          ? ' Each item is a voice message by default. Set music=true on an item for an audio track.'
          : '') +
        ' Items are sent in order. An item that fails has an error in the results, and the call fails only when every item fails.',
      schema: uploadsSchema(true, voice),
      run(args, task) {
        const scope = current();
        const { items } = args as {
          items: (ImageSource & { music?: boolean })[];
        };
        return sendItems(
          task,
          'send.audio',
          items,
          '[audio]',
          async (source) => {
            const file =
              'url' in source
                ? await deps.outbound.fetchAudio(source.url, maxBytes, task)
                : await loadMedia(deps, adapter, source, task, maxBytes, scope);
            const media = await deps.trace.span(
              'outbound.prepare_audio',
              { ...task.chat, taskId: task.taskId },
              () =>
                prepareAudio(
                  file,
                  voice && !source.music,
                  maxBytes,
                  task.signal,
                ),
            );
            return (address, active) =>
              upload(mediaUpload(address, media, active), active);
          },
        );
      },
    });
  }
  if (adapter.capabilities.images && adapter.sendImage) {
    const { maxBytes, maxGroup, maxCaption, queued } =
      adapter.capabilities.images;
    const sourceSchema = uploadSchema(true);
    tools.push({
      name: 'send.image',
      deferred: {
        summary:
          'Send images to this chat from the workspace, an attachment, or a URL (e.g. "show me the picture", "send the screenshot", "post the chart").',
      },
      description: `Send ${maxGroup ? `one image or several images in one message (up to ${maxGroup} per call)` : 'one image'} to this chat. Use ${workspaceSource}, a chat attachment, or an HTTP(S) URL.`,
      schema: {
        ...sourceSchema,
        properties: {
          ...sourceSchema.properties,
          caption: { type: 'string' },
          ...(maxGroup && {
            images: {
              type: 'array',
              items: sourceSchema,
              minItems: 1,
              maxItems: maxGroup,
            },
          }),
        },
        oneOf: [
          ...sourceSchema.oneOf,
          ...(maxGroup ? [{ required: ['images'] }] : []),
        ],
      },
      async run(args, task) {
        const {
          address,
          beforeDelivery,
          incognitoId,
          incognitoThreadId,
          onDelivery,
          onMedia,
          onMessage,
          onParts,
          onReplyRecorded,
          sessionCommand,
          source,
        } = current();
        const input = args as (ImageSource | { images: ImageSource[] }) & {
          caption?: string;
        };
        const sources = 'images' in input ? input.images : [input];
        if (!sources.length || sources.length > (maxGroup ?? 1))
          throw new ToolFailure(`Send up to ${maxGroup ?? 1} images per call`);
        const caption = input.caption?.trim() ?? '';
        const onQueued = onMedia(task);
        const images: OutboundImage[] = [];
        for (const source of sources) {
          images.push(
            'url' in source
              ? await deps.outbound.fetchImage(source.url, maxBytes, task)
              : {
                  file: await loadMedia(
                    deps,
                    adapter,
                    source,
                    task,
                    maxBytes,
                    current(),
                  ),
                },
          );
        }
        task.signal.throwIfAborted();
        const delivery = {
          beforeDelivery,
          incognitoId,
          incognitoThreadId,
          onDelivery,
          onParts,
          onReplyRecorded,
          sessionCommand,
          signal: task.signal,
          taskId: task.taskId,
          threadReplyTo: source,
        };
        if (queued) {
          // Each image is its own platform message, so one failure leaves the others queued.
          const media: QueuedMedia[] = [];
          const results = [];
          for (const image of images)
            results.push(
              await deliver(task, async () => {
                const result = await deps.outbound.sendImages(
                  adapter,
                  { ...address, text: '' },
                  [image],
                  delivery,
                );
                if (!('queued' in result))
                  throw new Error('Expected a queued image receipt');
                media.push(result);
                return queuedResult(result);
              }),
            );
          if (media.length) onQueued({ media, caption });
          const redact = deps.toolDetails.redactor();
          const items = itemResults(
            results,
            (index) => sourceLabel(sources[index]!),
            itemFailureTrace(deps.trace, redact, {
              ...task.chat,
              taskId: task.taskId,
              tool: 'send.image',
            }),
            redact,
          );
          if (items.every((item) => !('error' in item) && !('note' in item)))
            return { queued: true };
          return 'images' in input ? { items } : items[0]!;
        }
        if (!caption && maxCaption !== undefined) {
          onQueued({
            images: images.map((image) => ({ ...image, id: randomUUID() })),
          });
          return { queued: true };
        }
        const message = {
          ...address,
          text: caption,
          format: 'markdown' as const,
        };
        const fits = deps.outbound.canCaption(adapter, message);
        const result = await deps.outbound.sendImages(
          adapter,
          { ...message, text: fits ? caption : '' },
          images,
          delivery,
        );
        if (caption && !fits) await onMessage(caption, task.signal);
        return result;
      },
    });
  }
  const fileUpload = adapter.sendFile?.bind(adapter);
  if (adapter.capabilities.files && fileUpload) {
    const { maxBytes, mp4Only } = adapter.capabilities.files;
    tools.push({
      name: 'send.file',
      deferred: {
        summary:
          'Send files or MP4 videos to this chat (e.g. "send me the file", "give me the PDF", "upload the video").',
      },
      description:
        `Send ${mp4Only ? 'MP4 videos' : 'files or MP4 videos'} to this chat. Pass items with one source each, up to ${maxUploads} per call: ${workspaceSource} or an attachment reference from this chat.` +
        ' Items are sent in order. An item that fails has an error in the results, and the call fails only when every item fails.',
      schema: uploadsSchema(false),
      run(args, task) {
        const scope = current();
        const { items } = args as { items: Source[] };
        return sendItems(task, 'send.file', items, '[file]', async (source) => {
          const file = await loadMedia(
            deps,
            adapter,
            source,
            task,
            maxBytes,
            scope,
          );
          return (address, active) =>
            fileUpload(mediaUpload(address, { file }, active), active);
        });
      },
    });
  }
  return tools;
}

async function loadMedia(
  deps: Dependencies,
  adapter: PlatformAdapter,
  source: Source,
  { chat, signal }: ToolContext,
  limit: number,
  { incognitoThreadId, sourcePrefix }: Scope,
): Promise<MediaFile> {
  const error = () =>
    new ToolFailure(
      `Media exceeds the platform's ${limit / 1024 ** 2} MB size limit`,
    );
  if ('attachment' in source) {
    const { index, messageId } = source.attachment;
    const items = findAttachments(
      deps.store,
      deps.store.resolveChat(chat),
      messageId,
      '',
      undefined,
      incognitoThreadId,
      sourcePrefix,
    );
    const attachment = items.find(
      (item) => item.attachment.index === index,
    )?.attachment;
    if (!attachment)
      throw new ToolFailure('Attachment not found in this conversation');
    if (!attachment.fileId || !adapter.downloadAttachment)
      throw new ToolFailure(
        'The platform does not provide a download for this attachment',
      );
    if ((attachment.size ?? 0) > limit) throw error();
    const content = await adapter.downloadAttachment(attachment, signal, limit);
    if (content.bytes.byteLength > limit) throw error();
    return namedFile(
      content.bytes,
      attachment.name ?? 'attachment',
      content.mime ?? attachment.mime,
    );
  }
  const workdir = await deps.workdir(chat);
  const scope = deps.scope(workdir);
  return readWorkspaceMedia(
    scope,
    source.path,
    deps.backend()?.sandboxRoot,
    limit,
    signal,
    error,
  );
}

const mediaTypes = new Map([
  ['.jpeg', 'image/jpeg'],
  ['.jpg', 'image/jpeg'],
  ['.png', 'image/png'],
  ['.webp', 'image/webp'],
  ['.mp4', 'video/mp4'],
  ['.pdf', 'application/pdf'],
]);

function namedFile(bytes: Uint8Array, name: string, mime?: string): MediaFile {
  const extension = extname(name).toLowerCase();
  const isMp4 =
    bytes.length >= 12 &&
    Buffer.from(bytes.buffer, bytes.byteOffset + 4, 4).toString('ascii') ===
      'ftyp';
  return {
    bytes,
    name: basename(name).replace(/[\x00-\x1f\x7f]/g, '_') || 'attachment',
    mime: isMp4
      ? 'video/mp4'
      : mime && mime !== 'application/octet-stream'
        ? mime
        : mediaTypes.get(extension),
  };
}

function inside(root: string, path: string) {
  const child = relative(root, path);
  return !isAbsolute(child) && child !== '..' && !child.startsWith('..' + sep);
}

async function readWorkspaceMedia(
  scope: SandboxSpec,
  path: string,
  sandboxRoot: string | undefined,
  limit: number,
  signal: AbortSignal,
  limitError: () => ToolFailure,
) {
  const { workdir, denyRead } = scope;
  const allowed = (root: string, candidate: string) =>
    candidate !== root &&
    inside(root, candidate) &&
    !denyRead.some((denied) => inside(denied, candidate)) &&
    !relative(root, candidate)
      .split(sep)
      .some(
        (part) =>
          part === chatConfigDirectory || part === '.env' || part === '.git',
      );
  const unavailable = () =>
    new ToolFailure(
      'File is outside the accessible chat workspace or is unavailable',
    );
  let workspacePath = path;
  if (
    sandboxRoot &&
    (path === sandboxRoot || path.startsWith(`${sandboxRoot}/`))
  ) {
    workspacePath = posix.relative(sandboxRoot, path);
    if (workspacePath === '..' || workspacePath.startsWith('../'))
      throw unavailable();
  }
  const target = resolve(workdir, workspacePath);
  if (
    path.includes('\0') ||
    /^[a-z][a-z\d+.-]*:\/\//i.test(path) ||
    !allowed(workdir, target)
  )
    throw unavailable();
  let file: FileHandle | undefined;
  try {
    signal.throwIfAborted();
    const root = await realpath(workdir);
    const real = await realpath(target);
    if (
      !allowed(root, real) ||
      real !== resolve(root, relative(workdir, target))
    )
      throw unavailable();
    file = await open(
      real,
      constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
    );
    if (process.platform === 'linux') {
      // Verify the open inode after resolving the path to close the ancestor-symlink race.
      const opened = await realpath(`/proc/self/fd/${file.fd}`);
      if (opened !== real) throw unavailable();
    }
    const stats = await file.stat();
    if (!stats.isFile() || stats.nlink !== 1) throw unavailable();
    if (stats.size > limit) throw limitError();
    const bytes = Buffer.alloc(stats.size + 1);
    let size = 0;
    while (size < bytes.length) {
      signal.throwIfAborted();
      const { bytesRead } = await file.read(
        bytes,
        size,
        Math.min(64 * 1024, bytes.length - size),
        size,
      );
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size > stats.size)
      throw new ToolFailure('File changed while it was being read. Try again.');
    return namedFile(bytes.subarray(0, size), basename(target));
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof ToolFailure) throw error;
    throw unavailable();
  } finally {
    await file?.close();
  }
}

/** Whether one status message can be sent, edited and removed. */
export function canShowProgress(adapter: PlatformAdapter) {
  return Boolean(
    (adapter.capabilities.outboundPush ?? 'free') === 'free' &&
    adapter.editMessage &&
    adapter.deleteMessage,
  );
}

/** Fits model text into one status line. */
export function progressLine(text: string) {
  const line = text.replace(/\s+/gu, ' ').trim();
  return line.length > progressMaxLength
    ? line.slice(0, progressMaxLength - 1).trimEnd() + '…'
    : line;
}

const progressMaxLength = 160;
