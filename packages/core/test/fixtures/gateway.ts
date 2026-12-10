import type { Config } from '@tsugimori/config';
import type {
  AdapterContext,
  AgentConnector,
  ApprovalFeedback,
  ImageLimits,
  InboundMessage,
  OutboundMessage,
  PlatformAdapter,
  PlatformCapabilities,
  PlatformFactory,
  PluginDefinition,
  SetupDependencies,
  StatusReaction,
} from '@tsugimori/plugin-sdk';
import type { TestContext } from 'node:test';

import { namedCredentialStore } from '@tsugimori/plugin-sdk';
import { SqliteStore } from '@tsugimori/storage-sqlite';
import { Tracer } from '@tsugimori/trace';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay, setImmediate } from 'node:timers/promises';

import type { Logger } from '../../src/index.ts';
import type { GitRunner } from '../../src/projects.ts';
import type { WebImageNetwork } from '../../src/web-image.ts';

import { Gateway, PluginRegistry } from '../../src/index.ts';

export const adapterId = 'fake-main';
export const chat = { adapterId, chatId: 'room' };

export function inbound(
  messageId: string,
  text: string,
  overrides: Partial<InboundMessage> = {},
): InboundMessage {
  return {
    type: 'message',
    chatId: chat.chatId,
    chatKind: 'dm',
    messageId,
    text,
    userId: 'owner',
    ...overrides,
  };
}

export function createPlatform(
  messagePrefix = 'bot',
  react?: true | PlatformAdapter['setStatusReaction'],
  outboundPush?: PlatformCapabilities['outboundPush'],
) {
  let context: AdapterContext | undefined;
  let starts = 0;
  const sent: (OutboundMessage & { messageId: string })[] = [];
  const feedback: ApprovalFeedback[] = [];
  const reactions: {
    chatId: string;
    messageId: string;
    status: StatusReaction;
  }[] = [];
  const platform: PlatformAdapter = {
    id: adapterId,
    kind: 'fake',
    capabilities: {
      deleteEvents: true,
      inlineButtons: true,
      outboundPush,
      outboundRate: { minIntervalMs: 0 },
    },
    start(ctx) {
      context = ctx;
      starts++;
      return Promise.resolve();
    },
    stop() {
      context = undefined;
      return Promise.resolve();
    },
    send(message) {
      const messageId = `${messagePrefix}-${sent.length + 1}`;
      sent.push({ ...message, messageId });
      return Promise.resolve({ messageId, raw: { delivered: true } });
    },
    respondToApproval(response) {
      feedback.push(response);
      return Promise.resolve();
    },
  };
  if (react)
    platform.setStatusReaction = async (message, status, signal) => {
      reactions.push({ ...message, status });
      if (typeof react === 'function') await react(message, status, signal);
    };
  return {
    platform,
    sent,
    feedback,
    reactions,
    get starts() {
      return starts;
    },
    get signal() {
      return context?.signal;
    },
    async emit(event: Parameters<AdapterContext['emit']>[0]) {
      assert.ok(context, 'adapter attached');
      await context.emit(event);
    },
    getUser(userId: string) {
      return context?.getUser?.(userId);
    },
    recentChats(sinceMs: number, limit: number) {
      return context?.recentChats?.(sinceMs, limit);
    },
  };
}

/** A classifier answer that starts every message as its own task. */
export async function* parallelClassifier(): ReturnType<AgentConnector['run']> {
  yield { type: 'text.final', text: '{"decision":"parallel","task":null}' };
}

/** The default summary of a stopped attempt in tests. */
export const testRerunSummary = '- Ran the lookup tool.';

async function* fixedRerunSummary(): ReturnType<AgentConnector['run']> {
  yield { type: 'text.final', text: testRerunSummary };
}

let migratedSnapshot: Uint8Array | undefined;

/**
 * Opens a store that starts from a database migrated once per process, which
 * is much faster than migrating a new database for every test.
 */
export async function migratedStore(path = ':memory:') {
  if (!migratedSnapshot) {
    const template = new SqliteStore(':memory:');
    migratedSnapshot = template.snapshot();
    template.close();
  }
  const snapshot = migratedSnapshot;
  if (path === ':memory:') return new SqliteStore(path, { snapshot });
  await writeFile(path, snapshot, { mode: 0o600 });
  return new SqliteStore(path);
}

export async function fixture(
  t: TestContext,
  run: AgentConnector['run'],
  enableAgent = true,
  options: {
    acceptsSupplements?: boolean;
    agentKind?: string;
    agentOptions?: Config['agents'][number]['options'];
    agentSettings?(id: string): AgentConnector['settings'];
    approvals?: Config['approvals'];
    /** How long a turn waits for an approval before it goes on with the approval pending. */
    approvalWaitMs?: number;
    beforeStart?(store: SqliteStore): void;
    /** Answers task classifier requests; by default every message runs in parallel. */
    classifier?: AgentConnector['run'];
    classifierTimeoutMs?: number;
    compact?: AgentConnector['compact'];
    context?: Config['context'];
    credentials?: Record<string, string>;
    describeDefaults?: AgentConnector['describeDefaults'];
    describeQuota?: AgentConnector['describeQuota'];
    describeSession?: AgentConnector['describeSession'];
    downloadAttachment?: PlatformAdapter['downloadAttachment'];
    durable?: boolean;
    economyModel?: AgentConnector['economyModel'];
    exec?: Config['exec'];
    git?: GitRunner;
    imageLimits?: ImageLimits;
    ingress?: Config['ingress'];
    isolatedRuntime?: boolean;
    listModels?: AgentConnector['listModels'];
    locale?: 'en' | 'zh-TW';
    loginExpiry?: AgentConnector['loginExpiry'];
    now?: () => number;
    onScopedTool?: (args: unknown, userId: string) => void;
    outboundPush?: PlatformCapabilities['outboundPush'];
    /** The configured owner of the fake platform kind, `owner` by default. */
    owner?: string | string[];
    /** Static declarations on the fake platform factory, such as serviceUserIds. */
    platformDeclarations?: Partial<
      Pick<
        PlatformFactory,
        | 'label'
        | 'mentionSyntax'
        | 'requires'
        | 'richMessages'
        | 'serviceUserIds'
        | 'userIdPattern'
      >
    >;
    platformKind?: string;
    pluginOptions?: Config['plugins'];
    plugins?: PluginDefinition[];
    presence?: {
      capability?: PlatformCapabilities['presence'];
      set: NonNullable<PlatformAdapter['setPresence']>;
    };
    preview?: Config['preview'];
    reactions?: true | PlatformAdapter['setStatusReaction'];
    readCliAdditions?: AgentConnector['readCliAdditions'];
    /** Answers the summary of a stopped attempt before its task reruns. */
    rerunSummary?: AgentConnector['run'];
    reviewerModel?: AgentConnector['reviewerModel'];
    /** Timers of a turn's status; by default they never fire. */
    schedule?: (ms: number, run: () => void) => () => void;
    setup?: SetupDependencies;
    /** How long a source edit settles before its task reruns. */
    sourceEditDelayMs?: number;
    stickers?: Config['stickers'];
    supportsResumeAt?: boolean;
    supportsSessionFork?: boolean;
    tasks?: Config['tasks'];
    thinkingLevels?: AgentConnector['thinkingLevels'];
    /** A launcher connection, such as one from `fakeLauncher`. */
    updates?: ConstructorParameters<typeof Gateway>[0]['updates'];
    web?: Config['web'];
    webImageNetwork?: WebImageNetwork;
  } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), 'tsugimori-gateway-'));
  const workspace = options.isolatedRuntime ? join(directory, 'ws') : directory;
  if (options.isolatedRuntime) await mkdir(workspace);
  const path = join(workspace, 'tsugimori.json');
  const dbPath = options.durable ? join(workspace, 'gateway.db') : ':memory:';
  const store = await migratedStore(dbPath);
  const trace = new Tracer(store, { ringSize: 500 });
  const platform = createPlatform(
    undefined,
    options.reactions,
    options.outboundPush,
  );
  platform.platform.downloadAttachment = options.downloadAttachment;
  if (options.presence) {
    platform.platform.capabilities.presence = options.presence.capability;
    platform.platform.setPresence = options.presence.set;
  }
  const platformKind = options.platformKind ?? 'fake';
  const agentKind = options.agentKind ?? 'fake';
  // Platform IDs start with their kind.
  const platformId = `${platformKind}-main`;
  platform.platform.kind = platformKind;
  platform.platform.id = platformId;
  let agentStarts = 0;
  let agentStops = 0;
  const registry = new PluginRegistry([
    ...(options.plugins ?? []),
    {
      name: 'test',
      adapters: {
        [platformKind]: Object.assign(
          () => platform.platform,
          options.platformDeclarations,
        ),
      },
      agents: {
        [agentKind]: ({ id }) => ({
          acceptsSupplements: options.acceptsSupplements,
          id,
          kind: agentKind,
          loop: 'external',
          imageLimits: options.imageLimits,
          compact: options.compact,
          describeDefaults: options.describeDefaults,
          describeQuota: options.describeQuota,
          describeSession: options.describeSession,
          economyModel: options.economyModel,
          listModels: options.listModels,
          loginExpiry: options.loginExpiry,
          readCliAdditions: options.readCliAdditions,
          reviewerModel: options.reviewerModel,
          run: (request, io) =>
            request.purpose === 'task-classifier'
              ? (options.classifier ?? parallelClassifier)(request, io)
              : request.purpose === 'rerun-summary'
                ? (options.rerunSummary ?? fixedRerunSummary)(request, io)
                : run(request, io),
          supportsResumeAt: options.supportsResumeAt,
          supportsSessionFork: options.supportsSessionFork,
          settings: options.agentSettings?.(id),
          thinkingLevels: options.thinkingLevels,
          start() {
            agentStarts++;
            return Promise.resolve();
          },
          stop() {
            agentStops++;
            return Promise.resolve();
          },
        }),
      },
      tools: [
        {
          name: 'scoped_tool',
          description: 'A permission-gated test operation',
          schema: {
            type: 'object',
            required: ['id'],
            properties: { id: { type: 'string' } },
          },
          permission: {
            action: 'test.use',
            describe: () => '🔔 Sample text\n你好😀',
            resource: (args) => {
              assert.ok(
                args &&
                  typeof args === 'object' &&
                  'id' in args &&
                  typeof args.id === 'string',
              );
              return { type: 'project', id: args.id };
            },
          },
          run(args, task) {
            options.onScopedTool?.(args, task.principal.userId);
            return Promise.resolve(task.principal.userId);
          },
        },
      ],
    },
  ]);
  const logs: Parameters<Logger>[0][] = [];
  const gateway = new Gateway({
    approvalWaitMs: options.approvalWaitMs,
    classifierTimeoutMs: options.classifierTimeoutMs,
    git: options.git,
    now: options.now,
    schedule: options.schedule ?? (() => () => {}),
    store,
    workspace,
    registry,
    trace,
    setup: options.setup,
    sourceEditDelayMs: options.sourceEditDelayMs,
    updates: options.updates,
    webImageNetwork: options.webImageNetwork,
    log: (entry) => logs.push(entry),
  });
  const { context: contextSettings, owner = 'owner' } = options;
  const {
    approvals,
    locale,
    ingress,
    preview,
    pluginOptions,
    web: fixtureWeb,
    agentOptions,
    stickers: stickerSettings,
    tasks: taskSettings,
  } = options;
  const exec =
    options.exec ??
    (options.plugins?.some((plugin) => plugin.execBackends?.length)
      ? {}
      : undefined);
  function configure(
    enabled: boolean,
    options: {
      agents?: Config['agents'];
      compactAt?: number;
      context?: Config['context'];
      exec?: Config['exec'];
      model?: string;
      owner?: string | string[];
      platform?: boolean;
      plugins?: Config['plugins'];
    } = {},
  ) {
    return writeFile(
      path,
      JSON.stringify({
        owner: { [platformKind]: options.owner ?? owner },
        platforms:
          options.platform === false
            ? []
            : [
                {
                  id: platformId,
                  kind: platformKind,
                  ...(platformKind === 'telegram' && {
                    tokenEnv: 'FIXTURE_TELEGRAM_TOKEN',
                  }),
                },
              ],
        agents: enabled
          ? (options.agents ?? [
              {
                id: 'test',
                kind: agentKind,
                model: options.model ?? 'first',
                compactAt: options.compactAt,
                options: agentOptions,
              },
            ])
          : [],
        defaultAgent: 'test',
        approvals,
        context: options.context ?? contextSettings,
        exec: options.exec ?? exec,
        ingress,
        preview,
        locale,
        notifications: { startup: false },
        plugins: options.plugins ?? pluginOptions,
        web: fixtureWeb,
        stickers: stickerSettings,
        tasks: taskSettings,
      }),
    );
  }

  const reloads = () =>
    logs.filter(({ event }) => event === 'config.reloaded').length;
  /**
   * Writes the config like `configure` and waits for the reload this write
   * causes. The config watcher also reloads once at startup and logs
   * `config.reloaded`, so wait for that run first and count only later reloads.
   */
  async function reconfigure(...args: Parameters<typeof configure>) {
    await until(t, () => reloads() > 0);
    const loaded = reloads();
    await configure(...args);
    await until(t, () => reloads() > loaded);
  }

  t.after(async () => {
    try {
      await gateway.stop();
    } finally {
      store.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
  await configure(enableAgent);
  if (options.credentials)
    await namedCredentialStore(workspace, 'agent', 'test').save(
      options.credentials,
    );
  options.beforeStart?.(store);
  await gateway.start();
  return {
    adapterId: platformId,
    gateway,
    configure,
    reconfigure,
    dbPath,
    logs,
    platform,
    registry,
    store,
    trace,
    path,
    get agentStarts() {
      return agentStarts;
    },
    get agentStops() {
      return agentStops;
    },
  };
}

/** A clock whose time moves only when the test advances it. */
export function manualClock() {
  let now = Date.now();
  const timers = new Set<{ at: number; run(): void }>();
  return {
    now: () => now,
    schedule(ms: number, run: () => void) {
      const timer = { at: now + ms, run };
      timers.add(timer);
      return () => void timers.delete(timer);
    },
    async advance(ms: number) {
      const end = now + ms;
      for (;;) {
        const next = [...timers]
          .filter(({ at }) => at <= end)
          .sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        timers.delete(next);
        now = next.at;
        next.run();
        await setImmediate();
      }
      now = end;
      await setImmediate();
    },
  };
}

export async function until(t: TestContext, condition: () => boolean) {
  while (!condition()) await delay(10, undefined, { signal: t.signal });
}

export const staticStickerPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jL1sAAAAASUVORK5CYII=',
  'base64',
);
