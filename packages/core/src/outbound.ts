import type {
  ApprovalReaction,
  ChatRef,
  MediaDestination,
  MediaReceipt,
  MessageTarget,
  OutboundMessage,
  OutboundPart,
  PlatformAdapter,
  QueuedMedia,
  SendPart,
  SendReceipt,
} from '@tsugimori/plugin-sdk';
import type { Store, TaskRecord } from '@tsugimori/storage';
import type { Tracer } from '@tsugimori/trace';

import { retryableSend, SendFailure, ToolFailure } from '@tsugimori/plugin-sdk';

import type { HookRunner, Logger } from './hooks.ts';
import type { WebImage, WebImageNetwork } from './web-image.ts';

import { untilAborted } from './abort.ts';
import { replaceMarkdownImages } from './markdown-images.ts';
import { mediaUpload } from './media.ts';
import { OutboundRate, type RateOptions } from './outbound-rate.ts';
import { fetchWebAudio, fetchWebImage } from './web-image.ts';

export function conversationId({
  chatId,
  threadId,
}: {
  chatId: string;
  threadId?: string;
}) {
  return threadId === undefined ? chatId : `${chatId}_${threadId}`;
}

interface OutboundDependencies {
  hooks: HookRunner;
  log: Logger;
  store: Store;
  trace: Tracer;
  webImageNetwork?: WebImageNetwork;
}

interface ReplyRecording {
  incognitoId?: number;
  incognitoThreadId?: number;
  sessionCommand?: 'ask' | 'btw';
  threadReplyTo?: string;
}

export type BeforeDelivery = () => (committed: boolean) => void;

export function deliveryMayHaveSucceeded(error: unknown) {
  return error instanceof SendFailure
    ? error.deliveryUnknown || error.parts.length > 0
    : !retryableSend(error);
}

interface SendOptions extends ReplyRecording {
  beforeDelivery?: BeforeDelivery;
  completeTask?: boolean;
  intermediate?: boolean;
  media?: readonly QueuedMedia[];
  onDelivery?(messageIds: readonly string[], error?: unknown): void;
  onParts?(parts: readonly SendPart[], error?: unknown): void;
  onReceipt?(receipt: SendReceipt): void;
  parts?: readonly OutboundPart[];
  scheduled?: boolean;
  sessionBoundary?: boolean;
  signal?: AbortSignal;
  singleReply?: boolean;
  taskId?: string;
}

export class Outbound {
  readonly #deps: OutboundDependencies;
  readonly #approvalReactions = new Map<string, Promise<boolean>>();
  readonly #rate = new OutboundRate();

  constructor(deps: OutboundDependencies) {
    this.#deps = deps;
  }

  taskCall<T>(
    adapter: PlatformAdapter,
    chatId: string,
    signal: AbortSignal,
    run: (signal: AbortSignal, deadline: number) => Promise<T>,
    options?: RateOptions<T>,
  ) {
    return this.#rate.run(adapter, chatId, signal, run, options);
  }

  async sendProgress(
    adapter: PlatformAdapter,
    message: OutboundMessage,
    signal: AbortSignal,
    taskId: string,
  ): Promise<MessageTarget[]> {
    const address = this.#address(adapter, message);
    const { chatId, threadId } = address;
    const attrs = { adapterId: adapter.id, chatId, taskId };
    let parts: readonly Pick<SendPart, 'chatId' | 'messageId'>[];
    let attempted = false;
    try {
      const receipt = await this.taskCall(
        adapter,
        chatId,
        signal,
        (active, deadline) => {
          attempted = true;
          return this.#deps.trace.span('outbound.progress_send', attrs, () =>
            adapter.send(address, { deadline, signal: active }),
          );
        },
        { keepReceipt: true, timeoutMs: 10_000 },
      );
      parts = receipt.parts?.length ? receipt.parts : [receipt];
    } catch (error) {
      if (
        attempted &&
        deliveryMayHaveSucceeded(error) &&
        (!(error instanceof SendFailure) || error.deliveryUnknown)
      )
        this.#deps.log({
          level: 'warn',
          event: 'outbound.progress_send_unknown',
          ...attrs,
        });
      if (!(error instanceof SendFailure) || !error.parts.length) throw error;
      parts = error.parts;
    }
    return parts.map((part) =>
      part.chatId === undefined
        ? { chatId, messageId: part.messageId, threadId }
        : { chatId: part.chatId, messageId: part.messageId },
    );
  }

  reactToApproval(
    adapter: PlatformAdapter,
    source: ChatRef &
      Pick<TaskRecord, 'id' | 'sourceChatId' | 'sourceMessageId'>,
    reaction: ApprovalReaction,
  ) {
    const { id: taskId, sourceMessageId } = source;
    const setReaction = adapter.setApprovalReaction?.bind(adapter);
    if (!setReaction || sourceMessageId.startsWith('schedule:'))
      return Promise.resolve(false);
    const { log, store, trace } = this.#deps;
    const attrs = {
      adapterId: adapter.id,
      chatId: source.chatId,
      taskId,
      reaction,
    };
    const previous = this.#approvalReactions.get(taskId) ?? Promise.resolve();
    const update = previous
      .then(async () => {
        try {
          return await trace.span('approval.reaction', attrs, async () => {
            const current = store.getTask(taskId) ?? source;
            const chat = store.resolveChat(current);
            if (current.sourceChatId || chat.chatId !== current.chatId)
              return false;
            const message = store.getMessage(chat, sourceMessageId, '');
            const address = store.deliveryAddress(chat);
            if (!message || message.deleted || !address) return false;
            const signal = AbortSignal.timeout(5_000);
            await untilAborted(signal, () =>
              setReaction(
                { chatId: address.chatId, messageId: sourceMessageId },
                reaction,
                signal,
              ),
            );
            return true;
          });
        } catch {
          log({ level: 'error', event: 'approval.reaction_failed', ...attrs });
          return false;
        }
      })
      .finally(() => {
        if (this.#approvalReactions.get(taskId) === update)
          this.#approvalReactions.delete(taskId);
      });
    this.#approvalReactions.set(taskId, update);
    return update;
  }

  async sendSecret(adapter: PlatformAdapter, message: OutboundMessage) {
    const { log, store, trace } = this.#deps;
    const chat = { adapterId: adapter.id, chatId: conversationId(message) };
    const mark = (parts: readonly Pick<SendPart, 'chatId' | 'messageId'>[]) => {
      for (const { chatId, messageId } of parts)
        store.markSetupSecret(
          chatId === undefined ? chat : { ...chat, chatId },
          messageId,
        );
    };
    // Send directly so the secret and provider receipt stay out of hooks and history.
    let receipt: SendReceipt;
    try {
      receipt = await trace.span('outbound.secret', chat, () =>
        adapter.send(message),
      );
    } catch (error) {
      if (error instanceof SendFailure) mark(error.parts);
      log({ level: 'warn', event: 'outbound.secret_failed', ...chat });
      return false;
    }
    mark(receipt.parts?.length ? receipt.parts : [receipt]);
    return true;
  }

  #address<T extends MediaDestination>(
    adapter: PlatformAdapter,
    message: T,
  ): T {
    const { chatId } = this.#deps.store.resolveChat({
      adapterId: adapter.id,
      chatId: message.chatId,
    });
    return chatId === message.chatId
      ? message
      : { ...message, chatId, replyTo: undefined, threadId: undefined };
  }

  #recordParts(
    adapterId: string,
    message: MediaDestination,
    parts: readonly SendPart[],
    attrs: Parameters<Tracer['span']>[1],
    {
      completedTaskId,
      incognitoId,
      incognitoThreadId,
      sessionBoundary,
      sessionCommand,
      threadReplyTo,
    }: ReplyRecording & {
      completedTaskId?: string;
      sessionBoundary?: boolean;
    } = {},
  ) {
    const { store, trace } = this.#deps;
    trace.span('outbound.record', attrs, () => {
      for (const [index, part] of parts.entries()) {
        const address =
          part.chatId === undefined ? message : { chatId: part.chatId };
        store.recordOutbound(
          {
            adapterId,
            chatId: conversationId(address),
            incognitoId,
            messageId: part.messageId,
            direction: 'outbound',
            userId: null,
            replyTo: address.replyTo ?? threadReplyTo ?? null,
            threadId: address.threadId ?? null,
            text: part.text,
            raw: part.raw ?? null,
            ...((sessionBoundary ||
              sessionCommand ||
              incognitoThreadId !== undefined) && {
              metadata: {
                askReply: sessionCommand === 'ask' || undefined,
                sessionBoundary,
                sideQuestion: sessionCommand === 'btw' || undefined,
                incognitoThread: incognitoThreadId !== undefined || undefined,
              },
            }),
          },
          index === parts.length - 1 ? completedTaskId : undefined,
        );
      }
    });
  }

  #lateDelivery(
    adapterId: string,
    message: OutboundMessage,
    attrs: Parameters<Tracer['span']>[1],
    options: ReplyRecording &
      Pick<SendOptions, 'onDelivery' | 'onParts' | 'sessionBoundary'>,
  ) {
    return (result: PromiseSettledResult<MediaReceipt>) => {
      let parts: readonly SendPart[];
      if (result.status === 'rejected') {
        if (!(result.reason instanceof SendFailure)) return;
        parts = result.reason.parts;
      } else {
        const receipt = result.value;
        if ('queued' in receipt) return;
        parts = receipt.parts?.length
          ? receipt.parts
          : [{ ...receipt, text: message.text }];
      }
      if (!parts.length) return;
      try {
        this.#recordParts(adapterId, message, parts, attrs, options);
        options.onDelivery?.(parts.map(({ messageId }) => messageId));
        options.onParts?.(parts);
      } catch {
        this.#deps.log({
          level: 'warn',
          event: 'outbound.late_receipt_record_failed',
          ...attrs,
        });
      }
    };
  }

  async sendMedia(
    adapter: PlatformAdapter,
    message: OutboundMessage,
    signal: AbortSignal,
    taskId: string,
    run: (
      address: MediaDestination,
      signal: AbortSignal,
    ) => Promise<MediaReceipt>,
    onDelivery?: (ids: readonly string[], error?: unknown) => void,
    options: ReplyRecording & {
      beforeDelivery?: BeforeDelivery;
      onParts?: SendOptions['onParts'];
      reply?: 'part' | 'last';
    } = {},
  ) {
    const { hooks, store, trace } = this.#deps;
    const threadReplyTo =
      options.incognitoThreadId === undefined
        ? undefined
        : (options.threadReplyTo ?? message.replyTo);
    message = this.#address(adapter, message);
    const chat = { adapterId: adapter.id, chatId: conversationId(message) };
    const incognitoId =
      options.incognitoThreadId ??
      options.incognitoId ??
      store.getChat(chat)?.incognitoId ??
      undefined;
    const recording = {
      incognitoId,
      incognitoThreadId: options.incognitoThreadId,
      sessionCommand: options.sessionCommand,
      threadReplyTo,
    };
    const attrs = { ...chat, taskId };
    await hooks.emit('outbound.before', { chat, message });
    signal.throwIfAborted();
    let receipt: MediaReceipt;
    let endDelivery: ReturnType<BeforeDelivery> | undefined;
    let attempted = false;
    try {
      receipt = await this.taskCall(
        adapter,
        message.chatId,
        signal,
        (active) => {
          endDelivery = options.beforeDelivery?.();
          if (options.reply) store.updateTask(taskId, { status: 'sending' });
          attempted = true;
          return trace.span('outbound.send_media', attrs, () =>
            run(message, active),
          );
        },
        {
          onLateResult: this.#lateDelivery(adapter.id, message, attrs, {
            ...recording,
            onDelivery,
            onParts: options.onParts,
          }),
        },
      );
      endDelivery?.(!('queued' in receipt));
    } catch (error) {
      endDelivery?.(deliveryMayHaveSucceeded(error));
      const sent = error instanceof SendFailure ? error.parts : [];
      onDelivery?.(
        sent.map(({ messageId }) => messageId),
        error,
      );
      options.onParts?.(sent, error);
      if (sent.length)
        this.#recordParts(adapter.id, message, sent, attrs, recording);
      if (options.reply && attempted && !(error instanceof ToolFailure))
        this.#failDelivery(taskId, error);
      if (
        !options.reply &&
        error instanceof SendFailure &&
        error.cause instanceof Error
      )
        throw new ToolFailure(
          error.deliveryUnknown
            ? 'Media delivery could not be confirmed'
            : error.cause.message,
        );
      throw error;
    }
    if ('queued' in receipt) return receipt;
    const parts = receipt.parts?.length
      ? receipt.parts
      : [{ ...receipt, text: message.text }];
    onDelivery?.(parts.map(({ messageId }) => messageId));
    options.onParts?.(parts);
    this.#recordParts(adapter.id, message, parts, attrs, {
      ...recording,
      completedTaskId: options.reply === 'last' ? taskId : undefined,
    });
    const delivered = parts[0]!.chatId;
    if (delivered !== undefined)
      message = {
        ...message,
        chatId: delivered,
        replyTo: undefined,
        threadId: undefined,
      };
    await hooks.emit('outbound.sent', {
      chat: { adapterId: adapter.id, chatId: conversationId(message) },
      message,
      receipt,
    });
    return {
      messageId: receipt.messageId,
      messageIds: parts.map(({ messageId }) => messageId),
    };
  }

  fetchAudio(
    url: string,
    maxBytes: number,
    {
      chat,
      signal,
      taskId,
    }: { chat: ChatRef; signal: AbortSignal; taskId: string },
  ) {
    const { trace, webImageNetwork } = this.#deps;
    return trace.span('outbound.fetch_audio', { ...chat, taskId }, () =>
      fetchWebAudio(url, maxBytes, signal, webImageNetwork),
    );
  }

  fetchImage(
    url: string,
    maxBytes: number,
    {
      chat,
      signal,
      taskId,
    }: { chat: ChatRef; signal: AbortSignal; taskId: string },
  ) {
    const { trace, webImageNetwork } = this.#deps;
    return trace.span('outbound.fetch_image', { ...chat, taskId }, () =>
      fetchWebImage(url, maxBytes, signal, webImageNetwork),
    );
  }

  async sendFinal(
    adapter: PlatformAdapter,
    message: OutboundMessage,
    options: SendOptions & { signal: AbortSignal; taskId: string },
  ) {
    if (!message.text.includes('!['))
      return this.send(adapter, message, options);
    const { signal, taskId, onDelivery } = options;
    const chat = { adapterId: adapter.id, chatId: conversationId(message) };
    const images = adapter.capabilities.images;
    const upload = adapter.sendImage?.bind(adapter);
    const replaceText = async (replace: (url: string) => Promise<string>) => {
      if (!options.parts)
        return { text: await replaceMarkdownImages(message.text, replace) };
      const parts: OutboundPart[] = [];
      const texts: string[] = [];
      for (const part of options.parts) {
        if ('media' in part) {
          parts.push(part);
          continue;
        }
        const text = await replaceMarkdownImages(part.text, replace);
        if (text.trim()) {
          parts.push({ text });
          texts.push(text);
        }
      }
      return { parts, text: texts.join('\n\n') };
    };
    if (!images || !upload) {
      const { parts, text } = await replaceText(async (url) => url);
      return this.send(adapter, { ...message, text }, { ...options, parts });
    }
    const downloads: WebImage[] = [];
    const queued: QueuedMedia[] = [];
    const { chatId, replyTo, threadId } = message;
    const sendImage = (image: WebImage, reply?: 'part' | 'last') =>
      this.sendMedia(
        adapter,
        { chatId, replyTo, threadId, text: '[image]' },
        signal,
        taskId,
        (address, active) =>
          upload(mediaUpload(address, image, active), active),
        onDelivery,
        {
          beforeDelivery: options.beforeDelivery,
          incognitoId: options.incognitoId,
          incognitoThreadId: options.incognitoThreadId,
          onParts: options.onParts,
          reply,
          sessionCommand: options.sessionCommand,
          threadReplyTo: options.threadReplyTo,
        },
      );
    const { parts, text } = await replaceText(async (url) => {
      try {
        const image = await this.fetchImage(url, images.maxBytes, {
          chat,
          signal,
          taskId,
        });
        if (images.queued) {
          const receipt = await sendImage(image);
          if ('queued' in receipt) queued.push(receipt);
        } else {
          downloads.push(image);
        }
        return '';
      } catch (error) {
        signal.throwIfAborted();
        if (!(error instanceof ToolFailure)) throw error;
        return url;
      }
    });
    const delivery = {
      ...options,
      media: [...(options.media ?? []), ...queued],
      parts: parts && [...parts, ...queued.map((media) => ({ media }))],
    };
    if (!downloads.length)
      return this.send(adapter, { ...message, text }, delivery);
    if (text.trim() || delivery.media.length)
      await this.send(
        adapter,
        { ...message, text },
        { ...delivery, completeTask: false },
      );
    for (const [index, image] of downloads.entries()) {
      const last = index === downloads.length - 1;
      signal.throwIfAborted();
      const receipt = await sendImage(image, last ? 'last' : 'part');
      if ('queued' in receipt)
        await this.send(
          adapter,
          { ...message, text: '' },
          {
            ...options,
            media: [receipt],
            parts: undefined,
            completeTask: last,
          },
        );
    }
  }

  #failDelivery(taskId: string | undefined, error: unknown): never {
    if (
      !taskId ||
      retryableSend(error) ||
      (error instanceof SendFailure && !error.deliveryUnknown)
    )
      throw error;
    this.#deps.store.updateTask(taskId, {
      status: 'delivery-unknown',
      finishedAt: Date.now(),
    });
    throw new DeliveryError({ cause: error });
  }

  async send(
    adapter: PlatformAdapter,
    message: OutboundMessage,
    options: SendOptions = {},
  ) {
    const { store, trace, hooks } = this.#deps;
    const { signal, taskId } = options;
    const threadReplyTo =
      options.incognitoThreadId === undefined
        ? undefined
        : (options.threadReplyTo ?? message.replyTo);
    message = this.#address(adapter, message);
    const chat: ChatRef = {
      adapterId: adapter.id,
      chatId: conversationId(message),
    };
    const incognitoId =
      options.incognitoThreadId ??
      options.incognitoId ??
      store.getChat(chat)?.incognitoId ??
      undefined;
    const recording = {
      incognitoId,
      incognitoThreadId: options.incognitoThreadId,
      sessionBoundary: options.sessionBoundary,
      sessionCommand: options.sessionCommand,
      threadReplyTo,
    };
    const push = adapter.capabilities.outboundPush ?? 'free';
    const metered =
      (message.approval && push !== 'free') ||
      (options.scheduled && push === 'metered');
    const attrs = {
      ...chat,
      taskId: taskId ?? null,
      ...(metered && { 'push.metered': true }),
    };
    await hooks.emit('outbound.before', { chat, message });
    signal?.throwIfAborted();
    let attempted = false;
    const attempt = async () => {
      let endDelivery: ReturnType<BeforeDelivery> | undefined;
      const send = (active?: AbortSignal, deadline?: number) => {
        endDelivery = options.beforeDelivery?.();
        if (taskId && !options.intermediate)
          store.updateTask(taskId, { status: 'sending' });
        attempted = true;
        return trace.span('outbound.send', attrs, () =>
          adapter.send(
            message,
            taskId || options.media?.length || options.parts?.length
              ? {
                  deadline,
                  media: options.media,
                  parts: options.parts,
                  signal: active,
                  singleReply: options.singleReply,
                }
              : undefined,
          ),
        );
      };
      try {
        const result =
          taskId && signal
            ? await this.taskCall<SendReceipt>(
                adapter,
                message.chatId,
                signal,
                send,
                {
                  onLateResult: this.#lateDelivery(adapter.id, message, attrs, {
                    ...recording,
                    onDelivery: options.onDelivery,
                    onParts: options.onParts,
                  }),
                },
              )
            : await send(signal);
        endDelivery?.(true);
        return result;
      } catch (error) {
        endDelivery?.(deliveryMayHaveSucceeded(error));
        throw error;
      }
    };
    let receipt: SendReceipt;
    try {
      try {
        receipt = await attempt().catch((error: unknown) => {
          if (!taskId || !signal || !retryableSend(error)) throw error;
          attempted = false;
          if (!options.intermediate)
            store.updateTask(taskId, { status: 'running' });
          return attempt();
        });
      } catch (error) {
        const sent = error instanceof SendFailure ? error.parts : [];
        options.onDelivery?.(
          sent.map(({ messageId }) => messageId),
          error,
        );
        options.onParts?.(sent, error);
        if (sent.length)
          this.#recordParts(adapter.id, message, sent, attrs, recording);
        throw error;
      }
      const parts = receipt.parts?.length
        ? receipt.parts
        : [{ ...receipt, text: message.text }];
      options.onDelivery?.(parts.map(({ messageId }) => messageId));
      options.onParts?.(parts);
      this.#recordParts(adapter.id, message, parts, attrs, {
        completedTaskId:
          options.intermediate || options.completeTask === false
            ? undefined
            : taskId,
        ...recording,
      });
      options.onReceipt?.(receipt);
    } catch (error) {
      if (!attempted || options.intermediate) throw error;
      this.#failDelivery(taskId, error);
    }
    const delivered = message.approval
      ? receipt.parts?.at(-1)
      : receipt.parts?.[0];
    if (delivered?.chatId !== undefined)
      message = {
        ...message,
        chatId: delivered.chatId,
        replyTo: undefined,
        threadId: undefined,
      };
    await hooks.emit('outbound.sent', {
      chat: { adapterId: adapter.id, chatId: conversationId(message) },
      message,
      receipt,
    });
    return receipt;
  }
}

export class DeliveryError extends Error {
  constructor(options: ErrorOptions) {
    super('Outbound delivery could not be confirmed', options);
  }
}
