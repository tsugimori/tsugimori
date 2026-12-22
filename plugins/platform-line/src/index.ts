import type {
  AdapterContext,
  ApprovalFeedback,
  AttachmentContent,
  ImageUpload,
  InboundAttachment,
  MediaDestination,
  MediaHost,
  MediaUpload,
  OutboundMessage,
  OutboundPart,
  PlatformAdapter,
  PlatformCapabilities,
  PlatformFactory,
  PlatformInboundEvent,
  PushWithheldReason,
  QueuedMedia,
  SendPart,
  WebhookIngress,
  WebhookRoute,
} from '@tsugimori/plugin-sdk';
import type { IncomingMessage, ServerResponse } from 'node:http';

import {
  adapterDirectory,
  definePlugin,
  HostProgramMissing,
  PlatformStartError,
  PushWithheld,
  SendFailure,
  sniffImageMime,
  ToolFailure,
} from '@tsugimori/plugin-sdk';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';

import type { LineMessage } from './api.ts';
import type { MessageChunk } from './message-text.ts';
import type { LinePostback } from './updates.ts';

import { LineApi, LineApiError, nonempty, record } from './api.ts';
import { defaultPreview } from './default-preview.ts';
import { maxText, mergeTextParts, messageParts } from './message-text.ts';
import {
  LinePostbacks,
  maxQuickReplies,
  parsePostback,
  quickReplies,
} from './postbacks.ts';
import {
  defaultReplyTokenTtlMs,
  lineChecks,
  lineCompletion,
  lineConfigSchema,
  lineCredentials,
  lineIdentityFailure,
  lineListenFailure,
  linePushMode,
  lineSetup,
  validToken,
} from './setup.ts';
import { lineStickers, searchLineStickers } from './stickers.ts';
import { mapEvent, mapPostback, mapUnsend } from './updates.ts';
import { webhook, webhookPath } from './webhook.ts';

const messagesPerRequest = 5;
const uploadLimits = {
  audio: { maxBytes: 20 * 1024 * 1024 },
  files: { maxBytes: 200 * 1024 * 1024, mp4Only: true },
  images: {
    maxBytes: 10 * 1024 * 1024,
    maxGroup: messagesPerRequest - 1,
    queued: true,
  },
};
const maxPreview = 1024 * 1024;
const maxMediaUrlLength = 2000;
type HostedAttachment = AttachmentContent & { mime: string };
type PendingMedia =
  | { packageId: string; stickerId: string; type: 'sticker' }
  | { duration: number; original: HostedAttachment; type: 'audio' }
  | {
      original: HostedAttachment | string;
      preview: HostedAttachment | string;
      type: 'image' | 'video';
    };
type QueuedLineMedia = PendingMedia & { destination: MediaDestination };

const profileTtlMs = 5 * 60_000;

interface ReplyToken {
  messageId: string;
  receivedAt: number;
  token: string;
}

type PushMode = ReturnType<typeof linePushMode>;

/** LINE rejected the reply token, and the push setting does not allow push. */
class ReplyRejected extends Error {
  constructor(cause: unknown) {
    super('LINE rejected the reply token', { cause });
  }
}

class Lru<Value> {
  readonly #entries = new Map<string, Value>();
  readonly #limit: number;

  constructor(limit: number) {
    this.#limit = limit;
  }

  get(key: string) {
    const value = this.#entries.get(key);
    if (value !== undefined) {
      this.#entries.delete(key);
      this.#entries.set(key, value);
    }
    return value;
  }

  set(key: string, value: Value) {
    this.#entries.delete(key);
    this.#entries.set(key, value);
    if (this.#entries.size > this.#limit)
      this.#entries.delete(this.#entries.keys().next().value!);
  }

  delete(key: string) {
    this.#entries.delete(key);
  }

  clear() {
    this.#entries.clear();
  }
}

interface LineOptions {
  ingress: WebhookIngress;
  mediaHost: MediaHost;
  postbackDirectory: string;
  /** What to do when a reply is not possible: push (default), ask the owner first, or drop. */
  push?: PushMode;
  replyTokenTtlMs?: number;
  secret: string;
  token: string;
}

interface Listener {
  controller: AbortController;
  logError?: AdapterContext['logError'];
  logInfo?: AdapterContext['logInfo'];
  logWarning?: AdapterContext['logWarning'];
  signal: AbortSignal;
  start: Promise<() => Promise<void>>;
  stop?: Promise<void>;
}

function messageKey(chatId: string, messageId: string) {
  return `${chatId}/${messageId}`;
}

export class LineAdapter implements PlatformAdapter {
  readonly id: string;
  readonly kind = 'line';
  readonly capabilities: PlatformCapabilities = {
    ...uploadLimits,
    stickers: true,
    stickerDownloadById: true,
    deleteEvents: true,
    inlineButtons: true,
    maxInlineButtons: maxQuickReplies,
    maxTextLength: maxText,
    outboundPush: 'metered' as const,
    maxReplyParts: messagesPerRequest,
    poll: false,
    richText: false,
  };
  readonly #api: LineApi;
  readonly #options: LineOptions;
  readonly #now: () => number;
  readonly #queued = new WeakMap<QueuedMedia, QueuedLineMedia>();
  readonly #seen = new Lru<true>(4096);
  /** Messages still waiting for their sender profile before they are emitted. */
  readonly #emitting = new Map<string, Promise<void>>();
  readonly #quotes = new Lru<string>(4096);
  readonly #replies = new Lru<ReplyToken>(4096);
  readonly #postbackReplies = new Lru<ReplyToken & { chatId: string }>(4096);
  readonly #choiceReplies = new Lru<ReplyToken>(4096);
  readonly #postbacks: LinePostbacks;
  readonly #sendingPrompts = new Map<string, Promise<void>>();
  readonly #profiles = new Lru<{
    expires: number;
    result: Promise<string | undefined>;
  }>(256);
  #botIdentity?: Awaited<ReturnType<LineApi['identity']>>;
  #listener?: Listener;
  #webhookSync = Promise.resolve();
  /** URLs this adapter set or found in LINE since it started. */
  readonly #ownEndpoints = new Set<string>();
  /** The last endpoint the adapter replaced since it started. */
  #replacedEndpoint?: string;

  constructor(
    {
      fetch = globalThis.fetch,
      now = Date.now,
    }: { fetch?: typeof globalThis.fetch; now?: () => number },
    id: string,
    options: LineOptions,
  ) {
    this.#api = new LineApi(fetch, options.token);
    this.#options = options;
    this.#now = now;
    this.#postbacks = new LinePostbacks(
      join(options.postbackDirectory, 'postbacks.json'),
      now,
    );
    this.id = id;
  }

  get botIdentity() {
    return this.#botIdentity;
  }

  async contactLink() {
    const username = this.#botIdentity?.username;
    if (username)
      return `https://line.me/R/ti/p/${encodeURIComponent(`@${username}`)}`;
  }

  async start(ctx: AdapterContext) {
    if (this.#listener) throw new Error('LINE adapter is already started');
    const controller = new AbortController();
    const signal = ctx.signal
      ? AbortSignal.any([ctx.signal, controller.signal])
      : controller.signal;
    const path = webhookPath(this.id);
    const route = (request: IncomingMessage, response: ServerResponse) => {
      const target = request.url?.split('?', 1)[0];
      if (
        request.method !== 'POST' ||
        signal.aborted ||
        (target !== path &&
          target !== path.slice(0, -1) &&
          target !== path + 'webhook')
      ) {
        response.writeHead(404).end();
        return;
      }
      void webhook(request, response, this.#options.secret, (events) => {
        try {
          this.#receive(events, ctx, signal);
        } catch (error) {
          ctx.logError?.('line.webhook_failed', error);
        }
      }).catch((error: unknown) => {
        if (signal.aborted || response.destroyed) return;
        ctx.logError?.('line.webhook_failed', error);
        if (!response.headersSent) response.writeHead(500).end();
        else response.destroy();
      });
    };
    this.#listener = {
      controller,
      logError: (event, error) => ctx.logError?.(event, error),
      logInfo: (event, fields) => ctx.logInfo?.(event, fields),
      logWarning: (event, reason) => ctx.logWarning?.(event, reason),
      signal,
      start: this.#start(route, signal),
    };
    try {
      await this.#listener.start;
      signal.throwIfAborted();
    } catch (error) {
      await this.stop();
      throw error;
    }
    // The public base URL can appear after start, once ingress publishes it.
    this.#options.ingress.onStatus(
      () => this.#syncWebhookEndpoint(ctx, signal),
      signal,
    );
    this.#syncWebhookEndpoint(ctx, signal);
  }

  /**
   * Points the LINE channel's webhook at this instance's URL when the
   * ingress base URL is known, without delaying start. Every ingress status
   * change, including the periodic probe, reads the endpoint once and sets it
   * only when it differs, so an endpoint that something else replaced is
   * taken back. Replacing an endpoint that this gateway did not set logs a
   * warning. A failure is logged in full; the next status change retries it,
   * and `doctor` reports a differing endpoint.
   */
  #syncWebhookEndpoint(ctx: AdapterContext, signal: AbortSignal) {
    this.#webhookSync = this.#webhookSync.then(async () => {
      const base = this.#options.ingress.status().baseUrl;
      if (!base || signal.aborted) return;
      const expected = base + webhookPath(this.id);
      const timeout = () =>
        AbortSignal.any([signal, AbortSignal.timeout(8000)]);
      try {
        const current = (await this.#api.webhookEndpoint(timeout()))?.endpoint;
        if (current !== expected) {
          await this.#api.setWebhookEndpoint(expected, timeout());
          const reason = `old: ${current || '(none)'}; new: ${expected}`;
          // This gateway's own earlier URLs: ones it set, or ones on its base URL.
          if (
            !current ||
            this.#ownEndpoints.has(current) ||
            current.startsWith(base + '/')
          )
            ctx.logInfo?.('line.webhook_endpoint_updated', { reason });
          else ctx.logWarning?.('line.webhook_endpoint_updated', reason);
          if (current) this.#replacedEndpoint = current;
        }
        this.#ownEndpoints.add(expected);
      } catch (error) {
        if (!signal.aborted)
          ctx.logError?.('line.webhook_endpoint_failed', error);
      }
    });
  }

  /**
   * Settles once pending webhook endpoint updates finish. Returns the last
   * endpoint this adapter replaced since it started, if any.
   */
  async webhookEndpointSettled() {
    await this.#webhookSync;
    return this.#replacedEndpoint;
  }

  async #start(route: WebhookRoute, signal: AbortSignal) {
    signal.throwIfAborted();
    try {
      this.#botIdentity = await this.#api.identity(
        AbortSignal.any([signal, AbortSignal.timeout(8000)]),
      );
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof LineApiError) {
        if (error.status === 401 || error.status === 403)
          throw new PlatformStartError(lineIdentityFailure.detail, {
            failure: lineIdentityFailure,
          });
        if (error.retryAfterMs !== undefined)
          throw new PlatformStartError(error.message, {
            retryAfterMs: error.retryAfterMs,
          });
      }
      throw error;
    }
    signal.throwIfAborted();
    await this.#postbacks.start();
    signal.throwIfAborted();
    try {
      const path = webhookPath(this.id);
      const release = await this.#options.ingress.register(
        path,
        route,
        signal,
        { prefix: true },
      );
      try {
        const releaseAlias = await this.#options.ingress.register(
          path + 'webhook',
          (request, response) => {
            if (request.url?.split('?', 1)[0] === path + 'webhook')
              route(request, response);
            else response.writeHead(404).end();
          },
          signal,
        );
        return async () => {
          await Promise.all([release(), releaseAlias()]);
        };
      } catch (error) {
        await release();
        throw error;
      }
    } catch (error) {
      signal.throwIfAborted();
      const failure = lineListenFailure(error);
      throw new PlatformStartError(failure.detail, { failure });
    }
  }

  stop() {
    const listener = this.#listener;
    if (!listener) return Promise.resolve();
    return (listener.stop ??= this.#stop(listener));
  }

  async #stop(listener: Listener) {
    listener.controller.abort();
    try {
      const release = await listener.start.catch(() => undefined); // start() reports its failure.
      await release?.();
    } finally {
      await this.#postbacks.flush();
      this.#botIdentity = undefined;
      this.#ownEndpoints.clear();
      this.#replacedEndpoint = undefined;
      this.#seen.clear();
      this.#quotes.clear();
      this.#replies.clear();
      this.#postbackReplies.clear();
      this.#choiceReplies.clear();
      this.#profiles.clear();
      this.#listener = undefined;
    }
  }

  #receive(events: unknown[], ctx: AdapterContext, signal: AbortSignal) {
    if (signal.aborted) return;
    const receivedAt = this.#now();
    for (const raw of events) {
      const event = record(raw);
      const id = nonempty(event?.webhookEventId);
      if (!event || !id || this.#seen.get(id)) continue;
      this.#seen.set(id, true);
      if (event.type === 'postback') {
        const postback = mapPostback(event, ctx);
        if (postback)
          void this.#receivePostback(postback, receivedAt, ctx, signal).catch(
            (error: unknown) => {
              if (!signal.aborted)
                ctx.logError?.('line.event_emit_failed', error);
            },
          );
        continue;
      }
      if (event.type === 'unsend') {
        const deletion = mapUnsend(event, ctx);
        if (!deletion) continue;
        // A withdrawal follows the message it removes, which may still wait for its profile.
        const pending = this.#emitting.get(
          messageKey(deletion.chatId, deletion.messageId),
        );
        void (async () => {
          await pending;
          if (!signal.aborted) await ctx.emit(deletion);
        })().catch((error: unknown) => {
          if (!signal.aborted) ctx.logError?.('line.event_emit_failed', error);
        });
        continue;
      }
      const mapped = mapEvent(event, ctx);
      if (!mapped) continue;
      const { inbound, profilePath, quoteToken, replyToken } = mapped;
      const { chatId, messageId } = inbound;
      if (inbound.userId === this.#botIdentity?.id) inbound.botMessage = true;
      if (replyToken)
        this.#replies.set(messageKey(chatId, messageId), {
          messageId,
          receivedAt,
          token: replyToken,
        });
      if (quoteToken)
        this.#quotes.set(messageKey(chatId, messageId), quoteToken);
      const key = messageKey(chatId, messageId);
      const emitting = this.#emit(ctx, inbound, profilePath, signal)
        .catch((error: unknown) => {
          if (!signal.aborted) ctx.logError?.('line.event_emit_failed', error);
        })
        .finally(() => {
          if (this.#emitting.get(key) === emitting) this.#emitting.delete(key);
        });
      this.#emitting.set(key, emitting);
    }
  }

  async #receivePostback(
    { data, inbound, profilePath, replyToken }: LinePostback,
    receivedAt: number,
    ctx: AdapterContext,
    signal: AbortSignal,
  ) {
    const postback = parsePostback(data);
    const { chatId, queryId } = inbound;
    if (postback) {
      const sending = this.#sendingPrompts.get(postback.key);
      if (sending) {
        await sending;
        // Let core link the prompt receipt before delivering an early tap.
        await nextTurn();
      }
      if (signal.aborted) return;
      const { callbackId, key } = postback;
      const messageId = this.#postbacks.messageId(key, chatId, callbackId);
      if (messageId) {
        if (replyToken)
          this.#postbackReplies.set(queryId, {
            chatId,
            messageId,
            receivedAt,
            token: replyToken,
          });
        await this.#emit(
          ctx,
          { ...inbound, callbackId, messageId },
          profilePath,
          signal,
        );
        return;
      }
    }
    ctx.logDebug?.('line.postback_ignored');
  }

  async #emit(
    ctx: AdapterContext,
    inbound: Extract<PlatformInboundEvent, { type: 'callback' | 'message' }>,
    profilePath: string,
    signal: AbortSignal,
  ) {
    const now = this.#now();
    let profile = this.#profiles.get(profilePath);
    if (!profile || profile.expires <= now) {
      profile = {
        expires: now + profileTtlMs,
        result: this.#api
          .profile(
            profilePath,
            AbortSignal.any([signal, AbortSignal.timeout(2000)]),
          )
          .catch(() => {
            if (!signal.aborted) ctx.logDebug?.('line.profile_unavailable');
            return undefined;
          }),
      };
      this.#profiles.set(profilePath, profile);
    }
    const userDisplay = await profile.result;
    if (!signal.aborted)
      await ctx.emit(
        inbound.type === 'message'
          ? {
              ...inbound,
              userDisplay,
              sender: { id: inbound.userId, name: userDisplay },
            }
          : { ...inbound, userDisplay },
      );
  }

  // Numeric LINE sticker IDs show the same public image in every chat.
  publicStickerId({
    stickerId,
  }: Pick<InboundAttachment, 'kind' | 'set' | 'stickerId'>) {
    if (stickerId && /^\d+$/u.test(stickerId)) return stickerId;
  }

  searchStickers(query: string, limit: number) {
    return searchLineStickers(query, limit);
  }

  async sendSticker(
    message: MediaDestination & { fileId: string; packageId?: string },
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    const { fileId, packageId } = message;
    const sticker = lineStickers.get(fileId);
    if (!sticker?.packageId || (packageId && sticker.packageId !== packageId))
      throw new ToolFailure(
        'LINE only supports official sendable stickers. Use sticker.search to find one.',
      );
    return this.#queue(message, {
      type: 'sticker',
      packageId: sticker.packageId,
      stickerId: fileId,
    });
  }

  async sendAudio(message: MediaUpload, signal: AbortSignal) {
    signal.throwIfAborted();
    const { audioDurationMs: duration, file } = message;
    const { maxBytes } = uploadLimits.audio;
    if (file.bytes.byteLength > maxBytes)
      throw new ToolFailure(
        `LINE audio exceeds the ${maxBytes / 1024 ** 2} MB size limit`,
      );
    if (
      file.mime !== 'audio/mp4' ||
      !file.bytes.byteLength ||
      duration === undefined ||
      !Number.isSafeInteger(duration) ||
      duration <= 0
    )
      throw new ToolFailure(
        'LINE requires AAC/M4A audio with a positive duration',
      );
    this.#options.mediaHost.checkAvailable();
    return this.#queue(message, {
      type: 'audio',
      original: { ...file, mime: file.mime },
      duration,
    });
  }

  sendImage(message: ImageUpload, signal: AbortSignal) {
    return this.#queueUpload(
      message,
      'image',
      uploadLimits.images.maxBytes,
      signal,
    );
  }

  sendFile(message: MediaUpload, signal: AbortSignal) {
    return this.#queueUpload(
      message,
      'video',
      uploadLimits.files.maxBytes,
      signal,
    );
  }

  async #queueUpload(
    message: MediaUpload,
    type: 'image' | 'video',
    limit: number,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    const { file, sourceUrl } = message;
    if (file.bytes.byteLength > limit)
      throw new ToolFailure(
        `LINE ${type} exceeds the ${limit / 1024 ** 2} MB size limit`,
      );
    const bytes = Buffer.from(
      file.bytes.buffer,
      file.bytes.byteOffset,
      file.bytes.byteLength,
    );
    const imageMime = type === 'image' ? sniffImageMime(bytes) : undefined;
    const mime =
      type === 'video'
        ? bytes.length >= 12 && bytes.toString('ascii', 4, 8) === 'ftyp'
          ? 'video/mp4'
          : undefined
        : imageMime === 'image/png' || imageMime === 'image/jpeg'
          ? imageMime
          : undefined;
    const directUrl =
      type === 'image' &&
      mime &&
      sourceUrl &&
      sourceUrl.length <= maxMediaUrlLength &&
      URL.parse(sourceUrl)?.protocol === 'https:'
        ? sourceUrl
        : undefined;
    if (directUrl && bytes.byteLength <= maxPreview)
      return this.#queue(message, {
        type,
        original: directUrl,
        preview: directUrl,
      });

    this.#options.mediaHost.checkAvailable();
    const convertible =
      sourceUrl && (imageMime === 'image/gif' || imageMime === 'image/webp');
    if (!mime && !convertible)
      throw new ToolFailure(
        type === 'video'
          ? 'LINE can send MP4 video files only'
          : 'LINE images must be JPEG or PNG',
      );
    const original = mime && { bytes: file.bytes, mime };
    let missingProgram: string | undefined;
    const preview =
      type === 'image' && original && bytes.byteLength <= maxPreview
        ? original
        : await message.preview(maxPreview).catch((error: unknown) => {
            // Web GIFs and WebPs need the conversion for both LINE fields.
            if (!(error instanceof HostProgramMissing) || !original)
              throw error;
            missingProgram = error.program;
            return defaultPreview;
          });
    if (
      preview.bytes.byteLength > maxPreview ||
      (preview.mime !== 'image/jpeg' && preview.mime !== 'image/png')
    )
      throw new ToolFailure('LINE requires a JPEG or PNG preview up to 1 MB');
    signal.throwIfAborted();
    // Use the converted JPEG or PNG for both LINE fields on web GIFs and WebPs.
    const hostedPreview = { bytes: preview.bytes, mime: preview.mime };
    return this.#queue(
      message,
      {
        type,
        original: directUrl ?? original ?? hostedPreview,
        preview: hostedPreview,
      },
      missingProgram,
    );
  }

  #queue(
    { chatId, replyTo, threadId }: MediaDestination,
    media: PendingMedia,
    missingProgram?: string,
  ): QueuedMedia {
    if (!this.#listener || !this.#botIdentity)
      throw new ToolFailure('LINE adapter is detached');
    const handle: QueuedMedia = {
      queued: true,
      id: randomUUID(),
      ...(missingProgram && { missingProgram }),
    };
    this.#queued.set(handle, {
      ...media,
      destination: { chatId, replyTo, threadId },
    });
    return handle;
  }

  async send(
    message: OutboundMessage,
    options?: Parameters<PlatformAdapter['send']>[1],
  ) {
    const parts: SendPart[] = [];
    const claimed = new Map<QueuedMedia, QueuedLineMedia>();
    let finishPrompt: (() => void) | undefined;
    try {
      const listener = this.#listener;
      if (!listener || !this.#botIdentity)
        throw new Error('LINE adapter is detached');
      const signal = options?.signal
        ? AbortSignal.any([options.signal, listener.signal])
        : listener.signal;
      const { chatId, replyTo, threadId } = message;
      const singleReply = options?.singleReply;
      const hasText = Boolean(message.text.trim());
      const media = options?.media ?? [];
      const prompt = message.buttons?.length
        ? quickReplies(message.buttons)
        : undefined;
      const content = options?.parts ?? [
        ...(!prompt && media.length && !hasText
          ? []
          : [{ text: message.text }]),
        ...media.map((media) => ({ media })),
      ];
      const maxParts =
        !options?.parts && singleReply
          ? Math.max(1, messagesPerRequest - media.length)
          : undefined;
      const rendered = content.flatMap<MessageChunk>((part) =>
        'text' in part
          ? messageParts(
              { ...message, text: part.text },
              maxParts,
              options?.parts !== undefined,
            ).map((text, index) => ({ text, continuesText: index > 0 }))
          : [part],
      );
      const chunks = options?.parts
        ? mergeTextParts(rendered, messagesPerRequest)
        : rendered;
      let quoteToken =
        replyTo === undefined
          ? undefined
          : this.#quotes.get(messageKey(chatId, replyTo));
      const items: {
        handle?: QueuedMedia;
        payload: LineMessage | PendingMedia;
        text: string;
      }[] = [];
      const mode = this.#options.push ?? 'auto';
      // Approval cards always push, so no card waits behind a push approval.
      const push =
        options?.approvedPush || message.approval === true || mode === 'auto';
      // Hand undelivered items back so the gateway can push them after approval.
      const withhold = (from: number, reason: PushWithheldReason) => {
        const remaining = items
          .slice(from)
          .map(({ handle, text }): OutboundPart => {
            if (!handle) return { text };
            this.#queued.set(handle, claimed.get(handle)!);
            claimed.delete(handle);
            return { media: handle };
          });
        return new PushWithheld({
          mode: mode as Exclude<PushMode, 'auto'>,
          parts: [...parts],
          reason,
          remaining,
        });
      };
      // LINE displays the quick replies of the last object in a send.
      const promptChunk = prompt && chunks.findLast((part) => 'text' in part);
      let promptItem: (typeof items)[number] | undefined;
      for (const part of chunks) {
        if ('text' in part) {
          const { text } = part;
          const item = {
            payload: {
              type: 'text' as const,
              text,
              ...(quoteToken ? { quoteToken } : {}),
              ...(prompt && part === promptChunk
                ? { quickReply: prompt.quickReply }
                : {}),
            },
            text,
          };
          quoteToken = undefined;
          if (part === promptChunk) promptItem = item;
          else items.push(item);
          continue;
        }
        const handle = part.media;
        const queued = this.#queued.get(handle);
        if (
          !queued ||
          queued.destination.chatId !== chatId ||
          queued.destination.threadId !== threadId ||
          queued.destination.replyTo !== replyTo
        )
          throw new ToolFailure(
            'LINE queued media belongs to a different reply',
          );
        this.#queued.delete(handle);
        claimed.set(handle, queued);
        const { type } = queued;
        items.push({
          handle,
          payload:
            type === 'sticker'
              ? {
                  type,
                  packageId: queued.packageId,
                  stickerId: queued.stickerId,
                }
              : queued,
          text: `[${type}]`,
        });
      }
      if (promptItem) items.push(promptItem);
      let promptMessageId: string | undefined;
      for (let i = 0; i < items.length; i += messagesPerRequest) {
        signal.throwIfAborted();
        const batch = items.slice(i, i + messagesPerRequest);
        const releases: (() => Promise<void>)[] = [];
        try {
          const messages: LineMessage[] = [];
          // Hosted URLs per message, so forgetting a message deletes its files.
          const hosted = batch.map((): string[] => []);
          for (const [index, { payload }] of batch.entries()) {
            if (!('original' in payload)) {
              messages.push(payload);
              continue;
            }
            signal.throwIfAborted();
            const publish = async (
              content: AttachmentContent & { mime: string },
            ) => {
              const media = await this.#options.mediaHost.publish(
                content.bytes,
                { mime: content.mime },
                signal,
              );
              releases.push(media.release);
              hosted[index]!.push(media.url);
              return media.url;
            };
            if (payload.type === 'audio') {
              messages.push({
                type: 'audio',
                originalContentUrl: await publish(payload.original),
                duration: payload.duration,
              });
              continue;
            }
            const { original, preview } = payload;
            const originalDirect = typeof original === 'string';
            const previewDirect = typeof preview === 'string';
            const originalContentUrl = originalDirect
              ? original
              : await publish(original);
            signal.throwIfAborted();
            const previewImageUrl = previewDirect
              ? preview
              : await publish(preview);
            if (originalDirect || previewDirect)
              listener.logInfo?.('line.media_direct', {
                original: originalDirect,
                preview: previewDirect,
              });
            messages.push({
              type: payload.type,
              originalContentUrl,
              previewImageUrl,
            });
          }
          signal.throwIfAborted();
          const reply =
            i === 0 ? this.#takeReplyToken(chatId, replyTo) : undefined;
          if (!push && !reply?.token)
            throw withhold(
              i,
              i > 0 ? 'reply-limit' : (reply?.missing ?? 'no-reply-token'),
            );
          if (prompt && batch.at(-1) === promptItem) {
            const sending = Promise.withResolvers<void>();
            this.#sendingPrompts.set(prompt.key, sending.promise);
            finishPrompt = () => {
              this.#sendingPrompts.delete(prompt.key);
              sending.resolve();
            };
          }
          const deadline = parts.length ? options?.deadline : undefined;
          const { ids, metered } = await this.#sendBatch(
            messages,
            chatId,
            reply?.token,
            push,
            deadline === undefined
              ? AbortSignal.any([signal, AbortSignal.timeout(8_000)])
              : signal,
            reply?.restore,
            parts.length ? (deadline ?? performance.now() + 8_000) : undefined,
          );
          for (const [index, messageId] of ids.entries()) {
            const item = batch[index]!;
            const { text } = item;
            const mediaId = item.handle?.id;
            const hostedMedia = hosted[index]!;
            parts.push({
              messageId,
              text,
              // LINE text messages carry no formatting.
              ...(!item.handle && { entities: [] }),
              ...(metered && { metered }),
              ...(mediaId && { mediaId }),
              ...(hostedMedia.length > 0 && { hostedMedia }),
            });
            if (prompt && item === promptItem) {
              promptMessageId = messageId;
              if (!signal.aborted)
                await this.#postbacks
                  .remember(prompt.key, chatId, messageId, prompt.ids)
                  .catch((error: unknown) =>
                    listener.logError?.('line.postback_save_failed', error),
                  );
            }
          }
        } catch (error) {
          if (!(error instanceof LineApiError) || !error.deliveryUnknown) {
            for (const release of releases) {
              await release().catch((cleanupError: unknown) =>
                listener.logError?.('line.media_cleanup_failed', cleanupError),
              );
            }
          }
          if (error instanceof ReplyRejected) {
            listener.logError?.('line.reply_failed', error.cause);
            throw withhold(i, 'reply-failed');
          }
          throw error;
        }
      }
      return {
        messageId:
          promptMessageId ??
          (message.approval ? parts.at(-1) : parts[0])!.messageId,
        parts,
      };
    } catch (error) {
      if (error instanceof PushWithheld) throw error;
      if (
        error instanceof LineApiError &&
        error.status === 429 &&
        !parts.length
      )
        for (const [handle, media] of claimed) this.#queued.set(handle, media);
      throw new SendFailure(
        {
          deliveryUnknown:
            error instanceof LineApiError && error.deliveryUnknown,
          parts,
          retryAfterMs:
            error instanceof LineApiError ? error.retryAfterMs : undefined,
        },
        error,
      );
    } finally {
      finishPrompt?.();
    }
  }

  #takeReplyToken(
    chatId: string,
    replyTo?: string,
  ):
    | { missing?: undefined; restore: () => void; token: string }
    | { missing: PushWithheldReason; restore?: undefined; token?: undefined } {
    if (replyTo === undefined) return { missing: 'no-reply-token' };
    const listener = this.#listener;
    const key = messageKey(chatId, replyTo);
    const inbound = this.#replies.get(key);
    const choices = this.#choiceReplies.get(key);
    const replies = this.#usableToken(inbound)
      ? this.#replies
      : this.#choiceReplies;
    const reply = replies === this.#replies ? inbound : choices;
    this.#replies.delete(key);
    if (replies === this.#choiceReplies) this.#choiceReplies.delete(key);
    const token = this.#usableToken(reply);
    if (token && reply)
      return {
        token,
        restore: () => {
          if (
            this.#listener === listener &&
            !listener?.signal.aborted &&
            !replies.get(key) &&
            this.#usableToken(reply)
          )
            replies.set(key, reply);
        },
      };
    return {
      missing: inbound || choices ? 'reply-token-expired' : 'no-reply-token',
    };
  }

  #takeChoiceReply(key: string) {
    const reply = this.#choiceReplies.get(key);
    this.#choiceReplies.delete(key);
    return reply;
  }

  #usableToken(reply?: ReplyToken) {
    if (
      reply &&
      this.#now() - reply.receivedAt <
        (this.#options.replyTokenTtlMs ?? defaultReplyTokenTtlMs)
    )
      return reply.token;
  }

  async respondToApproval({
    chatId,
    decisionText,
    messageId,
    notice,
    queryId,
    replyTo,
  }: ApprovalFeedback) {
    const key = messageKey(chatId, messageId);
    const mode = this.#options.push ?? 'auto';
    let reply: ReplyToken | undefined;
    if (queryId) {
      const callback = this.#postbackReplies.get(queryId);
      if (callback?.chatId === chatId && callback.messageId === messageId) {
        reply = callback;
        this.#postbackReplies.delete(queryId);
      }
      // Core acknowledges a valid chat choice before sending its result.
      if (!notice && !decisionText) {
        if (reply) this.#choiceReplies.set(key, reply);
        return;
      }
    } else {
      reply = this.#takeChoiceReply(key);
      // Without push, only the message that typed the decision can carry it.
      if (!reply && replyTo && mode !== 'auto') {
        const typed = messageKey(chatId, replyTo);
        reply = this.#replies.get(typed);
        this.#replies.delete(typed);
      }
    }

    const text = decisionText || notice;
    if (!text?.trim()) return;
    const sent: { messageId: string }[] = [];
    const listener = this.#listener;
    if (!listener || !this.#botIdentity)
      throw new Error('LINE adapter is detached');
    const signal = AbortSignal.any([
      listener.signal,
      AbortSignal.timeout(8000),
    ]);
    const token = this.#usableToken(reply);
    const chunks = messageParts({ chatId, text });
    const push = mode === 'auto';
    // Card feedback gets no approval card of its own, so ask drops it like never.
    const withheld = (from: number, reason: PushWithheldReason) => {
      const textLength = chunks
        .slice(from)
        .reduce((total, chunk) => total + chunk.length, 0);
      listener.logWarning?.(
        'line.push_withheld',
        `mode=${mode}; reason=${reason}; textLength=${textLength}; kind=approval-feedback; chatId=${chatId}`,
      );
    };
    for (let i = 0; i < chunks.length; i += messagesPerRequest) {
      const batch = chunks
        .slice(i, i + messagesPerRequest)
        .map((text): LineMessage => ({ type: 'text', text }));
      const batchToken = i === 0 ? token : undefined;
      if (!push && !batchToken) {
        withheld(
          i,
          i > 0
            ? 'reply-limit'
            : reply
              ? 'reply-token-expired'
              : 'no-reply-token',
        );
        break;
      }
      try {
        const { ids } = await this.#sendBatch(
          batch,
          chatId,
          batchToken,
          push,
          signal,
        );
        sent.push(...ids.map((messageId) => ({ messageId })));
      } catch (error) {
        if (!(error instanceof ReplyRejected)) throw error;
        listener.logError?.('line.reply_failed', error.cause);
        withheld(i, 'reply-failed');
        break;
      }
    }
    return { sent };
  }

  async #sendBatch(
    batch: LineMessage[],
    chatId: string,
    token: string | undefined,
    push: boolean,
    signal: AbortSignal,
    restoreReply?: () => void,
    retryPushUntil?: number,
  ) {
    if (token) {
      try {
        return {
          ids: await this.#api.reply(token, batch, signal),
          metered: undefined,
        };
      } catch (error) {
        if (error instanceof LineApiError && error.status === 429)
          restoreReply?.();
        if (!(error instanceof LineApiError) || !error.invalidReplyToken)
          throw error;
        if (!push) throw new ReplyRejected(error);
      }
    }
    return {
      ids: await this.#api.push(chatId, batch, signal, retryPushUntil),
      metered: true as const,
    };
  }

  downloadAttachment(
    ...args: Parameters<NonNullable<PlatformAdapter['downloadAttachment']>>
  ) {
    return this.#api.downloadAttachment(...args);
  }

  typing({ chatId }: Pick<OutboundMessage, 'chatId'>, signal: AbortSignal) {
    const listener = this.#listener;
    if (
      signal.aborted ||
      !listener ||
      listener.signal.aborted ||
      !this.#botIdentity ||
      !/^U[0-9a-f]{32}$/.test(chatId)
    )
      return;
    void this.#api
      .loading(
        chatId,
        AbortSignal.any([signal, listener.signal, AbortSignal.timeout(5000)]),
      )
      .catch((error: unknown) => {
        // Loading indicators are best effort; record why one failed.
        if (!signal.aborted && !listener.signal.aborted)
          listener.logError?.('line.typing_failed', error);
      });
  }
}

const line: PlatformFactory = (config, ctx) => {
  const [secretEnv, tokenEnv] = lineCredentials(config);
  const secret = ctx.credential(secretEnv);
  const token = ctx.credential(tokenEnv);
  if (!secret?.trim() || !validToken(token))
    throw new Error('LINE needs a channel secret and channel access token.');
  if (!ctx.webhookIngress)
    throw new Error('LINE needs gateway webhook ingress.');
  if (!ctx.mediaHost) throw new Error('LINE needs gateway hosted media.');
  return new LineAdapter({ fetch: ctx.fetch }, config.id, {
    secret,
    token,
    ingress: ctx.webhookIngress,
    mediaHost: ctx.mediaHost,
    postbackDirectory: adapterDirectory(ctx.workspace, config.id, 'state'),
    push: linePushMode(config),
    replyTokenTtlMs: config.replyTokenTtlMs as number | undefined,
  });
};
line.label = 'LINE';
line.requires = ['media-host'];

export default definePlugin({
  name: 'platform-line',
  checks: lineChecks,
  setupComplete: lineCompletion,
  configSchema: lineConfigSchema,
  credentialNames: lineCredentials,
  setupSteps: lineSetup,
  adapters: { line },
});
