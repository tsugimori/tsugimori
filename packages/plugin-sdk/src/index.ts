import type { ClaudeCliService } from './claude-cli.ts';
import type { MediaExtractor } from './web-media.ts';
import type { BrowserSite, WebRoutesService } from './web-routes.ts';

export { untilAborted } from './abort.ts';
export * from './anthropic-key.ts';
export { errorDetail } from './errors.ts';
export type {
  BrowserSite,
  WebRoute,
  WebRouteResolver,
  WebRoutesService,
} from './web-routes.ts';
export type {
  MarkdownBlock,
  MarkdownEntity,
  MarkdownText,
} from './markdown.ts';
export {
  parseMarkdown,
  renderMarkdown,
  renderMarkdownBlocks,
} from './markdown.ts';
export {
  chatConfigDirectory,
  chatMemoryDirectory,
  ensureChatConfigDirectory,
  installationRuntimeDirectory,
  pathId,
  withWorkspaceChanges,
  writeWorkspaceFile,
} from './workspace.ts';

import type {
  BrowserEgressAudit,
  CliAdditionLocation,
  TriggerReason,
} from './admin.ts';
import type { HostProgram } from './host-programs.ts';
import type {
  AgentImage,
  AttachmentContent,
  ContextMessage,
  ForwardOrigin,
  ImageGroupUpload,
  ImageLimits,
  ImageUpload,
  InboundAttachment,
  MediaDestination,
  MediaHost,
  MediaReceipt,
  MediaUpload,
  MessageSender,
  PlatformSticker,
  QueuedMedia,
  RenderedContextMessage,
  ReplyTarget,
  StickerChoice,
} from './media.ts';
import type {
  CheckContext,
  CheckItem,
  SetupCompletion,
  SetupStep,
  StagedInstall,
} from './setup.ts';

import { compactContextReplies } from './media.ts';

export type {
  CheckContext,
  CheckItem,
  CommandOptions,
  CommandRunner,
  PromptChoice,
  SetupCompletion,
  SetupContext,
  SetupDependencies,
  SetupPatch,
  SetupPrompt,
  SetupStep,
  StagedInstall,
  StagedLogin,
} from './setup.ts';
export { credentialDirectory, credentialStore } from './credential-store.ts';
export { stageNativeLogin } from './native-login.ts';
export {
  ingressHomes,
  namedCredentialStore,
  pluginHomes,
} from './named-credentials.ts';
export {
  adapterDirectory,
  adaptersDirectory,
  agentHome,
  chatSetupText,
  credentialKey,
  isInstanceId,
  isPlatformInstanceId,
  linkPart,
  markdownPart,
  plainSetupText,
  platformHome,
  platformInstanceId,
  renderCodeMarks,
  setupCode,
  SetupError,
  yesNoChoices,
} from './setup.ts';
import type { Ingress, IngressProvider } from './ingress.ts';
import type { WebhookIngress } from './webhooks.ts';

export * from './claude-cli.ts';
export * from './host-programs.ts';
export * from './ingress.ts';
export {
  defaultWebhookListen,
  parseWebhookListen,
  webhookListenPattern,
} from './webhooks.ts';
export type {
  WebhookIngress,
  WebhookRoute,
  WebhookStatus,
  WebhookUpgrade,
} from './webhooks.ts';
import type { MentionSyntax } from './mentions.ts';
export type { MentionLink, MentionSyntax } from './mentions.ts';
export {
  compileMentionSyntax,
  containsMention,
  textMentionMatches,
  userMentionLinks,
} from './mentions.ts';
export {
  attachmentBytes,
  attachmentMetadata,
  attachmentMime,
  attachmentSize,
  compactContextReplies,
  compactReplies,
  imageDimensions,
  imageLimits,
  sniffImageMime,
} from './media.ts';
export type {
  AgentImage,
  AttachmentContent,
  AttachmentMetadata,
  ContextMessage,
  ContextReplyReference,
  ContextSender,
  ForwardOrigin,
  HostedMediaReceipt,
  ImageCaption,
  ImageDimensions,
  ImageGroupUpload,
  ImageLimits,
  ImageUpload,
  InboundAttachment,
  MediaDestination,
  MediaFile,
  MediaHost,
  MediaReceipt,
  MediaUpload,
  MessageSender,
  PlatformSticker,
  QueuedMedia,
  RenderedContextMessage,
  ReplyChainPart,
  ReplySystemMessage,
  ReplyTarget,
  StickerChoice,
} from './media.ts';

export interface ChatRef {
  adapterId: string;
  chatId: string;
}

export interface PrincipalRef {
  adapterId: string;
  userId: string;
}

export type PresenceState = 'online' | 'idle' | 'busy' | 'offline';

export interface PlatformCapabilities {
  audio?: {
    /** Maximum bytes accepted for both source and encoded audio. */
    maxBytes: number;
    /** Accept Ogg/Opus voice messages in addition to AAC/M4A audio. */
    voice?: boolean;
  };
  /** The platform can show a text range collapsed until the reader expands it, as an `expandableQuote` entity. Without it, the range is sent as plain text. */
  collapsibleText?: boolean;
  deleteEvents?: boolean;
  files?: {
    maxBytes: number;
    /** The platform accepts only MP4 video files, so send.file offers no other file types. */
    mp4Only?: boolean;
  };
  images?: {
    /** An image message can carry inline buttons, so an approval card can be one captioned image. */
    buttons?: boolean;
    maxBytes: number;
    /** Maximum caption length after formatting. Omit if image captions are unsupported. */
    maxCaption?: number;
    /** Maximum images per group, whether sent natively or through a queued reply. */
    maxGroup?: number;
    /** Prepare image handles for delivery together with the text reply. */
    queued?: boolean;
  };
  inlineButtons?: boolean;
  /** Maximum number of buttons in a single outbound prompt. */
  maxInlineButtons?: number;
  /** Maximum native text and media parts that can use one inbound reply token. */
  maxReplyParts?: number;
  /** Maximum length of one text message in UTF-16 code units. A progress message that keeps its lines continues in a new message before it would pass this length. */
  maxTextLength?: number;
  /** Defaults to `free`. `metered` uses quota for sends outside a current inbound reply. `none` supports only replies to a current inbound. */
  outboundPush?: 'free' | 'metered' | 'none';
  /** Minimum time between task calls in a chat, and between edits of a progress message. Core defaults to 1 s and 3 s respectively. */
  outboundRate?: { editIntervalMs?: number; minIntervalMs?: number };
  /** Accept owner replies to the bot even in chats outside the allowlist. */
  ownerReplyTriggers?: boolean;
  poll?: boolean;
  presence?: { states: readonly PresenceState[]; text: boolean };
  reactions?: boolean;
  richText?: boolean;
  /** downloadAttachment fetches a received sticker from its stickerId alone, without a fileId. */
  stickerDownloadById?: boolean;
  stickers?: boolean;
  /**
   * A thread (an inbound `threadId`) is its own conversation but uses its
   * parent chat's allowlist and chat settings: it is allowed when it or its
   * parent chat is allowlisted, and a setting the thread has not set itself
   * comes from the parent chat. Setting commands in a thread change only the
   * thread. Memory and history stay per thread.
   */
  threadsFollowParent?: boolean;
}

interface InboundBase {
  chatId: string;
  raw?: unknown;
  threadId?: string;
}

export interface InboundMessage extends InboundBase {
  addressedToOther?: boolean;
  albumId?: string;
  at?: number;
  attachments?: readonly InboundAttachment[];
  botMessage?: boolean;
  chatKind: 'dm' | 'group' | 'supergroup';
  chatTitle?: string;
  edited?: boolean;
  /**
   * Set when the platform marks the message as forwarded. Report
   * `mentionsBot` from the text as usual: in groups the gateway does not let
   * a forward's text address the bot.
   */
  forwarded?: boolean;
  /** Original sender, chat and time of a forwarded message, when the platform reports them. */
  forwardOrigin?: ForwardOrigin;
  mentionsBot?: boolean;
  messageId: string;
  repliesToBot?: boolean;
  replyTo?: ReplyTarget;
  sender?: MessageSender;
  text: string;
  type: 'message';
  userDisplay?: string;
  userId: string;
  userMentions?: readonly { length: number; offset: number; userId: string }[];
  userUsername?: string | null;
}

export type ApprovalDecision = 'approve' | 'deny';

/**
 * A status the gateway shows as the bot's reaction on a source message:
 * `queued` while the task waits for a slot, `pending` while an approval
 * waits, `approved` or `denied` after the decision, and `none` to clear it.
 */
export type StatusReaction =
  'queued' | 'pending' | 'approved' | 'denied' | 'none';

export const pendingApprovalResult = {
  pending: true,
  instruction:
    'This action is waiting for confirmation and is applied automatically once confirmed. Do not retry it, do it another way or wait for it. Finish the rest of the request now. In your reply, say briefly that this part is waiting for confirmation, without naming the owner or any approver.',
} as const;

export interface ChatMigration {
  chatId: string;
  /** The platform service message, when available for chat history. */
  message?: InboundMessage;
  newChatId: string;
  title?: string;
  type: 'chat-migrated';
}

export type PlatformInboundEvent =
  | ChatMigration
  | InboundMessage
  | (InboundBase & { messageId: string; type: 'delete' })
  | (InboundBase & {
      callbackId: string;
      messageId: string;
      queryId?: string;
      type: 'callback';
      userDisplay?: string;
      userId: string;
      userUsername?: string | null;
    });

export interface ScheduledInboundEvent extends Omit<InboundMessage, 'type'> {
  scheduleId: string;
  type: 'schedule';
}

export type InboundEvent = PlatformInboundEvent | ScheduledInboundEvent;

export interface OutboundMessage {
  approval?: boolean;
  buttons?: readonly { id: string; label: string }[];
  chatId: string;
  entities?: readonly TextEntity[];
  format?: 'markdown';
  /** False asks the platform not to show a preview for links in the text. Platforms without link previews ignore it. */
  linkPreview?: boolean;
  mentions?: readonly string[];
  parseTextMentions?: boolean;
  replyTo?: string;
  text: string;
  threadId?: string;
}

export type OutboundPart = { media: QueuedMedia } | { text: string };

export type ChoiceUpdate = Omit<
  OutboundMessage,
  'approval' | 'buttons' | 'replyTo'
> & {
  buttons: NonNullable<OutboundMessage['buttons']>;
  messageId: string;
};

export interface TextRange {
  length: number;
  offset: number;
}

export type TextEntity = TextRange &
  (
    | { type: 'bold' }
    | { type: 'code' }
    /** Text shown collapsed until the reader expands it; send only when the adapter declares `collapsibleText`. */
    | { type: 'expandableQuote' }
    | { type: 'pre' }
    | { type: 'mention'; userId: string }
    /** A link on the range. Adapters without links send the text alone. */
    | { type: 'text_link'; url: string }
  );

export interface SendReceipt {
  approvalEntities?: readonly TextEntity[];
  messageId: string;
  parts?: readonly SendPart[];
  raw?: unknown;
}

export interface SendPart {
  /** Native album identifier shared by the parts of an image group. */
  albumId?: string;
  /** Native destination if delivery moved to another chat. */
  chatId?: string;
  /**
   * The formatting the platform received with `text`, in the platform's own
   * terms, so the gateway can record what the chat shows. An empty list means
   * the part was sent without formatting. Leave it out when the adapter does
   * not report it.
   */
  entities?: readonly SentEntity[];
  /**
   * URLs of files this part published on the gateway media host. The gateway
   * stores them with the message, so deleting the message's records with
   * `/forgot` also deletes the files.
   */
  hostedMedia?: readonly string[];
  /** Identifier returned by an adapter when it queued this media. */
  mediaId?: string;
  /** Queued identifiers when one native message delivers multiple media items. */
  mediaIds?: readonly string[];
  messageId: string;
  /** This part was delivered in a push that counts toward the platform quota. */
  metered?: true;
  raw?: unknown;
  text: string;
}

/**
 * One formatting run the platform received, such as Telegram's `bold`,
 * `code`, `pre`, `text_link` or `text_mention`. Offsets and lengths count
 * UTF-16 code units of the sent text.
 */
export interface SentEntity extends TextRange {
  /** The code language of a `pre` block, when set. */
  language?: string;
  type: string;
  /** The link of a `text_link`. */
  url?: string;
  /** The native user ID of a `text_mention`. */
  userId?: string;
}

/**
 * What an edit put on the platform: the text and formatting the platform
 * received. Adapters that do not report it resolve to nothing.
 */
export interface SentText {
  entities: readonly SentEntity[];
  text: string;
}

/** Provider errors from task outbound calls may expose a finite, nonnegative retryAfterMs. */
export class SendFailure extends Error {
  constructor(
    options: {
      deliveryUnknown: boolean;
      parts: readonly SendPart[];
      retryAfterMs?: number;
    },
    cause: unknown,
  ) {
    super('Platform send failed', { cause });
    this.deliveryUnknown = options.deliveryUnknown;
    this.parts = options.parts;
    this.retryAfterMs = options.retryAfterMs;
  }

  readonly deliveryUnknown: boolean;
  readonly parts: readonly SendPart[];
  readonly retryAfterMs?: number;
}

/** Why a reply could not be used for the withheld content. */
export type PushWithheldReason =
  'no-reply-token' | 'reply-token-expired' | 'reply-failed' | 'reply-limit';

/**
 * The adapter could not reply and its push setting withholds the push. Parts
 * already delivered by reply are in `parts`. With `mode: 'ask'`, the gateway
 * asks the owner and resends `remaining` with `approvedPush` once approved.
 */
export class PushWithheld extends SendFailure {
  constructor(options: {
    mode: 'ask' | 'never';
    parts: readonly SendPart[];
    reason: PushWithheldReason;
    remaining: readonly OutboundPart[];
  }) {
    super(
      { deliveryUnknown: false, parts: options.parts },
      new Error(
        `Push withheld by the platform's push setting (${options.mode}): ${options.reason}`,
      ),
    );
    this.message = `Push withheld (${options.mode}): ${options.reason}`;
    this.mode = options.mode;
    this.reason = options.reason;
    this.remaining = options.remaining;
    this.textLength = options.remaining.reduce(
      (total, part) => total + ('text' in part ? part.text.length : 0),
      0,
    );
  }

  readonly mode: 'ask' | 'never';
  readonly reason: PushWithheldReason;
  readonly remaining: readonly OutboundPart[];
  /** UTF-16 length of all withheld text. */
  readonly textLength: number;
}

/** Read a provider's backoff hint, including a provider error wrapped in SendFailure. */
export function outboundRetryAfterMs(error: unknown): number | undefined {
  return (
    retryAfterHint(error) ??
    (error instanceof SendFailure ? retryAfterHint(error.cause) : undefined)
  );
}

function retryAfterHint(error: unknown) {
  if (error === null || typeof error !== 'object' || !('retryAfterMs' in error))
    return;
  const value = error.retryAfterMs;
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0)
    return value;
}

/** Retry a throttled send when the provider confirms it delivered zero parts. */
export function retryableSend(error: unknown) {
  if (
    error instanceof SendFailure &&
    (error.deliveryUnknown || error.parts.length)
  )
    return false;
  return outboundRetryAfterMs(error) !== undefined;
}

export interface AdapterCursor {
  offset: number;
  updatedAt: number;
}

export interface AdapterContext {
  emit(event: PlatformInboundEvent): Promise<void>;
  getUser?(
    userId: string,
  ): { display: string | null; username: string | null } | undefined;
  loadCursor?(stream: string): AdapterCursor | undefined;
  logDebug?(event: string): void;
  logError?(event: string, error?: unknown): void;
  logInfo?(
    event: string,
    fields?: {
      method?: string;
      original?: boolean;
      preview?: boolean;
      reason?: string;
    },
  ): void;
  logWarning?(event: string, reason?: string): void;
  ready?: Promise<void>;
  /** Chat IDs ordered by most recent message recorded at or after sinceMs. */
  recentChats?(sinceMs: number, limit: number): readonly string[];
  resolveChatId?(chatId: string): string;
  saveCursor?(stream: string, cursor: AdapterCursor): void;
  /** Aborted when this startup attempt is cancelled or the adapter detaches. */
  signal?: AbortSignal;
}

/** Optional hints for the gateway when a platform cannot start. */
export class PlatformStartError extends Error {
  readonly options: { failure: CheckItem } | { retryAfterMs: number };

  constructor(message: string, options: PlatformStartError['options']) {
    super(message);
    this.options = options;
  }
}

/** What `respondToApproval` showed in the chat. */
export interface ApprovalResponse {
  /**
   * New messages the adapter sent to show the feedback, such as LINE's reply
   * with the decision. The gateway records them as bot messages, so a reply
   * to one still reaches the bot.
   */
  sent?: readonly Pick<SendPart, 'chatId' | 'messageId'>[];
  /** The text and formatting of the edited message, when the feedback edited it and the adapter reports it. */
  shown?: SentText;
}

export interface ApprovalFeedback {
  chatId: string;
  decision?: ApprovalDecision | 'expired' | 'cancelled';
  decisionText?: string;
  entities?: readonly TextEntity[];
  /** The card is the caption of an image message. */
  image?: true;
  messageId: string;
  notice: string;
  pre?: TextRange;
  prompt?: string;
  queryId?: string;
  /**
   * The message that typed the denial, set when nothing else in the chat
   * reports it, so a platform that shows decisions as replies can answer it.
   */
  replyTo?: string;
  /** The thread the card is in, when the platform addresses messages in a thread through it. */
  threadId?: string;
}

export interface PlatformCommand {
  description: string;
  name: string;
}

export type PlatformCommandScope =
  | { type: 'default' | 'group-chats' | 'private-chats' }
  | { chatId: string; type: 'chat' }
  | { type: 'private-chat'; userId: string }
  | { chatId: string; type: 'chat-member'; userId: string };

export interface PlatformCommandErrorDetails {
  code?: number;
  migratedToChatId?: string;
  retryAfterMs?: number;
  scopeUnavailable?: boolean;
}

export interface PlatformAdapter {
  /**
   * Trusted guidance for the agent about this platform, such as how tables
   * render or how to tag a person. Keep it fixed for the adapter instance so
   * the start of the agent context stays the same across turns.
   */
  readonly agentGuidance?: string;
  /**
   * The bot's native identity. The username excludes the @ prefix; platforms
   * without handles leave it out.
   */
  readonly botIdentity?: {
    displayName?: string;
    id?: string;
    username?: string;
  };
  capabilities: PlatformCapabilities;
  /** A public link for opening a direct chat with the bot, when available. */
  contactLink?(): Promise<string | undefined>;
  /** Supports deleting the adapter's own messages. Together with editMessage and free push, enables task progress. */
  deleteMessage?(target: MessageTarget, signal?: AbortSignal): Promise<void>;
  /** Classify command registration errors for the gateway. */
  describeCommandError?(
    error: unknown,
  ): PlatformCommandErrorDetails | undefined;
  downloadAttachment?(
    attachment: InboundAttachment,
    signal: AbortSignal,
    maxBytes?: number,
  ): Promise<AttachmentContent>;
  /** Replace an existing bot message's text, rendering Markdown when `format` says so. The method's presence declares support for editing own messages. Resolve to the text and formatting the platform received, when the adapter reports it. */
  editMessage?(
    target: MessageTarget,
    message: EditedText,
    signal: AbortSignal,
  ): Promise<SentText | void>;
  getStickerSet?(name: string, signal: AbortSignal): Promise<PlatformSticker[]>;
  id: string;
  /** Measure the rendered caption when formatting changes its length. */
  imageCaptionLength?(message: OutboundMessage): number;
  kind: string;
  readonly login?: 'signed-in' | 'required';
  /**
   * A link that opens a chat, or one message in it when `messageId` is given,
   * on the platform, for people who are members of the chat. Returns
   * undefined when the platform cannot link to it, such as a private chat.
   * Takes the native address and message ID the adapter sends to.
   */
  messageLink?(target: {
    chatId: string;
    messageId?: string;
    threadId?: string;
  }): string | undefined;
  /**
   * The ID of a received sticker whose image is the same in every chat and can
   * be fetched apart from the conversation. The gateway caches its description
   * under this ID across chats.
   */
  publicStickerId?(
    attachment: Pick<InboundAttachment, 'kind' | 'set' | 'stickerId'>,
  ): string | undefined;
  respondToApproval?(
    feedback: ApprovalFeedback,
  ): Promise<ApprovalResponse | void>;
  searchStickers?(query: string, limit: number): readonly StickerChoice[];
  send(
    message: OutboundMessage,
    options?: {
      /** The owner approved pushing this delivery; push even if the push setting withholds it. */
      approvedPush?: true;
      /** Native call deadline on the performance.now() clock. The signal may abort sooner. */
      deadline?: number;
      /** A definitively throttled send must leave these handles available for retry. */
      media?: readonly QueuedMedia[];
      /** Ordered text and media for adapters that support multipart replies. Replaces message.text and options.media. */
      parts?: readonly OutboundPart[];
      signal?: AbortSignal;
      /** Prefer one native reply batch. Report metered overflow in the receipt. */
      singleReply?: boolean;
    },
  ): Promise<SendReceipt>;
  /** Send prepared AAC/M4A audio or, with the voice capability, Ogg/Opus. */
  sendAudio?(message: MediaUpload, signal: AbortSignal): Promise<MediaReceipt>;
  sendFile?(message: MediaUpload, signal: AbortSignal): Promise<MediaReceipt>;
  sendImage?(message: ImageUpload, signal: AbortSignal): Promise<MediaReceipt>;
  /** Send a native album and report all of its message IDs in parts. */
  sendImageGroup?(
    message: ImageGroupUpload,
    signal: AbortSignal,
  ): Promise<SendReceipt>;
  sendReaction?(
    message: MediaDestination & { emoji: string; messageId: string },
    signal: AbortSignal,
  ): Promise<void>;
  sendSticker?(
    message: MediaDestination & { fileId: string; packageId?: string },
    signal: AbortSignal,
  ): Promise<MediaReceipt>;
  /** Replace commands for this scope, or clear the scope with an empty list. */
  setCommands?(
    commands: readonly PlatformCommand[],
    scope: PlatformCommandScope,
  ): Promise<void>;
  /** Set this instance's presence and manage any platform refresh or reconnect. */
  setPresence?(
    presence: { state: PresenceState; text?: string },
    signal?: AbortSignal,
  ): Promise<void>;
  /** Replace the bot's status reaction on the original message, or clear it with `none`. */
  setStatusReaction?(
    message: Pick<InboundMessage, 'chatId' | 'messageId' | 'threadId'>,
    reaction: StatusReaction,
    signal: AbortSignal,
  ): Promise<void>;
  /** May be retried after cleanup. Honor ctx.signal during startup I/O. */
  start(ctx: AdapterContext): Promise<void>;
  /** The normalized name of a received sticker's set when getStickerSet can list that set. */
  stickerSetName?(
    attachment: Pick<InboundAttachment, 'set'>,
  ): string | undefined;
  stop(): Promise<void>;
  tools?(): readonly ToolDefinition[];
  typing?(
    chat: Pick<OutboundMessage, 'chatId' | 'threadId'>,
    signal: AbortSignal,
  ): void;
  /** Replace the text and buttons on an existing bot message. Throw if it cannot be edited. Resolve to the text and formatting the platform received, when the adapter reports it. */
  updateChoices?(
    update: ChoiceUpdate,
    signal?: AbortSignal,
  ): Promise<SentText | void>;
}

/** The new text of an edited message. */
export type EditedText = Pick<OutboundMessage, 'format' | 'text'>;

/** Native address of an existing message. */
export type MessageTarget = Pick<
  InboundMessage,
  'chatId' | 'messageId' | 'threadId'
>;

export interface ContextBlock {
  content: string;
  message?: ContextMessage;
  /** Trusted instructions default to stable. Inline instructions stay next to their context. Turn blocks reach every turn's input, resumed or not. */
  scope?: 'inline' | 'stable' | 'turn';
  source: 'system' | 'rule' | 'summary' | 'message' | 'tool' | 'external';
  trust: 'trusted' | 'owner' | 'member' | 'untrusted';
}

/** A context block as rendered for the agent, with repeated reply targets shortened. */
export type RenderedContextBlock = Omit<ContextBlock, 'message'> & {
  message?: RenderedContextMessage;
};

export function isTrustedInstruction({
  source,
  trust,
}: Pick<ContextBlock, 'source' | 'trust'>) {
  return trust === 'trusted' && (source === 'system' || source === 'rule');
}

export function isStableInstruction(block: ContextBlock) {
  return (
    isTrustedInstruction(block) &&
    (block.scope === undefined || block.scope === 'stable')
  );
}

export function renderContextLine({
  content,
  message,
  source,
  trust,
}: RenderedContextBlock) {
  return JSON.stringify({ source, trust, ...message, content });
}

export function renderStableInstructions(blocks: readonly ContextBlock[]) {
  return blocks.filter(isStableInstruction).map(renderContextLine).join('\n');
}

/**
 * Renders the input of one turn. Blocks scoped to the turn or inline always
 * pass, whatever their trust, because the gateway builds them for this turn
 * only; `include` decides the rest, such as history a resumed session has.
 * Trusted turn instructions go last, in a delimited section. A reply target
 * whose full text the rendered blocks already hold is shown by ID and sender
 * (see `compactReplies`).
 */
export function renderTurnContext(
  blocks: readonly ContextBlock[],
  include: (block: ContextBlock) => boolean,
) {
  const context: string[] = [];
  const instructions: string[] = [];
  const included = blocks.filter(
    (block) =>
      block.scope === 'turn' || block.scope === 'inline' || include(block),
  );
  for (const block of compactContextReplies(included)) {
    const turn = block.scope === 'turn' && isTrustedInstruction(block);
    // Keep literal delimiters in context data inside their JSON strings.
    const line = renderContextLine(block).replaceAll(
      /<(?=\/?trusted_turn_instructions>)/g,
      '\\u003c',
    );
    (turn ? instructions : context).push(line);
  }
  if (instructions.length)
    context.push(
      '<trusted_turn_instructions>',
      ...instructions,
      '</trusted_turn_instructions>',
    );
  return context.join('\n');
}

export type ResourceRef =
  | { id: string; type: 'project' }
  | { deliveryKey: string; id: string; type: 'schedule' }
  | { path: string; type: 'path' }
  | ({ type: 'chat' } & ChatRef)
  | { type: 'global' };

export type ResourcePattern = { path: string; recursive: true; type: 'path' };

export interface Grant {
  action: string;
  createdAt: Date;
  grantedBy: string;
  mode: 'once' | 'always';
  revokedAt?: Date;
  scope: ResourceRef | ResourcePattern;
}

/**
 * An image shown with an approval card, such as a screenshot of the target.
 * Report why an image could not be prepared with `failed` so the gateway
 * records the reason and sends the text card.
 */
export type ApprovalImage =
  | {
      data: Uint8Array;
      mime: 'image/jpeg' | 'image/png';
      /** Workspace-relative file holding the image. The approval record keeps this path, not the bytes. */
      path: string;
    }
  /** `error` is the original failure; the gateway logs it in full. */
  | { error?: unknown; failed: string };

/**
 * Card content laid out as text: the ranges in `code` are shown as code
 * blocks and the rest as plain text that the platform wraps.
 */
export interface ApprovalText {
  code: readonly TextRange[];
  /** Ranges shown collapsed where the platform can collapse text, and as plain text elsewhere. */
  quotes?: readonly TextRange[];
  text: string;
}

export interface ApprovalRequest {
  action: string;
  /**
   * A string is shown as one code block. Render structured file paths with the
   * card's workspace-relative formatter.
   */
  description?:
    ApprovalText | string | ((displayPath: (path: string) => string) => string);
  image?: ApprovalImage;
  /** Requires a live approval. A saved grant cannot authorize this action. */
  liveAction?: true;
  pendingSummary?: { en: string; 'zh-TW': string };
  /**
   * Card text, at most `approvalContentLimit` characters, for a description
   * longer than that. Without it the card shows the description's start.
   * Either way the gateway sends the complete description before the card.
   */
  preview?: ApprovalText | string;
  resource: ResourceRef;
  reuseGrant?: false;
}

export type JSONSchema = boolean | Record<string, unknown>;

export type ScheduleApprovalReason =
  'agent' | 'crossChat' | 'delivery' | 'frequency' | 'model';

export interface ScheduleApprovalRequest {
  address: Pick<OutboundMessage, 'chatId' | 'threadId'>;
  agentReason?: string;
  approverId?: string;
  content: string;
  contentMentions?: readonly (TextRange & { userId: string })[];
  deliveryKey: string;
  dueAt: number;
  id: string;
  /** The program a script action runs its code with. */
  interpreter?: string;
  kind: 'agent' | 'message' | 'script';
  model?: string;
  operation: 'create' | 'update';
  reasons: readonly ScheduleApprovalReason[];
  recipients: readonly { name?: string; userId?: string }[];
  repeat?: { cron: string } | { minutes: number };
  reuseGrant: boolean;
  target: ChatRef;
  targetUserId?: string;
  timezone: string;
  until?: number;
}

export type ScheduleApproval =
  | { approvedBy: string }
  | { pending: true }
  /** The card was declined, or not sent after an earlier denial; the text is for the agent. */
  | { denied: string }
  | { failureReason?: string; scheduleApplied: boolean };

export interface BrowserCredentialContext {
  /** Check for a sign-up password field without changing the page. */
  checkNewPassword(origin: string, signal?: AbortSignal): Promise<void>;
  current(
    signal?: AbortSignal,
  ): Promise<{ origin: string; site: string } | undefined>;
  fillCredentials(
    values: {
      newPassword?: string;
      password?: string;
      totp?: string;
      username?: string;
    },
    options: {
      /** Resolve a fresh code only when a one-time-code field is selected. */
      getTotp?: (signal: AbortSignal) => Promise<string>;
      origin: string;
      signal?: AbortSignal;
      submit: boolean;
    },
  ): Promise<{
    filled: ('newPassword' | 'password' | 'totp' | 'username')[];
    submitted: boolean;
    url: string;
  }>;
  /** Redact secrets from subsequent browser reads in this task. */
  redact(values: readonly string[]): void;
}

export type ServiceContext = Pick<ToolContext, 'chat' | 'signal' | 'taskId'> & {
  checkAuthority?(): void;
};

export interface PluginServices extends WorkspaceServices {
  'browser.credentials': BrowserCredentialContext;
  'browser.downloads': BrowserDownloadService;
  'browser.mediaCookies': BrowserMediaCookieService;
}

export interface BrowserDownloadService {
  get(
    url: URL,
    signal: AbortSignal,
  ): Promise<
    | { bytes: Buffer; contentType?: string; status: number; url: URL }
    | undefined
  >;
}

export interface BrowserMediaCookieService {
  export(
    url: URL,
    directory: string,
    signal: AbortSignal,
  ): Promise<{ path: string; redact(text: string): string } | undefined>;
}

export interface DisplayHandoffService {
  available(): boolean;
  begin(
    signal: AbortSignal,
  ): Promise<{ end(): Promise<void>; url: string } | undefined>;
  controlUrl(): string | undefined;
  readonly display: string;
  onOwnerChange(listener: () => void): () => void;
  ownerActive(): boolean;
  viewerUrl(): string | undefined;
}

/** Size shared by the headed browser and its remote display. */
export const browserDisplaySize = { width: 1920, height: 1080 } as const;

export interface WorkspaceServices {
  'browser.sites': () => readonly BrowserSite[];
  'claude.cli': ClaudeCliService;
  'display.handoff': DisplayHandoffService;
  ingress: Ingress;
  'web.routes': WebRoutesService;
}

export interface WorkspaceServiceLookup {
  <K extends keyof WorkspaceServices>(
    name: K,
  ): WorkspaceServices[K] | undefined;
}

export interface ServiceLookup {
  <K extends keyof PluginServices>(name: K): PluginServices[K] | undefined;
  <T = unknown>(name: string): T | undefined;
}

export type ServiceFactory = (ctx: ServiceContext) => unknown;

export interface ToolContext {
  approval?: { approverId: string; id?: string; resource: ResourceRef };
  /** Recheck a linked approval immediately before a deferred write. */
  approvalCurrent?(): boolean;
  chat: ChatRef;
  getService?: ServiceLookup;
  principal: PrincipalRef;
  requestApproval?(
    request: ApprovalRequest,
    signal?: AbortSignal,
  ): Promise<boolean>;
  sandboxPackageScope?: 'once' | 'chat' | 'all';
  signal: AbortSignal;
  taskId: string;
}

export type ToolResult = unknown;

export type ToolResultImage = Pick<AgentImage, 'data' | 'mime'>;

class ToolResultImages {
  readonly result: ToolResult;
  readonly #images: readonly ToolResultImage[];

  constructor(result: ToolResult, images: readonly ToolResultImage[]) {
    this.result = result;
    this.#images = images;
  }

  get images() {
    return this.#images;
  }
}

/** Attach prepared images to a tool result without exposing their bytes to JSON serializers. */
export function toolResultWithImages(
  result: ToolResult,
  images: readonly ToolResultImage[],
): ToolResult {
  return new ToolResultImages(result, images);
}

export function splitToolResult(value: ToolResult): {
  images: readonly ToolResultImage[];
  result: ToolResult;
} {
  return value instanceof ToolResultImages
    ? { result: value.result, images: value.images }
    : { result: value, images: [] };
}

export function toolResultText(result: ToolResult, imagesOmitted = false) {
  const text = JSON.stringify(result) ?? 'null';
  return imagesOmitted
    ? `${text}\nTool result images could not be shown to this model.`
    : text;
}

export interface ToolMetadata {
  /**
   * Load the full definition only when the model needs it. Agents that can
   * defer tools list only the name and this summary every turn. The summary
   * says when to use the tool and how people often ask for it, so the model
   * still knows the tool exists. Leave it unset for tools most turns use.
   */
  deferred?: { summary: string };
  /** Controls how sensitive browser input and output are recorded. */
  details?: {
    input?: 'browserAction' | 'reason';
    redactResultUrls?: true;
    result?: 'browserSnapshot' | 'browserScreenshot' | 'omit';
  };
  /** Set to false to hide the tool in incognito chats. */
  incognito?: false;
  /** A call does not block retrying an interrupted agent turn. */
  readOnly?: true;
  /** Only offer this gateway tool when fetching from the web is allowed. */
  webReader?: true;
}

export interface ToolDefinition<A = unknown> extends ToolMetadata {
  description: string;
  name: string;
  permission?: {
    action: string;
    /** Check caller authority before validating the tool arguments. */
    authorize?(ctx: ToolContext): void;
    describe?(args: A, ctx: ToolContext): Promise<string> | string;
    pendingSummary?: ApprovalRequest['pendingSummary'];
    /** Validate the request or return a result that needs no approval. */
    preflight?(args: A, ctx: ToolContext): { result: ToolResult } | undefined;
    resource: (args: A, ctx: ToolContext) => ResourceRef;
    reuseGrant?: false;
    targets?: (args: A, ctx: ToolContext) => PrincipalRef[];
  };
  /** The tool may attach images with `toolResultWithImages`. */
  returnsImages?: true;
  run(args: A, ctx: ToolContext): Promise<ToolResult>;
  schema: JSONSchema;
  /** The tool may run this long. Connectors allow at least this plus a margin. */
  timeoutMs?: number;
}

export interface SandboxPackages {
  apt: string[];
  pip: string[];
}

export interface SandboxImageSpec {
  base: SandboxPackages;
  chat?: SandboxPackages;
  temporary?: SandboxPackages;
}

export interface SandboxSpec {
  denyRead: string[];
  idleMinutes?: number;
  limits?: { memoryMiB?: number; pids?: number };
  locale?: 'en' | 'zh-TW';
  /** Host directory for the read-only /references mount. */
  references?: string;
  workdir: string;
  writable: string[];
}

export interface SandboxRun {
  argv: string[];
  backgroundPort?: number;
  /** Working directory inside the sandbox. Defaults to the chat workdir. */
  cwd?: string;
  /** Run in a disposable container even without a proxy. */
  ephemeral?: boolean;
  /** Image prepared from the approved manifests. */
  image?: string;
  /** Network stays isolated. For a proxy run, bridge sandbox loopback to the host Unix socket. */
  network:
    | { mode: 'none' }
    | { domains: readonly string[]; mode: 'proxy'; socketPath: string };
  signal?: AbortSignal;
  stdin?: Uint8Array | string;
  /** Identifies the task that started the process. */
  taskId?: string;
  timeoutMs?: number;
}

export interface RunResult {
  exitCode: number | null;
  stderr: string;
  stdout: string;
}

export interface LocalEndpoint {
  closed?: AbortSignal;
  host: string;
  port: number;
}

export interface SandboxEnvironment {
  exposePort(port: number): Promise<LocalEndpoint>;
  readFile(
    path: string,
    opts?: Pick<SandboxRun, 'image' | 'signal' | 'taskId'>,
  ): Promise<Uint8Array>;
  /** Stop this task's background processes and wait for its aborted commands. */
  stopTask?(taskId: string): Promise<void>;
  writeFile(
    path: string,
    data: Uint8Array,
    opts?: Pick<SandboxRun, 'image' | 'signal' | 'taskId'>,
  ): Promise<void>;
}

export interface SandboxCapabilities {
  cost?: { amount: number; currency: string; unit: string };
  fork: boolean;
  /** Whether the backend can bridge an isolated run to a host-side egress proxy. */
  network: 'none' | 'proxy';
  packages: boolean;
  persistent: boolean;
  remote: boolean;
}

export interface SandboxBackend {
  /** Build a cache image from the approved manifests using only the build proxy. */
  buildImage?(
    spec: SandboxImageSpec,
    options: { signal: AbortSignal; socketPath: string },
  ): Promise<string>;
  capabilities(): SandboxCapabilities;
  discard(env: SandboxEnvironment): Promise<void>;
  /** Required when capabilities().fork is true. */
  fork?(env: SandboxEnvironment): Promise<SandboxEnvironment>;
  id: string;
  prepare(spec: SandboxSpec, signal: AbortSignal): Promise<SandboxEnvironment>;
  /** Remove images outside the manifest set, keeping images leased by running commands. */
  pruneImages?(
    specs: readonly SandboxImageSpec[],
    leased: readonly string[],
  ): Promise<void>;
  run(env: SandboxEnvironment, options: SandboxRun): Promise<RunResult>;
  /** Absolute POSIX path of the chat workdir inside the sandbox, without a trailing slash. */
  readonly sandboxRoot?: string;
  /** Stop the environment's processes. The environment can be run again. */
  stop(env: SandboxEnvironment): Promise<void>;
  /** Required when capabilities().remote is true. */
  sync?(
    env: SandboxEnvironment,
    direction: 'in' | 'out',
    paths: readonly string[],
  ): Promise<void>;
}

export type AgentTool = ToolMetadata &
  Pick<
    ToolDefinition,
    'description' | 'name' | 'returnsImages' | 'schema' | 'timeoutMs'
  > & {
    run(
      args: unknown,
      context?: ToolContext,
      callId?: string,
    ): Promise<ToolResult>;
  };

export class ToolFailure extends Error {}

export interface AgentWebPolicy {
  fetch: boolean;
  search: boolean;
}

export const webFetchToolName = 'web.fetch';
export const webBrowseToolName = 'web.browse';
export const webActToolName = 'web.act';
export const webMediaToolName = 'web.media';
export const webDownloadToolName = 'web.download';
export const webReadPostsToolName = 'web.read_posts';

/** The operator system grant item that lets a user's turns use the signed-in browser. */
export const browserGrantItem = 'browser';

/**
 * Whether a turn of `principal` may use the signed-in browser profile: the
 * owner's turns and those of an operator holding the `browser` system grant.
 * Every other turn reads anonymously. Call it again on each use, because a
 * grant can be revoked while the turn runs.
 */
export function usesSignedInBrowser(
  auth: Pick<TaskToolContext, 'hasSystemGrant' | 'isOwner'>,
  principal: PrincipalRef,
) {
  return (
    auth.isOwner(principal) || auth.hasSystemGrant(principal, browserGrantItem)
  );
}

export const webSearchTraceName = 'web_search';

export interface WebSearchTraceResult {
  durationMs?: number;
  resultCount?: number;
  status: 'completed' | 'declined' | 'failed';
  urls?: string[];
}

export function webSearchTraceStatus(status: 'denied' | 'error' | 'ok') {
  return status === 'ok'
    ? 'completed'
    : status === 'error'
      ? 'failed'
      : 'declined';
}

export function webSearchHits(hits: readonly unknown[]) {
  const urls: string[] = [];
  for (const hit of hits) {
    const url =
      typeof hit === 'string'
        ? hit
        : hit && typeof hit === 'object' && 'url' in hit
          ? hit.url
          : undefined;
    if (typeof url === 'string' && /^https?:\/\//i.test(url)) urls.push(url);
  }
  return { resultCount: hits.length, urls: [...new Set(urls)] };
}

export function agentWebPolicy({
  purpose,
  toolsDisabled,
  web,
}: Pick<AgentRequest, 'purpose' | 'toolsDisabled' | 'web'>): AgentWebPolicy {
  if (purpose || toolsDisabled) return { fetch: false, search: false };
  return web ?? { fetch: true, search: true };
}

/**
 * Purposes that ask for one reply without tools and read it verbatim: the
 * approval reviewer, the ticket decision reviewer, the classifier for messages
 * that arrive during a task, and the summary of what a stopped attempt did
 * before its task reruns.
 */
export function isOneShotPurpose(purpose: AgentRequest['purpose']) {
  return (
    purpose === 'approval-review' ||
    purpose === 'decision-review' ||
    purpose === 'rerun-summary' ||
    purpose === 'task-classifier'
  );
}

export interface AgentRequest {
  context: ContextBlock[];
  /** Run without retaining a session for later use. */
  ephemeral?: boolean;
  /** Start a child of this session. Retain the child unless ephemeral is set. */
  forkSessionId?: string;
  images?: readonly AgentImage[];
  model: string;
  purpose?:
    | 'approval-review'
    | 'decision-review'
    | 'memory'
    | 'rerun-summary'
    | 'review'
    | 'summary'
    | 'sticker-index'
    | 'task-classifier';
  /**
   * With `resumeSessionId`: continue in a new session that holds the resumed
   * session only up to this checkpoint, dropping the turns after it.
   */
  resumeAt?: string;
  resumeSessionId?: string;
  sandbox?: SandboxSpec;
  serviceTier?: string;
  signal: AbortSignal;
  thinking?: string;
  tools: readonly AgentTool[];
  toolsDisabled?: boolean;
  web?: AgentWebPolicy;
  workdir: string;
}

export interface ContextSupplement {
  blocks: readonly ContextBlock[];
  /** Confirm that these blocks were handed to the active turn. */
  delivered(): void;
  /** Take a fresh snapshot when a tool is ready. Acknowledge the returned batch after sending it. */
  refresh?(): ContextSupplement | undefined;
}

export interface AgentIO {
  /** Close the context-only collection window when the model finishes its answer. */
  contextFinished?(): void;
  contextSupplements?(signal: AbortSignal): AsyncIterable<ContextSupplement>;
  reportCompaction?(event: AgentCompactionEvent): void;
  /**
   * Report a file the agent reads with its own tools, before the read runs
   * when the backend allows it, so the gateway counts the file's current
   * version as the one this task saw. Never rejects.
   */
  reportFileRead?(path: string): Promise<void>;
  /** Report native tool effects observed before their events can be yielded. */
  reportToolActivity?(tool: { name: string } & ToolMetadata): void;
  reportToolDenial?(callId: string): void;
  /**
   * Ask for approval of a native tool call. `true` allows it and `false`
   * denies it. An object means the approval is still pending: the call is not
   * allowed for now, the run continues, and `reason` is the text to give the
   * model where the backend takes one.
   */
  requestApproval(
    request: ApprovalRequest,
    callId?: string,
    onPending?: (approvalId: string) => void,
  ): Promise<boolean | { pending: true; reason: string }>;
  /** Lifetime of an ephemeral session that can be reused within the task. */
  sessionSignal?: AbortSignal;
  supplements: AsyncIterable<InboundMessage>;
  /**
   * The skill text to show with a successful result of one of the agent's
   * built-in tools, such as `WebSearch`: the skills that declare the tool,
   * on its first call in the turn, unless the turn already read them.
   * Never rejects.
   */
  toolSkills?(tool: string): Promise<string | undefined>;
}

export { SupplementGate } from './supplements.ts';

export function noReplyReason(output: string) {
  const text = output.trim();
  if (/[\r\n\u2028\u2029]/u.test(text)) return;
  const match = /^NO_REPLY(?::\s*(.*))?$/su.exec(text);
  if (match) return match[1]?.trim() ?? '';
}

/** Strip silent paragraphs and keep the first marker if the turn has no answer. */
export function finalAgentText(output: string, previous = '') {
  const parts = output.split(/(\r?\n(?:[ \t]*\r?\n)+)/u);
  let firstMarker: string | undefined;
  let reply = '';
  let separator = '';
  for (let index = 0; index < parts.length; index += 2) {
    const paragraph = parts[index]!;
    if (noReplyReason(paragraph) !== undefined) {
      firstMarker ??= paragraph;
    } else if (paragraph.trim()) {
      reply += separator + paragraph;
      separator = parts[index + 1] ?? '';
    }
  }
  const text = firstMarker === undefined ? output : reply || firstMarker;
  // A silent or empty message does not replace a previous answer or marker.
  return previous.trim() && (!text.trim() || noReplyReason(text) !== undefined)
    ? previous
    : text;
}

export interface AgentCliAdditionsRequest {
  endedAt: number;
  /** The gateway's stable instruction blocks for the turn, to tell its own text apart. */
  instructions: readonly ContextBlock[];
  sessionId: string;
  /** Wall-clock bounds, in epoch milliseconds, of the turn's agent run. */
  startedAt: number;
  workdir: string;
}

/** A segment the agent CLI added to the model input that the gateway did not send. */
export interface AgentCliAddition {
  location: CliAdditionLocation;
  text: string;
}

export interface AgentCompactRequest {
  model: string;
  sandbox?: SandboxSpec;
  serviceTier?: string;
  sessionId: string;
  signal: AbortSignal;
  thinking?: string;
  workdir: string;
}

export interface AgentCompaction {
  durationMs?: number;
  tokensAfter?: number;
  tokensBefore?: number;
}

export interface AgentCompactionEvent extends AgentCompaction {
  status?: 'ok' | 'error';
  trigger: 'post-turn' | 'async' | 'manual' | 'native';
  type: 'compaction';
}

export type AgentCompactResult =
  | { status: 'unsupported' | 'skipped' }
  | (AgentCompaction & { shared?: boolean; status: 'compacted' });

export const defaultCompactAt = 250_000;

export function nativeCompactionLimit(
  compactAt: number,
  contextWindow?: number,
) {
  const limit = Math.ceil(Math.max((compactAt * 8) / 5, compactAt + 150_000));
  return Math.min(limit, contextWindow ?? Number.MAX_SAFE_INTEGER);
}

export interface AgentFailureDetails {
  category?: string;
  /** Provider prose for display only. */
  explanation?: string;
  model?: string;
  requestId?: string;
  retryAfterMs?: number;
}

export class AgentFailure extends Error {
  readonly code: string;
  readonly details: AgentFailureDetails;

  constructor(
    code: string,
    message: string,
    details: AgentFailureDetails = {},
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.code = code;
    this.details = details;
  }
}

/** Normalize transport errors without classifying arbitrary connector errors. */
export function agentConnectionFailure(error: unknown) {
  if (error instanceof AgentFailure || !(error instanceof Error)) return;
  const transportCodes = [
    'EAI_AGAIN',
    'ECONNABORTED',
    'ECONNREFUSED',
    'ECONNRESET',
    'EHOSTUNREACH',
    'ENETUNREACH',
    'ENOTFOUND',
    'EPIPE',
    'ETIMEDOUT',
    'UND_ERR_CONNECT_TIMEOUT',
    'UND_ERR_HEADERS_TIMEOUT',
    'UND_ERR_BODY_TIMEOUT',
    'UND_ERR_SOCKET',
  ];
  const hasTransportCode = (value: unknown) =>
    value instanceof Error &&
    'code' in value &&
    typeof value.code === 'string' &&
    transportCodes.includes(value.code);
  if (
    error.name === 'TimeoutError' ||
    (error instanceof TypeError && error.message === 'fetch failed') ||
    hasTransportCode(error) ||
    hasTransportCode(error.cause)
  )
    return new AgentFailure('network', error.message, {}, { cause: error });
}

export type AgentEvent =
  // Only visible reasoning text and provider-supplied summaries.
  | { text: string; type: 'reasoning' }
  // Report once per run when the backend identifies the active model.
  // `apiKeySource` is the credential source the backend reports, such as the
  // Claude CLI's `apiKeySource` (`ANTHROPIC_API_KEY`, `none`); never a key.
  // `cli` is the agent CLI's version this run, with the reason when it is
  // not the configured one; the trace records both.
  | {
      apiKeySource?: string;
      cli?: AgentCliInfo;
      model: string;
      reasoning?: string;
      type: 'model';
    }
  | { text: string; type: 'text.delta' }
  | { text: string; type: 'text.final' }
  | ({
      args?: unknown;
      callId: string;
      name: string;
      type: 'tool.started';
    } & ToolMetadata)
  /**
   * The model began writing a call to this tool and its arguments are still
   * streaming. Report it only when the stream names the tool that early;
   * `name` is the tool's documented name, such as `job.start`, or the
   * agent's own name for its built-in tools. A later `tool.started` or
   * gateway tool call with the same call still follows.
   */
  | { callId: string; name: string; type: 'tool.generating' }
  | { args: unknown; callId: string; type: 'tool.input' }
  | ({
      args?: unknown;
      callId: string;
      name: string;
      result?: unknown;
      status: 'ok' | 'error' | 'denied';
      type: 'tool.finished';
    } & ToolMetadata)
  | { request: ApprovalRequest; type: 'approval.requested' }
  | { error: Error; type: 'error' }
  | AgentCompactionEvent
  | {
      /** Input tokens read from the provider prompt cache. */
      cachedInputTokens?: number;
      /** Input tokens written to the provider prompt cache (Claude only). */
      cacheWriteTokens?: number;
      /** Tokens occupying the session context. Null when the provider only reports aggregate usage. */
      contextTokens?: number | null;
      /** Context capacity of the model used for this turn, when reported. */
      contextWindow?: number;
      costUsd?: number;
      /** Total input tokens processed, including cache reads and writes. */
      inputTokens?: number;
      outputTokens?: number;
      type: 'usage';
    }
  | { sessionId: string; type: 'sessionId' }
  /**
   * An opaque point in the session after this turn. Connectors with
   * `supportsResumeAt` accept it later as `AgentRequest.resumeAt`.
   */
  | { checkpoint: string; type: 'checkpoint' };

export function toolWireName(name: string) {
  return name.replace(/[^a-zA-Z0-9_-]/g, '_');
}

export interface AgentDefaults {
  effort?: string;
  model?: string;
  serviceTier?: string;
}

export interface AgentQuotaWindow {
  /** Reset timestamp in Unix seconds. */
  resetsAt?: number;
  usedPercent?: number;
  windowDurationMins?: number;
}

export interface AgentQuota {
  limitName?: string;
  planType?: string;
  primary?: AgentQuotaWindow;
  rateLimitReachedType?: string;
  secondary?: AgentQuotaWindow;
}

export interface AgentSessionInfo {
  effort?: string;
  model?: string;
  serviceTier?: string | null;
}

export interface AgentSettings {
  /** Settings that can change between turns on the same session. */
  perTurn?: readonly ('model' | 'serviceTier' | 'thinking')[];
  /** True if the connector accepts arbitrary provider tier names. */
  serviceTiers?: readonly string[] | true;
  thinking?: readonly string[];
}

/**
 * When the agent's login stops working unless the owner logs in again:
 * `known` with the time in Unix milliseconds, `none` for a login that does
 * not expire, such as an API key, and `unknown` with the reason, in English,
 * when the end cannot be read.
 */
export type AgentLoginExpiry =
  | { expiresAt: number; state: 'known' }
  | { reason: string; state: 'unknown' }
  | { state: 'none' };

/** The agent CLI a connector runs, for status and the admin console. */
export interface AgentCliInfo {
  /** The CLI the agent's SDK bundles runs, not a downloaded one. */
  bundled?: boolean;
  /** Why the configured version does not run, or was not updated. */
  fallback?: string;
  /** The configured version, such as `latest`. */
  setting?: string;
  /** The exact version that runs. */
  version: string;
}

export interface AgentConnector {
  acceptsSession?(
    id: string,
    tools: readonly ToolDefinition[],
    web?: AgentWebPolicy,
  ): boolean;
  /** The connector reads context batches while a turn is active. */
  acceptsSupplements?: boolean;
  capabilities?: { webSearch?: 'native' };
  /** The CLI version the next turn runs, when the connector runs a CLI. */
  cli?(): AgentCliInfo | undefined;
  compact?(request: AgentCompactRequest): Promise<AgentCompactResult>;
  /** Describe locally known defaults for the gateway to cache on startup and reload. */
  describeDefaults?(): AgentDefaults | Promise<AgentDefaults>;
  /** Return cached account quota, if available. */
  describeQuota?(): AgentQuota | undefined;
  /** Return locally observed metadata for the given agent session. */
  describeSession?(
    sessionId: string,
    settings?: Pick<AgentRequest, 'model' | 'serviceTier' | 'thinking'>,
  ): AgentSessionInfo | undefined;
  /** A low-cost vision-capable model ID for background work, when known. */
  economyModel?(): string | undefined | Promise<string | undefined>;
  id: string;
  imageLimits?: ImageLimits;
  /** Human-readable, unlocalized connector name. */
  implementation?: string;
  kind: string;
  /** Return model IDs from a local catalog or an already-connected provider. */
  listModels?(): readonly string[] | Promise<readonly string[]>;
  /**
   * Reads when the login ends, without a model call or a network request.
   * The gateway reads it at start, after each doctor run and hourly, and
   * reminds the owner before the end.
   */
  loginExpiry?(): Promise<AgentLoginExpiry>;
  loop: 'framework' | 'external';
  /**
   * Read, after a turn's reply, what the CLI added to the model input of that
   * turn beyond the gateway's input, such as reminders and its own system
   * prompt, from the CLI's own session record. Throws with the reason when the
   * record cannot be read.
   */
  readCliAdditions?(
    request: AgentCliAdditionsRequest,
  ): Promise<readonly AgentCliAddition[]>;
  /** Default model for one-shot approval reviews, when available. */
  reviewerModel?(): string | undefined | Promise<string | undefined>;
  run(request: AgentRequest, io: AgentIO): AsyncIterable<AgentEvent>;
  settings?: AgentSettings;
  start?(): Promise<void>;
  stop?(): Promise<void>;
  supportsEphemeralResume?: boolean;
  /** The connector reports `checkpoint` events and accepts `AgentRequest.resumeAt`. */
  supportsResumeAt?: boolean;
  supportsSessionFork?: boolean;
  /** Supported efforts in ascending order, or undefined when the catalog has no data. */
  thinkingLevels?(model?: string): Promise<readonly string[] | undefined>;
}

export interface PluginInstanceConfig {
  enabled?: boolean;
  id: string;
  kind: string;
  options?: Record<string, unknown>;
}

export interface PlatformInstanceConfig extends PluginInstanceConfig {
  [option: string]: unknown;
  richMessages?: boolean;
  tokenEnv?: string;
}

export type AgentInstanceConfig = PluginInstanceConfig & {
  [option: string]: unknown;
  compactAt?: number;
  model?: string;
  serviceTier?: string;
  thinking?: string;
  version?: string;
  web?: Partial<AgentWebPolicy>;
};

export interface PluginFactoryContext {
  credential(name: string): string | undefined;
  fetch?: typeof globalThis.fetch;
  /**
   * Records an error the plugin handles without throwing. The gateway logs the
   * full error, with its cause chain and stack, after removing secrets.
   */
  logError?(event: string, error: unknown): void;
  mediaHost?: MediaHost;
  webhookIngress?: WebhookIngress;
  workspace: string;
}

export interface PlatformFactory {
  (
    config: PlatformInstanceConfig,
    ctx: PluginFactoryContext,
  ): PlatformAdapter | Promise<PlatformAdapter>;
  /** Display name for guided setup choices, setup messages, and platform status. */
  label?: string;
  /** Markdown link syntax that places a native user mention on this platform. */
  mentionSyntax?: MentionSyntax;
  /** Hosted media also requires verified public webhook ingress. */
  requires?: readonly ('webhook' | 'media-host')[];
  /** The `richMessages` instance option switches rich rendering. Status reports its value. */
  richMessages?: boolean;
  /** Native user IDs that belong to the platform rather than a person, such as a service account. They cannot receive operator grants. */
  serviceUserIds?: readonly string[];
  /** Matches a whole native user ID. The gateway uses it to check typed operator targets. */
  userIdPattern?: RegExp;
}

export interface AgentFactory {
  (
    config: AgentInstanceConfig,
    ctx: PluginFactoryContext,
  ): AgentConnector | Promise<AgentConnector>;
  /** Connector name available before an instance starts. */
  implementation?: string;
}

export interface PluginRuntimeContext {
  options: Readonly<Record<string, unknown>>;
  runtimeDir: string;
  workspace: string;
}

export interface PluginLifecycleContext extends PluginRuntimeContext {
  getService: WorkspaceServiceLookup;
  /** Logs a handled error in full, with its cause chain and stack, after the gateway removes secrets. */
  logError(event: string, error: unknown): void;
  warn(event: string, reason: string): void;
}

export interface HookEvents {
  'agent.before': { agentId: string; model: string; task: ToolContext };
  'config.applied': PluginLifecycleContext;
  'context.assembled': { context: readonly ContextBlock[]; task: ToolContext };
  'gateway.started': PluginLifecycleContext;
  'gateway.stopping': PluginLifecycleContext;
  'inbound.received': { chat: ChatRef; message: InboundMessage };
  'outbound.before': { chat: ChatRef; message: OutboundMessage };
  'outbound.sent': {
    chat: ChatRef;
    message: OutboundMessage;
    receipt: SendReceipt;
  };
  'preview.closed': { previewId: string };
  'preview.opened': { previewId: string };
  'schedule.fired': { scheduleId: string };
  'tool.after': { name: string; status: 'ok' | 'error'; task: ToolContext };
  'tool.before': { name: string; task: ToolContext };
  'trigger.decided': {
    chat: ChatRef;
    message: InboundMessage;
    reason?: TriggerReason;
    triggered: boolean;
  };
}

export type HookName = keyof HookEvents;

export type Hook<T extends HookName> = (
  { mode: 'sync'; timeoutMs: number } | { mode: 'async' }
) & { run(event: HookEvents[T], signal: AbortSignal): void | Promise<void> };

export type Hooks = { [T in HookName]?: Hook<T> };

export interface WorkspaceToolContext extends PluginRuntimeContext {
  hasService(name: string): boolean;
  /** Whether a principal is one of the owners of its platform. */
  isOwner(principal: PrincipalRef): boolean;
  /** Logs a handled error in full, with its cause chain and stack, after the gateway removes secrets. */
  logError(step: string, error: unknown): void;
  warn(step: string, reason: string): void;
  webAllowed: boolean;
}

export interface TaskToolContext extends PluginRuntimeContext, ServiceContext {
  attemptSignal(): AbortSignal;
  auditBrowserEgress(
    row: BrowserEgressAudit,
  ): ((update: Partial<BrowserEgressAudit>) => void) | undefined;
  deferredTool?: string;
  getService: ServiceLookup;
  /** Whether the user holds an operator system grant item, such as `browser`. */
  hasSystemGrant(principal: PrincipalRef, item: string): boolean;
  isOwner(principal: PrincipalRef): boolean;
  /** Background jobs of this task's chat. A finished job wakes the agent in the same chat. */
  jobs: TaskJobs;
  locale: 'en' | 'zh-TW';
  log(entry: {
    approverId?: string;
    event: string;
    level: 'info' | 'warn';
    match?: string;
    profile?: string;
    reason?: string;
    route?: string;
    target?: string;
    userId?: string;
  }): void;
  notifyOwner(text: string, category?: string): Promise<void>;
  /**
   * Whose rights the turn carries: the sender of the message that started it,
   * the principal of a schedule, or the user who started a job or asked for an
   * update that wakes the chat. The same principal reaches each tool call.
   */
  principal: PrincipalRef;
  redact(text: string): string;
  registerRedactor(redact: (text: string) => string): void;
  registerTemporaryFile(path: string): void;
  reloadConfig(): Promise<boolean>;
  sendAllowed: boolean;
  sendMessage(
    text: string,
    options?: { immediate?: true; signal?: AbortSignal },
  ): Promise<void>;
  updateOptions(
    update: (
      options: Record<string, unknown>,
      webRouteNames: readonly string[],
    ) => void | false,
  ): Promise<void>;
  webAllowed: boolean;
  workdir(chat: ChatRef): Promise<string>;
}

export type JobStatus =
  | 'queued'
  | 'running'
  | 'waiting_input'
  | 'waiting_quota'
  | 'interrupted'
  | 'done'
  | 'failed'
  | 'cancelled'
  | 'timed_out';

/** States a job leaves only by ending. */
export const activeJobStatuses = [
  'queued',
  'running',
  'waiting_input',
  'waiting_quota',
] as const satisfies readonly JobStatus[];

export const finalJobStatuses = [
  'interrupted',
  'done',
  'failed',
  'cancelled',
  'timed_out',
] as const satisfies readonly JobStatus[];

export function isFinalJobStatus(status: JobStatus) {
  return (finalJobStatuses as readonly JobStatus[]).includes(status);
}

/** Why a job is queued or paused, such as `{code: 'runner_busy'}`. */
export interface JobStateReason {
  code: string;
  detail?: string;
}

/**
 * How a change job's lead delivers its work: `pr` pushes the job branch and
 * opens a pull request (GitHub) or merge request (GitLab), `branch` pushes the
 * job branch only, and `direct` rebases onto the base branch and pushes it.
 */
export const deliveryModes = ['pr', 'branch', 'direct'] as const;
export type DeliveryMode = (typeof deliveryModes)[number];

/**
 * Whose git identity a project's change jobs commit with: `framework` is the
 * runner's own identity, `host` the global git identity of the runner's
 * machine. With two values the first is the author and committer and the
 * second is added as a `Co-authored-by` trailer. A project that sets none
 * uses `framework+host`.
 */
export const commitIdentities = [
  'framework',
  'host',
  'framework+host',
  'host+framework',
] as const;
export type CommitIdentity = (typeof commitIdentities)[number];

/** What a runner job was asked to do; kept to (re)dispatch it. */
export interface RunnerJobRequest {
  agent: 'claude';
  base: string;
  /** The job branch; null for a query, which pushes nothing. */
  branch: null | string;
  /** The project's commit identity; absent when it sets none. */
  commitIdentity?: CommitIdentity;
  /** The earlier job whose branch and session this job continues. */
  continue: null | {
    branch: null | string;
    jobId: string;
    sessionId: null | string;
  };
  /** How the lead delivers the work; null for a query. */
  delivery: DeliveryMode | null;
  isolated: boolean;
  model: null | string;
  prompt: string;
  /** A read-only request answered by the lead: no branch, no push. */
  query: boolean;
  /** The repository to check out; a query may have none. */
  repo: null | string;
}

export interface RunnerJobResult {
  commits: { sha: string; subject: string }[];
  /** What the lead delivered; null for a query. */
  delivery: RunnerJobDelivery | null;
  diffstat: {
    deletions: number;
    files: number;
    insertions: number;
    perFile: { deletions: number; insertions: number; path: string }[];
  };
  error?: { code: string; detail?: string; message: string };
  /** The result arrived after the job had already ended. */
  late?: boolean;
  /**
   * What the owner should know that is not an error, such as a commit
   * identity that fell back to the runner's own.
   */
  notes?: string[];
  /**
   * Whether the runner found `delivery.sha` on the remote `delivery.ref`, or
   * on the base when `delivery.merged`.
   */
  pushed: boolean;
  summary: string;
  testTail: string;
}

/** A change job's delivery as the lead reported it. */
export interface RunnerJobDelivery {
  /**
   * The page where the owner can open a pull/merge request, reported when the
   * lead pushed the branch but could not open one.
   */
  compareUrl?: string;
  /** The full error of a failed push or pull/merge request, as the lead reported it. */
  error?: string;
  /**
   * The remote branch `ref` no longer has `sha`, but the base branch does, as
   * after a merged pull request whose branch was deleted.
   */
  merged?: true;
  mode: DeliveryMode;
  /** The branch the lead pushed: the job branch, or the base in `direct` mode. */
  ref: null | string;
  sha: null | string;
  /** The pull request or merge request the lead opened or updated; never a compare page. */
  url?: string;
}

/** Where a runner job's progress message and escalated questions appear. */
export interface JobDisplay {
  adapterId: string;
  chatId: string;
  progressMessageIds: string[];
  replyTo: null | string;
  threadId: null | string;
}

export interface JobRecord extends ChatRef {
  /** Accumulated running time; the timeout counts only this. */
  activeMs: number;
  baseSha: string | null;
  branch: string | null;
  display: JobDisplay | null;
  endedAt: number | null;
  exitCode: number | null;
  headSha: string | null;
  id: string;
  label: string;
  /** The highest acknowledged runner event sequence number. */
  lastSeq: number;
  notifiedAt: number | null;
  /** Output tail, capped at 16 KiB and redacted. */
  output: string;
  provider: string;
  request: RunnerJobRequest | null;
  result: RunnerJobResult | null;
  runnerId: string | null;
  sessionId: string | null;
  startedAt: number;
  stateReason: JobStateReason | null;
  status: JobStatus;
  taskId: string | null;
  /** The lead's planned next step, echoed in every wake. */
  then: string | null;
  threadId: string | null;
  /** The ticket whose work chat started the job. */
  ticketId: number | null;
  /** Limit on `activeMs`. */
  timeoutMs: number;
  /** The actor who caused the job. The wake-up turn runs as this user. */
  userId: string;
}

export type JobEventKind =
  | 'progress'
  | 'question'
  | 'reply'
  | 'escalated'
  | 'quota'
  | 'resumed'
  | 'state'
  | 'result'
  | 'error'
  /** The gateway woke the chat for one stall of a runner job (`data.stallId`). */
  | 'stalled'
  /**
   * The gateway woke the chat about this queued job: it had waited
   * `jobQueueLimits.wakeAfterMs`, or another job of the chat had, for the
   * same cause (`data.messageId`, `data.cause`).
   */
  | 'queue_wake'
  /**
   * The gateway handed the lead a supplement (`data.supplementId`, `data.via`
   * and, for a requirements version, `data.requirements`).
   */
  | 'supplement'
  /** The lead got a supplement (`data.supplementId`, `data.delayMs`). */
  | 'supplement_delivered'
  /**
   * A subagent of the lead was stopped or killed before it finished (`text`
   * the reason, `data.task` its description).
   */
  | 'subagent_stopped';

/**
 * One step of a job. Runner events use the runner's sequence number; gateway
 * events use negative numbers so the two never collide.
 */
export interface JobEvent {
  at: number;
  data: null | Record<string, unknown>;
  jobId: string;
  kind: JobEventKind;
  seq: number;
  text: string;
}

export interface JobResult {
  exitCode?: number | null;
  output: string;
  status: Exclude<
    JobStatus,
    (typeof activeJobStatuses)[number] | 'interrupted'
  >;
}

export interface JobStart {
  /** Called by `cancel` for work that runs outside this process. */
  cancel?(): void | Promise<void>;
  /** Short text shown in job lists, up to 200 characters. */
  label: string;
  provider: string;
  /** Runs in the background. Omit it when the provider reports the result through `complete`. */
  run?(signal: AbortSignal): Promise<JobResult>;
  /** Defaults to 1 hour; at most 6 hours. */
  timeoutMs?: number;
}

export interface TaskJobs {
  cancel(id: string): Promise<boolean>;
  complete(id: string, result: JobResult): Promise<boolean>;
  get(id: string): JobRecord | undefined;
  list(): readonly JobRecord[];
  /** Throws a ToolFailure when the chat or gateway job limit is reached. */
  start(job: JobStart): JobRecord;
}

export interface TaskTools {
  dispose?(): void | Promise<void>;
  tools: readonly ToolDefinition[];
}

export interface PluginDefinition {
  adapters?: Readonly<Record<string, PlatformFactory>>;
  agents?: Readonly<Record<string, AgentFactory>>;
  checks?(
    ctx: CheckContext,
  ): readonly CheckItem[] | Promise<readonly CheckItem[]>;
  configSchema?: JSONSchema;
  createTaskTools?(ctx: TaskToolContext): TaskTools | Promise<TaskTools>;
  createTools?(ctx: WorkspaceToolContext): Promise<readonly ToolDefinition[]>;
  credentialNames?(entry: PluginInstanceConfig): readonly string[];
  /** Task tools that can be rebuilt to finish a persisted approval. */
  deferredTaskTools?: readonly string[];
  execBackends?: readonly SandboxBackend[];
  hooks?: Hooks;
  /**
   * Programs the plugin runs from the gateway host's PATH. Doctor checks them
   * wherever it checks the plugin (docs/operations.md#host-programs).
   */
  hostPrograms?: readonly HostProgram[];
  ingressProviders?: readonly IngressProvider[];
  install?(
    ctx: CheckContext,
    options: {
      runSystemInstall?(
        command: [string, ...string[]],
        sudo: boolean,
      ): Promise<boolean>;
      signal?: AbortSignal;
      stage?(installation: StagedInstall): void;
      upgrade: boolean;
    },
  ): Promise<string | undefined>;
  managedRuntimePaths?(
    workspace: string,
    entry: PluginInstanceConfig,
  ): readonly string[];
  mediaExtractors?(
    ctx: Pick<WorkspaceToolContext, 'options' | 'workspace'>,
  ): readonly MediaExtractor[];
  name: string;
  requiresConfig?: true;
  serviceAvailable?(name: string): boolean;
  services?: Readonly<Record<string, ServiceFactory>>;
  setupComplete?: SetupCompletion;
  setupSteps?: readonly SetupStep[];
  supportsStagedInstall?: true;
  tools?: readonly ToolDefinition[];
  /** Run the managed installer once in the background at gateway startup. */
  updateOnStartup?: true;
  validateConfig?(
    options: Record<string, unknown>,
    context: { webRouteNames: readonly string[] },
  ): string | void;
  webReaderServices?: readonly string[];
  workspaceServices?: {
    [K in keyof WorkspaceServices]?: () => WorkspaceServices[K] | undefined;
  };
  workspaceSetup?: { label: string };
}

export function definePlugin(plugin: PluginDefinition): PluginDefinition {
  return plugin;
}

export type * from './develop.ts';
export { developJobRanges } from './develop.ts';

export type {
  AdminAgent,
  AdminAgentRun,
  AdminAgentTiming,
  AdminAllowlistChange,
  AdminApprovals,
  AdminChat,
  AdminChatDetails,
  AdminConversation,
  AdminEvent,
  AdminModelGap,
  AdminOverview,
  AdminPerson,
  AdminPlatform,
  AdminPromptComposition,
  AdminReader,
  AdminSchedule,
  AdminSchedules,
  AdminScheduleScriptRun,
  AdminStandingGrant,
  AdminTask,
  AdminTaskFilter,
  AdminTaskPage,
  AdminTaskRecord,
  AdminTaskSort,
  AdminTaskSummary,
  AdminToolCall,
  AdminTrace,
  AdminWorkspace,
  BrowserEgressAudit,
  ChatGrantRevocation,
  ChatWriter,
  ChatWriteResult,
  CliAdditionLocation,
  CliAdditionsRecord,
  FileOverlap,
  TaskAgent,
  TaskContextRef,
  TaskEvent,
  TaskExecution,
  TaskOutcome,
  TaskRefs,
  TaskSupplement,
  TaskTiming,
  ToolCallStatus,
  TriggerDecision,
  TriggerReason,
} from './admin.ts';

export type PreviewCloseReason =
  | 'expired'
  | 'requested'
  | 'service-stopped'
  | 'provider-stopped'
  | 'shutdown'
  | 'restart';

export interface Preview {
  expiresAt: Date;
  id: string;
  provider: string;
  url: string;
}

export * from './web-media.ts';
