import type {
  AdapterCursor,
  AdminChat,
  AdminEvent,
  AdminTaskFilter,
  AdminTaskSummary,
  AdminToolCall,
  ApprovalFeedback,
  ChatRef,
  CliAdditionsRecord,
  CommitIdentity,
  DeliveryMode,
  Grant,
  InboundMessage,
  IngressConfig,
  JobEvent,
  JobRecord,
  OutboundMessage,
  PluginInstanceConfig,
  PreviewCloseReason,
  PrincipalRef,
  PushWithheldReason,
  ReplySystemMessage,
  ReplyTarget,
  ResourceRef,
  SandboxCapabilities,
  TaskEvent,
  TaskExecution,
  TaskRefs,
  TextRange,
  TriggerDecision,
} from '@tsugimori/plugin-sdk';

export { adapterIdRewriter, agentIdRewriter } from './adapter-rename.ts';

export interface ChatRecord extends ChatRef {
  agentId: string | null;
  /** `allowlisted` was set for this chat itself, so a thread that follows its parent chat keeps it over the parent's. */
  allowlistConfigured?: boolean;
  allowlisted: boolean;
  /** `/dev on`: turns list open tickets and file messages into them. */
  devMode?: boolean | null;
  incognitoId: number | null;
  kind: 'dm' | 'group' | 'supergroup';
  memoryEnabled?: boolean | null;
  memoryForgetThrough?: Record<string, number> | null;
  memoryThroughSeq?: number | null;
  migratedToChatId: string | null;
  model: string | null;
  parallelLimit: number | null;
  /** The seq of the last message reply review has covered; null until it starts. */
  reviewThroughSeq?: number | null;
  serviceTier: string | null;
  sessionAgentId?: string | null;
  thinking: string | null;
  title: string | null;
  /** Group trigger mode. `null` means unset: mention mode, or the parent chat's mode for a thread that follows it. */
  triggerMode?: TriggerMode | null;
}

export type TriggerMode = 'always' | 'mention' | 'off';

export type ChatRoute = Partial<
  Pick<ChatRecord, 'agentId' | 'model' | 'serviceTier' | 'thinking'>
>;

export interface CommandScopeChat extends ChatRef {
  botId: string;
}

export interface UserRecord extends PrincipalRef {
  display: string | null;
  username: string | null;
}

export type MessageMetadata = Pick<
  InboundMessage,
  | 'at'
  | 'attachments'
  | 'botMessage'
  | 'forwarded'
  | 'forwardOrigin'
  | 'mentionsBot'
  | 'repliesToBot'
  | 'replyTo'
  | 'sender'
  | 'userDisplay'
  | 'userUsername'
> & {
  agentReply?: boolean;
  askReply?: boolean;
  /**
   * Set on a bot system message read from `bot_notices` as a reply target;
   * `saved` is false when only its kind was kept.
   */
  botNotice?: { kind: BotNoticeKind; saved: boolean };
  /** A private command the owner sent from the admin console as this member. */
  consoleCommand?: boolean;
  /** Files of an outbound message on the gateway media host; see `SendPart.hostedMedia`. */
  hostedMedia?: string[];
  incognitoPrompt?: boolean;
  incognitoThread?: boolean;
  privateReply?: boolean;
  sessionBoundary?: boolean;
  sideQuestion?: boolean;
};

/**
 * A bot message that stays out of the chat history, such as a progress
 * message or a menu. Only the kinds in {@link botNoticeTextKinds} keep their
 * text; the others keep only the kind, because their text can carry user
 * input, secrets, login links or tool output.
 */
export type BotNoticeKind =
  | 'choice-feedback'
  | 'menu'
  | 'progress'
  | 'progress-status'
  | 'setup-notice'
  | 'setup-result'
  | 'setup-secret';

/** Kinds whose text is fixed catalog wording without user content. */
export const botNoticeTextKinds: ReadonlySet<BotNoticeKind> = new Set([
  'progress-status',
  'setup-notice',
]);

export interface BotNotice extends ChatRef {
  kind: BotNoticeKind;
  messageId: string;
  /** Stored only for {@link botNoticeTextKinds}. */
  text: string | null;
  updatedAt: number;
}

export interface MessageRecord extends ChatRef {
  albumId?: string | null;
  deleted: boolean;
  direction: 'inbound' | 'outbound';
  displayName?: string | null;
  incognitoId?: number | null;
  messageId: string;
  metadata?: MessageMetadata | null;
  migratedFromChatId: string;
  raw: unknown;
  recordedAt: number | null;
  replyTo: string | null;
  revision?: number;
  seq: number;
  text: string;
  threadId: string | null;
  /** The ticket this message belongs to. */
  ticketId?: number | null;
  userId: string | null;
}

export type TicketKind = 'dev' | 'ops';

export type TicketStatus =
  'discussing' | 'todo' | 'in_progress' | 'done' | 'deferred' | 'dropped';

export type TicketVisibility = 'owner' | 'chat';

export interface TicketRecord {
  closedAt: number | null;
  createdAt: number;
  /** The platform chat the owner chose with `/tickets home` to discuss the ticket in. */
  homeAdapterId: string | null;
  homeChatId: string | null;
  id: number;
  kind: TicketKind;
  /**
   * The work chat has held a message from a chat other than the origin chat.
   * Member turns stay limited to their own chat from then on, because the
   * session, summary and memory notes can repeat that message.
   */
  mixed: boolean;
  originAdapterId: string | null;
  originChatId: string | null;
  originMessageId: string | null;
  parentId: number | null;
  project: string | null;
  status: TicketStatus;
  title: string;
  updatedAt: number;
  visibility: TicketVisibility;
}

export interface TicketFilter {
  ids?: readonly number[];
  kind?: TicketKind;
  limit?: number;
  parentId?: number;
  project?: string;
  statuses?: readonly TicketStatus[];
}

export type TicketRelationKind = 'blocks' | 'regression_of' | 'release';

export interface TicketRelation {
  createdAt: number;
  fromId: number;
  kind: TicketRelationKind;
  toId: number;
}

export type TicketEventKind =
  | 'opened'
  | 'status'
  | 'decision'
  | 'artifact'
  | 'question'
  | 'answer'
  | 'plan'
  | 'split'
  | 'merged'
  | 'moved'
  | 'attached'
  | 'relation'
  | 'job_started'
  | 'job_finished'
  | 'jobs_paused'
  /** Written before requirements versions stopped cancelling jobs. */
  | 'jobs_voided'
  | 'jobs_supplemented'
  | 'delivery'
  | 'home'
  /** A framework problem that a background reply review found; never message text. */
  | 'reply_review'
  | 'review';

/** A registered runner. Connection state lives in memory. */
export interface RunnerRecord {
  /** The last capabilities the runner advertised in `hello`. */
  capabilities: null | Record<string, unknown>;
  createdAt: number;
  createdByAdapterId: string;
  createdByUserId: string;
  id: string;
  lastConnectedAt: null | number;
  lastSeenAt: null | number;
  /** Set by the wizard's "this host" choice; allows the gateway-host mounts. */
  local: boolean;
  pairedAt: null | number;
  pairingDigest: null | string;
  pairingExpiresAt: null | number;
  protocol: null | number;
  /** Where `/setup add runner` ran; the first connect is announced there. */
  setupChat: null | { adapterId: string; chatId: string; threadId?: string };
  sha: null | string;
  tokenHash: null | string;
}

/** A project whose repository holds ticket work, referenced by `TicketRecord.project`. */
export interface ProjectRecord {
  /** Whose git identity runner jobs commit with; null: the default. */
  commitIdentity: CommitIdentity | null;
  createdAt: number;
  defaultBranch: string;
  /** How runner jobs deliver work unless a job names its own mode. */
  delivery: DeliveryMode;
  /** The branch head the last reconciliation scanned. */
  lastHead: string | null;
  name: string;
  remoteUrl: string;
}

export interface TicketEvent {
  at: number;
  data: Record<string, unknown> | null;
  /**
   * The turn a decision review (`review` event) or a reply review finding
   * (`reply_review` event) was given to, so the agent sees it once; null
   * until a turn takes it.
   */
  deliveredTo: string | null;
  kind: TicketEventKind;
  seq: number;
  text: string;
  ticketId: number;
}

/** `answered`: the owner replied and the agent has not recorded the decision yet. */
export type TicketQuestionStatus =
  'open' | 'answered' | 'accepted' | 'changed' | 'deferred';

/**
 * Why a question goes to the owner instead of being decided by the agent:
 * an action that loses something that cannot be got back, cost, permissions and security, a deviation from an
 * earlier owner decision, a user-visible choice the owner's goal does not
 * settle, or information or an action only the owner has.
 */
export type TicketQuestionCategory =
  | 'irreversible'
  | 'cost'
  | 'security'
  | 'deviation'
  | 'no_direction'
  | 'missing_info';

/** One option of a question; the first is the proposal. */
export interface TicketQuestionOption {
  /** Such as `a`. */
  label: string;
  /** A few words for a button. */
  short: string;
  /** The full option. */
  text: string;
}

export interface TicketQuestion {
  answer: string | null;
  /** The message that closed the question. */
  answerRef: string | null;
  /** Null for questions asked before categories existed. */
  category: null | TicketQuestionCategory;
  /** What was checked before a `missing_info` question. */
  checked: null | string;
  closedAt: number | null;
  createdAt: number;
  /** The chat message that carries the question. */
  messageRef: string | null;
  n: number;
  /** The options to choose from, first the proposal; null for a question without options. */
  options: null | TicketQuestionOption[];
  proposal: string | null;
  status: TicketQuestionStatus;
  text: string;
  ticketId: number;
}

export type TicketArtifactKind =
  | 'requirements'
  | 'design'
  | 'mockup'
  | 'diff'
  | 'test_report'
  | 'deploy_record'
  | 'evidence'
  | 'note';

export interface TicketArtifact {
  approvedAt: number | null;
  approvedBy: string | null;
  blobSha256: string | null;
  body: string | null;
  createdAt: number;
  kind: TicketArtifactKind;
  ticketId: number;
  title: string;
  version: number;
}

export type TicketPlanStatus = 'pending' | 'doing' | 'done' | 'skipped';

export interface TicketPlanItem {
  position: number;
  status: TicketPlanStatus;
  text: string;
}

export type MemoryMessage = Pick<
  MessageRecord,
  | 'seq'
  | 'direction'
  | 'messageId'
  | 'recordedAt'
  | 'userId'
  | 'text'
  | 'migratedFromChatId'
  | 'replyTo'
  | 'revision'
> & { at: number | null };

export type AlbumMessage = MessageRecord & { attachmentOffset: number };

export type HistoryQuery = {
  limit: number;
  /** Keep only work chat mirrors with this prefix, and messages that are not mirrors. */
  sourcePrefix?: string;
} & (
  | {
      fromSeq: number;
      /** Inclusive Unix milliseconds bounds within the sequence range. */
      fromTime?: number;
      throughSeq: number;
      toTime?: number;
    }
  | { seqs: number[] }
  | {
      beforeSeq?: number;
      fromTime?: number;
      match: 'any' | 'all';
      terms: string[];
      toTime?: number;
      userId?: string;
    }
);

export type HistoryMessage = Pick<
  MessageRecord,
  | 'albumId'
  | 'direction'
  | 'messageId'
  | 'metadata'
  | 'migratedFromChatId'
  | 'recordedAt'
  | 'replyTo'
  | 'seq'
  | 'text'
  | 'userId'
> & { displayName: string | null; matched?: string[] };

export interface ChatSummary extends ChatRef {
  revision: number;
  text: string;
  throughSeq: number;
  updatedAt: number | null;
}

export type SessionMetric =
  'context' | 'compaction' | 'contextWindow' | 'run' | 'usage';

export interface SessionHistory {
  compactions: number;
  createdAt?: number;
  firstActivityAt?: number;
  tasks?: number;
}

export interface PromptRunRecord extends ChatRef {
  agentId: string;
  cachedInputTokens: number | null;
  inputTokens: number | null;
  instructionsHash: string | null;
  sessionScope: string | null;
  startedAt: number;
  taskId: string;
  toolsHash: string | null;
}

/** An answered task that a platform message triggered. */
export interface SpeedTurnRecord extends ChatRef {
  finishedAt: number;
  id: string;
  /** When the gateway received the first message that triggered the task. */
  receivedAt: number;
  status: TaskStatus;
}

export interface PromptSessionRecord extends ChatRef {
  compactions: number;
  lastCompactionAt: number | null;
  lastResetAt: number | null;
}

export interface AgentSession extends ChatRef {
  agentId: string;
  /**
   * The connector's point in the session after the last committed turn. A
   * rerun resumes the session at this point, without the stopped attempt.
   */
  checkpoint?: string | null;
  instructionsHash: string | null;
  /**
   * SHA-256 of each memory notes block the session already holds, keyed by
   * scope (`global`, `chat`, or `person:<native user ID>`). A resumed turn
   * sends only the blocks that differ. Null when the session may hold none,
   * such as after a compaction.
   */
  memoryHashes?: Record<string, string> | null;
  /** The model at session creation, which keeps the session scope stable. */
  model: string;
  scopeChatId?: string | null;
  seenAfter: number[];
  sessionId: string;
  throughSeq: number;
  /** When the last turn that saved the session ended, in epoch milliseconds. */
  updatedAt?: number | null;
}

export type TaskStatus =
  | 'queued'
  | 'running'
  | 'sending'
  | 'sent'
  | 'completed'
  | 'cancelled'
  | 'failed'
  | 'delivery-unknown';

export interface TaskRecord extends ChatRef {
  agentId: string | null;
  createdAt: number;
  finishedAt: number | null;
  id: string;
  memoryBatch?: { priorFailures: number; throughSeq: number } | null;
  model: string | null;
  /** Background tasks that are not chat turns: a memory pass or a reply review. */
  purpose?: 'memory' | 'review' | null;
  sourceChatId?: string | null;
  sourceMessageId: string;
  startedAt: number | null;
  status: TaskStatus;
}

/** Where a person decided or withdrew an approval: the chat or the admin console. */
export type ApprovalDecidedVia = 'chat' | 'console';

export interface ApprovalRecord extends ChatRef {
  action: string;
  approverId: string | null;
  continuation: ApprovalContinuation | null;
  decidedAt: number | null;
  decidedBy: string | null;
  /** Where the decision or withdrawal was made; null when the gateway made it, such as an expiry. */
  decidedVia?: ApprovalDecidedVia | null;
  expiresAt: number | null;
  failureReason?: string | null;
  id: string;
  /** Workspace-relative image shown with the card, such as a browser screenshot. */
  imagePath?: string | null;
  migratedPrompt?: string | null;
  promptFormat: ApprovalPromptFormat | null;
  promptMessageId: string | null;
  requestedAt?: number | null;
  requester: string;
  resource: ResourceRef;
  /** What a schedule approval's summary says, worded when it is read so its times stay relative to then. */
  scheduleSummary?: ScheduleSummaryParts | null;
  status: 'pending' | 'approved' | 'denied' | 'cancelled' | 'expired';
  /**
   * One sentence of what the approval asks for; null for approvals stored
   * before summaries and for pending schedule approvals, which keep
   * `scheduleSummary` until they end and their sentence is written here.
   */
  summary?: string | null;
  taskId: string;
}

/** The parts of a schedule approval's summary: what, where, when and how often. */
export interface ScheduleSummaryParts {
  /** The reminder text or agent prompt on one line, redacted. */
  content: string;
  dueAt: number;
  kind: ScheduleAction['kind'];
  /** The chat that shows the card (`here`), a named chat, or a destination kept private. */
  place: { kind: 'chat'; name: string } | { kind: 'here' } | { kind: 'hidden' };
  repeat?: { cron: string } | { minutes: number };
  until?: number;
}

/** A chat, and its thread, to wake with a deployment's result, and the user the wake runs as. */
export interface UpdateWatcher extends ChatRef {
  threadId: string | null;
  userId: string;
}

export type ApprovalPromptFormat = Pick<
  ApprovalFeedback,
  'entities' | 'image' | 'pre'
>;

export type ApprovalContinuation =
  | { change: ScheduleChange; kind: 'schedule' }
  | {
      automatic: boolean;
      kind: 'deployment';
      proposal: {
        commitCount: number;
        commits: { sha: string; subject: string }[];
        compareUrl?: string;
        from: string;
        migrations: boolean;
        to: string;
      };
      /** When the launcher's final result for this attempt arrived. */
      reportedAt?: number;
      /** Chats whose turns called `system.check_update` for this update; each is woken once with its result. */
      watchers?: UpdateWatcher[];
    }
  | {
      args: unknown;
      kind: 'tool';
      name: string;
      sandbox?: {
        backendId: string;
        capabilities: SandboxCapabilities;
        newDomains: readonly string[];
        packageApproval: boolean;
        /** The owner started the turn with their own message, so the card may allow egress for the rest of the task. */
        turnApproval?: boolean;
      };
      workspaceEdit?: WorkspaceEditReview;
    }
  | {
      kind: 'push';
      /** The held delivery's address; its content is in `parts`. */
      message: Omit<OutboundMessage, 'approval' | 'buttons' | 'text'>;
      /**
       * The withheld content in order. Queued media exist only in the
       * adapter's memory, so a media part keeps only its handle ID.
       */
      parts: ({ mediaId: string } | { text: string })[];
      reason: PushWithheldReason;
      /** The task whose delivery was held, if any. */
      taskId: string | null;
    };

export interface WorkspaceEditReview {
  diffs: string[];
  hashes: (string | null)[];
  root: string;
}

export interface SetupRun {
  category: 'agent' | 'platform' | 'plugin' | 'ingress';
  draft: {
    delegated?: boolean;
    entry: PluginInstanceConfig & Record<string, unknown>;
    ingress?: IngressConfig;
    ownerId?: string;
    startedBy?: { adapterId: string; userId: string };
  };
  id: string;
  lease: string | null;
  leaseUntil: number;
  mode: 'add' | 'login' | 'remove';
  status: 'pending' | 'complete' | 'cancelled';
  step: number;
}

export interface StoredGrant
  extends Omit<Grant, 'createdAt' | 'revokedAt'>, ChatRef {
  consumedAt: number | null;
  createdAt: number;
  grantedTo: string;
  id: string;
  revokedAt: number | null;
}

/**
 * Who added a standing grant kept in a workspace file and when: a sandbox
 * egress domain, a sandbox package, or an /operator grant. `subject` names the
 * entry, such as `api.github.com`, `apt:ffmpeg` or the operator target.
 */
export interface StandingGrantRecord {
  grantedAt: number;
  grantedBy: PrincipalRef;
  kind: 'egress' | 'operator' | 'package';
  /** `null` for a global grant. */
  scope: ChatRef | null;
  subject: string;
}

/** One allowlist change of a chat, from `/allowlist` or the admin console. */
export interface AllowlistChange extends ChatRef {
  added: boolean;
  at: number;
  by: PrincipalRef;
  /** Pending approvals of the chat that a removal cancelled. */
  cancelledApprovals: number;
  source: 'chat' | 'console';
}

/** A person who sent messages in a chat. */
export interface ChatMember {
  display: string | null;
  lastSeen: number | null;
  messages: number;
  userId: string;
}

export interface GrantQuery extends ChatRef {
  action: string;
  grantedBy: string;
  requester: string;
  resource: ResourceRef;
}

/**
 * A span attribute value. Lists and objects hold structured records, such as
 * the parts and formatting of a sent message.
 */
export type TraceValue =
  | boolean
  | number
  | string
  | null
  | readonly TraceValue[]
  | { readonly [key: string]: TraceValue };

export interface TraceSpan {
  attrs: Record<string, TraceValue>;
  durationMs: number;
  endedAt: number;
  name: string;
  startedAt: number;
  status: 'ok' | 'error';
}

export const taskTraceLimit = 2000;

/**
 * The built-in adapter whose conversations are ticket work chats; the chat ID
 * is the ticket number. Configured IDs cannot contain `~`, so no platform
 * entry can collide with it.
 */
export const workAdapterId = '~work';

/**
 * Whether a chat, or a message, task or other record in one, belongs to a
 * ticket work chat rather than a platform conversation.
 */
export function isWorkChat({ adapterId }: Pick<ChatRef, 'adapterId'>) {
  return adapterId === workAdapterId;
}

/** A message in a platform conversation, as referenced from a ticket work chat. */
export interface OriginRef extends ChatRef {
  messageId: string;
}

/**
 * The platform message behind a work chat mirror ID, which URI-encodes the
 * adapter, chat and message IDs as three `/`-separated parts.
 */
export function parseMirrorId(id: string): OriginRef | undefined {
  const parts = id.split('/');
  if (parts.length !== 3 || parts.some((part) => !part)) return;
  try {
    const [adapterId, chatId, messageId] = parts.map(decodeURIComponent) as [
      string,
      string,
      string,
    ];
    if (isWorkChat({ adapterId })) return;
    return { adapterId, chatId, messageId };
  } catch {
    // A malformed escape is not one of our IDs; it is not an error to record.
    return;
  }
}

export type NewMessage = Omit<
  MessageRecord,
  'seq' | 'deleted' | 'migratedFromChatId' | 'recordedAt'
> &
  Partial<Pick<MessageRecord, 'migratedFromChatId'>>;
export type InboundRecord = NewMessage & {
  direction: 'inbound';
  userId: string;
};

export type ScheduleTrigger =
  | { at: number; kind: 'once' }
  | {
      expr: string;
      /** First occurrence selected when the scheduler saved this trigger. */
      firstDueAt?: number;
      from?: number;
      kind: 'cron';
      until?: number;
    }
  | { at: number; kind: 'interval'; minutes: number; until?: number }
  | {
      condition: ScheduleCondition;
      /** The latest time the condition held, kept while its wake-up runs and after it. */
      fired?: ScheduleConditionFiring;
      kind: 'condition';
    };

/**
 * An event the gateway knows about that wakes the chat. `startup`,
 * `job_ended` and `job_question` fire once; `job_no_progress`,
 * `job_stalled` and `job_quota_resumed` fire on each occurrence until the
 * job ends.
 */
export type ScheduleCondition =
  | { event: 'startup' }
  | {
      event: 'job_ended' | 'job_question' | 'job_quota_resumed' | 'job_stalled';
      jobId: string;
    }
  | {
      event: 'job_no_progress';
      jobId: string;
      /** Minutes without new output from the lead or its subagents. */
      minutes: number;
    };

/** One time a schedule's condition held, with the job's facts for a job condition. */
export interface ScheduleConditionFiring {
  at: number;
  /** The job's status when the condition held. */
  jobStatus?: string;
  /** Unique per occurrence, such as a stall, so one occurrence wakes once. */
  key: string;
  /** When the job last reported progress, or null when it has not. */
  lastProgressAt?: number | null;
}

/** `linkPreview: false` turns off link previews in what the schedule sends; absent keeps the platform default. */
export type ScheduleAction =
  | {
      kind: 'message';
      linkPreview?: false;
      mentions?: ReminderMention[];
      text: string;
    }
  | { kind: 'agent'; linkPreview?: false; model?: string; prompt: string }
  | {
      code: string;
      interpreter: ScriptInterpreter;
      kind: 'script';
      linkPreview?: false;
    };

/** Programs a script schedule runs its code with, as `<interpreter> -c <code>`. */
export const scriptInterpreters = ['bash', 'sh', 'python3'] as const;
export type ScriptInterpreter = (typeof scriptInterpreters)[number];

/**
 * What one run of a script schedule did. `failures` counts this and the
 * consecutive failed runs before it (0 after a success); `notified` is true
 * once the failure notice of the current streak went out.
 */
export interface ScheduleScriptOutcome {
  exitCode: number | null;
  failures: number;
  /**
   * Which notice this run sent or held back: `pending` before the failure
   * threshold, `failure` and `recovery` when one went out, `notified` when
   * the streak was already reported.
   */
  notice?: 'failure' | 'notified' | 'pending' | 'recovery';
  notified: boolean;
  /**
   * `sent` when its output went out; `empty` for no output; `exit` for a
   * non-zero exit; `timeout`; `error` when the sandbox could not run it;
   * `delivery-failed` or `delivery-unknown` when sending its output failed.
   */
  result:
    | 'delivery-failed'
    | 'delivery-unknown'
    | 'empty'
    | 'error'
    | 'exit'
    | 'sent'
    | 'timeout';
  /** The end of stderr, or the error, redacted. */
  stderr: string;
  /** The start of stdout, redacted. */
  stdout: string;
}

export interface ReminderMention {
  displayName?: string;
  ranges: TextRange[];
  userId: string;
}

export interface ScheduleAddress {
  chatId: string;
  threadId?: string;
}

export interface ScheduleRecord extends ChatRef {
  action: ScheduleAction;
  address: ScheduleAddress;
  createdBy: string;
  deliveryApprovedBy: string | null;
  failureReason?: string | null;
  id: string;
  mentions: string[];
  missed: 'latest' | 'skip';
  nextDueAt: number | null;
  operatorDeliveryApproval?: 'approved' | 'revoked' | null;
  operatorMutation?: {
    deliveryGrant?: string;
    editApprovedByOwner?: true;
    editedBy?: string;
    editGrant?: string;
    // The grant holder for a delegated edit whose action was later replaced.
    editGrantUserId?: string;
    resumedBy?: string;
    resumeGrant?: string;
  } | null;
  status: 'active' | 'paused' | 'cancelled' | 'done' | 'failed';
  target: ScheduleAddress;
  timezone: string;
  trigger: ScheduleTrigger;
}

export interface ScheduleChange {
  operatorApproval?: boolean;
  ownerReviewDestination?: boolean;
  previous?: ScheduleRecord;
  schedule: ScheduleRecord;
}

export interface ScheduleRun {
  dueAt: number;
  finishedAt: number | null;
  scheduleId: string;
  /** What a script schedule's run did; absent for other actions. */
  script?: ScheduleScriptOutcome;
  startedAt: number;
  status:
    | 'claimed'
    | 'sent'
    | 'completed'
    | 'failed'
    | 'delivery-unknown'
    | 'skipped';
}

/**
 * A chat's settings, saved in `.config/settings.json` and mirrored here. The
 * shape follows `tsugimori.json`: `agent` holds the chat's agent defaults and
 * `tasks` overrides the workspace `tasks` settings.
 */
export interface WorkspaceSettings {
  agent?: { fast?: boolean; id?: string; model?: string; thinking?: string };
  tasks?: { progress?: { keep?: 'delete' | 'keep' } };
}

export interface RemovalTarget {
  category: 'agent' | 'platform';
  id: string;
}

export interface RemovalRows {
  chats: string[];
  counts: Record<string, number>;
  routes: ChatRef[];
  schedules: string[];
  tasks: string[];
  workspaceSettings: ChatRef[];
}

/** Which stored messages of one conversation `/forgot` selects. */
export type ForgetQuery =
  | {
      /** Also follow the reply chain above the target. */
      chain: boolean;
      kind: 'reply';
      messageId: string;
      migratedFromChatId: string;
    }
  /** Messages after the latest session start and before `beforeSeq`. */
  | { beforeSeq: number; kind: 'session' }
  /** Every message before `beforeSeq`. */
  | { beforeSeq: number; kind: 'all' };

export type ForgetMessage = Pick<
  MessageRecord,
  | 'direction'
  | 'messageId'
  | 'migratedFromChatId'
  | 'recordedAt'
  | 'seq'
  | 'ticketId'
  | 'userId'
>;

export interface ForgetOptions {
  /** Drop the summary and every summary version instead of repairing them. */
  dropSummary: boolean;
  /**
   * Rewrites one ticket evidence artifact without the entries whose IDs are
   * listed. Returns `null` to delete the artifact version, or `undefined` when
   * it holds none of them.
   */
  evidence(
    artifact: Pick<TicketArtifact, 'body' | 'title'>,
  ): Pick<TicketArtifact, 'body' | 'title'> | null | undefined;
  /** Evidence entry IDs to search for. */
  evidenceIds: readonly string[];
}

/** Deleted row counts per table. */
export type ForgetCounts = Record<string, number>;

export interface StoredPreview extends ChatRef {
  closedAt: number | null;
  closedReason: PreviewCloseReason | null;
  createdAt: number;
  expiresAt: number;
  id: string;
  openedBy: string;
  port: number;
  provider: string;
  url: string;
}

export interface ToolCallRecord extends AdminToolCall {
  approvalId: string | null;
  taskId: string;
}

export interface ActiveTaskRefs extends ChatRef {
  refs: Pick<TaskRefs, 'order' | 'summary' | 'workspace'>;
  taskId: string;
}

export interface IndexedSticker {
  description: string;
  emoji: string | null;
  fileId: string;
  format: 'animated' | 'static' | 'video';
  uniqueId: string;
}

export interface StickerDescription {
  createdAt: number;
  description: string;
  emoji?: string;
  keywords?: string[];
  model: string;
  platformKind: string;
  stickerId: string;
}

export interface StickerSetStatus {
  blocked: boolean;
  count: number;
  name: string;
}

export interface Store {
  /** Unfinished runner jobs, oldest first, optionally of one runner. */
  activeRunnerJobs(runnerId?: string): JobRecord[];
  /**
   * Adds chats to a deployment approval's watchers, once per chat and thread.
   * Returns false when the approval is missing or not a deployment.
   */
  addDeploymentWatchers(
    id: string,
    watchers: readonly UpdateWatcher[],
  ): boolean;
  /** Inserts the event unless `(jobId, seq)` is already stored. */
  addJobEvent(event: JobEvent): boolean;
  /** Returns false when the name is taken. */
  addProject(project: ProjectRecord): boolean;
  addTicketArtifact(
    artifact: Omit<TicketArtifact, 'version'>,
  ): TicketArtifact | undefined;
  addTicketEvent(
    event: Omit<TicketEvent, 'deliveredTo' | 'seq'>,
  ): TicketEvent | undefined;
  addTicketQuestions(
    ticketId: number,
    questions: readonly Pick<
      TicketQuestion,
      'category' | 'checked' | 'options' | 'proposal' | 'text'
    >[],
    createdAt: number,
  ): TicketQuestion[];
  addTicketRelation(relation: TicketRelation): boolean;
  adminAgentActivity(
    agentId: string,
    since: number,
    now: number,
  ): {
    active: number;
    failedToday: number;
    lastActivity: number | null;
    recent: readonly TaskRecord[];
    tasksToday: number;
  };
  adminChatActivity(
    ref: ChatRef,
    now: number,
  ): {
    activeTasks: AdminChat['activeTasks'];
    lastTask: TaskRecord | undefined;
    latestSeq: number;
    messageCount: number;
    messageTime: number | null;
    pendingApprovals: number;
    preview: { sender: string | null; text: string } | null;
    threadId: string | null;
  };
  /**
   * The chat's current approvals, then its `recent` latest decided, expired
   * or withdrawn ones, newest first.
   */
  adminChatApprovals(
    ref: ChatRef,
    now: number,
    recent?: number,
  ): readonly ApprovalRecord[];
  /** People who sent messages in the chat, the most recent first. */
  adminChatMembers(ref: ChatRef): readonly ChatMember[];
  /** Active and paused schedules, then the latest `ended` that ended. */
  adminChatSchedules(ref: ChatRef, ended?: number): readonly ScheduleRecord[];
  /** The number of tasks of a chat. */
  adminChatTaskCount(ref: ChatRef): number;
  adminChatTasks(
    ref: ChatRef,
    page: {
      before?: number;
      oldestSeq?: number;
      oldestTime?: number | null;
    },
  ): (TaskRecord & { sourceSeq: number | null })[];
  adminLastScheduleRun(id: string): number | null;
  /** When each schedule's latest approved delivery approval was decided. */
  adminScheduleApprovals(ids: readonly string[]): ReadonlyMap<string, number>;
  /** A script schedule's latest runs with their outcome, newest first. */
  adminScheduleScriptRuns(
    id: string,
    limit: number,
  ): (ScheduleRun & { script: ScheduleScriptOutcome })[];
  adminTaskCounts(
    since: number,
    now: number,
  ): {
    failedToday: number;
    pendingApprovals: number;
    /** Tasks created in the range that completed without a reply. */
    silentToday: number;
    tasksToday: number;
  };
  adminTasks(
    filter: AdminTaskFilter,
    platforms: ReadonlyMap<string, string>,
  ): readonly AdminTaskSummary[];
  /** Tasks in all chats that are queued or running. */
  adminTaskStates(): { queued: number; running: number };
  adminToolCall(taskId: string, seq: number): ToolCallRecord | undefined;
  appendTaskEvents(
    taskId: string,
    events: readonly TaskEvent[],
    replaceAfterSeq?: number,
  ): void;
  approvalStatus(
    ref: ChatRef,
    now: number,
    includeRecent?: boolean,
    chatOnly?: boolean,
  ): {
    chat: number;
    latest?: Pick<ApprovalRecord, 'failureReason' | 'status'>;
    nextExpiry: number | null;
    total: number;
  };
  autoUpdateEnabled(): boolean;
  backup(path: string): void;
  beginSummary(ref: ChatRef): ChatSummary;
  cancelApproval(id: string, now: number): boolean;
  cancelChatApprovals(
    ref: ChatRef,
    now: number,
    sourceMessageId?: string,
    sourceChatId?: string,
    /** The person who withdrew them, such as by removing the chat from the allowlist. */
    withdrawnBy?: { userId: string; via: ApprovalDecidedVia },
  ): string[];
  /**
   * Tickets with messages in this conversation, opened in it, or with it as
   * their home, most recently updated first. `openedIn` keeps only
   * chat-visible tickets opened in that conversation and tickets whose home
   * it is.
   */
  chatTickets(
    ref: ChatRef,
    statuses: readonly TicketStatus[],
    limit: number,
    openedIn?: ChatRef,
  ): TicketRecord[];
  /** Arguments and results of one tool's recorded calls in a conversation's tasks. */
  chatToolCalls(
    ref: ChatRef,
    name: string,
  ): Pick<ToolCallRecord, 'args' | 'result'>[];

  claimPairing(principal: PrincipalRef, digest: string, now: number): boolean;
  /**
   * Claims a due run and advances the schedule to `nextDueAt`. A schedule
   * without a next run is done unless `keepActive`, as for a condition that
   * fires on each occurrence.
   */
  claimScheduleRun(
    schedule: ScheduleRecord,
    run: ScheduleRun,
    nextDueAt: number | null,
    failureReason?: string,
    keepActive?: boolean,
  ): boolean;
  claimSetupRun(
    run: SetupRun,
    now: number,
    sameActor?: boolean,
  ): SetupRun | undefined;
  clearAgentSessions(agentId: string): void;
  clearSession(ref: ChatRef, incognitoId?: number | null): void;
  clearUnavailableCommandScopes(ref: CommandScopeChat): void;
  close(): void;
  closePreview(
    id: string,
    closedAt: number,
    closedReason: PreviewCloseReason,
  ): void;
  closePreviewsOnRestart(now: number): StoredPreview[];
  /** Active schedules whose condition is the given event, for one job when `jobId` is set. */
  conditionSchedules(
    event: ScheduleCondition['event'],
    jobId?: string,
  ): ScheduleRecord[];
  consumeGrant(
    query: GrantQuery,
    now: number,
    matches: (scope: StoredGrant['scope'], resource: ResourceRef) => boolean,
  ): boolean;
  contextBlob(sha256: string): string | undefined;
  contextMessage(
    ref: ChatRef,
    seq: number,
    revision?: number,
  ):
    | Pick<
        MessageRecord,
        | 'albumId'
        | 'displayName'
        | 'messageId'
        | 'metadata'
        | 'migratedFromChatId'
        | 'recordedAt'
        | 'replyTo'
        | 'text'
        | 'userId'
      >
    | undefined;
  countPendingApprovals(now: number): number;
  countStickerDescriptions(): number;
  createApproval(approval: ApprovalRecord): void;
  /**
   * Inserts a job unless a limit is reached. Exec jobs count running jobs of
   * the chat and the gateway; runner jobs count unfinished runner jobs of the
   * gateway against `total`.
   */
  createJob(
    job: JobRecord,
    limits: { chat: number; total: number },
  ): 'chat' | 'created' | 'total';
  createSchedule(schedule: ScheduleRecord, limit: number): boolean;
  createTask(task: TaskRecord): void;
  createTicket(ticket: Omit<TicketRecord, 'id'>): TicketRecord;
  createToolCall(call: Omit<ToolCallRecord, 'seq'>): number | undefined;
  /** Whether a one-time data conversion outside the database already ran. */
  dataMigrationApplied(name: string): boolean;
  /**
   * What the data conversions that ran when this store opened report, such
   * as records they kept as they were; empty when none ran or reported.
   */
  dataMigrationNotes(): readonly {
    detail: Record<string, number>;
    name: string;
  }[];
  decideApproval(
    id: string,
    decision: {
      decidedAt: number;
      decidedBy: string;
      decidedVia?: ApprovalDecidedVia;
      failureReason?: string;
      status: 'approved' | 'denied';
    },
    grant?: StoredGrant,
    scheduleLimit?: number,
    scheduleAuthority?: 'owner' | { operatorGrant: string },
  ): { scheduleApplied?: boolean } | undefined;
  /**
   * Deletes the resumable agent sessions of the chats that match and returns
   * those chats, so their next turn starts a new session.
   */
  deleteAgentSessions(matches: (chat: ChatRef) => boolean): ChatRef[];
  deleteInstanceData(
    target: RemovalTarget,
    fileRoutes: readonly ChatRef[],
    now: number,
  ): Record<string, number>;
  deletePairingCode(adapterId: string): void;
  deleteRunner(id: string): boolean;
  /** Removes a question that was never delivered. */
  deleteTicketQuestion(ticketId: number, n: number): void;
  /** The recent task in this chat that delivered the message, if any. */
  deliveringTask(ref: ChatRef, messageId: string): TaskRecord | undefined;
  /**
   * `deliveringTask` for many messages in one query: each message ID mapped to
   * the recent task in this chat whose `delivery` event carries it.
   */
  deliveringTasks(
    ref: ChatRef,
    messageIds: readonly string[],
  ): Map<string, TaskRecord>;
  /** Gives ticket events that no turn has taken yet to the turn `to`. */
  deliverTicketEvents(seqs: readonly number[], to: string): void;
  deliveryAddress(
    ref: ChatRef,
  ):
    | (ScheduleAddress & { kind: ChatRecord['kind']; userId: string })
    | undefined;
  deploymentBusy(now: number): boolean;
  deploymentDatabase(): string;
  deploymentSchemaMatches(): boolean;
  dueSchedules(now: number, adapterIds: readonly string[]): ScheduleRecord[];
  /** Creates the chat row when missing and sets its allowlist state. */
  ensureChat(
    chat: ChatRef & Pick<ChatRecord, 'kind' | 'title'>,
    allowlisted: boolean,
  ): void;
  expireApprovals(now: number, adapterIds: readonly string[]): ApprovalRecord[];
  expirePendingApprovals(
    action: string,
    now: number,
    id?: string,
  ): ApprovalRecord[];
  findApprovalByPrompt(
    ref: ChatRef,
    promptMessageId: string,
  ): ApprovalRecord | undefined;
  findDeploymentApproval(
    action: string,
    revision: string,
  ): ApprovalRecord | undefined;
  /** Records a final status for an unfinished job. Returns the job only when it was unfinished. */
  finishJob(
    id: string,
    result: Pick<JobRecord, 'endedAt' | 'exitCode' | 'output' | 'status'>,
  ): JobRecord | undefined;
  finishScheduleRun(run: ScheduleRun): void;
  /**
   * Deletes stored messages of one conversation with their raw data, edits
   * and trigger decisions, the tasks they started with those tasks' tool
   * calls, records, events, approvals and trace spans, and their ticket
   * evidence entries. The summary that covers them is repaired, or dropped
   * with `dropSummary`. Runs in one transaction.
   */
  forgetMessages(
    ref: ChatRef,
    seqs: readonly number[],
    options: ForgetOptions,
  ): ForgetCounts;
  forgetQuotes(
    ref: ChatRef,
    messageIds: readonly string[],
    prefix?: string,
  ): { counts: ForgetCounts; messageIds: string[] };
  /** Stored messages `/forgot` selects, oldest first. */
  forgetSelection(ref: ChatRef, query: ForgetQuery): ForgetMessage[];
  /**
   * Removes quoted copies of the given messages from the other stored
   * messages of one conversation: the quoted text, quote, sender and
   * attachments in reply metadata, including earlier edits, and the raw
   * platform data, which can repeat the quoted message. Only the quoted
   * message ID stays. `prefix` limits the change to messages whose IDs start
   * with it, such as one chat's mirrors in a work chat. The summary through
   * the first changed message is repaired as in `forgetMessages`. Runs in one
   * transaction and returns the changed messages' IDs and row counts.
   */
  /**
   * Deletes the `outbound.send` and `outbound.edit` spans that recorded the
   * given bot messages of one conversation, as `forgetMessages` does. Returns
   * the number of deleted spans.
   */
  forgetSentSpans(
    ref: ChatRef,
    sent: readonly { messageId: string; migratedFromChatId: string | null }[],
  ): number;
  getApproval(id: string): ApprovalRecord | undefined;
  getChat(ref: ChatRef): ChatRecord | undefined;
  /** Resolve a username only when chat history associates it with one user. */
  getChatUserIdByUsername(ref: ChatRef, username: string): string | undefined;
  getCursor(adapterId: string, stream: string): AdapterCursor | undefined;
  getIndexedSticker(
    name: string,
    uniqueId: string,
  ): Pick<IndexedSticker, 'description' | 'emoji'> | undefined;
  /** Unfiltered lookup for administration and message bookkeeping. */
  getJob(id: string): JobRecord | undefined;
  getMessage(
    ref: ChatRef,
    messageId: string,
    migratedFromChatId?: string,
    includeRaw?: boolean,
  ): MessageRecord | undefined;
  getOwner(adapterId: string): string | undefined;
  getProject(name: string): ProjectRecord | undefined;
  /**
   * The message a reply names, without its raw data: a stored message, or
   * else a bot notice as an outbound message whose metadata has `botNotice`.
   * One query reads both.
   */
  getReplyTarget(
    ref: ChatRef,
    messageId: string,
    migratedFromChatId?: string,
  ): MessageRecord | undefined;
  getRunner(id: string): RunnerRecord | undefined;
  getSchedule(id: string): ScheduleRecord | undefined;
  /** Look up the active session, optionally restricted to its original model. */
  getSession(
    ref: ChatRef,
    agentId: string,
    model?: string,
  ): AgentSession | undefined;
  getSetupRun(id: string): SetupRun | undefined;
  getStickerDescription(
    platformKind: string,
    stickerId: string,
  ): StickerDescription | undefined;
  getStickerDescriptions(
    name: string,
  ): { description: string; uniqueId: string }[];
  getSummary(ref: ChatRef): ChatSummary | undefined;
  getSummaryStatus(
    ref: ChatRef,
  ): { messages: number; updatedAt: number | null } | undefined;
  getSummaryVersion(ref: ChatRef, revision: number): string | undefined;
  getTask(id: string): TaskRecord | undefined;
  getTaskEvents(taskId: string): readonly TaskEvent[];
  /** `pruned` is true once record retention removed the input, output, events and tool details. */
  getTaskExecution(
    taskId: string,
  ): (TaskExecution & { pruned: boolean }) | undefined;
  getTicket(id: number): TicketRecord | undefined;
  getUser(ref: PrincipalRef): UserRecord | undefined;
  getUserDisplay(ref: PrincipalRef): string | undefined;
  getWorkspaceSettings(ref: ChatRef): WorkspaceSettings | undefined;
  hasChatSender(ref: ChatRef, userId: string): boolean;
  hasStickerSet(name: string, botId: string): boolean;
  historyMessages(ref: ChatRef, query: HistoryQuery): HistoryMessage[];
  initializeMemoryCursor(ref: ChatRef): void;
  /** Starts the reply review cursor at the chat's newest message when it has none. */
  initializeReviewCursor(ref: ChatRef): void;
  insertGrant(grant: StoredGrant): void;
  inspectInstanceData(
    target: RemovalTarget,
    fileRoutes: readonly ChatRef[],
  ): RemovalRows;
  instanceSetupRuns(target: RemovalTarget): SetupRun[];
  /** Marks every running in-process job interrupted and returns them. Runner jobs keep running elsewhere. */
  interruptJobs(now: number, output: string): JobRecord[];
  interruptScheduleRuns(now: number): void;
  interruptTasks(now: number): void;
  isSetupSecret(
    ref: ChatRef,
    messageId: string,
    migratedFromChatId?: string,
  ): boolean;
  isStickerSetBlocked(name: string): boolean;
  /** The latest events of one job, oldest first. */
  jobEvents(
    jobId: string,
    options?: { kinds?: readonly JobEvent['kind'][]; limit?: number },
  ): JobEvent[];
  /** Runner jobs in all chats that are waiting to start or running. */
  /** The latest console re-trigger of a stored message. */
  lastManualTrigger(
    seq: number,
  ): { at: number; taskId: string | null } | undefined;
  /** The outcome of a script schedule's latest finished run before `dueAt`. */
  lastScriptOutcome(
    scheduleId: string,
    dueAt: number,
  ): ScheduleScriptOutcome | undefined;
  latestSessionSpan(
    scope: string,
    metric: SessionMetric,
  ): TraceSpan | undefined;
  linkApproval(
    id: string,
    promptMessageId: string,
    format?: ApprovalPromptFormat,
  ): void;
  /** Platform chats that were not migrated, most recently active first; ticket work chats are left out. */
  listAdminOverviewChats(): ChatRecord[];
  listAdminSchedules(): ScheduleRecord[];
  /** The latest record of each standing grant in the scopes; `null` is global. */
  /** A chat's allowlist changes, newest first. */
  listAllowlistChanges(chat: ChatRef, limit: number): AllowlistChange[];
  listApprovals(now?: number, recentLimit?: number): ApprovalRecord[];
  listChatMessages(
    ref: ChatRef,
    before?: number,
  ): (Omit<MessageRecord, 'raw'> & {
    displayName: string | null;
    /** The bot system message this message replies to, which the history does not hold. */
    replySystemMessage?: ReplySystemMessage & { text?: string };
  })[];
  /** Every chat, including ticket work chats. */
  listChats(): ChatRecord[];
  listChatTasks(ref: ChatRef): TaskRecord[];
  listGrants(): StoredGrant[];
  /**
   * Newest first. `linked` adds the jobs on the other side of a ticket: in a
   * ticket work chat, the jobs for its ticket started in the ticket's origin
   * chat; in a platform chat, the jobs of the work chats of the tickets that
   * opened there.
   */
  listJobs(ref: ChatRef, limit: number, linked?: boolean): JobRecord[];
  listMigratedApprovalPrompts(adapterId: string, now: number): ApprovalRecord[];
  listOperatorSchedules(ref?: ChatRef): ScheduleRecord[];
  listPendingApprovals(ref: ChatRef): ApprovalRecord[];
  /** Platform chats, including migrated ones, without ticket work chats. */
  listPlatformChats(): ChatRecord[];
  listPreviews(adapterId?: string): StoredPreview[];
  /** Registered projects by name. */
  listProjects(): ProjectRecord[];
  listPromptHistory(runsPerChat: number): {
    runs: PromptRunRecord[];
    sessions: PromptSessionRecord[];
  };
  /** Runner jobs, newest first. */
  listRunnerJobs(limit: number): JobRecord[];
  listRunners(): RunnerRecord[];
  listSchedules(ref: ChatRef): ScheduleRecord[];
  /**
   * Answered turns whose triggering message arrived at or after `since`,
   * oldest first, with every trace span of those tasks.
   */
  listSpeedTurns(since: number): {
    spans: TraceSpan[];
    turns: SpeedTurnRecord[];
  };
  listStandingGrantRecords(
    scopes: readonly (ChatRef | null)[],
  ): StandingGrantRecord[];
  listStickerSets(): StickerSetStatus[];
  listTicketJobs(ticketId: number, running?: boolean): JobRecord[];
  /** Most recently updated first. */
  listTickets(filter: TicketFilter): TicketRecord[];
  listUnavailableCommandScopes(
    ref: Omit<CommandScopeChat, 'chatId'>,
  ): { chatId: string; scope: string }[];
  /** Whether the login expiry reminder for this target, expiry and threshold was sent. */
  loginExpiryNoticeSent(
    target: string,
    expiresAt: number,
    threshold: string,
  ): boolean;
  markCommandScopeUnavailable(ref: CommandScopeChat, scope: string): void;
  markDeleted(
    ref: ChatRef,
    messageId: string,
    migratedFromChatId?: string,
  ): void;
  /** Records that a deployment approval's final result arrived. */
  markDeploymentReported(id: string, at: number): void;
  markJobNotified(id: string, at: number): boolean;
  markSetupSecret(ref: ChatRef, messageId: string): void;
  memoryMessages(
    ref: ChatRef,
    afterSeq: number,
    limit: number,
    throughSeq?: number,
  ): MemoryMessage[];
  /** The chat's latest background consolidation passes over message batches. */
  memoryRuns(
    ref: ChatRef,
  ): Pick<TaskRecord, 'createdAt' | 'finishedAt' | 'memoryBatch' | 'status'>[];
  /** Moves messages, artifacts and questions of one ticket into another. */
  mergeTickets(
    from: number,
    into: number,
  ): { artifacts: number; messages: number; questions: number };
  messageAlbum(
    ref: ChatRef,
    albumId: string,
    migratedFromChatId: string,
    incognitoThreadId?: number,
  ): AlbumMessage[];
  /** Unfiltered lookup by sequence for ticket bookkeeping. */
  messageBySeq(seq: number): MessageRecord | undefined;
  messageRaw(ref: ChatRef, seq: number): unknown;
  /** Unknown targets can use platform-supplied reply data only outside incognito. */
  messageVisible(
    ref: ChatRef,
    messageId: string,
    migratedFromChatId: string,
    incognitoThreadId?: number,
  ): boolean;
  migrateChat(ref: ChatRef, newChatId: string, title?: string): boolean;
  /** Moves a stored message row to another conversation of the same adapter. */
  moveMessage(seq: number, chatId: string): boolean;
  /** The lowest gateway event number of a job minus one (gateway events are negative). */
  /** When the chat's newest message, in either direction, was recorded. */
  newestMessageAt(ref: ChatRef): number | undefined;
  nextGatewayJobSeq(jobId: string): number;
  openPreview(preview: StoredPreview): void;
  /**
   * The chat's bot messages after `afterSeq`, oldest first, at most `limit`,
   * deleted ones included and flagged; incognito messages are left out.
   */
  outboundAfter(
    ref: ChatRef,
    afterSeq: number,
    limit: number,
  ): {
    deleted: boolean;
    messageId: string;
    migratedFromChatId: string | null;
    recordedAt: number | null;
    seq: number;
    text: string;
  }[];
  pruneRecords(
    maxBytes: number,
    active?: readonly ActiveTaskRefs[],
  ): { bytes: number; tasks: number };
  /** A source sequence restricts the lookup to a resolved reply shown to the agent. */
  quotedAttachmentMessage(
    ref: ChatRef,
    messageId: string,
    migratedFromChatId: string,
    sourceSeq?: number,
    incognitoThreadId?: number,
  ): MessageRecord | undefined;
  recentChats(adapterId: string, sinceMs: number, limit: number): string[];
  /** The `cli-additions` events of the chat's tasks created before `before`, newest first. */
  recentCliAdditions(
    ref: ChatRef,
    before: number,
    limit: number,
  ): { data: CliAdditionsRecord; taskId: string }[];
  recentMessages(
    ref: ChatRef,
    options: {
      afterSeq?: number;
      afterSummarySeq?: number;
      includeRaw?: boolean;
      incognitoThreadId?: number;
      limit?: number;
      skipSeq?: readonly number[];
      /** Keep only work chat mirrors with this prefix, and messages that are not mirrors. */
      sourcePrefix?: string;
      throughSeq: number;
    },
  ): MessageRecord[];
  recordAllowlistChange(change: AllowlistChange): void;
  /** Records or updates a bot notice; a kind without kept text stores none. */
  recordBotNotice(notice: BotNotice): void;
  /** Record that a one-time data conversion outside the database finished. */
  recordDataMigration(name: string, at: number): void;
  recordInbound(
    chat: ChatRef & Pick<ChatRecord, 'kind' | 'title'>,
    user: Omit<UserRecord, 'username'> & Partial<Pick<UserRecord, 'username'>>,
    message: InboundRecord,
    edited?: boolean,
  ): MessageRecord | undefined;
  /**
   * Records a sent login expiry reminder and forgets the target's reminders
   * for any other expiry, which a new login replaced.
   */
  recordLoginExpiryNotice(notice: {
    expiresAt: number;
    sentAt: number;
    target: string;
    threshold: string;
  }): void;
  recordOutbound(message: NewMessage, taskId?: string): number | undefined;
  recordStandingGrant(record: StandingGrantRecord): void;
  recordUsage(): { bytes: number; oldestFullTaskAt?: number };
  recordUser(
    user: Omit<UserRecord, 'username'> & Partial<Pick<UserRecord, 'username'>>,
  ): void;
  releaseRemoval(id: string, lease: string): void;
  removeProject(name: string): boolean;
  /** Forgets who added a standing grant once the grant is removed. */
  removeStandingGrantRecords(
    kind: StandingGrantRecord['kind'],
    scope: ChatRef | null,
    subject: string,
  ): void;
  /**
   * Rewrite platform instance IDs in every table in one transaction. Message
   * text, raw payloads, summaries, and task records keep their original
   * content. Returns the changed row count per table.
   */
  renameAdapters(renames: ReadonlyMap<string, string>): Record<string, number>;
  /**
   * Rewrite agent IDs in every table in one transaction: agent ID columns,
   * `agentId` values in stored JSON, and agent setup runs. Returns the
   * changed row count per table.
   */
  renameAgents(renames: ReadonlyMap<string, string>): Record<string, number>;
  /** Whether an explicit reply can expose this known target. */
  replyTargetVisible(
    ref: ChatRef,
    messageId: string,
    migratedFromChatId: string,
  ): boolean;
  /**
   * Tickets, of any status, that hold an inbound message of this user in this
   * conversation, most recently updated first.
   */
  reportedTickets(ref: ChatRef, userId: string, limit: number): TicketRecord[];
  resolveChat(ref: ChatRef): ChatRef;
  /** The chat's newest reply review tasks, newest first, at most 12. */
  reviewRuns(
    ref: ChatRef,
  ): Pick<TaskRecord, 'createdAt' | 'finishedAt' | 'status'>[];
  /**
   * Every agent usage record of reply review runs since `since` (epoch ms),
   * oldest first, from the `agent.usage` spans with purpose `review`.
   */
  reviewUsage(since: number): {
    at: number;
    cachedInputTokens: number | null;
    cacheWriteTokens: number | null;
    costUsd: number | null;
    inputTokens: number | null;
    model: string | null;
    outputTokens: number | null;
  }[];
  /**
   * Replaces a stored message's text, keeping the previous text as an edit;
   * false when there is no such message or the text is unchanged.
   */
  reviseMessageText(seq: number, text: string): boolean;
  /**
   * Older messages entered a conversation: drop its stored session and the
   * summary that covers `seq`, so the next turn loads them from history.
   */
  rewindChat(ref: ChatRef, seq: number): void;
  runnerByPairingDigest(digest: string): RunnerRecord | undefined;
  runnerByTokenHash(tokenHash: string): RunnerRecord | undefined;
  /** Running background jobs started from tickets. */
  runningTicketJobs(): JobRecord[];
  saveContextBlob(sha256: string, content: string): void;
  saveCursor(adapterId: string, stream: string, cursor: AdapterCursor): void;
  savePairingCode(adapterId: string, digest: string, expiresAt: number): void;
  saveRunner(runner: RunnerRecord): void;
  saveSetupRun(run: SetupRun, lease: string): boolean;
  saveStickerDescription(sticker: StickerDescription): void;
  saveStickerSet(
    name: string,
    botId: string,
    source: ChatRef,
    stickers: readonly IndexedSticker[],
  ): boolean;
  saveSummary(summary: ChatSummary): boolean;
  /**
   * Saves the task's execution record, and its turn within the agent session
   * the record names: 1 for a new session, or one more than the latest
   * recorded turn of the session it resumed or forked.
   */
  saveTaskExecution(taskId: string, record: TaskExecution): void;
  saveTrigger(decision: TriggerDecision, messageSeq?: number): void;
  scheduleStatus(
    adapterId: string,
    target: ScheduleAddress,
    sourceChatId?: string,
  ): {
    count: number;
    failed?: Pick<ScheduleRecord, 'failureReason' | 'id'>;
    next?: Pick<
      ScheduleRecord,
      'action' | 'id' | 'nextDueAt' | 'timezone' | 'trigger'
    >;
  };
  searchStickers(
    botId: string,
    query: string,
    limit: number,
  ): { description: string; emoji?: string; fileId: string }[];
  sessionHistory(scope: string): SessionHistory;
  /** Sets the chat's own allowlist entry; `null` clears it, so a thread follows its parent chat again. */
  setAllowlisted(ref: ChatRef, allowlisted: boolean | null): void;
  setAutoUpdate(enabled: boolean): void;
  setChatRoute(
    ref: ChatRef,
    route: ChatRoute,
    invalidateSession?: boolean,
  ): void;
  setDevMode(ref: ChatRef, enabled: boolean): void;
  setMemoryCursor(ref: ChatRef, throughSeq: number): void;
  setMemoryEnabled(ref: ChatRef, enabled: boolean): void;
  setMemoryForget(ref: ChatRef, key: string, throughSeq: number): void;
  setMessageDeleted(seq: number, deleted: boolean): void;
  setMessageTicket(seq: number, ticketId: number | null): void;
  setParallelLimit(ref: ChatRef, limit: number | null): void;
  /**
   * Gives a schedule approval that is still pending summary parts in place of
   * its stored sentence; false when it is missing or already decided, whose
   * summary stays as it was shown.
   */
  setPendingScheduleSummary(id: string, parts: ScheduleSummaryParts): boolean;
  setProjectHead(name: string, head: string): void;
  /** Sets the seq of the last message reply review has covered. */
  setReviewCursor(ref: ChatRef, seq: number): void;
  /**
   * Sets how an ended schedule approval's sentence is worded. Whenever a
   * schedule approval is approved, denied, withdrawn or expired, its summary
   * is written once in these words, with absolute dates, and kept as is.
   */
  setScheduleSummaryWording(
    word: (parts: ScheduleSummaryParts, endedAt: number) => string,
  ): void;
  setSession(session: AgentSession): void;
  setStickerSetBlocked(name: string, blocked: boolean): void;
  setTicketPlan(ticketId: number, items: readonly TicketPlanItem[]): void;
  setTicketQuestionMessage(
    ticketId: number,
    n: number,
    messageRef: string,
  ): void;
  setTriggerMode(ref: ChatRef, mode: TriggerMode | null): void;
  setWorkspaceSettings(ref: ChatRef, settings: WorkspaceSettings): void;
  subscribeAdmin?(listener: (event: AdminEvent) => void): () => void;
  summaryMessages(
    ref: ChatRef,
    afterSeq: number,
    throughSeq: number,
    limit: number,
    offset?: number,
  ): MessageRecord[];
  taskAgentSpans(taskId: string): TraceSpan[];
  /** The tickets of the runner jobs a task started, without duplicates, ascending. */
  taskJobTickets(taskId: string): number[];
  /**
   * The spans of the runner jobs a task started, recorded under the task ID
   * `job:<jobId>`, such as their progress messages. Oldest first.
   */
  taskJobTrace(taskId: string): TraceSpan[];
  taskToolCalls(
    taskIds: readonly string[],
    details?: boolean | 'args',
  ): ToolCallRecord[];
  taskTrace(taskId: string): TraceSpan[];
  /** The task's turn within its agent session, when one was recorded. */
  taskTurn(taskId: string): number | undefined;
  /** All versions oldest first, or only the latest version of each kind. */
  ticketArtifacts(ticketId: number, latestOnly?: boolean): TicketArtifact[];
  /** Oldest first. */
  ticketEvents(query: {
    kind?: TicketEventKind;
    /** The newest events to return; every matching event when omitted. */
    limit?: number;
    /** Only events that no turn has taken yet, or that this turn took. */
    pendingFor?: string;
    since?: number;
    ticketId?: number;
  }): TicketEvent[];
  /** Ticket copies of one platform message in every work chat. */
  ticketMirrors(mirrorId: string): MessageRecord[];
  ticketPlan(ticketId: number): TicketPlanItem[];
  ticketQuestions(filter: {
    status?: TicketQuestionStatus;
    ticketId?: number;
  }): TicketQuestion[];
  /** Relations in either direction. */
  /** The questions listed in one questions message, by ticket and number. */
  ticketQuestionsByMessage(messageRef: string): TicketQuestion[];
  ticketRelations(ticketId: number): TicketRelation[];
  triggerForTask(task: TaskRecord): TriggerDecision | undefined;
  /** Each message's trigger decisions other than `duplicate`, oldest first. */
  triggerHistory(
    seqs: readonly number[],
  ): ReadonlyMap<number, readonly TriggerDecision[]>;
  /** Each message's newest trigger decision other than `duplicate`. */
  triggersForMessages(
    seqs: readonly number[],
  ): ReadonlyMap<number, TriggerDecision>;
  /** Final or `waiting_input` jobs whose wake-up has not been dispatched, oldest first. */
  unnotifiedJobs(): JobRecord[];
  /** Distinct `tickets.project` values that name no registered project. */
  unregisteredTicketProjects(): { ids: number[]; project: string }[];
  /** The latest approved deployment approval, when its final result has not arrived. */
  unreportedDeployment(action: string): ApprovalRecord | undefined;
  /**
   * Updates a job when its status is one of `from` (any status when omitted)
   * and returns the updated job.
   */
  updateJob(
    id: string,
    patch: Partial<Omit<JobRecord, 'id'>>,
    from?: readonly JobRecord['status'][],
  ): JobRecord | undefined;
  /** Sets a project's default delivery mode; false when it is not registered. */
  /** Changes the given settings; false when the project does not exist. */
  updateProject(
    name: string,
    changes: Partial<Pick<ProjectRecord, 'commitIdentity' | 'delivery'>>,
  ): boolean;
  updateSchedule(
    schedule: ScheduleRecord,
    expected: ScheduleRecord,
    limit: number,
  ): boolean;
  updateTask(
    id: string,
    patch: Partial<Omit<TaskRecord, keyof ChatRef | 'id' | 'sourceMessageId'>>,
  ): void;
  updateTicket(
    id: number,
    patch: Partial<
      Pick<
        TicketRecord,
        | 'closedAt'
        | 'homeAdapterId'
        | 'homeChatId'
        | 'kind'
        | 'mixed'
        | 'parentId'
        | 'project'
        | 'status'
        | 'title'
      >
    > & { updatedAt: number },
  ): TicketRecord | undefined;
  /**
   * Replaces the time and data of a ticket event that no turn has taken yet;
   * false when it is missing or already taken.
   */
  updateTicketEvent(
    seq: number,
    change: Pick<TicketEvent, 'at' | 'data'>,
  ): boolean;
  updateTicketQuestion(
    ticketId: number,
    n: number,
    patch: Pick<TicketQuestion, 'answer' | 'answerRef' | 'closedAt' | 'status'>,
  ): TicketQuestion | undefined;
  updateToolCall(
    seq: number,
    patch: Partial<
      Pick<
        ToolCallRecord,
        'approvalId' | 'args' | 'endedAt' | 'result' | 'status'
      >
    >,
  ): void;
  visibleReply(
    ref: ChatRef,
    reply: ReplyTarget,
    migratedFromChatId: string,
    incognitoThreadId?: number,
  ): ReplyTarget;
  writeTraceSpans(spans: readonly TraceSpan[]): void | Promise<void>;
}
