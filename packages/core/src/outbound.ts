import type {
  ApprovalFeedback,
  ChatRef,
  ImageCaption,
  MediaDestination,
  MediaFile,
  MediaReceipt,
  MessageTarget,
  OutboundMessage,
  OutboundPart,
  PlatformAdapter,
  QueuedMedia,
  SendPart,
  SendReceipt,
  SentText,
  StatusReaction,
} from '@tsugimori/plugin-sdk';
import type {
  BotNoticeKind,
  Store,
  TaskRecord,
  TraceSpan,
} from '@tsugimori/storage';
import type { Tracer } from '@tsugimori/trace';

import {
  PushWithheld,
  renderCodeMarks,
  retryableSend,
  SendFailure,
  ToolFailure,
  untilAborted,
} from '@tsugimori/plugin-sdk';
import { isWorkChat } from '@tsugimori/storage';

import type { HookRunner, Logger } from './hooks.ts';
import type { SessionCommand } from './supplements.ts';
import type { WebImageNetwork } from './web-image.ts';

import { describeError, recordError } from './errors.ts';
import { replaceMarkdownImages } from './markdown-images.ts';
import { mediaUpload } from './media.ts';
import { OutboundRate, type RateOptions } from './outbound-rate.ts';
import { type ForgottenMessages, recordSent } from './outbound-record.ts';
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

export function ownerDirectMessage(
  store: Store,
  adapterId: string,
  ownerId: string,
) {
  // Ticket work chats are conversations about one ticket, not direct messages.
  if (isWorkChat({ adapterId })) return;
  const direct = (chatId: string) => {
    const address = store.deliveryAddress({ adapterId, chatId });
    if (address?.kind === 'dm' && address.userId === ownerId) return address;
  };
  const native = direct(ownerId);
  if (native) return native;
  for (const chat of store.listChats()) {
    if (chat.adapterId !== adapterId || chat.kind !== 'dm') continue;
    const address = direct(chat.chatId);
    if (address) return address;
  }
}

/** A delivery that the adapter's push setting held back. */
export interface WithheldPush {
  adapter: PlatformAdapter;
  error: PushWithheld;
  message: OutboundMessage;
  taskId?: string;
}

interface OutboundDependencies {
  /** Bot messages that /forgot deleted, whose later edits stay unrecorded. */
  forgotten?: ForgottenMessages;
  hooks: HookRunner;
  log: Logger;
  /** Asks the owner to approve a push that the adapter held back. */
  pushWithheld?(withheld: WithheldPush): void;
  /** Removes secrets from the text that the trace records. */
  redact(text: string): string;
  store: Store;
  trace: Tracer;
  webImageNetwork?: WebImageNetwork;
}

interface ReplyRecording {
  incognitoId?: number;
  incognitoThreadId?: number;
  onReplyRecorded?(chat: ChatRef, seq: number): void;
  sessionCommand?: SessionCommand['mode'];
  threadReplyTo?: string;
  /** Tags the recorded messages with this ticket. */
  ticketId?: number;
}

export interface OutboundImage {
  file: MediaFile;
  id?: string;
  sourceUrl?: string;
}

/** What a progress message's trace spans record besides the send itself. */
export interface ProgressRecord {
  attrs: TraceSpan['attrs'];
  redact(text: string): string;
}

export type BeforeDelivery = () => (committed: boolean) => void;

export function deliveryMayHaveSucceeded(error: unknown) {
  return error instanceof SendFailure
    ? error.deliveryUnknown || error.parts.length > 0
    : !retryableSend(error);
}

interface SendOptions extends ReplyRecording {
  /** The owner approved pushing this delivery. */
  approvedPush?: true;
  beforeDelivery?: BeforeDelivery;
  completeTask?: boolean;
  images?: readonly OutboundImage[];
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
  readonly #statusReactions = new Map<string, Promise<boolean>>();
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

  /**
   * Records bot messages that stay out of the chat history, such as progress
   * messages and menus, so a reply to one still reaches the bot after a
   * restart. The write runs after the caller's send or edit, without
   * delaying it; a failed write is logged.
   */
  recordNotice(
    adapterId: string,
    targets: readonly Pick<
      MessageTarget,
      'chatId' | 'messageId' | 'threadId'
    >[],
    kind: BotNoticeKind,
    text: string | null = null,
  ) {
    if (!targets.length) return;
    const updatedAt = Date.now();
    setImmediate(() => {
      try {
        for (const target of targets)
          this.#deps.store.recordBotNotice({
            adapterId,
            chatId: conversationId(target),
            messageId: target.messageId,
            kind,
            text,
            updatedAt,
          });
      } catch (error) {
        this.#deps.log({
          level: 'warn',
          event: 'outbound.notice_record_failed',
          adapterId,
          kind,
          error: describeError(error, this.#deps.redact),
        });
      }
    });
  }

  /**
   * Sends a bot message that stays out of the chat history and records it
   * as a notice of `kind`.
   */
  async sendNotice(
    adapter: PlatformAdapter,
    message: OutboundMessage,
    kind: BotNoticeKind,
  ) {
    const address = this.#address(adapter, renderCodeMarks(message));
    const receipt = await adapter.send(address);
    this.#noticeParts(adapter.id, address, receipt, kind, address.text);
    return receipt;
  }

  /**
   * Shows approval or choice feedback and records the new messages an
   * adapter sent for it, such as LINE's reply with the decision. Resolves to
   * what the edited message shows when the adapter reports it.
   */
  async respondToApproval(
    adapter: PlatformAdapter,
    feedback: ApprovalFeedback,
  ) {
    const response = await adapter.respondToApproval?.(feedback);
    if (response?.sent?.length)
      this.recordNotice(
        adapter.id,
        response.sent.map(({ chatId, messageId }) => ({
          chatId: chatId ?? feedback.chatId,
          messageId,
        })),
        'choice-feedback',
      );
    return response?.shown;
  }

  #noticeParts(
    adapterId: string,
    address: Pick<OutboundMessage, 'chatId' | 'threadId'>,
    receipt: SendReceipt,
    kind: BotNoticeKind,
    text: string | null = null,
  ) {
    const parts: readonly Pick<SendPart, 'chatId' | 'messageId'>[] = receipt
      .parts?.length
      ? receipt.parts
      : [receipt];
    this.recordNotice(
      adapterId,
      parts.map((part) =>
        part.chatId === undefined
          ? { ...address, messageId: part.messageId }
          : { chatId: part.chatId, messageId: part.messageId },
      ),
      kind,
      // A message the platform split keeps no text, as only its parts show.
      parts.length === 1 ? text : null,
    );
  }

  /**
   * Replaces the text of a sent message. Like a send, setupCode() marks in
   * the text become inline code where the platform formats text. The edit's
   * `outbound.edit` span records the text and formatting the platform
   * received, unless the caller records the edit itself with `record: false`.
   * With `buttons`, the edit replaces the message's buttons too, which needs
   * `updateChoices`; an empty list removes them, and `entities` format the
   * text.
   */
  edit(
    adapter: PlatformAdapter,
    target: MessageTarget,
    text: string,
    signal: AbortSignal,
    {
      buttons,
      entities,
      record = true,
    }: {
      buttons?: OutboundMessage['buttons'];
      entities?: OutboundMessage['entities'];
      record?: boolean;
    } = {},
  ) {
    const message = renderCodeMarks({ text, ...(entities && { entities }) });
    let edit: () => Promise<SentText | void>;
    if (buttons) {
      const updateChoices = adapter.updateChoices?.bind(adapter);
      if (!updateChoices) throw new Error('The platform cannot edit buttons');
      edit = () => updateChoices({ ...target, ...message, buttons }, signal);
    } else {
      const editMessage = adapter.editMessage?.bind(adapter);
      if (!editMessage) throw new Error('The platform cannot edit');
      edit = () => editMessage(target, message, signal);
    }
    if (!record) return edit();
    return recordSent(
      this.#deps,
      'outbound.edit',
      { adapterId: adapter.id, chatId: conversationId(target) },
      edit,
      {
        ...(buttons && { buttons }),
        sent: (shown) => [
          { messageId: target.messageId, ...(shown ?? message) },
        ],
      },
    );
  }

  /**
   * Sends a progress message. Each attempt's `outbound.progress_send` span
   * adds `record.attrs`, the first message ID, and the redacted error of a
   * failed attempt.
   */
  async sendProgress(
    adapter: PlatformAdapter,
    message: OutboundMessage,
    signal: AbortSignal,
    taskId: string,
    record?: ProgressRecord,
  ): Promise<MessageTarget[]> {
    const address = this.#address(adapter, renderCodeMarks(message));
    const { chatId, threadId } = address;
    const attrs = { adapterId: adapter.id, chatId, taskId };
    let parts: readonly Pick<SendPart, 'chatId' | 'messageId'>[];
    let attempted = false;
    try {
      const receipt = await this.taskCall(
        adapter,
        chatId,
        signal,
        async (active, deadline) => {
          attempted = true;
          const span: TraceSpan['attrs'] = { ...record?.attrs, ...attrs };
          const end = this.#deps.trace.begin('outbound.progress_send', span);
          try {
            const sent = await adapter.send(address, {
              deadline,
              signal: active,
            });
            const messageId = sent.parts?.[0]?.messageId ?? sent.messageId;
            if (messageId) span.messageId = messageId;
            end();
            return sent;
          } catch (error) {
            const first =
              error instanceof SendFailure ? error.parts[0] : undefined;
            if (first) span.messageId = first.messageId;
            recordError(span, error, record?.redact);
            end('error');
            throw error;
          }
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

  /**
   * Sets or clears the bot's status reaction on a task's source message.
   * Updates for one task run in order; `skip` runs when this update's turn
   * comes, so a clear can depend on whether an earlier update was shown.
   * Resolves to whether the platform now shows the update.
   */
  setStatusReaction(
    adapter: PlatformAdapter,
    source: ChatRef &
      Pick<TaskRecord, 'id' | 'sourceChatId' | 'sourceMessageId'>,
    reaction: StatusReaction,
    span: 'approval.reaction' | 'task.queue_reaction',
    skip?: () => boolean,
  ) {
    const { id: taskId, sourceMessageId } = source;
    const setReaction = adapter.setStatusReaction?.bind(adapter);
    if (!setReaction || sourceMessageId.startsWith('schedule:'))
      return Promise.resolve(false);
    const { log, store, trace } = this.#deps;
    const attrs = {
      adapterId: adapter.id,
      chatId: source.chatId,
      taskId,
      reaction,
    };
    const previous = this.#statusReactions.get(taskId) ?? Promise.resolve();
    const update = previous
      .then(async () => {
        if (skip?.()) return false;
        try {
          return await trace.span(span, attrs, async () => {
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
                {
                  chatId: address.chatId,
                  messageId: sourceMessageId,
                  ...(address.threadId !== undefined && {
                    threadId: address.threadId,
                  }),
                },
                reaction,
                signal,
              ),
            );
            return true;
          });
        } catch (error) {
          log({
            level: 'error',
            event: `${span}_failed`,
            ...attrs,
            error: describeError(error),
          });
          return false;
        }
      })
      .finally(() => {
        if (this.#statusReactions.get(taskId) === update)
          this.#statusReactions.delete(taskId);
      });
    this.#statusReactions.set(taskId, update);
    return update;
  }

  async sendSecret(adapter: PlatformAdapter, message: OutboundMessage) {
    const receipt = await this.sendSecretReceipt(adapter, message).catch(
      () => undefined,
    );
    if (!receipt) return false;
    const chatId = conversationId(message);
    const parts: readonly Pick<SendPart, 'chatId' | 'messageId'>[] = receipt
      .parts?.length
      ? receipt.parts
      : [receipt];
    // The sent message IDs, so a reply to the prompt can be recognized.
    return parts.map((part) => ({
      chatId: part.chatId ?? chatId,
      messageId: part.messageId,
    }));
  }

  /**
   * `sendSecret` that returns the provider receipt, as a choice prompt needs
   * it, and throws when the send failed.
   */
  async sendSecretReceipt(adapter: PlatformAdapter, message: OutboundMessage) {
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
      throw error;
    }
    mark(receipt.parts?.length ? receipt.parts : [receipt]);
    this.#noticeParts(adapter.id, message, receipt, 'setup-secret');
    return receipt;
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
      onReplyRecorded,
      sessionBoundary,
      sessionCommand,
      threadReplyTo,
      ticketId,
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
        const chat = { adapterId, chatId: conversationId(address) };
        const seq = store.recordOutbound(
          {
            ...chat,
            albumId: part.albumId,
            incognitoId,
            messageId: part.messageId,
            direction: 'outbound',
            userId: null,
            replyTo: address.replyTo ?? threadReplyTo ?? null,
            threadId: address.threadId ?? null,
            text: part.text,
            raw: part.raw ?? null,
            ...(ticketId !== undefined && { ticketId }),
            metadata: {
              agentReply: onReplyRecorded !== undefined || undefined,
              botMessage: true,
              forwarded: false,
              askReply: sessionCommand === 'ask' || undefined,
              hostedMedia: part.hostedMedia?.length
                ? [...part.hostedMedia]
                : undefined,
              sessionBoundary,
              sideQuestion:
                sessionCommand === 'btw' ||
                sessionCommand === 'member' ||
                undefined,
              incognitoThread: incognitoThreadId !== undefined || undefined,
            },
          },
          index === parts.length - 1 ? completedTaskId : undefined,
        );
        if (seq !== undefined) onReplyRecorded?.(chat, seq);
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
    options: ReplyRecording &
      Pick<
        SendOptions,
        'beforeDelivery' | 'onParts' | 'onReceipt' | 'sessionBoundary'
      > & {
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
      onReplyRecorded: options.onReplyRecorded,
      sessionCommand: options.sessionCommand,
      sessionBoundary: options.sessionBoundary,
      threadReplyTo,
      ticketId: options.ticketId,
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
    options.onReceipt?.(receipt);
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

  canCaption(adapter: PlatformAdapter, message: OutboundMessage) {
    const max = adapter.capabilities.images?.maxCaption;
    return (
      max !== undefined &&
      Boolean(message.text.trim()) &&
      (adapter.imageCaptionLength?.(message) ?? [...message.text].length) <= max
    );
  }

  sendImages(
    adapter: PlatformAdapter,
    message: OutboundMessage,
    images: readonly OutboundImage[],
    options: SendOptions & {
      reply?: 'part' | 'last';
      signal: AbortSignal;
      taskId: string;
    },
  ) {
    const { signal, taskId, onDelivery, onParts } = options;
    const {
      text,
      approval,
      buttons,
      entities,
      format,
      mentions,
      parseTextMentions,
    } = message;
    // Only an approval card puts its buttons on the image itself.
    const controls =
      approval && images.length === 1 ? { approval, buttons } : {};
    const caption: ImageCaption = text
      ? {
          caption: text,
          entities,
          format,
          mentions,
          parseTextMentions,
        }
      : {};
    return this.sendMedia(
      adapter,
      { ...message, text: text || '[image]' },
      signal,
      taskId,
      (address, active) =>
        images.length === 1
          ? adapter.sendImage!(
              {
                ...mediaUpload(address, images[0]!, active),
                ...caption,
                ...controls,
              },
              active,
            )
          : adapter.sendImageGroup!(
              {
                ...address,
                ...caption,
                images: images.map((image) =>
                  mediaUpload(address, image, active),
                ),
              },
              active,
            ),
      onDelivery,
      {
        ...options,
        onParts:
          onParts &&
          ((parts, error) =>
            onParts(
              parts.map((part, index) => {
                const mediaId = images[index]?.id;
                return mediaId === undefined ? part : { ...part, mediaId };
              }),
              error,
            )),
      },
    );
  }

  async sendFinal(
    adapter: PlatformAdapter,
    message: OutboundMessage,
    options: SendOptions & { signal: AbortSignal; taskId: string },
  ) {
    const hasMarkdownImages = message.text.includes('![');
    if (!hasMarkdownImages && !options.images?.length)
      return this.send(adapter, message, options);
    const { signal, taskId } = options;
    const chat = { adapterId: adapter.id, chatId: conversationId(message) };
    const images = adapter.capabilities.images;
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
    if (!images || !adapter.sendImage) {
      const { parts, text } = await replaceText(async (url) => url);
      return this.send(adapter, { ...message, text }, { ...options, parts });
    }
    const downloads = [...(options.images ?? [])];
    const queued: QueuedMedia[] = [];
    const sendImages = (
      images: readonly OutboundImage[],
      text: string,
      reply?: 'part' | 'last',
    ) =>
      this.sendImages(adapter, { ...message, text }, images, {
        ...options,
        reply,
      });
    const { parts, text } = hasMarkdownImages
      ? await replaceText(async (url) => {
          try {
            const image = await this.fetchImage(url, images.maxBytes, {
              chat,
              signal,
              taskId,
            });
            if (images.queued) {
              const receipt = await sendImages([image], '');
              if (!('queued' in receipt))
                throw new Error('Expected a queued image receipt');
              queued.push(receipt);
            } else {
              downloads.push(image);
            }
            return '';
          } catch (error) {
            signal.throwIfAborted();
            if (!(error instanceof ToolFailure)) throw error;
            return url;
          }
        })
      : { parts: options.parts, text: message.text };
    const delivery = {
      ...options,
      media: [...(options.media ?? []), ...queued],
      parts: parts && [...parts, ...queued.map((media) => ({ media }))],
    };
    if (!downloads.length)
      return this.send(adapter, { ...message, text }, delivery);
    const groupLimit = adapter.sendImageGroup ? (images.maxGroup ?? 1) : 1;
    const caption =
      !message.buttons?.length &&
      !parts?.length &&
      !delivery.media.length &&
      downloads.length <= groupLimit &&
      this.canCaption(adapter, { ...message, text })
        ? text
        : '';
    const sendText = !caption && Boolean(text.trim() || delivery.media.length);
    for (let index = 0; index < downloads.length; index += groupLimit) {
      const last = index + groupLimit >= downloads.length && !sendText;
      const completeTask =
        last && !options.intermediate && options.completeTask !== false;
      signal.throwIfAborted();
      const receipt = await sendImages(
        downloads.slice(index, index + groupLimit),
        caption,
        completeTask ? 'last' : 'part',
      );
      if ('queued' in receipt)
        throw new Error('Expected a delivered image receipt');
    }
    if (sendText) await this.send(adapter, { ...message, text }, delivery);
  }

  #withheld(withheld: WithheldPush) {
    const { adapter, error, message, taskId } = withheld;
    const entry = {
      adapterId: adapter.id,
      chatId: conversationId(message),
      pushMode: error.mode,
      reason: error.reason,
      textLength: error.textLength,
      mediaCount: error.remaining.filter((part) => 'media' in part).length,
      deliveredParts: error.parts.length,
    };
    this.#deps.log({
      level: 'warn',
      event: 'outbound.push_withheld',
      ...entry,
      taskId,
    });
    this.#deps.trace.record(
      'outbound.push_withheld',
      { ...entry, taskId: taskId ?? null },
      0,
      'error',
    );
    if (error.mode === 'ask') this.#deps.pushWithheld?.(withheld);
  }

  #failDelivery(taskId: string | undefined, error: unknown): never {
    if (
      !taskId ||
      this.#deps.store.getTask(taskId)?.status === 'cancelled' ||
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
    const { store, hooks } = this.#deps;
    const { signal, taskId } = options;
    const threadReplyTo =
      options.incognitoThreadId === undefined
        ? undefined
        : (options.threadReplyTo ?? message.replyTo);
    message = this.#address(adapter, renderCodeMarks(message));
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
      onReplyRecorded: options.onReplyRecorded,
      sessionBoundary: options.sessionBoundary,
      sessionCommand: options.sessionCommand,
      threadReplyTo,
      ticketId: options.ticketId,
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
        return recordSent(
          this.#deps,
          'outbound.send',
          attrs,
          () =>
            adapter.send(
              message,
              taskId ||
                options.media?.length ||
                options.parts?.length ||
                options.approvedPush
                ? {
                    approvedPush: options.approvedPush,
                    deadline,
                    media: options.media,
                    parts: options.parts,
                    signal: active,
                    singleReply: options.singleReply,
                  }
                : undefined,
            ),
          {
            buttons: message.buttons,
            failed: (error) =>
              error instanceof SendFailure ? error.parts : [],
            sent: (receipt) =>
              receipt.parts?.length
                ? receipt.parts
                : [{ messageId: receipt.messageId, text: message.text }],
          },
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
          if (!taskId || !signal || signal.aborted || !retryableSend(error))
            throw error;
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
        if (error instanceof PushWithheld)
          this.#withheld({ adapter, error, message, taskId });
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
