import type {
  ApprovalFeedback,
  AttachmentContent,
  ChatRef,
  EditedText,
  ImageGroupUpload,
  ImageUpload,
  InboundAttachment,
  InboundMessage,
  MediaDestination,
  MediaReceipt,
  MediaUpload,
  MessageTarget,
  OutboundMessage,
  PlatformAdapter,
  PlatformCapabilities,
  SendPart,
  SendReceipt,
  StatusReaction,
} from '@tsugimori/plugin-sdk';
import type { OriginRef, Store, TicketRecord } from '@tsugimori/storage';

import { SendFailure } from '@tsugimori/plugin-sdk';
import { isWorkChat, parseMirrorId, workAdapterId } from '@tsugimori/storage';
import { randomUUID } from 'node:crypto';

import type { Outbound } from './outbound.ts';

import { conversationId } from './outbound.ts';

/**
 * The message ID a work chat uses for a message stored in a platform conversation.
 * Each part is URI-encoded, so the ID always has exactly three `/`-separated parts.
 */
export function mirrorId({ adapterId, chatId, messageId }: OriginRef) {
  return [adapterId, chatId, messageId].map(encodeURIComponent).join('/');
}

/** The prefix shared by the mirror IDs of one platform conversation. */
export function mirrorPrefix({ adapterId, chatId }: ChatRef) {
  return `${encodeURIComponent(adapterId)}/${encodeURIComponent(chatId)}/`;
}

/**
 * Whether a work chat message belongs to the source chat a scoped turn is
 * limited to: a mirror of that chat, or a message of the work chat itself.
 * History queries apply the same rule.
 */
export function inSource(messageId: string, prefix: string | undefined) {
  return (
    prefix === undefined ||
    !messageId.includes('/') ||
    messageId.startsWith(prefix)
  );
}

/** A mirrored attachment names its platform adapter in its file ID. */
export function mirrorAttachment<T extends InboundAttachment>(
  adapterId: string,
  attachment: T,
): T {
  return attachment.fileId === undefined
    ? attachment
    : {
        ...attachment,
        fileId: `${encodeURIComponent(adapterId)}/${attachment.fileId}`,
      };
}

function originAttachment(attachment: InboundAttachment) {
  const at = attachment.fileId?.indexOf('/') ?? -1;
  if (at <= 0) return;
  return {
    adapterId: decodeURIComponent(attachment.fileId!.slice(0, at)),
    attachment: { ...attachment, fileId: attachment.fileId!.slice(at + 1) },
  };
}

/** The prefix of work chat message IDs of the console's conversation. */
const webPrefix = 'web-';

/** A new ID for a work chat message of the console's conversation. */
export function webMessageId() {
  return webPrefix + randomUUID();
}

/** Whether a work chat message belongs to the console's conversation. */
export function isWebMessage(messageId: string) {
  return messageId.startsWith(webPrefix) && !messageId.includes('/');
}

export function workChat(ticketId: number): ChatRef {
  return { adapterId: workAdapterId, chatId: String(ticketId) };
}

export function ticketOfWorkChat(chat: ChatRef) {
  if (!isWorkChat(chat) || !/^[1-9]\d*$/u.test(chat.chatId)) return;
  return Number(chat.chatId);
}

/** User ID of the gateway owner in work chats. */
export const workOwnerId = 'owner';

/** Whether someone other than the owner acts in a ticket work chat. */
export function ticketMember(chat: ChatRef, userId: string) {
  return ticketOfWorkChat(chat) !== undefined && userId !== workOwnerId;
}

interface WorkAdapterDependencies {
  /** A running platform adapter. */
  adapter(id: string): PlatformAdapter | undefined;
  /** Every running platform adapter. */
  adapters(): readonly PlatformAdapter[];
  outbound: Outbound;
  /** The owner's direct chat on a running platform, as a conversation reference. */
  ownerChat(): ChatRef | undefined;
  store: Store;
}

interface Destination {
  adapter: PlatformAdapter;
  /** Native address on the platform. */
  address: { chatId: string; threadId?: string };
  /** Conversation ID of the platform chat, as stored. */
  chatId: string;
  replyTo?: string;
  ticketId: number;
}

const minimum = (values: readonly number[]) => Math.min(...values);

/** Queued images need the reply that carries them, which a relay cannot provide. */
const sendsImages = (adapter: PlatformAdapter) =>
  Boolean(adapter.capabilities.images && !adapter.capabilities.images.queued);

/**
 * The built-in adapter of ticket work chats. It has no service of its own:
 * messages sent to a work chat are relayed to the platform conversation of the
 * message they reply to, to the ticket's origin conversation, or to the owner's
 * direct chat, and tagged with the ticket. Receipts carry work chat message IDs.
 * The shared instance claims a capability only when every running platform
 * adapter has it; `forTicket` gives a ticket's turns the capabilities of the
 * platform its messages go to.
 */
export class WorkAdapter implements PlatformAdapter {
  readonly id = workAdapterId;
  readonly kind = workAdapterId;
  readonly #deps: WorkAdapterDependencies;
  readonly #scope?: () => readonly PlatformAdapter[];
  /** Replies stay in the work chat for the admin console; see `forWeb`. */
  readonly #web: boolean;

  constructor(
    deps: WorkAdapterDependencies,
    scope?: () => readonly PlatformAdapter[],
    web = false,
  ) {
    this.#deps = deps;
    this.#scope = scope;
    this.#web = web;
  }

  /**
   * The work adapter for one ticket's turn. Its capabilities are those of the
   * platform the turn replies to: `platform`, the trigger's platform, when
   * given, else the platform of the ticket's home chat or origin chat, or the
   * owner's DM platform for tickets without either. Sends still check each
   * destination.
   */
  forTicket(ticketId: number, platform?: string) {
    return new WorkAdapter(this.#deps, () => {
      const ticket =
        platform === undefined
          ? this.#deps.store.getTicket(ticketId)
          : undefined;
      const id =
        platform ??
        ticket?.homeAdapterId ??
        ticket?.originAdapterId ??
        this.#deps.ownerChat()?.adapterId;
      const adapter = id === undefined ? undefined : this.#deps.adapter(id);
      return adapter ? [adapter] : [];
    });
  }

  /**
   * The work adapter for a turn the owner starts from the admin console. Its
   * replies are recorded in the work chat only, where the console shows them,
   * and reach no platform; it shows no progress message and sends no media.
   * Approval cards still go where `forTicket` would send them, so the owner
   * decides them through the shared approval flow.
   */
  forWeb(ticketId: number) {
    const ticket = this.forTicket(ticketId);
    return new WorkAdapter(this.#deps, () => ticket.#platforms(), true);
  }

  /** The platform a ticket's turn replies on, for an adapter from `forTicket`. */
  platform(): PlatformAdapter | undefined {
    const platforms = this.#scope?.();
    return platforms?.length === 1 ? platforms[0] : undefined;
  }

  /** The platforms whose capabilities this adapter claims. */
  #platforms() {
    return this.#scope?.() ?? this.#deps.adapters();
  }

  #all(has: (adapter: PlatformAdapter) => boolean) {
    const platforms = this.#platforms();
    return platforms.length > 0 && platforms.every(has);
  }

  get capabilities(): PlatformCapabilities {
    const platforms = this.#platforms();
    const images = platforms.map(({ capabilities }) => capabilities.images);
    const files = platforms.map(({ capabilities }) => capabilities.files);
    const audio = platforms.map(({ capabilities }) => capabilities.audio);
    const media = (sends: (adapter: PlatformAdapter) => unknown) =>
      this.#all((adapter) => Boolean(sends(adapter)));
    const buttons = this.#all((adapter) =>
      Boolean(adapter.capabilities.inlineButtons),
    );
    const maxButtons = platforms.map(
      ({ capabilities }) => capabilities.maxInlineButtons ?? Infinity,
    );
    return {
      ...(buttons && {
        inlineButtons: true,
        ...(minimum(maxButtons) !== Infinity && {
          maxInlineButtons: minimum(maxButtons),
        }),
      }),
      outboundPush: 'free',
      // The origin adapter paces relayed sends itself.
      outboundRate: { minIntervalMs: 0 },
      richText:
        this.#web ||
        this.#all((adapter) => adapter.capabilities.richText === true),
      // Queued images need the reply that carries them, which a relay cannot provide.
      // The console's conversation shows text only.
      ...(!this.#web &&
        media((adapter) => adapter.sendImage) &&
        images.every((value) => value && !value.queued) && {
          images: {
            maxBytes: minimum(images.map((value) => value!.maxBytes)),
            ...(images.every((value) => value!.maxCaption !== undefined) && {
              maxCaption: minimum(images.map((value) => value!.maxCaption!)),
            }),
            ...(media((adapter) => adapter.sendImageGroup) && {
              maxGroup: minimum(images.map((value) => value!.maxGroup ?? 1)),
            }),
          },
        }),
      ...(!this.#web &&
        media((adapter) => adapter.sendFile) &&
        files.every(Boolean) && {
          files: {
            maxBytes: minimum(files.map((value) => value!.maxBytes)),
            // Any platform that takes only MP4 limits what a relayed file can be.
            ...(files.some((value) => value!.mp4Only) && { mp4Only: true }),
          },
        }),
      ...(!this.#web &&
        media((adapter) => adapter.sendAudio) &&
        audio.every(Boolean) && {
          audio: {
            maxBytes: minimum(audio.map((value) => value!.maxBytes)),
            voice: audio.every((value) => value!.voice),
          },
        }),
    };
  }

  get downloadAttachment(): PlatformAdapter['downloadAttachment'] {
    if (!this.#all((adapter) => Boolean(adapter.downloadAttachment))) return;
    return (attachment, signal, maxBytes) =>
      this.#download(attachment, signal, maxBytes);
  }

  get sendImage(): PlatformAdapter['sendImage'] {
    if (!this.capabilities.images) return;
    return (message, signal) =>
      this.#sendMedia(
        message,
        signal,
        (adapter) => Boolean(adapter.sendImage) && sendsImages(adapter),
        (adapter, upload: ImageUpload, active) =>
          adapter.sendImage!(upload, active),
      );
  }

  get sendImageGroup(): PlatformAdapter['sendImageGroup'] {
    if (!this.capabilities.images?.maxGroup) return;
    return async (message, signal) => {
      const receipt = await this.#sendMedia(
        message,
        signal,
        (adapter) => Boolean(adapter.sendImageGroup) && sendsImages(adapter),
        (adapter, upload: ImageGroupUpload, active) =>
          adapter.sendImageGroup!(upload, active),
      );
      if ('queued' in receipt)
        throw new Error('Expected a delivered image group receipt');
      return receipt;
    };
  }

  get sendFile(): PlatformAdapter['sendFile'] {
    if (!this.capabilities.files) return;
    return (message, signal) =>
      this.#sendMedia(
        message,
        signal,
        (adapter) => Boolean(adapter.sendFile && adapter.capabilities.files),
        (adapter, upload: MediaUpload, active) =>
          adapter.sendFile!(upload, active),
      );
  }

  get sendAudio(): PlatformAdapter['sendAudio'] {
    if (!this.capabilities.audio) return;
    return (message, signal) =>
      this.#sendMedia(
        message,
        signal,
        (adapter) => Boolean(adapter.sendAudio && adapter.capabilities.audio),
        (adapter, upload: MediaUpload, active) =>
          adapter.sendAudio!(upload, active),
      );
  }

  start() {
    return Promise.resolve();
  }

  stop() {
    return Promise.resolve();
  }

  async #download(
    attachment: InboundAttachment,
    signal: AbortSignal,
    maxBytes?: number,
  ): Promise<AttachmentContent> {
    const origin = originAttachment(attachment);
    const adapter = origin && this.#deps.adapter(origin.adapterId);
    if (!origin || !adapter?.downloadAttachment)
      throw new Error(
        'The platform does not provide a download for this attachment',
      );
    return adapter.downloadAttachment(origin.attachment, signal, maxBytes);
  }

  /**
   * The platform adapter and native address of a relayed work chat message,
   * for an edit the work chat cannot relay, such as one that replaces buttons.
   */
  origin(target: Pick<MessageTarget, 'messageId'>) {
    const origin = this.#origin(target);
    if (!origin) return;
    return {
      adapter: origin.adapter,
      target: { ...origin.address, messageId: origin.origin.messageId },
    };
  }

  /** The platform message and adapter a work chat message refers to. */
  #origin(target: Pick<MessageTarget, 'messageId'>) {
    const origin = parseMirrorId(target.messageId);
    const adapter = origin && this.#deps.adapter(origin.adapterId);
    const address = origin && this.#deps.store.deliveryAddress(origin);
    if (!origin || !adapter || !address) return;
    return { origin, adapter, address };
  }

  /**
   * Where a work chat message without a platform reply target goes: the
   * ticket's home chat when the owner set one elsewhere, else its origin chat
   * as a reply to the message that opened the ticket.
   */
  #ticketOrigin(ticket: TicketRecord) {
    if (
      ticket.homeAdapterId &&
      ticket.homeChatId &&
      (ticket.homeAdapterId !== ticket.originAdapterId ||
        ticket.homeChatId !== ticket.originChatId)
    )
      return {
        adapterId: ticket.homeAdapterId,
        chatId: ticket.homeChatId,
        messageId: undefined,
      };
    if (ticket.originAdapterId && ticket.originChatId)
      return {
        adapterId: ticket.originAdapterId,
        chatId: ticket.originChatId,
        messageId: ticket.originMessageId ?? undefined,
      };
    // Tickets without a platform origin talk to the owner directly.
    const owner = this.#deps.ownerChat();
    return owner && { ...owner, messageId: undefined };
  }

  /** Where a message to a work chat address goes, or why it cannot go anywhere. */
  #route(message: MediaDestination): Destination | { reason: string } {
    const { store } = this.#deps;
    const ticketId = ticketOfWorkChat({
      adapterId: workAdapterId,
      chatId: conversationId(message),
    });
    const ticket =
      ticketId === undefined ? undefined : store.getTicket(ticketId);
    if (!ticket || ticketId === undefined)
      return { reason: 'The ticket does not exist' };
    const replied = message.replyTo
      ? parseMirrorId(message.replyTo)
      : undefined;
    const origin = replied ?? this.#ticketOrigin(ticket);
    if (!origin) return { reason: 'The ticket has no chat to deliver to' };
    const adapter = this.#deps.adapter(origin.adapterId);
    const address = store.deliveryAddress(origin);
    if (!adapter || !address)
      return { reason: 'The ticket chat is unavailable' };
    return {
      adapter,
      address: { chatId: address.chatId, threadId: address.threadId },
      chatId: origin.chatId,
      replyTo: origin.messageId,
      ticketId,
    };
  }

  #destination(message: MediaDestination): Destination {
    const route = this.#route(message);
    if ('reason' in route)
      throw new SendFailure(
        { deliveryUnknown: false, parts: [] },
        new Error(route.reason),
      );
    return route;
  }

  /**
   * The platform conversation a message to a work chat address is delivered
   * to, the same one `send` picks, or why there is none. Progress messages go
   * there directly, so they are neither relayed nor stored as ticket messages.
   */
  relayTarget(
    message: MediaDestination,
  ):
    | { adapter: PlatformAdapter; address: MediaDestination; chat: ChatRef }
    | { reason: string } {
    if (this.#web)
      return {
        reason: 'A console conversation turn replies only in the console',
      };
    const route = this.#route(message);
    if ('reason' in route) return route;
    const { adapter, address, chatId, replyTo } = route;
    return {
      adapter,
      address: { ...address, replyTo },
      chat: { adapterId: adapter.id, chatId },
    };
  }

  #mirror(destination: Destination, part: SendPart): SendPart {
    return {
      ...part,
      chatId: undefined,
      messageId: mirrorId({
        adapterId: destination.adapter.id,
        chatId:
          part.chatId === undefined
            ? destination.chatId
            : conversationId({ chatId: part.chatId }),
        messageId: part.messageId,
      }),
    };
  }

  #receipt<T extends SendReceipt>(
    destination: Destination,
    receipt: T,
    text: string,
  ): T {
    const parts = receipt.parts?.length
      ? receipt.parts
      : [{ messageId: receipt.messageId, text }];
    const mapped = parts.map((part) => this.#mirror(destination, part));
    return {
      ...receipt,
      messageId:
        mapped[parts.findIndex((part) => part.messageId === receipt.messageId)]
          ?.messageId ?? mapped[0]!.messageId,
      parts: mapped,
    };
  }

  async send(
    message: OutboundMessage,
    options?: Parameters<PlatformAdapter['send']>[1],
  ): Promise<SendReceipt> {
    // The caller records the reply in the work chat under this ID.
    if (this.#web && !message.approval) return { messageId: webMessageId() };
    const destination = this.#destination(message);
    const { adapter, address, replyTo, ticketId } = destination;
    const receipt = await this.#deps.outbound.send(
      adapter,
      {
        ...message,
        ...address,
        replyTo,
        // Buttons that do not fit are left out; the text still says how to answer.
        buttons:
          adapter.capabilities.inlineButtons &&
          (message.buttons?.length ?? 0) <=
            (adapter.capabilities.maxInlineButtons ?? Infinity)
            ? message.buttons
            : undefined,
      },
      {
        signal: options?.signal,
        ticketId,
        parts: options?.parts?.filter((part) => 'text' in part),
        singleReply: options?.singleReply,
      },
    );
    return this.#receipt(destination, receipt, message.text);
  }

  async #sendMedia<T extends MediaDestination & { caption?: string }>(
    message: T,
    signal: AbortSignal,
    supports: (adapter: PlatformAdapter) => boolean,
    run: (
      adapter: PlatformAdapter,
      upload: T,
      signal: AbortSignal,
    ) => Promise<MediaReceipt>,
  ): Promise<MediaReceipt> {
    const destination = this.#destination(message);
    const { adapter, address, replyTo, ticketId } = destination;
    // A turn can claim media for one platform and reply on another.
    if (!supports(adapter))
      throw new SendFailure(
        { deliveryUnknown: false, parts: [] },
        new Error(`${adapter.id} cannot send this media in a ticket thread`),
      );
    const text = message.caption ?? '[media]';
    const receipt = await this.#deps.outbound.sendMedia(
      adapter,
      { ...address, replyTo, text },
      signal,
      '',
      (target, active) => run(adapter, { ...message, ...target }, active),
      undefined,
      { ticketId },
    );
    if ('queued' in receipt) return receipt;
    // sendMedia returns delivered message IDs; map them to work chat IDs.
    const ids = (receipt as { messageIds?: readonly string[] }).messageIds ?? [
      receipt.messageId,
    ];
    return this.#receipt(
      destination,
      {
        messageId: receipt.messageId,
        parts: ids.map((messageId) => ({ messageId, text })),
      },
      text,
    );
  }

  typing(
    chat: Pick<OutboundMessage, 'chatId' | 'threadId'>,
    signal: AbortSignal,
  ) {
    const ticketId = ticketOfWorkChat({
      adapterId: workAdapterId,
      chatId: chat.chatId,
    });
    if (ticketId === undefined || this.#web) return;
    const latest = this.#deps.store
      .recentMessages(workChat(ticketId), {
        limit: 1,
        throughSeq: Number.MAX_SAFE_INTEGER,
        includeRaw: false,
      })
      .at(-1);
    const target = latest && this.#origin(latest);
    target?.adapter.typing?.(target.address, signal);
  }

  async editMessage(
    target: MessageTarget,
    message: EditedText,
    signal: AbortSignal,
  ) {
    const origin = this.#origin(target);
    if (!origin?.adapter.editMessage)
      throw new Error('The origin message cannot be edited');
    return origin.adapter.editMessage(
      { ...origin.address, messageId: origin.origin.messageId },
      message,
      signal,
    );
  }

  async deleteMessage(target: MessageTarget, signal?: AbortSignal) {
    const origin = this.#origin(target);
    if (!origin?.adapter.deleteMessage)
      throw new Error('The origin message cannot be deleted');
    await origin.adapter.deleteMessage(
      { ...origin.address, messageId: origin.origin.messageId },
      signal,
    );
  }

  async respondToApproval(feedback: ApprovalFeedback) {
    const origin = this.#origin(feedback);
    if (!origin) return;
    const { adapter, address } = origin;
    const relayed = {
      ...feedback,
      chatId: address.chatId,
      threadId: address.threadId,
      messageId: origin.origin.messageId,
    };
    // The origin chat records the messages the feedback sent.
    if (adapter.respondToApproval) {
      const shown = await this.#deps.outbound.respondToApproval(
        adapter,
        relayed,
      );
      return shown && { shown };
    } else if (feedback.notice)
      await this.#deps.outbound.send(adapter, {
        chatId: address.chatId,
        threadId: address.threadId,
        replyTo: origin.origin.messageId,
        text: feedback.notice,
      });
  }

  async setStatusReaction(
    message: Pick<InboundMessage, 'chatId' | 'messageId' | 'threadId'>,
    reaction: StatusReaction,
    signal: AbortSignal,
  ) {
    const origin = this.#origin(message);
    if (!origin?.adapter.setStatusReaction) return;
    await origin.adapter.setStatusReaction(
      {
        chatId: origin.address.chatId,
        threadId: origin.address.threadId,
        messageId: origin.origin.messageId,
      },
      reaction,
      signal,
    );
  }
}
