import type {
  AgentCliAdditionsRequest,
  AgentCompactRequest,
  AgentCompactResult,
  AgentConnector,
  AgentEvent,
  AgentInstanceConfig,
  AgentIO,
  AgentQuota,
  AgentRequest,
  AgentSessionInfo,
  AgentSettings,
  AgentTool,
  AgentWebPolicy,
  ImageLimits,
  PluginFactoryContext,
} from '@tsugimori/plugin-sdk';

import {
  agentWebPolicy,
  chatMemoryDirectory,
  defaultCompactAt,
  definePlugin,
  imageLimits,
  isOneShotPurpose,
  renderTurnContext,
  splitToolResult,
  SupplementGate,
  ToolFailure,
  toolResultText,
  toolWireName,
} from '@tsugimori/plugin-sdk';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

import type { ServerFrame, SpawnServer } from './app-server.ts';

import { AppServer, asRecord, RpcError } from './app-server.ts';
import { readCodexAdditions } from './cli-additions.ts';
import {
  bundledContextWindows,
  codexCompactionConfig,
  codexCompactionSupport,
  contextWindow,
} from './compaction.ts';
import { codexAuthArgs } from './credentials.ts';
import { readCodexDefaults } from './defaults.ts';
import { codexRpcFailure, codexTurnFailure } from './failure.ts';
import { installCodex, packageDirectory, pinnedVersion } from './install.ts';
import { mergeQuota } from './quota.ts';
import {
  codexChecks,
  codexEnvironment,
  codexLocation,
  codexSetup,
} from './setup.ts';
import {
  approvalsReviewer,
  commandReads,
  declineApproval,
  lastUsage,
  observeSupplementFrame,
  renderContext,
  TurnCompactions,
  TurnFrames,
  TurnOutput,
} from './turn.ts';

const chatPermissions = 'tsugimori-chat';
const chatPermissionConfig = (workspace?: string) => ({
  default_permissions: chatPermissions,
  [`permissions.${chatPermissions}`]: {
    filesystem: {
      ':root': 'read',
      ...(workspace && {
        [join(workspace, chatMemoryDirectory)]: 'deny',
        [join(workspace, 'chats')]: {
          [`*/*/${chatMemoryDirectory}`]: 'deny',
          '*/*/.git/objects': 'deny',
        },
      }),
      ':workspace_roots': {
        '.': 'write',
        '.agents': 'read',
        '.aws': 'read',
        '.codex': 'read',
        '.config': 'read',
        '.git': 'read',
        // Chat memory changes are also recorded in the chat's Git history.
        '.git/objects': 'deny',
        [chatMemoryDirectory]: 'deny',
        rules: 'read',
        skills: 'read',
      },
    },
    network: { enabled: false },
  },
});

interface CodexOptions {
  asyncCompaction?: boolean;
  codexHome?: string;
  command?: string;
  compactAt?: number;
  images?: ImageLimits;
  logError?: PluginFactoryContext['logError'];
  workspace?: string;
}

interface CodexDependencies {
  inspect?(args: string[]): Promise<string | undefined>;
  spawn?: SpawnServer;
}

interface ThreadContext extends AgentSessionInfo {
  requestedModel?: string;
  requestedServiceTier?: string;
  requestedThinking?: string;
  tokens?: number;
  window?: number;
}

const execFileAsync = promisify(execFile);
const defaultImageLimits: ImageLimits = {
  sourceMaxBytes: 32 * 1024 * 1024,
  maxEdge: 2048,
  maxBytes: 10_000_000,
  maxPixels: 2500 * 32 ** 2,
};
const implementation = 'Codex App Server';
const effortOrder = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
];

const reviewModel = 'codex-auto-review';

export class CodexAgent implements AgentConnector {
  readonly acceptsSupplements = true;
  readonly capabilities = { webSearch: 'native' } as const;
  readonly id: string;
  readonly imageLimits: ImageLimits;
  readonly implementation = implementation;
  readonly kind = 'codex';
  readonly loop = 'external';
  readonly supportsSessionFork = true;
  readonly settings: AgentSettings = {
    perTurn: ['model', 'thinking', 'serviceTier'],
    serviceTiers: true,
    thinking: ['minimal', 'low', 'medium', 'high', 'xhigh'],
  };
  readonly #deps: CodexDependencies;
  readonly #options: CodexOptions;
  readonly #threadContexts = new WeakMap<
    AppServer,
    Map<string, ThreadContext>
  >();
  readonly #modelCatalogs = new WeakMap<
    AppServer,
    Promise<ReturnType<typeof asRecord>[]>
  >();
  #inspection?: ReturnType<CodexAgent['inspect']>;
  #lifecycle?: AbortController;
  #connection?: Promise<AppServer>;
  #quota?: AgentQuota;
  #server?: AppServer;
  #restartAt = 0;
  #backoff = 250;

  constructor(deps: CodexDependencies, id: string, options: CodexOptions = {}) {
    this.id = id;
    this.imageLimits = options.images ?? defaultImageLimits;
    this.#deps = deps;
    this.#options = options;
  }

  describeDefaults() {
    return readCodexDefaults(this.#options.codexHome);
  }

  describeQuota() {
    return this.#quota;
  }

  readCliAdditions(request: AgentCliAdditionsRequest) {
    return readCodexAdditions(
      this.#options.codexHome ||
        process.env.CODEX_HOME ||
        join(homedir(), '.codex'),
      request,
    );
  }

  economyModel() {
    return this.#smallModel('image');
  }

  async reviewerModel() {
    if (!this.#server) return;
    // Codex ships a hidden model built for approval review; prefer it when listed.
    const models = await this.#models(this.#server, true);
    const review = models.find(
      ({ model, id }) => (model ?? id) === reviewModel,
    );
    if (review) return reviewModel;
    return this.#smallModel('text');
  }

  async #smallModel(modality: 'image' | 'text') {
    if (!this.#server) return;
    const models = await this.#models(this.#server, true);
    const light = new Map<string, string>();
    for (const { model, id, hidden, inputModalities } of models) {
      const value = typeof model === 'string' ? model : id;
      if (
        hidden ||
        typeof value !== 'string' ||
        (Array.isArray(inputModalities) && !inputModalities.includes(modality))
      )
        continue;
      const tier = /(?:^|-)(nano|mini|luna)(?:-|$)/.exec(value)?.[1];
      if (tier && !light.has(tier)) light.set(tier, value);
    }
    return light.get('nano') ?? light.get('mini') ?? light.get('luna');
  }

  async listModels() {
    if (!this.#server) return [];
    const models = await this.#models(this.#server);
    return models.flatMap(({ model, id, hidden }) => {
      const value = typeof model === 'string' ? model : id;
      return !hidden && typeof value === 'string' && value ? [value] : [];
    });
  }

  async thinkingLevels(model?: string) {
    if (!this.#server) return;
    const entry = await this.#catalogModel(this.#server, model);
    const efforts = entry?.supportedReasoningEfforts;
    if (!Array.isArray(efforts)) return;
    const levels = efforts
      .map((option: unknown) => asRecord(option).reasoningEffort)
      .filter((level): level is string => typeof level === 'string' && !!level);
    if (efforts.length && !levels.length) return;
    const rank = (level: string) => {
      const index = effortOrder.indexOf(level);
      return index === -1 ? effortOrder.length : index;
    };
    return [...new Set(levels)].sort((a, b) => rank(a) - rank(b));
  }

  describeSession(
    sessionId: string,
    settings?: Pick<AgentRequest, 'model' | 'serviceTier' | 'thinking'>,
  ): AgentSessionInfo | undefined {
    if (!this.#server) return;
    const context = this.#threadContexts
      .get(this.#server)
      ?.get(nativeSessionId(sessionId));
    if (!context) return;
    if (!settings) return { serviceTier: context.serviceTier };
    const sameModel = settings.model === context.requestedModel;
    return {
      model: sameModel ? context.model : undefined,
      effort:
        sameModel && settings.thinking === context.requestedThinking
          ? context.effort
          : undefined,
      serviceTier:
        settings.serviceTier === context.requestedServiceTier
          ? context.serviceTier
          : undefined,
    };
  }

  async start() {
    this.#lifecycle ??= new AbortController();
    await this.#connect();
  }

  async stop() {
    const connection = this.#connection;
    const inspection = this.#inspection;
    const server = this.#server;
    this.#lifecycle?.abort();
    this.#lifecycle = undefined;
    this.#connection = undefined;
    this.#quota = undefined;
    this.#server = undefined;
    this.#inspection = undefined;
    this.#restartAt = 0;
    this.#backoff = 250;
    const closed = server?.close();
    await Promise.allSettled([connection, closed, inspection]);
  }

  #connect() {
    if (this.#connection) return this.#connection;
    const lifecycle = this.#lifecycle;
    if (!lifecycle) throw new Error('Codex agent is detached');
    const connection = this.#open(lifecycle.signal);
    this.#connection = connection;
    const restart = (startedAt?: number) => {
      if (this.#connection !== connection || lifecycle.signal.aborted) return;
      this.#connection = undefined;
      this.#server = undefined;
      if (startedAt !== undefined && Date.now() - startedAt >= 30_000)
        this.#backoff = 250;
      this.#restartAt = Date.now() + this.#backoff;
      this.#backoff = Math.min(this.#backoff * 2, 10_000);
      // A failed reconnect schedules another attempt; record why it failed.
      void this.#connect().catch((error: unknown) => {
        if (!lifecycle.signal.aborted)
          this.#options.logError?.('codex.connect_failed', error);
      });
    };
    void connection.then(
      (server) => {
        const startedAt = Date.now();
        const stopped = () => {
          if (!lifecycle.signal.aborted)
            this.#options.logError?.(
              'codex.server_stopped',
              server.signal.reason,
            );
          restart(startedAt);
        };
        if (server.signal.aborted) stopped();
        else server.signal.addEventListener('abort', stopped, { once: true });
      },
      () => restart(),
    );
    return connection;
  }

  async #open(signal: AbortSignal) {
    const wait = this.#restartAt - Date.now();
    if (wait > 0) await delay(wait, undefined, { signal });
    signal.throwIfAborted();
    const { command = 'codex', codexHome, workspace } = this.#options;
    const auth =
      codexHome && workspace ? await codexAuthArgs(workspace, codexHome) : [];
    const env = codexEnvironment(codexHome, !!auth.length);
    this.#inspection ??= this.inspect(command, env, signal);
    const server = new AppServer(this.#deps.spawn, command, env, auth);
    this.#server = server;
    this.#quota = undefined;
    const stop = () => server.fail('Codex agent stopped');
    signal.addEventListener('abort', stop, { once: true });
    server.signal.addEventListener(
      'abort',
      () => signal.removeEventListener('abort', stop),
      { once: true },
    );
    // Route server requests centrally so inactive threads never leave a prompt hanging.
    const listeners = new Map<string, (frame: ServerFrame) => void>();
    this.#listeners.set(server, listeners);
    this.#threadContexts.set(server, new Map());
    server.on('frame', (frame) => {
      if (
        frame.method === 'account/rateLimits/updated' &&
        frame.id === undefined
      ) {
        this.#quota = mergeQuota(this.#quota, frame.params.rateLimits);
        return;
      }
      const { threadId } = frame.params;
      if (
        typeof threadId === 'string' &&
        frame.method === 'thread/tokenUsage/updated'
      ) {
        const { totalTokens } = lastUsage(frame.params);
        const window = contextWindow(
          asRecord(frame.params.tokenUsage).modelContextWindow,
        );
        if (typeof totalTokens === 'number' || window !== undefined)
          this.#updateThreadContext(server, threadId, {
            ...(typeof totalTokens === 'number' && { tokens: totalTokens }),
            ...(window !== undefined && { window }),
          });
      }
      const listener =
        typeof threadId === 'string' ? listeners.get(threadId) : undefined;
      if (listener) listener(frame);
      else if (frame.id !== undefined)
        void server
          .reject(frame.id)
          .catch((error: unknown) =>
            server.fail('Codex could not reject an unsupported request', error),
          );
    });
    try {
      await server.request(
        'initialize',
        {
          clientInfo: {
            name: 'tsugimori',
            title: 'Tsugimori',
            version: '0.0.0',
          },
          capabilities: { experimentalApi: true, requestAttestation: false },
        },
        15_000,
      );
      await server.notify('initialized');
      void server
        .request('account/rateLimits/read', {}, 5_000, { failOnTimeout: false })
        .then(({ rateLimits }) => {
          if (server.signal.aborted) return;
          // Notifications received while the initial read was pending are newer.
          this.#quota = mergeQuota(
            mergeQuota(undefined, rateLimits),
            this.#quota,
          );
        })
        .catch((error: unknown) => {
          if (!server.signal.aborted)
            this.#options.logError?.('codex.quota_read_failed', error);
        });
      return server;
    } catch (error) {
      await server.close();
      throw error;
    }
  }

  #updateThreadContext(
    server: AppServer,
    threadId: string,
    update: ThreadContext,
  ) {
    const contexts = this.#threadContexts.get(server)!;
    const previous = contexts.get(threadId);
    contexts.delete(threadId);
    contexts.set(threadId, { ...previous, ...update });
    if (contexts.size > 256) contexts.delete(contexts.keys().next().value!);
  }

  private async inspect(
    command: string,
    env: NodeJS.ProcessEnv,
    signal: AbortSignal,
  ) {
    const inspect =
      this.#deps.inspect ??
      (async (args: string[]) => {
        try {
          return (
            await execFileAsync(command, args, {
              env: { ...env, NO_COLOR: '1' },
              signal,
              timeout: 5000,
              maxBuffer: 8 * 1024 * 1024,
            })
          ).stdout;
        } catch {
          // Unavailable CLI inspection leaves the native safety net in place.
        }
      });
    const [support, windows] = await Promise.all([
      codexCompactionSupport(inspect),
      bundledContextWindows(inspect),
    ]);
    return { support, windows };
  }

  async #window(
    server: AppServer,
    windows: ReadonlyMap<string, number>,
    model: string | undefined,
    workdir: string,
    threadId?: string,
  ) {
    const previous = threadId
      ? this.#threadContexts.get(server)?.get(threadId)
      : undefined;
    const observed =
      !model || model === previous?.model ? previous?.window : undefined;
    if (model) return windows.get(model) ?? observed;
    if (observed !== undefined) return observed;
    if (!windows.size) return;

    const config = await this.#readConfig(server, workdir);
    if (config) {
      const configured = contextWindow(config.model_context_window);
      if (configured !== undefined) return configured;
      if (typeof config.model === 'string') return windows.get(config.model);
    }
    const entry = await this.#catalogModel(server);
    const name = entry?.model ?? entry?.id;
    if (typeof name === 'string') return windows.get(name);
  }

  async #readConfig(server: AppServer, workdir: string) {
    try {
      const result = await server.request('config/read', {
        cwd: workdir,
        includeLayers: false,
      });
      return asRecord(result.config);
    } catch (error) {
      if (!(error instanceof RpcError)) throw error;
      return undefined;
    }
  }

  #models(server: AppServer, allowUnavailable = false) {
    let catalog = this.#modelCatalogs.get(server);
    if (!catalog) {
      catalog = this.#loadModels(server).catch((error: unknown) => {
        this.#modelCatalogs.delete(server);
        throw error;
      });
      this.#modelCatalogs.set(server, catalog);
    }
    return allowUnavailable
      ? catalog.catch((error: unknown) => {
          if (!(error instanceof RpcError)) throw error;
          return [];
        })
      : catalog;
  }

  async #catalogModel(server: AppServer, model?: string) {
    return (await this.#models(server, true)).find((entry) =>
      model === undefined || model === 'default'
        ? entry.isDefault === true
        : entry.model === model || entry.id === model,
    );
  }

  async #loadModels(server: AppServer) {
    const models: ReturnType<typeof asRecord>[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
      const { data, nextCursor } = await server.request(
        'model/list',
        { cursor, includeHidden: true },
        30_000,
        { failOnTimeout: false },
      );
      if (Array.isArray(data)) models.push(...data.map(asRecord));
      cursor =
        typeof nextCursor === 'string' && nextCursor ? nextCursor : undefined;
      if (cursor) {
        if (seen.has(cursor))
          throw new Error('Codex repeated a model catalog cursor');
        seen.add(cursor);
      }
    } while (cursor);
    return models;
  }

  async #turnSettings(
    server: AppServer,
    request: Pick<
      AgentRequest,
      'model' | 'serviceTier' | 'thinking' | 'workdir'
    >,
    resumeSessionId?: string,
  ) {
    let model = request.model === 'default' ? undefined : request.model;
    let effort = request.thinking;
    let serviceTier: string | null | undefined = request.serviceTier;
    if (resumeSessionId) {
      const previous = this.#threadContexts.get(server)?.get(resumeSessionId);
      const modelChanged = previous?.requestedModel !== request.model;
      const restoreModel = model === undefined && modelChanged;
      const restoreEffort =
        effort === undefined &&
        (modelChanged || previous?.requestedThinking !== undefined);
      const restoreTier =
        serviceTier === undefined &&
        (!previous || previous.requestedServiceTier !== undefined);
      if (!restoreModel && !restoreEffort && !restoreTier)
        return { model, effort, serviceTier };
      // Omitted turn settings inherit the thread's previous overrides. Resolve the
      // native defaults explicitly when resuming a thread with cleared settings.
      const config = await this.#readConfig(server, request.workdir);
      if (restoreModel && typeof config?.model === 'string')
        model = config.model;
      if (restoreEffort && typeof config?.model_reasoning_effort === 'string')
        effort = config.model_reasoning_effort;
      if (
        restoreTier &&
        (typeof config?.service_tier === 'string' ||
          config?.service_tier === null)
      )
        serviceTier = config.service_tier;
      if (
        (restoreModel && model === undefined) ||
        (restoreEffort && effort === undefined)
      ) {
        const lookupModel =
          model ?? (modelChanged ? undefined : previous?.model);
        const entry = await this.#catalogModel(server, lookupModel);
        const name = entry?.model ?? entry?.id;
        if (restoreModel && typeof name === 'string') model ??= name;
        if (restoreEffort && typeof entry?.defaultReasoningEffort === 'string')
          effort ??= entry.defaultReasoningEffort;
      }
    }
    return { model, effort, serviceTier };
  }

  readonly #listeners = new WeakMap<
    AppServer,
    Map<string, (frame: ServerFrame) => void>
  >();
  readonly #ephemeralThreads = new WeakMap<
    AbortSignal,
    Map<string, AppServer>
  >();

  acceptsSession(
    id: string,
    tools: readonly AgentTool[],
    web?: AgentWebPolicy,
  ) {
    return (
      id ===
      sessionPrefix(describeTools(tools), searchMode({ web })) +
        nativeSessionId(id)
    );
  }

  async #thread(
    request: Pick<
      AgentRequest,
      | 'ephemeral'
      | 'forkSessionId'
      | 'model'
      | 'purpose'
      | 'sandbox'
      | 'serviceTier'
      | 'signal'
      | 'thinking'
      | 'workdir'
    >,
    resumeSessionId?: string,
    dynamicTools?: ReturnType<typeof describeTools>,
    webSearch?: ReturnType<typeof searchMode>,
    ephemeralServer?: AppServer,
  ) {
    request.signal.throwIfAborted();
    if (!this.#lifecycle) await this.start();
    const server = await this.#connect();
    const signal = AbortSignal.any([request.signal, server.signal]);
    signal.throwIfAborted();
    const reuseEphemeral =
      request.ephemeral &&
      server === ephemeralServer &&
      resumeSessionId !== undefined;
    if (request.ephemeral && !reuseEphemeral) resumeSessionId = undefined;
    const { workdir } = request;
    const forkThreadId = request.forkSessionId
      ? nativeSessionId(request.forkSessionId)
      : undefined;
    const baseThreadId = forkThreadId ?? resumeSessionId;
    const { model, effort, serviceTier } = await this.#turnSettings(
      server,
      request,
      baseThreadId,
    );
    const summarize = request.purpose !== undefined;
    const scope = request.sandbox;
    const { support, windows } = await this.#inspection!;
    const window = isOneShotPurpose(request.purpose)
      ? undefined
      : await this.#window(server, windows, model, workdir, baseThreadId);
    signal.throwIfAborted();
    const compaction = codexCompactionConfig(
      support,
      this.#options.asyncCompaction !== false,
      this.#options.compactAt ?? defaultCompactAt,
      window,
    );
    // Scoped turns use the gateway's execution sandbox. Unscoped turns use
    // Codex's named profile to protect chat files.
    const workspaceWrite = !scope && !summarize;
    const threadOptions = {
      cwd: workdir,
      model,
      serviceTier,
      approvalPolicy: 'never',
      approvalsReviewer,
      runtimeWorkspaceRoots: [workdir],
      ...(workspaceWrite
        ? { permissions: chatPermissions }
        : { sandbox: 'read-only' }),
      config: {
        ...(webSearch && { web_search: webSearch }),
        model_reasoning_effort: effort,
        ...compaction.config,
        features: {
          ...compaction.config.features,
          sleep_tool: false,
          // Scoped turns have no Codex environment; hide the native shell so
          // the model runs commands through exec.run.
          ...(scope && { shell_tool: false, unified_exec: false }),
        },
        ...(scope && { project_doc_max_bytes: 0 }),
        ...(workspaceWrite && chatPermissionConfig(this.#options.workspace)),
        shell_environment_policy: {
          inherit: scope ? 'none' : 'core',
          set: scope
            ? { PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8' }
            : undefined,
          ignore_default_excludes: false,
        },
      },
    };
    // The app-server already owns this memory-only thread on this connection.
    const result = reuseEphemeral
      ? {}
      : forkThreadId
        ? await server.request('thread/fork', {
            ...threadOptions,
            threadId: forkThreadId,
            ephemeral: request.ephemeral,
            excludeTurns: true,
          })
        : resumeSessionId
          ? await server.request('thread/resume', {
              ...threadOptions,
              ...(scope && { environments: [] }),
              threadId: resumeSessionId,
              excludeTurns: true,
            })
          : await server.request('thread/start', {
              ...threadOptions,
              ...(scope && { environments: [] }),
              ephemeral: request.ephemeral || summarize || undefined,
              dynamicTools: dynamicTools?.length ? dynamicTools : undefined,
            });
    const threadId = reuseEphemeral
      ? resumeSessionId
      : asRecord(result.thread).id;
    if (
      typeof threadId !== 'string' ||
      threadId === forkThreadId ||
      (resumeSessionId && threadId !== resumeSessionId)
    )
      throw new Error('Codex returned an invalid thread ID');
    if (
      workspaceWrite &&
      !reuseEphemeral &&
      asRecord(result.activePermissionProfile).id !== chatPermissions
    )
      throw new Error('Codex did not activate the chat permission profile');
    if (!request.ephemeral) signal.throwIfAborted();
    const reportedTier = result.serviceTier;
    const resolvedModel =
      typeof result.model === 'string' ? result.model : model;
    const resolvedEffort =
      typeof result.reasoningEffort === 'string'
        ? result.reasoningEffort
        : effort;
    this.#updateThreadContext(server, threadId, {
      model: resolvedModel,
      effort: resolvedEffort,
      requestedModel: request.model,
      requestedServiceTier: request.serviceTier,
      requestedThinking: request.thinking,
      serviceTier:
        serviceTier !== undefined
          ? serviceTier
          : typeof reportedTier === 'string' || reportedTier === null
            ? reportedTier
            : undefined,
      window,
    });
    return {
      server,
      signal,
      threadId,
      model,
      effort,
      serviceTier,
      resolvedModel,
      resolvedEffort,
      resumed: resumeSessionId !== undefined,
      summarize,
      compaction,
      window,
    };
  }

  async compact(request: AgentCompactRequest): Promise<AgentCompactResult> {
    const nativeId = nativeSessionId(request.sessionId);
    const webSearch = request.sessionId.startsWith('web:disabled:')
      ? 'disabled'
      : request.sessionId.startsWith('web:cached:')
        ? 'cached'
        : undefined;
    const { server, signal, threadId } = await this.#thread(
      request,
      nativeId,
      undefined,
      webSearch,
    );
    const listeners = this.#listeners.get(server)!;
    if (listeners.has(threadId))
      throw new Error('Codex thread already has an active turn');

    const compactions = new TurnCompactions(
      this.#threadContexts.get(server)?.get(threadId)?.tokens,
    );
    const frames = new TurnFrames();
    listeners.set(threadId, frames.push);
    let started = false;
    let complete = false;
    let turnId: string | undefined;
    let result: AgentCompactResult = { status: 'skipped' };
    try {
      signal.throwIfAborted();
      try {
        await server.request('thread/compact/start', { threadId });
        started = true;
      } catch (error) {
        if (error instanceof RpcError && error.code === -32601)
          return { status: 'unsupported' };
        throw error;
      }
      for (;;) {
        const frame = await frames.next(signal);
        if (frame.id !== undefined) {
          await server.reject(frame.id);
          continue;
        }
        const turn = asRecord(frame.params.turn);
        if (frame.method === 'turn/started' && typeof turn.id === 'string')
          turnId ??= turn.id;
        if (frame.method === 'turn/completed' && turnId && turn.id === turnId) {
          complete = true;
          if (turn.status !== 'completed')
            throw new Error('Codex compaction turn failed', {
              cause: turn.error,
            });
          return result;
        }
        if (turnId && frame.params.turnId === turnId) {
          const details = compactions.observe(frame);
          if (details) result = { ...details, status: 'compacted' };
        }
      }
    } finally {
      listeners.delete(threadId);
      if (started && !complete && !server.signal.aborted) {
        if (turnId) {
          await server
            .request('turn/interrupt', { threadId, turnId }, 5_000)
            .catch((error: unknown) =>
              server.fail('Codex could not interrupt compaction', error),
            );
        } else
          server.fail('Codex compaction stopped before receiving a turn ID');
      }
    }
  }

  async *run(request: AgentRequest, io: AgentIO): AsyncIterable<AgentEvent> {
    try {
      yield* this.#runTurn(request, io);
    } catch (error) {
      if (error instanceof RpcError) throw codexRpcFailure(error);
      throw error;
    }
  }

  async *#runTurn(
    request: AgentRequest,
    io: AgentIO,
  ): AsyncIterable<AgentEvent> {
    const { workdir, sandbox: scope } = request;
    const web = agentWebPolicy(request);
    const tools = web.fetch
      ? request.tools
      : request.tools.filter(({ webReader }) => !webReader);
    const mode = searchMode(request);
    const dynamicTools = describeTools(tools);
    const stamp = sessionPrefix(dynamicTools, mode);
    const matches = (id: string) => id === stamp + nativeSessionId(id);
    if (request.forkSessionId && !matches(request.forkSessionId))
      throw new Error(
        'Codex cannot fork a session with a different tool configuration',
      );
    const resumeSessionId =
      !request.forkSessionId &&
      request.resumeSessionId &&
      matches(request.resumeSessionId)
        ? request.resumeSessionId.slice(stamp.length)
        : undefined;
    const sessionSignal = request.ephemeral ? io.sessionSignal : undefined;
    const ephemeralThreads = sessionSignal
      ? (this.#ephemeralThreads.get(sessionSignal) ??
        new Map<string, AppServer>())
      : undefined;
    const {
      server,
      signal,
      threadId,
      model,
      effort,
      serviceTier,
      resolvedModel,
      resolvedEffort,
      resumed,
      summarize,
      compaction,
      window,
    } = await this.#thread(
      request,
      resumeSessionId,
      dynamicTools,
      mode,
      resumeSessionId ? ephemeralThreads?.get(resumeSessionId) : undefined,
    );
    const listeners = this.#listeners.get(server)!;
    if (listeners.has(threadId))
      throw new Error('Codex thread already has an active turn');
    if (
      sessionSignal &&
      ephemeralThreads &&
      ephemeralThreads.get(threadId) !== server
    ) {
      this.#ephemeralThreads.set(sessionSignal, ephemeralThreads);
      ephemeralThreads.set(threadId, server);
      const unload = () => {
        ephemeralThreads.delete(threadId);
        void this.#unloadEphemeral(server, threadId);
      };
      if (sessionSignal.aborted) unload();
      else sessionSignal.addEventListener('abort', unload, { once: true });
    }

    const frames = new TurnFrames();
    const output = new TurnOutput(
      new Set(tools.map(({ name }) => toolWireName(name))),
      isOneShotPurpose(request.purpose),
    );
    const compactions = new TurnCompactions(
      this.#threadContexts.get(server)?.get(threadId)?.tokens,
    );
    let turnId: string | undefined;
    let complete = false;
    const gate = new SupplementGate(signal, io.contextFinished);
    const earlyFrames: ServerFrame[] = [];
    listeners.set(threadId, (frame) => {
      // Observe frames at receipt, even while the event iterator is paused.
      if (
        frame.method === 'item/completed' &&
        (!turnId || frame.params.turnId === turnId)
      ) {
        const item = asRecord(frame.params.item);
        const tool = output.nativeTool(item);
        if (tool && item.status !== 'declined') io.reportToolActivity?.(tool);
      }
      // Codex runs the command without waiting, so this lags the read slightly.
      if (!turnId || frame.params.turnId === turnId)
        for (const path of commandReads(frame, workdir))
          void io.reportFileRead?.(path);
      if (turnId) observeSupplementFrame(gate, turnId, frame);
      else earlyFrames.push(frame);
      frames.push(frame);
    });
    let steer: Promise<void> | undefined;
    let interruption: Promise<unknown> | undefined;
    const interrupt = () => {
      if (turnId && !complete && !server.signal.aborted) {
        interruption ??= server
          .request('turn/interrupt', { threadId, turnId }, 5_000)
          .catch((error: unknown) =>
            server.fail('Codex could not interrupt an active turn', error),
          );
      }
    };
    request.signal.addEventListener('abort', interrupt, { once: true });
    try {
      signal.throwIfAborted();
      const started = await server.request('turn/start', {
        threadId,
        cwd: workdir,
        model,
        effort,
        serviceTier,
        approvalPolicy: 'never',
        approvalsReviewer,
        runtimeWorkspaceRoots: [workdir],
        ...(scope && { environments: [] }),
        ...(scope || summarize
          ? { sandboxPolicy: { type: 'readOnly', networkAccess: false } }
          : { permissions: chatPermissions }),
        input: [
          {
            type: 'text',
            text: renderContext(
              request.context,
              resumed || Boolean(request.forkSessionId),
            ),
            text_elements: [],
          },
          ...(request.images ?? []).flatMap(({ data, mime, source }) => [
            ...(source
              ? [
                  {
                    type: 'text',
                    text: JSON.stringify(source),
                    text_elements: [],
                  },
                ]
              : []),
            { type: 'image', url: `data:${mime};base64,${data}` },
          ]),
        ],
      });
      const id = asRecord(started.turn).id;
      if (typeof id !== 'string')
        throw new Error('Codex returned an invalid turn ID');
      turnId = id;
      signal.throwIfAborted();
      for (const frame of earlyFrames) observeSupplementFrame(gate, id, frame);
      earlyFrames.length = 0;
      if (io.contextSupplements && !gate.signal.aborted) {
        const steerSignal = gate.signal;
        const batches = io.contextSupplements(steerSignal);
        steer = (async () => {
          for await (const batch of batches) {
            while (!gate.open && !steerSignal.aborted) await gate.toolStarted;
            if (steerSignal.aborted) break;
            const current = batch.refresh ? batch.refresh() : batch;
            if (!current) break;
            await server.request(
              'turn/steer',
              {
                threadId,
                expectedTurnId: id,
                input: [
                  {
                    type: 'text',
                    text: renderTurnContext(current.blocks, () => true),
                    text_elements: [],
                  },
                ],
              },
              5_000,
              { failOnTimeout: false },
            );
            current.delivered();
          }
        })().catch((error: unknown) => {
          // The app server may finish before the RPC reaches the turn.
          if (!steerSignal.aborted)
            this.#options.logError?.('codex.steer_failed', error);
        });
      }
      yield { type: 'sessionId', sessionId: stamp + threadId };
      const turn = asRecord(started.turn);
      let activeModel =
        typeof turn.model === 'string'
          ? turn.model
          : typeof started.model === 'string'
            ? started.model
            : resolvedModel;
      const activeEffort =
        typeof turn.reasoningEffort === 'string'
          ? turn.reasoningEffort
          : typeof started.reasoningEffort === 'string'
            ? started.reasoningEffort
            : resolvedEffort;
      signal.throwIfAborted();
      if (activeModel)
        yield { type: 'model', model: activeModel, reasoning: activeEffort };
      for (;;) {
        const frame = await frames.next(signal);
        if (frame.method === 'turn/completed') {
          const turn = asRecord(frame.params.turn);
          if (turn.id !== turnId) continue;
          complete = true;
          gate.stop();
          await steer;
          if (turn.status !== 'completed') throw codexTurnFailure(turn);
          const final = output.final(turn);
          if (final) yield { type: 'text.final', text: final };
          return;
        }
        if (frame.id !== undefined) {
          if (
            frame.method === 'item/tool/call' &&
            frame.params.turnId === turnId
          ) {
            const name = frame.params.tool;
            const tool = tools.find((tool) => toolWireName(tool.name) === name);
            let text: string;
            let images: { imageUrl: string; type: 'inputImage' }[] = [];
            let success = false;
            try {
              if (!tool) throw new Error('Tool is unavailable');
              const result = splitToolResult(
                await tool.run(
                  frame.params.arguments,
                  undefined,
                  typeof frame.params.callId === 'string'
                    ? frame.params.callId
                    : undefined,
                ),
              );
              const modelInfo = result.images.length
                ? await this.#catalogModel(server, activeModel).catch(() => {
                    signal.throwIfAborted();
                  })
                : undefined;
              const modalities = modelInfo?.inputModalities;
              const omitImages =
                Array.isArray(modalities) && !modalities.includes('image');
              text = toolResultText(result.result, omitImages);
              if (!omitImages)
                images = result.images.map(({ data, mime }) => ({
                  type: 'inputImage',
                  imageUrl: `data:${mime};base64,${data}`,
                }));
              success = true;
            } catch (error) {
              text =
                error instanceof ToolFailure
                  ? error.message
                  : 'The framework rejected or could not complete this tool call.';
            }
            gate.finishTool(`rpc:${frame.id}`);
            if (typeof frame.params.callId === 'string')
              gate.finishTool(`item:${frame.params.callId}`);
            output.toolResult();
            await server.answer(frame.id, {
              success,
              contentItems: [{ type: 'inputText', text }, ...images],
            });
            continue;
          }
          const approval =
            frame.params.turnId === turnId && output.approval(frame, workdir);
          if (!approval) {
            await server.reject(frame.id);
            continue;
          }
          if (!server.signal.aborted) await declineApproval(server, frame);
          if (typeof frame.params.itemId === 'string')
            io.reportToolDenial?.(frame.params.itemId);
          yield { type: 'approval.requested', request: approval };
        } else if (frame.params.turnId === turnId) {
          if (
            frame.method === 'model/rerouted' &&
            typeof frame.params.toModel === 'string'
          )
            activeModel = frame.params.toModel;
          const details = compactions.observe(frame);
          if (details) {
            // Item notifications carry no trigger. Codex also bounds the native limit
            // at 90% of the model window, even when the configured limit is higher.
            const nativeLimit = Math.min(
              compaction.config.model_auto_compact_token_limit,
              (window ?? Infinity) * 0.9,
              this.#threadContexts.get(server)?.get(threadId)?.window ??
                Infinity,
            );
            const trigger =
              compaction.mode === 'async' &&
              (details.tokensBefore ?? Infinity) < nativeLimit
                ? 'async'
                : compaction.mode === 'post-turn' && output.hasFinalMessage
                  ? 'post-turn'
                  : 'native';
            yield { ...details, trigger, type: 'compaction' };
          }
          yield* output.events(
            frame,
            this.#threadContexts.get(server)?.get(threadId)?.window ?? window,
          );
        }
      }
    } finally {
      gate.stop();
      request.signal.removeEventListener('abort', interrupt);
      interrupt();
      listeners.delete(threadId);
      await interruption;
      await steer;
      if (!sessionSignal && request.ephemeral)
        await this.#unloadEphemeral(server, threadId);
    }
  }

  async #unloadEphemeral(server: AppServer, threadId: string) {
    if (!server.signal.aborted) {
      try {
        await server.request('thread/unsubscribe', { threadId }, 5_000, {
          failOnTimeout: false,
        });
      } catch (error) {
        if (!(error instanceof RpcError && error.code === -32601))
          this.#options.logError?.('codex.thread_unload_failed', error);
      }
    }
    this.#threadContexts.get(server)?.delete(threadId);
  }
}

function describeTools(tools: readonly AgentTool[]) {
  const specs = tools.map((tool) => ({
    type: 'function',
    name: toolWireName(tool.name),
    description: tool.returnsImages
      ? `${tool.description}\nIn an exec script, the result is a string with the JSON text followed by one \`data:image/\` line per image, so pass each complete line to \`image(...)\` without truncating it.`
      : tool.description,
    inputSchema: tool.schema,
  }));
  if (new Set(specs.map(({ name }) => name)).size !== specs.length)
    throw new Error('Conflicting Codex tool names');
  return specs;
}

function searchMode(
  request: Pick<AgentRequest, 'purpose' | 'toolsDisabled' | 'web'>,
) {
  if (!agentWebPolicy(request).search) return 'disabled';
  if (request.web) return 'cached';
}

function sessionPrefix(
  tools: ReturnType<typeof describeTools>,
  mode: ReturnType<typeof searchMode>,
) {
  // A warm resume can keep the loaded thread's config. A policy change
  // needs a fresh thread with the gateway's rebuilt conversation context.
  const web = mode ? `web:${mode}:` : '';
  const dynamic = tools.length
    ? `tools:${createHash('sha256').update(JSON.stringify(tools)).digest('hex')}:`
    : '';
  return web + dynamic;
}

function nativeSessionId(sessionId: string) {
  return sessionId.replace(
    /^(?:web:(?:cached|disabled):)?(?:tools:[a-f0-9]{64}:)?/,
    '',
  );
}

export default definePlugin({
  name: 'agent-codex',
  agents: {
    codex: Object.assign(
      (
        config: AgentInstanceConfig,
        { logError, workspace }: PluginFactoryContext,
      ) =>
        new CodexAgent({}, config.id, {
          ...codexLocation(config, workspace),
          logError,
          workspace,
          asyncCompaction: config.options?.asyncCompaction !== false,
          compactAt: config.compactAt,
          images: imageLimits(defaultImageLimits, config.options),
        }),
      { implementation },
    ),
  },
  checks: codexChecks,
  credentialNames: () => [],
  managedRuntimePaths: (workspace, entry) => {
    const version = pinnedVersion(entry);
    return version ? [packageDirectory(workspace, version)] : [];
  },
  install: installCodex,
  supportsStagedInstall: true,
  setupSteps: codexSetup,
});
