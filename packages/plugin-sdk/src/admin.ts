import type {
  AgentCliInfo,
  AgentFailureDetails,
  ChatRef,
  ContextBlock,
  RenderedContextBlock,
  ResourcePattern,
  ResourceRef,
} from './index.ts';
import type { PublicationStatus } from './ingress.ts';
import type { RenderedContextMessage, ReplySystemMessage } from './media.ts';
import type { CheckItem } from './setup.ts';
import type { WebhookStatus } from './webhooks.ts';

export type ToolCallStatus = 'ok' | 'error' | 'denied' | 'pending-approval';

export interface AdminToolCall {
  args: string | null;
  argsPreview?: string;
  callId: string | null;
  diff?: string;
  endedAt: number | null;
  name: string;
  result: string | null;
  seq: number;
  startedAt: number;
  status: ToolCallStatus | null;
}

export type AdminEvent =
  | (ChatRef & { direction: string; kind: 'message'; seq: number })
  | (ChatRef & {
      agentId: string | null;
      endedAt: number | null;
      id: string;
      kind: 'task';
      model: string | null;
      startedAt: number | null;
      status: string;
    })
  | {
      endedAt: number | null;
      kind: 'tool';
      name: string;
      seq: number;
      startedAt: number;
      status: ToolCallStatus | null;
      taskId: string;
    }
  | (ChatRef & { id: string; kind: 'approval'; status: string })
  | (ChatRef & { kind: 'summary'; throughSeq: number })
  | (ChatRef & { kind: 'chat' })
  | { id: string; kind: 'schedule'; lastRun: number | null; status: string }
  | { kind: 'reload' };

export interface AdminAgent {
  active: number;
  chats: number;
  /**
   * The CLI version the agent's next turn runs, with the configured version
   * and the reason when they differ; absent for an agent without a CLI.
   */
  cli?: AgentCliInfo;
  failedToday: number;
  /** Why the agent is unavailable, in the workspace locale. */
  failure?: string;
  id: string;
  implementation: string;
  isDefault: boolean;
  lastActivity: number | null;
  login: 'signed-in' | 'required' | 'unknown';
  model?: string;
  recent: readonly (ChatRef & {
    chatTitle: string;
    createdAt: number;
    durationMs: number | null;
    id: string;
    startedAt: number | null;
    status: string;
    threadId: string | null;
  })[];
  state: 'ready' | 'disabled' | 'error';
  tasksToday: number;
}

export interface AdminChat extends ChatRef {
  activeTasks: readonly { currentTool: string | null; id: string }[];
  allowlisted: boolean;
  kind: string;
  lastActivity: number | null;
  lastTaskStatus: string | null;
  latestSeq: number;
  messageCount: number;
  pendingApprovals: number;
  platform: string;
  preview?: { sender: string | null; text: string } | null;
  route: {
    agentId?: string;
    isDefault: boolean;
    model?: string;
    serviceTier?: string;
    thinking?: string;
  };
  summary: { throughSeq: number; updatedAt: number | null } | null;
  threadId: string | null;
  title: string | null;
  /** Group trigger mode: `always`, `off`, or absent for mention mode. */
  triggerMode?: 'always' | 'mention' | 'off' | null;
}

export interface AdminModelGap {
  endedAt: number;
  inputTokens?: number;
  nextToolSeq?: number;
  outputTokens?: number;
  startedAt: number;
}

export interface AdminAgentTiming {
  agentMs: number;
  modelGaps: readonly AdminModelGap[];
  modelMs: number;
  toolMs: number;
}

export interface AdminPromptComposition {
  historyChars: number;
  imageCount: number;
  instructionsChanged?: boolean;
  instructionsChars: number;
  instructionsHash: string;
  newChars: number;
  resumed: boolean;
  summaryChars: number;
  toolCount: number;
  toolsChanged?: boolean;
  toolsChars: number;
  toolsHash: string;
}

export interface AdminAgentRun {
  cachedInputTokens?: number;
  cacheWriteTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  prompt?: AdminPromptComposition;
  startedAt: number;
}

export interface AdminTask extends ChatRef {
  agentId: string | null;
  agentRuns?: readonly AdminAgentRun[];
  agentTiming?: AdminAgentTiming;
  cachedInputTokens?: number;
  cacheWriteTokens?: number;
  contextTokens?: number;
  createdAt: number;
  error?: string;
  finishedAt: number | null;
  id: string;
  inputTokens?: number;
  model: string | null;
  outputTokens?: number;
  purpose?: 'memory' | 'review' | null;
  silent?: boolean;
  sourceSeq?: number | null;
  startedAt: number | null;
  status: string;
  tools: readonly AdminToolCall[];
  /**
   * The task's turn within its agent session, from 1. Recorded when the task
   * ends; absent for ephemeral turns and for tasks recorded before turns were.
   */
  turn?: number;
}

export type TriggerReason =
  | 'dm-owner'
  | 'mention'
  | 'reply-to-bot'
  | 'always'
  | 'off'
  | 'command'
  | 'scheduled'
  /** The owner re-triggered a stored message from the admin console. */
  | 'manual'
  /** The owner sent a private command from the admin console as a chat member. */
  | 'console-member'
  | 'job'
  /** A deployment's result woke a chat that asked for the update. */
  | 'update'
  /** A condition wake-up the agent set held and woke its chat. */
  | 'condition'
  | 'not-addressed'
  | 'not-allowlisted'
  | 'addressed-to-other'
  /** A forward in a group: its text was written by another author and does not address the bot. */
  | 'forwarded'
  | 'deleted'
  | 'duplicate'
  /** The message would trigger, but the gateway is shutting down. */
  | 'stopping'
  /** The message would trigger, but its platform is being removed. */
  | 'platform-removing'
  /** The message would trigger, but its chat's agent route is being removed. */
  | 'route-removing';

export interface TriggerDecision extends ChatRef {
  at: number;
  messageId: string;
  /**
   * The owner started the turn from the console in a chat that is not
   * allowlisted, so the owner's authority, not the allowlist, admitted it.
   */
  ownerAuthorized?: boolean;
  reason: TriggerReason;
  taskId?: string | null;
  triggered: boolean;
}

export interface TaskAgent {
  agentId: string;
  kind: string;
  model: string;
  reasoning?: string;
  requestedModel: string;
  serviceTier?: string;
}

export type TaskContextRef =
  | {
      kind: 'system';
      name:
        | 'authorization'
        | 'guidelines'
        | 'memory'
        | 'private-guidelines'
        | 'reply-language-en'
        | 'reply-language-zh-TW'
        | 'schedule-style'
        | 'ticket-work'
        | 'tickets'
        | 'tickets-dev';
    }
  /** Platform guidance text, kept once in the context blob store. */
  | { kind: 'platform'; sha256: string }
  | { index: number; kind: 'rule' }
  | { kind: 'skills'; scope: 'chat' | 'workspace'; text: string }
  | { kind: 'summary' }
  | {
      kind: 'history';
      /** The message as the agent received it, with repeated reply targets shortened. */
      message?: RenderedContextMessage;
      revision?: number;
      seq: number;
      trust: ContextBlock['trust'];
    }
  | { index: number; kind: 'new' };

export interface TaskRefs {
  history: { fromSeq?: number; seqs?: number[]; throughSeq?: number };
  order: TaskContextRef[];
  session: {
    mode: 'ephemeral' | 'fork' | 'new' | 'resumed';
    previousSessionId?: string;
    reason?: string;
    /** A rerun resumed the session as it was at this checkpoint, before the task. */
    resumedAt?: string;
    sessionId?: string;
  };
  summary?: { chatId?: string; revision: number };
  tsugimori: { commit: string; dirty?: boolean };
  workspace?: {
    commit?: string;
    files: { blob?: true; path: string; sha256: string }[];
  };
}

/** Sandbox files that this task and a parallel task of the chat both changed. */
export interface FileOverlap {
  /** Number of files both tasks changed; `paths` lists the first ones. */
  count: number;
  otherTaskId: string;
  paths: string[];
}

export interface TaskOutcome {
  delivery?: {
    adapterId: string;
    parts: { error?: string; messageId?: string; ok: boolean }[];
  };
  error?: AgentFailureDetails & {
    code: string;
    /** Full redacted error with its cause chain and stack. */
    detail?: string;
    message: string;
    stage: 'queue' | 'context' | 'agent' | 'delivery' | 'record' | 'other';
  };
  /** Files a parallel task that ended earlier also changed while both ran. */
  fileOverlaps?: FileOverlap[];
  kind: 'delivered' | 'silent' | 'failed' | 'cancelled' | 'no-agent';
  /** The running task that took this task's message as a supplement, which ended this task. */
  mergedInto?: string;
  silentReason?: string;
}

export interface TaskTiming {
  agentMs: number;
  contextMs: number;
  deliveryMs: number;
  firstTokenMs?: number;
  queuedMs: number;
  toolsMs: number;
  totalMs: number;
}

export interface TaskSupplement {
  afterEventSeq: number;
  at: number;
  contextOnly?: true;
  messageId: string;
}

export interface BrowserEgressAudit {
  destination: string;
  flag: 'none' | 'yellow' | 'red';
  method: string;
  origin: string | null;
  responseBytes: number | null;
  route?: string;
  status: number | null;
}

export type TaskEvent = { at: number; seq: number } & (
  | { data: { text: string }; kind: 'text' | 'reasoning' }
  | {
      data: {
        intermediate?: true;
        messageId: string;
        metered?: true;
        text: string;
      };
      kind: 'delivery';
    }
  | { data: { messageId: string; text: string }; kind: 'progress' }
  | { data: { toolSeq: number }; kind: 'tool'; tool?: AdminToolCall }
  | { data: { contextOnly?: true; messageId: string }; kind: 'supplement' }
  | {
      data: {
        attempt: number;
        code: string;
        delayMs: number | null;
        /** Full redacted error with its cause chain and stack. */
        detail?: string;
        message: string;
      };
      kind: 'retry';
    }
  | {
      data: {
        attempt: number;
        /** The withdrawn follow-up the rerun leaves out. */
        messageId?: string;
        reason: 'follow_up_withdrawn' | 'source_edited';
        /** What the stopped attempt did that was not undone, as the rerun reads it. */
        summary: string;
        /** Full redacted error when the model summary failed and a list was used instead. */
        summaryError?: string;
        /** The model asked for the summary; absent when the attempt had nothing to summarize. */
        summaryModel?: string;
      };
      kind: 'rerun';
    }
  | {
      data: {
        status?: string;
        tokensAfter?: number;
        tokensBefore?: number;
        trigger: string;
      };
      kind: 'compaction';
    }
  | {
      data: {
        durationMs: number;
        extractor: string | null;
        incompleteReason: string | null;
        mediaDuration: number | null;
        size: number | null;
        url: string;
      };
      kind: 'web-media';
    }
  | { data: BrowserEgressAudit; kind: 'browser-egress' }
  | { data: { omitted: number }; kind: 'browser-egress-overflow' }
  | { data: CliAdditionsRecord; kind: 'cli-additions' }
  | { data: NonNullable<TaskOutcome['error']>; kind: 'error' }
);

export interface TaskExecution {
  agent: TaskAgent | null;
  /** New blocks as the agent received them, with repeated reply targets shortened. */
  input: RenderedContextBlock[] | null;
  outcome: TaskOutcome;
  output: string | null;
  refs: TaskRefs;
  supplements: TaskSupplement[];
  timing: TaskTiming;
}

/** Where the agent CLI put a segment in the model input. */
export type CliAdditionLocation =
  { kind: 'system-prompt' } | { index: number; kind: 'message'; role: string };

/**
 * What the agent CLI added to a turn's model input beyond the gateway's input,
 * read after the reply. Segment text is kept once in the context blob store.
 */
export interface CliAdditionsRecord {
  /** Full redacted error when the agent could not read its CLI record. */
  error?: string;
  segments: {
    /** The earlier turn of the same session where this segment first appeared. */
    from?: { taskId: string; turn: number };
    location: CliAdditionLocation;
    sha256: string;
  }[];
  sessionId: string;
  /** The turn's number within its agent session, from 1. */
  turn: number;
}

export interface AdminTaskRecord extends Partial<TaskExecution> {
  /** Absent when the agent did not report any, or does not read its CLI record. */
  cliAdditions?: {
    error?: string;
    segments: (CliAdditionsRecord['segments'][number] & { text?: string })[];
    turn: number;
  };
  context: readonly {
    kind: 'fixed' | 'history' | 'summary' | 'new';
    message?: RenderedContextMessage;
    ref: string;
    text?: string;
    title: string;
  }[];
  events: readonly TaskEvent[];
  /**
   * Record retention removed the task's input, output, events and tool-call
   * details; timing, outcome and trace remain.
   */
  pruned: boolean;
  /** The display name of the person who sent the triggering message, when known. */
  sender?: string | null;
  task: AdminTask;
  /**
   * The tickets the task belongs to, ascending by ID: the union of its work
   * chat (the `~work` adapter, whose chat ID is the ticket ID), the runner
   * jobs it started, its triggering message's ticket, and the ticket
   * references (`ticket`, `from`, `into`, `parent`) in its recorded `ticket.*`
   * tool-call arguments. Only tickets that still exist are listed.
   */
  tickets: readonly { id: number; title: string }[];
  trigger?: TriggerDecision;
}

export interface AdminConversation {
  /** The chat's current approvals. */
  approvals?: AdminApprovals['approvals'];
  chat: AdminChat;
  messages: readonly {
    adapterId?: string;
    chatId?: string;
    /**
     * Exists only in the console: the owner's private command as a member,
     * or the bot's reply to one, which reached no platform.
     */
    console?: boolean;
    deleted: boolean;
    direction: string;
    displayName: string | null;
    /** The platform message ID, which `replyTo` of another message names. */
    messageId?: string;
    recordedAt: number | null;
    /**
     * The bot system message `replyTo` names, such as a progress message or
     * a menu, which the message list does not hold: its kind, description,
     * and its kept text or why the text was not kept.
     */
    replySystemMessage?: ReplySystemMessage & { text?: string };
    /** The platform message ID this message replies to. */
    replyTo?: string | null;
    seq: number;
    text: string;
    /** The newest trigger decision of the message, other than `duplicate`. */
    trigger?: TriggerDecision;
    /**
     * Every trigger decision of the message other than `duplicate`, oldest
     * first, such as the original decision and each re-trigger.
     */
    triggers?: readonly TriggerDecision[];
    userId: string | null;
  }[];
  older?: number;
  /**
   * The chat's 20 latest decided, expired or withdrawn approvals, newest
   * first. A pending approval past its expiry is listed as `expired`.
   */
  recentApprovals?: AdminApprovals['approvals'];
  schedules?: AdminSchedules['schedules'];
  /** The number of tasks the chat has, of which `tasks` lists a page. */
  taskCount: number;
  tasks: readonly AdminTask[];
}

export interface AdminTrace {
  chat: AdminChat;
  spans: readonly {
    attrs: Record<string, unknown>;
    durationMs: number;
    id?: number | string;
    name: string;
    parentId?: number | string | null;
    startedAt: number;
    status: string;
  }[];
  task: AdminTask;
}

export interface AdminApprovals {
  approvals: readonly (ChatRef & {
    action: string;
    /** What the approval asks for in the workspace language, as its card titles it; null without a label. */
    actionLabel?: string | null;
    args?: string | null;
    chat?: AdminChat;
    /** The summary as the reject confirmation states it, when it differs, such as without a one-time schedule's (once). */
    confirmSummary?: string;
    decidedAt: number | null;
    decidedBy: string | null;
    /** The display name of `decidedBy` in the chat's platform, when known. */
    decidedByDisplay?: string | null;
    /** Where a person decided or withdrew it; null when the gateway did, such as an expiry. */
    decidedVia?: 'chat' | 'console' | null;
    /** When a pending approval expires; `null` when it does not. */
    expiresAt: number | null;
    failureReason?: string | null;
    id: string;
    /** Workspace-relative image shown with the card. */
    imagePath?: string | null;
    requestedAt?: number | null;
    requester: string;
    requesterDisplay?: string | null;
    resource: ResourceRef;
    status: string;
    /**
     * One sentence of what the approval asks for: the request's description
     * stored when it was requested, or for a schedule a sentence of when,
     * where, what and how often, worded when it is read so its times are
     * relative to then. Absent for older approvals.
     */
    summary?: string | null;
    /** The task that asked for the approval. */
    taskId: string;
  })[];
  grants: readonly (ChatRef & {
    action: string;
    createdAt: number;
    grantedBy: string;
    grantedTo: string;
    mode: string;
    revokedAt: number | null;
    scope: ResourcePattern | ResourceRef;
  })[];
}

export interface AdminWorkspace {
  locale: 'en' | 'zh-TW';
  name?: string;
  pendingApprovals?: number;
  schedules?: boolean;
  timezone: string;
}

export interface AdminPlatform {
  /** Why the platform is unavailable, in the workspace locale. */
  failure?: string;
  id: string;
  kind: string;
  login: 'signed-in' | 'required' | 'unknown';
  state: 'running' | 'disabled' | 'starting' | 'retrying' | 'unavailable';
}

export interface AdminOverview {
  chats: readonly AdminChat[];
  ingress: {
    checks?: readonly CheckItem[];
    /** When `checks` were last refreshed, as an ISO 8601 time. */
    checksAt?: string;
    probe: WebhookStatus;
    publications: readonly PublicationStatus[];
  };
  platforms?: readonly AdminPlatform[];
  records: { bytes: number; maxBytes: number; oldestFullTaskAt?: number };
  /** Tasks in all chats that are queued or running, whatever the agent filter. */
  tasks: { queued: number; running: number };
  totals: {
    chats: number;
    failedToday: number;
    pendingApprovals: number;
    /** Tasks created today that completed without a reply. */
    silentToday: number;
    tasksToday: number;
  };
}

/** A platform user as the console shows them. */
export interface AdminPerson {
  adapterId: string;
  display: string | null;
  owner: boolean;
  userId: string;
}

export interface AdminSchedule extends ChatRef {
  /** What it does when due: send a message, run an agent task or run a script. */
  action: 'agent' | 'message' | 'script';
  chat?: AdminChat;
  /** Who created the schedule. */
  createdBy: AdminPerson;
  /**
   * Who approved delivering it and when, if it needed an approval. `revoked`
   * is set when the /operator grant behind the approval was removed.
   */
  deliveryApproval: {
    at: number | null;
    by: AdminPerson;
    revoked: boolean;
  } | null;
  /** Why a failed schedule stopped. */
  failureReason: string | null;
  id: string;
  /** The rule kind: `once`, `cron`, `interval` or `condition`. */
  kind: 'condition' | 'cron' | 'interval' | 'once';
  lastRun?: number | null;
  nextDueAt: number | null;
  /** A script schedule's latest runs, newest first. */
  scriptRuns?: readonly AdminScheduleScriptRun[];
  /** `active` or `paused`; ended schedules are `done`, `failed` or `cancelled`. */
  status: 'active' | 'cancelled' | 'done' | 'failed' | 'paused';
  /** Where the schedule delivers. */
  target: { chatId: string; threadId: string | null; title: string | null };
  title: string;
  /** When the schedule runs, or the condition that wakes it, in the workspace locale. */
  when: string;
}

/** One run of a script schedule as the console shows it. */
export interface AdminScheduleScriptRun {
  dueAt: number;
  exitCode: number | null;
  /** Consecutive failed runs up to this one; 0 after a success. */
  failures: number;
  finishedAt: number | null;
  /** The failure or recovery notice this run sent, or why it held one back. */
  notice: 'failure' | 'notified' | 'pending' | 'recovery' | null;
  /**
   * `sent`, or why nothing was sent: `empty` output, a non-zero `exit`, a
   * `timeout`, a sandbox `error`, or a failed delivery.
   */
  result:
    | 'delivery-failed'
    | 'delivery-unknown'
    | 'empty'
    | 'error'
    | 'exit'
    | 'sent'
    | 'timeout';
  startedAt: number;
  stderr: string;
  stdout: string;
}

export interface AdminSchedules {
  schedules: readonly AdminSchedule[];
}

/**
 * A standing grant kept in a workspace file: a sandbox egress domain, a
 * sandbox package, or an /operator grant. Global grants apply to every chat.
 */
export interface AdminStandingGrant {
  /** Who added it and when; `null` when no record exists, such as a hand-edited file. */
  granted: { at: number; by: AdminPerson } | null;
  /** Operator items, such as `schedules` or `/model`. */
  items?: readonly string[];
  kind: 'egress' | 'operator' | 'package';
  /** For a package, `apt` or `pip`. */
  manager?: 'apt' | 'pip';
  /** The domain, the package, or for an operator grant the holder's user ID or `chat` (everyone in the chat). */
  name: string;
  /** The holder of an operator grant. */
  person?: AdminPerson;
  /**
   * For an /operator grant that covers `schedules`: how many active
   * schedules had their delivery approved by its holder, which revoking it
   * pauses and marks revoked.
   */
  schedules?: number;
  scope: 'chat' | 'global';
  /** An operator grant of adapter-wide system items. */
  system?: boolean;
}

/** A chat's details column beside its messages. */
export interface AdminChatDetails {
  allowlisted: boolean;
  /** Allowlist changes of the chat, newest first. */
  allowlistLog: readonly AdminAllowlistChange[];
  grants: readonly AdminStandingGrant[];
  /** People who sent messages in the chat, the most recent first, with their personal notes. */
  members: readonly (AdminPerson & {
    lastSeen: number | null;
    memory: readonly string[];
    messages: number;
  })[];
  /** Notes without their source tags: global notes and this chat's notes. */
  memory: { chat: readonly string[]; global: readonly string[] };
  /** Sources that could not be read, such as an invalid permission file. */
  unreadable: readonly ('egress' | 'memory' | 'operators' | 'packages')[];
}

/** One allowlist change of a chat, from `/allowlist` or the console. */
export interface AdminAllowlistChange {
  added: boolean;
  at: number;
  by: AdminPerson;
  /** Pending approvals of the chat that the removal cancelled. */
  cancelledApprovals: number;
  source: 'chat' | 'console';
}

export type ChatWriteResult =
  | {
      /** When a re-trigger or a member command started. */
      at?: number;
      /** Pending approvals that removing the chat from the allowlist cancelled. */
      cancelled?: number;
      ok: true;
      /** Schedules that revoking an /operator grant paused. */
      paused?: number;
      /** The task a re-trigger or a member command started, once it has one. */
      taskId?: string;
    }
  | {
      /** When the message was last re-triggered, for `retriggered`. */
      at?: number;
      /** Detail for the console, such as the scheduler's reason. */
      detail?: string;
      /**
       * `notFound`, `invalid`, `unavailable`; approvals: `approvalDecided`,
       * `approvalExpired`; schedules: `scheduleClosed`, `scheduleConflict`,
       * `scheduleNeedsUpdate`, `scheduleArranging`, `scheduleUnchanged`;
       * re-trigger: `running`, `retriggered`, `notRetriggerable`; member
       * command: `notMember`.
       */
      error: string;
      ok: false;
    };

/** A standing grant to revoke, as {@link AdminStandingGrant} names it. */
export interface ChatGrantRevocation extends ChatRef {
  kind: AdminStandingGrant['kind'];
  manager?: 'apt' | 'pip';
  /** The domain, the package, `chat`, or the operator grant holder's user ID. */
  name: string;
  /** The platform of the operator grant holder, from its `person`. */
  personAdapterId?: string;
  scope: AdminStandingGrant['scope'];
  system?: boolean;
}

/**
 * The owner's writes from the console chat page. The web server calls them
 * only for the owner. Each has the same effect as the matching chat action.
 */
export interface ChatWriter {
  /** Pauses, resumes or cancels a schedule like the schedule tools would for the owner. */
  changeSchedule(input: {
    action: 'cancel' | 'pause' | 'resume';
    id: string;
  }): Promise<ChatWriteResult>;
  /**
   * Starts a private turn as a member of the chat. The command and the
   * replies stay in the console, out of the chat's ordinary history.
   */
  commandAs(
    input: ChatRef & { text: string; userId: string },
  ): Promise<ChatWriteResult>;
  /**
   * Answers a pending approval like its card's approve-once or deny button,
   * pressed by the owner: the card is edited and the request continues.
   */
  decideApproval(input: {
    decision: 'approve' | 'deny';
    id: string;
  }): Promise<ChatWriteResult>;
  /**
   * Starts a turn for a stored message that never triggered or whose last
   * turn failed, as its original sender.
   */
  retrigger(input: ChatRef & { seq: number }): Promise<ChatWriteResult>;
  /**
   * Removes a standing grant from its workspace file. Removing an /operator
   * grant pauses the schedules whose delivery it approved and marks them revoked.
   */
  revokeGrant(input: ChatGrantRevocation): Promise<ChatWriteResult>;
  /** Adds the chat to the allowlist or removes it, like `/allowlist add|remove`. */
  setAllowlisted(
    input: ChatRef & { allowlisted: boolean },
  ): Promise<ChatWriteResult>;
}

export type AdminTaskSort = 'newest' | 'oldest' | 'duration';

export interface AdminTaskFilter {
  agent?: string;
  before?: number;
  chat?: ChatRef;
  cursor?: { createdAt: number; durationMs?: number | null; id: string };
  limit: number;
  platform?: string;
  q?: string;
  since?: number;
  sort?: AdminTaskSort;
  status?: string;
}

export interface AdminTaskSummary extends ChatRef {
  agentId: string | null;
  cachedInputTokens: number | null;
  cacheWriteTokens: number | null;
  chatKey: string;
  chatTitle: string;
  contextTokens: number | null;
  createdAt: number;
  durationMs: number | null;
  error: string | null;
  /** The code of the task's recorded failure, such as `rate_limit`. */
  errorCode: string | null;
  finishedAt: number | null;
  id: string;
  inputTokens: number | null;
  model: string | null;
  outputTokens: number | null;
  platform: string;
  purpose?: 'memory' | 'review' | null;
  /** The display name of the person who sent the triggering message, when known. */
  sender: string | null;
  silent: boolean;
  startedAt: number | null;
  status: string;
  toolCount: number;
  triggerReason: TriggerReason | null;
  triggerText: string | null;
}

export interface AdminTaskPage {
  nextCursor: string | null;
  tasks: readonly AdminTaskSummary[];
}

export interface AdminReader {
  agents(now: number): readonly AdminAgent[];
  approvals(recentLimit?: number): AdminApprovals;
  chat(ref: ChatRef, before?: number): AdminConversation | undefined;
  chatDetails(ref: ChatRef): Promise<AdminChatDetails | undefined>;
  /** Platform chats, newest `lastActivity` first across platforms. */
  chats(): readonly AdminChat[];
  globalMemory(): Promise<readonly string[]>;
  messageRaw(ref: ChatRef, seq: number): unknown;
  overview(now: number, agentId?: string): AdminOverview;
  pendingApprovals(now: number): number;
  schedules?(): AdminSchedules;
  subscribe(listener: (event: AdminEvent) => void): () => void;
  task(taskId: string): Promise<AdminTaskRecord | undefined>;
  tasks(filter: AdminTaskFilter): readonly AdminTaskSummary[];
  toolCall(taskId: string, seq: number): AdminToolCall | undefined;
  trace(taskId: string): AdminTrace | undefined;
  workspace(): AdminWorkspace;
}
