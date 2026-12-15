import type {
  CommitIdentity,
  DeliveryMode,
  JobEvent,
  JobEventKind,
  JobRecord,
  JobStatus,
  ResourceRef,
  TaskEvent,
  TriggerReason,
} from '@tsugimori/plugin-sdk';
import type {
  ApprovalDecidedVia,
  ApprovalRecord,
  BotNoticeKind,
  ChatRecord,
  IndexedSticker,
  MessageRecord,
  RunnerRecord,
  ScheduleAddress,
  ScheduleRecord,
  ScheduleRun,
  ScheduleSummaryParts,
  SetupRun,
  StandingGrantRecord,
  StoredGrant,
  StoredPreview,
  TaskRecord,
  TaskStatus,
  TicketArtifactKind,
  TicketEventKind,
  TicketKind,
  TicketPlanStatus,
  TicketQuestionCategory,
  TicketQuestionOption,
  TicketQuestionStatus,
  TicketRelationKind,
  TicketStatus,
  TicketVisibility,
  ToolCallRecord,
  TraceSpan,
  TriggerMode,
  WorkspaceSettings,
} from '@tsugimori/storage';
import type { AnySQLiteColumn } from 'drizzle-orm/sqlite-core';

import { sql } from 'drizzle-orm';
import {
  blob,
  customType,
  foreignKey,
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';

function chatScope() {
  return {
    adapterId: text('adapter_id').notNull(),
    chatId: text('chat_id').notNull(),
  };
}

export const runtimeSettings = sqliteTable('runtime_settings', {
  key: text('key').primaryKey().notNull(),
  enabled: integer('enabled', { mode: 'boolean' }).notNull(),
});

/** One-time data conversions that SQL migrations cannot express, such as rewriting encoded records. */
export const dataMigrations = sqliteTable('data_migrations', {
  name: text('name').primaryKey().notNull(),
  appliedAt: integer('applied_at').notNull(),
});

export const chats = sqliteTable(
  'chats',
  {
    ...chatScope(),
    kind: text('kind').$type<ChatRecord['kind']>().notNull(),
    title: text('title'),
    allowlisted: integer('allowlisted', { mode: 'boolean' })
      .notNull()
      .default(false),
    allowlistConfigured: integer('allowlist_configured', { mode: 'boolean' })
      .notNull()
      .default(false),
    agentId: text('agent_id'),
    migratedToChatId: text('migrated_to_chat_id'),
    model: text('model'),
    serviceTier: text('service_tier'),
    thinking: text('thinking'),
    sessionAgentId: text('session_agent_id'),
    sessionModel: text('session_model'),
    incognitoId: integer('incognito_id'),
    triggerMode: text('trigger_mode').$type<TriggerMode>(),
    parallelLimit: integer('parallel_limit'),
    memoryEnabled: integer('memory_enabled', { mode: 'boolean' }),
    devMode: integer('dev_mode', { mode: 'boolean' }).notNull().default(false),
    memoryThroughSeq: integer('memory_through_seq'),
    memoryForgetThrough: text('memory_forget_through', { mode: 'json' }).$type<
      Record<string, number>
    >(),
    reviewThroughSeq: integer('review_through_seq'),
  },
  (table) => [primaryKey({ columns: [table.adapterId, table.chatId] })],
);

export const unavailableCommandScopes = sqliteTable(
  'unavailable_command_scopes',
  {
    ...chatScope(),
    botId: text('bot_id').notNull(),
    scope: text('scope').notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.adapterId, table.chatId, table.botId, table.scope],
    }),
  ],
);

export const users = sqliteTable(
  'users',
  {
    adapterId: text('adapter_id').notNull(),
    userId: text('user_id').notNull(),
    display: text('display'),
    username: text('username'),
  },
  (table) => [primaryKey({ columns: [table.adapterId, table.userId] })],
);

export const messages = sqliteTable(
  'messages',
  {
    ...chatScope(),
    seq: integer('seq').primaryKey({ autoIncrement: true }),
    incognitoId: integer('incognito_id'),
    messageId: text('message_id').notNull(),
    migratedFromChatId: text('migrated_from_chat_id').notNull().default(''),
    direction: text('direction').$type<MessageRecord['direction']>().notNull(),
    userId: text('user_id'),
    replyTo: text('reply_to'),
    threadId: text('thread_id'),
    text: text('text').notNull(),
    raw: text('raw', { mode: 'json' }).$type<unknown>(),
    rawZ: blob('raw_z', { mode: 'buffer' }),
    revision: integer('revision').notNull().default(0),
    deleted: integer('deleted', { mode: 'boolean' }).notNull().default(false),
    recordedAt: integer('recorded_at'),
    albumId: text('album_id'),
    metadata: text('metadata', { mode: 'json' }).$type<
      NonNullable<MessageRecord['metadata']>
    >(),
    ticketId: integer('ticket_id'),
  },
  (table) => [
    uniqueIndex('messages_platform_id').on(
      table.adapterId,
      table.chatId,
      table.direction,
      table.messageId,
      table.migratedFromChatId,
    ),
    index('messages_chat_album')
      .on(
        table.adapterId,
        table.chatId,
        table.albumId,
        table.migratedFromChatId,
        table.seq,
      )
      .where(sql`${table.albumId} is not null`),
    index('messages_chat_reply')
      .on(
        table.adapterId,
        table.chatId,
        table.replyTo,
        table.migratedFromChatId,
        table.seq,
      )
      .where(sql`${table.replyTo} is not null`),
    index('messages_chat_sequence').on(
      table.adapterId,
      table.chatId,
      table.seq,
    ),
    index('messages_ticket')
      .on(table.ticketId, table.seq)
      .where(sql`${table.ticketId} is not null`),
    index('messages_chat_ticket')
      .on(table.adapterId, table.chatId, table.ticketId)
      .where(sql`${table.ticketId} is not null`),
    // Every ticket copy of one platform message, for edits and deletions.
    index('messages_ticket_mirror')
      .on(table.messageId)
      .where(sql`${table.adapterId} = '~work'`),
  ],
);

export const agentSessions = sqliteTable(
  'agent_sessions',
  {
    ...chatScope(),
    agentId: text('agent_id').notNull(),
    model: text('model').notNull(),
    sessionId: text('session_id').notNull(),
    scopeChatId: text('scope_chat_id'),
    throughSeq: integer('through_seq').notNull(),
    seenAfter: text('seen_after', { mode: 'json' }).$type<number[]>().notNull(),
    instructionsHash: text('instructions_hash'),
    /** SHA-256 of each memory notes block the session holds, by scope. */
    memoryHashes: text('memory_hashes', { mode: 'json' }).$type<
      Record<string, string>
    >(),
    /** The connector's point in the session after the last committed turn. */
    checkpoint: text('checkpoint'),
    /** When the last turn that saved the session ended. */
    updatedAt: integer('updated_at'),
  },
  (table) => [
    primaryKey({
      columns: [table.adapterId, table.chatId, table.agentId, table.model],
    }),
  ],
);

export const tasks = sqliteTable(
  'tasks',
  {
    ...chatScope(),
    id: text('id').primaryKey().notNull(),
    sourceChatId: text('source_chat_id'),
    sourceMessageId: text('source_message_id').notNull(),
    status: text('status').$type<TaskStatus>().notNull(),
    purpose: text('purpose').$type<TaskRecord['purpose']>(),
    memoryBatch: text('memory_batch', { mode: 'json' }).$type<
      NonNullable<TaskRecord['memoryBatch']>
    >(),
    agentId: text('agent_id'),
    model: text('model'),
    createdAt: integer('created_at').notNull(),
    startedAt: integer('started_at'),
    finishedAt: integer('finished_at'),
  },
  (table) => [
    index('tasks_chat_created').on(
      table.adapterId,
      table.chatId,
      table.createdAt,
    ),
    index('tasks_agent_created').on(table.agentId, table.createdAt),
    index('tasks_created').on(table.createdAt),
    index('tasks_status_created_id').on(
      table.status,
      table.createdAt,
      table.id,
    ),
    index('tasks_adapter_created_id').on(
      table.adapterId,
      table.createdAt,
      table.id,
    ),
    index('tasks_failed_at')
      .on(sql`coalesce(${table.finishedAt}, ${table.createdAt})`)
      .where(sql`${table.status} in ('failed', 'delivery-unknown')`),
  ],
);

/** Each task's turn within the agent session it ran in. */
export const taskTurns = sqliteTable(
  'task_turns',
  {
    taskId: text('task_id')
      .primaryKey()
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    sessionId: text('session_id').notNull(),
    turn: integer('turn').notNull(),
  },
  (table) => [index('task_turns_session').on(table.sessionId, table.turn)],
);

export const toolCalls = sqliteTable(
  'tool_calls',
  {
    seq: integer('seq').primaryKey({ autoIncrement: true }),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    callId: text('call_id'),
    name: text('name').notNull(),
    startedAt: integer('started_at').notNull(),
    endedAt: integer('ended_at'),
    status: text('status').$type<NonNullable<ToolCallRecord['status']>>(),
    args: text('args'),
    result: text('result'),
    approvalId: text('approval_id'),
  },
  (table) => [index('tool_calls_task_seq').on(table.taskId, table.seq)],
);

export const approvals = sqliteTable(
  'approvals',
  {
    ...chatScope(),
    id: text('id').primaryKey().notNull(),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id),
    action: text('action').notNull(),
    resource: text('resource', { mode: 'json' }).$type<ResourceRef>().notNull(),
    requester: text('requester').notNull(),
    approverId: text('approver_id'),
    continuation: text('continuation', { mode: 'json' }).$type<
      NonNullable<ApprovalRecord['continuation']>
    >(),
    expiresAt: integer('expires_at'),
    requestedAt: integer('requested_at'),
    failureReason: text('failure_reason'),
    imagePath: text('image_path'),
    promptMessageId: text('prompt_message_id'),
    migratedPrompt: text('migrated_prompt'),
    promptFormat: text('prompt_format', { mode: 'json' }).$type<
      NonNullable<ApprovalRecord['promptFormat']>
    >(),
    status: text('status').$type<ApprovalRecord['status']>().notNull(),
    summary: text('summary'),
    scheduleSummary: text('schedule_summary', {
      mode: 'json',
    }).$type<ScheduleSummaryParts>(),
    decidedBy: text('decided_by'),
    decidedVia: text('decided_via').$type<ApprovalDecidedVia>(),
    decidedAt: integer('decided_at'),
  },
  (table) => [
    uniqueIndex('approvals_prompt').on(
      table.adapterId,
      table.chatId,
      table.promptMessageId,
    ),
    index('approvals_task').on(table.taskId, table.status),
    index('approvals_pending').on(
      table.status,
      table.expiresAt,
      table.adapterId,
      table.chatId,
    ),
  ],
);

export const grants = sqliteTable(
  'grants',
  {
    ...chatScope(),
    id: text('id').primaryKey().notNull(),
    action: text('action').notNull(),
    scope: text('scope', { mode: 'json' })
      .$type<StoredGrant['scope']>()
      .notNull(),
    mode: text('mode').$type<StoredGrant['mode']>().notNull(),
    grantedBy: text('granted_by').notNull(),
    grantedTo: text('granted_to').notNull(),
    createdAt: integer('created_at').notNull(),
    revokedAt: integer('revoked_at'),
    consumedAt: integer('consumed_at'),
  },
  (table) => [
    index('grants_scope').on(
      table.adapterId,
      table.chatId,
      table.grantedTo,
      table.action,
    ),
  ],
);

/**
 * Who added each standing grant kept in a workspace file, and when. Global
 * grants use an empty adapter and chat ID.
 */
export const standingGrantRecords = sqliteTable(
  'standing_grant_records',
  {
    ...chatScope(),
    id: integer('id').primaryKey({ autoIncrement: true }),
    kind: text('kind').$type<StandingGrantRecord['kind']>().notNull(),
    subject: text('subject').notNull(),
    grantedByAdapterId: text('granted_by_adapter_id').notNull(),
    grantedByUserId: text('granted_by_user_id').notNull(),
    grantedAt: integer('granted_at').notNull(),
  },
  (table) => [
    index('standing_grant_records_scope').on(
      table.adapterId,
      table.chatId,
      table.kind,
      table.subject,
      table.grantedAt,
    ),
  ],
);

/** Each allowlist change of a chat, from `/allowlist` or the admin console. */
export const allowlistChanges = sqliteTable(
  'allowlist_changes',
  {
    ...chatScope(),
    id: integer('id').primaryKey({ autoIncrement: true }),
    added: integer('added', { mode: 'boolean' }).notNull(),
    at: integer('at').notNull(),
    byAdapterId: text('by_adapter_id').notNull(),
    byUserId: text('by_user_id').notNull(),
    cancelledApprovals: integer('cancelled_approvals').notNull().default(0),
    source: text('source').$type<'chat' | 'console'>().notNull(),
  },
  (table) => [
    index('allowlist_changes_chat').on(table.adapterId, table.chatId, table.at),
  ],
);

export const owners = sqliteTable('owners', {
  adapterId: text('adapter_id').primaryKey().notNull(),
  userId: text('user_id').notNull(),
});

export const adapterCursors = sqliteTable(
  'adapter_cursors',
  {
    adapterId: text('adapter_id').notNull(),
    stream: text('stream').notNull(),
    offset: integer('offset').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [primaryKey({ columns: [table.adapterId, table.stream] })],
);

export const pairingCodes = sqliteTable('pairing_codes', {
  adapterId: text('adapter_id').primaryKey().notNull(),
  digest: text('digest').notNull(),
  expiresAt: integer('expires_at').notNull(),
});

export const traceSpans = sqliteTable(
  'trace_spans',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    name: text('name').notNull(),
    attrs: text('attrs', { mode: 'json' })
      .$type<TraceSpan['attrs']>()
      .notNull(),
    startedAt: integer('started_at').notNull(),
    endedAt: integer('ended_at').notNull(),
    durationMs: real('duration_ms').notNull(),
    status: text('status').$type<TraceSpan['status']>().notNull(),
  },
  (table) => [
    index('trace_spans_started_at').on(table.startedAt),
    index('trace_spans_task_started').on(
      sql`json_extract(${table.attrs}, '$.taskId')`,
      table.startedAt,
      table.id,
    ),
    index('trace_spans_session')
      .on(sessionScope(table.attrs), table.id)
      .where(sql`${sessionScope(table.attrs)} is not null`),
  ],
);

export function sessionScope(attrs: AnySQLiteColumn) {
  return sql`json_extract(${attrs}, '$.sessionScope')`;
}

export const chatSummaries = sqliteTable(
  'chat_summaries',
  {
    ...chatScope(),
    revision: integer('revision').notNull(),
    text: text('text').notNull(),
    throughSeq: integer('through_seq').notNull(),
    updatedAt: integer('updated_at'),
  },
  (table) => [primaryKey({ columns: [table.adapterId, table.chatId] })],
);

export const schedules = sqliteTable(
  'schedules',
  {
    ...chatScope(),
    id: text('id').primaryKey().notNull(),
    action: text('action', { mode: 'json' })
      .$type<ScheduleRecord['action']>()
      .notNull(),
    address: text('address', { mode: 'json' })
      .$type<ScheduleAddress>()
      .notNull(),
    createdBy: text('created_by').notNull(),
    deliveryApprovedBy: text('delivery_approved_by'),
    operatorDeliveryApproval: text('operator_delivery_approval').$type<
      ScheduleRecord['operatorDeliveryApproval']
    >(),
    operatorMutation: text('operator_mutation', { mode: 'json' }).$type<
      NonNullable<ScheduleRecord['operatorMutation']>
    >(),
    failureReason: text('failure_reason'),
    mentions: text('mentions', { mode: 'json' }).$type<string[]>().notNull(),
    missed: text('missed').$type<ScheduleRecord['missed']>().notNull(),
    nextDueAt: integer('next_due_at'),
    status: text('status').$type<ScheduleRecord['status']>().notNull(),
    target: text('target', { mode: 'json' }).$type<ScheduleAddress>().notNull(),
    timezone: text('timezone').notNull(),
    trigger: text('trigger', { mode: 'json' })
      .$type<ScheduleRecord['trigger']>()
      .notNull(),
  },
  (table) => [
    index('schedules_due').on(table.status, table.nextDueAt),
    index('schedules_operator_delivery')
      .on(table.operatorDeliveryApproval)
      .where(sql`${table.operatorDeliveryApproval} is not null`),
    index('schedules_operator_mutation')
      .on(table.operatorMutation)
      .where(sql`${table.operatorMutation} is not null`),
    index('schedules_creator').on(
      table.adapterId,
      table.createdBy,
      table.status,
    ),
    index('schedules_chat').on(table.adapterId, table.chatId),
  ],
);

export const scheduleRuns = sqliteTable(
  'schedule_runs',
  {
    scheduleId: text('schedule_id')
      .notNull()
      .references(() => schedules.id),
    dueAt: integer('due_at').notNull(),
    finishedAt: integer('finished_at'),
    startedAt: integer('started_at').notNull(),
    status: text('status').$type<ScheduleRun['status']>().notNull(),
    script: text('script', { mode: 'json' }).$type<
      NonNullable<ScheduleRun['script']>
    >(),
  },
  (table) => [primaryKey({ columns: [table.scheduleId, table.dueAt] })],
);

export const workspaceSettings = sqliteTable(
  'chat_workspace_settings',
  {
    ...chatScope(),
    settings: text('settings', { mode: 'json' })
      .$type<WorkspaceSettings>()
      .notNull(),
  },
  (table) => [primaryKey({ columns: [table.adapterId, table.chatId] })],
);

export const previews = sqliteTable(
  'previews',
  {
    ...chatScope(),
    id: text('id').primaryKey().notNull(),
    openedBy: text('opened_by').notNull(),
    port: integer('port').notNull(),
    provider: text('provider').notNull(),
    url: text('url').notNull(),
    createdAt: integer('created_at').notNull(),
    expiresAt: integer('expires_at').notNull(),
    closedAt: integer('closed_at'),
    closedReason: text('closed_reason').$type<StoredPreview['closedReason']>(),
  },
  (table) => [index('previews_open').on(table.closedAt, table.adapterId)],
);

export const setupRuns = sqliteTable('setup_runs', {
  id: text('id').primaryKey(),
  category: text('category').$type<SetupRun['category']>().notNull(),
  mode: text('mode').$type<SetupRun['mode']>().notNull(),
  status: text('status').$type<SetupRun['status']>().notNull(),
  step: integer('step').notNull(),
  draft: text('draft', { mode: 'json' }).$type<SetupRun['draft']>().notNull(),
  lease: text('lease'),
  leaseUntil: integer('lease_until').notNull(),
});

export const setupSecrets = sqliteTable(
  'setup_secrets',
  {
    ...chatScope(),
    messageId: text('message_id').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.adapterId, table.chatId, table.messageId] }),
  ],
);

/** Bot messages kept out of the chat history; see `BotNotice`. */
export const botNotices = sqliteTable(
  'bot_notices',
  {
    ...chatScope(),
    messageId: text('message_id').notNull(),
    kind: text('kind').$type<BotNoticeKind>().notNull(),
    text: text('text'),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.adapterId, table.chatId, table.messageId] }),
  ],
);

const encoded = customType<{ data: string | Buffer }>({
  dataType: () => 'blob',
});

export const taskRecords = sqliteTable(
  'task_records',
  {
    taskId: text('task_id')
      .primaryKey()
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    agent: encoded('agent'),
    input: encoded('input'),
    refs: encoded('refs').notNull(),
    output: encoded('output'),
    outcome: encoded('outcome').notNull(),
    timing: encoded('timing').notNull(),
    supplements: encoded('supplements').notNull(),
    bytes: integer('bytes').notNull(),
    createdAt: integer('created_at').notNull(),
    pruned: integer('pruned', { mode: 'boolean' }).notNull().default(false),
  },
  (table) => [
    index('task_records_pruned_created').on(table.pruned, table.createdAt),
  ],
);

export const taskEvents = sqliteTable(
  'task_events',
  {
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    seq: integer('seq').notNull(),
    kind: text('kind').$type<TaskEvent['kind']>().notNull(),
    at: integer('at').notNull(),
    data: encoded('data').notNull(),
  },
  (table) => [primaryKey({ columns: [table.taskId, table.seq] })],
);

export const contextBlobs = sqliteTable('context_blobs', {
  sha256: text('sha256').primaryKey().notNull(),
  content: encoded('content').notNull(),
  createdAt: integer('created_at').notNull(),
});

export const chatSummaryVersions = sqliteTable(
  'chat_summary_versions',
  {
    ...chatScope(),
    revision: integer('revision').notNull(),
    text: encoded('text').notNull(),
    throughSeq: integer('through_seq').notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.adapterId, table.chatId, table.revision] }),
  ],
);

export const messageEdits = sqliteTable(
  'message_edits',
  {
    seq: integer('seq')
      .notNull()
      .references(() => messages.seq, { onDelete: 'cascade' }),
    revision: integer('revision').notNull(),
    text: text('text').notNull(),
    metadata: text('metadata', { mode: 'json' }).$type<
      NonNullable<MessageRecord['metadata']>
    >(),
  },
  (table) => [primaryKey({ columns: [table.seq, table.revision] })],
);

export const triggerDecisions = sqliteTable(
  'trigger_decisions',
  {
    ...chatScope(),
    id: integer('id').primaryKey({ autoIncrement: true }),
    messageId: text('message_id').notNull(),
    messageSeq: integer('message_seq').references(() => messages.seq, {
      onDelete: 'cascade',
    }),
    at: integer('at').notNull(),
    triggered: integer('triggered', { mode: 'boolean' }).notNull(),
    reason: text('reason').$type<TriggerReason>().notNull(),
    taskId: text('task_id').references(() => tasks.id, {
      onDelete: 'set null',
    }),
    ownerAuthorized: integer('owner_authorized', { mode: 'boolean' })
      .notNull()
      .default(false),
  },
  (table) => [
    index('trigger_decisions_message').on(table.messageSeq, table.id),
    index('trigger_decisions_task').on(table.taskId),
    index('trigger_decisions_adapter').on(table.adapterId),
  ],
);

export const stickerSets = sqliteTable('sticker_sets', {
  name: text('name').primaryKey(),
  blocked: integer('blocked', { mode: 'boolean' }).notNull().default(false),
  sourceAdapterId: text('source_adapter_id'),
  sourceChatId: text('source_chat_id'),
});

export const indexedStickers = sqliteTable(
  'indexed_stickers',
  {
    setName: text('set_name')
      .notNull()
      .references(() => stickerSets.name, { onDelete: 'cascade' }),
    uniqueId: text('unique_id').notNull(),
    emoji: text('emoji'),
    format: text('format').$type<IndexedSticker['format']>().notNull(),
    description: text('description').notNull(),
  },
  (table) => [primaryKey({ columns: [table.setName, table.uniqueId] })],
);

export const stickerFiles = sqliteTable(
  'sticker_files',
  {
    botId: text('bot_id').notNull(),
    setName: text('set_name').notNull(),
    uniqueId: text('unique_id').notNull(),
    fileId: text('file_id').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.botId, table.setName, table.uniqueId] }),
    foreignKey({
      columns: [table.setName, table.uniqueId],
      foreignColumns: [indexedStickers.setName, indexedStickers.uniqueId],
    }).onDelete('cascade'),
  ],
);

export const stickerDescriptions = sqliteTable(
  'sticker_descriptions',
  {
    platformKind: text('platform_kind').notNull(),
    stickerId: text('sticker_id').notNull(),
    description: text('description').notNull(),
    emoji: text('emoji'),
    keywords: text('keywords', { mode: 'json' }).$type<string[]>(),
    model: text('model').notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (table) => [primaryKey({ columns: [table.platformKind, table.stickerId] })],
);

export const jobs = sqliteTable(
  'jobs',
  {
    ...chatScope(),
    id: text('id').primaryKey().notNull(),
    threadId: text('thread_id'),
    userId: text('user_id').notNull(),
    taskId: text('task_id'),
    provider: text('provider').notNull(),
    label: text('label').notNull(),
    status: text('status').$type<JobStatus>().notNull(),
    exitCode: integer('exit_code'),
    output: text('output').notNull(),
    startedAt: integer('started_at').notNull(),
    endedAt: integer('ended_at'),
    notifiedAt: integer('notified_at'),
    ticketId: integer('ticket_id'),
    runnerId: text('runner_id'),
    stateReason: text('state_reason', { mode: 'json' }).$type<
      JobRecord['stateReason']
    >(),
    then: text('then'),
    request: text('request', { mode: 'json' }).$type<JobRecord['request']>(),
    sessionId: text('session_id'),
    branch: text('branch'),
    baseSha: text('base_sha'),
    headSha: text('head_sha'),
    result: text('result', { mode: 'json' }).$type<JobRecord['result']>(),
    activeMs: integer('active_ms').notNull().default(0),
    timeoutMs: integer('timeout_ms').notNull().default(3_600_000),
    display: text('display', { mode: 'json' }).$type<JobRecord['display']>(),
    lastSeq: integer('last_seq').notNull().default(0),
  },
  (table) => [
    index('jobs_chat_started').on(
      table.adapterId,
      table.chatId,
      table.startedAt,
    ),
    index('jobs_status').on(table.status),
    index('jobs_ticket')
      .on(table.ticketId, table.status)
      .where(sql`${table.ticketId} is not null`),
    index('jobs_runner_status')
      .on(table.runnerId, table.status)
      .where(sql`${table.runnerId} is not null`),
  ],
);

export const jobEvents = sqliteTable(
  'job_events',
  {
    jobId: text('job_id').notNull(),
    seq: integer('seq').notNull(),
    kind: text('kind').$type<JobEventKind>().notNull(),
    text: text('text').notNull(),
    data: text('data', { mode: 'json' }).$type<JobEvent['data']>(),
    at: integer('at').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.jobId, table.seq] }),
    index('job_events_at').on(table.at),
  ],
);

export const runners = sqliteTable('runners', {
  id: text('id').primaryKey().notNull(),
  tokenHash: text('token_hash'),
  pairingDigest: text('pairing_digest'),
  pairingExpiresAt: integer('pairing_expires_at'),
  local: integer('local', { mode: 'boolean' }).notNull().default(false),
  createdByAdapterId: text('created_by_adapter_id').notNull(),
  createdByUserId: text('created_by_user_id').notNull(),
  /** Where `/setup add runner` ran; the first connect is announced there. */
  setupChat: text('setup_chat', { mode: 'json' }).$type<
    RunnerRecord['setupChat']
  >(),
  createdAt: integer('created_at').notNull(),
  pairedAt: integer('paired_at'),
  lastConnectedAt: integer('last_connected_at'),
  lastSeenAt: integer('last_seen_at'),
  sha: text('sha'),
  protocol: integer('protocol'),
  capabilities: text('capabilities', { mode: 'json' }).$type<
    RunnerRecord['capabilities']
  >(),
});

/**
 * Login expiry reminders sent to the owner, one row per target, expiry and
 * threshold, so a restart does not send one again. A new login changes the
 * expiry, which starts the thresholds over.
 */
export const loginExpiryNotices = sqliteTable(
  'login_expiry_notices',
  {
    /** `agent/<id>` or `runner/<id>`. */
    target: text('target').notNull(),
    expiresAt: integer('expires_at').notNull(),
    threshold: text('threshold').notNull(),
    sentAt: integer('sent_at').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.target, table.expiresAt, table.threshold] }),
  ],
);

export const tickets = sqliteTable(
  'tickets',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    kind: text('kind').$type<TicketKind>().notNull(),
    title: text('title').notNull(),
    status: text('status').$type<TicketStatus>().notNull(),
    parentId: integer('parent_id'),
    project: text('project'),
    originAdapterId: text('origin_adapter_id'),
    originChatId: text('origin_chat_id'),
    originMessageId: text('origin_message_id'),
    visibility: text('visibility')
      .$type<TicketVisibility>()
      .notNull()
      .default('owner'),
    mixed: integer('mixed', { mode: 'boolean' }).notNull().default(false),
    homeAdapterId: text('home_adapter_id'),
    homeChatId: text('home_chat_id'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    closedAt: integer('closed_at'),
  },
  (table) => [
    index('tickets_status').on(table.status, table.updatedAt),
    index('tickets_parent')
      .on(table.parentId)
      .where(sql`${table.parentId} is not null`),
    index('tickets_origin').on(table.originAdapterId, table.originChatId),
    index('tickets_home')
      .on(table.homeAdapterId, table.homeChatId)
      .where(sql`${table.homeChatId} is not null`),
  ],
);

export const projects = sqliteTable('projects', {
  name: text('name').primaryKey(),
  remoteUrl: text('remote_url').notNull(),
  defaultBranch: text('default_branch').notNull(),
  /** The default delivery mode of the project's runner jobs. */
  delivery: text('delivery').$type<DeliveryMode>().notNull().default('pr'),
  /** Whose git identity runner jobs commit with; null: the default. */
  commitIdentity: text('commit_identity').$type<CommitIdentity>(),
  /** The branch head the last reconciliation scanned. */
  lastHead: text('last_head'),
  createdAt: integer('created_at').notNull(),
});

export const ticketRelations = sqliteTable(
  'ticket_relations',
  {
    fromId: integer('from_id').notNull(),
    toId: integer('to_id').notNull(),
    kind: text('kind').$type<TicketRelationKind>().notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.fromId, table.toId, table.kind] }),
    index('ticket_relations_to').on(table.toId),
  ],
);

export const ticketEvents = sqliteTable(
  'ticket_events',
  {
    seq: integer('seq').primaryKey({ autoIncrement: true }),
    ticketId: integer('ticket_id').notNull(),
    at: integer('at').notNull(),
    kind: text('kind').$type<TicketEventKind>().notNull(),
    text: text('text').notNull(),
    data: text('data', { mode: 'json' }).$type<Record<string, unknown>>(),
    deliveredTo: text('delivered_to'),
  },
  (table) => [
    index('ticket_events_ticket').on(table.ticketId, table.seq),
    index('ticket_events_at').on(table.at),
  ],
);

export const ticketQuestions = sqliteTable(
  'ticket_questions',
  {
    ticketId: integer('ticket_id').notNull(),
    n: integer('n').notNull(),
    text: text('text').notNull(),
    proposal: text('proposal'),
    options: text('options', { mode: 'json' }).$type<TicketQuestionOption[]>(),
    category: text('category').$type<TicketQuestionCategory>(),
    checked: text('checked'),
    status: text('status').$type<TicketQuestionStatus>().notNull(),
    answer: text('answer'),
    messageRef: text('message_ref'),
    answerRef: text('answer_ref'),
    createdAt: integer('created_at').notNull(),
    closedAt: integer('closed_at'),
  },
  (table) => [
    primaryKey({ columns: [table.ticketId, table.n] }),
    index('ticket_questions_message')
      .on(table.messageRef)
      .where(sql`${table.messageRef} is not null`),
    index('ticket_questions_status').on(table.status),
  ],
);

export const ticketArtifacts = sqliteTable(
  'ticket_artifacts',
  {
    ticketId: integer('ticket_id').notNull(),
    kind: text('kind').$type<TicketArtifactKind>().notNull(),
    version: integer('version').notNull(),
    title: text('title').notNull(),
    body: text('body'),
    blobSha256: text('blob_sha256'),
    approvedAt: integer('approved_at'),
    approvedBy: text('approved_by'),
    createdAt: integer('created_at').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.ticketId, table.kind, table.version] }),
  ],
);

export const ticketPlan = sqliteTable(
  'ticket_plan',
  {
    ticketId: integer('ticket_id').notNull(),
    position: integer('position').notNull(),
    text: text('text').notNull(),
    status: text('status').$type<TicketPlanStatus>().notNull(),
  },
  (table) => [primaryKey({ columns: [table.ticketId, table.position] })],
);

export const ticketRemotes = sqliteTable(
  'ticket_remotes',
  {
    ticketId: integer('ticket_id').notNull(),
    provider: text('provider').notNull(),
    externalId: text('external_id').notNull(),
    url: text('url'),
    detailLevel: text('detail_level').notNull(),
    statusMap: text('status_map', { mode: 'json' }).$type<
      Record<string, string>
    >(),
    lastSyncedAt: integer('last_synced_at'),
    lastError: text('last_error'),
    externalChanged: integer('external_changed', { mode: 'boolean' })
      .notNull()
      .default(false),
  },
  (table) => [
    primaryKey({
      columns: [table.ticketId, table.provider, table.externalId],
    }),
  ],
);
