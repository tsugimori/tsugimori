import type {
  Options,
  query,
  SDKMessage,
  Query as SDKQuery,
  SDKRateLimitInfo,
  SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import type {
  AgentCliAdditionsRequest,
  AgentCliInfo,
  AgentCompactRequest,
  AgentCompactResult,
  AgentConnector,
  AgentEvent,
  AgentInstanceConfig,
  AgentIO,
  AgentLoginExpiry,
  AgentQuota,
  AgentQuotaWindow,
  AgentRequest,
  AgentSessionInfo,
  AgentSettings,
  ClaudeCliService,
  ClaudeCliState,
  ImageLimits,
  PluginFactoryContext,
} from '@tsugimori/plugin-sdk';

import {
  agentConnectionFailure,
  AgentFailure,
  agentWebPolicy,
  chatConfigDirectory,
  chatMemoryDirectory,
  claudeCliVersionPattern,
  defaultCompactAt,
  definePlugin,
  ensureChatConfigDirectory,
  finalAgentText,
  imageLimits,
  isOneShotPurpose,
  isStableInstruction,
  nativeCompactionLimit,
  renderStableInstructions,
  renderTurnContext,
  SupplementGate,
  webSearchTraceName,
} from '@tsugimori/plugin-sdk';
import { mkdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { readClaudeAdditions } from './cli-additions.ts';
import { anyCliManager, cliManager, cliVersionSetting } from './cli-version.ts';
import { claudeLoginExpiry, validateClaudeCredential } from './credentials.ts';
import {
  askThroughHost,
  protectedDirectories,
  toolPermission,
} from './permissions.ts';
import {
  apiKeyName,
  claudeAuthEnvironment,
  claudeChecks,
  claudeEnvironment,
  claudeOptions,
  claudeSetup,
  oauthTokenName,
} from './setup.ts';
import {
  gatewayToolName,
  gatewayTools,
  toolCallName,
  toolLoadName,
} from './tools.ts';
import { searchArgs, searchResult } from './web-search.ts';

type Query = (
  args: Parameters<typeof query>[0],
) => AsyncIterable<SDKMessage> &
  Pick<SDKQuery, 'close' | 'return' | 'supportedModels'>;

interface ClaudeDependencies {
  query?: Query;
}

interface ClaudeOptions {
  /** Which Claude CLI turns run; the SDK's bundled one when absent. */
  cli?: ClaudeCliService;
  compactAt?: number;
  effort?: string;
  home?: string;
  images?: ImageLimits;
  logError?: PluginFactoryContext['logError'];
  model?: string;
  token?: string;
  workspace?: string;
  /** The `wrkspc_…` ID an organization-wide API key sends with each request. */
  workspaceId?: string;
}

/**
 * The credential source a CLI init event reports (`ANTHROPIC_API_KEY`,
 * `none`, `oauth`, …), or `unknown` when the field is missing. Read from the
 * raw message so a CLI that leaves it out is still recorded.
 */
export function initApiKeySource(event: object) {
  const value = (event as { apiKeySource?: unknown }).apiKeySource;
  return typeof value === 'string' && value ? value : 'unknown';
}

interface SessionSlot {
  ready: Promise<void>;
  release(): void;
}

const effortLevels = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
const modelListDeadlineMs = 1_500;
const nativeToolMetadata = new Map<string, { readOnly: true }>([
  ['Glob', { readOnly: true }],
  ['Grep', { readOnly: true }],
  ['Read', { readOnly: true }],
  [toolLoadName, { readOnly: true }],
  ['WebFetch', { readOnly: true }],
  ['WebSearch', { readOnly: true }],
]);
/** tool.load reads definitions only; it is recorded like the agent's own tools. */
function nativeName(name: string) {
  return name === gatewayToolName(toolLoadName) ? toolLoadName : name;
}
const defaultImageLimits: ImageLimits = {
  sourceMaxBytes: 32 * 1024 * 1024,
  maxEdge: 1568,
  maxBytes: 7_500_000,
  maxPixels: 1568 * 28 ** 2,
};

async function* imagePrompt(
  text: string,
  images: NonNullable<AgentRequest['images']>,
): AsyncIterable<SDKUserMessage> {
  const content = [
    { type: 'text' as const, text },
    ...images.flatMap(({ data, mime, source }) => [
      ...(source
        ? [{ type: 'text' as const, text: JSON.stringify(source) }]
        : []),
      {
        type: 'image' as const,
        source: { type: 'base64' as const, media_type: mime, data },
      },
    ]),
  ];
  yield {
    type: 'user',
    message: { role: 'user', content },
    parent_tool_use_id: null,
    session_id: '',
  };
}

async function* turnPrompt(
  context: string,
  images: NonNullable<AgentRequest['images']>,
  supplements: NonNullable<AgentIO['contextSupplements']>,
  gate: SupplementGate,
): AsyncIterable<SDKUserMessage> {
  yield* imagePrompt(context, images);
  const { signal } = gate;
  if (signal.aborted) return;
  for await (const batch of supplements(signal)) {
    while (!gate.open && !signal.aborted) await gate.toolStarted;
    if (signal.aborted) break;
    const current = batch.refresh ? batch.refresh() : batch;
    if (!current) break;
    const content = renderTurnContext(current.blocks, () => true);
    current.delivered();
    yield {
      type: 'user',
      message: { role: 'user', content },
      parent_tool_use_id: null,
      session_id: '',
      client_composed: true,
      // 'now' acts as an interrupt and cancels the pending tool call.
      priority: 'next',
    };
  }
}

class ClaudeTurn {
  readonly gate: SupplementGate;
  /** The CLI this turn runs, read when its query starts. */
  cli?: ClaudeCliState;
  #streaming = false;
  #streamText = '';
  #text = '';
  #reply = '';

  constructor(gate: SupplementGate) {
    this.gate = gate;
  }

  observe(event: SDKMessage) {
    if (event.type === 'result') {
      if (event.subtype === 'success') this.gate.finish();
      else this.gate.stop();
      return;
    }
    if (event.type === 'assistant' && event.error) this.gate.stop();
    if (!('parent_tool_use_id' in event) || event.parent_tool_use_id !== null)
      return;

    if (event.type === 'stream_event') {
      const part = event.event;
      if (part.type === 'message_start') {
        this.gate.pause();
        this.#streaming = true;
        this.#text = '';
        this.#streamText = '';
      } else if (
        part.type === 'content_block_delta' &&
        part.delta.type === 'text_delta'
      ) {
        this.#streamText += part.delta.text;
      } else if (part.type === 'message_delta') {
        const reason = part.delta.stop_reason;
        if (reason && reason !== 'tool_use' && reason !== 'pause_turn')
          this.#finishResponse(this.#text || this.#streamText);
      } else if (part.type === 'message_stop') {
        this.#streaming = false;
      }
    } else if (event.type === 'assistant' && !event.error && !event.aborted) {
      const { content, stop_reason: reason } = event.message;
      const text = content
        .flatMap((block) => (block.type === 'text' ? [block.text] : []))
        .join('');
      const calls = content.filter((block) => block.type === 'tool_use');
      for (const { id } of calls) this.gate.startTool(id);
      // The SDK emits one assistant frame per block during streaming.
      if (reason === null && this.#streaming) this.#text += text;
      else if (
        !calls.length &&
        reason !== 'tool_use' &&
        reason !== 'pause_turn'
      )
        this.#finishResponse(text);
    } else if (event.type === 'user' && Array.isArray(event.message.content)) {
      for (const block of event.message.content) {
        if (block.type !== 'tool_result') continue;
        this.gate.finishTool(block.tool_use_id);
        this.#reply = '';
      }
    }
  }

  #finishResponse(text: string) {
    this.gate.finish();
    this.#reply = finalAgentText(text, this.#reply);
  }

  final(result: string) {
    return finalAgentText(result, this.#reply);
  }
}

const implementation = 'Claude Agent SDK';
const quotaWindows = { five_hour: 300, seven_day: 10_080 };
type QuotaWindow = keyof typeof quotaWindows;
interface QuotaReport {
  resetsAt?: unknown;
  status?: unknown;
  utilization?: unknown;
}

const expiryReasons = {
  token: 'A setup token does not record when it expires.',
  'no-file': 'The Claude home has no .credentials.json.',
  'no-field': 'The Claude login file has no refreshTokenExpiresAt field.',
} as const;

export class ClaudeAgent implements AgentConnector {
  readonly acceptsSupplements = true;
  readonly capabilities = { webSearch: 'native' } as const;
  readonly id: string;
  readonly imageLimits: ImageLimits;
  readonly implementation = implementation;
  readonly kind = 'claude-sdk';
  readonly loop = 'external';
  readonly supportsEphemeralResume = false;
  readonly supportsResumeAt = true;
  readonly settings: AgentSettings = {
    perTurn: ['model', 'thinking', 'serviceTier'],
    serviceTiers: ['fast', 'default'],
    thinking: effortLevels,
  };
  readonly #query?: Query;
  readonly #apiKey?: string;
  readonly #cli?: ClaudeCliService;
  readonly #compactAt: number;
  readonly #effort?: string;
  readonly #home?: string;
  readonly #logError?: PluginFactoryContext['logError'];
  readonly #model?: string;
  readonly #token?: string;
  readonly #workspace?: string;
  readonly #workspaceId?: string;
  readonly #active = new Set<AbortController>();
  #lifecycle = new AbortController();
  #started = false;
  readonly #sessionTails = new Map<string, Promise<void>>();
  readonly #compactions = new Map<string, Promise<AgentCompactResult>>();
  readonly #contextWindows = new Map<string, number>();
  readonly #sessions = new Map<
    string,
    {
      info: AgentSessionInfo;
      settings: Pick<AgentRequest, 'model' | 'serviceTier' | 'thinking'>;
    }
  >();
  readonly #quota = new Map<QuotaWindow, AgentQuotaWindow>();
  readonly #reached = new Set<QuotaWindow>();
  #defaultModel?: string;
  #defaultEffort?: string;
  #models?: readonly string[];
  #modelFetch?: Promise<readonly string[]>;

  constructor(
    { query }: ClaudeDependencies,
    id: string,
    apiKey: string | null = process.env.ANTHROPIC_API_KEY ?? null,
    options?: ClaudeOptions,
  ) {
    this.id = id;
    this.imageLimits = options?.images ?? defaultImageLimits;
    this.#query = query;
    this.#apiKey = apiKey ?? undefined;
    this.#cli = options?.cli;
    this.#compactAt = options?.compactAt ?? defaultCompactAt;
    this.#effort = options?.effort;
    this.#home = options?.home;
    this.#logError = options?.logError;
    this.#model = options?.model === 'default' ? undefined : options?.model;
    this.#token = options?.token;
    this.#workspace = options?.workspace;
    this.#workspaceId = options?.workspaceId;
  }

  cli(): AgentCliInfo | undefined {
    const state = this.#cli?.current();
    return (
      state && {
        version: state.version,
        setting: state.setting,
        bundled: state.bundled,
        ...(state.fallback && { fallback: state.fallback }),
      }
    );
  }

  describeDefaults() {
    const model = this.#model ?? this.#defaultModel;
    const effort = this.#effort ?? this.#defaultEffort;
    return { ...(model && { model }), ...(effort && { effort }) };
  }

  economyModel() {
    return 'haiku';
  }

  reviewerModel() {
    return this.economyModel();
  }

  async listModels(): Promise<readonly string[]> {
    const pending = this.#refreshModels();
    const cached = this.#models;
    if (!cached) return pending;

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        pending.catch(() => cached),
        new Promise<readonly string[]>((resolve) => {
          timer = setTimeout(resolve, modelListDeadlineMs, cached);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  #refreshModels() {
    return (this.#modelFetch ??= this.#fetchModels()
      .then((models) => (this.#models = models))
      .catch((error: unknown) => {
        this.#logError?.('claude.models_list_failed', error);
        throw error;
      })
      .finally(() => {
        this.#modelFetch = undefined;
      }));
  }

  async #fetchModels() {
    const signal = this.#lifecycle.signal;
    const query = await this.#loadQuery();
    signal.throwIfAborted();
    const session = query({
      prompt: (async function* () {})(),
      options: {
        ...this.#baseQueryOptions(this.#model ?? 'default'),
        cwd: this.#workspace,
        persistSession: false,
        tools: [],
      },
    });
    const close = () => session.close();
    signal.addEventListener('abort', close, { once: true });
    try {
      const models = await session.supportedModels();
      return [...new Set(models.map(({ value }) => value))];
    } finally {
      signal.removeEventListener('abort', close);
      session.close();
      // The SDK awaits subprocess exit during async iterator cleanup.
      await session.return();
    }
  }

  async #loadQuery() {
    if (this.#home) await mkdir(this.#home, { recursive: true, mode: 0o700 });
    return (
      this.#query ?? (await import('@anthropic-ai/claude-agent-sdk')).query
    );
  }

  #baseQueryOptions(
    model: string,
    serviceTier?: string,
    cli = this.#cli?.current(),
  ): Options {
    return {
      // A downloaded CLI; without one the SDK runs the CLI it bundles.
      ...(cli?.path && { pathToClaudeCodeExecutable: cli.path }),
      // Pass `default` itself: with no model, a resumed session keeps the
      // model it started on instead of following the CLI's current default.
      model,
      settingSources: [],
      skills: [],
      strictMcpConfig: true,
      env: {
        ...claudeEnvironment(this.#home),
        ...claudeAuthEnvironment({
          apiKey: this.#apiKey,
          token: this.#token,
          workspaceId: this.#workspaceId,
        }),
        CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK: '1',
        CLAUDE_CODE_DISABLE_REFUSAL_RETRY: '1',
        CLAUDE_CODE_MAX_RETRIES: '0',
        DISABLE_AUTOUPDATER: '1',
        CLAUDE_AGENT_SDK_CLIENT_APP: 'tsugimori/0.0.0',
        // Tool search would also defer the CLI's own tools, such as
        // WebSearch. Gateway tools defer through tool.load instead.
        ENABLE_TOOL_SEARCH: 'false',
        CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(
          nativeCompactionLimit(
            this.#compactAt,
            this.#contextWindows.get(model),
          ),
        ),
      },
      permissionMode: 'default',
      settings: {
        autoMemoryEnabled: false,
        // Commits and pull requests carry the workspace's own authorship.
        attribution: { commit: '', pr: '' },
        ...(serviceTier === 'fast' || serviceTier === 'default'
          ? { fastMode: serviceTier === 'fast' }
          : {}),
        permissions: {
          blockWritesOutsideWorkingDirectories: true,
          disableBypassPermissionsMode: 'disable',
          deny: [
            'Read(**/permissions.json)',
            'Read(**/.env)',
            'Read(**/.env.*)',
            ...protectedDirectories.map(
              (directory) => `Read(/${directory}/**)`,
            ),
          ],
        },
      },
    };
  }

  readCliAdditions(request: AgentCliAdditionsRequest) {
    return readClaudeAdditions(
      this.#home ?? join(homedir(), '.claude'),
      request,
    );
  }

  describeSession(
    sessionId: string,
    settings?: Pick<AgentRequest, 'model' | 'serviceTier' | 'thinking'>,
  ) {
    const session = this.#sessions.get(sessionId);
    if (!settings || !session) return session?.info;
    const sameModel = session.settings.model === settings.model;
    return {
      model: sameModel ? session.info.model : undefined,
      effort:
        sameModel && session.settings.thinking === settings.thinking
          ? session.info.effort
          : undefined,
      serviceTier:
        sameModel && session.settings.serviceTier === settings.serviceTier
          ? session.info.serviceTier
          : undefined,
    };
  }

  async loginExpiry(): Promise<AgentLoginExpiry> {
    if (!this.#home || !this.#workspace)
      return { state: 'unknown', reason: 'The agent has no Claude home.' };
    const expiry = await claudeLoginExpiry(this.#workspace, this.#home, {
      apiKey: this.#apiKey,
      token: this.#token,
    });
    return expiry.state === 'unknown'
      ? { state: 'unknown', reason: expiryReasons[expiry.reason] }
      : expiry;
  }

  describeQuota(): AgentQuota | undefined {
    if (!this.#quota.size) return;
    const primary = this.#quota.get('five_hour');
    const secondary = this.#quota.get('seven_day');
    const now = Date.now() / 1_000;
    // A limit stops being reached once its window has reset.
    const rateLimitReachedType = [...this.#reached].find((type) => {
      const resetsAt = this.#quota.get(type)?.resetsAt;
      return resetsAt === undefined || resetsAt > now;
    });
    return {
      ...(primary && { primary }),
      ...(secondary && { secondary }),
      ...(rateLimitReachedType && { rateLimitReachedType }),
    };
  }

  /**
   * Each event is a fresh snapshot of the windows it names, so a window it
   * names replaces the cached one instead of keeping an older percentage. The
   * CLI puts every window's utilization in `unifiedWindows`; the top-level
   * fields describe only `rateLimitType` and omit utilization while allowed.
   */
  #updateQuota(info: SDKRateLimitInfo) {
    const reported = new Map<QuotaWindow, QuotaReport>();
    const { rateLimitType } = info;
    if (rateLimitType === 'five_hour' || rateLimitType === 'seven_day')
      reported.set(rateLimitType, info);
    const unified = (info as { unifiedWindows?: unknown }).unifiedWindows;
    if (unified && typeof unified === 'object')
      for (const type of Object.keys(quotaWindows) as QuotaWindow[]) {
        const window = (unified as Record<string, unknown>)[type];
        if (window && typeof window === 'object')
          reported.set(type, { ...reported.get(type), ...window });
      }
    for (const [type, { resetsAt, status, utilization }] of reported) {
      this.#quota.set(type, {
        windowDurationMins: quotaWindows[type],
        ...(typeof resetsAt === 'number' &&
          Number.isFinite(resetsAt) && { resetsAt }),
        ...(typeof utilization === 'number' &&
          Number.isFinite(utilization) && {
            usedPercent: utilization <= 1 ? utilization * 100 : utilization,
          }),
      });
      if (status === 'rejected') this.#reached.add(type);
      if (status === 'allowed' || status === 'allowed_warning')
        this.#reached.delete(type);
    }
  }

  async start() {
    if (this.#lifecycle.signal.aborted) {
      this.#lifecycle = new AbortController();
      this.#started = false;
    }
    if (this.#started) return;
    this.#started = true;
    void this.#refreshModels().catch(() => {});
  }

  async stop() {
    this.#lifecycle.abort();
    for (const controller of this.#active) controller.abort();
    await Promise.allSettled([...this.#compactions.values(), this.#modelFetch]);
  }

  #reserveSession(sessionId: string): SessionSlot {
    const ready = this.#sessionTails.get(sessionId) ?? Promise.resolve();
    const released = Promise.withResolvers<void>();
    const tail = ready.then(() => released.promise);
    this.#sessionTails.set(sessionId, tail);
    void tail.then(() => {
      if (this.#sessionTails.get(sessionId) === tail)
        this.#sessionTails.delete(sessionId);
    });
    return { ready, release: released.resolve };
  }

  #startCompaction(request: AgentCompactRequest, slot: SessionSlot) {
    const compacting = slot.ready
      .then(() => this.#compact(request))
      .finally(() => {
        this.#compactions.delete(request.sessionId);
        slot.release();
      });
    this.#compactions.set(request.sessionId, compacting);
    return compacting;
  }

  compact(request: AgentCompactRequest): Promise<AgentCompactResult> {
    const active = this.#compactions.get(request.sessionId);
    if (active)
      return active.then((result) =>
        result.status === 'compacted' ? { ...result, shared: true } : result,
      );
    return this.#startCompaction(
      request,
      this.#reserveSession(request.sessionId),
    );
  }

  async #compact(request: AgentCompactRequest): Promise<AgentCompactResult> {
    let compacted: AgentCompactResult = { status: 'skipped' };
    let hasResult = false;
    const input: AgentRequest = {
      ...request,
      context: [],
      resumeSessionId: request.sessionId,
      tools: [],
      toolsDisabled: true,
    };
    for await (const event of this.#session(input, undefined, '/compact')) {
      if (event.session_id !== request.sessionId)
        throw new Error(
          'Claude returned a different session during compaction',
        );
      if (event.type === 'system') {
        if (
          event.subtype === 'init' &&
          !event.slash_commands.includes('compact')
        )
          return { status: 'unsupported' };
        if (
          event.subtype === 'compact_boundary' &&
          event.compact_metadata.trigger === 'manual'
        )
          compacted = { status: 'compacted', ...compactionDetails(event) };
      } else if (event.type === 'result') {
        assertSuccess(event);
        hasResult = true;
      }
    }
    if (!hasResult) throw new Error('Claude compaction ended before a result');
    return compacted;
  }

  async *#session(
    request: AgentRequest,
    io?: AgentIO,
    command?: '/compact',
    turn?: ClaudeTurn,
  ) {
    const requestSignal = AbortSignal.any([
      request.signal,
      this.#lifecycle.signal,
    ]);
    requestSignal.throwIfAborted();
    const abortController = new AbortController();
    const abort = () => abortController.abort(requestSignal.reason);
    requestSignal.addEventListener('abort', abort, { once: true });
    this.#active.add(abortController);
    const signal = abortController.signal;
    if (turn)
      signal.addEventListener('abort', () => turn.gate.stop(), { once: true });
    try {
      const workdir = await realpath(request.workdir);
      const chatConfig =
        request.sandbox || request.purpose || request.toolsDisabled
          ? join(workdir, chatConfigDirectory)
          : await ensureChatConfigDirectory(workdir);
      const query = await this.#loadQuery();
      signal.throwIfAborted();
      const instructions = renderStableInstructions(request.context);
      const context = renderTurnContext(
        request.context,
        request.resumeSessionId
          ? ({ source }) => source === 'message'
          : (block) => !isStableInstruction(block),
      );
      const web = agentWebPolicy(request);
      const tools = web.fetch
        ? request.tools
        : request.tools.filter(({ webReader }) => !webReader);
      let activeModel =
        request.model === 'default' ? this.#defaultModel : request.model;
      const registered = tools.length
        ? gatewayTools(
            (await import('@anthropic-ai/claude-agent-sdk')).createSdkMcpServer,
            tools,
            // The SDK model catalog has no image modality field. Vision began with Claude 3.
            () =>
              !/^claude-(?:[12]|instant)(?:[.-]|$)/i.test(activeModel ?? ''),
          )
        : undefined;
      const gatewayNames = new Set(registered?.names);
      // Read once: the background check may switch the CLI for later turns.
      const cli = this.#cli?.current();
      if (turn) turn.cli = cli;
      const options: Options = {
        ...this.#baseQueryOptions(request.model, request.serviceTier, cli),
        ...(registered && { mcpServers: registered.mcpServers }),
        abortController,
        cwd: workdir,
        maxTurns: command || isOneShotPurpose(request.purpose) ? 1 : undefined,
        persistSession:
          request.ephemeral || request.purpose ? false : undefined,
        resume: request.resumeSessionId,
        // A rerun continues a copy of the session as it was at the checkpoint.
        ...(request.resumeSessionId &&
          request.resumeAt && {
            resumeSessionAt: request.resumeAt,
            forkSession: true,
          }),
        effort: effortLevels.find((level) => level === request.thinking),
        systemPrompt: instructions || undefined,
        tools:
          request.purpose !== undefined || request.toolsDisabled
            ? []
            : [
                'Read',
                'Glob',
                'Grep',
                ...(request.sandbox
                  ? []
                  : ['Bash', 'Edit', 'Write', 'NotebookEdit']),
                ...(web.fetch && !request.sandbox ? ['WebFetch'] : []),
                ...(web.search ? ['WebSearch'] : []),
              ],
        canUseTool: io
          ? toolPermission(
              workdir,
              io,
              signal,
              gatewayNames,
              request.sandbox?.denyRead,
              {
                search: !web.search
                  ? 'deny'
                  : request.sandbox
                    ? 'allow'
                    : 'ask',
                fetch: web.fetch && !request.sandbox,
              },
            )
          : async () => ({ behavior: 'deny', message: 'Permission denied.' }),
        includePartialMessages: true,
        hooks: {
          PreToolUse: [
            {
              hooks: [
                async (input, id, ctx) => {
                  if (
                    input.hook_event_name === 'PreToolUse' &&
                    gatewayNames.has(input.tool_name)
                  )
                    return {};
                  return askThroughHost(input, id, ctx);
                },
              ],
            },
          ],
          // Gateway tools get declared skills in their result from the gateway.
          PostToolUse: [
            {
              hooks: [
                async (input) => {
                  if (
                    input.hook_event_name !== 'PostToolUse' ||
                    gatewayNames.has(input.tool_name)
                  )
                    return {};
                  const additionalContext = await io?.toolSkills?.(
                    input.tool_name,
                  );
                  return additionalContext
                    ? {
                        hookSpecificOutput: {
                          hookEventName: 'PostToolUse',
                          additionalContext,
                        },
                      }
                    : {};
                },
              ],
            },
          ],
        },
        sandbox: request.sandbox
          ? undefined
          : {
              enabled: true,
              failIfUnavailable: true,
              allowUnsandboxedCommands: false,
              autoAllowBashIfSandboxed: false,
              filesystem: {
                allowWrite: [workdir],
                denyRead: [
                  ...protectedDirectories,
                  '**/.env',
                  '**/.env.*',
                  '**/permissions.json',
                  join(workdir, chatMemoryDirectory),
                  join(workdir, '.git'),
                ],
                denyWrite: [
                  chatConfig,
                  join(workdir, 'rules'),
                  join(workdir, 'skills'),
                  join(workdir, chatMemoryDirectory),
                  '**/permissions.json',
                ],
              },
              network: { allowedDomains: [] },
              credentials: {
                envVars: [
                  { name: apiKeyName, mode: 'deny' },
                  { name: oauthTokenName, mode: 'deny' },
                ],
              },
            },
      };
      for await (const event of query({
        prompt:
          command ??
          (io?.contextSupplements && turn
            ? turnPrompt(
                context,
                request.images ?? [],
                io.contextSupplements,
                turn.gate,
              )
            : request.images?.length
              ? imagePrompt(context, request.images)
              : context),
        options,
      })) {
        signal.throwIfAborted();
        turn?.observe(event);
        if (event.type === 'system' && event.subtype === 'init')
          activeModel = event.model;
        if (event.type === 'rate_limit_event')
          this.#updateQuota(event.rate_limit_info);
        if (
          !command &&
          !request.purpose &&
          !request.ephemeral &&
          event.type === 'system' &&
          event.subtype === 'init'
        ) {
          const { effort, fast_mode_state: fast, model } = event;
          this.#sessions.set(event.session_id, {
            info: {
              ...(model && { model }),
              ...(effort && { effort }),
              ...(fast && { serviceTier: fast === 'off' ? 'default' : 'fast' }),
            },
            settings: {
              model: request.model,
              serviceTier: request.serviceTier,
              thinking: request.thinking,
            },
          });
          if (request.model === 'default') this.#defaultModel = model;
          if (!request.thinking && request.model === (this.#model ?? 'default'))
            this.#defaultEffort = effort ?? undefined;
        }
        yield event;
      }
      signal.throwIfAborted();
    } finally {
      abortController.abort();
      requestSignal.removeEventListener('abort', abort);
      this.#active.delete(abortController);
    }
  }

  async *run(request: AgentRequest, io: AgentIO): AsyncIterable<AgentEvent> {
    let slot = request.resumeSessionId
      ? this.#reserveSession(request.resumeSessionId)
      : undefined;
    try {
      await slot?.ready;
      yield* this.#runTurn(request, io, (sessionId, tokensBefore) => {
        if (request.ephemeral) return;
        if (!slot) slot = this.#reserveSession(sessionId);
        if (tokensBefore === undefined || this.#compactions.has(sessionId))
          return;
        const startedAt = performance.now();
        const compaction = this.#startCompaction(
          {
            sessionId,
            model: request.model,
            serviceTier: request.serviceTier,
            thinking: request.thinking,
            sandbox: request.sandbox,
            workdir: request.workdir,
            signal: AbortSignal.timeout(120_000),
          },
          slot,
        );
        slot = undefined;
        const report = (result?: AgentCompactResult) => {
          const compacted = result?.status === 'compacted' ? result : undefined;
          io.reportCompaction?.({
            type: 'compaction',
            trigger: 'post-turn',
            status: compacted ? 'ok' : 'error',
            tokensBefore: compacted?.tokensBefore ?? tokensBefore,
            tokensAfter: compacted?.tokensAfter,
            durationMs: compacted?.durationMs ?? performance.now() - startedAt,
          });
        };
        void compaction.then(report, () => report());
      });
    } catch (error) {
      throw agentConnectionFailure(error) ?? error;
    } finally {
      slot?.release();
    }
  }

  async *#runTurn(
    request: AgentRequest,
    io: AgentIO,
    session: (sessionId: string, tokensBefore?: number) => void,
  ): AsyncIterable<AgentEvent> {
    const turn = new ClaudeTurn(
      new SupplementGate(
        AbortSignal.any([request.signal, this.#lifecycle.signal]),
        io.contextFinished,
      ),
    );
    let sessionId: string | undefined;
    let reportedModel = false;
    let streamedText = false;
    const thinkingBlocks = new Set<number>();
    let model: string | undefined;
    let lastContext: number | undefined;
    let streamedContext: number | undefined;
    let sawNativeCompaction = false;
    // The last main-chain assistant entry, where a later rerun can resume.
    let checkpoint: string | undefined;
    let result:
      Extract<SDKMessage, { subtype: 'success'; type: 'result' }> | undefined;
    const tools = new Map<string, { name: string; searchStarted?: number }>();
    // Wire names of gateway tools, mapped to their documented names.
    // A tool.call runs a gateway tool, which records itself under its own
    // name, so only tool.load is recorded like the agent's own tools.
    const frameworkTools = new Map(
      [...request.tools.map(({ name }) => name), toolCallName].map((name) => [
        gatewayToolName(name),
        name,
      ]),
    );
    for await (const event of this.#session(request, io, undefined, turn)) {
      if (event.session_id && sessionId !== event.session_id) {
        sessionId = event.session_id;
        session(sessionId);
        yield { type: 'sessionId', sessionId };
      }
      const failure = claudeFailure(event, model);
      if (failure) throw failure;
      if (event.type === 'stream_event' && event.parent_tool_use_id === null) {
        const { event: part } = event;
        if (part.type === 'message_start') {
          model = part.message.model;
          streamedText = false;
          thinkingBlocks.clear();
          streamedContext = contextTokens(part.message.usage, false);
          lastContext = contextTokens(part.message.usage);
        } else if (
          part.type === 'message_delta' &&
          streamedContext !== undefined
        ) {
          lastContext = streamedContext + part.usage.output_tokens;
        }
        if (
          part.type === 'content_block_delta' &&
          part.delta.type === 'text_delta'
        ) {
          streamedText = true;
          yield { type: 'text.delta', text: part.delta.text };
        }
        if (
          part.type === 'content_block_start' &&
          part.content_block.type === 'thinking' &&
          part.content_block.thinking
        ) {
          thinkingBlocks.add(part.index);
          yield { type: 'reasoning', text: part.content_block.thinking };
        }
        if (
          part.type === 'content_block_delta' &&
          part.delta.type === 'thinking_delta'
        ) {
          thinkingBlocks.add(part.index);
          yield { type: 'reasoning', text: part.delta.thinking };
        }
        if (
          part.type === 'content_block_start' &&
          part.content_block.type === 'tool_use'
        ) {
          const { id: callId, name, input } = part.content_block;
          // The block names the tool before its input streams in.
          yield {
            type: 'tool.generating',
            callId,
            name: frameworkTools.get(name) ?? nativeName(name),
          };
          if (!frameworkTools.has(name)) {
            const search = name === 'WebSearch';
            tools.set(callId, {
              name: nativeName(name),
              searchStarted: search ? performance.now() : undefined,
            });
            yield {
              type: 'tool.started',
              callId,
              name: search ? webSearchTraceName : nativeName(name),
              ...nativeToolMetadata.get(nativeName(name)),
              args: search ? searchArgs(input) : input,
            };
          }
        }
      } else if (event.type === 'assistant') {
        if (
          event.parent_tool_use_id === null &&
          streamedContext === undefined
        ) {
          model = event.message.model ?? model;
          lastContext = contextTokens(event.message.usage) ?? lastContext;
        }
        for (const [index, block] of event.message.content.entries()) {
          if (
            block.type === 'text' &&
            event.parent_tool_use_id === null &&
            !streamedText
          )
            yield { type: 'text.delta', text: block.text };
          if (
            block.type === 'thinking' &&
            event.parent_tool_use_id === null &&
            !thinkingBlocks.has(index)
          )
            yield { type: 'reasoning', text: block.thinking };
          if (block.type !== 'tool_use' || frameworkTools.has(block.name))
            continue;
          const search = block.name === 'WebSearch';
          const args = search ? searchArgs(block.input) : block.input;
          if (tools.has(block.id)) {
            if (args !== undefined)
              yield { type: 'tool.input', callId: block.id, args };
          } else {
            const name = nativeName(block.name);
            tools.set(block.id, {
              name,
              searchStarted: search ? performance.now() : undefined,
            });
            yield {
              type: 'tool.started',
              callId: block.id,
              name: search ? webSearchTraceName : name,
              ...nativeToolMetadata.get(name),
              args,
            };
          }
        }
        if (event.parent_tool_use_id === null) {
          streamedText = false;
          thinkingBlocks.clear();
          checkpoint = event.uuid;
        }
      } else if (
        event.type === 'user' &&
        Array.isArray(event.message.content)
      ) {
        for (const block of event.message.content) {
          if (block.type !== 'tool_result') continue;
          const callId = block.tool_use_id;
          const tool = tools.get(callId);
          if (!tool) continue;
          tools.delete(callId);
          const search = tool.searchStarted !== undefined;
          const status = block.is_error ? 'error' : 'ok';
          const output = event.tool_use_result;
          const args = search ? searchArgs(output) : undefined;
          yield {
            type: 'tool.finished',
            callId,
            name: search ? webSearchTraceName : tool.name,
            ...nativeToolMetadata.get(tool.name),
            status,
            ...(args?.query !== undefined && { args }),
            result:
              tool.searchStarted === undefined
                ? block.content
                : searchResult(output, tool.searchStarted, status),
          };
        }
      } else if (event.type === 'system' && event.subtype === 'init') {
        model = event.model;
        if (!reportedModel) {
          reportedModel = true;
          yield {
            type: 'model',
            model,
            reasoning: event.effort ?? undefined,
            // Which credential the CLI uses this turn; `unknown` when absent.
            apiKeySource: initApiKeySource(event),
            ...(turn.cli && {
              cli: {
                version: event.claude_code_version || turn.cli.version,
                setting: turn.cli.setting,
                ...(turn.cli.fallback && { fallback: turn.cli.fallback }),
              },
            }),
          };
        }
      } else if (
        event.type === 'system' &&
        event.subtype === 'compact_boundary'
      ) {
        sawNativeCompaction = true;
        streamedContext = undefined;
        lastContext = event.compact_metadata.post_tokens;
        yield {
          type: 'compaction',
          status: 'ok',
          trigger:
            event.compact_metadata.trigger === 'auto' ? 'native' : 'manual',
          ...compactionDetails(event),
        };
      } else if (event.type === 'result') {
        assertSuccess(event);
        result = event;
      }
    }
    if (!result)
      throw new AgentFailure('network', 'Claude query ended before a result');
    const usageByModel = result.modelUsage ?? {};
    const reportedModels = Object.values(usageByModel);
    const reportedWindow = (
      usageByModel[model ?? request.model] ??
      usageByModel[request.model] ??
      (reportedModels.length === 1 ? reportedModels[0] : undefined)
    )?.contextWindow;
    const window =
      typeof reportedWindow === 'number' &&
      Number.isSafeInteger(reportedWindow) &&
      reportedWindow > 0
        ? reportedWindow
        : undefined;
    if (window !== undefined) this.#contextWindows.set(request.model, window);

    // Aggregate turn usage may count the same context several times across tool calls.
    const tokens =
      lastContext ??
      (!sawNativeCompaction && (result.num_turns ?? 1) <= 1
        ? contextTokens(result.usage)
        : undefined);
    if (
      !request.purpose &&
      sessionId &&
      tokens !== undefined &&
      tokens > this.#compactAt
    )
      session(sessionId, tokens);
    const { cache_read_input_tokens, cache_creation_input_tokens } =
      result.usage;
    yield {
      type: 'usage',
      contextTokens: tokens ?? null,
      ...(window === undefined ? {} : { contextWindow: window }),
      // One query() per ephemeral run, so its running total is this run's cost.
      ...((request.purpose === 'sticker-index' ||
        request.purpose === 'review') &&
        typeof result.total_cost_usd === 'number' && {
          costUsd: result.total_cost_usd,
        }),
      ...(cache_read_input_tokens != null && {
        cachedInputTokens: cache_read_input_tokens,
      }),
      ...(cache_creation_input_tokens != null && {
        cacheWriteTokens: cache_creation_input_tokens,
      }),
      inputTokens: contextTokens(result.usage, false),
      outputTokens: result.usage.output_tokens ?? undefined,
    };
    const text = isOneShotPurpose(request.purpose)
      ? result.result
      : turn.final(result.result);
    if (text) yield { type: 'text.final', text };
    if (checkpoint && !request.purpose && !request.ephemeral)
      yield { type: 'checkpoint', checkpoint };
  }
}

function claudeFailure(event: SDKMessage, model?: string) {
  if (event.type === 'system' && event.subtype === 'api_retry') {
    const code = event.error_status === null ? 'network' : event.error;
    return new AgentFailure(code, `Claude API request failed (${code})`, {
      retryAfterMs: event.retry_delay_ms,
    });
  }
  if (
    event.type === 'system' &&
    (event.subtype === 'model_refusal_no_fallback' ||
      (event.subtype === 'model_refusal_fallback' &&
        event.direction === 'retry'))
  ) {
    return new AgentFailure('refusal', 'Claude refused the request', {
      category: event.api_refusal_category ?? undefined,
      explanation: event.api_refusal_explanation ?? undefined,
      model: event.original_model || model,
      requestId: event.request_id ?? undefined,
    });
  }
  if (event.type !== 'assistant') return;
  const { content, stop_details: details, stop_reason: reason } = event.message;
  if (reason === 'refusal' || details?.type === 'refusal') {
    return new AgentFailure('refusal', 'Claude refused the request', {
      category: details?.category ?? undefined,
      explanation: details?.explanation ?? undefined,
      model: event.message.model || model,
      requestId: event.request_id,
    });
  }
  if (event.error) {
    const text = content
      .flatMap((block) => (block.type === 'text' ? [block.text] : []))
      .join(' ')
      .trim();
    // Synthetic SDK API errors carry their prose in assistant text blocks.
    const summary = `Claude assistant failed (${event.error})`;
    return new AgentFailure(
      event.error,
      text ? `${summary}: ${text}` : summary,
      {
        requestId: event.request_id,
      },
    );
  }
}

function contextTokens(
  usage?: {
    cache_creation_input_tokens?: number | null;
    cache_read_input_tokens?: number | null;
    input_tokens?: number | null;
    output_tokens?: number | null;
  },
  includeOutput = true,
) {
  if (!usage || typeof usage.input_tokens !== 'number') return;
  return (
    usage.input_tokens +
    (usage.cache_creation_input_tokens ?? 0) +
    (usage.cache_read_input_tokens ?? 0) +
    (includeOutput ? (usage.output_tokens ?? 0) : 0)
  );
}

function assertSuccess(
  event: Extract<SDKMessage, { type: 'result' }>,
): asserts event is Extract<
  SDKMessage,
  { subtype: 'success'; type: 'result' }
> {
  if (event.stop_reason === 'max_tokens')
    throw new AgentFailure(
      'max_output_tokens',
      'Claude reached its output limit',
    );
  if (event.subtype !== 'success' || event.is_error)
    throw new AgentFailure(
      event.subtype === 'error_max_budget_usd'
        ? 'billing_error'
        : 'execution_error',
      `Claude query failed (${event.subtype})`,
    );
}

function compactionDetails(
  event: Extract<SDKMessage, { subtype: 'compact_boundary' }>,
) {
  const { pre_tokens, post_tokens, duration_ms } = event.compact_metadata;
  return {
    tokensBefore: pre_tokens,
    tokensAfter: post_tokens,
    durationMs: duration_ms,
  };
}

/** Applies `cliVersion` and starts the background checks. */
function configureCli(ctx: {
  logError(event: string, error: unknown): void;
  options: Readonly<Record<string, unknown>>;
  workspace: string;
}) {
  cliManager(ctx.workspace, ctx.logError).configure(
    cliVersionSetting(ctx.options),
  );
}

export default definePlugin({
  name: 'agent-claude-sdk',
  // Agent checks only: the `claude.cli` service makes the gateway also check
  // the plugin itself, where there is no agent login to check.
  checks: (ctx) => (ctx.entry.kind === 'claude-sdk' ? claudeChecks(ctx) : []),
  configSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      cliVersion: { type: 'string', pattern: claudeCliVersionPattern.source },
    },
  },
  hooks: {
    'config.applied': { mode: 'async', run: configureCli },
    'gateway.stopping': { mode: 'async', run: () => anyCliManager()?.stop() },
  },
  workspaceServices: { 'claude.cli': () => anyCliManager() },
  credentialNames: ({ options }) => {
    const { apiKeyEnv, tokenEnv } = options ?? {};
    return apiKeyEnv === undefined && tokenEnv === undefined
      ? [apiKeyName]
      : [apiKeyEnv, tokenEnv].filter(
          (name): name is string => typeof name === 'string',
        );
  },
  setupSteps: claudeSetup,
  agents: {
    'claude-sdk': Object.assign(
      async (config: AgentInstanceConfig, ctx: PluginFactoryContext) => {
        const auth = claudeOptions(config, ctx);
        if (!auth.apiKey && !auth.token)
          await validateClaudeCredential(ctx.workspace, auth.home);
        return new ClaudeAgent({}, config.id, auth.apiKey ?? null, {
          ...auth,
          compactAt: config.compactAt,
          cli: cliManager(ctx.workspace, ctx.logError),
          images: imageLimits(defaultImageLimits, config.options),
          logError: ctx.logError,
          model: typeof config.model === 'string' ? config.model : undefined,
          effort:
            typeof config.thinking === 'string' ? config.thinking : undefined,
          workspace: ctx.workspace,
        });
      },
      { implementation },
    ),
  },
});
