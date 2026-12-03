import type {
  ChatRef,
  MediaDestination,
  MediaFile,
  OutboundMessage,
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

import { chatConfigDirectory, ToolFailure } from '@tsugimori/plugin-sdk';
import { containsMention } from '@tsugimori/scheduler';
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

import type { BeforeDelivery, Outbound, OutboundImage } from './outbound.ts';

import { findAttachments } from './attachments.ts';
import { mediaUpload, prepareAudio } from './media.ts';
import { deliveryMayHaveSucceeded } from './outbound.ts';

const string = { type: 'string', minLength: 1, maxLength: 1024 };
const id = { type: 'string', minLength: 1, maxLength: 512 };
const completeReply =
  ' If this completes your reply, finish with NO_REPLY: <short reason>. Add text only if it adds something.';
const properties = (
  properties: Record<string, unknown>,
  required: string[],
) => ({ type: 'object', properties, required, additionalProperties: false });
const attachmentSchema = properties(
  {
    messageId: id,
    index: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
  },
  ['messageId', 'index'],
);
const uploadSchema = (web: boolean, music = false) => {
  const sources = {
    path: string,
    attachment: attachmentSchema,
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
type Source =
  { attachment: { index: number; messageId: string } } | { path: string };
type ImageSource = Source | { url: string };

type QueuedUpload =
  | { caption?: string; media: readonly QueuedMedia[] }
  | { images: readonly OutboundImage[] };

interface Dependencies {
  backend(): SandboxBackend | undefined;
  outbound: Outbound;
  scope(workdir: string): SandboxSpec;
  store: Store;
  trace: Tracer;
  workdir(chat: ChatRef): Promise<string>;
}

interface Round {
  address: MediaDestination & Pick<OutboundMessage, 'allowTextMentions'>;
  beforeDelivery: BeforeDelivery;
  incognitoId?: number;
  incognitoThreadId?: number;
  onDelivery(ids: readonly string[], error?: unknown): void;
  onMedia(task: ToolContext): (upload: QueuedUpload) => void;
  onMessage(text: string, signal: AbortSignal): Promise<unknown>;
  onParts(parts: readonly SendPart[]): void;
  onProgress(text: string, signal: AbortSignal): Promise<unknown>;
  onReplyRecorded(chat: ChatRef, seq: number): void;
  sessionCommand?: 'ask' | 'btw';
  source: string;
}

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
      return { queued: true };
    }
    return result;
  };
  tools.push({
    name: 'send.message',
    description:
      'Text before tool calls is only a temporary status and is never delivered as a chat message. Use send.message when asked for a separate message first or when text should stay in the chat. Each call adds text to this turn, delivered immediately with free push or at the end of the turn otherwise. For future delivery, use schedule.create when available.' +
      completeReply,
    schema: properties({ text: string }, ['text']),
    run: (args, task) => {
      const text = (args as { text: string }).text.trim();
      if (!text) throw new ToolFailure('Message text is required');
      return current().onMessage(text, task.signal);
    },
  });
  if (canShowProgress(adapter)) {
    tools.push({
      name: 'send.progress',
      readOnly: true,
      description:
        'Show or update one short status line so the user sees what you are doing during long work. ' +
        'Use it whenever the work needs more than two tool calls or a slow command: ' +
        'call it with your first batch of tool calls, then again each time you reach a new step. ' +
        'Skip it only when you can answer after one or two quick tool calls. ' +
        'Each update states what you found so far and what you do next, with concrete names, sites or numbers, ' +
        'e.g. "Found the hololive Dreams announcement (11/28), reading it now…" or ' +
        '"The announcement has no time, checking the official X account…". ' +
        "Write it in the user's language. Do not update on every tool call, and never send empty statuses " +
        'such as "working" or "preparing". It returns at once, so call it alongside other tools. ' +
        'It is removed automatically when the task finishes. Do not use it for the answer. ' +
        'Text before tool calls is shown only as a temporary status. Use send.message for text that should stay in the chat. ' +
        'once you call this tool, only your own updates are shown.',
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
      description:
        'React with a platform-supported emoji to a message in this chat. Omit messageId to react to the triggering message.' +
        completeReply,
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
        } = current();
        const { emoji, messageId = source } = args as {
          emoji: string;
          messageId?: string;
        };
        const chat = deps.store.resolveChat(task.chat);
        const target = deps.store.getMessage(chat, messageId, '');
        if (
          !target ||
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
      description:
        'Send a sticker to this chat. Use fileId from sticker.search and include packageId when returned.' +
        completeReply,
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
      description:
        `Send audio to this chat from one source. Use ${workspaceSource}, a chat attachment, or an HTTPS URL.` +
        (voice
          ? ' Sends a voice message by default. Set music=true for an audio track.'
          : '') +
        completeReply,
      schema: uploadSchema(true, voice),
      async run(args, task) {
        const { incognitoThreadId, onMedia } = current();
        const onQueued = onMedia(task);
        const source = args as (Source | { url: string }) & { music?: boolean };
        const file =
          'url' in source
            ? await deps.outbound.fetchAudio(source.url, maxBytes, task)
            : await loadMedia(
                deps,
                adapter,
                source,
                task,
                maxBytes,
                incognitoThreadId,
              );
        const media = await deps.trace.span(
          'outbound.prepare_audio',
          { ...task.chat, taskId: task.taskId },
          () =>
            prepareAudio(file, voice && !source.music, maxBytes, task.signal),
        );
        task.signal.throwIfAborted();
        return send(
          task,
          '[audio]',
          (address, active) =>
            upload(mediaUpload(address, media, active), active),
          onQueued,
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
      description:
        `Send ${maxGroup ? `one image or several images in one message (up to ${maxGroup} per call)` : 'one image'} to this chat. Use ${workspaceSource}, a chat attachment, or an HTTP(S) URL.` +
        ' Put a short question or explanation about the images in caption instead of sending a separate message.' +
        completeReply,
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
        if (address.allowTextMentions === false && containsMention(caption))
          throw new ToolFailure(
            'Scheduled response contains an unapproved mention',
          );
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
                    incognitoThreadId,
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
          const media: QueuedMedia[] = [];
          for (const image of images) {
            const result = await deps.outbound.sendImages(
              adapter,
              { ...address, text: '' },
              [image],
              delivery,
            );
            if (!('queued' in result))
              throw new Error('Expected a queued image receipt');
            media.push(result);
          }
          onQueued({ media, caption });
          return { queued: true };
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
    const { maxBytes } = adapter.capabilities.files;
    tools.push({
      name: 'send.file',
      description:
        `Send ${adapter.kind === 'line' ? 'an MP4 video' : 'a file or MP4 video'} to this chat from one source. Use ${workspaceSource} or an attachment reference from this chat.` +
        completeReply,
      schema: uploadSchema(false),
      async run(args, task) {
        const { incognitoThreadId, onMedia } = current();
        const onQueued = onMedia(task);
        const file = await loadMedia(
          deps,
          adapter,
          args as Source,
          task,
          maxBytes,
          incognitoThreadId,
        );
        task.signal.throwIfAborted();
        return send(
          task,
          '[file]',
          (address, active) =>
            fileUpload(mediaUpload(address, { file }, active), active),
          onQueued,
        );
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
  incognitoThreadId?: number,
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
