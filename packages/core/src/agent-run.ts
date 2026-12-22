import type {
  AgentCompactionEvent,
  AgentConnector,
  AgentEvent,
  AgentIO,
  AgentRequest,
  AgentTool,
  ChatRef,
  ContextBlock,
  ToolCallStatus,
  ToolContext,
  ToolDefinition,
  ToolMetadata,
} from '@tsugimori/plugin-sdk';
import type { ApprovalContinuation, TraceSpan } from '@tsugimori/storage';
import type { Tracer } from '@tsugimori/trace';

import {
  agentConnectionFailure,
  agentWebPolicy,
  compactContextReplies,
  finalAgentText,
  plainSetupText,
  renderContextLine,
  renderStableInstructions,
  ToolFailure,
  untilAborted,
} from '@tsugimori/plugin-sdk';
import { Ajv, type ValidateFunction } from 'ajv';
import { createHash } from 'node:crypto';

import type { ApprovalReview } from './approval-review.ts';
import type { HookRunner, Logger } from './hooks.ts';
import type { SkillAttachments } from './skill-tools.ts';
import type { TaskRecorder } from './task-recorder.ts';
import type { ToolDetail, ToolDetails } from './tool-details.ts';

import {
  describeError,
  describeErrorForModel,
  describeStickerError,
} from './errors.ts';
import { withSkills } from './skill-tools.ts';
import { type TaskActions, withTaskActions } from './task-activity.ts';

interface AgentRunDependencies {
  incognito?: boolean;
  instructions?: ReturnType<typeof instructionComposition>;
  instructionsChanged?: boolean;
  log: Logger;
  newMessages?: ReadonlySet<ContextBlock>;
  /**
   * What the model works on: the tool whose call it writes or runs, or
   * undefined when it writes text or thinks. Only connectors that report
   * `tool.generating` name tools.
   */
  onActivity?(tool: string | undefined): void;
  /** Text the model wrote right before it started a tool call. */
  onCommentary?(text: string): void;
  onSession?(sessionId: string): void;
  onSideEffect?(tool: ToolMetadata): void;
  recorder?: TaskRecorder;
  scopeChatId?: string | null;
  scopeModel?: string;
  task: ToolContext;
  toolDetails?: ToolDetails;
  trace: Tracer;
  waitForClose?(): boolean;
}

export function sessionScope(
  { adapterId, chatId }: ChatRef,
  agentId: string,
  model: string,
  sessionId: string,
) {
  return createHash('sha256')
    .update(JSON.stringify([adapterId, chatId, agentId, model, sessionId]))
    .digest('hex');
}

function isPendingApproval(result: unknown) {
  return (
    result &&
    typeof result === 'object' &&
    'pending' in result &&
    result.pending === true
  );
}

function promptHash(value: string) {
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

export function instructionComposition(
  context: readonly ContextBlock[],
  chatInstructions: readonly ContextBlock[] = [],
  skillVersions: readonly string[] = [],
) {
  const instructions = [
    renderStableInstructions(context),
    ...chatInstructions.map(renderContextLine),
  ]
    .filter(Boolean)
    .join('\n');
  return {
    instructionsChars: instructions.length,
    instructionsHash: promptHash(
      skillVersions.length
        ? instructions + '\n' + skillVersions.join('\n')
        : instructions,
    ),
  };
}

export function toolComposition(
  tools: readonly Pick<
    ToolDefinition,
    'deferred' | 'description' | 'name' | 'schema'
  >[],
) {
  const serialized = JSON.stringify(
    tools.map(({ name, description, schema, deferred }) => ({
      name,
      description,
      schema,
      ...(deferred && { deferred: deferred.summary }),
    })),
  );
  return {
    toolCount: tools.length,
    toolsChars: serialized.length,
    toolsHash: promptHash(serialized),
  };
}

function promptComposition(
  request: AgentRequest,
  newMessages: AgentRunDependencies['newMessages'],
  instructions = instructionComposition(request.context),
) {
  let summaryChars = 0;
  let historyChars = 0;
  let newChars = 0;
  // Both agents render every message block, so replies compact the same way here.
  const rendered = compactContextReplies(request.context);
  for (const [index, block] of request.context.entries()) {
    if (block.source === 'summary') summaryChars += block.content.length;
    if (block.source === 'message') {
      if (newMessages?.has(block)) newChars += block.content.length;
      else {
        const replyTo = rendered[index]?.message?.replyTo;
        historyChars +=
          block.content.length + (replyTo ? JSON.stringify(replyTo).length : 0);
      }
    }
  }
  return {
    resumed: Boolean(request.resumeSessionId),
    ...toolComposition(request.tools),
    ...instructions,
    summaryChars,
    historyChars,
    newChars,
    imageCount: request.images?.length ?? 0,
  };
}

export async function runAgent(
  {
    incognito,
    instructions,
    instructionsChanged,
    trace,
    log,
    newMessages,
    onActivity,
    onCommentary,
    onSession,
    onSideEffect,
    recorder,
    task,
    scopeChatId,
    scopeModel,
    toolDetails,
    waitForClose,
  }: AgentRunDependencies,
  agent: AgentConnector,
  request: AgentRequest,
  io: AgentIO,
) {
  const { signal, taskId } = task;
  const web = agentWebPolicy({
    ...request,
    toolsDisabled: incognito || request.toolsDisabled,
  });
  request = {
    ...request,
    web,
    tools: web.fetch
      ? request.tools
      : request.tools.filter(({ webReader }) => !webReader),
  };
  const attrs = {
    taskId,
    agentId: agent.id,
    model: request.model,
    ...(request.purpose && { purpose: request.purpose }),
  };
  const scope = (id: string) =>
    sessionScope(
      scopeChatId && id === request.resumeSessionId
        ? { ...task.chat, chatId: scopeChatId }
        : task.chat,
      agent.id,
      id === request.resumeSessionId
        ? (scopeModel ?? request.model)
        : request.model,
      id,
    );
  const ephemeral = request.ephemeral;
  let activeScope =
    !ephemeral && request.resumeSessionId
      ? scope(request.resumeSessionId)
      : null;
  const prompt = promptComposition(request, newMessages, instructions);
  const previous = activeScope
    ? trace.latestSessionSpan(activeScope, 'run')?.attrs
    : undefined;
  const reportCompaction = (event: AgentCompactionEvent) => {
    trace.record(
      'agent.compaction',
      {
        ...attrs,
        sessionScope:
          request.purpose || event.status === 'error' ? null : activeScope,
        trigger: event.trigger,
        contextTokens: event.tokensAfter ?? null,
        tokensBefore: event.tokensBefore ?? null,
        tokensAfter: event.tokensAfter ?? null,
      },
      event.durationMs,
      event.status,
    );
    const { trigger, tokensBefore, tokensAfter, status } = event;
    recorder?.event({
      kind: 'compaction',
      data: { trigger, tokensBefore, tokensAfter, status },
    });
    io.reportCompaction?.(event);
  };
  const runAttrs: TraceSpan['attrs'] = {
    ...attrs,
    ...prompt,
    ...(typeof previous?.toolsHash === 'string' && {
      toolsChanged: previous.toolsHash !== prompt.toolsHash,
    }),
    ...(instructionsChanged !== undefined
      ? { instructionsChanged }
      : typeof previous?.instructionsHash === 'string' && {
          instructionsChanged:
            previous.instructionsHash !== prompt.instructionsHash,
        }),
    sessionMode: request.forkSessionId
      ? 'fork'
      : ephemeral
        ? 'ephemeral'
        : request.resumeSessionId
          ? 'resume'
          : 'new',
    ...(incognito && { incognito: true }),
    contextBlocks: request.context.length,
    contextChars: request.context.reduce(
      (chars, { content }) => chars + content.length,
      0,
    ),
    toolDefinitions: request.tools.length,
    toolDefinitionChars: request.tools.reduce(
      (chars, { description, schema }) =>
        chars + description.length + JSON.stringify(schema).length,
      0,
    ),
  };
  return trace.span('agent.run', runAttrs, async () => {
    const tools = new Map<
      string,
      {
        attrs: TraceSpan['attrs'];
        definition: { name: string } & ToolMetadata;
        detail?: ToolDetail;
        end: ReturnType<Tracer['begin']>;
        timed?: () => void;
      }
    >();
    const denying = new Set<string>();
    const approvals = new Map<string, { id: string; waiting: boolean }>();
    let toolCalls = 0;
    let toolErrors = 0;
    let usage: {
      cachedInputTokens?: number;
      cacheWriteTokens?: number;
      contextTokens: number | null;
      inputTokens: number | null;
      outputTokens: number | null;
    } = { contextTokens: null, inputTokens: null, outputTokens: null };
    let resolvedModel: string | undefined;
    let complete = false;
    let failure: unknown;
    let deltas = '';
    // Text since the last tool call; it is commentary once a tool starts.
    let commentary = '';
    const flushCommentary = (name: string) => {
      const text = commentary.trim();
      commentary = '';
      if (text && name !== progressToolName && !name.startsWith('memory.'))
        onCommentary?.(text);
    };
    // Calls the model has begun writing, by call ID, until they finish.
    const generating = new Map<string, string>();
    let activity: string | undefined;
    const reportActivity = () => {
      const next = [...generating.values()].at(-1);
      if (next === activity) return;
      activity = next;
      onActivity?.(next);
    };
    const toolDone = (callId: string, name?: string) => {
      if (!generating.delete(callId) && name !== undefined)
        // A gateway tool call carries the MCP request ID, not the model's call ID.
        for (const [id, pending] of generating)
          if (pending === name) {
            generating.delete(id);
            break;
          }
      reportActivity();
    };
    let final: string | undefined;
    let sessionId: string | undefined;
    let checkpoint: string | undefined;
    const errorDetail = (error: unknown) => {
      if (recorder) return recorder.errorDetail(error);
      const redactSecrets = toolDetails?.redactor();
      const redact = (text: string) => {
        for (const id of [
          sessionId,
          request.resumeSessionId,
          request.forkSessionId,
        ])
          if (id) text = text.replaceAll(id, '[redacted session]');
        return redactSecrets?.(text) ?? text;
      };
      return request.purpose === 'sticker-index'
        ? describeStickerError(error, redact)
        : describeError(error, redact);
    };
    let iterator: AsyncIterator<AgentEvent> | undefined;
    let outcome: 'ok' | 'error' | 'aborted' = 'ok';
    const firstTextAttrs: TraceSpan['attrs'] = { ...attrs };
    const definitions = new Map(request.tools.map((tool) => [tool.name, tool]));
    const startTool = (
      callId: string,
      event: { args?: unknown; name: string } & ToolMetadata,
    ) => {
      toolCalls++;
      const { name, args } = event;
      const definition = definitions.get(name) ?? event;
      const detail = toolDetails?.begin(taskId, definition, args, callId);
      const approval = approvals.get(callId);
      if (approval) {
        detail?.pending(approval.id);
        if (!approval.waiting) detail?.resume();
      }
      recorder?.toolStarted(detail?.seq);
      const toolAttrs = {
        ...attrs,
        name,
        ...(detail && { toolCallSeq: detail.seq }),
      };
      const tool = {
        attrs: toolAttrs,
        detail,
        definition,
        timed: recorder?.timing('toolsMs'),
        end: trace.begin('agent.tool', toolAttrs),
      };
      tools.set(callId, tool);
      return tool;
    };
    const finishTool = (
      callId: string,
      status: ToolCallStatus,
      result?: unknown,
    ) => {
      if (status !== 'ok') toolErrors++;
      const tool = tools.get(callId);
      if (tool && status !== 'denied') onSideEffect?.(tool.definition);
      if (tool) {
        tool.timed?.();
        tool.detail?.finish(status, result);
        const recorded = toolDetails?.traceResult(tool.definition, result);
        if (recorded !== undefined) tool.attrs.result = recorded;
        if (status === 'error')
          Object.assign(tool.attrs, toolDetails?.traceError(result));
        tool.end(
          status === 'ok' || status === 'pending-approval' ? 'ok' : 'error',
        );
      }
      tools.delete(callId);
      approvals.delete(callId);
      denying.delete(callId);
    };
    try {
      signal.throwIfAborted();
      request.signal.throwIfAborted();
      const events = agent.run(
        {
          ...request,
          tools: request.tools.map((tool) => ({
            ...tool,
            async run(...args) {
              toolCalls++;
              // Framework tools emit no tool.started event.
              flushCommentary(tool.name);
              try {
                const result = await tool.run(...args);
                if (isPendingApproval(result)) toolErrors++;
                return result;
              } catch (error) {
                toolErrors++;
                throw error;
              } finally {
                toolDone('', tool.name);
              }
            },
          })),
        },
        {
          ...io,
          reportCompaction,
          reportToolActivity: onSideEffect,
          reportToolDenial: (callId) => denying.add(callId),
          requestApproval: async (approval, callId) => {
            if (callId === undefined) return io.requestApproval(approval);
            const allowed = await io.requestApproval(approval, callId, (id) => {
              approvals.set(callId, { id, waiting: true });
              tools.get(callId)?.detail?.pending(id);
            });
            const tracked = approvals.get(callId);
            // A pending approval keeps waiting after the call is answered.
            if (tracked && typeof allowed === 'boolean') {
              tracked.waiting = false;
              if (allowed) tools.get(callId)?.detail?.resume();
            }
            return allowed;
          },
        },
      );
      const stream = (iterator = events[Symbol.asyncIterator]());
      const firstText = trace.begin('agent.first_text', firstTextAttrs);
      let seenText = false;
      const recordFirstText = (text: string) => {
        if (!text || seenText) return;
        seenText = true;
        if (resolvedModel !== undefined)
          firstTextAttrs.resolvedModel = resolvedModel;
        firstText();
      };
      for (;;) {
        const next = await untilAborted(request.signal, () => stream.next());
        signal.throwIfAborted();
        if (next.done) {
          complete = true;
          return {
            text: final ?? finalAgentText(deltas),
            sessionId,
            checkpoint,
            resolvedModel,
          };
        }
        const event = next.value;
        switch (event.type) {
          case 'reasoning':
            recorder?.text('reasoning', event.text);
            generating.clear();
            reportActivity();
            break;
          case 'model':
            resolvedModel = event.model;
            runAttrs.resolvedModel = resolvedModel;
            if (event.reasoning !== undefined)
              runAttrs.reasoning = event.reasoning;
            else delete runAttrs.reasoning;
            recorder?.model(event.model, event.reasoning);
            if (event.cli) {
              runAttrs.cliVersion = event.cli.version;
              if (event.cli.fallback) runAttrs.cliFallback = event.cli.fallback;
              else delete runAttrs.cliFallback;
            }
            if (event.apiKeySource !== undefined) {
              runAttrs.apiKeySource = event.apiKeySource;
              log({
                level: 'info',
                event: 'agent.auth',
                taskId,
                attrs: {
                  agentId: agent.id,
                  apiKeySource: event.apiKeySource,
                  model: event.model,
                },
              });
            }
            break;
          case 'text.delta':
            recorder?.text('text', event.text);
            recordFirstText(event.text);
            deltas += event.text;
            commentary += event.text;
            generating.clear();
            reportActivity();
            break;
          case 'text.final':
            if (!deltas.endsWith(event.text))
              recorder?.text('text', event.text);
            recordFirstText(event.text);
            final = finalAgentText(event.text, final);
            break;
          case 'sessionId': {
            sessionId = event.sessionId;
            const nextScope = ephemeral ? null : scope(sessionId);
            if (!request.purpose && nextScope !== activeScope)
              trace.record('agent.session.created', {
                ...attrs,
                sessionScope: nextScope,
              });
            activeScope = nextScope;
            recorder?.sessionId(sessionId, ephemeral);
            onSession?.(sessionId);
            break;
          }
          case 'checkpoint':
            checkpoint = event.checkpoint;
            break;
          case 'tool.started':
            flushCommentary(event.name);
            if (tools.has(event.callId)) finishTool(event.callId, 'error');
            startTool(event.callId, event);
            break;
          case 'tool.generating':
            flushCommentary(event.name);
            if (event.name === progressToolName) break;
            generating.set(event.callId, event.name);
            reportActivity();
            break;
          case 'tool.input':
            tools.get(event.callId)?.detail?.input(event.args);
            break;
          case 'tool.finished': {
            toolDone(event.callId);
            const existing = tools.get(event.callId);
            if (!existing) {
              flushCommentary(event.name);
              startTool(event.callId, event);
            } else if (event.args !== undefined)
              existing.detail?.input(event.args);
            finishTool(
              event.callId,
              approvals.get(event.callId)?.waiting
                ? 'pending-approval'
                : denying.has(event.callId)
                  ? 'denied'
                  : event.status,
              event.result,
            );
            break;
          }
          case 'approval.requested':
            onSideEffect?.({});
            trace.begin('agent.approval_requested', attrs)();
            break;
          case 'usage': {
            const tokens =
              event.contextTokens === undefined &&
              (event.inputTokens !== undefined ||
                event.outputTokens !== undefined)
                ? (event.inputTokens ?? 0) + (event.outputTokens ?? 0)
                : event.contextTokens;
            const contextTokens =
              typeof tokens === 'number' &&
              Number.isSafeInteger(tokens) &&
              tokens >= 0
                ? tokens
                : null;
            const contextWindow = event.contextWindow;
            const frameUsage = {
              contextTokens,
              inputTokens: event.inputTokens ?? null,
              outputTokens: event.outputTokens ?? null,
              ...(event.cachedInputTokens !== undefined && {
                cachedInputTokens: event.cachedInputTokens,
              }),
              ...(event.cacheWriteTokens !== undefined && {
                cacheWriteTokens: event.cacheWriteTokens,
              }),
            };
            usage =
              event.inputTokens === undefined &&
              event.outputTokens === undefined
                ? { ...usage, contextTokens }
                : frameUsage;
            trace.record('agent.usage', {
              ...attrs,
              sessionScope:
                request.purpose ||
                (contextTokens === null &&
                  event.inputTokens === undefined &&
                  contextWindow === undefined)
                  ? null
                  : activeScope,
              ...frameUsage,
              ...(contextWindow === undefined ? {} : { contextWindow }),
              ...((request.purpose === 'sticker-index' ||
                request.purpose === 'review') && {
                costUsd: event.costUsd ?? null,
              }),
            });
            break;
          }
          case 'compaction':
            reportCompaction(event);
            break;
          case 'error':
            throw event.error;
        }
      }
    } catch (caught) {
      const error = onSideEffect
        ? (agentConnectionFailure(caught) ?? caught)
        : caught;
      failure = error;
      outcome = signal.aborted || request.signal.aborted ? 'aborted' : 'error';
      if (outcome === 'error') runAttrs.error = errorDetail(error);
      throw error;
    } finally {
      for (const [id] of tools) {
        const status = denying.has(id) ? 'denied' : 'error';
        finishTool(id, status, status === 'error' ? failure : undefined);
      }
      Object.assign(runAttrs, usage, {
        sessionScope: activeScope,
        toolCalls,
        toolErrors,
        outputChars: outcome === 'ok' ? (final ?? deltas).length : 0,
        outcome,
      });
      if (!complete && iterator) {
        const closed = Promise.resolve()
          .then(() => iterator?.return?.())
          .catch((error: unknown) => {
            onSideEffect?.({});
            log({
              level: 'error',
              event: 'agent.iterator_close_failed',
              taskId,
              error: errorDetail(error),
            });
          });
        if (waitForClose?.() || (onSideEffect && outcome === 'error')) {
          await untilAborted(AbortSignal.timeout(5_000), () => closed).catch(
            () => {
              onSideEffect?.({});
              log({
                level: 'warn',
                event: 'agent.iterator_close_timeout',
                taskId,
              });
            },
          );
        }
      }
    }
  });
}

const validator = new Ajv();
/** Most distinct schemas kept compiled, newest use last. */
const compiledSchemaLimit = 1000;
const compiledSchemas = new Map<string, ValidateFunction>();

/**
 * Each turn builds its tool definitions anew, so the cache is keyed by the
 * schema's content: the same schema compiles once per gateway process, and a
 * changed one compiles on its next turn.
 */
function compileSchema(schema: ToolDefinition['schema']): ValidateFunction {
  const key = JSON.stringify(schema);
  let validate = compiledSchemas.get(key);
  if (validate) compiledSchemas.delete(key);
  else {
    try {
      validate = validator.compile(schema);
    } finally {
      // Ajv keeps every schema object it compiled; this cache holds them instead.
      validator.removeSchema(schema);
    }
    if (compiledSchemas.size >= compiledSchemaLimit)
      compiledSchemas.delete(compiledSchemas.keys().next().value!);
  }
  compiledSchemas.set(key, validate);
  return validate;
}

export function protectTools(
  {
    checkAuthority,
    trace,
    hooks,
    onInvoke,
    onResult,
    otherTasks,
    recorder,
    redactBrowserText,
    toolDetails,
    task,
    requestApproval,
    skills,
  }: {
    checkAuthority?(): void;
    hooks: HookRunner;
    onInvoke?(tool: ToolDefinition): void;
    /** A call that ran and returned a result. */
    onResult?(tool: ToolDefinition, args: unknown, result: unknown): void;
    /** What the chat's other tasks did, to hand over with a call's result. */
    otherTasks?(): TaskActions | undefined;
    recorder?: TaskRecorder;
    redactBrowserText?(text: string): string;
    requestApproval(
      request: Parameters<AgentIO['requestApproval']>[0],
      tool: Extract<ApprovalContinuation, { kind: 'tool' }>,
      onPending?: (approvalId: string) => void,
    ): Promise<
      | boolean
      | { approvedBy: string }
      /** The card was declined, or held back after an earlier denial. */
      | { denied: string }
      | { pending: true; summary: string }
      | { result: unknown }
      | {
          current: () => boolean;
          review?: ApprovalReview;
          sandboxPackageScope?: ToolContext['sandboxPackageScope'];
        }
    >;
    /** Attaches declared skills to the results of this turn's tool calls. */
    skills?: SkillAttachments;
    task: ToolContext;
    toolDetails?: ToolDetails;
    trace: Tracer;
  },
  tools: readonly ToolDefinition[],
): readonly AgentTool[] {
  const names = new Set<string>();
  return tools.map((tool) => {
    if (names.has(tool.name)) throw new Error('Duplicate tool name');
    names.add(tool.name);
    const validate = compileSchema(tool.schema);
    return {
      name: tool.name,
      description: tool.description,
      ...(tool.deferred && { deferred: tool.deferred }),
      ...(tool.details && { details: tool.details }),
      ...(tool.readOnly && { readOnly: tool.readOnly }),
      ...(tool.returnsImages && { returnsImages: tool.returnsImages }),
      schema: tool.schema,
      ...(tool.timeoutMs !== undefined && { timeoutMs: tool.timeoutMs }),
      ...(tool.webReader && { webReader: tool.webReader }),
      async run(args, _context, callId) {
        const { signal, taskId } = task;
        const { name } = tool;
        const detail = toolDetails?.begin(
          taskId,
          tool,
          args,
          callId,
          redactBrowserText,
        );
        recorder?.toolStarted(detail?.seq);
        const timed = recorder?.timing('toolsMs');
        const attrs: TraceSpan['attrs'] = {
          taskId,
          name,
          ...(detail && { toolCallSeq: detail.seq }),
        };
        const end = trace.begin('tool.run', attrs);
        let status: ToolCallStatus = 'error';
        let result: unknown;
        let before = false;
        try {
          checkAuthority?.();
          signal.throwIfAborted();
          tool.permission?.authorize?.(task);
          // The model learns what to fix, since an agent may pass arguments
          // its API did not check against the schema.
          if (!validate(args))
            throw new ToolFailure(
              `Invalid tool arguments: ${validator.errorsText(validate.errors, { dataVar: 'arguments' })}`,
            );
          await hooks.emit('tool.before', { task, name });
          before = true;
          checkAuthority?.();
          signal.throwIfAborted();
          const permission = tool.permission;
          const preflight = permission?.preflight?.(args, task);
          let authorizedTask = task;
          let review: ApprovalReview | undefined;
          if (preflight) {
            result = preflight.result;
          } else if (permission) {
            const description = permission.describe?.(args, task);
            const resource = permission.resource(args, task);
            const approval = await requestApproval(
              {
                action: permission.action,
                description: await description,
                resource,
                pendingSummary: permission.pendingSummary,
                reuseGrant: permission.reuseGrant,
              },
              { kind: 'tool', name, args },
              detail?.pending,
            );
            if (!approval) {
              status = 'denied';
              throw new Error('The action could not be completed');
            }
            // A declined card is a decision, not a failure, and the model
            // must be able to tell the two apart.
            if (typeof approval === 'object' && 'denied' in approval) {
              status = 'denied';
              throw new ToolFailure(approval.denied);
            }
            if (typeof approval === 'object' && 'pending' in approval) {
              result = approval;
            } else {
              detail?.resume();
              if (typeof approval === 'object') {
                if ('approvedBy' in approval)
                  authorizedTask = {
                    ...task,
                    approval: {
                      ...task.approval,
                      approverId: approval.approvedBy,
                      resource,
                    },
                  };
                else if ('current' in approval) {
                  authorizedTask = {
                    ...task,
                    approvalCurrent: approval.current,
                    sandboxPackageScope: approval.sandboxPackageScope,
                  };
                  review = approval.review;
                } else result = approval.result;
              }
            }
          }
          if (!preflight && result === undefined) {
            checkAuthority?.();
            signal.throwIfAborted();
            const invocation =
              detail && toolDetails
                ? toolDetails.associate(authorizedTask, detail)
                : authorizedTask;
            onInvoke?.(tool);
            result = await tool.run(args, invocation);
            if (review) result = { ...(result as object), review };
          }
          status = isPendingApproval(result) ? 'pending-approval' : 'ok';
          if (status === 'ok' && !preflight) onResult?.(tool, args, result);
          if (status === 'ok' && skills) {
            skills.observe(name, args, result);
            result = withSkills(result, await skills.take(name));
          }
          const actions = status === 'ok' ? otherTasks?.() : undefined;
          if (actions) result = withTaskActions(result, actions);
        } catch (error) {
          result = error;
          // Agents return a ToolFailure's message to the model, so every
          // failure carries its message and cause chain as plain text,
          // without setupCode() marks. Records keep the original error with
          // its stack. Aborts pass through unchanged.
          throw (error instanceof ToolFailure &&
            error.cause === undefined &&
            plainSetupText(error.message) === error.message) ||
            (error instanceof Error && error.name === 'AbortError')
            ? error
            : new ToolFailure(
                describeErrorForModel(
                  error instanceof Error ? error : new Error(String(error)),
                  toolDetails?.redactor(),
                ),
                { cause: error },
              );
        } finally {
          timed?.();
          detail?.finish(status, result);
          const recorded = toolDetails?.traceResult(tool, result);
          if (recorded !== undefined) attrs.result = recorded;
          if (status === 'error')
            Object.assign(attrs, toolDetails?.traceError(result));
          const traceStatus =
            status === 'ok' || status === 'pending-approval' ? 'ok' : 'error';
          end(traceStatus);
          if (before)
            await hooks.emit('tool.after', { task, name, status: traceStatus });
        }
        return result;
      },
    };
  });
}

const progressToolName = 'send.progress';
