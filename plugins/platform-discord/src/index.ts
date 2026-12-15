import type {
  AdapterContext,
  ApprovalFeedback,
  ChoiceUpdate,
  EditedText,
  ImageUpload,
  InboundAttachment,
  InboundMessage,
  MediaDestination,
  MediaUpload,
  MessageTarget,
  OutboundMessage,
  PlatformAdapter,
  PlatformCapabilities,
  PlatformFactory,
  SendPart,
  SendReceipt,
  StatusReaction,
} from '@tsugimori/plugin-sdk';

import {
  attachmentBytes,
  attachmentMime,
  definePlugin,
  PlatformStartError,
  SendFailure,
  ToolFailure,
} from '@tsugimori/plugin-sdk';

import type {
  GatewayConnection,
  GatewayConnector,
  GatewayDispatch,
} from './gateway.ts';
import type {
  ChannelInfo,
  DiscordChannel,
  DiscordMessage,
  DiscordUser,
} from './inbound.ts';
import type { BotUser } from './setup.ts';

import {
  discordGateway,
  fatalCloseCodes,
  gatewayIdleReconnectMs,
  gatewayIntents,
} from './gateway.ts';
import {
  attachmentRef,
  channelInfo,
  displayName,
  dmChannelType,
  inboundMessage,
  isUserMessage,
} from './inbound.ts';
import { closeFailure, tokenFailure } from './messages.ts';
import { createRest, DiscordApi, DiscordError, isNotFound } from './rest.ts';
import {
  discordChecks,
  discordIdentity,
  discordSetup,
  invalidToken,
} from './setup.ts';
import {
  discordContent,
  discordMentionSyntax,
  discordMessageParts,
  escapeText,
  maxMessage,
} from './text.ts';

export { gatewayIdleReconnectMs, gatewayIntents } from './gateway.ts';
export type { GatewayConnector } from './gateway.ts';

/**
 * Discord's default upload limit for each file of a message, 20 MiB
 * (https://docs.discord.com/developers/reference#uploading-files). Servers
 * with boosts allow more; the adapter keeps to the limit every chat has.
 */
const uploadMaxBytes = 20 * 1024 * 1024;
/** Five action rows of five buttons each. */
const buttonsPerRow = 5;
const maxButtonRows = 5;
const maxButtonLabel = 80;
const maxCustomId = 100;
/** SUPPRESS_EMBEDS: no link previews. */
const suppressEmbeds = 1 << 2;
/** EPHEMERAL: only the person who pressed the button sees the message. */
const ephemeral = 1 << 6;
/** DEFERRED_UPDATE_MESSAGE: acknowledge a button press without changing the message yet. */
const deferredUpdate = 6;
const componentInteraction = 3;
/** Users only: never @everyone, @here or roles. */
const allowedMentions = { parse: ['users'] };
const startupTimeoutMs = 30_000;
const reconnectDelayMs = { initial: 1_000, max: 300_000 };
const maxStatusReactions = 1_000;
const statusEmoji: Record<StatusReaction, string | undefined> = {
  queued: '⏳',
  pending: '👀',
  approved: '👍',
  denied: '👎',
  none: undefined,
};

export const discordAgentGuidance = [
  'Discord renders Markdown: **bold**, *italic*, ~~strikethrough~~, `code`, code blocks, > quotes, # headings (levels 1 to 3), lists and [text](URL) links. It has no tables, so a Markdown table arrives as a code block; prefer short lists or sections over tables.',
  'To tag (mention) someone on Discord, write [Name](discord://user?id=ID) with the sender id from their message; Discord shows it as a ping of that person. @everyone, @here and role mentions never notify anyone. Tag people only when they need to see the message.',
].join('\n');

export interface Clock {
  clearTimeout(handle: unknown): void;
  now(): number;
  setTimeout(callback: () => void, ms: number): unknown;
}

const systemClock: Clock = {
  now: Date.now,
  setTimeout(callback, ms) {
    return setTimeout(callback, ms).unref();
  },
  clearTimeout(handle) {
    clearTimeout(handle as NodeJS.Timeout);
  },
};

interface Interaction {
  application_id: string;
  channel_id?: string;
  data?: { custom_id?: string };
  guild_id?: string;
  id: string;
  member?: { nick?: string | null; user?: DiscordUser };
  message?: { id: string };
  token: string;
  type: number;
  user?: DiscordUser;
}

function retryAfterMs(error: unknown) {
  return error instanceof DiscordError ? error.retryAfterMs : undefined;
}

function deliveryUnknown(error: unknown) {
  return !(error instanceof DiscordError) || error.deliveryUnknown;
}

function buttonComponents(buttons: OutboundMessage['buttons']) {
  const list = buttons ?? [];
  if (list.length > buttonsPerRow * maxButtonRows)
    throw new Error(
      `Discord messages hold at most ${buttonsPerRow * maxButtonRows} buttons`,
    );
  const rows = [];
  for (let start = 0; start < list.length; start += buttonsPerRow)
    rows.push({
      type: 1,
      components: list
        .slice(start, start + buttonsPerRow)
        .map(({ id, label }) => {
          if (!id || id.length > maxCustomId)
            throw new Error('Discord button IDs must have 1 to 100 characters');
          return {
            type: 2,
            style: 2,
            label: [...label].slice(0, maxButtonLabel).join('') || '…',
            custom_id: id,
          };
        }),
    });
  return rows;
}

function isSnowflake(value: string | undefined): value is string {
  return value !== undefined && /^\d{1,20}$/u.test(value);
}

export class DiscordAdapter implements PlatformAdapter {
  readonly id: string;
  readonly kind = 'discord';
  readonly agentGuidance = discordAgentGuidance;
  readonly capabilities: PlatformCapabilities = {
    deleteEvents: true,
    files: { maxBytes: uploadMaxBytes },
    images: { maxBytes: uploadMaxBytes, maxCaption: maxMessage, buttons: true },
    inlineButtons: true,
    maxInlineButtons: buttonsPerRow * maxButtonRows,
    maxTextLength: maxMessage,
    outboundPush: 'free',
    reactions: true,
    richText: true,
    threadsFollowParent: true,
  };
  readonly #api: DiscordApi;
  readonly #token: string;
  readonly #fetch: typeof globalThis.fetch;
  readonly #connect: GatewayConnector;
  readonly #clock: Clock;
  readonly #typingIntervalMs: number;
  #ctx?: AdapterContext;
  #controller?: AbortController;
  #connection?: GatewayConnection;
  #bot?: BotUser;
  #queue: Promise<void> = Promise.resolve();
  #lastEventAt = 0;
  #timer?: unknown;
  #reconnectDelay = reconnectDelayMs.initial;
  readonly #channels = new Map<string, ChannelInfo>();
  readonly #dmByUser = new Map<string, string>();
  readonly #userByDm = new Map<string, string>();
  readonly #statusReactions = new Map<string, string>();

  constructor(
    {
      clock = systemClock,
      connect = discordGateway,
      fetch = globalThis.fetch,
      typingIntervalMs = 8_000,
    }: {
      clock?: Clock;
      connect?: GatewayConnector;
      fetch?: typeof globalThis.fetch;
      typingIntervalMs?: number;
    },
    id: string,
    token: string,
  ) {
    this.id = id;
    this.#api = new DiscordApi(createRest(fetch, token));
    this.#token = token;
    this.#fetch = fetch;
    this.#connect = connect;
    this.#clock = clock;
    this.#typingIntervalMs = typingIntervalMs;
  }

  get botIdentity() {
    const bot = this.#bot;
    return (
      bot && {
        id: bot.id,
        username: bot.username,
        ...(bot.displayName && { displayName: bot.displayName }),
      }
    );
  }

  messageLink({
    chatId,
    messageId,
    threadId,
  }: {
    chatId: string;
    messageId?: string;
    threadId?: string;
  }) {
    const channel = threadId ?? chatId;
    const guildId =
      this.#channels.get(channel)?.guildId ??
      this.#channels.get(chatId)?.guildId;
    if (!isSnowflake(guildId) || !isSnowflake(channel)) return;
    if (messageId !== undefined && !isSnowflake(messageId)) return;
    return `https://discord.com/channels/${guildId}/${channel}${messageId === undefined ? '' : `/${messageId}`}`;
  }

  async start(ctx: AdapterContext) {
    ctx.signal?.throwIfAborted();
    if (this.#controller) throw new Error('Discord adapter is already started');
    const controller = new AbortController();
    this.#controller = controller;
    this.#ctx = ctx;
    const active = ctx.signal
      ? AbortSignal.any([controller.signal, ctx.signal])
      : controller.signal;
    // Events wait for the gateway to be ready for them, in arrival order.
    this.#queue = this.#untilReady(ctx, active);
    try {
      const startup = AbortSignal.any([
        active,
        AbortSignal.timeout(startupTimeoutMs),
      ]);
      this.#bot = await discordIdentity(this.#api, startup);
      await this.#open(startup);
      this.#scheduleIdleCheck();
    } catch (error) {
      if (this.#controller === controller) await this.#detach(controller);
      ctx.signal?.throwIfAborted();
      if (invalidToken(error))
        throw new PlatformStartError((error as Error).message, {
          failure: { ...tokenFailure, error },
        });
      const retryAfter = retryAfterMs(error);
      if (retryAfter !== undefined)
        throw new PlatformStartError((error as Error).message, {
          retryAfterMs: retryAfter,
        });
      throw error;
    }
  }

  async stop() {
    const controller = this.#controller;
    if (!controller) return;
    await this.#detach(controller);
  }

  async #detach(controller: AbortController) {
    controller.abort();
    this.#clearTimer();
    const connection = this.#connection;
    this.#connection = undefined;
    try {
      await connection?.close();
      await this.#queue;
    } catch (error) {
      this.#ctx?.logError?.('discord.gateway_close_failed', error);
    } finally {
      if (this.#controller === controller) {
        this.#controller = undefined;
        this.#ctx = undefined;
        this.#bot = undefined;
      }
    }
  }

  async #untilReady(ctx: AdapterContext, signal: AbortSignal) {
    if (!ctx.ready) return;
    const stopped = Promise.withResolvers<void>();
    const stop = () => stopped.resolve();
    signal.addEventListener('abort', stop, { once: true });
    try {
      await Promise.race([ctx.ready, stopped.promise]);
    } finally {
      signal.removeEventListener('abort', stop);
    }
  }

  /** Open a gateway connection and wait for READY or a refusal. */
  #open(signal: AbortSignal) {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    let settled = false;
    const settle = (error?: unknown) => {
      if (settled) return false;
      settled = true;
      if (error === undefined) resolve();
      else reject(error);
      return true;
    };
    this.#lastEventAt = this.#clock.now();
    const connection: GatewayConnection = this.#connect({
      rest: this.#api.rest,
      token: this.#token,
      intents: gatewayIntents,
      handlers: {
        dispatch: (event) => {
          if (this.#connection !== connection) return;
          this.#lastEventAt = this.#clock.now();
          if (event.t === 'READY') {
            this.#ready(event.d);
            settle();
          } else this.#dispatch(event);
        },
        closed: (code) => {
          if (this.#connection !== connection) return;
          if (!fatalCloseCodes.has(code)) {
            this.#ctx?.logDebug?.(`discord.gateway_closed ${code}`);
            return;
          }
          const failure = new PlatformStartError(
            `Discord closed the gateway with code ${code}`,
            { failure: closeFailure(code) },
          );
          if (!settle(failure)) this.#fail(failure);
        },
        failed: (error) => {
          if (this.#connection !== connection) return;
          if (settle(error)) return;
          this.#ctx?.logError?.('discord.gateway_failed', error);
          void this.#reconnect('connection failed');
        },
        warn: (event, error) => this.#ctx?.logError?.(event, error),
      },
    });
    this.#connection = connection;
    const abort = () => settle(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    return promise
      .finally(() => signal.removeEventListener('abort', abort))
      .catch(async (error: unknown) => {
        if (this.#connection === connection) this.#connection = undefined;
        await connection
          .close()
          .catch((closeError: unknown) =>
            this.#ctx?.logError?.('discord.gateway_close_failed', closeError),
          );
        throw error;
      });
  }

  #ready(data: unknown) {
    const user = (data as { user?: DiscordUser } | undefined)?.user;
    if (user?.id)
      this.#bot = {
        id: user.id,
        username: user.username,
        ...(user.global_name && { displayName: user.global_name }),
      };
  }

  /** A refused connection: record it and leave it closed. */
  #fail(error: PlatformStartError) {
    this.#ctx?.logError?.('discord.gateway_refused', error);
    this.#clearTimer();
    const connection = this.#connection;
    this.#connection = undefined;
    void connection
      ?.close()
      .catch((closeError: unknown) =>
        this.#ctx?.logError?.('discord.gateway_close_failed', closeError),
      );
  }

  #clearTimer() {
    if (this.#timer !== undefined) this.#clock.clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  #scheduleIdleCheck() {
    this.#clearTimer();
    const due = this.#lastEventAt + gatewayIdleReconnectMs - this.#clock.now();
    this.#timer = this.#clock.setTimeout(
      () => {
        this.#timer = undefined;
        if (!this.#controller || this.#controller.signal.aborted) return;
        if (this.#clock.now() - this.#lastEventAt >= gatewayIdleReconnectMs)
          void this.#reconnect('no gateway event for 4 hours');
        else this.#scheduleIdleCheck();
      },
      Math.max(0, due),
    );
  }

  async #reconnect(reason: string) {
    const controller = this.#controller;
    if (!controller || controller.signal.aborted) return;
    this.#clearTimer();
    this.#ctx?.logWarning?.('discord.gateway_reconnect', reason);
    const previous = this.#connection;
    this.#connection = undefined;
    await previous
      ?.close()
      .catch((error: unknown) =>
        this.#ctx?.logError?.('discord.gateway_close_failed', error),
      );
    if (controller.signal.aborted) return;
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(startupTimeoutMs),
    ]);
    try {
      await this.#open(signal);
      this.#reconnectDelay = reconnectDelayMs.initial;
      this.#scheduleIdleCheck();
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof PlatformStartError && 'failure' in error.options) {
        this.#fail(error);
        return;
      }
      this.#ctx?.logError?.('discord.gateway_reconnect_failed', error);
      const delay = this.#reconnectDelay;
      this.#reconnectDelay = Math.min(delay * 2, reconnectDelayMs.max);
      this.#timer = this.#clock.setTimeout(() => {
        this.#timer = undefined;
        void this.#reconnect('retry after a failed reconnect');
      }, delay);
    }
  }

  #enqueue(task: (signal: AbortSignal) => Promise<void>) {
    const signal = this.#signal();
    this.#queue = this.#queue
      .then(() => (signal.aborted ? undefined : task(signal)))
      .catch((error: unknown) => {
        if (!signal.aborted)
          this.#ctx?.logError?.('discord.inbound_failed', error);
      });
  }

  #dispatch({ t, d }: GatewayDispatch) {
    switch (t) {
      case 'GUILD_CREATE': {
        const guild = d as {
          channels?: DiscordChannel[];
          id: string;
          threads?: DiscordChannel[];
        };
        for (const channel of [
          ...(guild.channels ?? []),
          ...(guild.threads ?? []),
        ])
          this.#remember(channel, guild.id);
        break;
      }
      case 'CHANNEL_CREATE':
      case 'CHANNEL_UPDATE':
      case 'THREAD_CREATE':
      case 'THREAD_UPDATE':
        this.#remember(d as DiscordChannel);
        break;
      case 'CHANNEL_DELETE':
      case 'THREAD_DELETE':
        this.#channels.delete((d as { id: string }).id);
        break;
      case 'THREAD_LIST_SYNC': {
        const sync = d as { guild_id: string; threads?: DiscordChannel[] };
        for (const thread of sync.threads ?? [])
          this.#remember(thread, sync.guild_id);
        break;
      }
      case 'MESSAGE_CREATE':
      case 'MESSAGE_UPDATE':
        this.#enqueue((signal) =>
          this.#message(d as DiscordMessage, t === 'MESSAGE_UPDATE', signal),
        );
        break;
      case 'MESSAGE_DELETE': {
        const deleted = d as {
          channel_id: string;
          guild_id?: string;
          id: string;
        };
        this.#enqueue((signal) => this.#deleted(deleted, [deleted.id], signal));
        break;
      }
      case 'MESSAGE_DELETE_BULK': {
        const deleted = d as {
          channel_id: string;
          guild_id?: string;
          ids: string[];
        };
        this.#enqueue((signal) => this.#deleted(deleted, deleted.ids, signal));
        break;
      }
      case 'INTERACTION_CREATE':
        this.#interaction(d as Interaction);
        break;
    }
  }

  #remember(channel: DiscordChannel, guildId?: string) {
    if (channel.type === dmChannelType) {
      const user = channel.recipients?.[0]?.id;
      if (user) this.#rememberDm(user, channel.id);
      return;
    }
    this.#channels.set(channel.id, channelInfo(channel, guildId));
  }

  #rememberDm(userId: string, channelId: string) {
    this.#dmByUser.set(userId, channelId);
    this.#userByDm.set(channelId, userId);
  }

  /** A guild channel or thread, from the cache or from Discord. */
  async #channel(channelId: string, signal: AbortSignal) {
    const cached = this.#channels.get(channelId);
    if (cached) return cached;
    try {
      const channel = await this.#api.call<DiscordChannel>(
        'GET',
        `/channels/${channelId}`,
        { signal },
      );
      this.#remember(channel);
      return this.#channels.get(channelId);
    } catch (error) {
      signal.throwIfAborted();
      // Without the parent, a thread's message still arrives, under the thread's own ID.
      this.#ctx?.logError?.('discord.channel_lookup_failed', error);
    }
  }

  async #message(
    message: DiscordMessage,
    edited: boolean,
    signal: AbortSignal,
  ) {
    const bot = this.#bot;
    const author = message.author;
    if (!bot || !author || author.id === bot.id || !isUserMessage(message))
      return;
    // An update without an edit time only added link previews.
    if (edited && !message.edited_timestamp) return;
    const guild = message.guild_id !== undefined;
    if (!guild) this.#rememberDm(author.id, message.channel_id);
    const channel = guild
      ? await this.#channel(message.channel_id, signal)
      : undefined;
    await this.#ctx?.emit(
      inboundMessage(
        { ...message, author },
        { botId: bot.id, channel, edited },
      ),
    );
  }

  async #deleted(
    {
      channel_id: channelId,
      guild_id: guildId,
    }: { channel_id: string; guild_id?: string },
    ids: readonly string[],
    signal: AbortSignal,
  ) {
    let address: Pick<InboundMessage, 'chatId' | 'threadId'>;
    if (guildId !== undefined) {
      const parentId = (await this.#channel(channelId, signal))?.parentId;
      address = parentId
        ? { chatId: parentId, threadId: channelId }
        : { chatId: channelId };
    } else {
      let userId = this.#userByDm.get(channelId);
      if (!userId) {
        const channel = await this.#api.call<DiscordChannel>(
          'GET',
          `/channels/${channelId}`,
          { signal },
        );
        this.#remember(channel);
        userId = this.#userByDm.get(channelId);
      }
      if (!userId)
        throw new Error(`Discord DM channel ${channelId} has no recipient`);
      address = { chatId: userId };
    }
    for (const messageId of ids)
      await this.#ctx?.emit({ type: 'delete', ...address, messageId });
  }

  #interaction(interaction: Interaction) {
    if (interaction.type !== componentInteraction) return;
    const signal = this.#signal();
    // Discord shows "This interaction failed" unless it hears back within 3 s,
    // so the press is acknowledged before the gateway sees it.
    const acknowledged = this.#api
      .call(
        'POST',
        `/interactions/${interaction.id}/${interaction.token}/callback`,
        {
          auth: false,
          body: { type: deferredUpdate },
          label: '/interactions/:id/:token/callback',
          signal,
        },
      )
      .then(
        () => true,
        (error: unknown) => {
          if (!signal.aborted)
            this.#ctx?.logError?.('discord.interaction_ack_failed', error);
          return false;
        },
      );
    this.#enqueue(async (signal) => {
      const acked = await acknowledged;
      const user = interaction.member?.user ?? interaction.user;
      const messageId = interaction.message?.id;
      const callbackId = interaction.data?.custom_id;
      const channelId = interaction.channel_id;
      if (!user || !messageId || !callbackId || !channelId) return;
      let address: Pick<InboundMessage, 'chatId' | 'threadId'>;
      if (interaction.guild_id === undefined) {
        this.#rememberDm(user.id, channelId);
        address = { chatId: user.id };
      } else {
        const parentId = (await this.#channel(channelId, signal))?.parentId;
        address = parentId
          ? { chatId: parentId, threadId: channelId }
          : { chatId: channelId };
      }
      await this.#ctx?.emit({
        type: 'callback',
        ...address,
        messageId,
        callbackId,
        ...(acked && {
          queryId: `${interaction.application_id}/${interaction.token}`,
        }),
        userId: user.id,
        userDisplay: displayName(user, interaction.member),
        userUsername: user.username,
      });
    });
  }

  /**
   * The channel to post in: the thread, the DM channel of a user's chat, or
   * the channel itself. A chat ID the adapter has not seen since it started
   * is looked up; one that is not a channel is a user, whose DM is opened.
   */
  async #target(
    { chatId, threadId }: Pick<OutboundMessage, 'chatId' | 'threadId'>,
    signal: AbortSignal,
  ) {
    if (threadId) return threadId;
    const dm = this.#dmByUser.get(chatId);
    if (dm) return dm;
    if (this.#channels.has(chatId)) return chatId;
    try {
      const channel = await this.#api.call<DiscordChannel>(
        'GET',
        `/channels/${chatId}`,
        { signal },
      );
      this.#remember(channel);
      return chatId;
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
    const channel = await this.#api.call<DiscordChannel>(
      'POST',
      '/users/@me/channels',
      { body: { recipient_id: chatId }, signal },
    );
    this.#rememberDm(chatId, channel.id);
    return channel.id;
  }

  async send(
    message: OutboundMessage,
    options?: Parameters<PlatformAdapter['send']>[1],
  ): Promise<SendReceipt> {
    const signal = options?.signal
      ? AbortSignal.any([this.#signal(), options.signal])
      : this.#signal();
    const parts: SendPart[] = [];
    let chunks: string[];
    let components: ReturnType<typeof buttonComponents>;
    let channelId: string;
    try {
      chunks = discordMessageParts(message);
      if (!chunks.length) throw new Error('Empty Discord message');
      components = buttonComponents(message.buttons);
      channelId = await this.#target(message, signal);
    } catch (error) {
      throw new SendFailure(
        { parts, deliveryUnknown: false, retryAfterMs: retryAfterMs(error) },
        error,
      );
    }
    const controls = message.approval ? chunks.length - 1 : 0;
    for (const [index, content] of chunks.entries()) {
      try {
        const sent = await this.#api.call<{ id: string }>(
          'POST',
          `/channels/${channelId}/messages`,
          {
            body: {
              content,
              allowed_mentions: allowedMentions,
              ...(index === 0 &&
                message.replyTo && {
                  message_reference: {
                    message_id: message.replyTo,
                    fail_if_not_exists: false,
                  },
                }),
              ...(index === controls && components.length && { components }),
              ...(message.linkPreview === false && { flags: suppressEmbeds }),
            },
            signal,
          },
        );
        parts.push({ messageId: sent.id, text: content, raw: { id: sent.id } });
      } catch (error) {
        throw new SendFailure(
          {
            parts,
            deliveryUnknown: deliveryUnknown(error),
            retryAfterMs: retryAfterMs(error),
          },
          error,
        );
      }
    }
    return { messageId: parts[controls]!.messageId, parts };
  }

  async #upload(
    message: MediaUpload & Partial<ImageUpload>,
    label: string,
    signal: AbortSignal,
  ): Promise<SendReceipt> {
    const { file } = message;
    if (file.bytes.byteLength > uploadMaxBytes)
      throw new ToolFailure(
        `Discord uploads are limited to ${uploadMaxBytes / 1024 ** 2} MB per file`,
      );
    const caption = message.caption?.trim()
      ? discordMessageParts({ ...message, text: message.caption })
      : [];
    if (caption.length > 1)
      throw new ToolFailure(
        `Discord captions are limited to ${maxMessage} characters`,
      );
    const content = caption[0];
    const active = AbortSignal.any([this.#signal(), signal]);
    let components: ReturnType<typeof buttonComponents>;
    let channelId: string;
    try {
      components = buttonComponents(message.buttons);
      channelId = await this.#target(message, active);
    } catch (error) {
      throw new SendFailure(
        {
          parts: [],
          deliveryUnknown: false,
          retryAfterMs: retryAfterMs(error),
        },
        error,
      );
    }
    try {
      const sent = await this.#api.call<{ id: string }>(
        'POST',
        `/channels/${channelId}/messages`,
        {
          body: {
            ...(content && { content }),
            allowed_mentions: allowedMentions,
            attachments: [{ id: 0, filename: file.name }],
            ...(message.replyTo && {
              message_reference: {
                message_id: message.replyTo,
                fail_if_not_exists: false,
              },
            }),
            ...(components.length && { components }),
          },
          files: [
            {
              name: file.name,
              data: Buffer.from(file.bytes),
              ...(file.mime && { contentType: file.mime }),
            },
          ],
          signal: active,
        },
      );
      return {
        messageId: sent.id,
        parts: [
          { messageId: sent.id, text: content ?? label, raw: { id: sent.id } },
        ],
      };
    } catch (error) {
      throw new SendFailure(
        {
          parts: [],
          deliveryUnknown: deliveryUnknown(error),
          retryAfterMs: retryAfterMs(error),
        },
        error,
      );
    }
  }

  sendImage(message: ImageUpload, signal: AbortSignal) {
    return this.#upload(message, '[image]', signal);
  }

  sendFile(message: MediaUpload, signal: AbortSignal) {
    return this.#upload(message, '[file]', signal);
  }

  imageCaptionLength(message: OutboundMessage) {
    return discordContent(message).length;
  }

  async editMessage(
    target: MessageTarget,
    { format, text }: EditedText,
    signal: AbortSignal,
  ) {
    const parts = discordMessageParts({
      format,
      text,
      parseTextMentions: false,
    });
    if (parts.length !== 1)
      throw new ToolFailure('A Discord edit must fit in one message');
    const active = AbortSignal.any([this.#signal(), signal]);
    const channelId = await this.#target(target, active);
    await this.#api.call(
      'PATCH',
      `/channels/${channelId}/messages/${target.messageId}`,
      {
        body: { content: parts[0], allowed_mentions: allowedMentions },
        signal: active,
      },
    );
  }

  async updateChoices(update: ChoiceUpdate, signal?: AbortSignal) {
    const parts = discordMessageParts(update);
    if (parts.length !== 1)
      throw new Error('A Discord menu edit must fit in one message');
    const active = signal
      ? AbortSignal.any([this.#signal(), signal])
      : this.#signal();
    const channelId = await this.#target(update, active);
    await this.#api.call(
      'PATCH',
      `/channels/${channelId}/messages/${update.messageId}`,
      {
        body: {
          content: parts[0],
          allowed_mentions: allowedMentions,
          components: buttonComponents(update.buttons),
        },
        signal: active,
      },
    );
  }

  async deleteMessage(target: MessageTarget, signal?: AbortSignal) {
    const active = AbortSignal.any([
      this.#signal(),
      signal ?? AbortSignal.timeout(5_000),
    ]);
    const channelId = await this.#target(target, active);
    await this.#api.call(
      'DELETE',
      `/channels/${channelId}/messages/${target.messageId}`,
      { signal: active },
    );
  }

  typing(
    chat: Pick<OutboundMessage, 'chatId' | 'threadId'>,
    task: AbortSignal,
  ) {
    const signal = AbortSignal.any([this.#signal(), task]);
    if (signal.aborted) return;
    const ctx = this.#ctx;
    let busy = false;
    const send = () => {
      // A slow typing request must never pile up behind the next refresh.
      if (busy) return;
      busy = true;
      void this.#target(chat, signal)
        .then((channelId) =>
          this.#api.call('POST', `/channels/${channelId}/typing`, { signal }),
        )
        .catch((error: unknown) => {
          if (!signal.aborted) ctx?.logError?.('discord.typing_failed', error);
        })
        .finally(() => {
          busy = false;
        });
    };
    send();
    // Discord shows typing for 10 s after each request.
    const timer = setInterval(send, this.#typingIntervalMs);
    timer.unref();
    signal.addEventListener('abort', () => clearInterval(timer), {
      once: true,
    });
  }

  async sendReaction(
    {
      chatId,
      emoji,
      messageId,
      threadId,
    }: MediaDestination & { emoji: string; messageId: string },
    signal: AbortSignal,
  ) {
    if (!emoji.trim() || /[\s<>:]/u.test(emoji) || [...emoji].length > 16)
      throw new ToolFailure('Discord reactions take one Unicode emoji');
    const active = AbortSignal.any([this.#signal(), signal]);
    const channelId = await this.#target({ chatId, threadId }, active);
    try {
      await this.#react('PUT', channelId, messageId, emoji, active);
    } catch (error) {
      if (error instanceof DiscordError && error.code === 10014)
        throw new ToolFailure('Discord does not support this reaction emoji');
      throw error;
    }
  }

  #react(
    method: 'DELETE' | 'PUT',
    channelId: string,
    messageId: string,
    emoji: string,
    signal: AbortSignal,
  ) {
    return this.#api.call(
      method,
      `/channels/${channelId}/messages/${messageId}/reactions/${encodeURIComponent(emoji)}/@me`,
      { signal },
    );
  }

  async setStatusReaction(
    {
      chatId,
      messageId,
      threadId,
    }: Pick<InboundMessage, 'chatId' | 'messageId' | 'threadId'>,
    status: StatusReaction,
    signal: AbortSignal,
  ) {
    const active = AbortSignal.any([this.#signal(), signal]);
    const channelId = await this.#target({ chatId, threadId }, active);
    const key = `${channelId}/${messageId}`;
    const previous = this.#statusReactions.get(key);
    const emoji = statusEmoji[status];
    if (emoji === previous) return;
    if (emoji) await this.#react('PUT', channelId, messageId, emoji, active);
    this.#statusReactions.delete(key);
    if (emoji) {
      this.#statusReactions.set(key, emoji);
      if (this.#statusReactions.size > maxStatusReactions)
        this.#statusReactions.delete(
          this.#statusReactions.keys().next().value!,
        );
    }
    if (previous)
      await this.#react('DELETE', channelId, messageId, previous, active);
  }

  async respondToApproval({
    chatId,
    decisionText,
    entities,
    messageId,
    notice,
    pre,
    prompt,
    queryId,
    threadId,
  }: ApprovalFeedback) {
    const signal = this.#signal();
    const separator = queryId?.indexOf('/') ?? -1;
    const interaction =
      queryId && separator > 0
        ? {
            application: queryId.slice(0, separator),
            token: queryId.slice(separator + 1),
          }
        : undefined;
    const webhook =
      interaction &&
      (`/webhooks/${interaction.application}/${interaction.token}` as const);
    const tasks: Promise<unknown>[] = [];
    if (decisionText) {
      const decision = '\n\n' + escapeText(decisionText);
      const display = prompt
        ? (discordMessageParts(
            {
              text: prompt,
              entities: entities ?? (pre ? [{ ...pre, type: 'pre' }] : []),
              parseTextMentions: false,
              approval: true,
            },
            maxMessage - decision.length,
          )[0] ?? '')
        : '';
      const body = {
        content: display ? display + decision : decision.trimStart(),
        allowed_mentions: allowedMentions,
        components: [],
      };
      const viaChannel = async () => {
        const channelId = await this.#target({ chatId, threadId }, signal);
        await this.#api.call(
          'PATCH',
          `/channels/${channelId}/messages/${messageId}`,
          { body, signal },
        );
      };
      tasks.push(
        webhook
          ? this.#api
              .call('PATCH', `${webhook}/messages/@original`, {
                auth: false,
                body,
                label: '/webhooks/:application/:token/messages/@original',
                signal,
              })
              .catch((error: unknown) => {
                // The interaction token lasts 15 minutes; the bot can still edit its own message.
                if (
                  !(error instanceof DiscordError) ||
                  (error.status !== 401 && error.status !== 404)
                )
                  throw error;
                return viaChannel();
              })
          : viaChannel(),
      );
    }
    if (notice && webhook)
      tasks.push(
        this.#api.call('POST', webhook, {
          auth: false,
          body: {
            content: escapeText(notice),
            allowed_mentions: { parse: [] },
            flags: ephemeral,
          },
          label: '/webhooks/:application/:token',
          signal,
        }),
      );
    const results = await Promise.allSettled(tasks);
    const failed = results.find((result) => result.status === 'rejected');
    if (failed) throw failed.reason;
  }

  async downloadAttachment(
    attachment: InboundAttachment,
    signal: AbortSignal,
    maxBytes = Infinity,
  ) {
    const limitError = 'Attachment exceeds the media preparation size limit';
    if ((attachment.size ?? 0) > maxBytes) throw new ToolFailure(limitError);
    const ref = attachment.fileId
      ? attachmentRef(attachment.fileId)
      : undefined;
    if (!ref) throw new Error('Discord attachment has no valid file ID');
    const active = AbortSignal.any([
      this.#signal(),
      signal,
      AbortSignal.timeout(60_000),
    ]);
    let response = await this.#download(ref.u, active);
    if (response.status === 403 || response.status === 404) {
      await response.body?.cancel();
      // CDN links expire; the message holds a fresh one.
      const message = await this.#api.call<DiscordMessage>(
        'GET',
        `/channels/${ref.c}/messages/${ref.m}`,
        { signal: active },
      );
      const fresh = message.attachments?.find(({ id }) => id === ref.a)?.url;
      if (!fresh)
        throw new Error('The Discord message no longer has this attachment');
      response = await this.#download(fresh, active);
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(
        `Discord attachment download failed (${response.status})`,
      );
    }
    try {
      return {
        bytes: await attachmentBytes(response, maxBytes, limitError),
        mime: attachment.mime ?? attachmentMime(response),
      };
    } catch (error) {
      if (error instanceof Error && error.message === limitError)
        throw new ToolFailure(limitError);
      throw error;
    }
  }

  #download(url: string, signal: AbortSignal) {
    const parsed = URL.canParse(url) ? new URL(url) : undefined;
    if (
      parsed?.protocol !== 'https:' ||
      !/(?:^|\.)(?:discordapp\.com|discordapp\.net|discord\.com)$/u.test(
        parsed.hostname,
      )
    )
      throw new Error('Discord attachment URL is not on the Discord CDN');
    return this.#fetch(parsed, { signal });
  }

  #signal() {
    if (!this.#controller) throw new Error('Discord adapter is detached');
    const caller = this.#ctx?.signal;
    return caller
      ? AbortSignal.any([this.#controller.signal, caller])
      : this.#controller.signal;
  }
}

const discord: PlatformFactory = (config, ctx) => {
  const token = config.tokenEnv && ctx.credential(config.tokenEnv);
  if (!token)
    throw new Error('Discord requires tokenEnv with a configured credential');
  return new DiscordAdapter({ fetch: ctx.fetch }, config.id, token);
};
discord.label = 'Discord';
discord.mentionSyntax = discordMentionSyntax;
discord.userIdPattern = /^[1-9]\d{16,19}$/u;

export default definePlugin({
  name: 'platform-discord',
  checks: discordChecks,
  credentialNames: (entry) =>
    'tokenEnv' in entry && typeof entry.tokenEnv === 'string'
      ? [entry.tokenEnv]
      : [],
  setupSteps: discordSetup,
  adapters: { discord },
});
