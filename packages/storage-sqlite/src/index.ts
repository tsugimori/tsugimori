import type {
  AdapterCursor,
  AdminEvent,
  AdminTaskFilter,
  AdminTaskSummary,
  ChatRef,
  CliAdditionsRecord,
  ContextBlock,
  JobEvent,
  JobRecord,
  PreviewCloseReason,
  PrincipalRef,
  ReplySystemMessage,
  ReplyTarget,
  TaskEvent,
  TaskExecution,
  TaskOutcome,
  TriggerDecision,
} from '@tsugimori/plugin-sdk';
import type {
  ActiveTaskRefs,
  AgentSession,
  AllowlistChange,
  ApprovalRecord,
  BotNotice,
  BotNoticeKind,
  ChatRecord,
  ChatRoute,
  ChatSummary,
  CommandScopeChat,
  ForgetCounts,
  ForgetMessage,
  ForgetOptions,
  ForgetQuery,
  GrantQuery,
  HistoryQuery,
  InboundRecord,
  IndexedSticker,
  MessageMetadata,
  MessageRecord,
  NewMessage,
  ProjectRecord,
  PromptRunRecord,
  PromptSessionRecord,
  RemovalRows,
  RemovalTarget,
  RunnerRecord,
  ScheduleAddress,
  ScheduleCondition,
  ScheduleRecord,
  ScheduleRun,
  ScheduleSummaryParts,
  SessionHistory,
  SessionMetric,
  SetupRun,
  SpeedTurnRecord,
  StandingGrantRecord,
  StickerDescription,
  Store,
  StoredGrant,
  StoredPreview,
  TaskRecord,
  TicketArtifact,
  TicketEvent,
  TicketFilter,
  TicketPlanItem,
  TicketQuestion,
  TicketRecord,
  TicketRelation,
  TicketStatus,
  ToolCallRecord,
  TraceSpan,
  TriggerMode,
  UpdateWatcher,
  UserRecord,
  WorkspaceSettings,
} from '@tsugimori/storage';
import type { SQLInputValue } from 'node:sqlite';

import {
  activeJobStatuses,
  errorDetail,
  finalJobStatuses,
} from '@tsugimori/plugin-sdk';
import {
  botNoticeTextKinds,
  isWorkChat,
  parseMirrorId,
  taskTraceLimit,
  workAdapterId,
} from '@tsugimori/storage';
import {
  and,
  asc,
  count,
  desc,
  eq,
  exists,
  getColumns,
  getTableName,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  max,
  min,
  ne,
  notInArray,
  notLike,
  or,
  sql,
} from 'drizzle-orm';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { drizzle } from 'drizzle-orm/node-sqlite';
import { migrate } from 'drizzle-orm/node-sqlite/migrator';
import { timingSafeEqual } from 'node:crypto';
import { closeSync, lstatSync, openSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

import { renameAdapters, renameAgents } from './adapter-rename.ts';
import {
  type DataMigrationNote,
  runDataMigrations,
} from './data-migrations.ts';
import {
  decodeRecord,
  decodeText,
  encodeRecord,
  encodeText,
} from './record-codec.ts';
import { pruneRecords, recordUsage } from './record-retention.ts';
import {
  adapterCursors,
  agentSessions,
  allowlistChanges,
  approvals,
  botNotices,
  chats,
  chatSummaries,
  chatSummaryVersions,
  contextBlobs,
  dataMigrations,
  grants,
  indexedStickers,
  jobEvents,
  jobs,
  loginExpiryNotices,
  messageEdits,
  messages,
  owners,
  pairingCodes,
  previews,
  projects,
  runners,
  runtimeSettings,
  scheduleRuns,
  schedules,
  sessionScope,
  setupRuns,
  setupSecrets,
  standingGrantRecords,
  stickerDescriptions,
  stickerFiles,
  stickerSets,
  taskEvents,
  taskRecords,
  tasks,
  taskTurns,
  ticketArtifacts,
  ticketEvents,
  ticketPlan,
  ticketQuestions,
  ticketRelations,
  tickets,
  toolCalls,
  traceSpans,
  triggerDecisions,
  unavailableCommandScopes,
  users,
  workspaceSettings,
} from './schema.ts';

const migrationsFolder = fileURLToPath(new URL('../drizzle', import.meta.url));

// Node 24 has these methods, but @types/node 24.13 does not declare them yet.
declare module 'node:sqlite' {
  interface DatabaseSync {
    deserialize(buffer: Uint8Array): void;
    serialize(): Uint8Array;
  }
}

function secureDatabaseFile(path: string) {
  if (path === ':memory:') return;
  try {
    closeSync(openSync(path, 'wx', 0o600));
  } catch (error) {
    if (
      !(error instanceof Error) ||
      !('code' in error) ||
      error.code !== 'EEXIST'
    )
      throw error;
    if (!lstatSync(path).isFile())
      throw new Error('Expected a regular SQLite database file');
  }
}

function chatScope(
  table:
    | typeof allowlistChanges
    | typeof chats
    | typeof chatSummaries
    | typeof messages
    | typeof agentSessions
    | typeof approvals
    | typeof grants
    | typeof jobs
    | typeof schedules
    | typeof tasks
    | typeof unavailableCommandScopes
    | typeof workspaceSettings,
  ref: ChatRef,
) {
  return and(eq(table.adapterId, ref.adapterId), eq(table.chatId, ref.chatId));
}

/**
 * Deletes the `outbound.send` and `outbound.edit` spans that recorded the
 * text of the given bot messages. A message moved by a chat migration keeps
 * the ID it had in the old chat. Returns the number of deleted spans.
 */
function forgetSentSpans(
  tx: Pick<Transaction, 'delete'>,
  ref: ChatRef,
  sent: readonly { messageId: string; migratedFromChatId: string | null }[],
) {
  const chats = new Map<string, string[]>();
  for (const { messageId, migratedFromChatId } of sent) {
    const chatId = migratedFromChatId || ref.chatId;
    chats.set(chatId, [...(chats.get(chatId) ?? []), messageId]);
  }
  let deleted = 0;
  for (const [chatId, messageIds] of chats)
    for (const chunk of chunked(messageIds))
      deleted += Number(
        tx
          .delete(traceSpans)
          .where(
            and(
              inArray(traceSpans.name, ['outbound.send', 'outbound.edit']),
              sql`json_extract(${traceSpans.attrs}, '$.adapterId') = ${ref.adapterId}`,
              sql`json_extract(${traceSpans.attrs}, '$.chatId') = ${chatId}`,
              sql`exists (select 1 from json_each(${traceSpans.attrs}, '$.parts') where json_extract(value, '$.messageId') in (${sql.join(
                chunk.map((id) => sql`${id}`),
                sql`, `,
              )}))`,
            ),
          )
          .run().changes,
      );
  return deleted;
}

function currentApproval(now: number) {
  return and(
    eq(approvals.status, 'pending'),
    or(isNull(approvals.expiresAt), gt(approvals.expiresAt, now)),
  );
}

function saveSummaryVersion(tx: Transaction, summary: ChatSummary) {
  tx.insert(chatSummaryVersions)
    .values({
      adapterId: summary.adapterId,
      chatId: summary.chatId,
      text: encodeRecord(summary.text),
      revision: summary.revision,
      throughSeq: summary.throughSeq,
      createdAt: summary.updatedAt ?? Date.now(),
    })
    .run();
}

function repairSummary(tx: Transaction, ref: ChatRef, seq: number) {
  const summary = tx
    .update(chatSummaries)
    .set({
      revision: sql`${chatSummaries.revision} + 1`,
      text: sql`case when ${chatSummaries.throughSeq} >= ${seq} then '' else ${chatSummaries.text} end`,
      throughSeq: sql`case when ${chatSummaries.throughSeq} >= ${seq} then 0 else ${chatSummaries.throughSeq} end`,
    })
    .where(chatScope(chatSummaries, ref))
    .returning()
    .get();
  if (summary?.text) saveSummaryVersion(tx, summary);
}

function readMessage<Row extends typeof messages.$inferSelect>({
  rawZ,
  ...row
}: Row) {
  return { ...row, raw: rawZ === null ? row.raw : decodeRecord(rawZ) };
}

/** Mirrors of one platform conversation, plus messages that are not mirrors. */
function fromSource(prefix: string | undefined) {
  if (prefix === undefined) return;
  return or(
    sql`instr(${messages.messageId}, '/') = 0`,
    sql`substr(${messages.messageId}, 1, ${prefix.length}) = ${prefix}`,
  );
}

function triggerDecision<T extends { ownerAuthorized: boolean }>({
  ownerAuthorized,
  ...row
}: T) {
  return { ...row, ...(ownerAuthorized && { ownerAuthorized }) };
}

function visibleToAgent(
  incognitoId: number | null,
  incognitoThreadId?: number,
) {
  if (incognitoThreadId !== undefined)
    return eq(messages.incognitoId, incognitoThreadId);
  return incognitoId === null
    ? isNull(messages.incognitoId)
    : and(
        gte(messages.seq, incognitoId),
        or(isNull(messages.incognitoId), eq(messages.incognitoId, incognitoId)),
      );
}

type ReplyVisibility = 'background' | 'explicit';
type MessageVisibility =
  | {
      incognitoId: number | null;
      incognitoThreadId?: number;
      reply?: 'background';
    }
  | { incognitoId?: never; reply: 'explicit' };

// Children precede their parents so platform cleanup can keep foreign keys on.
const platformTables = [
  approvals,
  grants,
  messages,
  chatSummaries,
  agentSessions,
  tasks,
  schedules,
  jobs,
  previews,
  workspaceSettings,
  setupSecrets,
  botNotices,
  unavailableCommandScopes,
  users,
  owners,
  adapterCursors,
  pairingCodes,
  standingGrantRecords,
  allowlistChanges,
  chats,
] as const;

const activeTaskStatuses = ['queued', 'running', 'sending'] as const;
const activeScheduleStatuses = ['active', 'paused'] as const;

/** Stored texts of the commands that start a new agent session. */
const sessionStartCommands = [
  '/new',
  '/incognito',
  '/incognito on',
  '/incognito off',
];
/** Upper bound on the reply chain hops `/forgot thread` follows. */
const forgetChainLimit = 1_000;

/** Splits values to stay below SQLite's bound parameter limit. */
function chunked<T>(values: readonly T[], size = 500) {
  const chunks: T[][] = [];
  for (let index = 0; index < values.length; index += size)
    chunks.push(values.slice(index, index + size));
  return chunks;
}

function setupScope({ category, id }: RemovalTarget) {
  return inArray(setupRuns.id, [
    JSON.stringify(['add', category, id]),
    JSON.stringify(['login', category, id]),
  ]);
}

function refsMatch(
  table:
    typeof tasks | typeof schedules | typeof chats | typeof workspaceSettings,
  refs: readonly ChatRef[],
) {
  return sql`exists (select 1 from json_each(${JSON.stringify(refs)})
    where json_extract(value, '$.adapterId') = ${table.adapterId}
      and json_extract(value, '$.chatId') = ${table.chatId})`;
}

function platformJobEvents(
  db: Pick<ReturnType<typeof createDatabase>['db'], 'select'>,
  id: string,
) {
  return inArray(
    jobEvents.jobId,
    db.select({ id: jobs.id }).from(jobs).where(eq(jobs.adapterId, id)),
  );
}

function platformDependents(
  db: Pick<ReturnType<typeof createDatabase>['db'], 'select'>,
  id: string,
) {
  const taskIds = db
    .select({ id: tasks.id })
    .from(tasks)
    .where(eq(tasks.adapterId, id));
  const scheduleIds = db
    .select({ id: schedules.id })
    .from(schedules)
    .where(eq(schedules.adapterId, id));
  return {
    runs: inArray(scheduleRuns.scheduleId, scheduleIds),
    calls: inArray(toolCalls.taskId, taskIds),
    spans: or(
      sql`json_extract(${traceSpans.attrs}, '$.adapterId') = ${id}`,
      inArray(sql`json_extract(${traceSpans.attrs}, '$.taskId')`, taskIds),
      inArray(
        sql`json_extract(${traceSpans.attrs}, '$.scheduleId')`,
        scheduleIds,
      ),
    ),
  };
}

function createDatabase(path: string, snapshot?: Uint8Array) {
  if (snapshot && path !== ':memory:')
    throw new Error('A snapshot opens only an in-memory database');
  secureDatabaseFile(path);
  const sqlite = new DatabaseSync(path, { timeout: 5_000 });
  try {
    if (snapshot) sqlite.deserialize(snapshot);
    sqlite.exec('PRAGMA journal_mode = WAL');
    const db = drizzle({ client: sqlite });
    migrate(db, { migrationsFolder });
    return { db, sqlite };
  } catch (error) {
    sqlite.close();
    throw error;
  }
}

type Transaction = Parameters<
  Parameters<ReturnType<typeof createDatabase>['db']['transaction']>[0]
>[0];

function scheduleRecord({
  failureReason,
  operatorDeliveryApproval,
  operatorMutation,
  ...row
}: typeof schedules.$inferSelect): ScheduleRecord {
  return {
    ...row,
    ...(failureReason != null && { failureReason }),
    ...(operatorDeliveryApproval != null && { operatorDeliveryApproval }),
    ...(operatorMutation != null && { operatorMutation }),
  };
}

function scheduleVersion(schedule: ScheduleRecord) {
  return [
    eq(schedules.adapterId, schedule.adapterId),
    eq(schedules.chatId, schedule.chatId),
    eq(schedules.action, schedule.action),
    eq(schedules.address, schedule.address),
    eq(schedules.createdBy, schedule.createdBy),
    eq(schedules.mentions, schedule.mentions),
    eq(schedules.missed, schedule.missed),
    eq(schedules.target, schedule.target),
    eq(schedules.timezone, schedule.timezone),
    eq(schedules.trigger, schedule.trigger),
    sql`${schedules.deliveryApprovedBy} is ${schedule.deliveryApprovedBy}`,
    sql`${schedules.operatorDeliveryApproval} is ${schedule.operatorDeliveryApproval ?? null}`,
    schedule.operatorMutation
      ? eq(schedules.operatorMutation, schedule.operatorMutation)
      : isNull(schedules.operatorMutation),
  ];
}

function readdressSchedule(
  schedule: ScheduleRecord,
  resolve: (chatId: string) => string,
) {
  const chatId = resolve(schedule.chatId);
  const resolveOther = (id: string) =>
    id === schedule.chatId ? chatId : resolve(id);
  const addressId = resolveOther(schedule.address.chatId);
  const targetId =
    schedule.target.chatId === schedule.address.chatId
      ? addressId
      : resolveOther(schedule.target.chatId);
  if (
    chatId === schedule.chatId &&
    addressId === schedule.address.chatId &&
    targetId === schedule.target.chatId
  )
    return schedule;
  return {
    ...schedule,
    chatId,
    address: { ...schedule.address, chatId: addressId },
    target: { ...schedule.target, chatId: targetId },
  };
}

function moveSummary(tx: Transaction, previous: ChatRef, next: ChatRef) {
  const read = (chat: ChatRef) =>
    tx.select().from(chatSummaries).where(chatScope(chatSummaries, chat)).get();
  const before = read(previous);
  const current = read(next);
  if (!before && !current) return;
  const firstUncovered = (chat: ChatRef, throughSeq: number) =>
    tx
      .select({ seq: min(messages.seq) })
      .from(messages)
      .where(
        and(
          chatScope(messages, chat),
          gt(messages.seq, throughSeq),
          eq(messages.deleted, false),
        ),
      )
      .get()?.seq ?? Infinity;
  const uncoveredBefore = firstUncovered(previous, before?.throughSeq ?? 0);
  if (!before && uncoveredBefore === Infinity) return;
  const uncoveredCurrent = firstUncovered(next, current?.throughSeq ?? 0);
  const merged = {
    text: [...new Set([before?.text, current?.text].filter(Boolean))].join(
      '\n\n',
    ),
    throughSeq: Math.min(
      Math.max(before?.throughSeq ?? 0, current?.throughSeq ?? 0),
      uncoveredBefore - 1,
      uncoveredCurrent - 1,
    ),
    revision: Math.max(before?.revision ?? 0, current?.revision ?? 0) + 1,
    updatedAt:
      Math.max(before?.updatedAt ?? 0, current?.updatedAt ?? 0) || null,
  };
  tx.insert(chatSummaries)
    .values({ ...next, ...merged })
    .onConflictDoUpdate({
      target: [chatSummaries.adapterId, chatSummaries.chatId],
      set: merged,
    })
    .run();
  if (merged.text) saveSummaryVersion(tx, { ...next, ...merged });
  tx.delete(chatSummaries).where(chatScope(chatSummaries, previous)).run();
}

function moveChatState(tx: Transaction, ref: ChatRef, chatId: string) {
  const next = { adapterId: ref.adapterId, chatId };
  const pending = tx
    .select()
    .from(approvals)
    .where(
      and(
        eq(approvals.adapterId, ref.adapterId),
        eq(approvals.status, 'pending'),
      ),
    )
    .all();
  const moveSchedule = (schedule: ScheduleRecord) =>
    readdressSchedule(schedule, (id) => (id === ref.chatId ? chatId : id));
  for (const approval of pending) {
    const movedPrompt = approval.chatId === ref.chatId;
    const continuation = approval.continuation;
    const { resource } = approval;
    const movedResource =
      resource.type === 'chat' &&
      resource.adapterId === ref.adapterId &&
      resource.chatId === ref.chatId;
    const change =
      continuation?.kind === 'schedule' ? continuation.change : undefined;
    const schedule = change && moveSchedule(change.schedule);
    const previous = change?.previous && moveSchedule(change.previous);
    const movedSchedule =
      schedule !== change?.schedule || previous !== change?.previous;
    if (!movedPrompt && !movedResource && !movedSchedule) continue;
    const prompt =
      movedPrompt && approval.promptMessageId
        ? tx
            .select({ text: messages.text })
            .from(messages)
            .where(
              and(
                chatScope(messages, ref),
                eq(messages.direction, 'outbound'),
                eq(messages.messageId, approval.promptMessageId),
                eq(messages.migratedFromChatId, ''),
              ),
            )
            .get()?.text
        : undefined;
    tx.update(approvals)
      .set({
        chatId: movedPrompt ? chatId : undefined,
        promptMessageId: movedPrompt ? null : undefined,
        migratedPrompt: prompt,
        continuation:
          movedSchedule && schedule
            ? { kind: 'schedule', change: { ...change, schedule, previous } }
            : undefined,
        resource: movedResource ? { ...resource, chatId } : undefined,
      })
      .where(eq(approvals.id, approval.id))
      .run();
  }

  const addressId = sql`json_extract(${schedules.address}, '$.chatId')`;
  const targetId = sql`json_extract(${schedules.target}, '$.chatId')`;
  tx.update(schedules)
    .set({
      chatId: sql`case when ${schedules.chatId} = ${ref.chatId} then ${chatId} else ${schedules.chatId} end`,
      address: sql`case when ${addressId} = ${ref.chatId} then json_set(${schedules.address}, '$.chatId', ${chatId}) else ${schedules.address} end`,
      target: sql`case when ${targetId} = ${ref.chatId} then json_set(${schedules.target}, '$.chatId', ${chatId}) else ${schedules.target} end`,
    })
    .where(
      and(
        eq(schedules.adapterId, ref.adapterId),
        or(
          eq(schedules.chatId, ref.chatId),
          eq(addressId, ref.chatId),
          eq(targetId, ref.chatId),
        ),
      ),
    )
    .run();

  tx.update(tasks)
    .set({
      chatId,
      sourceChatId: sql`coalesce(${tasks.sourceChatId}, ${ref.chatId})`,
    })
    .where(chatScope(tasks, ref))
    .run();
  tx.update(jobs).set({ chatId }).where(chatScope(jobs, ref)).run();
  moveSummary(tx, ref, next);
  tx.update(messages)
    .set({
      chatId,
      migratedFromChatId: sql`case when ${messages.migratedFromChatId} = '' then ${ref.chatId} else ${messages.migratedFromChatId} end`,
    })
    .where(chatScope(messages, ref))
    .run();

  const sessions = tx
    .select()
    .from(agentSessions)
    .where(chatScope(agentSessions, ref))
    .all();
  for (const session of sessions)
    tx.insert(agentSessions)
      .values({
        ...session,
        ...next,
        scopeChatId: session.scopeChatId ?? ref.chatId,
      })
      .onConflictDoNothing()
      .run();
  tx.delete(agentSessions).where(chatScope(agentSessions, ref)).run();
}

function saveUser(
  db: Pick<ReturnType<typeof createDatabase>['db'], 'insert'>,
  user: Omit<UserRecord, 'username'> & Partial<Pick<UserRecord, 'username'>>,
) {
  const insert = db.insert(users).values(user);
  if (user.display === null && user.username === undefined) {
    insert.onConflictDoNothing().run();
  } else {
    insert
      .onConflictDoUpdate({
        target: [users.adapterId, users.userId],
        set: { display: user.display ?? undefined, username: user.username },
      })
      .run();
  }
}

type TaskTraceStats = {
  cachedInputTokens: number | null;
  cacheWriteTokens: number | null;
  contextTokens: number | null;
  error: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  silent: number | null;
  toolSpans: number;
};

export class SqliteStore implements Store {
  readonly #db;
  readonly #sqlite;
  readonly #path: string;
  #migrationNotes: readonly DataMigrationNote[] = [];
  #scheduleSummaryWording?: (
    parts: ScheduleSummaryParts,
    endedAt: number,
  ) => string;
  readonly #adminListeners = new Set<(event: AdminEvent) => void>();

  subscribeAdmin(listener: (event: AdminEvent) => void) {
    this.#adminListeners.add(listener);
    return () => {
      this.#adminListeners.delete(listener);
    };
  }

  #publish(event: AdminEvent) {
    for (const listener of this.#adminListeners) {
      try {
        listener(event);
      } catch (error) {
        // Listeners are gateway code with no secrets in their failures, and
        // the store has no redactor.
        console.error(
          JSON.stringify({
            level: 'error',
            event: 'admin.listener_failed',
            error: errorDetail(error),
          }),
        );
      }
    }
  }

  #publishTask(task: TaskRecord) {
    const {
      adapterId,
      chatId,
      id,
      status,
      agentId,
      model,
      startedAt,
      finishedAt,
    } = task;
    this.#publish({
      kind: 'task',
      adapterId,
      chatId,
      id,
      status,
      agentId,
      model,
      startedAt,
      endedAt: finishedAt,
    });
  }

  #publishTool({
    taskId,
    seq,
    name,
    startedAt,
    endedAt,
    status,
  }: Pick<
    ToolCallRecord,
    'taskId' | 'seq' | 'name' | 'startedAt' | 'endedAt' | 'status'
  >) {
    this.#publish({
      kind: 'tool',
      taskId,
      seq,
      name,
      startedAt,
      endedAt,
      status,
    });
  }

  #publishApproval({ adapterId, chatId, id, status }: ApprovalRecord) {
    this.#publish({ kind: 'approval', adapterId, chatId, id, status });
  }

  #publishSchedule(id: string) {
    if (!this.#adminListeners.size) return;
    const schedule = this.getSchedule(id);
    if (schedule)
      this.#publish({
        kind: 'schedule',
        id,
        status: schedule.status,
        lastRun: this.adminLastScheduleRun(id),
      });
  }

  backup(path: string) {
    closeSync(openSync(path, 'wx', 0o600));
    this.#sqlite.prepare('VACUUM INTO ?').run(path);
  }

  instanceSetupRuns(target: RemovalTarget) {
    return this.#db.select().from(setupRuns).where(setupScope(target)).all();
  }

  releaseRemoval(id: string, lease: string) {
    this.#db
      .delete(setupRuns)
      .where(and(eq(setupRuns.id, id), eq(setupRuns.lease, lease)))
      .run();
  }

  #agentRemoval(id: string, fileRoutes: readonly ChatRef[]) {
    const byAgent = eq(chats.agentId, id);
    const workspaceRoute = sql`json_extract(${workspaceSettings.settings}, '$.agent.id') = ${id}`;
    const settings = this.#db
      .select({
        adapterId: workspaceSettings.adapterId,
        chatId: workspaceSettings.chatId,
      })
      .from(workspaceSettings)
      .where(workspaceRoute)
      .all();
    const routes = this.#db
      .select({
        adapterId: chats.adapterId,
        chatId: chats.chatId,
      })
      .from(chats)
      .where(
        or(
          byAgent,
          and(
            isNull(chats.agentId),
            refsMatch(chats, [...fileRoutes, ...settings]),
          ),
        ),
      )
      .all();
    const activeTasks = and(
      inArray(tasks.status, activeTaskStatuses),
      or(
        eq(tasks.agentId, id),
        and(
          eq(tasks.status, 'queued'),
          isNull(tasks.agentId),
          refsMatch(tasks, routes),
        ),
      ),
    );
    const activeSchedules = and(
      inArray(schedules.status, activeScheduleStatuses),
      sql`json_extract(${schedules.action}, '$.kind') = 'agent'`,
      refsMatch(schedules, routes),
    );
    const agentTasks = this.#db
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.agentId, id));
    const calls = inArray(toolCalls.taskId, agentTasks);
    const pendingApprovals = and(
      eq(approvals.status, 'pending'),
      inArray(
        approvals.taskId,
        this.#db
          .select({ id: tasks.id })
          .from(tasks)
          .where(eq(tasks.agentId, id)),
      ),
    );
    return {
      calls,
      activeSchedules,
      activeTasks,
      pendingApprovals,
      routes,
      settings,
      workspaceRoute,
    };
  }

  inspectInstanceData(
    target: RemovalTarget,
    fileRoutes: readonly ChatRef[],
  ): RemovalRows {
    const { id } = target;
    const db = this.#db;
    const setupCount = db.$count(setupRuns, setupScope(target)).sync();
    if (target.category === 'agent') {
      const {
        activeSchedules,
        activeTasks,
        calls,
        pendingApprovals,
        routes,
        settings,
      } = this.#agentRemoval(id, fileRoutes);
      return {
        chats: [],
        counts: {
          agent_sessions: db
            .$count(agentSessions, eq(agentSessions.agentId, id))
            .sync(),
          setup_runs: setupCount,
          chat_session_pointers: db
            .$count(chats, eq(chats.sessionAgentId, id))
            .sync(),
          pending_approvals: db.$count(approvals, pendingApprovals).sync(),
          tool_calls: db.$count(toolCalls, calls).sync(),
        },
        routes,
        schedules: db
          .select({ id: schedules.id })
          .from(schedules)
          .where(activeSchedules)
          .orderBy(schedules.id)
          .all()
          .map((row) => row.id),
        tasks: db
          .select({ id: tasks.id })
          .from(tasks)
          .where(activeTasks)
          .orderBy(tasks.id)
          .all()
          .map((row) => row.id),
        workspaceSettings: settings,
      };
    }
    const { calls, runs, spans } = platformDependents(db, id);
    return {
      chats: db
        .select({ chatId: chats.chatId })
        .from(chats)
        .where(eq(chats.adapterId, id))
        .orderBy(chats.chatId)
        .all()
        .map((row) => row.chatId),
      counts: {
        ...Object.fromEntries(
          platformTables.map((table) => [
            getTableName(table),
            db.$count(table, eq(table.adapterId, id)).sync(),
          ]),
        ),
        schedule_runs: db.$count(scheduleRuns, runs).sync(),
        setup_runs: setupCount,
        trace_spans: db.$count(traceSpans, spans).sync(),
        tool_calls: db.$count(toolCalls, calls).sync(),
        job_events: db.$count(jobEvents, platformJobEvents(db, id)).sync(),
      },
      routes: [],
      schedules: db
        .select({ id: schedules.id })
        .from(schedules)
        .where(
          and(
            eq(schedules.adapterId, id),
            inArray(schedules.status, activeScheduleStatuses),
          ),
        )
        .orderBy(schedules.id)
        .all()
        .map((row) => row.id),
      tasks: db
        .select({ id: tasks.id })
        .from(tasks)
        .where(
          and(
            eq(tasks.adapterId, id),
            inArray(tasks.status, activeTaskStatuses),
          ),
        )
        .orderBy(tasks.id)
        .all()
        .map((row) => row.id),
      workspaceSettings: [],
    };
  }

  deleteInstanceData(
    target: RemovalTarget,
    fileRoutes: readonly ChatRef[],
    now: number,
  ) {
    const { id } = target;
    return this.#db.transaction<Record<string, number>>(
      (tx) => {
        const changed = (result: { changes: number | bigint }) =>
          Number(result.changes);
        const setupCount = changed(
          tx.delete(setupRuns).where(setupScope(target)).run(),
        );
        if (target.category === 'agent') {
          const {
            activeSchedules,
            activeTasks,
            calls,
            pendingApprovals,
            routes,
            workspaceRoute,
          } = this.#agentRemoval(id, fileRoutes);
          const updates: Record<string, number> = {
            setup_runs: setupCount,
            tool_calls: changed(tx.delete(toolCalls).where(calls).run()),
            agent_sessions: changed(
              tx
                .delete(agentSessions)
                .where(eq(agentSessions.agentId, id))
                .run(),
            ),
            chat_session_pointers: changed(
              tx
                .update(chats)
                .set({ sessionAgentId: null, sessionModel: null })
                .where(eq(chats.sessionAgentId, id))
                .run(),
            ),
            chats: changed(
              tx
                .update(chats)
                .set({
                  agentId: null,
                  model: null,
                  serviceTier: null,
                  thinking: null,
                })
                .where(refsMatch(chats, routes))
                .run(),
            ),
            chat_workspace_settings: changed(
              tx
                .update(workspaceSettings)
                .set({
                  settings: sql`json_remove(${workspaceSettings.settings}, '$.agent')`,
                })
                .where(workspaceRoute)
                .run(),
            ),
            approvals: this.#keepScheduleSummaries(
              tx
                .update(approvals)
                .set({ status: 'cancelled', decidedAt: now })
                .where(pendingApprovals)
                .returning()
                .all(),
            ).length,
            schedules: changed(
              tx
                .update(schedules)
                .set({ status: 'cancelled', nextDueAt: null })
                .where(activeSchedules)
                .run(),
            ),
            tasks: changed(
              tx
                .update(tasks)
                .set({
                  finishedAt: now,
                  status: sql`case when ${tasks.status} = 'sending' then 'delivery-unknown' else 'cancelled' end`,
                })
                .where(activeTasks)
                .run(),
            ),
          };
          return updates;
        }
        // These records follow the platform's messages and summaries. They do not
        // participate in the confirmation fingerprint, which can itself record a decision.
        tx.delete(triggerDecisions)
          .where(eq(triggerDecisions.adapterId, id))
          .run();
        tx.delete(chatSummaryVersions)
          .where(eq(chatSummaryVersions.adapterId, id))
          .run();
        const { calls, runs, spans } = platformDependents(tx, id);
        const deleted = {
          schedule_runs: changed(tx.delete(scheduleRuns).where(runs).run()),
          setup_runs: setupCount,
          trace_spans: changed(tx.delete(traceSpans).where(spans).run()),
          tool_calls: changed(tx.delete(toolCalls).where(calls).run()),
          job_events: changed(
            tx.delete(jobEvents).where(platformJobEvents(tx, id)).run(),
          ),
        };
        return {
          ...deleted,
          ...Object.fromEntries(
            platformTables.map((table) => [
              getTableName(table),
              changed(tx.delete(table).where(eq(table.adapterId, id)).run()),
            ]),
          ),
        };
      },
      { behavior: 'immediate' },
    );
  }

  claimSetupRun(run: SetupRun, now: number, sameActor = false) {
    return this.#db.transaction(
      (tx) => {
        if (
          tx
            .select({ id: setupRuns.id })
            .from(setupRuns)
            .where(
              and(
                gt(setupRuns.leaseUntil, now),
                run.mode === 'remove'
                  ? or(
                      run.category === 'ingress' || run.category === 'plugin'
                        ? undefined
                        : setupScope({
                            category: run.category,
                            id: run.draft.entry.id,
                          }),
                      eq(setupRuns.mode, 'remove'),
                    )
                  : or(
                      inArray(setupRuns.mode, ['add', 'login']),
                      eq(
                        setupRuns.id,
                        JSON.stringify([
                          'remove',
                          run.category,
                          run.draft.entry.id,
                        ]),
                      ),
                    ),
              ),
            )
            .get()
        )
          return;
        const existing = tx
          .select()
          .from(setupRuns)
          .where(eq(setupRuns.id, run.id))
          .get();
        if (
          sameActor &&
          existing &&
          existing.status === 'pending' &&
          (!existing.draft.delegated ||
            !isDeepStrictEqual(existing.draft.startedBy, run.draft.startedBy))
        )
          return;
        const claimed =
          existing?.status === 'pending' &&
          (run.category !== 'ingress' ||
            existing.draft.entry.kind === run.draft.entry.kind)
            ? {
                ...existing,
                draft: {
                  ...existing.draft,
                  startedBy: run.draft.startedBy,
                  delegated: run.draft.delegated,
                },
                lease: run.lease,
                leaseUntil: run.leaseUntil,
              }
            : run;
        tx.insert(setupRuns)
          .values(claimed)
          .onConflictDoUpdate({ target: setupRuns.id, set: claimed })
          .run();
        return claimed;
      },
      { behavior: 'immediate' },
    );
  }

  getSetupRun(id: string) {
    return this.#db.select().from(setupRuns).where(eq(setupRuns.id, id)).get();
  }

  saveSetupRun(run: SetupRun, lease: string) {
    return (
      this.#db
        .update(setupRuns)
        .set(run)
        .where(and(eq(setupRuns.id, run.id), eq(setupRuns.lease, lease)))
        .run().changes === 1
    );
  }

  markSetupSecret(ref: ChatRef, messageId: string) {
    this.#db
      .insert(setupSecrets)
      .values({ ...ref, messageId })
      .onConflictDoNothing()
      .run();
  }

  recordBotNotice({ text, ...notice }: BotNotice) {
    const kept = botNoticeTextKinds.has(notice.kind) ? text : null;
    this.#db
      .insert(botNotices)
      .values({ ...notice, text: kept })
      .onConflictDoUpdate({
        target: [botNotices.adapterId, botNotices.chatId, botNotices.messageId],
        set: { kind: notice.kind, text: kept, updatedAt: notice.updatedAt },
      })
      .run();
  }

  getReplyTarget(ref: ChatRef, messageId: string, migratedFromChatId?: string) {
    const { adapterId, chatId } = ref;
    const migrated =
      migratedFromChatId === undefined
        ? sql``
        : sql` AND migrated_from_chat_id = ${migratedFromChatId}`;
    // A stored message wins over a notice with the same ID.
    const row = this.#db.get<{
      albumId: string | null;
      deleted: number;
      direction: MessageRecord['direction'];
      incognitoId: number | null;
      kind: BotNoticeKind | null;
      metadata: string | null;
      migratedFromChatId: string;
      recordedAt: number | null;
      replyTo: string | null;
      revision: number;
      seq: number;
      text: string | null;
      threadId: string | null;
      ticketId: number | null;
      userId: string | null;
    }>(sql`
      SELECT * FROM (
        SELECT 0 AS source, seq, incognito_id AS incognitoId,
          migrated_from_chat_id AS migratedFromChatId, direction,
          user_id AS userId, reply_to AS replyTo, thread_id AS threadId, text,
          revision, deleted, recorded_at AS recordedAt, album_id AS albumId,
          metadata, ticket_id AS ticketId, NULL AS kind
        FROM messages
        WHERE adapter_id = ${adapterId} AND chat_id = ${chatId}
          AND message_id = ${messageId}${migrated}
        UNION ALL
        SELECT 1, 0, NULL, '', 'outbound', NULL, NULL, NULL, text, 0, 0,
          updated_at, NULL, NULL, NULL, kind
        FROM bot_notices
        WHERE adapter_id = ${adapterId} AND chat_id = ${chatId}
          AND message_id = ${messageId}
          AND ${migratedFromChatId ?? ''} = ''
      )
      ORDER BY source, migratedFromChatId, direction LIMIT 1
    `);
    if (!row) return;
    const { kind, metadata, deleted, text, ...rest } = row;
    return {
      ...rest,
      adapterId,
      chatId,
      messageId,
      raw: null,
      deleted: Boolean(deleted),
      text: text ?? '',
      metadata: kind
        ? {
            botMessage: true,
            forwarded: false,
            botNotice: { kind, saved: text !== null },
          }
        : metadata === null
          ? null
          : (JSON.parse(metadata) as MessageMetadata),
    } satisfies MessageRecord;
  }

  isSetupSecret(ref: ChatRef, messageId: string, migratedFromChatId = '') {
    const { adapterId, chatId } = ref;
    return Boolean(
      this.#db
        .select({ messageId: setupSecrets.messageId })
        .from(setupSecrets)
        .where(
          and(
            eq(setupSecrets.adapterId, adapterId),
            or(
              eq(setupSecrets.chatId, chatId),
              migratedFromChatId
                ? eq(setupSecrets.chatId, migratedFromChatId)
                : undefined,
            ),
            eq(setupSecrets.messageId, messageId),
          ),
        )
        .get(),
    );
  }

  isStickerSetBlocked(name: string) {
    return (
      this.#db
        .select({ blocked: stickerSets.blocked })
        .from(stickerSets)
        .where(eq(stickerSets.name, name))
        .get()?.blocked === true
    );
  }

  hasStickerSet(name: string, botId: string) {
    return (
      this.#db
        .select({ botId: stickerFiles.botId })
        .from(stickerFiles)
        .where(
          and(eq(stickerFiles.botId, botId), eq(stickerFiles.setName, name)),
        )
        .get() !== undefined
    );
  }

  getStickerDescriptions(name: string) {
    return this.#db
      .select({
        description: indexedStickers.description,
        uniqueId: indexedStickers.uniqueId,
      })
      .from(indexedStickers)
      .where(eq(indexedStickers.setName, name))
      .all();
  }

  getIndexedSticker(name: string, uniqueId: string) {
    return this.#db
      .select({
        description: indexedStickers.description,
        emoji: indexedStickers.emoji,
      })
      .from(indexedStickers)
      .innerJoin(stickerSets, eq(stickerSets.name, indexedStickers.setName))
      .where(
        and(
          eq(indexedStickers.setName, name),
          eq(indexedStickers.uniqueId, uniqueId),
          eq(stickerSets.blocked, false),
        ),
      )
      .get();
  }

  getStickerDescription(platformKind: string, stickerId: string) {
    const row = this.#db
      .select()
      .from(stickerDescriptions)
      .where(
        and(
          eq(stickerDescriptions.platformKind, platformKind),
          eq(stickerDescriptions.stickerId, stickerId),
        ),
      )
      .get();
    if (row)
      return {
        ...row,
        emoji: row.emoji ?? undefined,
        keywords: row.keywords ?? undefined,
      };
  }

  saveStickerDescription(sticker: StickerDescription) {
    this.#db
      .insert(stickerDescriptions)
      .values(sticker)
      .onConflictDoNothing()
      .run();
  }

  countStickerDescriptions() {
    return this.#db.select({ count: count() }).from(stickerDescriptions).get()!
      .count;
  }

  saveStickerSet(
    name: string,
    botId: string,
    source: ChatRef,
    stickers: readonly IndexedSticker[],
  ) {
    return this.#db.transaction((tx) => {
      const set = tx
        .select()
        .from(stickerSets)
        .where(eq(stickerSets.name, name))
        .get();
      if (set?.blocked || !stickers.length) return false;
      if (!set?.sourceAdapterId) {
        const sourceFields = {
          sourceAdapterId: source.adapterId,
          sourceChatId: source.chatId,
        };
        tx.insert(stickerSets)
          .values({ name, ...sourceFields })
          .onConflictDoUpdate({ target: stickerSets.name, set: sourceFields })
          .run();
      }
      for (const { fileId, ...sticker } of stickers) {
        tx.insert(indexedStickers)
          .values({ setName: name, ...sticker })
          .onConflictDoNothing()
          .run();
        tx.insert(stickerFiles)
          .values({ botId, setName: name, uniqueId: sticker.uniqueId, fileId })
          .onConflictDoUpdate({
            target: [
              stickerFiles.botId,
              stickerFiles.setName,
              stickerFiles.uniqueId,
            ],
            set: { fileId },
          })
          .run();
      }
      return true;
    });
  }

  searchStickers(botId: string, query: string, limit: number) {
    const terms = query.toLowerCase().split(/\s+/u).filter(Boolean);
    const keywords =
      terms.length > 1
        ? terms.filter(
            (term) =>
              [...term].length >= 2 || /[\p{Emoji}--\p{ASCII}]/v.test(term),
          )
        : terms;
    const searchText = sql`lower(${indexedStickers.description} || ' ' || coalesce(${indexedStickers.emoji}, '') || ' ' || ${stickerSets.name})`;
    const matchCount = keywords.length
      ? sql.join(
          keywords.map((term) => sql`(instr(${searchText}, ${term}) > 0)`),
          sql` + `,
        )
      : undefined;
    return this.#db
      .select({
        fileId: stickerFiles.fileId,
        emoji: indexedStickers.emoji,
        description: indexedStickers.description,
      })
      .from(stickerFiles)
      .innerJoin(
        indexedStickers,
        and(
          eq(indexedStickers.setName, stickerFiles.setName),
          eq(indexedStickers.uniqueId, stickerFiles.uniqueId),
        ),
      )
      .innerJoin(stickerSets, eq(stickerSets.name, indexedStickers.setName))
      .where(
        and(
          eq(stickerFiles.botId, botId),
          eq(stickerSets.blocked, false),
          matchCount && sql`${matchCount} > 0`,
        ),
      )
      .orderBy(
        ...(matchCount ? [desc(matchCount)] : []),
        stickerFiles.setName,
        stickerFiles.uniqueId,
      )
      .limit(limit)
      .all()
      .map(({ fileId, emoji, description }) => ({
        fileId,
        emoji: emoji ?? undefined,
        description,
      }));
  }

  listStickerSets() {
    return this.#db
      .select({
        name: stickerSets.name,
        count: count(indexedStickers.uniqueId),
        blocked: stickerSets.blocked,
      })
      .from(stickerSets)
      .leftJoin(indexedStickers, eq(stickerSets.name, indexedStickers.setName))
      .groupBy(stickerSets.name)
      .orderBy(stickerSets.name)
      .all();
  }

  setStickerSetBlocked(name: string, blocked: boolean) {
    this.#db
      .insert(stickerSets)
      .values({ name, blocked })
      .onConflictDoUpdate({ target: stickerSets.name, set: { blocked } })
      .run();
  }

  deploymentBusy(now: number) {
    return Boolean(
      this.#db
        .select({ id: tasks.id })
        .from(tasks)
        .where(inArray(tasks.status, ['queued', 'running', 'sending']))
        .get() ||
      this.#db
        .select({ id: setupRuns.id })
        .from(setupRuns)
        .where(
          and(eq(setupRuns.status, 'pending'), gt(setupRuns.leaseUntil, now)),
        )
        .get(),
    );
  }

  autoUpdateEnabled() {
    return (
      this.#db
        .select({ enabled: runtimeSettings.enabled })
        .from(runtimeSettings)
        .where(eq(runtimeSettings.key, 'auto_update'))
        .get()?.enabled ?? false
    );
  }

  setAutoUpdate(enabled: boolean) {
    this.#db
      .insert(runtimeSettings)
      .values({ key: 'auto_update', enabled })
      .onConflictDoUpdate({ target: runtimeSettings.key, set: { enabled } })
      .run();
  }

  deploymentDatabase() {
    return this.#path;
  }

  deploymentSchemaMatches() {
    const expected = readMigrationFiles({ migrationsFolder });
    const actual = this.#sqlite
      .prepare('SELECT name, hash FROM __drizzle_migrations')
      .all();
    const hashes = new Map(actual.map(({ name, hash }) => [name, hash]));
    return (
      actual.length === expected.length &&
      expected.every(({ hash, name }) => hashes.get(name!) === hash)
    );
  }

  /**
   * Opens the database at `path`. An in-memory database may start from a
   * `snapshot()` of another store, which skips migrating it from scratch.
   */
  constructor(path: string, { snapshot }: { snapshot?: Uint8Array } = {}) {
    this.#path = path;
    const { db, sqlite } = createDatabase(path, snapshot);
    this.#db = db;
    this.#sqlite = sqlite;
    try {
      this.#migrationNotes = db.transaction((tx) => runDataMigrations(tx), {
        behavior: 'immediate',
      });
      // Earlier releases recorded the chat alias without moving conversation state.
      db.transaction(
        (tx) => {
          for (const chat of tx
            .select()
            .from(chats)
            .where(isNotNull(chats.migratedToChatId))
            .all()) {
            if (chat.migratedToChatId)
              this.#migrateChat(
                tx,
                chat,
                chat.migratedToChatId,
                undefined,
                true,
              );
          }
        },
        { behavior: 'immediate' },
      );
    } catch (error) {
      sqlite.close();
      throw error;
    }
  }

  close() {
    this.#sqlite.close();
  }

  /** A copy of the whole database that a new in-memory store can start from. */
  snapshot() {
    return this.#sqlite.serialize();
  }

  getChat(ref: ChatRef): ChatRecord | undefined {
    return this.#db.select().from(chats).where(chatScope(chats, ref)).get();
  }

  resolveChat(ref: ChatRef): ChatRef {
    const destination = (scope: ChatRef) =>
      this.#db
        .select({ chatId: chats.migratedToChatId })
        .from(chats)
        .where(chatScope(chats, scope))
        .get()?.chatId;
    let chatId = destination(ref);
    if (!chatId) return ref;
    const seen = new Set([ref.chatId]);
    while (chatId && !seen.has(chatId)) {
      seen.add(chatId);
      ref = { ...ref, chatId };
      chatId = destination(ref);
    }
    if (chatId) throw new Error('Chat migration contains a cycle');
    return ref;
  }

  migrateChat(ref: ChatRef, newChatId: string, title?: string) {
    if (ref.chatId === newChatId) return false;
    const changed = this.#db.transaction(
      (tx) => this.#migrateChat(tx, ref, newChatId, title),
      { behavior: 'immediate' },
    );
    if (changed) {
      this.#publishChat(ref);
      this.#publishChat({ adapterId: ref.adapterId, chatId: newChatId });
    }
    return changed;
  }

  #migrateChat(
    tx: Transaction,
    ref: ChatRef,
    newChatId: string,
    title?: string,
    backfill = false,
  ) {
    const previous = tx.select().from(chats).where(chatScope(chats, ref)).get();
    const next = { adapterId: ref.adapterId, chatId: newChatId };
    const current = tx.select().from(chats).where(chatScope(chats, next)).get();
    if (
      (previous?.migratedToChatId &&
        (!backfill || previous.migratedToChatId !== newChatId)) ||
      current?.migratedToChatId
    )
      return false;
    if (previous?.migratedToChatId) {
      moveChatState(tx, ref, newChatId);
      if (previous.sessionAgentId && !current?.sessionAgentId)
        tx.update(chats)
          .set({
            sessionAgentId: previous.sessionAgentId,
            sessionModel: previous.sessionModel,
          })
          .where(chatScope(chats, next))
          .run();
      if (previous.sessionAgentId || previous.sessionModel)
        tx.update(chats)
          .set({ sessionAgentId: null, sessionModel: null })
          .where(chatScope(chats, ref))
          .run();
      return false;
    }
    const route = {
      agentId: current?.agentId ?? previous?.agentId ?? null,
      model: current?.model ?? previous?.model ?? null,
      serviceTier: current?.serviceTier ?? previous?.serviceTier ?? null,
      thinking: current?.thinking ?? previous?.thinking ?? null,
    };
    const triggerMode = current?.triggerMode ?? previous?.triggerMode ?? null;
    const memoryEnabled =
      current?.memoryEnabled ?? previous?.memoryEnabled ?? null;
    const devMode = current?.devMode === true || previous?.devMode === true;
    const memoryThroughSeq = Math.min(
      current?.memoryThroughSeq ?? Infinity,
      previous?.memoryThroughSeq ?? Infinity,
    );
    const reviewThroughSeq = Math.min(
      current?.reviewThroughSeq ?? Infinity,
      previous?.reviewThroughSeq ?? Infinity,
    );
    const memoryForgetThrough = { ...previous?.memoryForgetThrough };
    for (const [key, through] of Object.entries(
      current?.memoryForgetThrough ?? {},
    ))
      memoryForgetThrough[key] = Math.max(
        through,
        memoryForgetThrough[key] ?? 0,
      );
    const incognitoId =
      Math.max(previous?.incognitoId ?? 0, current?.incognitoId ?? 0) || null;
    const destination = {
      ...route,
      incognitoId,
      triggerMode,
      parallelLimit: current?.parallelLimit ?? previous?.parallelLimit ?? null,
      memoryEnabled,
      devMode,
      memoryThroughSeq: Number.isFinite(memoryThroughSeq)
        ? memoryThroughSeq
        : null,
      memoryForgetThrough,
      reviewThroughSeq: Number.isFinite(reviewThroughSeq)
        ? reviewThroughSeq
        : null,
      // A destination session might contain messages outside the merged boundary.
      sessionAgentId: incognitoId
        ? null
        : (current?.sessionAgentId ?? previous?.sessionAgentId ?? null),
      sessionModel: incognitoId
        ? null
        : (current?.sessionModel ?? previous?.sessionModel ?? null),
      kind: 'supergroup' as const,
      title: current?.title ?? title ?? previous?.title ?? null,
      allowlisted:
        current?.allowlistConfigured || current?.allowlisted
          ? current.allowlisted
          : (previous?.allowlisted ?? false),
      allowlistConfigured:
        current?.allowlistConfigured ||
        (previous?.allowlistConfigured ?? false),
    };
    tx.insert(chats)
      .values({ ...next, ...destination })
      .onConflictDoUpdate({
        target: [chats.adapterId, chats.chatId],
        set: destination,
      })
      .run();
    tx.insert(chats)
      .values({ ...ref, kind: 'group', title, migratedToChatId: newChatId })
      .onConflictDoUpdate({
        target: [chats.adapterId, chats.chatId],
        set: {
          migratedToChatId: newChatId,
          incognitoId: null,
          sessionAgentId: null,
          sessionModel: null,
        },
      })
      .run();
    const settings = (chat: ChatRef) =>
      tx
        .select()
        .from(workspaceSettings)
        .where(chatScope(workspaceSettings, chat))
        .get()?.settings;
    const previousSettings = settings(ref);
    if (previousSettings) {
      const merged = { ...previousSettings, ...settings(next) };
      tx.insert(workspaceSettings)
        .values({ ...next, settings: merged })
        .onConflictDoUpdate({
          target: [workspaceSettings.adapterId, workspaceSettings.chatId],
          set: { settings: merged },
        })
        .run();
    }
    moveChatState(tx, ref, newChatId);
    return true;
  }

  listUnavailableCommandScopes({
    adapterId,
    botId,
  }: Omit<CommandScopeChat, 'chatId'>) {
    return this.#db
      .select({
        chatId: unavailableCommandScopes.chatId,
        scope: unavailableCommandScopes.scope,
      })
      .from(unavailableCommandScopes)
      .where(
        and(
          eq(unavailableCommandScopes.adapterId, adapterId),
          eq(unavailableCommandScopes.botId, botId),
        ),
      )
      .all();
  }

  markCommandScopeUnavailable(ref: CommandScopeChat, scope: string) {
    this.#db
      .insert(unavailableCommandScopes)
      .values({ ...ref, scope })
      .onConflictDoNothing()
      .run();
  }

  clearUnavailableCommandScopes(ref: CommandScopeChat) {
    this.#db
      .delete(unavailableCommandScopes)
      .where(
        and(
          chatScope(unavailableCommandScopes, ref),
          eq(unavailableCommandScopes.botId, ref.botId),
        ),
      )
      .run();
  }

  getUser({ adapterId, userId }: PrincipalRef) {
    return this.#db
      .select()
      .from(users)
      .where(and(eq(users.adapterId, adapterId), eq(users.userId, userId)))
      .get();
  }

  getUserDisplay(ref: PrincipalRef) {
    return this.getUser(ref)?.display ?? undefined;
  }

  hasChatSender(ref: ChatRef, userId: string) {
    return Boolean(
      this.#db
        .select({ seq: messages.seq })
        .from(messages)
        .where(
          and(
            chatScope(messages, this.resolveChat(ref)),
            eq(messages.direction, 'inbound'),
            eq(messages.userId, userId),
          ),
        )
        .get(),
    );
  }

  getChatUserIdByUsername(ref: ChatRef, username: string) {
    const matches = this.#db
      .selectDistinct({ userId: messages.userId })
      .from(messages)
      .where(
        and(
          chatScope(messages, this.resolveChat(ref)),
          eq(messages.direction, 'inbound'),
          isNotNull(messages.userId),
          eq(
            sql`lower(json_extract(${messages.metadata}, '$.userUsername'))`,
            username.toLowerCase(),
          ),
        ),
      )
      .limit(2)
      .all();
    if (matches.length === 1) return matches[0]?.userId ?? undefined;
  }

  recordUser(user: Parameters<Store['recordUser']>[0]) {
    saveUser(this.#db, user);
  }

  openPreview(preview: StoredPreview) {
    this.#db.insert(previews).values(preview).run();
  }

  closePreview(id: string, closedAt: number, closedReason: PreviewCloseReason) {
    this.#db
      .update(previews)
      .set({ closedAt, closedReason })
      .where(and(eq(previews.id, id), isNull(previews.closedAt)))
      .run();
  }

  closePreviewsOnRestart(now: number) {
    return this.#db
      .update(previews)
      .set({ closedAt: now, closedReason: 'restart' })
      .where(isNull(previews.closedAt))
      .returning()
      .all();
  }

  listPreviews(adapterId?: string) {
    return this.#db
      .select()
      .from(previews)
      .where(
        and(
          isNull(previews.closedAt),
          adapterId === undefined
            ? undefined
            : eq(previews.adapterId, adapterId),
        ),
      )
      .orderBy(desc(previews.createdAt))
      .all();
  }

  listChats() {
    return this.#db
      .select()
      .from(chats)
      .orderBy(chats.adapterId, chats.chatId)
      .all();
  }

  listPlatformChats() {
    return this.#db
      .select()
      .from(chats)
      .where(ne(chats.adapterId, workAdapterId))
      .orderBy(chats.adapterId, chats.chatId)
      .all();
  }

  recentChats(adapterId: string, sinceMs: number, limit: number) {
    return this.#db
      .select({ chatId: messages.chatId })
      .from(messages)
      .where(
        and(
          eq(messages.adapterId, adapterId),
          gte(messages.recordedAt, sinceMs),
        ),
      )
      .groupBy(messages.chatId)
      .orderBy(desc(max(messages.recordedAt)), messages.chatId)
      .limit(limit)
      .all()
      .map(({ chatId }) => chatId);
  }

  listAdminOverviewChats() {
    return this.#adminOverviewChats().all();
  }

  /** The query plan of the admin overview's chat list, so tests can check that it uses indexes. */
  adminOverviewChatsQueryPlan() {
    const { sql, params } = this.#adminOverviewChats().toSQL();
    return this.#sqlite
      .prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .all(...(params as SQLInputValue[]))
      .map(({ detail }) => String(detail));
  }

  #adminOverviewChats() {
    const lastMessageTime = this.#db
      .select({ time: max(messages.recordedAt) })
      .from(messages)
      .where(
        and(
          eq(messages.adapterId, chats.adapterId),
          eq(messages.chatId, chats.chatId),
        ),
      );
    const lastTaskTime = this.#db
      .select({
        time: sql`max(${tasks.createdAt}, coalesce(${tasks.startedAt}, 0), coalesce(${tasks.finishedAt}, 0))`,
      })
      .from(tasks)
      .where(
        and(
          eq(tasks.adapterId, chats.adapterId),
          eq(tasks.chatId, chats.chatId),
        ),
      )
      .orderBy(desc(tasks.createdAt))
      .limit(1);
    return this.#db
      .select()
      .from(chats)
      .where(
        and(isNull(chats.migratedToChatId), ne(chats.adapterId, workAdapterId)),
      )
      .orderBy(
        desc(
          sql`max(coalesce((${lastMessageTime}), 0), coalesce((${lastTaskTime}), 0))`,
        ),
        chats.adapterId,
        chats.chatId,
      );
  }

  listChatMessages(ref: ChatRef, before?: number) {
    return this.#db
      .select({
        seq: messages.seq,
        adapterId: messages.adapterId,
        chatId: messages.chatId,
        messageId: messages.messageId,
        migratedFromChatId: messages.migratedFromChatId,
        userId: messages.userId,
        text: messages.text,
        direction: messages.direction,
        deleted: messages.deleted,
        replyTo: messages.replyTo,
        threadId: messages.threadId,
        recordedAt: messages.recordedAt,
        displayName: users.display,
        replySystem: sql<
          string | null
        >`CASE WHEN json_extract(${messages.metadata}, '$.replyTo.systemMessage') IS NOT NULL
          THEN json_object('text', json_extract(${messages.metadata}, '$.replyTo.text'),
            'systemMessage', json(json_extract(${messages.metadata}, '$.replyTo.systemMessage'))) END`,
      })
      .from(messages)
      .leftJoin(
        users,
        and(
          eq(users.adapterId, messages.adapterId),
          eq(users.userId, messages.userId),
        ),
      )
      .where(
        and(
          chatScope(messages, ref),
          before !== undefined ? lt(messages.seq, before) : undefined,
        ),
      )
      .orderBy(desc(messages.seq))
      .limit(100)
      .all()
      .map(({ replySystem, ...row }) => {
        if (replySystem === null) return row;
        const { systemMessage, text } = JSON.parse(replySystem) as {
          systemMessage: ReplySystemMessage;
          text: string | null;
        };
        return {
          ...row,
          replySystemMessage: {
            ...systemMessage,
            ...(text !== null && { text }),
          },
        };
      });
  }

  listChatTasks(ref: ChatRef) {
    return this.#db
      .select()
      .from(tasks)
      .where(
        and(eq(tasks.adapterId, ref.adapterId), eq(tasks.chatId, ref.chatId)),
      )
      .orderBy(desc(tasks.createdAt))
      .limit(100)
      .all();
  }

  listApprovals(now?: number, recentLimit = 500) {
    const pending = now === undefined ? undefined : currentApproval(now);
    const recent = this.#db
      .select()
      .from(approvals)
      .where(pending && sql`not (${pending})`)
      .orderBy(
        desc(approvals.decidedAt),
        desc(approvals.requestedAt),
        approvals.id,
      )
      .limit(recentLimit)
      .all();
    return pending
      ? [
          ...this.#db
            .select()
            .from(approvals)
            .where(pending)
            .orderBy(desc(approvals.requestedAt), approvals.id)
            .all(),
          ...recent,
        ]
      : recent;
  }

  #adminActivityQueries?: ReturnType<SqliteStore['prepareAdminActivity']>;

  private prepareAdminActivity() {
    const adapter = sql.placeholder('adapterId');
    const chat = sql.placeholder('chatId');
    const scope = (table: typeof messages | typeof tasks | typeof approvals) =>
      and(eq(table.adapterId, adapter), eq(table.chatId, chat));
    const messageStats = this.#db
      .select({
        latestSeq: max(messages.seq),
        messageCount: count(),
        messageTime: max(messages.recordedAt),
      })
      .from(messages)
      .where(scope(messages))
      .prepare();
    const thread = this.#db
      .select({ threadId: messages.threadId })
      .from(messages)
      .where(and(scope(messages), isNotNull(messages.threadId)))
      .orderBy(desc(messages.seq))
      .limit(1)
      .prepare();
    const lastTask = this.#db
      .select()
      .from(tasks)
      .where(scope(tasks))
      .orderBy(desc(tasks.createdAt))
      .limit(1)
      .prepare();
    const preview = this.#db
      .select({
        sender: sql<
          string | null
        >`case when ${messages.direction} = 'outbound' then null else coalesce(${users.display}, ${messages.userId}) end`,
        text: sql<string>`substr(trim(${messages.text}), 1, 81)`,
      })
      .from(messages)
      .leftJoin(
        users,
        and(
          eq(users.adapterId, messages.adapterId),
          eq(users.userId, messages.userId),
        ),
      )
      .where(and(scope(messages), eq(messages.deleted, false)))
      .orderBy(desc(messages.seq))
      .limit(1)
      .prepare();
    const tool = this.#db
      .select({ name: toolCalls.name })
      .from(toolCalls)
      .where(
        and(
          eq(toolCalls.taskId, tasks.id),
          isNull(toolCalls.endedAt),
          isNull(toolCalls.status),
        ),
      )
      .orderBy(desc(toolCalls.seq))
      .limit(1);
    const activeTasks = this.#db
      .select({ id: tasks.id, currentTool: sql<string | null>`(${tool})` })
      .from(tasks)
      .where(and(scope(tasks), inArray(tasks.status, activeTaskStatuses)))
      .orderBy(desc(tasks.createdAt), tasks.id)
      .prepare();
    const pending = this.#db
      .select({ value: count() })
      .from(approvals)
      .where(
        and(
          scope(approvals),
          eq(approvals.status, 'pending'),
          or(
            isNull(approvals.expiresAt),
            gt(approvals.expiresAt, sql.placeholder('now')),
          ),
        ),
      )
      .prepare();
    return {
      messageStats,
      thread,
      activeTasks,
      lastTask,
      preview,
      pending,
    };
  }

  adminChatActivity(ref: ChatRef, now: number) {
    const { messageStats, thread, activeTasks, lastTask, preview, pending } =
      (this.#adminActivityQueries ??= this.prepareAdminActivity());
    const key = { adapterId: ref.adapterId, chatId: ref.chatId };
    const { latestSeq, messageCount, messageTime } = messageStats.get(key)!;
    return {
      preview: preview.get(key) ?? null,
      latestSeq: latestSeq ?? 0,
      messageCount,
      messageTime,
      threadId: thread.get(key)?.threadId ?? null,
      activeTasks: activeTasks.all(key),
      lastTask: lastTask.get(key),
      pendingApprovals: pending.get({ ...key, now })!.value,
    };
  }

  adminAgentActivity(agentId: string, since: number, now: number) {
    const { active, tasksToday, failedToday, lastActivity } = this.#db
      .select({
        active:
          sql<number>`count(*) filter (where ${tasks.status} in ('queued', 'running', 'sending'))`.mapWith(
            Number,
          ),
        tasksToday:
          sql<number>`count(*) filter (where ${tasks.createdAt} between ${since} and ${now})`.mapWith(
            Number,
          ),
        failedToday:
          sql<number>`count(*) filter (where ${tasks.status} in ('failed', 'delivery-unknown') and coalesce(${tasks.finishedAt}, ${tasks.createdAt}) between ${since} and ${now})`.mapWith(
            Number,
          ),
        lastActivity: sql<
          number | null
        >`max(coalesce(${tasks.finishedAt}, ${tasks.startedAt}, ${tasks.createdAt}))`.mapWith(
          Number,
        ),
      })
      .from(tasks)
      .where(eq(tasks.agentId, agentId))
      .get()!;
    const recent = this.#db
      .select()
      .from(tasks)
      .where(eq(tasks.agentId, agentId))
      .orderBy(desc(tasks.createdAt), desc(tasks.id))
      .limit(3)
      .all();
    return { active, tasksToday, failedToday, lastActivity, recent };
  }

  adminChatSchedules(ref: ChatRef, ended = 0) {
    const current = this.#db
      .select()
      .from(schedules)
      .where(
        and(
          chatScope(schedules, ref),
          inArray(schedules.status, ['active', 'paused']),
        ),
      )
      .orderBy(asc(schedules.nextDueAt), schedules.id)
      .all();
    if (!ended) return current;
    const lastRun = sql<
      number | null
    >`(select max(${scheduleRuns.startedAt}) from ${scheduleRuns} where ${scheduleRuns.scheduleId} = ${schedules.id})`;
    const closed = this.#db
      .select()
      .from(schedules)
      .where(
        and(
          chatScope(schedules, ref),
          inArray(schedules.status, ['done', 'failed', 'cancelled']),
        ),
      )
      .orderBy(sql`${lastRun} desc nulls last`, desc(schedules.id))
      .limit(ended)
      .all();
    return [...current, ...closed];
  }

  adminChatMembers(ref: ChatRef) {
    ref = this.resolveChat(ref);
    return this.#db
      .select({
        userId: sql<string>`${messages.userId}`,
        display: users.display,
        lastSeen: max(messages.recordedAt),
        messages: count(),
      })
      .from(messages)
      .leftJoin(
        users,
        and(
          eq(users.adapterId, messages.adapterId),
          eq(users.userId, messages.userId),
        ),
      )
      .where(
        and(
          chatScope(messages, ref),
          eq(messages.direction, 'inbound'),
          isNotNull(messages.userId),
        ),
      )
      .groupBy(messages.userId)
      .orderBy(sql`max(${messages.seq}) desc`)
      .limit(200)
      .all();
  }

  adminScheduleApprovals(ids: readonly string[]) {
    if (!ids.length) return new Map<string, number>();
    const id = sql<string>`json_extract(${approvals.resource}, '$.id')`;
    return new Map(
      this.#db
        .select({ id, at: max(approvals.decidedAt) })
        .from(approvals)
        .where(
          and(
            eq(approvals.status, 'approved'),
            sql`json_extract(${approvals.resource}, '$.type') = 'schedule'`,
            inArray(id, [...ids]),
          ),
        )
        .groupBy(id)
        .all()
        .flatMap(({ id, at }) => (at === null ? [] : [[id, at] as const])),
    );
  }

  adminChatApprovals(ref: ChatRef, now: number, recent = 0) {
    const current = this.#db
      .select()
      .from(approvals)
      .where(and(chatScope(approvals, ref), currentApproval(now)))
      .orderBy(desc(approvals.requestedAt))
      .all();
    if (!recent) return current;
    // A pending approval past its expiry counts as expired until the sweep marks it.
    const ended = sql`coalesce(${approvals.decidedAt}, ${approvals.expiresAt}, ${approvals.requestedAt})`;
    return [
      ...current,
      ...this.#db
        .select()
        .from(approvals)
        .where(
          and(chatScope(approvals, ref), sql`not (${currentApproval(now)})`),
        )
        .orderBy(sql`${ended} desc`, approvals.id)
        .limit(recent)
        .all(),
    ];
  }

  lastScriptOutcome(scheduleId: string, dueAt: number) {
    return (
      this.#db
        .select({ script: scheduleRuns.script })
        .from(scheduleRuns)
        .where(
          and(
            eq(scheduleRuns.scheduleId, scheduleId),
            lt(scheduleRuns.dueAt, dueAt),
            isNotNull(scheduleRuns.script),
          ),
        )
        .orderBy(desc(scheduleRuns.dueAt))
        .limit(1)
        .get()?.script ?? undefined
    );
  }

  adminScheduleScriptRuns(id: string, limit: number) {
    return this.#db
      .select()
      .from(scheduleRuns)
      .where(
        and(eq(scheduleRuns.scheduleId, id), isNotNull(scheduleRuns.script)),
      )
      .orderBy(desc(scheduleRuns.dueAt))
      .limit(limit)
      .all()
      .map(({ script, ...run }) => ({ ...run, script: script! }));
  }

  adminLastScheduleRun(id: string) {
    return (
      this.#db
        .select({ at: scheduleRuns.startedAt })
        .from(scheduleRuns)
        .where(eq(scheduleRuns.scheduleId, id))
        .orderBy(desc(scheduleRuns.dueAt))
        .limit(1)
        .get()?.at ?? null
    );
  }

  countPendingApprovals(now: number) {
    return this.#db.$count(approvals, currentApproval(now)).sync();
  }

  adminTaskStates() {
    const rows = this.#db
      .select({
        status: tasks.status,
        count: sql<number>`count(*)`.mapWith(Number),
      })
      .from(tasks)
      .where(inArray(tasks.status, ['queued', 'running']))
      .groupBy(tasks.status)
      .all();
    const count = (status: string) =>
      rows.find((row) => row.status === status)?.count ?? 0;
    return { queued: count('queued'), running: count('running') };
  }

  adminChatTaskCount(ref: ChatRef) {
    return this.#db.$count(tasks, chatScope(tasks, ref)).sync();
  }

  adminTaskCounts(since: number, now: number) {
    const failedAt = sql`coalesce(${tasks.finishedAt}, ${tasks.createdAt})`;
    // Silent as the task list decides it. A task's spans start after the task
    // was created, so the range on `started_at` keeps the scan to today's spans.
    const silent = this.#db.get<{ count: number }>(sql`
      select count(distinct ${tasks.id}) as count
      from ${traceSpans}
      join ${tasks} on ${tasks.id} = json_extract(${traceSpans.attrs}, '$.taskId')
      where ${traceSpans.startedAt} >= ${since}
        and ${traceSpans.name} = 'outbound.silent'
        and json_extract(${traceSpans.attrs}, '$.reply') = 'silent'
        and not coalesce(json_extract(${traceSpans.attrs}, '$.fallback'), 0)
        and ${tasks.status} = 'completed'
        and ${tasks.createdAt} between ${since} and ${now}
    `);
    return {
      silentToday: Number(silent?.count ?? 0),
      tasksToday: this.#db
        .$count(
          tasks,
          and(gte(tasks.createdAt, since), lte(tasks.createdAt, now)),
        )
        .sync(),
      failedToday: this.#db
        .$count(
          tasks,
          and(
            sql`${tasks.status} in ('failed', 'delivery-unknown')`,
            gte(failedAt, since),
            lte(failedAt, now),
          ),
        )
        .sync(),
      pendingApprovals: this.countPendingApprovals(now),
    };
  }

  adminTasks(
    {
      agent,
      before,
      chat,
      cursor,
      limit,
      platform,
      q,
      since,
      sort = 'newest',
      status,
    }: AdminTaskFilter,
    platforms: ReadonlyMap<string, string>,
  ): AdminTaskSummary[] {
    const adapterIds =
      platform === undefined
        ? []
        : [
            ...Array.from(platforms)
              .filter(([, kind]) => kind === platform)
              .map(([id]) => id),
            ...(!platforms.has(platform) ? [platform] : []),
          ];
    const duration = sql<
      number | null
    >`${tasks.finishedAt} - coalesce(${tasks.startedAt}, ${tasks.createdAt})`;
    const durationOrder = [
      sql`(${tasks.finishedAt} is not null)`,
      sql`coalesce(${duration}, 0)`,
    ] as const;
    const creationKey = sql`(${tasks.createdAt}, ${tasks.id})`;
    const cursorCondition = cursor
      ? sort === 'duration'
        ? sql`(${durationOrder[0]}, ${durationOrder[1]}, ${tasks.createdAt}, ${tasks.id}) < (${cursor.durationMs == null ? 0 : 1}, ${cursor.durationMs ?? 0}, ${cursor.createdAt}, ${cursor.id})`
        : sort === 'oldest'
          ? sql`${creationKey} > (${cursor.createdAt}, ${cursor.id})`
          : sql`${creationKey} < (${cursor.createdAt}, ${cursor.id})`
      : undefined;
    const order = sort === 'oldest' ? asc : desc;
    const rows = this.#db
      .select({
        id: tasks.id,
        adapterId: tasks.adapterId,
        chatId: tasks.chatId,
        chatTitle: chats.title,
        status: tasks.status,
        purpose: tasks.purpose,
        createdAt: tasks.createdAt,
        startedAt: tasks.startedAt,
        finishedAt: tasks.finishedAt,
        durationMs: duration.mapWith(Number),
        agentId: tasks.agentId,
        model: tasks.model,
        triggerText: sql<string | null>`substr(${messages.text}, 1, 241)`,
        sender: users.display,
        triggerReason: sql<AdminTaskSummary['triggerReason']>`coalesce(
          (select ${triggerDecisions.reason} from ${triggerDecisions}
            where ${triggerDecisions.taskId} = ${tasks.id}
            order by ${triggerDecisions.id} limit 1),
          (select ${triggerDecisions.reason} from ${triggerDecisions}
            where ${triggerDecisions.messageSeq} = ${messages.seq}
              and ${triggerDecisions.reason} <> 'duplicate'
            order by ${triggerDecisions.id} desc limit 1)
        )`,
        toolCalls: sql<number>`(
          select count(*) from ${toolCalls} where ${toolCalls.taskId} = ${tasks.id}
        )`.mapWith(Number),
      })
      .from(tasks)
      .leftJoin(
        chats,
        and(
          eq(chats.adapterId, tasks.adapterId),
          eq(chats.chatId, tasks.chatId),
        ),
      )
      .leftJoin(
        messages,
        and(
          eq(messages.adapterId, tasks.adapterId),
          eq(messages.chatId, tasks.chatId),
          eq(messages.direction, 'inbound'),
          eq(messages.messageId, tasks.sourceMessageId),
          eq(
            messages.migratedFromChatId,
            sql`coalesce(${tasks.sourceChatId}, '')`,
          ),
        ),
      )
      .leftJoin(
        users,
        and(
          eq(users.adapterId, messages.adapterId),
          eq(users.userId, messages.userId),
        ),
      )
      .where(
        and(
          chat ? chatScope(tasks, chat) : undefined,
          agent ? eq(tasks.agentId, agent) : undefined,
          platform === undefined
            ? undefined
            : inArray(tasks.adapterId, adapterIds),
          status ? eq(tasks.status, status as TaskRecord['status']) : undefined,
          since === undefined ? undefined : gte(tasks.createdAt, since),
          before === undefined ? undefined : lt(tasks.createdAt, before),
          cursorCondition,
          q ? sql`instr(lower(${messages.text}), lower(${q})) > 0` : undefined,
        ),
      )
      .orderBy(
        ...(sort === 'duration' ? durationOrder.map(desc) : []),
        order(tasks.createdAt),
        order(tasks.id),
      )
      .limit(limit + 1)
      .all();
    function excerpt(text: string | null) {
      if (text === null) return null;
      const flat = text.replace(/\s+/g, ' ').trim();
      return [...text].length > 240
        ? [...flat].slice(0, 240).join('').trimEnd() + '…'
        : flat;
    }
    const stats = this.#taskTraceStats(rows.map(({ id }) => id));
    const errorCodes = this.#taskErrorCodes(rows.map(({ id }) => id));
    return rows.map(({ toolCalls, ...row }) => {
      const trace = stats.get(row.id);
      return {
        ...row,
        chatTitle: row.chatTitle || row.chatId,
        triggerText: excerpt(row.triggerText),
        toolCount: toolCalls + (trace?.toolSpans ?? 0),
        inputTokens: trace?.inputTokens ?? null,
        outputTokens: trace?.outputTokens ?? null,
        cachedInputTokens: trace?.cachedInputTokens ?? null,
        cacheWriteTokens: trace?.cacheWriteTokens ?? null,
        contextTokens: trace?.contextTokens ?? null,
        error: excerpt(trace?.error ?? null),
        errorCode: errorCodes.get(row.id) ?? null,
        silent: row.status === 'completed' && Boolean(trace?.silent),
        chatKey: JSON.stringify([row.adapterId, row.chatId]),
        platform: platforms.get(row.adapterId) ?? row.adapterId,
      };
    });
  }

  /** The error code of each listed task's stored outcome, for one page of tasks. */
  #taskErrorCodes(ids: readonly string[]) {
    const codes = new Map<string, string>();
    if (ids.length === 0) return codes;
    for (const { taskId, outcome } of this.#db
      .select({ taskId: taskRecords.taskId, outcome: taskRecords.outcome })
      .from(taskRecords)
      .where(inArray(taskRecords.taskId, [...ids]))
      .all()) {
      const code = decodeRecord<TaskOutcome>(outcome).error?.code;
      if (code) codes.set(taskId, code);
    }
    return codes;
  }

  /**
   * Trace statistics for one page of tasks, in one query.
   *
   * The task ids are bound values, so `json_extract(attrs, '$.taskId') in (...)`
   * uses `trace_spans_task_started`. A correlated `= tasks.id` does not: the
   * TEXT affinity of `tasks.id` applies to the comparison, which the
   * expression index cannot serve, so every task scanned all of trace_spans.
   */
  #taskTraceStats(ids: readonly string[]) {
    const stats = new Map<string, TaskTraceStats>();
    if (ids.length === 0) return stats;
    const { attrs, id, name, startedAt } = traceSpans;
    const usage = sql`${name} = 'agent.usage' and json_extract(${attrs}, '$.purpose') is null`;
    const numeric = (path: string) =>
      sql`json_type(${attrs}, ${path}) in ('integer', 'real')`;
    const context = sql`${usage} and ${numeric('$.contextTokens')}`;
    const failure = sql`${name} = 'task.failed' and json_type(${attrs}, '$.error') = 'text'`;
    const latest = sql`order by ${startedAt} desc, ${id} desc`;
    const total = (path: string) =>
      sql`sum(json_extract(attrs, ${path})) filter (where is_usage and json_type(attrs, ${path}) in ('integer', 'real'))`;
    // A page holds at most 101 ids, far below SQLite's limit on bound parameters.
    const rows = this.#db.all(sql`
        select span_task as taskId,
          count(*) filter (where name in ('agent.tool', 'tool.run')
            and json_type(attrs, '$.name') = 'text'
            and not exists (
              select 1 from ${toolCalls} where ${toolCalls.taskId} = span_task
                and ${toolCalls.seq} = json_extract(attrs, '$.toolCallSeq')
            )) as toolSpans,
          ${total('$.inputTokens')} as inputTokens,
          ${total('$.outputTokens')} as outputTokens,
          ${total('$.cachedInputTokens')} as cachedInputTokens,
          ${total('$.cacheWriteTokens')} as cacheWriteTokens,
          max(json_extract(attrs, '$.contextTokens'))
            filter (where is_context and context_rank = 1) as contextTokens,
          max(substr(json_extract(attrs, '$.error'), 1, 241))
            filter (where is_failure and failure_rank = 1) as error,
          max(name = 'outbound.silent'
            and json_extract(attrs, '$.reply') = 'silent'
            and not coalesce(json_extract(attrs, '$.fallback'), 0)) as silent
        from (
          select json_extract(${attrs}, '$.taskId') as span_task,
            ${name} as name, ${attrs} as attrs,
            ${usage} as is_usage,
            ${context} as is_context,
            ${failure} as is_failure,
            row_number() over (
              partition by json_extract(${attrs}, '$.taskId'), ${context} ${latest}
            ) as context_rank,
            row_number() over (
              partition by json_extract(${attrs}, '$.taskId'), ${failure} ${latest}
            ) as failure_rank
          from ${traceSpans}
          where json_extract(${attrs}, '$.taskId') in ${ids}
            and ${name} in ('agent.usage', 'agent.tool', 'tool.run', 'task.failed', 'outbound.silent')
        )
        group by span_task
      `);
    for (const row of rows as ({ taskId: string } & TaskTraceStats)[])
      stats.set(row.taskId, row);
    return stats;
  }

  adminChatTasks(
    ref: ChatRef,
    {
      before,
      oldestSeq,
      oldestTime,
    }: {
      before?: number;
      oldestSeq?: number;
      oldestTime?: number | null;
    },
  ) {
    const cursor =
      before === undefined
        ? undefined
        : this.#db
            .select({ time: messages.recordedAt })
            .from(messages)
            .where(and(chatScope(messages, ref), eq(messages.seq, before)))
            .get()?.time;
    return this.#db
      .select({ ...getColumns(tasks), sourceSeq: messages.seq })
      .from(tasks)
      .leftJoin(
        messages,
        and(
          eq(messages.adapterId, tasks.adapterId),
          eq(messages.chatId, tasks.chatId),
          eq(messages.direction, 'inbound'),
          eq(messages.messageId, tasks.sourceMessageId),
          eq(
            messages.migratedFromChatId,
            sql`coalesce(${tasks.sourceChatId}, '')`,
          ),
        ),
      )
      .where(
        and(
          chatScope(tasks, ref),
          or(
            and(
              isNotNull(messages.seq),
              before === undefined ? undefined : lt(messages.seq, before),
              oldestSeq === undefined
                ? undefined
                : gte(messages.seq, oldestSeq),
            ),
            and(
              isNull(messages.seq),
              before === undefined
                ? undefined
                : cursor == null
                  ? sql`0`
                  : lt(tasks.createdAt, cursor),
              oldestTime == null ? undefined : gte(tasks.createdAt, oldestTime),
            ),
          ),
        ),
      )
      .orderBy(desc(tasks.createdAt), tasks.id)
      .all();
  }

  listAdminSchedules() {
    return this.#db
      .select()
      .from(schedules)
      .orderBy(asc(schedules.nextDueAt), schedules.id)
      .all();
  }

  approvalStatus(
    ref: ChatRef,
    now: number,
    includeRecent = false,
    chatOnly = false,
  ) {
    const origin = chatOnly ? chatScope(tasks, ref) : undefined;
    const pending = this.#db
      .select({
        chat: sql<number>`count(*) filter (where ${origin ?? chatScope(approvals, ref)})`.mapWith(
          Number,
        ),
        total: count(),
        nextExpiry: min(approvals.expiresAt),
      })
      .from(approvals)
      .innerJoin(tasks, eq(tasks.id, approvals.taskId))
      .where(
        and(
          origin,
          eq(approvals.status, 'pending'),
          sql`(${approvals.expiresAt} is null or ${approvals.expiresAt} > ${now})`,
        ),
      )
      .get()!;
    if (!includeRecent) return pending;
    const latest = this.#db
      .select({
        status: approvals.status,
        failureReason: sql<
          string | null
        >`case when ${messages.incognitoId} is null then ${approvals.failureReason} end`,
      })
      .from(approvals)
      .innerJoin(tasks, eq(tasks.id, approvals.taskId))
      .leftJoin(
        messages,
        and(
          eq(messages.adapterId, tasks.adapterId),
          eq(messages.chatId, tasks.chatId),
          eq(messages.direction, 'inbound'),
          eq(messages.messageId, tasks.sourceMessageId),
          eq(
            messages.migratedFromChatId,
            sql`coalesce(${tasks.sourceChatId}, '')`,
          ),
        ),
      )
      .where(
        and(
          origin ?? or(chatScope(tasks, ref), chatScope(approvals, ref)),
          inArray(approvals.status, ['approved', 'denied', 'expired']),
        ),
      )
      .orderBy(desc(approvals.decidedAt), approvals.id)
      .limit(1)
      .get();
    return { ...pending, latest };
  }

  recordStandingGrant({
    grantedAt,
    grantedBy,
    kind,
    scope,
    subject,
  }: StandingGrantRecord) {
    this.#db
      .insert(standingGrantRecords)
      .values({
        adapterId: scope?.adapterId ?? '',
        chatId: scope?.chatId ?? '',
        kind,
        subject,
        grantedByAdapterId: grantedBy.adapterId,
        grantedByUserId: grantedBy.userId,
        grantedAt,
      })
      .run();
  }

  removeStandingGrantRecords(
    kind: StandingGrantRecord['kind'],
    scope: ChatRef | null,
    subject: string,
  ) {
    this.#db
      .delete(standingGrantRecords)
      .where(
        and(
          eq(standingGrantRecords.adapterId, scope?.adapterId ?? ''),
          eq(standingGrantRecords.chatId, scope?.chatId ?? ''),
          eq(standingGrantRecords.kind, kind),
          eq(standingGrantRecords.subject, subject),
        ),
      )
      .run();
  }

  listStandingGrantRecords(scopes: readonly (ChatRef | null)[]) {
    if (!scopes.length) return [];
    const latest = this.#db
      .select({ id: max(standingGrantRecords.id) })
      .from(standingGrantRecords)
      .where(
        or(
          ...scopes.map((scope) =>
            and(
              eq(standingGrantRecords.adapterId, scope?.adapterId ?? ''),
              eq(standingGrantRecords.chatId, scope?.chatId ?? ''),
            ),
          ),
        ),
      )
      .groupBy(
        standingGrantRecords.adapterId,
        standingGrantRecords.chatId,
        standingGrantRecords.kind,
        standingGrantRecords.subject,
      );
    return this.#db
      .select()
      .from(standingGrantRecords)
      .where(inArray(standingGrantRecords.id, latest))
      .all()
      .map((row): StandingGrantRecord => ({
        kind: row.kind,
        subject: row.subject,
        scope: row.adapterId
          ? { adapterId: row.adapterId, chatId: row.chatId }
          : null,
        grantedBy: {
          adapterId: row.grantedByAdapterId,
          userId: row.grantedByUserId,
        },
        grantedAt: row.grantedAt,
      }));
  }

  listGrants() {
    return this.#db
      .select()
      .from(grants)
      .orderBy(desc(grants.createdAt))
      .limit(500)
      .all();
  }

  createToolCall(call: Omit<ToolCallRecord, 'seq'>) {
    // The task can disappear during removal. Reserve its sequence only if it exists.
    const seq = this.#db
      .insert(toolCalls)
      .select(
        this.#db
          .select({
            seq: sql<number>`null`.as('seq'),
            taskId: tasks.id,
            callId: sql<string | null>`${call.callId}`.as('call_id'),
            name: sql<string>`${call.name}`.as('name'),
            startedAt: sql<number>`${call.startedAt}`.as('started_at'),
            endedAt: sql<number | null>`${call.endedAt}`.as('ended_at'),
            status: sql<ToolCallRecord['status']>`${call.status}`.as('status'),
            args: sql<string | null>`${call.args}`.as('args'),
            result: sql<string | null>`${call.result}`.as('result'),
            approvalId: sql<string | null>`${call.approvalId}`.as(
              'approval_id',
            ),
          })
          .from(tasks)
          .where(eq(tasks.id, call.taskId)),
      )
      .returning({ seq: toolCalls.seq })
      .get()?.seq;
    if (seq !== undefined) this.#publishTool({ ...call, seq });
    return seq;
  }

  updateToolCall(
    seq: number,
    patch: Partial<
      Pick<
        ToolCallRecord,
        'approvalId' | 'args' | 'endedAt' | 'result' | 'status'
      >
    >,
  ) {
    const call = this.#db
      .update(toolCalls)
      .set(patch)
      .where(eq(toolCalls.seq, seq))
      .returning({
        seq: toolCalls.seq,
        name: toolCalls.name,
        taskId: toolCalls.taskId,
        status: toolCalls.status,
        startedAt: toolCalls.startedAt,
        endedAt: toolCalls.endedAt,
      })
      .get();
    if (call) this.#publishTool(call);
  }

  adminToolCall(taskId: string, seq: number) {
    return this.#db
      .select()
      .from(toolCalls)
      .where(and(eq(toolCalls.taskId, taskId), eq(toolCalls.seq, seq)))
      .get();
  }

  chatToolCalls(ref: ChatRef, name: string) {
    ref = this.resolveChat(ref);
    return this.#db
      .select({ args: toolCalls.args, result: toolCalls.result })
      .from(toolCalls)
      .innerJoin(tasks, eq(tasks.id, toolCalls.taskId))
      .where(and(chatScope(tasks, ref), eq(toolCalls.name, name)))
      .orderBy(toolCalls.seq)
      .all();
  }

  taskToolCalls(taskIds: readonly string[], details: boolean | 'args' = true) {
    if (!taskIds.length) return [];
    const columns = getColumns(toolCalls);
    return this.#db
      .select({
        ...columns,
        args: details ? columns.args : sql<null>`null`,
        result: details === true ? columns.result : sql<null>`null`,
        callId: details === true ? columns.callId : sql<null>`null`,
      })
      .from(toolCalls)
      .where(inArray(toolCalls.taskId, [...taskIds]))
      .orderBy(toolCalls.seq)
      .all();
  }

  taskTrace(taskId: string) {
    return this.#db
      .select()
      .from(traceSpans)
      .where(sql`json_extract(${traceSpans.attrs}, '$.taskId') = ${taskId}`)
      .orderBy(traceSpans.startedAt, traceSpans.id)
      .limit(taskTraceLimit)
      .all();
  }

  taskJobTrace(taskId: string) {
    const jobIds = this.#db
      .select({ id: sql<string>`'job:' || ${jobs.id}` })
      .from(jobs)
      .where(eq(jobs.taskId, taskId));
    return this.#db
      .select()
      .from(traceSpans)
      .where(
        inArray(sql`json_extract(${traceSpans.attrs}, '$.taskId')`, jobIds),
      )
      .orderBy(traceSpans.startedAt, traceSpans.id)
      .limit(taskTraceLimit)
      .all();
  }

  taskJobTickets(taskId: string) {
    return this.#db
      .selectDistinct({ ticketId: jobs.ticketId })
      .from(jobs)
      .where(and(eq(jobs.taskId, taskId), isNotNull(jobs.ticketId)))
      .orderBy(jobs.ticketId)
      .all()
      .map(({ ticketId }) => ticketId!);
  }

  taskAgentSpans(taskId: string) {
    return this.#db
      .select()
      .from(traceSpans)
      .where(
        and(
          sql`json_extract(${traceSpans.attrs}, '$.taskId') = ${taskId}`,
          inArray(traceSpans.name, ['agent.run', 'agent.usage']),
        ),
      )
      .orderBy(traceSpans.startedAt, traceSpans.id)
      .all();
  }

  latestSessionSpan(scope: string, metric: SessionMetric) {
    const { name, status, attrs } = traceSpans;
    const matches = {
      compaction: and(eq(name, 'agent.compaction'), eq(status, 'ok')),
      context: and(
        ne(name, 'agent.run'),
        sql`json_extract(${attrs}, '$.contextTokens') is not null`,
      ),
      contextWindow: sql`json_extract(${attrs}, '$.contextWindow') is not null`,
      run: eq(name, 'agent.run'),
      usage: eq(name, 'agent.usage'),
    };
    return this.#db
      .select()
      .from(traceSpans)
      .where(and(eq(sessionScope(attrs), scope), matches[metric]))
      .orderBy(desc(traceSpans.id))
      .get();
  }

  listPromptHistory(runsPerChat: number) {
    const taskSpan = sql`join ${traceSpans} on json_extract(${traceSpans.attrs}, '$.taskId') = ${tasks.id}`;
    const runs = this.#db.all(sql`
      with ranked as (
        select ${tasks.adapterId} as adapterId, ${tasks.chatId} as chatId,
          ${tasks.id} as taskId, ${traceSpans.startedAt} as startedAt,
          json_extract(${traceSpans.attrs}, '$.agentId') as agentId,
          json_extract(${traceSpans.attrs}, '$.inputTokens') as inputTokens,
          json_extract(${traceSpans.attrs}, '$.cachedInputTokens') as cachedInputTokens,
          json_extract(${traceSpans.attrs}, '$.instructionsHash') as instructionsHash,
          json_extract(${traceSpans.attrs}, '$.toolsHash') as toolsHash,
          ${sessionScope(traceSpans.attrs)} as sessionScope,
          row_number() over (partition by ${tasks.adapterId}, ${tasks.chatId}
            order by ${traceSpans.startedAt} desc, ${traceSpans.id} desc) as rank
        from ${tasks} ${taskSpan}
        where ${traceSpans.name} = 'agent.run'
          and json_extract(${traceSpans.attrs}, '$.purpose') is null
      )
      select adapterId, chatId, taskId, startedAt, agentId, inputTokens,
        cachedInputTokens, instructionsHash, toolsHash, sessionScope
      from ranked where rank <= ${runsPerChat}
      order by adapterId, chatId, rank
    `) as PromptRunRecord[];
    const sessions = this.#db.all(sql`
      with compactions as (
        select ${tasks.adapterId} as adapterId, ${tasks.chatId} as chatId,
          count(*) as compactions, max(${traceSpans.endedAt}) as lastCompactionAt
        from ${tasks} ${taskSpan}
        where ${traceSpans.name} = 'agent.compaction' and ${traceSpans.status} = 'ok'
          and json_extract(${traceSpans.attrs}, '$.purpose') is null
        group by ${tasks.adapterId}, ${tasks.chatId}
      ),
      resets as (
        select ${traceSpans.endedAt} as endedAt,
          ${sessionScope(traceSpans.attrs)} as scope,
          json_extract(${traceSpans.attrs}, '$.adapterId') as adapterId,
          json_extract(${traceSpans.attrs}, '$.chatId') as chatId
        from ${traceSpans} where ${traceSpans.name} = 'session.reset'
      ),
      reset_chats as (
        select adapterId, chatId, endedAt from resets where adapterId is not null
        union all
        select ${tasks.adapterId}, ${tasks.chatId}, resets.endedAt
        from resets join ${traceSpans} on ${sessionScope(traceSpans.attrs)} = resets.scope
          and ${traceSpans.name} = 'agent.run'
        join ${tasks} on ${tasks.id} = json_extract(${traceSpans.attrs}, '$.taskId')
        where resets.adapterId is null
      ),
      last_resets as (
        select adapterId, chatId, max(endedAt) as lastResetAt
        from reset_chats group by adapterId, chatId
      )
      select ${chats.adapterId} as adapterId, ${chats.chatId} as chatId,
        coalesce(compactions.compactions, 0) as compactions,
        compactions.lastCompactionAt, last_resets.lastResetAt
      from ${chats}
      left join compactions on compactions.adapterId = ${chats.adapterId}
        and compactions.chatId = ${chats.chatId}
      left join last_resets on last_resets.adapterId = ${chats.adapterId}
        and last_resets.chatId = ${chats.chatId}
      order by ${chats.adapterId}, ${chats.chatId}
    `) as PromptSessionRecord[];
    return { runs, sessions };
  }

  listSpeedTurns(since: number) {
    // A message that joins a running task arrives later, so the earliest
    // decision is the message that started the task.
    const receivedAt = min(triggerDecisions.at);
    const turns = this.#db
      .select({
        id: tasks.id,
        adapterId: tasks.adapterId,
        chatId: tasks.chatId,
        status: tasks.status,
        finishedAt: tasks.finishedAt,
        receivedAt,
      })
      .from(tasks)
      .innerJoin(triggerDecisions, eq(triggerDecisions.taskId, tasks.id))
      .where(
        and(
          gte(tasks.createdAt, since),
          eq(triggerDecisions.triggered, true),
          inArray(tasks.status, ['sent', 'completed']),
          isNotNull(tasks.finishedAt),
        ),
      )
      .groupBy(tasks.id)
      .having(
        and(
          gte(receivedAt, since),
          // Scheduled turns and job and update wakes have nobody waiting for a reply.
          sql`count(*) filter (where ${triggerDecisions.reason} in ('scheduled', 'job', 'update')) = 0`,
        ),
      )
      .orderBy(receivedAt)
      .all() as SpeedTurnRecord[];
    const spans: TraceSpan[] = [];
    // Chunks stay below SQLite's limit on bound parameters.
    for (let index = 0; index < turns.length; index += 500) {
      const ids = turns.slice(index, index + 500).map(({ id }) => id);
      spans.push(
        ...this.#db
          .select()
          .from(traceSpans)
          .where(
            inArray(sql`json_extract(${traceSpans.attrs}, '$.taskId')`, ids),
          )
          .all(),
      );
    }
    return { spans, turns };
  }

  sessionHistory(scope: string): SessionHistory {
    const { name, startedAt, status, attrs } = traceSpans;
    const row = this.#db
      .select({
        compactions: sql<number>`count(*) filter (where ${name} = 'agent.compaction' and ${status} = 'ok')`,
        createdAt: sql<
          number | null
        >`min(${startedAt}) filter (where ${name} = 'agent.session.created')`,
        firstActivityAt: min(startedAt),
        tasks: sql<number>`count(distinct json_extract(${attrs}, '$.taskId')) filter (where ${name} = 'agent.run')`,
      })
      .from(traceSpans)
      .where(eq(sessionScope(attrs), scope))
      .get()!;
    return {
      compactions: row.compactions,
      createdAt: row.createdAt ?? undefined,
      firstActivityAt: row.firstActivityAt ?? undefined,
      tasks: row.tasks,
    };
  }

  private selectWorkspaceSettings() {
    return this.#db
      .select({ settings: workspaceSettings.settings })
      .from(workspaceSettings)
      .where(
        and(
          eq(workspaceSettings.adapterId, sql.placeholder('adapterId')),
          eq(workspaceSettings.chatId, sql.placeholder('chatId')),
        ),
      )
      .prepare();
  }

  #workspaceSettings?: ReturnType<SqliteStore['selectWorkspaceSettings']>;

  getWorkspaceSettings({ adapterId, chatId }: ChatRef) {
    return (this.#workspaceSettings ??= this.selectWorkspaceSettings()).get({
      adapterId,
      chatId,
    })?.settings;
  }

  setWorkspaceSettings(ref: ChatRef, settings: WorkspaceSettings) {
    this.#db
      .insert(workspaceSettings)
      .values({ ...ref, settings })
      .onConflictDoUpdate({
        target: [workspaceSettings.adapterId, workspaceSettings.chatId],
        set: { settings },
      })
      .run();
    this.#publishChat(ref);
  }

  #publishChat({ adapterId, chatId }: ChatRef) {
    this.#publish({ kind: 'chat', adapterId, chatId });
  }

  deliveryAddress(ref: ChatRef) {
    ref = this.resolveChat(ref);
    const chat = this.getChat(ref);
    if (!chat) return;
    const last = this.#db
      .select({ threadId: messages.threadId, userId: messages.userId })
      .from(messages)
      .where(and(chatScope(messages, ref), eq(messages.direction, 'inbound')))
      .orderBy(desc(messages.seq))
      .limit(1)
      .get();
    if (!last?.userId) return;
    const threadId = last.threadId ?? undefined;
    if (threadId !== undefined && !ref.chatId.endsWith(`_${threadId}`)) return;
    const chatId =
      threadId === undefined
        ? ref.chatId
        : ref.chatId.slice(0, -(threadId.length + 1));
    return { chatId, threadId, kind: chat.kind, userId: last.userId };
  }

  dataMigrationNotes() {
    return this.#migrationNotes;
  }

  createJob(job: JobRecord, limits: { chat: number; total: number }) {
    return this.#db.transaction(
      (tx) => {
        const runner = job.provider === 'runner';
        const counted = (scope?: ChatRef) =>
          tx
            .select({ value: count() })
            .from(jobs)
            .where(
              and(
                runner
                  ? and(
                      eq(jobs.provider, 'runner'),
                      inArray(jobs.status, activeJobStatuses),
                    )
                  : and(
                      eq(jobs.status, 'running'),
                      ne(jobs.provider, 'runner'),
                    ),
                scope && chatScope(jobs, scope),
              ),
            )
            .get()?.value ?? 0;
        if (counted() >= limits.total) return 'total' as const;
        if (counted(job) >= limits.chat) return 'chat' as const;
        tx.insert(jobs).values(job).run();
        return 'created' as const;
      },
      { behavior: 'immediate' },
    );
  }

  finishJob(
    id: string,
    result: Pick<JobRecord, 'endedAt' | 'exitCode' | 'output' | 'status'>,
  ) {
    return (
      this.#db
        .update(jobs)
        // A question may have been woken already; the end wakes again.
        .set({ ...result, notifiedAt: null })
        .where(and(eq(jobs.id, id), inArray(jobs.status, activeJobStatuses)))
        .returning()
        .get()
    );
  }

  updateJob(
    id: string,
    patch: Partial<Omit<JobRecord, 'id'>>,
    from?: readonly JobRecord['status'][],
  ) {
    return this.#db
      .update(jobs)
      .set(patch)
      .where(and(eq(jobs.id, id), from && inArray(jobs.status, from)))
      .returning()
      .get();
  }

  activeRunnerJobs(runnerId?: string) {
    return this.#db
      .select()
      .from(jobs)
      .where(
        and(
          eq(jobs.provider, 'runner'),
          inArray(jobs.status, activeJobStatuses),
          runnerId === undefined ? undefined : eq(jobs.runnerId, runnerId),
        ),
      )
      .orderBy(asc(jobs.startedAt), asc(jobs.id))
      .all();
  }

  addJobEvent(event: JobEvent) {
    return (
      this.#db.insert(jobEvents).values(event).onConflictDoNothing().run()
        .changes > 0
    );
  }

  jobEvents(
    jobId: string,
    {
      kinds,
      limit = 1000,
    }: { kinds?: readonly JobEvent['kind'][]; limit?: number } = {},
  ) {
    return (
      this.#db
        .select()
        .from(jobEvents)
        .where(
          and(
            eq(jobEvents.jobId, jobId),
            kinds && inArray(jobEvents.kind, kinds),
          ),
        )
        // Insertion order: gateway events count down, runner events up.
        .orderBy(desc(sql`${jobEvents}.rowid`))
        .limit(limit)
        .all()
        .reverse()
    );
  }

  nextGatewayJobSeq(jobId: string) {
    const lowest =
      this.#db
        .select({ value: min(jobEvents.seq) })
        .from(jobEvents)
        .where(eq(jobEvents.jobId, jobId))
        .get()?.value ?? 0;
    return Math.min(lowest, 0) - 1;
  }

  saveRunner(runner: RunnerRecord) {
    this.#db
      .insert(runners)
      .values(runner)
      .onConflictDoUpdate({ target: runners.id, set: runner })
      .run();
  }

  getRunner(id: string) {
    return this.#db.select().from(runners).where(eq(runners.id, id)).get();
  }

  loginExpiryNoticeSent(target: string, expiresAt: number, threshold: string) {
    return (
      this.#db
        .select({ target: loginExpiryNotices.target })
        .from(loginExpiryNotices)
        .where(
          and(
            eq(loginExpiryNotices.target, target),
            eq(loginExpiryNotices.expiresAt, expiresAt),
            eq(loginExpiryNotices.threshold, threshold),
          ),
        )
        .get() !== undefined
    );
  }

  recordLoginExpiryNotice(notice: {
    expiresAt: number;
    sentAt: number;
    target: string;
    threshold: string;
  }) {
    this.#db.transaction((tx) => {
      tx.delete(loginExpiryNotices)
        .where(
          and(
            eq(loginExpiryNotices.target, notice.target),
            ne(loginExpiryNotices.expiresAt, notice.expiresAt),
          ),
        )
        .run();
      tx.insert(loginExpiryNotices).values(notice).onConflictDoNothing().run();
    });
  }

  listRunners() {
    return this.#db.select().from(runners).orderBy(asc(runners.id)).all();
  }

  runnerByTokenHash(tokenHash: string) {
    return this.#db
      .select()
      .from(runners)
      .where(eq(runners.tokenHash, tokenHash))
      .get();
  }

  runnerByPairingDigest(digest: string) {
    return this.#db
      .select()
      .from(runners)
      .where(eq(runners.pairingDigest, digest))
      .get();
  }

  deleteRunner(id: string) {
    return this.#db.delete(runners).where(eq(runners.id, id)).run().changes > 0;
  }

  getJob(id: string) {
    return this.#db.select().from(jobs).where(eq(jobs.id, id)).get();
  }

  /**
   * The jobs on the other side of a ticket: in a ticket work chat, the jobs
   * for its ticket started in the ticket's origin chat; in a platform chat,
   * the jobs of the work chats whose ticket opened there.
   */
  #linkedJobs(ref: ChatRef) {
    const work = isWorkChat(ref);
    if (work && !/^[1-9]\d*$/u.test(ref.chatId)) return;
    const ticket = work
      ? and(
          eq(tickets.id, Number(ref.chatId)),
          eq(jobs.ticketId, tickets.id),
          eq(tickets.originAdapterId, jobs.adapterId),
          eq(tickets.originChatId, jobs.chatId),
        )
      : and(
          eq(jobs.adapterId, workAdapterId),
          eq(tickets.id, sql`cast(${jobs.chatId} as integer)`),
          eq(tickets.originAdapterId, ref.adapterId),
          eq(tickets.originChatId, ref.chatId),
        );
    return exists(
      this.#db
        .select({ one: sql`1` })
        .from(tickets)
        .where(ticket),
    );
  }

  listJobs(ref: ChatRef, limit: number, linked = false) {
    return this.#db
      .select()
      .from(jobs)
      .where(
        linked
          ? or(chatScope(jobs, ref), this.#linkedJobs(ref))
          : chatScope(jobs, ref),
      )
      .orderBy(desc(jobs.startedAt), desc(jobs.id))
      .limit(limit)
      .all();
  }

  interruptJobs(now: number, output: string) {
    return this.#db
      .update(jobs)
      .set({ status: 'interrupted', endedAt: now, output })
      .where(and(eq(jobs.status, 'running'), ne(jobs.provider, 'runner')))
      .returning()
      .all();
  }

  markJobNotified(id: string, at: number) {
    return (
      this.#db
        .update(jobs)
        .set({ notifiedAt: at })
        .where(and(eq(jobs.id, id), isNull(jobs.notifiedAt)))
        .run().changes > 0
    );
  }

  unnotifiedJobs() {
    return this.#db
      .select()
      .from(jobs)
      .where(
        and(
          inArray(jobs.status, [...finalJobStatuses, 'waiting_input']),
          isNull(jobs.notifiedAt),
        ),
      )
      .orderBy(asc(jobs.endedAt), asc(jobs.id))
      .all();
  }

  listRunnerJobs(limit: number) {
    return this.#db
      .select()
      .from(jobs)
      .where(eq(jobs.provider, 'runner'))
      .orderBy(desc(jobs.startedAt), desc(jobs.id))
      .limit(limit)
      .all();
  }

  listTicketJobs(ticketId: number, running?: boolean) {
    return this.#db
      .select()
      .from(jobs)
      .where(
        and(
          eq(jobs.ticketId, ticketId),
          running === undefined
            ? undefined
            : running
              ? inArray(jobs.status, activeJobStatuses)
              : inArray(jobs.status, finalJobStatuses),
        ),
      )
      .orderBy(desc(jobs.startedAt), desc(jobs.id))
      .all();
  }

  createTicket(ticket: Omit<TicketRecord, 'id'>) {
    return this.#db.insert(tickets).values(ticket).returning().get();
  }

  getTicket(id: number) {
    return this.#db.select().from(tickets).where(eq(tickets.id, id)).get();
  }

  updateTicket(id: number, patch: Parameters<Store['updateTicket']>[1]) {
    return this.#db
      .update(tickets)
      .set(patch)
      .where(eq(tickets.id, id))
      .returning()
      .get();
  }

  listTickets(filter: TicketFilter) {
    return this.#db
      .select()
      .from(tickets)
      .where(
        and(
          filter.ids ? inArray(tickets.id, [...filter.ids]) : undefined,
          filter.statuses
            ? inArray(tickets.status, [...filter.statuses])
            : undefined,
          filter.kind === undefined ? undefined : eq(tickets.kind, filter.kind),
          filter.project === undefined
            ? undefined
            : eq(tickets.project, filter.project),
          filter.parentId === undefined
            ? undefined
            : eq(tickets.parentId, filter.parentId),
        ),
      )
      .orderBy(desc(tickets.updatedAt), desc(tickets.id))
      .limit(filter.limit ?? -1)
      .all();
  }

  chatTickets(
    ref: ChatRef,
    statuses: readonly TicketStatus[],
    limit: number,
    openedIn?: ChatRef,
  ) {
    ref = this.resolveChat(ref);
    // A ticket belongs to a chat when it holds a message of the chat, was
    // opened there, such as a split child that has no message yet, or has the
    // chat as its home. Joining a message updates the ticket, so updated_at
    // also orders by activity.
    const tagged = this.#db
      .select({ one: sql`1` })
      .from(messages)
      .where(and(chatScope(messages, ref), eq(messages.ticketId, tickets.id)));
    const home = (chat: ChatRef) =>
      and(
        eq(tickets.homeAdapterId, chat.adapterId),
        eq(tickets.homeChatId, chat.chatId),
      );
    return this.#db
      .select(getColumns(tickets))
      .from(tickets)
      .where(
        and(
          inArray(tickets.status, [...statuses]),
          or(
            and(
              eq(tickets.originAdapterId, ref.adapterId),
              eq(tickets.originChatId, ref.chatId),
            ),
            home(ref),
            exists(tagged),
          ),
          openedIn &&
            or(
              and(
                eq(tickets.visibility, 'chat'),
                eq(tickets.originAdapterId, openedIn.adapterId),
                eq(tickets.originChatId, openedIn.chatId),
              ),
              home(openedIn),
            ),
        ),
      )
      .orderBy(desc(tickets.updatedAt), desc(tickets.id))
      .limit(limit)
      .all();
  }

  reportedTickets(ref: ChatRef, userId: string, limit: number) {
    ref = this.resolveChat(ref);
    const reported = this.#db
      .select({ one: sql`1` })
      .from(messages)
      .where(
        and(
          chatScope(messages, ref),
          eq(messages.ticketId, tickets.id),
          eq(messages.direction, 'inbound'),
          eq(messages.userId, userId),
        ),
      );
    return this.#db
      .select(getColumns(tickets))
      .from(tickets)
      .where(exists(reported))
      .orderBy(desc(tickets.updatedAt), desc(tickets.id))
      .limit(limit)
      .all();
  }

  addTicketRelation(relation: TicketRelation) {
    return (
      this.#db
        .insert(ticketRelations)
        .values(relation)
        .onConflictDoNothing()
        .run().changes > 0
    );
  }

  ticketRelations(ticketId: number) {
    return this.#db
      .select()
      .from(ticketRelations)
      .where(
        or(
          eq(ticketRelations.fromId, ticketId),
          eq(ticketRelations.toId, ticketId),
        ),
      )
      .orderBy(asc(ticketRelations.createdAt))
      .all();
  }

  addTicketEvent(event: Omit<TicketEvent, 'deliveredTo' | 'seq'>) {
    return this.#db.insert(ticketEvents).values(event).returning().get();
  }

  updateTicketEvent(seq: number, change: Pick<TicketEvent, 'at' | 'data'>) {
    return (
      this.#db
        .update(ticketEvents)
        .set(change)
        .where(and(eq(ticketEvents.seq, seq), isNull(ticketEvents.deliveredTo)))
        .run().changes > 0
    );
  }

  ticketEvents(query: Parameters<Store['ticketEvents']>[0]) {
    return (
      this.#db
        .select()
        .from(ticketEvents)
        .where(
          and(
            query.ticketId === undefined
              ? undefined
              : eq(ticketEvents.ticketId, query.ticketId),
            query.kind === undefined
              ? undefined
              : eq(ticketEvents.kind, query.kind),
            query.since === undefined
              ? undefined
              : gte(ticketEvents.at, query.since),
            query.pendingFor === undefined
              ? undefined
              : or(
                  isNull(ticketEvents.deliveredTo),
                  eq(ticketEvents.deliveredTo, query.pendingFor),
                ),
          ),
        )
        .orderBy(desc(ticketEvents.seq))
        // A negative LIMIT has no upper bound in SQLite.
        .limit(query.limit ?? -1)
        .all()
        .reverse()
    );
  }

  deliverTicketEvents(seqs: readonly number[], to: string) {
    if (!seqs.length) return;
    this.#db
      .update(ticketEvents)
      .set({ deliveredTo: to })
      .where(
        and(
          inArray(ticketEvents.seq, [...seqs]),
          isNull(ticketEvents.deliveredTo),
        ),
      )
      .run();
  }

  addTicketQuestions(
    ticketId: number,
    questions: readonly Pick<
      TicketQuestion,
      'category' | 'checked' | 'options' | 'proposal' | 'text'
    >[],
    createdAt: number,
  ) {
    return this.#db.transaction(
      (tx) => {
        let n =
          tx
            .select({ value: max(ticketQuestions.n) })
            .from(ticketQuestions)
            .where(eq(ticketQuestions.ticketId, ticketId))
            .get()?.value ?? 0;
        return questions.map((question) =>
          tx
            .insert(ticketQuestions)
            .values({
              ticketId,
              n: ++n,
              text: question.text,
              proposal: question.proposal,
              options: question.options,
              category: question.category,
              checked: question.checked,
              status: 'open',
              createdAt,
            })
            .returning()
            .get(),
        );
      },
      { behavior: 'immediate' },
    );
  }

  setTicketQuestionMessage(ticketId: number, n: number, messageRef: string) {
    this.#db
      .update(ticketQuestions)
      .set({ messageRef })
      .where(
        and(eq(ticketQuestions.ticketId, ticketId), eq(ticketQuestions.n, n)),
      )
      .run();
  }

  updateTicketQuestion(
    ticketId: number,
    n: number,
    patch: Parameters<Store['updateTicketQuestion']>[2],
  ) {
    return this.#db
      .update(ticketQuestions)
      .set(patch)
      .where(
        and(eq(ticketQuestions.ticketId, ticketId), eq(ticketQuestions.n, n)),
      )
      .returning()
      .get();
  }

  ticketQuestions(filter: Parameters<Store['ticketQuestions']>[0]) {
    return this.#db
      .select()
      .from(ticketQuestions)
      .where(
        and(
          filter.ticketId === undefined
            ? undefined
            : eq(ticketQuestions.ticketId, filter.ticketId),
          filter.status === undefined
            ? undefined
            : eq(ticketQuestions.status, filter.status),
        ),
      )
      .orderBy(asc(ticketQuestions.ticketId), asc(ticketQuestions.n))
      .all();
  }

  ticketQuestionsByMessage(messageRef: string) {
    return this.#db
      .select()
      .from(ticketQuestions)
      .where(eq(ticketQuestions.messageRef, messageRef))
      .orderBy(asc(ticketQuestions.ticketId), asc(ticketQuestions.n))
      .all();
  }

  addTicketArtifact(artifact: Omit<TicketArtifact, 'version'>) {
    return this.#db.transaction(
      (tx) => {
        const version =
          (tx
            .select({ value: max(ticketArtifacts.version) })
            .from(ticketArtifacts)
            .where(
              and(
                eq(ticketArtifacts.ticketId, artifact.ticketId),
                eq(ticketArtifacts.kind, artifact.kind),
              ),
            )
            .get()?.value ?? 0) + 1;
        return tx
          .insert(ticketArtifacts)
          .values({ ...artifact, version })
          .returning()
          .get();
      },
      { behavior: 'immediate' },
    );
  }

  ticketArtifacts(ticketId: number, latestOnly = false) {
    const rows = this.#db
      .select()
      .from(ticketArtifacts)
      .where(eq(ticketArtifacts.ticketId, ticketId))
      .orderBy(asc(ticketArtifacts.createdAt), asc(ticketArtifacts.version))
      .all();
    if (!latestOnly) return rows;
    const latest = new Map<string, TicketArtifact>();
    for (const row of rows) {
      const current = latest.get(row.kind);
      if (!current || current.version < row.version) latest.set(row.kind, row);
    }
    return [...latest.values()];
  }

  setTicketPlan(ticketId: number, items: readonly TicketPlanItem[]) {
    this.#db.transaction((tx) => {
      tx.delete(ticketPlan).where(eq(ticketPlan.ticketId, ticketId)).run();
      if (items.length)
        tx.insert(ticketPlan)
          .values(items.map((item) => ({ ...item, ticketId })))
          .run();
    });
  }

  ticketPlan(ticketId: number) {
    return this.#db
      .select({
        position: ticketPlan.position,
        text: ticketPlan.text,
        status: ticketPlan.status,
      })
      .from(ticketPlan)
      .where(eq(ticketPlan.ticketId, ticketId))
      .orderBy(asc(ticketPlan.position))
      .all();
  }

  ensureChat(
    chat: ChatRef & Pick<ChatRecord, 'kind' | 'title'>,
    allowlisted: boolean,
  ) {
    this.#db
      .insert(chats)
      .values({ ...chat, allowlisted, allowlistConfigured: true })
      .onConflictDoUpdate({
        target: [chats.adapterId, chats.chatId],
        set: { allowlisted, title: chat.title ?? undefined },
      })
      .run();
  }

  messageBySeq(seq: number) {
    const row = this.#db
      .select()
      .from(messages)
      .where(eq(messages.seq, seq))
      .get();
    return row && readMessage(row);
  }

  deleteTicketQuestion(ticketId: number, n: number) {
    this.#db
      .delete(ticketQuestions)
      .where(
        and(eq(ticketQuestions.ticketId, ticketId), eq(ticketQuestions.n, n)),
      )
      .run();
  }

  rewindChat(ref: ChatRef, seq: number) {
    ref = this.resolveChat(ref);
    this.#db.transaction((tx) => {
      repairSummary(tx, ref, seq);
      tx.update(chats)
        .set({ sessionAgentId: null, sessionModel: null })
        .where(chatScope(chats, ref))
        .run();
    });
  }

  setMessageDeleted(seq: number, deleted: boolean) {
    this.#db
      .update(messages)
      .set({ deleted })
      .where(eq(messages.seq, seq))
      .run();
  }

  reviseMessageText(seq: number, text: string) {
    const revised = this.#db.transaction((tx) => {
      const previous = tx
        .select({
          adapterId: messages.adapterId,
          chatId: messages.chatId,
          direction: messages.direction,
          metadata: messages.metadata,
          revision: messages.revision,
          text: messages.text,
        })
        .from(messages)
        .where(eq(messages.seq, seq))
        .get();
      if (!previous || previous.text === text) return;
      tx.insert(messageEdits)
        .values({
          seq,
          revision: previous.revision,
          metadata: previous.metadata,
          text: previous.text,
        })
        .run();
      tx.update(messages)
        .set({ text, revision: sql`${messages.revision} + 1` })
        .where(eq(messages.seq, seq))
        .run();
      return previous;
    });
    if (!revised) return false;
    const { adapterId, chatId, direction } = revised;
    this.#publish({ kind: 'message', adapterId, chatId, seq, direction });
    return true;
  }

  setMessageTicket(seq: number, ticketId: number | null) {
    this.#db
      .update(messages)
      .set({ ticketId })
      .where(eq(messages.seq, seq))
      .run();
  }

  moveMessage(seq: number, chatId: string) {
    // A row already present in the target conversation stays where it is.
    return (
      this.#db.run(
        sql`UPDATE OR IGNORE messages SET chat_id = ${chatId} WHERE seq = ${seq}`,
      ).changes > 0
    );
  }

  mergeTickets(from: number, into: number) {
    return this.#db.transaction(
      (tx) => {
        const target = String(into);
        const moved = tx
          .update(messages)
          .set({ ticketId: into })
          .where(eq(messages.ticketId, from))
          .run().changes;
        // The merged ticket's own conversation joins the target conversation.
        tx.run(
          sql`UPDATE OR IGNORE messages SET chat_id = ${target} WHERE adapter_id = ${workAdapterId} AND chat_id = ${String(from)}`,
        );
        // Jobs report to the target ticket, and its work chat wakes for them.
        tx.update(jobs)
          .set({ ticketId: into })
          .where(eq(jobs.ticketId, from))
          .run();
        tx.update(jobs)
          .set({ chatId: target })
          .where(
            and(
              eq(jobs.adapterId, workAdapterId),
              eq(jobs.chatId, String(from)),
            ),
          )
          .run();
        tx.update(tickets)
          .set({ parentId: into })
          .where(and(eq(tickets.parentId, from), ne(tickets.id, into)))
          .run();
        // Relations carry over; ones that would point at the target itself drop.
        const relations = tx
          .select()
          .from(ticketRelations)
          .where(
            or(
              eq(ticketRelations.fromId, from),
              eq(ticketRelations.toId, from),
            ),
          )
          .all();
        for (const relation of relations) {
          const moved = {
            ...relation,
            fromId: relation.fromId === from ? into : relation.fromId,
            toId: relation.toId === from ? into : relation.toId,
          };
          if (moved.fromId === moved.toId) continue;
          tx.insert(ticketRelations).values(moved).onConflictDoNothing().run();
        }
        const artifacts = tx
          .select()
          .from(ticketArtifacts)
          .where(eq(ticketArtifacts.ticketId, from))
          .orderBy(asc(ticketArtifacts.version))
          .all();
        for (const artifact of artifacts) {
          const version =
            (tx
              .select({ value: max(ticketArtifacts.version) })
              .from(ticketArtifacts)
              .where(
                and(
                  eq(ticketArtifacts.ticketId, into),
                  eq(ticketArtifacts.kind, artifact.kind),
                ),
              )
              .get()?.value ?? 0) + 1;
          tx.insert(ticketArtifacts)
            .values({ ...artifact, ticketId: into, version })
            .run();
        }
        tx.delete(ticketArtifacts)
          .where(eq(ticketArtifacts.ticketId, from))
          .run();
        const questions = tx
          .select()
          .from(ticketQuestions)
          .where(
            and(
              eq(ticketQuestions.ticketId, from),
              // Answered questions still wait for a decision in the target.
              inArray(ticketQuestions.status, ['open', 'answered']),
            ),
          )
          .orderBy(asc(ticketQuestions.n))
          .all();
        let n =
          tx
            .select({ value: max(ticketQuestions.n) })
            .from(ticketQuestions)
            .where(eq(ticketQuestions.ticketId, into))
            .get()?.value ?? 0;
        for (const question of questions) {
          tx.insert(ticketQuestions)
            .values({ ...question, ticketId: into, n: ++n })
            .run();
          tx.update(ticketQuestions)
            .set({ status: 'deferred', messageRef: null })
            .where(
              and(
                eq(ticketQuestions.ticketId, from),
                eq(ticketQuestions.n, question.n),
              ),
            )
            .run();
        }
        return {
          artifacts: artifacts.length,
          messages: Number(moved),
          questions: questions.length,
        };
      },
      { behavior: 'immediate' },
    );
  }

  createSchedule(schedule: ScheduleRecord, limit: number) {
    const changed = this.#db.transaction(
      () => this.#saveSchedule(schedule, limit),
      {
        behavior: 'immediate',
      },
    );
    if (changed) this.#publishSchedule(schedule.id);
    return changed;
  }

  #hasScheduleCapacity(schedule: ScheduleRecord, limit: number) {
    const active = this.#db
      .select({ value: count() })
      .from(schedules)
      .where(
        and(
          eq(schedules.adapterId, schedule.adapterId),
          eq(schedules.createdBy, schedule.createdBy),
          inArray(schedules.status, ['active', 'paused']),
        ),
      )
      .get();
    return (active?.value ?? 0) < limit;
  }

  getSchedule(id: string) {
    const row = this.#db
      .select()
      .from(schedules)
      .where(eq(schedules.id, id))
      .get();
    return row && scheduleRecord(row);
  }

  listOperatorSchedules(ref?: ChatRef) {
    return this.#db
      .select()
      .from(schedules)
      .where(
        and(
          ref && chatScope(schedules, ref),
          or(
            eq(schedules.operatorDeliveryApproval, 'approved'),
            isNotNull(schedules.operatorMutation),
          ),
          inArray(schedules.status, ['active', 'paused']),
        ),
      )
      .all()
      .map(scheduleRecord);
  }

  listSchedules(ref: ChatRef) {
    return this.#db
      .select()
      .from(schedules)
      .where(chatScope(schedules, ref))
      .all()
      .map(scheduleRecord);
  }

  scheduleStatus(
    adapterId: string,
    target: ScheduleAddress,
    sourceChatId?: string,
  ) {
    const destination = and(
      eq(schedules.adapterId, adapterId),
      sourceChatId === undefined
        ? undefined
        : eq(schedules.chatId, sourceChatId),
      eq(sql`json_extract(${schedules.target}, '$.chatId')`, target.chatId),
      sql`json_extract(${schedules.target}, '$.threadId') is ${target.threadId ?? null}`,
    );
    const filter = and(destination, eq(schedules.status, 'active'));
    return {
      count: this.#db
        .select({ value: count() })
        .from(schedules)
        .where(filter)
        .get()!.value,
      next: this.#db
        .select({
          id: schedules.id,
          action: schedules.action,
          nextDueAt: schedules.nextDueAt,
          timezone: schedules.timezone,
          trigger: schedules.trigger,
        })
        .from(schedules)
        .where(and(filter, isNotNull(schedules.nextDueAt)))
        .orderBy(asc(schedules.nextDueAt), asc(schedules.id))
        .get(),
      failed: this.#db
        .select({ id: schedules.id, failureReason: schedules.failureReason })
        .from(schedules)
        .innerJoin(scheduleRuns, eq(schedules.id, scheduleRuns.scheduleId))
        .where(
          and(
            destination,
            eq(schedules.status, 'failed'),
            eq(scheduleRuns.status, 'failed'),
          ),
        )
        .orderBy(desc(scheduleRuns.dueAt), schedules.id)
        .limit(1)
        .get(),
    };
  }

  dueSchedules(now: number, adapterIds: readonly string[]) {
    if (!adapterIds.length) return [];
    return this.#db
      .select()
      .from(schedules)
      .where(
        and(
          eq(schedules.status, 'active'),
          lte(schedules.nextDueAt, now),
          inArray(schedules.adapterId, [...adapterIds]),
        ),
      )
      .orderBy(asc(schedules.nextDueAt))
      .limit(100)
      .all()
      .map(scheduleRecord);
  }

  updateSchedule(
    schedule: ScheduleRecord,
    expected: ScheduleRecord,
    limit: number,
  ) {
    const changed = this.#db.transaction(
      () => this.#saveSchedule(schedule, limit, expected),
      { behavior: 'immediate' },
    );
    if (changed) this.#publishSchedule(schedule.id);
    return changed;
  }

  #saveSchedule(
    schedule: ScheduleRecord,
    limit: number,
    expected?: ScheduleRecord,
  ) {
    schedule = this.#resolveSchedule(schedule);
    if (
      (!expected ||
        (schedule.status === 'active' &&
          (expected.status === 'done' || expected.status === 'cancelled'))) &&
      !this.#hasScheduleCapacity(schedule, limit)
    )
      return false;
    if (!expected)
      return !!this.#db
        .insert(schedules)
        .values(schedule)
        .onConflictDoNothing()
        .returning({ id: schedules.id })
        .get();
    const nextDue =
      expected.nextDueAt === null
        ? isNull(schedules.nextDueAt)
        : eq(schedules.nextDueAt, expected.nextDueAt);
    return !!this.#db
      .update(schedules)
      .set({
        ...schedule,
        operatorDeliveryApproval: schedule.operatorDeliveryApproval ?? null,
        operatorMutation: schedule.operatorMutation ?? null,
      })
      .where(
        and(
          eq(schedules.id, expected.id),
          eq(schedules.status, expected.status),
          nextDue,
          ...scheduleVersion(expected),
        ),
      )
      .returning({ id: schedules.id })
      .get();
  }

  #resolveSchedule(schedule: ScheduleRecord) {
    return readdressSchedule(
      schedule,
      (chatId) =>
        this.resolveChat({ adapterId: schedule.adapterId, chatId }).chatId,
    );
  }

  claimScheduleRun(
    schedule: ScheduleRecord,
    run: ScheduleRun,
    nextDueAt: number | null,
    failureReason?: string,
    keepActive = false,
  ) {
    const change = this.#db.transaction(
      (tx) => {
        if (schedule.nextDueAt === null) return;
        const advanced = tx
          .update(schedules)
          .set({
            nextDueAt,
            status: failureReason
              ? 'failed'
              : nextDueAt === null && !keepActive
                ? 'done'
                : 'active',
            failureReason,
          })
          .where(
            and(
              eq(schedules.id, schedule.id),
              eq(schedules.status, 'active'),
              eq(schedules.nextDueAt, schedule.nextDueAt),
              ...scheduleVersion(schedule),
            ),
          )
          .returning({ id: schedules.id })
          .get();
        if (!advanced) return;
        const claimed = !!tx
          .insert(scheduleRuns)
          .values(run)
          .onConflictDoNothing()
          .returning({ id: scheduleRuns.scheduleId })
          .get();
        return { claimed };
      },
      { behavior: 'immediate' },
    );
    if (change) this.#publishSchedule(schedule.id);
    return change?.claimed ?? false;
  }

  finishScheduleRun(run: ScheduleRun) {
    const changed = this.#db
      .update(scheduleRuns)
      .set({
        status: run.status,
        finishedAt: run.finishedAt,
        ...(run.script && { script: run.script }),
      })
      .where(
        and(
          eq(scheduleRuns.scheduleId, run.scheduleId),
          eq(scheduleRuns.dueAt, run.dueAt),
          eq(scheduleRuns.status, 'claimed'),
        ),
      )
      .run();
    if (changed.changes) this.#publishSchedule(run.scheduleId);
  }

  forgetSelection(ref: ChatRef, query: ForgetQuery): ForgetMessage[] {
    ref = this.resolveChat(ref);
    const columns = {
      direction: messages.direction,
      messageId: messages.messageId,
      migratedFromChatId: messages.migratedFromChatId,
      recordedAt: messages.recordedAt,
      seq: messages.seq,
      ticketId: messages.ticketId,
      userId: messages.userId,
    };
    if (query.kind !== 'reply') {
      const start =
        query.kind === 'session'
          ? (this.#db
              .select({ seq: max(messages.seq) })
              .from(messages)
              .where(
                and(
                  chatScope(messages, ref),
                  eq(messages.direction, 'inbound'),
                  inArray(messages.text, sessionStartCommands),
                  lt(messages.seq, query.beforeSeq),
                ),
              )
              .get()?.seq ?? 0)
          : 0;
      return this.#db
        .select(columns)
        .from(messages)
        .where(
          and(
            chatScope(messages, ref),
            gt(messages.seq, start),
            lt(messages.seq, query.beforeSeq),
          ),
        )
        .orderBy(messages.seq)
        .all();
    }
    const found = new Map<number, ForgetMessage>();
    const visited = new Set<string>();
    let next: string | null = query.messageId;
    while (
      next !== null &&
      !visited.has(next) &&
      visited.size < forgetChainLimit
    ) {
      visited.add(next);
      const rows = this.#db
        .select({ ...columns, replyTo: messages.replyTo })
        .from(messages)
        .where(
          and(
            chatScope(messages, ref),
            eq(messages.messageId, next),
            eq(messages.migratedFromChatId, query.migratedFromChatId),
          ),
        )
        .all();
      next = null;
      for (const { replyTo, ...row } of rows) {
        found.set(row.seq, row);
        if (query.chain) next ??= replyTo;
      }
    }
    return [...found.values()].sort((a, b) => a.seq - b.seq);
  }

  forgetMessages(
    ref: ChatRef,
    seqs: readonly number[],
    options: ForgetOptions,
  ): ForgetCounts {
    ref = this.resolveChat(ref);
    const counts = this.#db.transaction(
      (tx) => {
        const counts: ForgetCounts = {};
        const add = (table: string, result: { changes: number | bigint }) => {
          counts[table] = (counts[table] ?? 0) + Number(result.changes);
        };
        const rows = chunked(seqs).flatMap((chunk) =>
          tx
            .select({
              direction: messages.direction,
              messageId: messages.messageId,
              migratedFromChatId: messages.migratedFromChatId,
              seq: messages.seq,
            })
            .from(messages)
            .where(and(chatScope(messages, ref), inArray(messages.seq, chunk)))
            .all(),
        );
        if (!rows.length) return counts;
        // Tasks started by a deleted inbound message.
        const sources = new Set(
          rows
            .filter(({ direction }) => direction === 'inbound')
            .map(({ messageId, migratedFromChatId }) =>
              JSON.stringify([messageId, migratedFromChatId]),
            ),
        );
        const taskIds = tx
          .select({
            id: tasks.id,
            sourceChatId: tasks.sourceChatId,
            sourceMessageId: tasks.sourceMessageId,
          })
          .from(tasks)
          .where(chatScope(tasks, ref))
          .all()
          .filter(({ sourceChatId, sourceMessageId }) =>
            sources.has(JSON.stringify([sourceMessageId, sourceChatId ?? ''])),
          )
          .map(({ id }) => id);
        for (const chunk of chunked(taskIds)) {
          add(
            'trace_spans',
            tx
              .delete(traceSpans)
              .where(
                inArray(
                  sql`json_extract(${traceSpans.attrs}, '$.taskId')`,
                  chunk,
                ),
              )
              .run(),
          );
          add(
            'tool_calls',
            tx.delete(toolCalls).where(inArray(toolCalls.taskId, chunk)).run(),
          );
          add(
            'task_events',
            tx
              .delete(taskEvents)
              .where(inArray(taskEvents.taskId, chunk))
              .run(),
          );
          add(
            'task_records',
            tx
              .delete(taskRecords)
              .where(inArray(taskRecords.taskId, chunk))
              .run(),
          );
          add(
            'approvals',
            tx.delete(approvals).where(inArray(approvals.taskId, chunk)).run(),
          );
          tx.update(triggerDecisions)
            .set({ taskId: null })
            .where(inArray(triggerDecisions.taskId, chunk))
            .run();
          add('tasks', tx.delete(tasks).where(inArray(tasks.id, chunk)).run());
        }
        const sent = rows.filter(({ direction }) => direction === 'outbound');
        if (sent.length)
          counts.trace_spans =
            (counts.trace_spans ?? 0) + forgetSentSpans(tx, ref, sent);
        for (const chunk of chunked(rows.map(({ seq }) => seq))) {
          add(
            'message_edits',
            tx
              .delete(messageEdits)
              .where(inArray(messageEdits.seq, chunk))
              .run(),
          );
          add(
            'trigger_decisions',
            tx
              .delete(triggerDecisions)
              .where(inArray(triggerDecisions.messageSeq, chunk))
              .run(),
          );
          add(
            'messages',
            tx.delete(messages).where(inArray(messages.seq, chunk)).run(),
          );
        }
        const summaryVersions = and(
          eq(chatSummaryVersions.adapterId, ref.adapterId),
          eq(chatSummaryVersions.chatId, ref.chatId),
        );
        if (options.dropSummary) {
          add(
            'chat_summaries',
            tx.delete(chatSummaries).where(chatScope(chatSummaries, ref)).run(),
          );
          add(
            'chat_summary_versions',
            tx.delete(chatSummaryVersions).where(summaryVersions).run(),
          );
        } else {
          // Every version through a deleted message repeats its content.
          const first = Math.min(...rows.map(({ seq }) => seq));
          const covered = (this.getSummary(ref)?.throughSeq ?? 0) >= first;
          repairSummary(tx, ref, first);
          if (covered) counts.chat_summaries = 1;
          add(
            'chat_summary_versions',
            tx
              .delete(chatSummaryVersions)
              .where(
                and(
                  summaryVersions,
                  gte(chatSummaryVersions.throughSeq, first),
                ),
              )
              .run(),
          );
        }
        const ids = new Set(options.evidenceIds);
        if (ids.size)
          for (const artifact of tx
            .select()
            .from(ticketArtifacts)
            .where(eq(ticketArtifacts.kind, 'evidence'))
            .all()) {
            const next = options.evidence(artifact);
            if (next === undefined) continue;
            const key = and(
              eq(ticketArtifacts.ticketId, artifact.ticketId),
              eq(ticketArtifacts.kind, artifact.kind),
              eq(ticketArtifacts.version, artifact.version),
            );
            if (next) {
              tx.update(ticketArtifacts).set(next).where(key).run();
              counts.ticket_evidence = (counts.ticket_evidence ?? 0) + 1;
            } else
              add(
                'ticket_artifacts',
                tx.delete(ticketArtifacts).where(key).run(),
              );
            // The artifact event repeats the title and lists the entries.
            for (const event of tx
              .select()
              .from(ticketEvents)
              .where(
                and(
                  eq(ticketEvents.ticketId, artifact.ticketId),
                  eq(ticketEvents.kind, 'artifact'),
                ),
              )
              .all()) {
              const data = event.data;
              if (
                data?.kind !== 'evidence' ||
                data.version !== artifact.version
              )
                continue;
              const where = eq(ticketEvents.seq, event.seq);
              if (!next) {
                add(
                  'ticket_events',
                  tx.delete(ticketEvents).where(where).run(),
                );
                continue;
              }
              tx.update(ticketEvents)
                .set({
                  data: {
                    ...data,
                    title: next.title,
                    ...(Array.isArray(data.messages) && {
                      messages: data.messages.filter(
                        (id: unknown) => typeof id !== 'string' || !ids.has(id),
                      ),
                    }),
                  },
                })
                .where(where)
                .run();
            }
          }
        return counts;
      },
      { behavior: 'immediate' },
    );
    if (counts.messages) this.#publish({ kind: 'chat', ...ref });
    return counts;
  }

  forgetSentSpans(
    ref: ChatRef,
    sent: readonly { messageId: string; migratedFromChatId: string | null }[],
  ) {
    ref = this.resolveChat(ref);
    return forgetSentSpans(this.#db, ref, sent);
  }

  forgetQuotes(ref: ChatRef, messageIds: readonly string[], prefix?: string) {
    ref = this.resolveChat(ref);
    const ids = new Set(messageIds);
    const changed: string[] = [];
    const counts: ForgetCounts = {};
    if (!ids.size) return { counts, messageIds: changed };
    type Metadata = NonNullable<MessageRecord['metadata']>;
    // Keeps only the ID of each quoted part that names a forgotten message.
    const withoutQuotes = (metadata: Metadata | null): Metadata | undefined => {
      const replyTo = metadata?.replyTo;
      if (
        !replyTo ||
        ((replyTo.id === undefined || !ids.has(replyTo.id)) &&
          !replyTo.replyChain?.some(({ id }) => ids.has(id)))
      )
        return;
      const { replyChain, ...head } = replyTo;
      return {
        ...metadata,
        replyTo: {
          ...(head.id !== undefined && ids.has(head.id)
            ? { id: head.id }
            : head),
          ...(replyChain && {
            replyChain: replyChain.map((part) =>
              ids.has(part.id) ? { id: part.id } : part,
            ),
          }),
        },
      };
    };
    this.#db.transaction(
      (tx) => {
        let first: number | undefined;
        for (const row of tx
          .select({
            seq: messages.seq,
            messageId: messages.messageId,
            metadata: messages.metadata,
          })
          .from(messages)
          .where(
            and(
              chatScope(messages, ref),
              sql`json_extract(${messages.metadata}, '$.replyTo') is not null`,
              ...(prefix === undefined
                ? []
                : [
                    sql`substr(${messages.messageId}, 1, ${prefix.length}) = ${prefix}`,
                  ]),
            ),
          )
          .all()) {
          const metadata = withoutQuotes(row.metadata);
          if (!metadata) continue;
          tx.update(messages)
            .set({ metadata, raw: sql<null>`null`, rawZ: sql<null>`null` })
            .where(eq(messages.seq, row.seq))
            .run();
          for (const edit of tx
            .select()
            .from(messageEdits)
            .where(eq(messageEdits.seq, row.seq))
            .all()) {
            const previous = withoutQuotes(edit.metadata);
            if (previous)
              tx.update(messageEdits)
                .set({ metadata: previous })
                .where(
                  and(
                    eq(messageEdits.seq, edit.seq),
                    eq(messageEdits.revision, edit.revision),
                  ),
                )
                .run();
          }
          changed.push(row.messageId);
          first = Math.min(first ?? row.seq, row.seq);
        }
        if (first === undefined) return;
        counts.quoted_messages = changed.length;
        // Every version through a changed message repeats the quote.
        const covered = (this.getSummary(ref)?.throughSeq ?? 0) >= first;
        repairSummary(tx, ref, first);
        if (covered) counts.chat_summaries = 1;
        const versions = tx
          .delete(chatSummaryVersions)
          .where(
            and(
              eq(chatSummaryVersions.adapterId, ref.adapterId),
              eq(chatSummaryVersions.chatId, ref.chatId),
              gte(chatSummaryVersions.throughSeq, first),
            ),
          )
          .run();
        if (versions.changes)
          counts.chat_summary_versions = Number(versions.changes);
      },
      { behavior: 'immediate' },
    );
    if (changed.length) this.#publish({ kind: 'chat', ...ref });
    return { counts, messageIds: changed };
  }

  interruptScheduleRuns(now: number) {
    this.#db
      .update(scheduleRuns)
      .set({ status: 'delivery-unknown', finishedAt: now })
      .where(eq(scheduleRuns.status, 'claimed'))
      .run();
  }

  getCursor(adapterId: string, stream: string) {
    return this.#db
      .select({
        offset: adapterCursors.offset,
        updatedAt: adapterCursors.updatedAt,
      })
      .from(adapterCursors)
      .where(
        and(
          eq(adapterCursors.adapterId, adapterId),
          eq(adapterCursors.stream, stream),
        ),
      )
      .get();
  }

  saveCursor(adapterId: string, stream: string, cursor: AdapterCursor) {
    this.#db
      .insert(adapterCursors)
      .values({ adapterId, stream, ...cursor })
      .onConflictDoUpdate({
        target: [adapterCursors.adapterId, adapterCursors.stream],
        set: cursor,
      })
      .run();
  }

  setAllowlisted(ref: ChatRef, allowlisted: boolean | null) {
    this.#db
      .update(chats)
      .set({
        allowlisted: allowlisted ?? false,
        allowlistConfigured: allowlisted !== null,
      })
      .where(chatScope(chats, ref))
      .run();
    this.#publishChat(ref);
  }

  setMemoryEnabled(ref: ChatRef, memoryEnabled: boolean) {
    this.#db
      .update(chats)
      .set({ memoryEnabled })
      .where(chatScope(chats, ref))
      .run();
  }

  setDevMode(ref: ChatRef, devMode: boolean) {
    this.#db.update(chats).set({ devMode }).where(chatScope(chats, ref)).run();
  }

  listProjects() {
    return this.#db.select().from(projects).orderBy(asc(projects.name)).all();
  }

  getProject(name: string) {
    return this.#db
      .select()
      .from(projects)
      .where(eq(projects.name, name))
      .get();
  }

  addProject(project: ProjectRecord) {
    return (
      this.#db.insert(projects).values(project).onConflictDoNothing().run()
        .changes > 0
    );
  }

  removeProject(name: string) {
    return (
      this.#db.delete(projects).where(eq(projects.name, name)).run().changes > 0
    );
  }

  updateProject(
    name: string,
    changes: Partial<Pick<ProjectRecord, 'commitIdentity' | 'delivery'>>,
  ) {
    return (
      this.#db
        .update(projects)
        .set(changes)
        .where(eq(projects.name, name))
        .run().changes > 0
    );
  }

  setProjectHead(name: string, lastHead: string) {
    this.#db
      .update(projects)
      .set({ lastHead })
      .where(eq(projects.name, name))
      .run();
  }

  unregisteredTicketProjects() {
    const rows = this.#db
      .select({ id: tickets.id, project: tickets.project })
      .from(tickets)
      .leftJoin(projects, eq(projects.name, tickets.project))
      .where(and(isNotNull(tickets.project), isNull(projects.name)))
      .orderBy(asc(tickets.id))
      .all();
    const byProject = new Map<string, number[]>();
    for (const { id, project } of rows)
      byProject.set(project!, [...(byProject.get(project!) ?? []), id]);
    return [...byProject].map(([project, ids]) => ({ project, ids }));
  }

  ticketMirrors(mirrorId: string) {
    return this.#db
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.adapterId, workAdapterId),
          eq(messages.messageId, mirrorId),
        ),
      )
      .orderBy(asc(messages.seq))
      .all()
      .map((row) => readMessage(row));
  }

  runningTicketJobs() {
    return this.#db
      .select()
      .from(jobs)
      .where(
        and(isNotNull(jobs.ticketId), inArray(jobs.status, activeJobStatuses)),
      )
      .orderBy(asc(jobs.startedAt), asc(jobs.id))
      .all();
  }

  setParallelLimit(ref: ChatRef, parallelLimit: number | null) {
    this.#db
      .update(chats)
      .set({ parallelLimit })
      .where(chatScope(chats, ref))
      .run();
  }

  initializeMemoryCursor(ref: ChatRef) {
    this.#db
      .update(chats)
      .set({
        memoryThroughSeq: sql`coalesce((select max(${messages.seq}) from ${messages} where ${chatScope(messages, ref)}), 0)`,
      })
      .where(and(chatScope(chats, ref), isNull(chats.memoryThroughSeq)))
      .run();
  }

  setMemoryCursor(ref: ChatRef, throughSeq: number) {
    const chat = this.getChat(ref);
    if (!chat || throughSeq <= (chat.memoryThroughSeq ?? 0)) return;
    const remaining = Object.entries(chat.memoryForgetThrough ?? {}).filter(
      ([, seq]) => seq > throughSeq,
    );
    this.#db
      .update(chats)
      .set({
        memoryThroughSeq: throughSeq,
        memoryForgetThrough: remaining.length
          ? Object.fromEntries(remaining)
          : null,
      })
      .where(chatScope(chats, ref))
      .run();
  }

  setMemoryForget(ref: ChatRef, key: string, throughSeq: number) {
    const chat = this.getChat(ref);
    if (!chat || throughSeq <= (chat.memoryThroughSeq ?? 0)) return;
    const marks = chat.memoryForgetThrough ?? {};
    this.#db
      .update(chats)
      .set({
        memoryForgetThrough: {
          ...marks,
          [key]: Math.max(marks[key] ?? 0, throughSeq),
        },
      })
      .where(chatScope(chats, ref))
      .run();
  }

  memoryRuns(ref: ChatRef) {
    return this.#db
      .select({
        createdAt: tasks.createdAt,
        finishedAt: tasks.finishedAt,
        memoryBatch: tasks.memoryBatch,
        status: tasks.status,
      })
      .from(tasks)
      .where(
        and(
          chatScope(tasks, ref),
          eq(tasks.purpose, 'memory'),
          // Only batch passes; a /memory reorganize pass has no batch.
          isNotNull(tasks.memoryBatch),
        ),
      )
      .orderBy(desc(tasks.createdAt), sql`${tasks}.rowid desc`)
      .limit(12)
      .all();
  }

  memoryMessages(
    ref: ChatRef,
    afterSeq: number,
    limit: number,
    throughSeq?: number,
  ) {
    return this.#db
      .select({
        at: sql`json_extract(${messages.metadata}, '$.at')`.mapWith(Number),
        seq: messages.seq,
        direction: messages.direction,
        userId: messages.userId,
        messageId: messages.messageId,
        recordedAt: messages.recordedAt,
        migratedFromChatId: messages.migratedFromChatId,
        replyTo: messages.replyTo,
        revision: messages.revision,
        text: messages.text,
      })
      .from(messages)
      .where(
        and(
          chatScope(messages, ref),
          isNull(messages.incognitoId),
          eq(messages.deleted, false),
          notLike(messages.messageId, 'schedule:%'),
          or(
            and(
              eq(messages.direction, 'inbound'),
              sql`json_type(${messages.metadata}, '$.botMessage') = 'false'`,
            ),
            and(
              eq(messages.direction, 'outbound'),
              sql`json_type(${messages.metadata}, '$.botMessage') = 'true'`,
            ),
          ),
          sql`json_type(${messages.metadata}, '$.forwarded') = 'false'`,
          sql`json_extract(${messages.metadata}, '$.incognitoPrompt') is not 1`,
          sql`json_extract(${messages.metadata}, '$.incognitoThread') is not 1`,
          sql`json_extract(${messages.metadata}, '$.privateReply') is not 1`,
          sql`json_extract(${messages.metadata}, '$.sessionBoundary') is not 1`,
          sql`json_extract(${messages.metadata}, '$.sideQuestion') is not 1`,
          gt(messages.seq, afterSeq),
          throughSeq === undefined ? undefined : lte(messages.seq, throughSeq),
        ),
      )
      .orderBy(messages.seq)
      .limit(limit)
      .all();
  }

  initializeReviewCursor(ref: ChatRef) {
    this.#db
      .update(chats)
      .set({
        reviewThroughSeq: sql`coalesce((select max(${messages.seq}) from ${messages} where ${chatScope(messages, ref)}), 0)`,
      })
      .where(and(chatScope(chats, ref), isNull(chats.reviewThroughSeq)))
      .run();
  }

  setReviewCursor(ref: ChatRef, seq: number) {
    this.#db
      .update(chats)
      .set({ reviewThroughSeq: seq })
      .where(chatScope(chats, ref))
      .run();
  }

  reviewRuns(ref: ChatRef) {
    return this.#db
      .select({
        createdAt: tasks.createdAt,
        finishedAt: tasks.finishedAt,
        status: tasks.status,
      })
      .from(tasks)
      .where(and(chatScope(tasks, ref), eq(tasks.purpose, 'review')))
      .orderBy(desc(tasks.createdAt), sql`${tasks}.rowid desc`)
      .limit(12)
      .all();
  }

  reviewUsage(since: number) {
    const { attrs, name, startedAt } = traceSpans;
    const field = <T>(path: string) => sql<T>`json_extract(${attrs}, ${path})`;
    const number = (path: string) =>
      sql<number | null>`json_extract(${attrs}, ${path})`.mapWith(Number);
    // `trace_spans_started_at` serves the time range.
    return this.#db
      .select({
        at: startedAt,
        model: field<string | null>('$.model'),
        costUsd: number('$.costUsd'),
        inputTokens: number('$.inputTokens'),
        outputTokens: number('$.outputTokens'),
        cachedInputTokens: number('$.cachedInputTokens'),
        cacheWriteTokens: number('$.cacheWriteTokens'),
      })
      .from(traceSpans)
      .where(
        and(
          gte(startedAt, since),
          eq(name, 'agent.usage'),
          sql`json_extract(${attrs}, '$.purpose') = 'review'`,
        ),
      )
      .orderBy(startedAt, traceSpans.id)
      .all();
  }

  outboundAfter(ref: ChatRef, afterSeq: number, limit: number) {
    return this.#db
      .select({
        seq: messages.seq,
        messageId: messages.messageId,
        migratedFromChatId: sql<
          string | null
        >`nullif(${messages.migratedFromChatId}, '')`,
        recordedAt: messages.recordedAt,
        text: messages.text,
        deleted: messages.deleted,
      })
      .from(messages)
      .where(
        and(
          chatScope(messages, ref),
          isNull(messages.incognitoId),
          eq(messages.direction, 'outbound'),
          gt(messages.seq, afterSeq),
        ),
      )
      .orderBy(messages.seq)
      .limit(limit)
      .all();
  }

  newestMessageAt(ref: ChatRef) {
    return (
      this.#db
        .select({ recordedAt: messages.recordedAt })
        .from(messages)
        .where(chatScope(messages, ref))
        .orderBy(desc(messages.seq))
        .limit(1)
        .get()?.recordedAt ?? undefined
    );
  }

  setTriggerMode(ref: ChatRef, triggerMode: TriggerMode | null) {
    this.#db
      .update(chats)
      .set({ triggerMode })
      .where(chatScope(chats, ref))
      .run();
    this.#publishChat(ref);
  }

  setChatRoute(ref: ChatRef, route: ChatRoute, invalidateSession = true) {
    this.#db
      .update(chats)
      .set({
        ...route,
        ...(invalidateSession && { sessionAgentId: null, sessionModel: null }),
      })
      .where(chatScope(chats, ref))
      .run();
    this.#publishChat(ref);
  }

  recordInbound(
    chat: ChatRef & Pick<ChatRecord, 'kind' | 'title'>,
    user: Parameters<Store['recordInbound']>[1],
    message: InboundRecord,
    edited = false,
  ) {
    const { chatId } = this.resolveChat(chat);
    message = {
      ...message,
      chatId,
      migratedFromChatId:
        message.migratedFromChatId ??
        (chatId === chat.chatId ? '' : chat.chatId),
    };
    if (chatId !== chat.chatId)
      chat = { ...chat, chatId, kind: 'supergroup', title: null };
    const recorded = this.#db.transaction((tx) => {
      let revised = false;
      let editedThreadId: number | undefined;
      if (edited) {
        const previous = tx
          .select({
            incognitoId: messages.incognitoId,
            seq: messages.seq,
            revision: messages.revision,
            metadata: messages.metadata,
            text: messages.text,
          })
          .from(messages)
          .where(
            and(
              chatScope(messages, message),
              eq(messages.direction, 'inbound'),
              eq(messages.messageId, message.messageId),
              eq(messages.migratedFromChatId, message.migratedFromChatId ?? ''),
            ),
          )
          .get();
        if (previous) {
          const metadata =
            message.metadata === undefined
              ? previous.metadata
              : message.metadata;
          const incognitoPrompt =
            previous.metadata?.incognitoPrompt ?? metadata?.incognitoPrompt;
          const incognitoThread =
            previous.incognitoId === null
              ? metadata?.incognitoThread
              : previous.metadata?.incognitoThread;
          if (metadata || incognitoPrompt || incognitoThread)
            message.metadata = {
              ...metadata,
              // Editing an old row must not make it eligible for memory.
              botMessage:
                previous.metadata?.botMessage === undefined
                  ? undefined
                  : metadata?.botMessage,
              forwarded:
                previous.metadata?.forwarded === undefined
                  ? undefined
                  : metadata?.forwarded,
              incognitoPrompt,
              incognitoThread,
            };
          if (previous.incognitoId === null && incognitoThread)
            editedThreadId = message.incognitoId ?? previous.seq;
        }
        revised = Boolean(
          previous &&
          (previous.text !== message.text ||
            (message.metadata !== undefined &&
              JSON.stringify(previous.metadata ?? null) !==
                JSON.stringify(message.metadata))),
        );
        if (previous && revised)
          tx.insert(messageEdits)
            .values({
              seq: previous.seq,
              revision: previous.revision,
              metadata: previous.metadata,
              text: previous.text,
            })
            .run();
      }
      const rawZ =
        message.raw == null || message.metadata?.incognitoPrompt
          ? null
          : encodeRecord(message.raw, true);
      const insert = tx.insert(messages).values({
        ...message,
        incognitoId:
          message.incognitoId ?? this.getChat(chat)?.incognitoId ?? null,
        raw: null,
        rawZ,
        recordedAt: Date.now(),
      });
      let result = (
        edited
          ? insert.onConflictDoUpdate({
              target: [
                messages.adapterId,
                messages.chatId,
                messages.direction,
                messages.messageId,
                messages.migratedFromChatId,
              ],
              set: {
                incognitoId: editedThreadId,
                text: message.text,
                raw: null,
                rawZ,
                replyTo: message.replyTo,
                albumId: message.albumId,
                metadata: message.metadata,
                revision: revised
                  ? sql`${messages.revision} + 1`
                  : messages.revision,
              },
            })
          : insert.onConflictDoNothing()
      )
        .returning()
        .get();
      if (!result) return;
      if (result.metadata?.incognitoThread && result.incognitoId === null) {
        // The root's sequence is assigned by the insert.
        result = tx
          .update(messages)
          .set({ incognitoId: result.seq })
          .where(eq(messages.seq, result.seq))
          .returning()
          .get()!;
      }
      if (edited) repairSummary(tx, chat, result.seq);
      tx.insert(chats)
        .values(chat)
        .onConflictDoUpdate({
          target: [chats.adapterId, chats.chatId],
          set: { kind: chat.kind, title: chat.title ?? undefined },
        })
        .run();
      saveUser(tx, user);
      return result;
    });
    if (recorded) {
      const { adapterId, chatId, seq, direction } = recorded;
      this.#publish({ kind: 'message', adapterId, chatId, seq, direction });
    }
    return recorded && readMessage(recorded);
  }

  recordOutbound(message: NewMessage, taskId?: string) {
    const { chatId } = this.resolveChat(message);
    if (chatId !== message.chatId)
      message = { ...message, chatId, migratedFromChatId: message.chatId };
    const { recorded, task } = this.#db.transaction((tx) => {
      const recorded = tx
        .insert(messages)
        .values({
          ...message,
          incognitoId:
            message.incognitoId ?? this.getChat(message)?.incognitoId,
          raw: null,
          rawZ: message.raw == null ? null : encodeRecord(message.raw, true),
          recordedAt: Date.now(),
        })
        .onConflictDoNothing()
        .returning({ seq: messages.seq })
        .get();
      const task = taskId
        ? tx
            .update(tasks)
            .set({ status: 'sent', finishedAt: Date.now() })
            .where(and(eq(tasks.id, taskId), ne(tasks.status, 'cancelled')))
            .returning()
            .get()
        : undefined;
      return { recorded, task };
    });
    if (recorded)
      this.#publish({
        kind: 'message',
        adapterId: message.adapterId,
        chatId,
        seq: recorded.seq,
        direction: message.direction,
      });
    if (task) this.#publishTask(task);
    return recorded?.seq;
  }

  messageAlbum(
    ref: ChatRef,
    albumId: string,
    migratedFromChatId: string,
    incognitoThreadId?: number,
  ) {
    ref = this.resolveChat(ref);
    const incognitoId = this.getChat(ref)?.incognitoId ?? null;
    let attachmentOffset = 0;
    return this.#db
      .select({
        ...getColumns(messages),
        raw: sql<null>`null`,
        rawZ: sql<null>`null`,
        visible: visibleToAgent(incognitoId, incognitoThreadId)!,
      })
      .from(messages)
      .where(
        and(
          chatScope(messages, ref),
          eq(messages.albumId, albumId),
          eq(messages.migratedFromChatId, migratedFromChatId),
        ),
      )
      .orderBy(messages.seq)
      .all()
      .flatMap(({ visible, ...row }) => {
        const offset = attachmentOffset;
        attachmentOffset += row.metadata?.attachments?.length ?? 0;
        return visible
          ? [
              {
                ...this.#redactMessageReply(
                  ref,
                  row,
                  incognitoId,
                  'background',
                  incognitoThreadId,
                ),
                attachmentOffset: offset,
              },
            ]
          : [];
      });
  }

  quotedAttachmentMessage(
    ref: ChatRef,
    messageId: string,
    migratedFromChatId: string,
    sourceSeq?: number,
    incognitoThreadId?: number,
  ) {
    ref = this.resolveChat(ref);
    const incognitoId = this.getChat(ref)?.incognitoId ?? null;
    if (
      sourceSeq === undefined &&
      (!this.#messageVisible(ref, messageId, migratedFromChatId, {
        incognitoId,
        incognitoThreadId,
      }) ||
        this.isSetupSecret(ref, messageId, migratedFromChatId))
    )
      return;
    const row = this.#db
      .select({
        ...getColumns(messages),
        raw: sql<null>`null`,
        rawZ: sql<null>`null`,
      })
      .from(messages)
      .where(
        and(
          chatScope(messages, ref),
          visibleToAgent(incognitoId, incognitoThreadId),
          eq(messages.deleted, false),
          sourceSeq === undefined
            ? and(
                eq(messages.replyTo, messageId),
                eq(messages.migratedFromChatId, migratedFromChatId),
                sql`json_array_length(${messages.metadata}, '$.replyTo.attachments') > 0`,
              )
            : eq(messages.seq, sourceSeq),
        ),
      )
      .orderBy(desc(messages.seq))
      .get();
    if (!row) return;
    const visible = this.#redactMessageReply(
      ref,
      row,
      incognitoId,
      sourceSeq === undefined ? 'background' : 'explicit',
      incognitoThreadId,
    );
    const reply = visible.metadata?.replyTo;
    const target =
      sourceSeq === undefined
        ? reply
        : reply?.replyChain?.find(({ id }) => id === messageId);
    if (target?.attachments?.length) return visible;
  }

  messageVisible(
    ref: ChatRef,
    messageId: string,
    migratedFromChatId: string,
    incognitoThreadId?: number,
  ) {
    ref = this.resolveChat(ref);
    return this.#messageVisible(ref, messageId, migratedFromChatId, {
      incognitoId: this.getChat(ref)?.incognitoId ?? null,
      incognitoThreadId,
    });
  }

  replyTargetVisible(
    ref: ChatRef,
    messageId: string,
    migratedFromChatId: string,
  ) {
    ref = this.resolveChat(ref);
    return this.#messageVisible(ref, messageId, migratedFromChatId, {
      reply: 'explicit',
    });
  }

  #messageVisible(
    ref: ChatRef,
    messageId: string,
    migratedFromChatId: string,
    visibility: MessageVisibility,
  ): boolean {
    const { incognitoId, reply } = visibility;
    const incognitoThreadId =
      reply === 'explicit' ? undefined : visibility.incognitoThreadId;
    if (reply && this.isSetupSecret(ref, messageId, migratedFromChatId))
      return false;
    const window =
      reply === 'explicit'
        ? undefined
        : reply === 'background' &&
            incognitoId !== null &&
            incognitoThreadId === undefined
          ? or(
              isNull(messages.incognitoId),
              eq(messages.incognitoId, incognitoId),
            )
          : visibleToAgent(incognitoId, incognitoThreadId);
    const eligible = and(
      window,
      eq(messages.deleted, false),
      reply
        ? sql`json_extract(${messages.metadata}, '$.privateReply') is not 1`
        : undefined,
      reply === 'background'
        ? sql`json_extract(${messages.metadata}, '$.sideQuestion') is not 1`
        : undefined,
    );
    const rows = this.#db
      .select({
        visible: sql<number | null>`(${eligible})`,
      })
      .from(messages)
      .where(
        and(
          chatScope(messages, ref),
          inArray(messages.direction, ['inbound', 'outbound']),
          eq(messages.messageId, messageId),
          eq(messages.migratedFromChatId, migratedFromChatId),
        ),
      )
      .all();
    if (!rows.length && reply === 'explicit' && migratedFromChatId === '') {
      const migrated = this.getMessage(ref, messageId, undefined, false);
      if (migrated?.metadata?.incognitoThread && migrated.migratedFromChatId)
        return this.#messageVisible(
          ref,
          messageId,
          migrated.migratedFromChatId,
          visibility,
        );
    }
    return rows.length
      ? rows.every(({ visible }) => visible)
      : !reply && incognitoId === null && incognitoThreadId === undefined;
  }

  visibleReply(
    ref: ChatRef,
    reply: ReplyTarget,
    migratedFromChatId: string,
    incognitoThreadId?: number,
  ) {
    ref = this.resolveChat(ref);
    return this.#visibleReply(
      ref,
      reply,
      migratedFromChatId,
      this.getChat(ref)?.incognitoId ?? null,
      'explicit',
      incognitoThreadId,
    );
  }

  #visibleReply(
    ref: ChatRef,
    reply: ReplyTarget,
    migratedFromChatId: string,
    incognitoId: number | null,
    replyVisibility: ReplyVisibility = 'explicit',
    incognitoThreadId?: number,
  ): ReplyTarget {
    const { id } = reply;
    // A quote from outside this chat names no message here to hide.
    if (id === undefined) return reply;
    const chain = reply.replyChain;
    if (!chain?.length)
      return this.#messageVisible(ref, id, migratedFromChatId, {
        incognitoId,
        incognitoThreadId,
      })
        ? reply
        : this.#hiddenReply(ref, id, reply.quote);
    // Keep the original reply filters for history tools, summaries, and unscoped attachment lookups.
    const visibility: MessageVisibility =
      replyVisibility === 'explicit'
        ? { reply: 'explicit' }
        : { incognitoId, incognitoThreadId, reply: 'background' };
    // Walk from the direct quote toward older ancestors, dropping any prefix beyond a hidden link.
    const hidden = chain.findLastIndex(
      (part) =>
        !this.#messageVisible(ref, part.id, migratedFromChatId, visibility),
    );
    if (hidden === -1) return reply;
    if (hidden === chain.length - 1)
      return this.#hiddenReply(ref, id, reply.quote);
    return { ...reply, replyChain: chain.slice(hidden + 1) };
  }

  /**
   * A reply whose target the chat cannot show keeps only its ID. A ticket
   * work chat also keeps the quote, which is part of the sender's own message,
   * when the target is only missing from the work chat but still visible in
   * the platform chat the mirror came from.
   */
  #hiddenReply(ref: ChatRef, id: string, quote?: string): ReplyTarget {
    const origin =
      quote !== undefined && isWorkChat(ref) ? parseMirrorId(id) : undefined;
    if (!origin) return { id };
    // A group that became a supergroup keeps its messages under the old chat ID.
    const chat = this.resolveChat(origin);
    const migratedFrom = chat.chatId === origin.chatId ? '' : origin.chatId;
    return this.#messageVisible(chat, origin.messageId, migratedFrom, {
      reply: 'explicit',
    }) &&
      this.#messageVisible(chat, origin.messageId, migratedFrom, {
        incognitoId: null,
      })
      ? { id, quote }
      : { id };
  }

  #redactMessageReply<
    Row extends Pick<
      MessageRecord,
      'metadata' | 'migratedFromChatId' | 'replyTo'
    >,
  >(
    ref: ChatRef,
    row: Row,
    incognitoId: number | null,
    replyVisibility: ReplyVisibility,
    incognitoThreadId?: number,
  ): Row {
    const replyId = row.metadata?.replyTo?.id ?? row.replyTo;
    if (!replyId) return row;
    const target = row.metadata?.replyTo ?? { id: replyId };
    const visible = this.#visibleReply(
      ref,
      target,
      row.migratedFromChatId,
      incognitoId,
      replyVisibility,
      incognitoThreadId,
    );
    if (visible === target) return row;
    return {
      ...row,
      metadata: { ...row.metadata, replyTo: visible },
      ...('raw' in row && { raw: null }),
    };
  }

  getMessage(
    ref: ChatRef,
    messageId: string,
    migratedFromChatId?: string,
    includeRaw = true,
  ) {
    const fields = getColumns(messages);
    const row = this.#db
      .select(
        includeRaw
          ? fields
          : { ...fields, raw: sql<null>`null`, rawZ: sql<null>`null` },
      )
      .from(messages)
      .where(
        and(
          chatScope(messages, ref),
          eq(messages.messageId, messageId),
          migratedFromChatId === undefined
            ? undefined
            : eq(messages.migratedFromChatId, migratedFromChatId),
        ),
      )
      .orderBy(messages.migratedFromChatId, messages.direction)
      .get();
    return row && readMessage(row);
  }

  markDeleted(ref: ChatRef, messageId: string, migratedFromChatId = '') {
    const changed = this.#db.transaction((tx) => {
      const deleted = tx
        .update(messages)
        .set({ deleted: true })
        .where(
          and(
            chatScope(messages, ref),
            eq(messages.messageId, messageId),
            eq(messages.migratedFromChatId, migratedFromChatId),
            eq(messages.deleted, false),
          ),
        )
        .returning({ seq: messages.seq, direction: messages.direction })
        .all();
      if (deleted.length)
        repairSummary(tx, ref, Math.min(...deleted.map(({ seq }) => seq)));
      return deleted;
    });
    for (const { seq, direction } of changed)
      this.#publish({
        kind: 'message',
        adapterId: ref.adapterId,
        chatId: ref.chatId,
        seq,
        direction,
      });
  }

  private selectSummary() {
    return this.#db
      .select()
      .from(chatSummaries)
      .where(
        and(
          eq(chatSummaries.adapterId, sql.placeholder('adapterId')),
          eq(chatSummaries.chatId, sql.placeholder('chatId')),
        ),
      )
      .prepare();
  }

  #summary?: ReturnType<SqliteStore['selectSummary']>;

  getSummary({ adapterId, chatId }: ChatRef) {
    return (this.#summary ??= this.selectSummary()).get({ adapterId, chatId });
  }

  getSummaryStatus(ref: ChatRef) {
    const summary = this.getSummary(ref);
    if (!summary?.text) return;
    const { value } = this.#db
      .select({ value: count() })
      .from(messages)
      .where(
        and(
          chatScope(messages, ref),
          eq(messages.deleted, false),
          lte(messages.seq, summary.throughSeq),
          visibleToAgent(this.getChat(ref)?.incognitoId ?? null),
        ),
      )
      .get()!;
    return { messages: value, updatedAt: summary.updatedAt };
  }

  beginSummary(ref: ChatRef) {
    this.#db
      .insert(chatSummaries)
      .values({ ...ref, revision: 0, text: '', throughSeq: 0 })
      .onConflictDoNothing()
      .run();
    return this.getSummary(ref)!;
  }

  saveSummary(summary: ChatSummary) {
    const changed = this.#db.transaction((tx) => {
      if (this.getChat(summary)?.incognitoId != null) return false;
      const row = tx
        .update(chatSummaries)
        .set({
          revision: sql`${chatSummaries.revision} + 1`,
          text: summary.text,
          throughSeq: summary.throughSeq,
          updatedAt: Date.now(),
        })
        .where(
          and(
            chatScope(chatSummaries, summary),
            eq(chatSummaries.revision, summary.revision),
            gt(sql`${summary.throughSeq}`, chatSummaries.throughSeq),
          ),
        )
        .returning()
        .get();
      if (row) saveSummaryVersion(tx, row);
      return Boolean(row);
    });
    if (changed) {
      const { adapterId, chatId, throughSeq } = summary;
      this.#publish({ kind: 'summary', adapterId, chatId, throughSeq });
    }
    return changed;
  }

  summaryMessages(
    ref: ChatRef,
    afterSeq: number,
    throughSeq: number,
    limit: number,
    offset = 0,
  ) {
    ref = this.resolveChat(ref);
    const incognitoId = this.getChat(ref)?.incognitoId ?? null;
    return this.#db
      .select({
        ...getColumns(messages),
        raw: sql<null>`null`,
        rawZ: sql<null>`null`,
        displayName: users.display,
      })
      .from(messages)
      .leftJoin(
        users,
        and(
          eq(users.adapterId, messages.adapterId),
          eq(users.userId, messages.userId),
        ),
      )
      .where(
        and(
          chatScope(messages, ref),
          visibleToAgent(incognitoId),
          eq(messages.deleted, false),
          sql`json_extract(${messages.metadata}, '$.sideQuestion') is not 1`,
          gt(messages.seq, afterSeq),
          lte(messages.seq, throughSeq),
        ),
      )
      .orderBy(messages.seq)
      .limit(limit)
      .offset(offset)
      .all()
      .map((row) =>
        this.#redactMessageReply(
          ref,
          readMessage(row),
          incognitoId,
          'background',
        ),
      );
  }

  recentMessages(
    ref: ChatRef,
    options: Parameters<Store['recentMessages']>[1],
  ) {
    ref = this.resolveChat(ref);
    const incognitoId = this.getChat(ref)?.incognitoId ?? null;
    const { afterSeq, incognitoThreadId } = options;
    const resumed = afterSeq !== undefined;
    const filter = and(
      chatScope(messages, ref),
      eq(messages.deleted, false),
      lte(messages.seq, options.throughSeq),
      visibleToAgent(incognitoId, incognitoThreadId),
      incognitoId === null || incognitoThreadId !== undefined
        ? undefined
        : and(
            gt(messages.seq, incognitoId),
            sql`json_extract(${messages.metadata}, '$.sessionBoundary') is not 1`,
          ),
      or(
        eq(messages.seq, options.throughSeq),
        sql`json_extract(${messages.metadata}, '$.sideQuestion') is not 1`,
      ),
      resumed ? gt(messages.seq, afterSeq) : undefined,
      options.afterSummarySeq === undefined
        ? undefined
        : gt(messages.seq, options.afterSummarySeq),
      options.skipSeq?.length
        ? notInArray(messages.seq, [...options.skipSeq])
        : undefined,
      fromSource(options.sourcePrefix),
      resumed
        ? or(
            eq(messages.direction, 'inbound'),
            // Replies from other tasks can be absent from the native session.
            sql`json_extract(${messages.metadata}, '$.agentReply') = 1`,
            sql`json_extract(${messages.metadata}, '$.askReply') = 1`,
          )
        : undefined,
    );
    const fields = getColumns(messages);
    const query = this.#db
      .select(
        options.includeRaw === false
          ? {
              ...fields,
              raw: sql<null>`null`,
              rawZ: sql<null>`null`,
              displayName: users.display,
            }
          : { ...fields, displayName: users.display },
      )
      .from(messages)
      .leftJoin(
        users,
        and(
          eq(users.adapterId, messages.adapterId),
          eq(users.userId, messages.userId),
        ),
      )
      .where(filter)
      .orderBy(desc(messages.seq));
    return (
      resumed || options.limit === undefined
        ? query.all()
        : query.limit(options.limit).all()
    )
      .reverse()
      .map((row) =>
        this.#redactMessageReply(
          ref,
          readMessage(row),
          incognitoId,
          'explicit',
          incognitoThreadId,
        ),
      );
  }

  historyMessages(ref: ChatRef, options: HistoryQuery) {
    ref = this.resolveChat(ref);
    const incognitoId = this.getChat(ref)?.incognitoId ?? null;
    const search = 'terms' in options ? options : undefined;
    const positions =
      search?.terms.map(
        (term) => sql<number>`instr(lower(${messages.text}), lower(${term}))`,
      ) ?? [];
    const earliest =
      positions.length > 1
        ? sql<number>`min(${sql.join(
            positions.map(
              (position) =>
                sql`coalesce(nullif(${position}, 0), ${Number.MAX_SAFE_INTEGER})`,
            ),
            sql`, `,
          )})`
        : positions[0];
    const filter =
      'fromSeq' in options
        ? and(
            gte(messages.seq, options.fromSeq),
            lte(messages.seq, options.throughSeq),
            options.fromTime === undefined
              ? undefined
              : gte(messages.recordedAt, options.fromTime),
            options.toTime === undefined
              ? undefined
              : lte(messages.recordedAt, options.toTime),
          )
        : 'seqs' in options
          ? inArray(messages.seq, options.seqs)
          : and(
              (options.match === 'all' ? and : or)(
                ...positions.map((position) => gt(position, 0)),
              ) ?? sql`0`,
              options.beforeSeq === undefined
                ? undefined
                : lt(messages.seq, options.beforeSeq),
              options.fromTime === undefined
                ? undefined
                : gte(messages.recordedAt, options.fromTime),
              options.toTime === undefined
                ? undefined
                : lte(messages.recordedAt, options.toTime),
              options.userId === undefined
                ? undefined
                : eq(messages.userId, options.userId),
            );
    const scoped = and(filter, fromSource(options.sourcePrefix));
    return this.#db
      .select({
        seq: messages.seq,
        messageId: messages.messageId,
        metadata: messages.metadata,
        albumId: messages.albumId,
        migratedFromChatId: messages.migratedFromChatId,
        replyTo: messages.replyTo,
        direction: messages.direction,
        recordedAt: messages.recordedAt,
        userId: messages.userId,
        displayName: users.display,
        matchPositions: search
          ? sql`json_array(${sql.join(positions, sql`, `)})`.mapWith(
              (json) => JSON.parse(String(json)) as number[],
            )
          : sql<null>`null`,
        text: earliest
          ? sql<string>`substr(${messages.text}, max(1, ${earliest} - 80), 400)`
          : messages.text,
      })
      .from(messages)
      .leftJoin(
        users,
        and(
          eq(users.adapterId, messages.adapterId),
          eq(users.userId, messages.userId),
        ),
      )
      .where(
        and(
          chatScope(messages, ref),
          visibleToAgent(incognitoId),
          eq(messages.deleted, false),
          sql`json_extract(${messages.metadata}, '$.sideQuestion') is not 1`,
          scoped,
        ),
      )
      .orderBy(search ? desc(messages.seq) : asc(messages.seq))
      .limit(options.limit)
      .all()
      .map(({ matchPositions, ...row }) =>
        this.#redactMessageReply(
          ref,
          {
            ...row,
            ...(search &&
              matchPositions && {
                matched: search.terms.filter(
                  (_, i) => (matchPositions[i] ?? 0) > 0,
                ),
              }),
          },
          incognitoId,
          'background',
        ),
      );
  }

  getSession(ref: ChatRef, agentId: string, model?: string) {
    const chat = this.#db
      .select()
      .from(chats)
      .where(chatScope(chats, ref))
      .get();
    if (
      chat?.sessionAgentId !== agentId ||
      chat.sessionModel === null ||
      (model !== undefined && chat.sessionModel !== model)
    )
      return;
    return this.#db
      .select()
      .from(agentSessions)
      .where(
        and(
          chatScope(agentSessions, ref),
          eq(agentSessions.agentId, agentId),
          eq(agentSessions.model, chat.sessionModel),
        ),
      )
      .get();
  }

  setSession(session: AgentSession) {
    const { chatId } = this.resolveChat(session);
    if (session.chatId !== chatId) {
      const current = this.getSession(
        { ...session, chatId },
        session.agentId,
        session.model,
      );
      if (current && current.throughSeq > session.throughSeq) return;
      session = {
        ...session,
        chatId,
        scopeChatId: session.scopeChatId ?? session.chatId,
      };
    }
    const {
      agentId,
      checkpoint,
      instructionsHash,
      memoryHashes,
      model,
      sessionId,
      throughSeq,
      seenAfter,
      scopeChatId,
      updatedAt,
    } = session;
    this.#db.transaction((tx) => {
      tx.insert(agentSessions)
        .values({
          ...session,
          checkpoint: checkpoint ?? null,
          memoryHashes: memoryHashes ?? null,
          updatedAt: updatedAt ?? null,
        })
        .onConflictDoUpdate({
          target: [
            agentSessions.adapterId,
            agentSessions.chatId,
            agentSessions.agentId,
            agentSessions.model,
          ],
          set: {
            checkpoint: checkpoint ?? null,
            instructionsHash,
            memoryHashes: memoryHashes ?? null,
            sessionId,
            throughSeq,
            seenAfter,
            scopeChatId: scopeChatId ?? null,
            updatedAt: updatedAt ?? null,
          },
        })
        .run();
      tx.update(chats)
        .set({ sessionAgentId: agentId, sessionModel: model })
        .where(chatScope(chats, session))
        .run();
    });
  }

  clearSession(ref: ChatRef, incognitoId?: number | null) {
    ref = this.resolveChat(ref);
    this.#db.transaction((tx) => {
      const previous = this.getChat(ref)?.incognitoId;
      tx.update(chats)
        .set({ sessionAgentId: null, sessionModel: null, incognitoId })
        .where(chatScope(chats, ref))
        .run();
      if (incognitoId != null) {
        // The start command is recorded before it can be authorized.
        tx.update(messages)
          .set({ incognitoId })
          .where(
            and(
              chatScope(messages, ref),
              gte(messages.seq, incognitoId),
              isNull(messages.incognitoId),
            ),
          )
          .run();
      }
      if (incognitoId === null && previous != null) {
        repairSummary(tx, ref, previous);
        tx.delete(chatSummaryVersions)
          .where(
            and(
              eq(chatSummaryVersions.adapterId, ref.adapterId),
              eq(chatSummaryVersions.chatId, ref.chatId),
              gte(chatSummaryVersions.throughSeq, previous),
            ),
          )
          .run();
      }
    });
  }

  deleteAgentSessions(matches: (chat: ChatRef) => boolean) {
    return this.#db.transaction((tx) => {
      const found = tx
        .selectDistinct({
          adapterId: agentSessions.adapterId,
          chatId: agentSessions.chatId,
        })
        .from(agentSessions)
        .all()
        .filter(matches);
      for (const chat of found)
        tx.delete(agentSessions).where(chatScope(agentSessions, chat)).run();
      return found;
    });
  }

  clearAgentSessions(agentId: string) {
    this.#db
      .update(chats)
      .set({ sessionAgentId: null, sessionModel: null })
      .where(eq(chats.sessionAgentId, agentId))
      .run();
  }

  appendTaskEvents(
    taskId: string,
    events: readonly TaskEvent[],
    replaceAfterSeq?: number,
  ) {
    const write = (
      db: Transaction | ReturnType<typeof createDatabase>['db'],
    ) => {
      const record = db
        .select({ pruned: taskRecords.pruned })
        .from(taskRecords)
        .where(eq(taskRecords.taskId, taskId))
        .get();
      if (record?.pruned) return;
      if (replaceAfterSeq !== undefined)
        db.delete(taskEvents)
          .where(
            and(
              eq(taskEvents.taskId, taskId),
              gt(taskEvents.seq, replaceAfterSeq),
            ),
          )
          .run();
      for (let index = 0; index < events.length; index += 100)
        db.insert(taskEvents)
          .values(
            events.slice(index, index + 100).map(({ seq, kind, at, data }) => ({
              taskId,
              seq,
              kind,
              at,
              data: encodeRecord(data),
            })),
          )
          .onConflictDoUpdate({
            target: [taskEvents.taskId, taskEvents.seq],
            set: { data: sql`excluded.data` },
          })
          .run();
    };
    if (replaceAfterSeq === undefined && events.length <= 100) write(this.#db);
    else this.#db.transaction(write);
    if (
      events.some(
        ({ kind }) =>
          kind === 'delivery' ||
          kind === 'progress' ||
          kind === 'retry' ||
          kind === 'browser-egress' ||
          kind === 'browser-egress-overflow' ||
          kind === 'cli-additions',
      )
    ) {
      const task = this.getTask(taskId);
      if (task) this.#publishTask(task);
    }
  }

  deliveringTask(ref: ChatRef, messageId: string) {
    ref = this.resolveChat(ref);
    const rows = this.#db
      .select({ taskId: taskEvents.taskId, data: taskEvents.data })
      .from(taskEvents)
      .innerJoin(tasks, eq(tasks.id, taskEvents.taskId))
      .where(and(chatScope(tasks, ref), eq(taskEvents.kind, 'delivery')))
      .orderBy(desc(tasks.createdAt), taskEvents.seq)
      .limit(5_000)
      .all();
    const row = rows.find(
      ({ data }) =>
        decodeRecord<{ messageId?: string }>(data).messageId === messageId,
    );
    return row && this.getTask(row.taskId);
  }

  deliveringTasks(ref: ChatRef, messageIds: readonly string[]) {
    const found = new Map<string, TaskRecord>();
    if (messageIds.length === 0) return found;
    ref = this.resolveChat(ref);
    const wanted = new Set(messageIds);
    const taskIds = new Map<string, string>();
    const rows = this.#db
      .select({ taskId: taskEvents.taskId, data: taskEvents.data })
      .from(taskEvents)
      .innerJoin(tasks, eq(tasks.id, taskEvents.taskId))
      .where(and(chatScope(tasks, ref), eq(taskEvents.kind, 'delivery')))
      .orderBy(desc(tasks.createdAt), taskEvents.seq)
      .limit(5_000)
      .all();
    for (const { data, taskId } of rows) {
      const { messageId } = decodeRecord<{ messageId?: string }>(data);
      if (messageId && wanted.has(messageId) && !taskIds.has(messageId))
        taskIds.set(messageId, taskId);
    }
    const records = new Map<string, TaskRecord>();
    for (const [messageId, taskId] of taskIds) {
      const task = records.get(taskId) ?? this.getTask(taskId);
      if (!task) continue;
      records.set(taskId, task);
      found.set(messageId, task);
    }
    return found;
  }

  getTaskEvents(taskId: string) {
    return this.#db
      .select()
      .from(taskEvents)
      .where(eq(taskEvents.taskId, taskId))
      .orderBy(taskEvents.seq)
      .all()
      .map(
        ({ seq, kind, at, data }) =>
          ({ seq, kind, at, data: decodeRecord(data) }) as TaskEvent,
      );
  }

  saveTaskExecution(taskId: string, record: TaskExecution) {
    const task = this.getTask(taskId);
    if (!task) return;
    const data = {
      agent: record.agent === null ? null : encodeRecord(record.agent),
      input:
        record.input === null
          ? null
          : encodeText(
              record.input.map((block) => JSON.stringify(block)).join('\n'),
            ),
      output: record.output === null ? null : encodeRecord(record.output),
      refs: encodeRecord(record.refs),
      outcome: encodeRecord(record.outcome),
      timing: encodeRecord(record.timing),
      supplements: encodeRecord(record.supplements),
    };
    const bytes = Object.values(data).reduce(
      (sum, value) => sum + (value === null ? 0 : Buffer.byteLength(value)),
      0,
    );
    const { mode, previousSessionId, sessionId } = record.refs.session;
    this.#db.transaction((tx) => {
      tx.insert(taskRecords)
        .values({ taskId, ...data, bytes, createdAt: task.createdAt })
        .run();
      if (!sessionId || mode === 'ephemeral') return;
      // A resumed or forked session continues the turns of the session it
      // came from. Without a recorded earlier turn, such as for a session
      // older than turn numbers, the chat's earlier task records of those
      // sessions are counted once; later turns follow the recorded number.
      const sessions = [sessionId, previousSessionId].filter(
        (id): id is string => id !== undefined,
      );
      const previous =
        mode === 'new'
          ? 0
          : (tx
              .select({ turn: max(taskTurns.turn) })
              .from(taskTurns)
              .where(inArray(taskTurns.sessionId, sessions))
              .get()?.turn ?? this.#sessionTaskCount(tx, task, sessions));
      if (previous == null) return;
      tx.insert(taskTurns)
        .values({ taskId, sessionId, turn: previous + 1 })
        .onConflictDoNothing()
        .run();
    });
    this.#publishTask(task);
  }

  /**
   * How many earlier tasks of the task's chat ran in one of the sessions, by
   * their stored records; undefined when none did, so the number is unknown.
   */
  #sessionTaskCount(
    tx: Transaction,
    task: TaskRecord,
    sessions: readonly string[],
  ) {
    let count = 0;
    for (const { refs } of tx
      .select({ refs: taskRecords.refs })
      .from(taskRecords)
      .innerJoin(tasks, eq(tasks.id, taskRecords.taskId))
      .where(
        and(
          chatScope(tasks, task),
          lt(tasks.createdAt, task.createdAt),
          ne(tasks.id, task.id),
        ),
      )
      .all()) {
      const { session } = decodeRecord<TaskExecution['refs']>(refs);
      if (
        session.mode !== 'ephemeral' &&
        session.sessionId !== undefined &&
        sessions.includes(session.sessionId)
      )
        count += 1;
    }
    return count || undefined;
  }

  taskTurn(taskId: string) {
    return this.#db
      .select({ turn: taskTurns.turn })
      .from(taskTurns)
      .where(eq(taskTurns.taskId, taskId))
      .get()?.turn;
  }

  getTaskExecution(
    taskId: string,
  ): (TaskExecution & { pruned: boolean }) | undefined {
    const row = this.#db
      .select()
      .from(taskRecords)
      .where(eq(taskRecords.taskId, taskId))
      .get();
    if (!row) return;
    const input = row.input === null ? null : decodeText(row.input);
    return {
      input:
        input === null
          ? null
          : input
            ? input.split('\n').map((line) => JSON.parse(line) as ContextBlock)
            : [],
      output: row.output === null ? null : decodeRecord(row.output),
      agent: row.agent === null ? null : decodeRecord(row.agent),
      refs: decodeRecord(row.refs),
      outcome: decodeRecord(row.outcome),
      timing: decodeRecord(row.timing),
      supplements: decodeRecord(row.supplements),
      pruned: row.pruned,
    };
  }

  saveContextBlob(sha256: string, content: string) {
    this.#db
      .insert(contextBlobs)
      .values({
        sha256,
        content: encodeRecord(content),
        createdAt: Date.now(),
      })
      .onConflictDoNothing()
      .run();
  }

  dataMigrationApplied(name: string) {
    return (
      this.#db
        .select({ name: dataMigrations.name })
        .from(dataMigrations)
        .where(eq(dataMigrations.name, name))
        .get() !== undefined
    );
  }

  renameAdapters(renames: ReadonlyMap<string, string>) {
    return renameAdapters(this.#sqlite, renames);
  }

  renameAgents(renames: ReadonlyMap<string, string>) {
    return renameAgents(this.#sqlite, renames);
  }

  recordDataMigration(name: string, at: number) {
    this.#db
      .insert(dataMigrations)
      .values({ name, appliedAt: at })
      .onConflictDoNothing()
      .run();
  }

  recentCliAdditions(ref: ChatRef, before: number, limit: number) {
    ref = this.resolveChat(ref);
    return this.#db
      .select({ taskId: taskEvents.taskId, data: taskEvents.data })
      .from(tasks)
      .innerJoin(taskEvents, eq(taskEvents.taskId, tasks.id))
      .where(
        and(
          chatScope(tasks, ref),
          lt(tasks.createdAt, before),
          eq(taskEvents.kind, 'cli-additions'),
        ),
      )
      .orderBy(desc(tasks.createdAt), desc(taskEvents.seq))
      .limit(limit)
      .all()
      .map(({ taskId, data }) => ({
        taskId,
        data: decodeRecord<CliAdditionsRecord>(data),
      }));
  }

  contextBlob(sha256: string) {
    const row = this.#db
      .select({ content: contextBlobs.content })
      .from(contextBlobs)
      .where(eq(contextBlobs.sha256, sha256))
      .get();
    return row && decodeRecord<string>(row.content);
  }

  getSummaryVersion({ adapterId, chatId }: ChatRef, revision: number) {
    const row = this.#db
      .select({ text: chatSummaryVersions.text })
      .from(chatSummaryVersions)
      .where(
        and(
          eq(chatSummaryVersions.adapterId, adapterId),
          eq(chatSummaryVersions.chatId, chatId),
          eq(chatSummaryVersions.revision, revision),
        ),
      )
      .get();
    return row && decodeRecord<string>(row.text);
  }

  messageRaw(ref: ChatRef, seq: number) {
    const row = this.#db
      .select({ raw: messages.raw, rawZ: messages.rawZ })
      .from(messages)
      .where(
        and(chatScope(messages, this.resolveChat(ref)), eq(messages.seq, seq)),
      )
      .get();
    return row && (row.rawZ === null ? row.raw : decodeRecord(row.rawZ));
  }

  contextMessage(ref: ChatRef, seq: number, revision = 0) {
    const row = this.#db
      .select({
        albumId: messages.albumId,
        displayName: users.display,
        messageId: messages.messageId,
        metadata: messages.metadata,
        migratedFromChatId: messages.migratedFromChatId,
        recordedAt: messages.recordedAt,
        replyTo: messages.replyTo,
        revision: messages.revision,
        text: messages.text,
        userId: messages.userId,
      })
      .from(messages)
      .leftJoin(
        users,
        and(
          eq(users.adapterId, messages.adapterId),
          eq(users.userId, messages.userId),
        ),
      )
      .where(
        and(chatScope(messages, this.resolveChat(ref)), eq(messages.seq, seq)),
      )
      .get();
    if (!row || row.revision === revision) return row;
    const edit = this.#db
      .select({ metadata: messageEdits.metadata, text: messageEdits.text })
      .from(messageEdits)
      .where(
        and(eq(messageEdits.seq, seq), eq(messageEdits.revision, revision)),
      )
      .get();
    return (
      edit && { ...row, ...edit, replyTo: edit.metadata?.replyTo?.id ?? null }
    );
  }

  saveTrigger(decision: TriggerDecision, messageSeq?: number) {
    this.#db
      .insert(triggerDecisions)
      .values({ ...decision, messageSeq })
      .run();
  }

  triggerForTask({
    id,
    sourceMessageId,
    sourceChatId,
    ...ref
  }: TaskRecord): TriggerDecision | undefined {
    const columns = getColumns(triggerDecisions);
    const fields = {
      adapterId: columns.adapterId,
      chatId: columns.chatId,
      messageId: columns.messageId,
      at: columns.at,
      triggered: columns.triggered,
      reason: columns.reason,
      taskId: columns.taskId,
      ownerAuthorized: columns.ownerAuthorized,
    };
    const decision = this.#db
      .select(fields)
      .from(triggerDecisions)
      .where(eq(triggerDecisions.taskId, id))
      .orderBy(triggerDecisions.id)
      .get();
    if (decision) return triggerDecision(decision);
    const message = this.getMessage(ref, sourceMessageId, sourceChatId ?? '');
    return message && this.triggersForMessages([message.seq]).get(message.seq);
  }

  triggerHistory(
    seqs: readonly number[],
  ): ReadonlyMap<number, readonly TriggerDecision[]> {
    const result = new Map<number, TriggerDecision[]>();
    if (!seqs.length) return result;
    const { id, ...fields } = getColumns(triggerDecisions);
    const rows = this.#db
      .select(fields)
      .from(triggerDecisions)
      .where(
        and(
          inArray(triggerDecisions.messageSeq, [...seqs]),
          sql`${triggerDecisions.reason} <> 'duplicate'`,
        ),
      )
      .orderBy(id)
      .all();
    for (const { messageSeq, ...row } of rows) {
      if (messageSeq === null) continue;
      const decisions = result.get(messageSeq);
      if (decisions) decisions.push(triggerDecision(row));
      else result.set(messageSeq, [triggerDecision(row)]);
    }
    return result;
  }

  triggersForMessages(
    seqs: readonly number[],
  ): ReadonlyMap<number, TriggerDecision> {
    return new Map(
      Array.from(this.triggerHistory(seqs), ([seq, decisions]) => [
        seq,
        decisions.at(-1)!,
      ]),
    );
  }

  lastManualTrigger(seq: number) {
    return this.#db
      .select({ at: triggerDecisions.at, taskId: triggerDecisions.taskId })
      .from(triggerDecisions)
      .where(
        and(
          eq(triggerDecisions.messageSeq, seq),
          eq(triggerDecisions.reason, 'manual'),
        ),
      )
      .orderBy(desc(triggerDecisions.id))
      .limit(1)
      .get();
  }

  recordAllowlistChange(change: AllowlistChange) {
    const { by, ...values } = change;
    this.#db
      .insert(allowlistChanges)
      .values({ ...values, byAdapterId: by.adapterId, byUserId: by.userId })
      .run();
  }

  listAllowlistChanges(ref: ChatRef, limit: number) {
    const { id, ...fields } = getColumns(allowlistChanges);
    return this.#db
      .select(fields)
      .from(allowlistChanges)
      .where(chatScope(allowlistChanges, this.resolveChat(ref)))
      .orderBy(desc(allowlistChanges.at), desc(id))
      .limit(limit)
      .all()
      .map(({ byAdapterId, byUserId, ...row }): AllowlistChange => ({
        ...row,
        by: { adapterId: byAdapterId, userId: byUserId },
      }));
  }

  recordUsage() {
    const { bytes, oldestFullTaskAt } = recordUsage(this.#db);
    return { bytes, oldestFullTaskAt: oldestFullTaskAt ?? undefined };
  }

  pruneRecords(maxBytes: number, active?: readonly ActiveTaskRefs[]) {
    return pruneRecords(this.#db, maxBytes, active);
  }

  getTask(id: string) {
    return this.#db.select().from(tasks).where(eq(tasks.id, id)).get();
  }

  createTask(task: TaskRecord) {
    const { chatId } = this.resolveChat(task);
    this.#db
      .insert(tasks)
      .values({
        ...task,
        chatId,
        sourceChatId:
          task.sourceChatId ?? (chatId === task.chatId ? null : task.chatId),
      })
      .run();
    this.#publishTask({ ...task, chatId });
  }

  updateTask(id: string, patch: Parameters<Store['updateTask']>[1]) {
    const task = this.#db
      .update(tasks)
      .set(patch)
      .where(eq(tasks.id, id))
      .returning()
      .get();
    if (task) this.#publishTask(task);
  }

  interruptTasks(now: number) {
    this.#db.transaction(
      (tx) => {
        tx.update(toolCalls)
          .set({ status: 'error', endedAt: now })
          .where(and(isNull(toolCalls.endedAt), isNull(toolCalls.status)))
          .run();
        tx.update(toolCalls)
          .set({ endedAt: now })
          .where(
            and(
              isNull(toolCalls.endedAt),
              eq(toolCalls.status, 'pending-approval'),
            ),
          )
          .run();
        const interrupted = tx
          .select()
          .from(tasks)
          .where(inArray(tasks.status, ['queued', 'running', 'sending']))
          .all();
        for (const task of interrupted) {
          if (task.status !== 'queued' && !task.purpose) {
            tx.update(chats)
              .set({ sessionAgentId: null, sessionModel: null })
              .where(chatScope(chats, task))
              .run();
          }
        }
        tx.update(tasks)
          .set({ status: 'cancelled', finishedAt: now })
          .where(inArray(tasks.status, ['queued', 'running']))
          .run();
        tx.update(tasks)
          .set({ status: 'delivery-unknown', finishedAt: now })
          .where(eq(tasks.status, 'sending'))
          .run();
      },
      { behavior: 'immediate' },
    );
  }

  getOwner(adapterId: string) {
    return this.#db
      .select()
      .from(owners)
      .where(eq(owners.adapterId, adapterId))
      .get()?.userId;
  }

  savePairingCode(adapterId: string, digest: string, expiresAt: number) {
    this.#db.transaction(
      (tx) => {
        if (
          tx.select().from(owners).where(eq(owners.adapterId, adapterId)).get()
        )
          throw new Error('This adapter already has an owner');
        tx.insert(pairingCodes)
          .values({ adapterId, digest, expiresAt })
          .onConflictDoUpdate({
            target: pairingCodes.adapterId,
            set: { digest, expiresAt },
          })
          .run();
      },
      { behavior: 'immediate' },
    );
  }

  deletePairingCode(adapterId: string) {
    this.#db
      .delete(pairingCodes)
      .where(eq(pairingCodes.adapterId, adapterId))
      .run();
  }

  claimPairing(principal: PrincipalRef, digest: string, now: number) {
    return this.#db.transaction(
      (tx) => {
        const code = tx
          .select()
          .from(pairingCodes)
          .where(eq(pairingCodes.adapterId, principal.adapterId))
          .get();
        if (!code || code.expiresAt <= now) return false;
        const stored = Buffer.from(code.digest);
        const supplied = Buffer.from(digest);
        if (
          stored.length !== supplied.length ||
          !timingSafeEqual(stored, supplied)
        )
          return false;
        const row = tx
          .insert(owners)
          .values(principal)
          .onConflictDoNothing()
          .returning()
          .get();
        if (!row) return false;
        tx.delete(pairingCodes)
          .where(eq(pairingCodes.adapterId, principal.adapterId))
          .run();
        return true;
      },
      { behavior: 'immediate' },
    );
  }

  createApproval(approval: ApprovalRecord) {
    const { chatId } = this.resolveChat(approval);
    const { resource, continuation } = approval;
    if (continuation?.kind === 'schedule') {
      const { change } = continuation;
      approval = {
        ...approval,
        continuation: {
          kind: 'schedule',
          change: {
            ...change,
            schedule: this.#resolveSchedule(change.schedule),
            previous: change.previous && this.#resolveSchedule(change.previous),
          },
        },
      };
    }
    this.#db
      .insert(approvals)
      .values({
        ...approval,
        chatId,
        resource:
          resource.type === 'chat'
            ? { ...resource, ...this.resolveChat(resource) }
            : resource,
      })
      .run();
    this.#publishApproval({ ...approval, chatId });
  }

  linkApproval(
    id: string,
    promptMessageId: string,
    promptFormat?: Parameters<Store['linkApproval']>[2],
  ) {
    this.#db
      .update(approvals)
      .set({ promptMessageId, promptFormat, migratedPrompt: null })
      .where(and(eq(approvals.id, id), eq(approvals.status, 'pending')))
      .run();
  }

  getApproval(id: string) {
    return this.#db.select().from(approvals).where(eq(approvals.id, id)).get();
  }

  addDeploymentWatchers(id: string, watchers: readonly UpdateWatcher[]) {
    return this.#db.transaction(
      (tx) => {
        const row = tx
          .select({ continuation: approvals.continuation })
          .from(approvals)
          .where(eq(approvals.id, id))
          .get();
        const continuation = row?.continuation;
        if (continuation?.kind !== 'deployment') return false;
        const key = (watcher: UpdateWatcher) =>
          JSON.stringify([watcher.adapterId, watcher.chatId, watcher.threadId]);
        const merged = new Map(
          (continuation.watchers ?? []).map((watcher) => [
            key(watcher),
            watcher,
          ]),
        );
        for (const watcher of watchers) {
          const resolved = { ...watcher, ...this.resolveChat(watcher) };
          if (!merged.has(key(resolved))) merged.set(key(resolved), resolved);
        }
        tx.update(approvals)
          .set({
            continuation: { ...continuation, watchers: [...merged.values()] },
          })
          .where(eq(approvals.id, id))
          .run();
        return true;
      },
      { behavior: 'immediate' },
    );
  }

  markDeploymentReported(id: string, at: number) {
    this.#db
      .update(approvals)
      .set({
        continuation: sql`json_set(${approvals.continuation}, '$.reportedAt', ${at})`,
      })
      .where(
        and(
          eq(approvals.id, id),
          sql`json_extract(${approvals.continuation}, '$.kind') = 'deployment'`,
        ),
      )
      .run();
  }

  unreportedDeployment(action: string) {
    const latest = this.#db
      .select()
      .from(approvals)
      .where(
        and(eq(approvals.action, action), eq(approvals.status, 'approved')),
      )
      .orderBy(desc(approvals.decidedAt), desc(sql`${approvals}.rowid`))
      .get();
    return latest?.continuation?.kind === 'deployment' &&
      latest.continuation.reportedAt === undefined
      ? latest
      : undefined;
  }

  conditionSchedules(event: ScheduleCondition['event'], jobId?: string) {
    return this.#db
      .select()
      .from(schedules)
      .where(
        and(
          eq(schedules.status, 'active'),
          sql`json_extract(${schedules.trigger}, '$.kind') = 'condition'`,
          sql`json_extract(${schedules.trigger}, '$.condition.event') = ${event}`,
          jobId === undefined
            ? undefined
            : sql`json_extract(${schedules.trigger}, '$.condition.jobId') = ${jobId}`,
        ),
      )
      .orderBy(asc(schedules.id))
      .all()
      .map(scheduleRecord);
  }

  findDeploymentApproval(action: string, revision: string) {
    return this.#db
      .select()
      .from(approvals)
      .where(
        and(
          eq(approvals.action, action),
          ne(approvals.status, 'cancelled'),
          sql`json_extract(${approvals.continuation}, '$.proposal.to') = ${revision}`,
        ),
      )
      .orderBy(desc(approvals.requestedAt), desc(sql`${approvals}.rowid`))
      .get();
  }

  listMigratedApprovalPrompts(adapterId: string, now: number) {
    return this.#db
      .select()
      .from(approvals)
      .where(
        and(
          eq(approvals.adapterId, adapterId),
          eq(approvals.status, 'pending'),
          isNotNull(approvals.migratedPrompt),
          gt(approvals.expiresAt, now),
        ),
      )
      .all();
  }

  listPendingApprovals(ref: ChatRef) {
    return this.#db
      .select({ approval: approvals })
      .from(approvals)
      .innerJoin(tasks, eq(tasks.id, approvals.taskId))
      .where(and(chatScope(tasks, ref), eq(approvals.status, 'pending')))
      .all()
      .map(({ approval }) => approval);
  }

  findApprovalByPrompt(ref: ChatRef, promptMessageId: string) {
    return this.#db
      .select()
      .from(approvals)
      .where(
        and(
          chatScope(approvals, ref),
          eq(approvals.promptMessageId, promptMessageId),
        ),
      )
      .get();
  }

  decideApproval(
    id: string,
    decision: Parameters<Store['decideApproval']>[1],
    grant?: StoredGrant,
    scheduleLimit?: number,
    scheduleAuthority?: Parameters<Store['decideApproval']>[4],
  ) {
    const change = this.#db.transaction(
      (tx) => {
        const approval = tx
          .update(approvals)
          .set(decision)
          .where(
            and(
              eq(approvals.id, id),
              eq(approvals.status, 'pending'),
              gt(approvals.expiresAt, decision.decidedAt),
            ),
          )
          .returning()
          .get();
        if (!approval) return;
        this.#keepScheduleSummaries([approval]);
        const continuation = approval.continuation;
        if (
          decision.status === 'approved' &&
          continuation?.kind === 'schedule'
        ) {
          const { schedule, previous } = continuation.change;
          const scheduleApplied =
            scheduleLimit !== undefined &&
            this.#saveSchedule(
              {
                ...schedule,
                deliveryApprovedBy: decision.decidedBy,
                operatorDeliveryApproval:
                  typeof scheduleAuthority === 'object'
                    ? 'approved'
                    : undefined,
                operatorMutation:
                  scheduleAuthority === 'owner'
                    ? schedule.operatorMutation?.editedBy
                      ? {
                          editedBy: schedule.operatorMutation.editedBy,
                          editApprovedByOwner: true,
                        }
                      : undefined
                    : scheduleAuthority
                      ? {
                          ...schedule.operatorMutation,
                          deliveryGrant: scheduleAuthority.operatorGrant,
                        }
                      : schedule.operatorMutation,
              },
              scheduleLimit,
              previous,
            );
          if (scheduleApplied && grant) tx.insert(grants).values(grant).run();
          return {
            approval,
            result: { scheduleApplied },
            scheduleId: scheduleApplied ? schedule.id : undefined,
          };
        }
        if (grant) tx.insert(grants).values(grant).run();
        return { approval, result: {}, scheduleId: undefined };
      },
      { behavior: 'immediate' },
    );
    if (!change) return;
    this.#publishApproval(change.approval);
    if (change.scheduleId) this.#publishSchedule(change.scheduleId);
    return change.result;
  }

  cancelApproval(id: string, now: number) {
    const changed = this.#db
      .update(approvals)
      .set({ status: 'cancelled', decidedAt: now })
      .where(and(eq(approvals.id, id), eq(approvals.status, 'pending')))
      .returning()
      .all();
    for (const approval of this.#keepScheduleSummaries(changed))
      this.#publishApproval(approval);
    return changed.length > 0;
  }

  setScheduleSummaryWording(
    word: (parts: ScheduleSummaryParts, endedAt: number) => string,
  ) {
    this.#scheduleSummaryWording = word;
  }

  /**
   * Writes the sentence of each ended schedule approval into its summary
   * once, so later changes to the wording, locale or time zone leave it as
   * it was. Other approvals keep their summary.
   */
  #keepScheduleSummaries<T extends ApprovalRecord>(ended: readonly T[]): T[] {
    const word = this.#scheduleSummaryWording;
    return ended.map((approval) => {
      const parts = approval.scheduleSummary;
      if (!word || !parts || approval.summary) return approval;
      const summary = word(parts, approval.decidedAt ?? Date.now());
      this.#db
        .update(approvals)
        .set({ summary })
        .where(eq(approvals.id, approval.id))
        .run();
      return { ...approval, summary };
    });
  }

  setPendingScheduleSummary(id: string, parts: ScheduleSummaryParts) {
    return (
      this.#db
        .update(approvals)
        .set({ scheduleSummary: parts, summary: null })
        .where(and(eq(approvals.id, id), eq(approvals.status, 'pending')))
        .run().changes > 0
    );
  }

  cancelChatApprovals(
    ref: ChatRef,
    now: number,
    sourceMessageId?: string,
    sourceChatId?: string,
    withdrawnBy?: Parameters<Store['cancelChatApprovals']>[4],
  ) {
    const sources = this.#db
      .select({ id: tasks.id })
      .from(tasks)
      .where(
        and(
          chatScope(tasks, ref),
          sourceMessageId === undefined
            ? undefined
            : and(
                eq(tasks.sourceMessageId, sourceMessageId),
                sourceChatId === undefined
                  ? isNull(tasks.sourceChatId)
                  : eq(tasks.sourceChatId, sourceChatId),
              ),
        ),
      );
    const changed = this.#db
      .update(approvals)
      .set({
        status: 'cancelled',
        decidedAt: now,
        ...(withdrawnBy && {
          decidedBy: withdrawnBy.userId,
          decidedVia: withdrawnBy.via,
        }),
      })
      .where(
        and(
          inArray(approvals.taskId, sources),
          eq(approvals.status, 'pending'),
        ),
      )
      .returning()
      .all();
    for (const approval of this.#keepScheduleSummaries(changed))
      this.#publishApproval(approval);
    return changed.map(({ id }) => id);
  }

  expireApprovals(now: number, adapterIds: readonly string[]) {
    if (!adapterIds.length) return [];
    const changed = this.#db
      .update(approvals)
      .set({ status: 'expired', decidedAt: now })
      .where(
        and(
          eq(approvals.status, 'pending'),
          lte(approvals.expiresAt, now),
          inArray(approvals.adapterId, adapterIds),
          isNotNull(approvals.promptMessageId),
        ),
      )
      .returning()
      .all();
    const ended = this.#keepScheduleSummaries(changed);
    for (const approval of ended) this.#publishApproval(approval);
    return ended;
  }

  expirePendingApprovals(action: string, now: number, id?: string) {
    const changed = this.#db
      .update(approvals)
      .set({ status: 'expired', decidedAt: now })
      .where(
        and(
          eq(approvals.status, 'pending'),
          eq(approvals.action, action),
          id === undefined ? undefined : eq(approvals.id, id),
        ),
      )
      .returning()
      .all();
    const ended = this.#keepScheduleSummaries(changed);
    for (const approval of ended) this.#publishApproval(approval);
    return ended;
  }

  insertGrant(grant: StoredGrant) {
    this.#db.insert(grants).values(grant).run();
  }

  consumeGrant(
    query: GrantQuery,
    now: number,
    matches: Parameters<Store['consumeGrant']>[2],
  ) {
    const schedule = query.resource.type === 'schedule';
    return this.#db.transaction(
      (tx) => {
        const candidates = tx
          .select()
          .from(grants)
          .where(
            and(
              eq(grants.adapterId, query.adapterId),
              schedule
                ? eq(grants.mode, 'always')
                : eq(grants.chatId, query.chatId),
              eq(grants.action, query.action),
              schedule ? undefined : eq(grants.grantedTo, query.requester),
              eq(grants.grantedBy, query.grantedBy),
              isNull(grants.revokedAt),
              isNull(grants.consumedAt),
            ),
          )
          .orderBy(grants.createdAt)
          .all();
        const eligible = candidates.filter((grant) =>
          matches(grant.scope, query.resource),
        );
        if (eligible.some((grant) => grant.mode === 'always')) return true;
        const once = eligible[0];
        if (!once) return false;
        tx.update(grants)
          .set({ consumedAt: now })
          .where(eq(grants.id, once.id))
          .run();
        return true;
      },
      { behavior: 'immediate' },
    );
  }

  writeTraceSpans(spans: readonly TraceSpan[]) {
    if (spans.length)
      this.#db
        .insert(traceSpans)
        .values([...spans])
        .run();
  }
}
