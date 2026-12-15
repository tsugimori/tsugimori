import type {
  AdapterContext,
  ApprovalFeedback,
  ChoiceUpdate,
  EditedText,
  ImageCaption,
  ImageGroupUpload,
  ImageUpload,
  InboundAttachment,
  InboundMessage,
  MediaDestination,
  MediaUpload,
  MessageTarget,
  OutboundMessage,
  PlatformAdapter,
  PlatformCapabilities,
  PlatformCommand,
  PlatformCommandErrorDetails,
  PlatformCommandScope,
  PlatformFactory,
  SendPart,
  SendReceipt,
  SentEntity,
  SentText,
  StatusReaction,
  TextEntity,
} from '@tsugimori/plugin-sdk';

import {
  definePlugin,
  PlatformStartError,
  SendFailure,
  ToolFailure,
} from '@tsugimori/plugin-sdk';
import { setTimeout as delay } from 'node:timers/promises';

import type { TelegramEntity } from './message-text.ts';
import type { BotIdentity } from './updates.ts';

import { BotApi, BotApiError, nativeId, record } from './api.ts';
import { buttonRows } from './button-rows.ts';
import { telegramSetSticker } from './inbound-media.ts';
import {
  maxMessage,
  parseTelegramMarkdown,
  splitText,
  telegramMentionSyntax,
  telegramMessageParts,
} from './message-text.ts';
import { normalizeReaction, telegramReactions } from './outbound-media.ts';
import { telegramRichMessage } from './rich-message.ts';
import {
  telegramChecks,
  telegramIdentity,
  telegramIdentityFailure,
  telegramSetup,
} from './setup.ts';
import { mapUpdate } from './updates.ts';

const stickerSetPattern = /^[a-z][a-z\d_]{0,63}$/i;
const telegramUploadLimits = {
  audio: { maxBytes: 50 * 1024 * 1024, voice: true },
  files: { maxBytes: 50 * 1024 * 1024 },
  images: {
    buttons: true,
    maxBytes: 10 * 1024 * 1024,
    maxCaption: 1024,
    maxGroup: 10,
  },
};

type MessagePart = ReturnType<typeof telegramMessageParts>[number];

/** Report the formatting the gateway needs to restore when it edits a card. */
function approvalEntities(part: MessagePart | undefined) {
  return (part?.entities ?? []).flatMap((entity): TextEntity[] =>
    entity.type === 'pre'
      ? [entity]
      : entity.type === 'expandable_blockquote'
        ? [
            {
              offset: entity.offset,
              length: entity.length,
              type: 'expandableQuote',
            },
          ]
        : entity.type === 'text_mention'
          ? [
              {
                offset: entity.offset,
                length: entity.length,
                type: 'mention',
                userId: String(entity.user.id),
              },
            ]
          : [],
  );
}
type SendMethod =
  | 'sendMessage'
  | 'sendRichMessage'
  | 'sendSticker'
  | 'sendMediaGroup'
  | 'sendPhoto'
  | 'sendDocument'
  | 'sendVideo'
  | 'sendVoice'
  | 'sendAudio';

const mediaLabels = {
  audio: '[audio]',
  document: '[file]',
  photo: '[image]',
  video: '[video]',
  voice: '[audio]',
};

function uploadFile(
  { file }: Pick<MediaUpload, 'file'>,
  field: string,
  limit: number,
) {
  if (file.bytes.byteLength > limit)
    throw new ToolFailure(
      `Telegram ${field} upload exceeds the ${limit / 1024 ** 2} MB size limit`,
    );
  return new File([new Uint8Array(file.bytes)], file.name, { type: file.mime });
}

/** Telegram entities as the gateway records them. */
function sentEntities(
  entities: readonly TelegramEntity[] | undefined,
): SentEntity[] {
  return (entities ?? []).map((entity) => {
    const { length, offset, type } = entity;
    return {
      type,
      offset,
      length,
      ...('language' in entity &&
        entity.language !== undefined && { language: entity.language }),
      ...('url' in entity && { url: entity.url }),
      ...('user' in entity && { userId: String(entity.user.id) }),
    };
  });
}

function sentPart(
  value: unknown,
  chatId: string | undefined,
  text: string,
  entities?: readonly TelegramEntity[],
): SendPart | undefined {
  const sent = record(value);
  const messageId = nativeId(sent?.message_id);
  if (!messageId) return;
  const albumId =
    typeof sent?.media_group_id === 'string' ? sent.media_group_id : undefined;
  return {
    ...(albumId && { albumId }),
    ...(chatId !== undefined && { chatId }),
    messageId,
    raw: {
      message_id: sent?.message_id,
      ...(albumId && { media_group_id: albumId }),
    },
    ...(entities && { entities: sentEntities(entities) }),
    text,
  };
}

const cursorLifetimeMs = 6 * 24 * 60 * 60 * 1_000;
const unavailableScopeReasons = [
  /\b(?:chat|user|member) not found\b/i,
  /\b(?:not (?:a )?member|USER_NOT_PARTICIPANT)\b/i,
  /\bbot was (?:kicked|removed|blocked)\b/i,
  /\b(?:group chat was deleted|user is deactivated|bot can't initiate conversation)\b/i,
];

export { splitText };

function inlineKeyboard(
  buttons: OutboundMessage['buttons'],
  approval?: boolean,
) {
  return buttonRows(buttons ?? [], approval).map((row) =>
    row.map(({ id, label }) => ({ text: label, callback_data: id })),
  );
}

function commandScope(scope: PlatformCommandScope) {
  if ('userId' in scope) {
    const id = Number(scope.userId);
    if (!Number.isSafeInteger(id) || id <= 0 || String(id) !== scope.userId)
      return;
  }
  switch (scope.type) {
    case 'default':
      return { type: 'default' };
    case 'group-chats':
      return { type: 'all_group_chats' };
    case 'private-chats':
      return { type: 'all_private_chats' };
    case 'private-chat':
      return { type: 'chat', chat_id: scope.userId };
    case 'chat':
      return { type: 'chat', chat_id: scope.chatId };
    case 'chat-member':
      return {
        type: 'chat_member',
        chat_id: scope.chatId,
        user_id: Number(scope.userId),
      };
  }
}

export function telegramAgentGuidance(richMessages: boolean) {
  return [
    richMessages
      ? 'Telegram renders Markdown tables natively; keep tables to 20 columns or fewer.'
      : 'Telegram shows Markdown tables as bullet lists; prefer short lists or sections over tables.',
    'To tag (mention) someone on Telegram, write [Name](tg://user?id=ID) with the sender id from their message. Tag people only when they need to see the message.',
    'Write every URL as a Markdown link [text](URL) or as <URL>, never as bare text: Telegram guesses where a bare URL ends and can take in the text that follows it.',
  ].join('\n');
}

export class TelegramAdapter implements PlatformAdapter {
  readonly id: string;
  readonly kind = 'telegram';
  readonly agentGuidance: string;
  readonly capabilities: PlatformCapabilities;
  readonly #api: BotApi;
  readonly #fetch: typeof globalThis.fetch;
  readonly #token: string;
  readonly #now: () => number;
  readonly #typingIntervalMs: number;
  #ctx?: AdapterContext;
  #botIdentity?: BotIdentity;
  #controller?: AbortController;
  #polling?: Promise<void>;

  constructor(
    {
      fetch = globalThis.fetch,
      now = Date.now,
      typingIntervalMs = 4500,
    }: {
      fetch?: typeof globalThis.fetch;
      now?: () => number;
      typingIntervalMs?: number;
    },
    id: string,
    token: string,
    { richMessages = false }: { richMessages?: boolean } = {},
  ) {
    this.id = id;
    this.agentGuidance = telegramAgentGuidance(richMessages);
    this.capabilities = {
      deleteEvents: false,
      ...telegramUploadLimits,
      reactions: true,
      stickers: true,
      inlineButtons: true,
      threadsFollowParent: true,
      maxTextLength: maxMessage,
      outboundPush: 'free',
      ownerReplyTriggers: true,
      richText: richMessages,
      collapsibleText: true,
    };
    this.#api = new BotApi(fetch, token);
    this.#fetch = fetch;
    this.#token = token;
    this.#now = now;
    this.#typingIntervalMs = typingIntervalMs;
  }

  get botIdentity() {
    return this.#botIdentity;
  }

  async contactLink() {
    const username = this.#botIdentity?.username;
    if (username) return `https://t.me/${username}`;
  }

  /**
   * Only supergroups and channels have message links. Their bot API chat ID
   * is `-(1000000000000 + channel)`, and the link uses the channel ID. A forum
   * topic's ID is the ID of the message that created it, so a topic without a
   * message links that message, which opens the topic.
   */
  messageLink({
    chatId,
    messageId,
    threadId,
  }: {
    chatId: string;
    messageId?: string;
    threadId?: string;
  }) {
    const id = Number(chatId);
    const channel = -id - 1_000_000_000_000;
    if (String(id) !== chatId || !Number.isSafeInteger(channel) || channel < 1)
      return;
    const path = [threadId, messageId].filter((part) => part !== undefined);
    if (!path.length || !path.every(positiveId)) return;
    return `https://t.me/c/${channel}/${path.join('/')}`;
  }

  async start(ctx: AdapterContext) {
    ctx.signal?.throwIfAborted();
    if (this.#controller)
      throw new Error('Telegram adapter is already started');
    const controller = new AbortController();
    this.#controller = controller;
    this.#ctx = ctx;
    try {
      const active = ctx.signal
        ? AbortSignal.any([controller.signal, ctx.signal])
        : controller.signal;
      const startup = AbortSignal.any([active, AbortSignal.timeout(8_000)]);
      const bot = await telegramIdentity(this.#fetch, this.#token, startup, 0);
      startup.throwIfAborted();
      this.#botIdentity = bot;
      this.#polling = this.#poll(ctx, bot, active).catch((error: unknown) => {
        if (active.aborted) return;
        ctx.logError?.('telegram.poll_stopped', error);
        throw error;
      });
      void this.#polling.catch(() => undefined); // stop() observes the failure.
    } catch (error) {
      if (this.#controller === controller) {
        this.#controller = undefined;
        this.#ctx = undefined;
      }
      controller.abort();
      ctx.signal?.throwIfAborted();
      if (error instanceof BotApiError) {
        if (error.invalidToken)
          throw new PlatformStartError(error.message, {
            failure: telegramIdentityFailure,
          });
        if (error.code === 429 && error.retryAfterMs !== undefined)
          throw new PlatformStartError(error.message, {
            retryAfterMs: error.retryAfterMs,
          });
      }
      throw error;
    }
  }

  async stop() {
    const controller = this.#controller;
    if (!controller) return;
    controller.abort();
    try {
      await this.#polling;
    } finally {
      if (this.#controller === controller) {
        this.#polling = undefined;
        this.#controller = undefined;
        this.#ctx = undefined;
        this.#botIdentity = undefined;
      }
    }
  }

  async #poll(ctx: AdapterContext, bot: BotIdentity, signal: AbortSignal) {
    if (ctx.ready) {
      const stopped = Promise.withResolvers<void>();
      const stop = () => stopped.resolve();
      signal.addEventListener('abort', stop, { once: true });
      try {
        await Promise.race([ctx.ready, stopped.promise]);
      } finally {
        signal.removeEventListener('abort', stop);
      }
    }
    if (signal.aborted) return;
    let cursor: ReturnType<NonNullable<AdapterContext['loadCursor']>>;
    let initialized = false;
    let backoff = 250;
    while (!signal.aborted) {
      try {
        if (!initialized) {
          cursor = ctx.loadCursor?.(bot.id);
          initialized = true;
        }
        if (cursor && this.#now() - cursor.updatedAt >= cursorLifetimeMs)
          cursor = undefined;
        const offset = cursor?.offset;
        const updates = await this.#api.call(
          'getUpdates',
          {
            timeout: 50,
            offset,
            allowed_updates: ['message', 'edited_message', 'callback_query'],
          },
          signal,
          0,
        );
        if (!Array.isArray(updates))
          throw new Error('Telegram returned invalid updates');
        for (const update of updates
          .map(record)
          .sort((a, b) => Number(a?.update_id) - Number(b?.update_id))) {
          signal.throwIfAborted();
          const id = update?.update_id;
          if (
            typeof id !== 'number' ||
            !Number.isSafeInteger(id) ||
            id < 0 ||
            !update
          )
            throw new Error('Telegram returned an invalid update ID');
          if (cursor && id < cursor.offset) continue;
          const event = mapUpdate(update, bot);
          if (event) await ctx.emit(event);
          const next = { offset: id + 1, updatedAt: this.#now() };
          ctx.saveCursor?.(bot.id, next);
          cursor = next;
        }
        backoff = 250;
      } catch (error) {
        if (signal.aborted) return;
        ctx.logError?.('telegram.poll_retry', error);
        await delay(
          error instanceof BotApiError
            ? (error.retryAfterMs ?? backoff)
            : backoff,
          undefined,
          { signal },
        );
        backoff = Math.min(backoff * 2, 30_000);
      }
    }
  }

  async setCommands(
    commands: readonly PlatformCommand[],
    scope: PlatformCommandScope,
  ) {
    const target = commandScope(scope);
    if (!target) {
      if (commands.length) throw new Error('Invalid Telegram command user ID');
      return;
    }
    const result = await this.#api.call(
      commands.length ? 'setMyCommands' : 'deleteMyCommands',
      commands.length
        ? {
            scope: target,
            commands: commands.map(({ name, description }) => ({
              command: name,
              description,
            })),
          }
        : { scope: target },
      AbortSignal.any([this.#signal(), AbortSignal.timeout(5_000)]),
    );
    if (result !== true) throw new Error('Telegram did not update commands');
  }

  describeCommandError(
    error: unknown,
  ): PlatformCommandErrorDetails | undefined {
    if (!(error instanceof BotApiError)) return;
    const { code, description, parameters } = error;
    return {
      code,
      migratedToChatId: parameters.migrateToChatId,
      retryAfterMs: parameters.retryAfterMs,
      scopeUnavailable:
        (code === 400 || code === 403) &&
        description !== undefined &&
        unavailableScopeReasons.some((reason) => reason.test(description)),
    };
  }

  async deleteMessage(message: MessageTarget, signal?: AbortSignal) {
    await this.#api.call(
      'deleteMessage',
      {
        chat_id: message.chatId,
        message_id: Number(message.messageId),
      },
      AbortSignal.any([this.#signal(), signal ?? AbortSignal.timeout(5_000)]),
      signal ? 0 : undefined,
    );
  }

  async editMessage(
    target: MessageTarget,
    { format, text }: EditedText,
    signal: AbortSignal,
  ) {
    const parts = telegramMessageParts({
      ...target,
      format,
      text,
      parseTextMentions: false,
    });
    if (parts.length !== 1)
      throw new ToolFailure('Telegram edit must fit in one message');
    const address = {
      chat_id: target.chatId,
      message_id: Number(target.messageId),
    };
    const active = AbortSignal.any([this.#signal(), signal]);
    const { text: content, entities } = parts[0]!;
    let sent: TelegramEntity[] | undefined;
    try {
      await this.#withEntitiesFallback(
        (formatted) => {
          sent = formatted ? entities : undefined;
          return this.#api
            .call(
              'editMessageText',
              {
                ...address,
                text: content,
                entities: formatted ? entities : undefined,
              },
              active,
              0,
            )
            .catch((error: unknown) => {
              if (
                !(error instanceof BotApiError) ||
                error.code !== 400 ||
                !/there is no text in the message to edit/iu.test(
                  error.description ?? '',
                )
              )
                throw error;
              return this.#api.call(
                'editMessageCaption',
                {
                  ...address,
                  caption: content,
                  caption_entities: formatted ? entities : undefined,
                },
                active,
                0,
              );
            });
        },
        format === 'markdown' && !!entities?.length,
      );
    } catch (error) {
      if (
        !(error instanceof BotApiError) ||
        error.code !== 400 ||
        !/message is not modified/iu.test(error.description ?? '')
      )
        throw error;
    }
    return { text: content, entities: sentEntities(sent) };
  }

  #sender(message: MediaDestination, signal: AbortSignal, deadline?: number) {
    let chatId = this.#ctx?.resolveChatId?.(message.chatId) ?? message.chatId;
    let migrated = false;
    return async (
      method: SendMethod,
      body: Record<string, unknown>,
      retries?: number,
    ) => {
      const post = (retries?: number) => {
        const fields = {
          ...body,
          ...destination(chatId === message.chatId ? message : { chatId }),
          reply_parameters:
            chatId === message.chatId && message.replyTo
              ? {
                  message_id: Number(message.replyTo),
                  allow_sending_without_reply: true,
                }
              : undefined,
        };
        return this.#api.call(method, fields, signal, retries, deadline);
      };
      let result;
      try {
        result = await post(retries);
      } catch (error) {
        if (migrated) throw error;
        const next = await this.#recordMigration(chatId, error);
        if (!next) throw error;
        chatId = next;
        migrated = true;
        result = await post(deadline === undefined ? 0 : retries);
      }
      return {
        chatId: chatId === message.chatId ? undefined : chatId,
        result,
      };
    };
  }

  async send(
    message: OutboundMessage,
    options?: Parameters<PlatformAdapter['send']>[1],
  ) {
    const caller = options?.signal;
    const deadline =
      options?.deadline ?? (caller ? performance.now() + 30_000 : undefined);
    const signal = caller
      ? AbortSignal.any([this.#signal(), caller])
      : this.#signal();
    const send = this.#sender(message, signal, deadline);
    const parts: SendPart[] = [];
    let messages: ReturnType<typeof telegramMessageParts>;
    let markdown: ReturnType<typeof parseTelegramMarkdown> | undefined;
    let rich: ReturnType<typeof telegramRichMessage> | undefined;
    const getUser = this.#ctx?.getUser;
    try {
      if (message.format === 'markdown' && !message.approval)
        markdown = parseTelegramMarkdown(message);
      // sendRichMessage cannot turn off link previews, so such a table goes as bullet groups.
      if (
        this.capabilities.richText &&
        markdown?.hasTable &&
        !message.buttons?.length &&
        message.linkPreview !== false
      )
        rich = telegramRichMessage(message, markdown.blocks, getUser);
    } catch (error) {
      throw new SendFailure({ parts, deliveryUnknown: false }, error);
    }
    if (rich) {
      if (rich.reason === undefined) {
        try {
          const { result, chatId } = await send('sendRichMessage', {
            rich_message: { blocks: rich.blocks },
          });
          const part = sentPart(result, chatId, rich.text);
          if (!part) throw new BotApiError('sendRichMessage', undefined);
          parts.push(part);
          return { messageId: part.messageId, parts };
        } catch (error) {
          if (!(error instanceof BotApiError) || error.code !== 400)
            throw new SendFailure(
              {
                parts,
                deliveryUnknown:
                  !(error instanceof BotApiError) || error.unknownDelivery,
              },
              error,
            );
          this.#ctx?.logError?.('telegram.rich_fallback', error);
        }
      } else this.#ctx?.logWarning?.('telegram.rich_fallback', rich.reason);
    }
    try {
      messages = telegramMessageParts(message, getUser, markdown?.blocks);
    } catch (error) {
      throw new SendFailure({ parts, deliveryUnknown: false }, error);
    }
    const controls = message.approval ? messages.length - 1 : 0;
    const keyboard = inlineKeyboard(message.buttons, message.approval);
    try {
      for (const [index, part] of messages.entries()) {
        const { text, entities } = part;
        let sentFormatting: TelegramEntity[] | undefined;
        const body = {
          text,
          link_preview_options:
            message.linkPreview === false ? { is_disabled: true } : undefined,
          reply_markup:
            index === controls && keyboard.length
              ? { inline_keyboard: keyboard }
              : undefined,
        };
        const { result, chatId } = await this.#withEntitiesFallback(
          (formatted, retry) => {
            sentFormatting = formatted ? entities : undefined;
            return send(
              'sendMessage',
              { ...body, entities: sentFormatting },
              retry && deadline === undefined ? 0 : undefined,
            );
          },
          message.format === 'markdown' &&
            !message.approval &&
            !!entities?.length,
        );
        const sent = sentPart(result, chatId, text, sentFormatting ?? []);
        if (!sent) throw new BotApiError('sendMessage', undefined);
        parts.push(sent);
      }
    } catch (error) {
      throw new SendFailure(
        {
          parts,
          deliveryUnknown:
            !(error instanceof BotApiError) || error.unknownDelivery,
        },
        error,
      );
    }
    return {
      messageId: parts[controls]!.messageId,
      parts,
      approvalEntities: message.approval
        ? approvalEntities(messages[controls])
        : undefined,
    };
  }

  async sendReaction(
    {
      chatId,
      emoji,
      messageId,
    }: MediaDestination & { emoji: string; messageId: string },
    signal: AbortSignal,
  ) {
    const normalized = normalizeReaction(emoji);
    if (!telegramReactions.has(normalized))
      throw new ToolFailure('Telegram does not support this reaction emoji');
    const id = Number(messageId);
    if (!Number.isSafeInteger(id) || id < 1 || String(id) !== messageId)
      throw new ToolFailure('Invalid Telegram reaction message ID');
    if ((this.#ctx?.resolveChatId?.(chatId) ?? chatId) !== chatId)
      throw new ToolFailure(
        'Cannot react to a message before the chat migrated',
      );
    try {
      await this.#api.call(
        'setMessageReaction',
        {
          chat_id: chatId,
          message_id: id,
          reaction: [{ type: 'emoji', emoji: normalized }],
        },
        AbortSignal.any([this.#signal(), signal]),
      );
    } catch (error) {
      await this.#recordMigration(chatId, error);
      if (
        error instanceof BotApiError &&
        /reaction_invalid|reaction is not allowed/i.test(
          error.description ?? '',
        )
      )
        throw new ToolFailure(
          'This Telegram chat does not allow that reaction',
        );
      throw error;
    }
  }

  sendSticker(
    message: MediaDestination & { fileId: string },
    signal: AbortSignal,
  ) {
    if (!/^[\w-]+$/.test(message.fileId))
      throw new ToolFailure('Expected a Telegram sticker file ID');
    return this.#sendMedia(
      message,
      'sendSticker',
      { sticker: message.fileId },
      '[sticker]',
      signal,
    );
  }

  sendAudio(message: MediaUpload, signal: AbortSignal) {
    const { mime } = message.file;
    const { maxBytes } = telegramUploadLimits.audio;
    if (mime === 'audio/ogg')
      return this.#upload(message, 'sendVoice', 'voice', maxBytes, signal);
    if (mime === 'audio/mp4')
      return this.#upload(message, 'sendAudio', 'audio', maxBytes, signal);
    throw new ToolFailure('Telegram requires Ogg/Opus voice or AAC/M4A audio');
  }

  imageCaptionLength(message: OutboundMessage) {
    return telegramMessageParts(message, this.#ctx?.getUser).reduce(
      (length, { text }) => length + [...text].length,
      0,
    );
  }

  #caption(message: MediaDestination & ImageCaption) {
    if (!message.caption?.trim()) return;
    const parts = telegramMessageParts(
      { ...message, text: message.caption },
      this.#ctx?.getUser,
    );
    const first = parts[0];
    if (
      parts.length !== 1 ||
      !first ||
      [...first.text].length > telegramUploadLimits.images.maxCaption
    )
      throw new ToolFailure(
        'Telegram image caption exceeds the 1024 character limit',
      );
    return first;
  }

  sendImage(message: ImageUpload, signal: AbortSignal): Promise<SendReceipt> {
    const photo = uploadFile(
      message,
      'photo',
      telegramUploadLimits.images.maxBytes,
    );
    const caption = this.#caption(message);
    const keyboard = inlineKeyboard(message.buttons, message.approval);
    const sent = this.#sendMedia(
      message,
      'sendPhoto',
      {
        photo,
        reply_markup: keyboard.length
          ? { inline_keyboard: keyboard }
          : undefined,
      },
      mediaLabels.photo,
      signal,
      caption,
    );
    return message.approval
      ? sent.then((receipt) => ({
          ...receipt,
          approvalEntities: approvalEntities(caption),
        }))
      : sent;
  }

  sendImageGroup(message: ImageGroupUpload, signal: AbortSignal) {
    const { maxBytes, maxGroup } = telegramUploadLimits.images;
    if (message.images.length < 2 || message.images.length > maxGroup)
      throw new ToolFailure(
        `Telegram image groups need 2 to ${maxGroup} images`,
      );
    const files = Object.fromEntries(
      message.images.map((image, index) => [
        `photo${index}`,
        uploadFile(image, 'photo', maxBytes),
      ]),
    );
    return this.#sendMedia(
      message,
      'sendMediaGroup',
      files,
      mediaLabels.photo,
      signal,
      this.#caption(message),
      Object.keys(files),
    );
  }

  sendFile(message: MediaUpload, signal: AbortSignal) {
    return message.file.mime === 'video/mp4'
      ? this.#upload(
          message,
          'sendVideo',
          'video',
          telegramUploadLimits.files.maxBytes,
          signal,
        )
      : this.#upload(
          message,
          'sendDocument',
          'document',
          telegramUploadLimits.files.maxBytes,
          signal,
        );
  }

  #upload(
    message: MediaUpload,
    method: SendMethod,
    field: keyof typeof mediaLabels,
    limit: number,
    signal: AbortSignal,
  ) {
    return this.#sendMedia(
      message,
      method,
      { [field]: uploadFile(message, field, limit) },
      mediaLabels[field],
      signal,
    );
  }

  #withEntitiesFallback<T>(
    run: (formatted: boolean, retry?: boolean) => Promise<T>,
    enabled: boolean,
  ) {
    return run(true).catch((error: unknown) => {
      if (!enabled || !(error instanceof BotApiError) || !error.invalidEntities)
        throw error;
      this.#ctx?.logError?.('telegram.entities_rejected', error);
      return run(false, true);
    });
  }

  async #sendMedia(
    message: MediaDestination,
    method: SendMethod,
    body: Record<string, unknown>,
    text: string,
    signal: AbortSignal,
    caption?: ReturnType<typeof telegramMessageParts>[number],
    group?: readonly string[],
  ) {
    const send = this.#sender(
      message,
      AbortSignal.any([this.#signal(), signal]),
    );
    const parts: SendPart[] = [];
    let captionFormatting: TelegramEntity[] | undefined;
    try {
      const { result, chatId } = await this.#withEntitiesFallback(
        (formatted, retry) => {
          captionFormatting = formatted ? caption?.entities : undefined;
          const fields = caption && {
            caption: caption.text,
            caption_entities: formatted ? caption.entities : undefined,
          };
          const media = group?.map((key, index) => ({
            type: 'photo',
            media: `attach://${key}`,
            ...(index === 0 && fields),
          }));
          return send(
            method,
            { ...body, ...(media ? { media } : fields) },
            retry ? 0 : undefined,
          );
        },
        !!caption?.entities?.length,
      );
      const sent = group ? (Array.isArray(result) ? result : []) : [result];
      for (const [index, value] of sent.entries()) {
        const part = sentPart(
          value,
          chatId,
          index === 0 ? (caption?.text ?? text) : text,
          index === 0 ? (captionFormatting ?? []) : [],
        );
        if (part) parts.push(part);
      }
      if (parts.length !== (group?.length ?? 1))
        throw new BotApiError(method, undefined);
      if (
        group &&
        (!parts[0]?.albumId ||
          parts.some(({ albumId }) => albumId !== parts[0]?.albumId))
      )
        throw new BotApiError(method, undefined);
      return { messageId: parts[0]!.messageId, parts };
    } catch (error) {
      throw new SendFailure(
        {
          parts,
          deliveryUnknown:
            !(error instanceof BotApiError) || error.unknownDelivery,
        },
        error,
      );
    }
  }

  stickerSetName({ set }: Pick<InboundAttachment, 'set'>) {
    if (set && stickerSetPattern.test(set)) return set.toLowerCase();
  }

  // A sticker from a named set can be fetched independently of the conversation.
  publicStickerId(
    attachment: Pick<InboundAttachment, 'kind' | 'set' | 'stickerId'>,
  ) {
    if (this.stickerSetName(attachment)) return attachment.stickerId;
  }

  async getStickerSet(name: string, signal: AbortSignal) {
    const response = record(
      await this.#api.call(
        'getStickerSet',
        { name },
        AbortSignal.any([this.#signal(), signal]),
      ),
    );
    const stickers = response?.stickers;
    if (!Array.isArray(stickers) || !stickers.length)
      throw new Error('Telegram returned an empty or invalid sticker set');
    return stickers.map((value: unknown, index) =>
      telegramSetSticker(value, name, index),
    );
  }

  downloadAttachment(
    ...args: Parameters<NonNullable<PlatformAdapter['downloadAttachment']>>
  ) {
    return this.#api.downloadAttachment(...args);
  }

  typing(
    chat: Pick<OutboundMessage, 'chatId' | 'threadId'>,
    task: AbortSignal,
  ) {
    const signal = AbortSignal.any([this.#signal(), task]);
    if (signal.aborted) return;
    const ctx = this.#ctx;
    const send = () => {
      // A rate-limited or slow typing action must never pile up behind the next refresh.
      if (busy) return;
      busy = true;
      void this.#api
        .call(
          'sendChatAction',
          {
            ...destination(chat),
            action: 'typing',
          },
          signal,
          0,
        )
        .catch((error: unknown) => {
          if (!signal.aborted) ctx?.logError?.('telegram.typing_failed', error);
        })
        .finally(() => {
          busy = false;
        });
    };
    let busy = false;
    send();
    const timer = setInterval(send, this.#typingIntervalMs);
    timer.unref();
    signal.addEventListener('abort', () => clearInterval(timer), {
      once: true,
    });
  }

  async respondToApproval({
    chatId,
    decisionText,
    entities,
    image,
    messageId,
    notice,
    pre,
    prompt,
    queryId,
  }: ApprovalFeedback) {
    const signal = this.#signal();
    let sent: SentText | undefined;
    try {
      if (queryId)
        await this.#api.call(
          'answerCallbackQuery',
          { callback_query_id: queryId, text: notice || undefined },
          signal,
        );
    } finally {
      if (decisionText) {
        const suffix = '\n\n' + decisionText;
        const limit = image
          ? telegramUploadLimits.images.maxCaption
          : maxMessage;
        const display = prompt
          ? (splitText(prompt)[0] ?? '')
              .slice(0, limit - suffix.length)
              .replace(/[\uD800-\uDBFF]$/u, '')
          : '';
        const text = display ? display + suffix : decisionText;
        const formatting = (
          entities ?? (pre ? [{ ...pre, type: 'pre' as const }] : [])
        )
          .filter(({ offset }) => offset < display.length)
          .map((entity) => ({
            ...entity,
            length: Math.min(entity.length, display.length - entity.offset),
          }));
        const rendered = telegramMessageParts({
          chatId,
          text,
          entities: formatting,
        });
        const address = { chat_id: chatId, message_id: Number(messageId) };
        const reply_markup = { inline_keyboard: [] };
        try {
          await this.#api.call(
            image ? 'editMessageCaption' : 'editMessageText',
            image
              ? {
                  ...address,
                  caption: text,
                  caption_entities: rendered[0]?.entities,
                  reply_markup,
                }
              : {
                  ...address,
                  text,
                  entities: rendered[0]?.entities,
                  reply_markup,
                },
            signal,
          );
          sent = { text, entities: sentEntities(rendered[0]?.entities) };
        } catch (error) {
          await this.#recordMigration(chatId, error);
          throw error;
        }
      }
    }
    return sent && { shown: sent };
  }

  async setStatusReaction(
    { chatId, messageId }: Pick<InboundMessage, 'chatId' | 'messageId'>,
    status: StatusReaction,
    signal: AbortSignal,
  ) {
    // Bots may only use Telegram's fixed reaction set, which has no ⏳.
    const emoji = {
      queued: '😴',
      pending: '👀',
      approved: '👍',
      denied: '👎',
      none: null,
    }[status];
    try {
      await this.#api.call(
        'setMessageReaction',
        {
          chat_id: chatId,
          message_id: Number(messageId),
          reaction: emoji ? [{ type: 'emoji', emoji }] : [],
        },
        AbortSignal.any([this.#signal(), signal]),
        0,
      );
    } catch (error) {
      await this.#recordMigration(chatId, error);
      throw error;
    }
  }

  async updateChoices(update: ChoiceUpdate, signal?: AbortSignal) {
    const { buttons, chatId, messageId } = update;
    const parts = telegramMessageParts(update, this.#ctx?.getUser);
    if (parts.length !== 1)
      throw new Error('A Telegram menu edit must fit in one message');
    const { text, entities } = parts[0]!;
    const sent = { text, entities: sentEntities(entities) };
    const attached = this.#signal();
    try {
      await this.#api.call(
        'editMessageText',
        {
          chat_id: chatId,
          message_id: Number(messageId),
          text,
          entities,
          reply_markup: { inline_keyboard: inlineKeyboard(buttons) },
        },
        signal ? AbortSignal.any([attached, signal]) : attached,
      );
    } catch (error) {
      if (
        error instanceof BotApiError &&
        error.code === 400 &&
        /\bmessage is not modified\b/i.test(error.description ?? '')
      )
        return sent;
      await this.#recordMigration(chatId, error);
      throw error;
    }
    return sent;
  }

  async #recordMigration(chatId: string, error: unknown) {
    if (!(error instanceof BotApiError) || error.code !== 400) return;
    const newChatId = error.parameters.migrateToChatId;
    if (!newChatId || newChatId === chatId) return;
    await this.#ctx?.emit({ type: 'chat-migrated', chatId, newChatId });
    const resolved = this.#ctx?.resolveChatId?.(chatId) ?? newChatId;
    return resolved === chatId ? undefined : resolved;
  }

  #signal() {
    if (!this.#controller) throw new Error('Telegram adapter is detached');
    const caller = this.#ctx?.signal;
    return caller
      ? AbortSignal.any([this.#controller.signal, caller])
      : this.#controller.signal;
  }
}

function positiveId(value: string) {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 && String(id) === value;
}

function destination({
  chatId,
  threadId,
}: Pick<OutboundMessage, 'chatId' | 'threadId'>) {
  return {
    chat_id: chatId,
    message_thread_id: threadId === undefined ? undefined : Number(threadId),
  };
}

const telegram: PlatformFactory = (config, ctx) => {
  const token = config.tokenEnv && ctx.credential(config.tokenEnv);
  if (!token)
    throw new Error('Telegram requires tokenEnv with a configured credential');
  return new TelegramAdapter({ fetch: ctx.fetch }, config.id, token, {
    richMessages: config.richMessages,
  });
};
telegram.label = 'Telegram';
telegram.mentionSyntax = telegramMentionSyntax;
telegram.richMessages = true;
// Telegram's service account posts channel messages forwarded into discussion groups.
telegram.serviceUserIds = ['777000'];
telegram.userIdPattern = /^\d+$/u;

export default definePlugin({
  name: 'platform-telegram',
  checks: telegramChecks,
  credentialNames: (entry) =>
    'tokenEnv' in entry && typeof entry.tokenEnv === 'string'
      ? [entry.tokenEnv]
      : [],
  setupSteps: telegramSetup,
  adapters: { telegram },
});
