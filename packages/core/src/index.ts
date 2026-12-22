import type { Config, WorkspaceConfig } from '@tsugimori/config';
import type { SummaryProvider } from '@tsugimori/context';
import type {
  ApprovalState,
  CheckResult,
  DrainResult,
  GatewayConnection,
  UpdateApproval,
  UpdateProposal,
  UpdateReport,
  UpdateStatus,
} from '@tsugimori/launcher/protocol';
import type {
  AdminEvent,
  AdminReader,
  ApprovalFeedback,
  ChatGrantRevocation,
  ChatRef,
  ChatWriter,
  ChatWriteResult,
  ClaudeCliService,
  DevelopReader,
  DevelopWriter,
  DevelopWriteResult,
  InboundMessage,
  JobRecord,
  OutboundMessage,
  PlatformAdapter,
  PlatformInboundEvent,
  PrincipalRef,
  PromptChoice,
  ScheduledInboundEvent,
  SetupDependencies,
  TriggerDecision,
  WebhookStatus,
  WebRoutesService,
  WorkspaceServiceLookup,
  WorkspaceServices,
} from '@tsugimori/plugin-sdk';
import type {
  ApprovalRecord,
  ChatRoute,
  MessageRecord,
  RemovalTarget,
  RunnerRecord,
  ScheduleRecord,
  ScheduleRun,
  Store,
  TaskRecord,
  TicketQuestion,
  TicketRecord,
  TriggerMode,
  UpdateWatcher,
} from '@tsugimori/storage';

import { approvalCallbackId, Auth } from '@tsugimori/auth';
import {
  ConfigError,
  configuredOwners,
  defaultRecordsMaxBytes,
  defaultUpdateCheckMinutes,
  loadConfig,
  minUpdateCheckMinutes,
  parseConfig,
  serializeConfig,
  updateSettings,
  watch,
  webhookListen,
} from '@tsugimori/config';
import { ContextAssembler } from '@tsugimori/context';
import { RouteTunnels, siteForHostname } from '@tsugimori/egress';
import { deploymentAction, installCommand } from '@tsugimori/launcher/protocol';
import {
  chatSetupText,
  defaultCompactAt,
  isFinalJobStatus,
  linkPart,
  parseWebhookListen,
  plainSetupText,
  SendFailure,
  setupCode,
  SetupError,
  ToolFailure,
  untilAborted,
} from '@tsugimori/plugin-sdk';
import {
  prepareReminder,
  reminderEntities,
  ScheduleError,
  Scheduler,
  scheduleRecordTime,
} from '@tsugimori/scheduler';
import { isWorkChat, workAdapterId } from '@tsugimori/storage';
import { Tracer } from '@tsugimori/trace';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { isAbsolute, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

import type {
  ChoiceAddress,
  ChoiceHandler,
  ChoiceReplacement,
  FinishText,
} from './chat-choices.ts';
import type { Command } from './chat-commands.ts';
import type { ContentWriteOutcome } from './content-write.ts';
import type { Logger } from './hooks.ts';
import type { JobWake, JobWakeText, RunningJobWake } from './jobs.ts';
import type { OperatorTarget } from './operators.ts';
import type { GitRunner } from './projects.ts';
import type { RemovalPlan } from './removal.ts';
import type { OwnerButton } from './runner-gh.ts';
import type { PlatformNotice } from './runtime.ts';
import type { TaskInput } from './supplements.ts';
import type { StatusClock } from './turn-status.ts';
import type { WebImageNetwork } from './web-image.ts';

import { adminReader } from './admin.ts';
import { acceptsServiceTier, formatServiceTier } from './agent-settings.ts';
import {
  approvalButtons,
  approvalDecisionText,
  approvalMessages,
  decidedCard,
  sandboxApprovalOptions,
  scheduleSummaryText,
} from './approval-messages.ts';
import {
  BackgroundMemory,
  type ReorganizeTarget,
} from './background-memory.ts';
import { ChatChoices, supportsChoices } from './chat-choices.ts';
import {
  canRunCommand,
  chatCommands,
  commandText,
  parseCommand,
  systemCommandItem,
} from './chat-commands.ts';
import { ChatRemoval } from './chat-removal.ts';
import { ChatSettings } from './chat-settings.ts';
import { ChatSetup } from './chat-setup.ts';
import { EnvironmentChecks, failureText } from './checks.ts';
import { CommandMenus } from './command-menus.ts';
import { ConditionWakes, conditionWakeText } from './condition-wakes.ts';
import {
  ConsoleAdapter,
  consoleMessageId,
  isConsoleMessage,
} from './console-adapter.ts';
import {
  platformChatId,
  retriggerRefusal,
  storedInbound,
} from './console-writes.ts';
import {
  contentWriteApproval,
  contentWriteTool,
  isContentWrite,
  rulesWriteAction,
  rulesWriteTool,
} from './content-write.ts';
import { reviewDecision, reviewQuestions } from './decision-review.ts';
import { developReader } from './develop.ts';
import { describeError } from './errors.ts';
import {
  Executions,
  sandboxRequestAction,
  sandboxReview,
  sandboxSpec,
} from './executions.ts';
import { ChatForgetting, forgetRange, parseForgetArgs } from './forgot.ts';
import { guideTools } from './guides.ts';
import { historyTools } from './history.ts';
import { HookRunner, logToStderr } from './hooks.ts';
import {
  hasPrivateArguments,
  isIncognitoPrompt,
  messageIncognitoThreadId,
  redactPairingCodes,
  resolveReplyTarget,
} from './inbound-message.ts';
import {
  JobProgress,
  RunnerJobProgress,
  runnerJobState,
} from './job-progress.ts';
import {
  jobDuration,
  jobQuestion,
  Jobs,
  runnerJobProvider,
  shortJobId,
} from './jobs.ts';
import {
  formatLoginExpiry,
  LoginExpiryNotices,
  type LoginExpirySend,
  type LoginExpiryTarget,
} from './login-expiry.ts';
import { Memory, snapshotMemory } from './memory.ts';
import {
  type BranchMerge,
  jobMerge,
  mergesIntoUpdateSource,
} from './merge-update-check.ts';
import { forgetOperatorGrant, operatorCommand } from './operator-command.ts';
import { Operators } from './operators.ts';
import { ForgottenMessages } from './outbound-record.ts';
import {
  conversationId,
  deliveryMayHaveSucceeded,
  Outbound,
  ownerDirectMessage,
} from './outbound.ts';
import { pairingContact } from './pairing.ts';
import { ParallelWrites } from './parallel-writes.ts';
import { Previews } from './previews.ts';
import { Projects, runGit } from './projects.ts';
import { buildPromptReport, platformPromptSizes } from './prompt-report.ts';
import { pushApprovalAction, PushApprovals } from './push-approvals.ts';
import { PluginRegistry, pluginRuntimeDir } from './registry.ts';
import { removalMessages } from './removal-messages.ts';
import { defaultAgent, Removal } from './removal.ts';
import { ReplyReviewer } from './reply-review.ts';
import { hostGhToken, RunnerGh } from './runner-gh.ts';
import { formatGitIdentity, parseGitIdentity } from './runner-protocol.ts';
import { runnerLoginFailure, RunnerRelay } from './runner-relay.ts';
import { RunnerSetup } from './runner-setup.ts';
import { runnerTools } from './runner-tools.ts';
import { RunnerHub, runnerLimits } from './runners.ts';
import { Runtime } from './runtime.ts';
import { SandboxPackages } from './sandbox-packages.ts';
import { runScheduleScript } from './schedule-scripts.ts';
import { migrateScheduleApprovalSummaries } from './schedule-summary-migration.ts';
import { GuidedSetup } from './setup.ts';
import { buildSpeedReport } from './speed-report.ts';
import { readStartupState } from './startup-state.ts';
import { contextCard, statusCard } from './status.ts';
import { StickerIndex } from './stickers.ts';
import { BackgroundSummaries } from './summary.ts';
import { applyChanges, systemConfigureTool } from './system-configure.ts';
import {
  systemMessages,
  updatePrompt,
  updateReportText,
} from './system-messages.ts';
import { sourceReplyTo, startedByGateway } from './task-source.ts';
import { reply, Tasks } from './tasks.ts';
import { parseOptionCallbackId, ticketMessages } from './ticket-messages.ts';
import {
  openTicketStatuses,
  type QuestionAnswer,
  questionId,
  Tickets,
} from './tickets.ts';
import { ToolDetails } from './tool-details.ts';
import {
  shouldTrigger as decideTrigger,
  forwardedIntoGroup,
  canTrigger as shouldTrigger,
  triggerModes,
  withoutForwardedMention,
} from './trigger.ts';
import { systemClock } from './turn-status.ts';
import { updateWakeText } from './update-wake.ts';
import { gatewayBuild } from './version.ts';
import {
  cleanupStaleMedia,
  defaultMediaCleanupDelayMs,
} from './web-media-storage.ts';
import { Webhooks } from './webhooks.ts';
import {
  mirrorId,
  ticketOfWorkChat,
  WorkAdapter,
  workChat,
  workOwnerId,
} from './work-adapter.ts';
import {
  isWorkspaceEditApproval,
  workspaceEditAction,
  workspaceEditTool,
} from './workspace-edit.ts';

export { decideTrigger, EnvironmentChecks, PluginRegistry, shouldTrigger };
export { runCommand } from './commands.ts';
export { describeError } from './errors.ts';
export type { CheckReport } from './checks.ts';
export type { Logger };
export { connectToLauncher } from '@tsugimori/launcher/protocol';

interface TicketRouting {
  at: number;
  owner: boolean;
  reason: TriggerDecision['reason'];
  recordDecision(
    reason: TriggerDecision['reason'],
    triggered: boolean,
    seq?: number,
    taskId?: string,
  ): void;
  triggered: boolean;
}

interface GatewayDependencies {
  /** How long a turn waits for an approval before it goes on with the approval pending; tests shorten it. */
  approvalWaitMs?: number;
  /** How long the classifier for mentions during a running task may take; tests shorten it. */
  classifierTimeoutMs?: number;
  /** How often a delegated setup rechecks its operator's grant; tests shorten it. */
  delegatedSetupCheckMs?: number;
  /** Runs git for project checks; tests replace it. */
  git?: GitRunner;
  log?: Logger;
  /** How long a provider's model list may take for a model picker; tests shorten it. */
  modelCatalogTimeoutMs?: number;
  now?: () => number;
  registry?: PluginRegistry;
  /** Runs a callback once after a delay, for a turn's status; tests drive it by hand. */
  schedule?: StatusClock['schedule'];
  setup?: SetupDependencies;
  /** How long a source edit settles before its task reruns; tests shorten it. */
  sourceEditDelayMs?: number;
  store: Store;
  summary?: SummaryProvider;
  trace?: Tracer;
  updates?: {
    connection: GatewayConnection;
    ready?(): boolean;
    /** How long the gateway waits for the launcher's resume before releasing the startup hold itself. */
    startupHoldMs?: number;
  };
  webImageNetwork?: WebImageNetwork;
  workspace: string;
}

type LinkedApproval = Exclude<
  NonNullable<ReturnType<Auth['resolveApproval']>>,
  { decision: 'expired' | 'owner-required' }
> & {
  contentOutcome?: Promise<ContentWriteOutcome>;
  live: boolean;
  reaction?: Promise<boolean>;
  record: ApprovalRecord;
  sandboxGrant?: 'turn' | 'chat' | 'all' | 'failed';
};

type CommandSend = (
  text: string,
  choices?: readonly PromptChoice[],
  fallback?: string,
  options?: {
    canChoose?(): boolean;
    command?: Command['name'];
    describePage?(page: readonly PromptChoice[]): string;
    select?: ChoiceHandler;
  },
) => Promise<void>;

function commandChoices(values: Iterable<string>): PromptChoice[] {
  return [...new Set(values)].map((value) => ({ value, label: value }));
}

/** Thread conversations are stored per thread; the platform addresses the parent chat. */
function webhookStatusLine(status: WebhookStatus, locale: Config['locale']) {
  const m = systemMessages(locale).ingress;
  const age = status.checkedAt
    ? new Intl.RelativeTimeFormat(locale, { numeric: 'auto' }).format(
        -Math.max(
          0,
          Math.round((Date.now() - Date.parse(status.checkedAt)) / 60_000),
        ),
        'minute',
      )
    : undefined;
  return [
    m.probe + ' · ' + m.states[status.state],
    status.provider,
    status.baseUrl && linkPart(status.baseUrl),
    age && m.checked(age),
    status.reason,
  ]
    .filter(Boolean)
    .join(' · ');
}

const defaultChoicesPerPage = 80;
// Longer than the launcher's post-switch health check and rollback recovery.
const defaultStartupHoldMs = 10 * 60_000;
// Approval action of the browser plugin's web.request_site tool.
const browserSiteAction = 'browser.site_add';

type StartupNoticeOutcome =
  'delivery_unknown' | 'disabled' | 'failed' | 'no_owner_dm' | 'sent';

/** The owner's DM on one platform, for private owner messages. */
interface OwnerRoute {
  adapter: PlatformAdapter;
  address: { chatId: string; threadId?: string };
  ownerId: string;
}

/** Why a configured platform cannot take a private owner message. */
type OwnerRouteSkip =
  'no_owner' | 'no_owner_dm' | 'no_push' | 'not_running' | 'removing';

type OwnerDelivery<T> =
  | { error: unknown; route: OwnerRoute; status: 'delivery_unknown' }
  | { error: unknown; status: 'failed' }
  | { route: OwnerRoute; status: 'sent'; value: T }
  | { status: 'no_owner_dm' };

type StartupState = Awaited<ReturnType<typeof readStartupState>> & {
  revision: string;
};

/** How a gateway-written wake-up of a chat went; a started turn carries its task. */
type ChatWake =
  | 'deferred'
  | 'dispatched'
  | { skipped: string }
  | { done: Promise<unknown> | undefined; taskId: string };

export class Gateway {
  readonly #deps;
  readonly #registry: PluginRegistry;
  readonly #trace: Tracer;
  readonly #runtime: Runtime;
  readonly #webhooks: Webhooks;
  readonly #routes: RouteTunnels;
  readonly #hooks: HookRunner;
  readonly #auth: Auth;
  readonly #chatSettings: ChatSettings;
  readonly #operators: Operators;
  readonly #outbound: Outbound;
  readonly #pushApprovals: PushApprovals;
  readonly #now: () => number;
  readonly #modelCatalogTimeoutMs: number;
  readonly #tasks: Tasks;
  readonly #context: ContextAssembler;
  readonly #stickers: StickerIndex;
  readonly #summaries: BackgroundSummaries;
  readonly #forgetting: ChatForgetting;
  readonly #scheduler: Scheduler;
  readonly #conditions: ConditionWakes;
  readonly #previews: Previews;
  readonly #execution: Executions;
  readonly #jobs: Jobs;
  /** The latest job wake-up task of each chat and thread while it has not ended. */
  readonly #jobWakes = new Map<string, RunningJobWake>();
  readonly #runners: RunnerHub;
  readonly #runnerGh: RunnerGh;
  readonly #runnerJobProgress: RunnerJobProgress;
  #runnerRelay!: RunnerRelay;
  readonly #runnerRoutes = new AbortController();
  readonly #tickets: Tickets;
  readonly #projects: Projects;
  /** Removes the secrets that tasks registered, as in progress spans. */
  readonly #redact: (text: string) => string;
  readonly #memory: Memory;
  readonly #parallelWrites: ParallelWrites;
  readonly #backgroundMemory: BackgroundMemory;
  readonly #replyReviewer: ReplyReviewer;
  readonly #chatSetup: ChatSetup;
  readonly #chatRemoval: ChatRemoval;
  readonly #runnerSetup: RunnerSetup;
  readonly removal: Removal;
  readonly #chatChoices: ChatChoices;
  readonly #commandMenus: CommandMenus;
  readonly #platformNotifications = new Map<string, Promise<void>>();
  readonly #ownerDeliveries = new Map<Promise<void>, string>();
  readonly #migratedPrompts = new Map<string, Promise<void>>();
  readonly #inbound = new Map<Promise<void>, string>();
  #configUpdates = Promise.resolve();
  #reloadPending = false;
  #activeRemoval?: { plan: RemovalPlan; work: Promise<string> };
  #applyingConfig = false;
  #platformAttachedDuringApply = false;
  #recordsTimer?: NodeJS.Timeout;
  #loginExpiryTimer?: NodeJS.Timeout;
  readonly #loginExpiry: LoginExpiryNotices;
  #closeWatch?: ReturnType<typeof watch>;
  #environmentNotification?: Promise<void>;
  #expiry?: Promise<void>;
  #initialApply?: Promise<void>;
  readonly #startupHooksDone = Promise.withResolvers<void>();
  #configHooksDone?: Promise<void>;
  #pluginsConfigured = false;
  #claudeCliWatched?: ClaudeCliService;
  #claudeCliUnsubscribe?: () => void;
  readonly #startupUpdates = new AbortController();
  #startup?: StartupState;
  #startupNotice?: Promise<void>;
  #startupNoticeOutcome?: StartupNoticeOutcome;
  #bootApproval?: PromiseWithResolvers<void>;
  #bootApprovalStarted = false;
  #updateStartupHold: boolean;
  #updateStartupHoldTimer?: NodeJS.Timeout;
  #updateDrainUntil = 0;
  #updateDrainTimer?: NodeJS.Timeout;
  readonly #updateInbound: {
    adapter: PlatformAdapter;
    event: PlatformInboundEvent;
  }[] = [];
  /** Commits whose merge into the update source already started a check. */
  readonly #mergeChecked = new Set<string>();
  /** Update results waiting for the switch hold to end before they wake their chats. */
  readonly #updateWakes: {
    approvalId: string;
    proposal: { from: string; to: string };
    report: UpdateReport;
    watcher: UpdateWatcher;
  }[] = [];
  #stopping?: Promise<void>;
  #startedAt = 0;
  readonly admin: AdminReader;
  /** The admin console's development pages: reads, and the owner's writes. */
  readonly develop: DevelopReader & DevelopWriter;
  /** The owner's writes from the console chat page. */
  readonly chatWrites: ChatWriter;
  readonly #adminReload = new Set<(event: AdminEvent) => void>();
  #state: 'new' | 'starting' | 'running' | 'stopping' = 'new';

  constructor({
    store,
    workspace,
    registry = new PluginRegistry(),
    trace,
    summary,
    now = () => Date.now(),
    schedule = systemClock.schedule,
    webImageNetwork,
    updates,
    setup = {},
    log = logToStderr,
    git = runGit,
    classifierTimeoutMs,
    delegatedSetupCheckMs,
    modelCatalogTimeoutMs = gatewayTimingDefaults.modelCatalogTimeoutMs,
    approvalWaitMs,
    sourceEditDelayMs,
  }: GatewayDependencies) {
    this.#deps = { store, workspace, log, setup, updates };
    this.#modelCatalogTimeoutMs = modelCatalogTimeoutMs;
    this.#updateStartupHold = Boolean(updates?.connection.connected);
    this.#routes = new RouteTunnels(log);
    this.#now = now;
    const parallelWrites = (this.#parallelWrites = new ParallelWrites({
      log,
      now,
      redact: (text) => this.#runtime.redactSecrets(text),
      trace: { record: (...args) => this.#trace.record(...args) },
    }));
    this.#memory = new Memory({
      log,
      locale: () => this.#runtime.config.locale,
      now,
      timezone: () => this.#runtime.config.timezone,
      parallelWrites,
      redact: (text) => this.#runtime.redactSecrets(text),
      store,
      workspace,
      isOwner: (principal) => this.#auth.isOwner(principal),
      invalidate: (chat) => {
        store.clearSession(chat);
        this.#tasks.invalidateSession(chat);
      },
      parentChat: (chat) => this.#chatSettings.parent(chat),
      threads: (chat) => this.#chatSettings.threads(chat),
    });
    this.admin = adminReader({
      store,
      workspace,
      globalMemory: () => this.#memory.globalNotes(),
      isOwner: (principal) => this.#auth.isOwner(principal),
      details: {
        egress: (chat) => this.#execution.egress.domains(chat),
        packages: (chat) => this.#execution.packages.status(chat),
        operators: (chat) => {
          const view = (scope?: ChatRef) =>
            this.#operators.list(scope).map((grant) => ({
              target: 'chat' in grant ? 'chat' : grant.user,
              items: grant.items,
              ...(grant.system && { system: true }),
            }));
          return { global: view(), chat: view(chat) };
        },
        memory: async (chat, people) => {
          const [global, view] = await Promise.all([
            this.#memory.globalView(),
            this.#memory.view(chat, people),
          ]);
          return { global, ...view };
        },
      },
      config: () => this.#runtime.config,
      agentInfo: (id) => this.#runtime.adminAgentInfo(id),
      platforms: () => this.#runtime.adminPlatforms(),
      redact: (text) => toolDetails.redactor()(text),
      reloadListeners: this.#adminReload,
      ingress: () => this.#webhooks.overview(),
      route: (chat, current) => this.#tasks.route(chat, current),
    });
    this.#registry = registry;
    this.#trace =
      trace ??
      new Tracer(store, {
        onError: (error) =>
          log({
            level: 'error',
            event: 'trace.flush_failed',
            error: this.#describe(error),
          }),
      });
    this.#webhooks = new Webhooks({
      ...setup,
      registry,
      workspace,
      log,
      redact: (text) => this.#runtime.redactSecrets(text),
      trace: this.#trace,
      onStatus: () => this.#notifyAdminReload(),
    });
    const sandboxPackages = new SandboxPackages(workspace);
    this.#runtime = new Runtime({
      workspace,
      registry,
      checks: new EnvironmentChecks(
        setup,
        workspace,
        this.#webhooks,
        sandboxPackages,
        (text) => this.#runtime.redactSecrets(text),
        log,
      ),
      trace: this.#trace,
      store,
      log,
      platformChanged: (ready) => {
        if (this.#state !== 'running') return;
        if (this.#applyingConfig) {
          this.#platformAttachedDuringApply ||= ready;
          return;
        }
        if (ready) {
          this.#commandMenus.refresh();
          this.#restoreApprovalPrompts();
          this.#scheduler.tick();
          void this.#reportFailures();
          void this.#reportStartupNotice();
          // A reminder that found no owner DM at start goes out now.
          void this.#checkLoginExpiry();
          void this.#jobs.deliverPending();
        }
        this.#reportPlatformNotices();
      },
      receive: (adapter, event) => this.#receive(adapter, event),
      interrupt: async (adapters, agents) => {
        const target = this.#activeRemoval?.plan;
        await this.#tasks.interrupt(
          adapters,
          agents,
          target?.category === 'agent' ? target.id : undefined,
        );
        await this.#backgroundMemory.interrupt(adapters, agents);
        await this.#replyReviewer.interrupt(adapters, agents);
        await this.#stickers.interrupt(adapters, agents);
        if (target) await this.#summaries.interrupt(target);
        await this.#previews.detach(adapters);
        await this.#execution.stop(adapters);
      },
    });
    const webRoutes: WebRoutesService = {
      resolve: (hostname) => {
        const sites =
          registry.workspaceService(
            'browser.sites',
            this.#runtime.config,
          )?.() ?? [];
        const site = siteForHostname(hostname, sites);
        return this.#routes.route(this.#routes.siteRoute(site));
      },
      has: this.#routes.has.bind(this.#routes),
      names: this.#routes.names.bind(this.#routes),
      refresh: this.#routes.refresh.bind(this.#routes),
      onRefresh: this.#routes.onRefresh.bind(this.#routes),
      route: this.#routes.route.bind(this.#routes),
      setSiteRoute: this.#routes.setSiteRoute.bind(this.#routes),
      siteRoute: this.#routes.siteRoute.bind(this.#routes),
    };
    const getWorkspaceService: WorkspaceServiceLookup = <
      K extends keyof WorkspaceServices,
    >(
      name: K,
    ) =>
      name === 'web.routes'
        ? (webRoutes as WorkspaceServices[K])
        : name === 'ingress'
          ? (
              {
                ingress: this.#webhooks.publications,
              } as Partial<WorkspaceServices>
            )[name]
          : registry.workspaceService(name, this.#runtime.config);
    this.#hooks = new HookRunner({
      registry,
      trace: this.#trace,
      log,
      redact: (text) => this.#runtime.redactSecrets(text),
      workspace,
      options: () => this.#runtime.pluginOptions,
      getService: getWorkspaceService,
    });
    // Bot messages that /forgot deleted, so their later edits stay unrecorded.
    const forgotten = new ForgottenMessages();
    this.#outbound = new Outbound({
      forgotten,
      log,
      // Like the progress spans, with the secrets that tasks registered.
      redact: (text) => toolDetails.redactor()(text),
      store,
      trace: this.#trace,
      hooks: this.#hooks,
      webImageNetwork,
      pushWithheld: (withheld) => {
        void this.#pushApprovals
          .request(withheld)
          .catch((error: unknown) =>
            this.logError('outbound.push_approval_failed', error),
          );
      },
    });
    this.#chatSettings = new ChatSettings({
      store,
      followsParent: (id) =>
        this.#runtime.getAdapter(id)?.capabilities.threadsFollowParent === true,
    });
    this.#auth = new Auth({
      store,
      // The gateway owner owns ticket work chats.
      configuredOwners: (id) =>
        id === workAdapterId
          ? [workOwnerId]
          : configuredOwners(
              this.#runtime.config,
              id,
              this.#runtime.adapterKind(id),
            ),
      // Rights in a work chat are those of the platform user in the ticket's origin chat.
      origin: {
        chat: (chat) => this.#tickets.originChat(chat),
        principal: (principal) => this.#tickets.originPrincipal(principal),
      },
      parentChat: (chat) => this.#chatSettings.parent(chat),
    });
    this.#pushApprovals = new PushApprovals({
      auth: this.#auth,
      describe: (error) => this.#describe(error),
      getAdapter: (id) => this.#runtime.getAdapter(id),
      locale: () => this.#runtime.config.locale,
      log,
      outbound: this.#outbound,
      route: (origin) => this.#ownerRoute(origin),
      store,
      trace: this.#trace,
    });
    this.#operators = new Operators({
      platformUsers: (id) => {
        const kind = this.#runtime.adapterKind(id);
        return kind === undefined ? undefined : registry.platformUsers(kind);
      },
      isOwner: (principal) => this.#auth.isOwner(principal),
      origin: (chat, userId) => this.#tickets.originGrantee(chat, userId),
      log,
      workspace,
    });
    this.#commandMenus = new CommandMenus({
      log,
      onMigration: (adapter, chatId, newChatId) => {
        this.#tasks.migrateChat(adapter.id, chatId, newChatId);
        const destination = { adapterId: adapter.id, chatId: newChatId };
        this.#backgroundMemory.cancel({ adapterId: adapter.id, chatId });
        this.#replyReviewer.cancel({ adapterId: adapter.id, chatId });
        if (store.getChat(destination)?.incognitoId != null) {
          this.#summaries.cancelChat(destination);
          this.#backgroundMemory.cancel(destination);
          this.#replyReviewer.cancel(destination);
        } else this.#backgroundMemory.observe(destination);
        this.#restoreApprovalPrompts([adapter]);
      },
      owners: (id) => this.#auth.owners(id),
      runtime: this.#runtime,
      store,
      trace: this.#trace,
    });
    this.#chatChoices = new ChatChoices({
      forgotten,
      isOwner: (adapter, userId) =>
        !this.#isStopping() &&
        this.#runtime.getAdapter(adapter.id) === adapter &&
        this.#auth.isOwner({ adapterId: adapter.id, userId }),
      locale: () => this.#runtime.config.locale,
      log,
      now,
      outbound: this.#outbound,
      // Like the progress spans, with the secrets that tasks registered.
      redact: (text) => toolDetails.redactor()(text),
      trace: this.#trace,
    });
    const toolDetails = new ToolDetails({
      log,
      snapshot: () => this.#runtime.snapshot,
      secrets: () => this.#runtime.credentialValues,
      store,
    });
    this.#redact = (text) => toolDetails.redactor()(text);
    // An ended schedule approval keeps its sentence, with dates, as it read then.
    store.setScheduleSummaryWording((parts, endedAt) =>
      scheduleSummaryText(parts, {
        absolute: true,
        locale: this.#runtime.config.locale,
        now: endedAt,
        timezone: this.#runtime.config.timezone,
      }),
    );
    this.#jobs = new Jobs({
      locale: () => this.#runtime.config.locale,
      log,
      now,
      redact: (text) => toolDetails.redactor()(text),
      recordTicketEvent: (job) => {
        this.#tickets.recordJob(job);
        const merge = jobMerge(job);
        if (merge) this.#checkAfterMerge(merge, { jobId: job.id });
      },
      store,
      runningWake: (job) => this.#jobWakes.get(this.#jobWakeKey(job)),
      taskEnded: (taskId) => this.#tasks.ended(taskId),
      trace: this.#trace,
      wake: (job, wake, messageId) => this.#wakeJob(job, wake, messageId),
      conditionEvent: (job, event, key) =>
        this.#conditions.fire(event, key, { job }),
      ended: (job) => this.#scheduler.endJobConditions(job.id),
      quiet: (job, quietMs, stallId) =>
        this.#conditions.fire(
          'job_no_progress',
          `job:${job.id}:quiet:${stallId}`,
          {
            job,
            holds: (condition) =>
              condition.event === 'job_no_progress' &&
              quietMs >= condition.minutes * 60_000,
          },
        ),
    });
    this.#runners = new RunnerHub({
      claudeCli: () =>
        this.#registry
          .workspaceService('claude.cli', this.#runtime.config)
          ?.current().version,
      activity: (job) => {
        if (this.#runtime.started) this.#runnerJobProgress.activity(job);
      },
      deliveryNote: (job, result) => this.#runnerGh.deliveryNote(job, result),
      ghToken: (runnerId, request) =>
        this.#runnerGh.jobToken(runnerId, request),
      jobs: this.#jobs,
      locale: () => this.#runtime.config.locale,
      log,
      notices: {
        connected: (runner, capabilities) =>
          void (async () => {
            await this.#postRunnerNotice(
              runner.setupChat,
              systemMessages(this.#runtime.config.locale).runners.connected(
                runner.id,
                capabilities.backend,
                capabilities.agents
                  .map(({ kind, login }) => `${kind} ${login}`)
                  .join(', ') || '—',
                capabilities.maxJobs,
                capabilities.sshPublicKey,
              ),
            );
            // Then the question whether to log `gh` in now, in the DM.
            await this.#runnerGhStep('offer', runner.id, async () => {
              await this.#runnerGh.offerLogin(runner.id);
            });
          })(),
        offline: (runnerId, jobs) => {
          const m = systemMessages(this.#runtime.config.locale).runners;
          const chats = new Map<string, JobRecord[]>();
          for (const job of jobs) {
            const key = JSON.stringify([
              job.adapterId,
              job.chatId,
              job.threadId,
            ]);
            chats.set(key, [...(chats.get(key) ?? []), job]);
          }
          for (const group of chats.values()) {
            const target = this.#jobAddress(group[0]!);
            if (target)
              void this.#outbound
                .send(target.adapter, {
                  ...target.address,
                  parseTextMentions: false,
                  ...chatSetupText(
                    m.offlineJobs(
                      runnerId,
                      group.length,
                      runnerLimits.reconnectGraceMs / 60_000,
                    ),
                  ),
                })
                .catch((error: unknown) =>
                  log({
                    level: 'warn',
                    event: 'runner.offline_notice_failed',
                    runnerId,
                    error: this.#describe(error),
                  }),
                );
          }
        },
        loginPrompt: (runner, prompt, answer) =>
          void (prompt.tool === 'gh'
            ? this.#runnerGhStep('prompt', runner.id, () =>
                this.#runnerGh.prompt(runner, prompt),
              )
            : this.#runnerLoginPrompt(runner, prompt, answer)),
        toolsChanged: (runner, before, after) =>
          void this.#runnerGhStep('tools', runner.id, () =>
            this.#runnerGh.toolsChanged(runner, before, after),
          ),
        loginResult: (runner, result) => {
          if (result.tool === 'gh') {
            void this.#runnerGhStep('result', runner.id, () =>
              this.#runnerGh.result(runner, result),
            );
            return;
          }
          const m = systemMessages(this.#runtime.config.locale).runners;
          const text = result.ok
            ? m.loginDone(runner.id, result.account ?? '—')
            : runnerLoginFailure(m, runner.id, result.error);
          this.#runnerRelay.recordLoginResult(runner, result, text);
          void this.#notifyOwner(text, `runner/${runner.id}`);
        },
        updateFailed: (runner, report) =>
          void this.#notifyOwner(
            systemMessages(this.#runtime.config.locale).runners.updateFailed(
              runner.id,
              report.error ?? '—',
            ),
            `runner/${runner.id}`,
          ),
      },
      now,
      progress: (job, text) => this.#runnerProgress(job, text),
      redact: (text) => toolDetails.redactor()(text),
      revision: () => this.#deps.updates?.connection.hello.sha ?? '',
      store,
      trace: this.#trace,
    });
    this.#runnerGh = new RunnerGh({
      config: () => this.#runtime.config,
      hostToken: hostGhToken,
      hub: this.#runners,
      log,
      now,
      notify: (text, target, buttons) =>
        this.#sendOwnerButtons(text, target, buttons),
      redact: (text) => toolDetails.redactor()(text),
      startedAt: now(),
      store,
      trace: this.#trace,
    });
    this.#jobs.attachRunners({
      activeMs: (job) => this.#runners.activeMs(job),
      cancel: (job, options) => this.#runners.cancel(job, options),
      isOwner: (principal) => this.#auth.isOwner(principal),
      pause: (job, reason) => this.#runners.pause(job, reason),
      supplement: (job, supplement) =>
        this.#runners.supplement(job, supplement),
      summaries: () => this.#runners.summaries(),
    });
    this.#projects = new Projects({
      cacheDirectory: join(workspace, 'data', 'projects'),
      git,
      log,
      now,
      store,
      trace: this.#trace,
    });
    /** The gateway parts of a review of ticket `ticketId`: the default agent's main model, in a fresh context without tools. */
    const reviewer = (ticketId: number) => ({
      locale: this.#runtime.config.locale,
      log,
      redact: (text: string) => toolDetails.redactor()(text),
      reviewer: () => {
        const selected = this.#runtime.defaultAgent();
        return (
          selected && {
            agent: selected.agent,
            model: selected.config.model ?? 'default',
          }
        );
      },
      sandbox: async () =>
        scope(await this.#context.workdir(workChat(ticketId))),
      trace: this.#trace,
    });
    this.#tickets = new Tickets({
      chatSettings: this.#chatSettings,
      adapter: (id) =>
        id === workAdapterId ? undefined : this.#runtime.getAdapter(id),
      adapters: () =>
        this.#runtime.config.platforms.flatMap(({ id }) => {
          const adapter = this.#runtime.getAdapter(id);
          return adapter && id !== workAdapterId ? [adapter] : [];
        }),
      auth: this.#auth,
      supplementJob: (id, text, data) => this.#jobs.supplement(id, text, data),
      jobStep: (job) => this.#jobs.latestStep(job),
      pauseJob: (id, reason) => this.#jobs.pause(id, reason),
      invalidateSessions: (chat) => this.#tasks.invalidateSession(chat),
      config: () => this.#runtime.config,
      log,
      now,
      outbound: this.#outbound,
      ownerRoute: (origin) => this.#ownerRoute(origin),
      merged: (merge, ticketId) => this.#checkAfterMerge(merge, { ticketId }),
      projects: this.#projects,
      reviewDecision: (input, signal, timeoutMs) =>
        reviewDecision(input, {
          ...reviewer(input.ticket.id),
          signal,
          timeoutMs,
        }),
      reviewQuestions: (input, signal) =>
        reviewQuestions(input, { ...reviewer(input.ticket.id), signal }),
      store,
      trace: this.#trace,
    });
    this.#runtime.registerBuiltinAdapter(this.#tickets.workAdapter);
    this.#loginExpiry = new LoginExpiryNotices({
      config: () => this.#runtime.config,
      log,
      now,
      redact: (text) => this.#runtime.redactSecrets(text),
      send: (text, target) => this.#sendLoginExpiry(text, target),
      store,
      targets: () => this.#loginExpiryTargets(),
      trace: this.#trace,
    });
    this.#runnerRelay = new RunnerRelay({
      choices: this.#chatChoices,
      hub: this.#runners,
      isOwner: (adapterId, userId) => this.#auth.isOwner({ adapterId, userId }),
      primaryOwner: (id) => this.#auth.primaryOwner(id),
      jobs: this.#jobs,
      locale: () => this.#runtime.config.locale,
      log,
      now,
      outbound: this.#outbound,
      redact: (text) => toolDetails.redactor()(text),
      sendOwnerSecret: (text, target) => this.#sendOwnerSecretIds(text, target),
      store,
      trace: this.#trace,
    });
    this.develop = {
      ...developReader({
        adapter: (id) => this.#runtime.getAdapter(id),
        config: () => this.#runtime.config,
        platformLabel: (kind) => this.#registry.platformLabel(kind),
        revision: () => this.#deps.updates?.connection.hello.sha ?? '',
        runners: this.#runners,
        store,
      }),
      answerQuestion: (input) => this.#webAnswer(input),
      replyJob: (input) => this.#webJobReply(input),
      sendMessage: (input) => this.#webMessage(input),
    };
    this.chatWrites = {
      decideApproval: (input) => this.#consoleApproval(input),
      changeSchedule: (input) => this.#consoleSchedule(input),
      revokeGrant: (input) => this.#consoleRevoke(input),
      setAllowlisted: (input) => this.#consoleAllowlist(input),
      retrigger: (input) => this.#consoleRetrigger(input),
      commandAs: (input) => this.#consoleMemberCommand(input),
    };
    this.#chatSetup = new ChatSetup({
      activateLogin: (target, signal, write) =>
        this.activateLogin(target, signal, write),
      auth: this.#auth,
      authorizationCheckMs: delegatedSetupCheckMs,
      canCancel: (chat, userId) =>
        this.#operators.has(chat, userId, '/cancel') ||
        this.#operators.has(chat, userId, 'setup'),
      redact: (text) => toolDetails.redactor()(text),
      choices: this.#chatChoices,
      setup: new GuidedSetup({
        ...setup,
        store,
        workspace,
        registry,
        webhooks: this.#webhooks,
        log,
        redact: (text) => this.#runtime.redactSecrets(text),
      }),
      runtime: this.#runtime,
      outbound: this.#outbound,
      log,
      ownerRoute: (origin) => this.#ownerRoute(origin),
      sendOwnerSecret: (text, target, origin) =>
        this.#sendOwnerSecret(text, target, origin),
      store,
      trace: this.#trace,
    });
    this.removal = new Removal({
      store,
      workspace,
      registry,
      trace: this.#trace,
    });
    this.#runnerSetup = new RunnerSetup({
      forgetSettings: async (id) => {
        if (!this.#runtime.config.runners?.[id]) return;
        await updateSettings(this.#deps.workspace, this.#registry, (config) => {
          const runners = { ...config.runners };
          delete runners[id];
          if (Object.keys(runners).length) config.runners = runners;
          else delete config.runners;
        });
        await this.#reload();
      },
      hostGitIdentity: async () => {
        const read = (key: string) =>
          git(['config', '--global', key], { timeoutMs: 10_000 }).then(
            (value) => value.trim(),
            () => '',
          );
        const [name, email] = await Promise.all([
          read('user.name'),
          read('user.email'),
        ]);
        return name && email ? { name, email } : undefined;
      },
      hub: this.#runners,
      localUrl: () => {
        const address = parseWebhookListen(webhookListen(this.#runtime.config));
        return (
          address &&
          `ws://${address.host === '::1' ? '[::1]' : address.host}:${address.port}`
        );
      },
      locale: () => this.#runtime.config.locale,
      log,
      publicReady: () => this.#webhooks.status().state === 'ok',
      publicUrl: (path) => this.#webhooks.url(path),
      runConnect: (args) => runCli(args),
      sendOwnerSecret: (text, target, origin) =>
        this.#sendOwnerSecret(text, target, origin),
      store,
      trace: this.#trace,
      workspace,
    });
    this.#chatRemoval = new ChatRemoval({
      runnerRemoval: (id, locale) => this.#runnerSetup.removal(id, locale),
      choices: this.#chatChoices,
      execute: (plan, actor, adapterId) =>
        this.removeInstance(plan, actor, adapterId),
      canRemove: (chat, userId) =>
        !this.#isStopping() &&
        (this.#auth.isOwner({ adapterId: chat.adapterId, userId }) ||
          this.#operators.has(chat, userId, 'setup')),
      log,
      outbound: this.#outbound,
      removal: this.removal,
    });
    const context = (this.#context = new ContextAssembler({
      log,
      workspace,
      store,
      summary: summary ?? { get: (chat) => this.#summaries.get(chat) },
    }));
    const backend = () => {
      const kind = this.#runtime.execBackend;
      return this.#runtime.config.exec &&
        kind &&
        !this.#runtime.disabled('exec')
        ? registry.execution(kind)
        : undefined;
    };
    const scope = (workdir: string) => ({
      ...sandboxSpec(
        workspace,
        workdir,
        this.#runtime.config.exec?.denyRead,
        this.#runtime.config.agents,
        registry.workspacePlugins.flatMap(
          (plugin) =>
            plugin.managedRuntimePaths?.(workspace, {
              id: plugin.name,
              kind: plugin.name,
              options: this.#runtime.config.plugins?.[plugin.name],
            }) ?? [],
        ),
      ),
      ...(this.#runtime.execBackend === 'podman' && {
        idleMinutes: this.#runtime.config.exec?.idleMinutes,
        limits: this.#runtime.config.exec?.limits,
        locale: this.#runtime.config.locale,
      }),
    });
    const progressDeps = {
      adapterSignal: (adapter: PlatformAdapter) =>
        this.#runtime.adapterSignal(adapter),
      // The setting of the chat that shows the progress.
      keep: (job: JobRecord) =>
        this.#tasks.progressKeep(
          this.#jobProgressTarget(job)?.chat ?? {
            adapterId: job.adapterId,
            chatId: job.chatId,
          },
        ) === 'keep',
      locale: () => this.#runtime.config.locale,
      log,
      outbound: this.#outbound,
      redact: (text: string) => toolDetails.redactor()(text),
      target: (job: JobRecord) => this.#jobProgressTarget(job),
      trace: this.#trace,
    };
    const jobProgress = new JobProgress(progressDeps);
    this.#runnerJobProgress = new RunnerJobProgress({
      ...progressDeps,
      activity: (job) => this.#jobs.activity(job),
      connected: (job) => this.#runners.connected(job.runnerId ?? ''),
      get: (id) => store.getJob(id),
      remember: (jobId, messageId) => {
        const job = store.getJob(jobId);
        if (!job?.display) return;
        const ids = job.display.progressMessageIds;
        if (messageId !== null && ids.includes(messageId)) return;
        this.#jobs.update(jobId, {
          display: {
            ...job.display,
            progressMessageIds: messageId === null ? [] : [...ids, messageId],
          },
        });
      },
    });
    this.#execution = new Executions({
      backend,
      showJobProgress: (job) => jobProgress.start(job),
      packages: sandboxPackages,
      locale: () => this.#runtime.config.locale,
      log,
      idleMinutes: () => this.#runtime.config.exec?.idleMinutes,
      jobs: this.#jobs,
      networkDefault: () => this.#runtime.config.exec?.network?.mode,
      scope,
      store,
      invalidateSession: (chat) => this.#tasks.invalidateSession(chat),
      sessionSettings: (chat) => {
        const route = this.#tasks.route(chat);
        // Settings the agent applies per turn do not need a fresh session.
        const perTurn = route.selected?.agent.settings?.perTurn ?? [];
        return JSON.stringify([
          route.agentId,
          ...(['model', 'thinking', 'serviceTier'] as const).map((field) =>
            perTurn.includes(field) ? null : (route[field].value ?? null),
          ),
        ]);
      },
      recordWorkspace: () => !this.#runtime.disabled('workspace.record'),
      redact: (text) => toolDetails.redactor()(text),
      workdir: (chat) => context.workdir(chat),
      workspace,
    });
    this.#stickers = new StickerIndex({
      scope,
      log,
      runtime: this.#runtime,
      store,
      toolDetails,
      trace: this.#trace,
    });
    this.#summaries = new BackgroundSummaries({
      toolDetails,
      scope,
      log,
      runtime: this.#runtime,
      store,
      trace: this.#trace,
    });
    this.#forgetting = new ChatForgetting({
      forgotten,
      store,
      log,
      trace: this.#trace,
      locale: () => this.#runtime.config.locale,
      describe: (error) => this.#describe(error),
      busy: (chat) => this.#tasks.chatBusy(chat),
      cancelApprovals: (chat, messageId, sourceChatId) =>
        this.#tasks.cancelApprovals(chat, messageId, sourceChatId),
      cancelSummary: (chat) => this.#summaries.cancelChat(chat),
      resetSession: (chat) =>
        this.#tasks.resetSession(
          chat,
          store.getChat(chat)?.incognitoId ?? null,
        ),
      workdir: (chat) => this.#context.workdir(chat),
      removeHostedMedia: async (adapterId, urls) =>
        (await this.#runtime.mediaHost(adapterId)?.remove(urls)) ?? 0,
      ...(!summary && {
        rebuildSummary: async (chat, throughSeq) => {
          const route = this.#tasks.summaryRoute(chat);
          if (!route) return;
          await this.#summaries.rebuild({
            ...route,
            chat,
            taskId: randomUUID(),
            throughSeq,
            workdir: await this.#context.workdir(chat),
          });
        },
      }),
    });
    this.#scheduler = new Scheduler({
      store,
      approve: (task, request, change) =>
        this.#tasks.approveSchedule(task, request, change),
      operatorGrant: (chat, userId, grantId) =>
        this.#operators.grant(chat, userId, 'schedules', grantId),
      supportsApprovalButtons: (chat) =>
        this.#runtime.getAdapter(chat.adapterId)?.capabilities.inlineButtons ===
        true,
      traceOperator: ({ chat, principal, taskId }, scheduleId, operation) =>
        this.#trace.record(
          'schedule.operator',
          {
            ...chat,
            userId: principal.userId,
            taskId: taskId ?? null,
            scheduleId,
            operation,
          },
          0,
        ),
      canSchedule: (chat, userId) =>
        this.#auth.isOwner({ ...chat, userId }) ||
        this.#auth.isAllowlisted(chat),
      deliver: (schedule, run, delayed) =>
        this.#fireSchedule(schedule, run, delayed),
      withdrawApproval: (id) => this.#closeWithdrawnApproval(id),
      expireApprovals: (now, adapterIds) => {
        this.#chatChoices.revokeOperators();
        this.#tasks.revokeAuthority();
        if (!this.#applyingConfig && !this.#expiry && adapterIds.length)
          this.#expiry = this.#expireApprovals(now, adapterIds)
            .catch((error: unknown) =>
              log({
                level: 'error',
                event: 'approval.expiry_failed',
                error: this.#describe(error),
              }),
            )
            .finally(() => {
              this.#expiry = undefined;
            });
      },
      attachedAdapters: () =>
        this.#isStopping() || this.#updatesBlocked() || this.#runtime.transition
          ? []
          : [
              ...this.#runtime.adapterIds.filter(
                (id) => !this.#removingPlatform(id),
              ),
              // Ticket work chats relay schedules and approvals to their origin chats.
              workAdapterId,
            ],
      canFire: (schedule) =>
        schedule.action.kind !== 'agent' || !this.#removingAgentRoute(schedule),
      resolveCondition: (chat, condition) => {
        if (condition.event === 'startup') return condition;
        const m = systemMessages(this.#runtime.config.locale).jobs;
        const job = this.#jobs.find(chat, condition.jobId, true);
        if (!job) throw new Error(m.notFound(condition.jobId));
        if (isFinalJobStatus(job.status))
          throw new Error(`Job ${condition.jobId} has already ended`);
        if (
          condition.event !== 'job_ended' &&
          condition.event !== 'job_question' &&
          job.provider !== runnerJobProvider
        )
          throw new Error(
            `Only runner jobs have a ${condition.event} condition`,
          );
        return { ...condition, jobId: job.id };
      },
      conditionOpen: (condition) => {
        if (condition.event === 'startup') return true;
        const job = store.getJob(condition.jobId);
        return job !== undefined && !isFinalJobStatus(job.status);
      },
      adapterAvailableSince: (id) => this.#runtime.availableSince(id),
      logError: (event, scheduleId, error) =>
        log({
          level: 'error',
          event,
          ...(scheduleId && { scheduleId }),
          error: this.#describe(error),
        }),
      mentionSyntax: (id) => this.#runtime.mentionSyntax(id),
      model: (chat) => {
        const current = this.#chatSettings.get(chat);
        const settings = store.getWorkspaceSettings(chat)?.agent;
        const agentId = current?.agentId ?? settings?.id;
        const selected =
          (agentId && this.#runtime.getAgent(agentId)) ||
          this.#runtime.defaultAgent();
        return (
          current?.model ??
          settings?.model ??
          selected?.config.model ??
          'default'
        );
      },
      isOwner: (principal) => this.#auth.isOwner(principal),
      primaryOwner: (id) => this.#auth.primaryOwner(id),
      pushFailure: (chat, attrs) => this.#schedulePushFailure(chat, attrs),
      settings: () => ({
        ...this.#runtime.config.scheduler,
        locale: this.#runtime.config.locale,
        timezone: this.#runtime.config.timezone,
      }),
    });
    this.#conditions = new ConditionWakes({
      log,
      now: () => Date.now(),
      scheduler: this.#scheduler,
      store,
      sameChat: (a, b) => {
        const left = store.resolveChat(a);
        const right = store.resolveChat(b);
        return (
          left.adapterId === right.adapterId && left.chatId === right.chatId
        );
      },
    });
    this.#previews = new Previews({
      auth: this.#auth,
      hooks: this.#hooks,
      log,
      redact: (text) => this.#runtime.redactSecrets(text),
      store,
      trace: this.#trace,
      ingress: this.#webhooks.publications,
      available: () => Boolean(this.#runtime.config.preview),
      endpoint: (chat, port) => this.#execution.endpoint(chat, port),
      maxTtlMinutes: () => this.#runtime.config.preview?.maxTtlMinutes ?? 60,
    });
    this.#tasks = new Tasks({
      chatSettings: this.#chatSettings,
      approvalWithdrawn: (id, replaced) =>
        void this.#closeWithdrawnApproval(id, replaced),
      revision: updates?.connection.hello.sha ?? '',
      now,
      schedule,
      workspace,
      toolDetails,
      store,
      auth: this.#auth,
      trace: this.#trace,
      hooks: this.#hooks,
      context,
      memory: this.#memory,
      parallelWrites,
      backend,
      canCompact: (chat, userId) =>
        this.#operators.has(chat, userId, '/compact'),
      approvalWaitMs,
      classifierTimeoutMs,
      sourceEditDelayMs,
      hasSystemGrant: ({ adapterId, userId }, item) =>
        this.#operators.hasSystem(adapterId, userId, item),
      operatorGrants: (chat, userId) =>
        this.#operators.effectiveItems(chat, userId),
      canManageMemory: (chat, userId) =>
        this.#operators.has(chat, userId, 'memory'),
      rulesGrant: (chat, userId, grantId) =>
        this.#operators.grant(chat, userId, 'rules', grantId),
      scope,
      summarize: (job) => {
        if (!summary) this.#summaries.enqueue(job);
      },
      notifyOwner: (text, category) =>
        this.#notifyOwner(text, category ?? 'plugin.notice'),
      ownerDirectMessage: (chat) =>
        isWorkChat(chat)
          ? this.#tickets.ownerDirect(chat)
          : this.#ownerRoute(chat.adapterId),
      outbound: this.#outbound,
      pluginsReady: async () => {
        await this.#startupHooksDone.promise;
        await this.#configHooksDone;
      },
      runtime: this.#runtime,
      execution: this.#execution,
      jobs: this.#jobs,
      platformOf: (chat, adapter) => {
        const origin = this.#tickets.originChat(chat);
        // A ticket turn replies on the platform its work adapter was made for.
        const replies =
          adapter instanceof WorkAdapter ? adapter.platform() : undefined;
        const platform =
          replies ?? (origin && this.#runtime.getAdapter(origin.adapterId));
        return (
          (origin || platform) && {
            ...(platform && { adapter: platform }),
            ...(origin && { chat: origin }),
          }
        );
      },
      ticketContext: (chat, trigger, sender) =>
        this.#tickets.context(chat, trigger, sender),
      replyRecorded: (taskId, chat, seq) =>
        this.#tickets.replyRecorded(taskId, chat, seq),
      taskFinished: (taskId) => this.#tickets.taskFinished(taskId),
      stickers: this.#stickers,
      stopExec: (chat, taskId, taskOnly) =>
        this.#execution.stopTask(chat, taskId, taskOnly),
      log,
      services: (webAllowed) =>
        registry.services(
          this.#runtime.config,
          webAllowed,
          (name) => this.#runtime.pluginToolsEnabled(name),
          getWorkspaceService,
        ),
      pluginTools: () => [
        ...(this.#runtime.config.preview && this.#runtime.config.ingress
          ? this.#previews.tools()
          : []),
        ...registry
          .enabled(this.#runtime.config)
          .flatMap((plugin) =>
            this.#runtime.pluginToolsEnabled(plugin.name)
              ? (plugin.tools ?? [])
              : [],
          ),
      ],
      createTools: async (hasService, webAllowed) => {
        const config = this.#runtime.config;
        const results = await Promise.all(
          registry.enabled(config).map(async (plugin) => {
            if (!this.#runtime.pluginToolsEnabled(plugin.name)) return [];
            const options = config.plugins?.[plugin.name];
            if (!options || !plugin.createTools) return [];
            try {
              return await plugin.createTools({
                hasService,
                isOwner: (principal) => this.#auth.isOwner(principal),
                options,
                runtimeDir: pluginRuntimeDir(workspace, plugin.name),
                logError: (step, error) =>
                  log({
                    level: 'error',
                    event: 'plugin.error',
                    kind: plugin.name,
                    step,
                    error: this.#describe(error),
                  }),
                warn: (step, reason) =>
                  log({
                    level: 'warn',
                    event: 'plugin.warning',
                    kind: plugin.name,
                    step,
                    reason,
                  }),
                workspace,
                webAllowed,
              });
            } catch (error) {
              log({
                level: 'warn',
                event: 'plugin.tools_unavailable',
                kind: plugin.name,
                error: this.#describe(error),
              });
              return [];
            }
          }),
        );
        return results.flat();
      },
      createTaskTools: async (ctx, registerDispose) => {
        const config = this.#runtime.config;
        const results = await Promise.all(
          registry.enabled(config).map(async (plugin) => {
            if (
              !plugin.createTaskTools ||
              (ctx.deferredTool !== undefined &&
                !plugin.deferredTaskTools?.includes(ctx.deferredTool)) ||
              !this.#runtime.pluginToolsEnabled(plugin.name)
            )
              return [];
            try {
              const contribution = await plugin.createTaskTools({
                ...ctx,
                log: (entry) => log({ ...entry, taskId: ctx.taskId }),
                reloadConfig: () => this.#reload(),
                updateOptions: (update) =>
                  updateSettings(workspace, registry, (current) => {
                    ctx.signal.throwIfAborted();
                    const options = current.plugins?.[plugin.name];
                    if (!options || !registry.isEnabled(current, plugin))
                      throw new ToolFailure('The workspace plugin is disabled');
                    return update(
                      options,
                      Object.keys(current.web?.routes ?? {}),
                    );
                  }),
                options: config.plugins?.[plugin.name] ?? {},
                runtimeDir: pluginRuntimeDir(workspace, plugin.name),
              });
              if (contribution.dispose)
                registerDispose(contribution.dispose.bind(contribution));
              return contribution.tools;
            } catch (error) {
              log({
                level: 'warn',
                event: 'plugin.task_tools_unavailable',
                kind: plugin.name,
                error: this.#describe(error),
              });
              return [];
            }
          }),
        );
        return results.flat();
      },
      mediaExtractors: () =>
        registry.enabled(this.#runtime.config).flatMap((plugin) => {
          const options = this.#runtime.config.plugins?.[plugin.name];
          if (
            !options ||
            !plugin.mediaExtractors ||
            !this.#runtime.pluginToolsEnabled(plugin.name)
          )
            return [];
          try {
            return [...plugin.mediaExtractors({ options, workspace })];
          } catch (error) {
            log({
              level: 'warn',
              event: 'plugin.media_extractors_unavailable',
              kind: plugin.name,
              error: this.#describe(error),
            });
            return [];
          }
        }),
      tools: [
        ...this.#scheduler.tools(),
        ...(updates?.connection.connected
          ? [
              {
                name: 'system.check_update',
                description:
                  'Check the configured branch for a framework update and return the running revision. A `latest` that starts with `running` means up to date; `busy` means a check or update is already running, and a deployment it leads to wakes this chat with its final result. Tell the chat the result yourself. The gateway sends any deployment approval to the owner. To do something after the update restarts the gateway, such as testing the change, leave it as a schedule.create condition wake-up with event startup before the update, not as something to remember.',
                schema: {
                  type: 'object',
                  properties: {},
                  additionalProperties: false,
                },
                run: async (_args, { taskId }) => ({
                  ...(await updates.connection.request('check', {
                    requesterTask: taskId,
                  })),
                  running: updates.connection.hello.sha.slice(0, 7),
                }),
              } satisfies import('@tsugimori/plugin-sdk').ToolDefinition,
            ]
          : []),
        ...historyTools({
          isOwner: (principal) => this.#auth.isOwner(principal),
          ownerOnly: () =>
            systemMessages(this.#runtime.config.locale).otherChatsOwnerOnly,
          sourcePrefix: (taskId) => this.#tasks.historySource(taskId),
          store,
          timezone: () => this.#runtime.config.timezone,
        }),
        ...guideTools({ context, log, workspace }),
        systemConfigureTool({
          config: () => this.#runtime.config,
          validate: (config) => {
            parseConfig(serializeConfig(config), registry);
          },
          apply: async (request, changes) => {
            if (changes.length) {
              try {
                await updateSettings(workspace, registry, (config) => {
                  applyChanges(config, changes);
                });
              } catch (error) {
                if (error instanceof ConfigError)
                  throw new ToolFailure(error.message);
                throw error;
              }
              if (!(await this.#reload()))
                throw new ToolFailure(
                  'The settings were saved and apply after the running removal finishes.',
                );
            }
            let clearedChats = 0;
            if (request.clearChatOverrides)
              for (const record of store.listChats())
                if (
                  record.agentId !== null ||
                  record.model !== null ||
                  record.thinking !== null ||
                  record.serviceTier !== null
                ) {
                  store.setChatRoute(
                    record,
                    {
                      agentId: null,
                      model: null,
                      serviceTier: null,
                      thinking: null,
                    },
                    true,
                  );
                  clearedChats++;
                }
            return {
              changed: changes.map(({ path }) => path.join('.')),
              ...(request.clearChatOverrides && { clearedChats }),
            };
          },
        }),
        contentWriteTool(workspace),
        rulesWriteTool(
          workspace,
          () => !this.#runtime.disabled('workspace.record'),
          this.#parallelWrites,
        ),
        workspaceEditTool(
          workspace,
          (principal) => this.#auth.isOwner(principal),
          store,
          this.#trace,
          ({ adapterId, userId }) =>
            this.#operators.hasSystem(adapterId, userId, 'workspace'),
        ),
        ...this.#execution.workspaceTools(),
        ...this.#jobs.tools(),
        ...runnerTools({
          gh: this.#runnerGh,
          hub: this.#runners,
          isOwner: (principal) => this.#auth.isOwner(principal),
          jobs: this.#jobs,
          locale: () => this.#runtime.config.locale,
          redact: (text) => toolDetails.redactor()(text),
          relay: this.#runnerRelay,
          store,
          target: (job) => this.#jobAddress(job),
          reviews: this.#tickets,
          ticketAvailable: (ticket, task) =>
            this.#tickets.available(ticket, task),
          trace: this.#trace,
        }),
        ...this.#tickets.tools(),
        {
          name: 'task.stop',
          deferred: {
            summary:
              'Stop another running or queued task in this chat (e.g. "stop that", "cancel the earlier request", "forget what I asked before").',
          },
          description:
            'Stop another task that is running or queued in this chat, by a taskId from the running tasks in your context. Use it when the new message replaces or cancels that task’s request. Tasks started by the person you are answering can always be stopped; other people’s tasks and scheduled tasks need the same right as /stop.',
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              taskId: { type: 'string', minLength: 1, maxLength: 64 },
            },
            required: ['taskId'],
          },
          run: (args, { chat, principal, taskId: byTaskId }) => {
            const { taskId } = args as { taskId: string };
            if (taskId === byTaskId)
              return Promise.resolve({
                taskId,
                stopped: false,
                reason: 'self',
              });
            const result = this.#tasks.stop(
              chat,
              principal,
              this.#auth.isOwner(principal) ||
                this.#operators.has(chat, principal.userId, '/stop'),
              { byTaskId, taskId },
            );
            return Promise.resolve(
              typeof result === 'object'
                ? { taskId, stopped: true }
                : {
                    taskId,
                    stopped: false,
                    reason: result === 'denied' ? 'not-allowed' : 'not-found',
                  },
            );
          },
        },
      ],
    });
    this.#backgroundMemory = new BackgroundMemory({
      chatSettings: this.#chatSettings,
      revision: updates?.connection.hello.sha ?? '',
      auth: this.#auth,
      canStart: () => !this.#updatesBlocked(),
      hooks: this.#hooks,
      log,
      memory: this.#memory,
      now,
      route: (chat, record) => this.#tasks.route(chat, record),
      runtime: this.#runtime,
      store,
      timezone: () => this.#runtime.config.timezone,
      toolDetails,
      trace: this.#trace,
      workspace,
    });
    this.#replyReviewer = new ReplyReviewer({
      revision: updates?.connection.hello.sha ?? '',
      auth: this.#auth,
      canStart: () => !this.#updatesBlocked(),
      config: () => this.#runtime.config,
      hooks: this.#hooks,
      log,
      now,
      runtime: this.#runtime,
      store,
      tasks: this.#tasks,
      tickets: this.#tickets,
      timezone: () => this.#runtime.config.timezone,
      toolDetails,
      trace: this.#trace,
      workspace,
    });
  }

  async start(initial?: WorkspaceConfig) {
    if (this.#state !== 'new') throw new Error('Gateway can only start once');
    this.#state = 'starting';
    this.#startedAt = Date.now();
    const { store, workspace, log } = this.#deps;
    const snapshot = initial ?? (await loadConfig(workspace, this.#registry));
    this.#startup = {
      ...(await readStartupState(workspace)),
      revision: this.#deps.updates?.connection.hello.sha ?? '',
    };
    this.#startUpdates();
    if (this.#isStopping()) return;
    store.interruptTasks(Date.now());
    this.#jobs.interrupt();
    this.#runners.start();
    const cleanupWarning = (error?: unknown) =>
      log({
        level: 'warn',
        event: 'web.media_cleanup_failed',
        ...(error !== undefined && { error: this.#describe(error) }),
      });
    void cleanupStaleMedia(
      workspace,
      snapshot.config.web?.media?.cleanupDelayMs ?? defaultMediaCleanupDelayMs,
      (id) => {
        const status = store.getTask(id)?.status;
        return (
          status === 'running' || status === 'queued' || status === 'sending'
        );
      },
      () => cleanupWarning(),
    ).catch(cleanupWarning);
    const startupUpdates = new EnvironmentChecks(
      this.#deps.setup,
      workspace,
    ).updateAtStartup(
      snapshot,
      this.#registry,
      this.#startupUpdates.signal,
      (kind, error) =>
        log({
          level: 'warn',
          event: 'plugin.startup_update_failed',
          kind,
          error: this.#describe(error),
        }),
    );
    this.#initialApply = this.#apply(snapshot);
    try {
      await this.#initialApply;
    } finally {
      this.#initialApply = undefined;
    }
    if (this.#isStopping()) return;
    this.#closeWatch = watch(workspace, this.#registry, {
      current: snapshot,
      onConfig: async () => {
        if (this.#state !== 'running') return;
        if (await this.#reload()) {
          log({ level: 'info', event: 'config.reloaded' });
          await this.#reportFailures();
        }
      },
      onError: (error) =>
        log({
          level: 'error',
          event: 'config.reload_failed',
          reason: error instanceof ConfigError ? error.message : undefined,
          error: this.#describe(error),
        }),
    });
    if (this.#isStopping()) return;
    this.#state = 'running';
    void startupUpdates.then((updated) =>
      this.#recheckAfterStartupUpdates(updated),
    );
    // A chat that waits for the result of the update that may have restarted
    // the gateway gets its startup wake-up in the same turn as that result.
    const deployment =
      store.unreportedDeployment(deploymentAction)?.continuation;
    this.#conditions.startup(
      Date.now(),
      deployment?.kind === 'deployment' ? (deployment.watchers ?? []) : [],
    );
    this.#scheduleStartupHoldExpiry();
    this.#scheduleRecordPrune(60_000);
    this.#scheduleLoginExpiryCheck(0);
    this.#scheduler.start();
    void this.#jobs.deliverPending();
    try {
      migrateScheduleApprovalSummaries({
        locale: this.#runtime.config.locale,
        log,
        now: Date.now(),
        redact: this.#redact,
        store,
      });
    } catch (error) {
      // Unrecorded, so the next start tries again; the old summaries still show.
      log({
        level: 'warn',
        event: 'approval.schedule_summary_migration_failed',
        error: this.#describe(error),
      });
    }
    // Free-text ticket projects become registered projects once; a failed
    // lookup is logged and retried at the next start.
    void this.#projects.migrateTicketProjects().catch((error: unknown) =>
      log({
        level: 'warn',
        event: 'ticket.project_migration_failed',
        error: this.#describe(error),
      }),
    );
    this.#backgroundMemory.start();
    this.#replyReviewer.start();
    this.#webhooks.start();
    // Failures are logged by the hub and retried on the next pairing.
    void this.#runners
      .attach(this.#webhooks, this.#runnerRoutes.signal)
      .catch(() => {});
    this.#previews.start();
    for (const note of store.dataMigrationNotes())
      log({ level: 'warn', event: 'store.data_migration', ...note });
    log({ level: 'info', event: 'gateway.started' });
    const started = this.#hooks
      .lifecycle('gateway.started')
      .finally(this.#startupHooksDone.resolve);
    this.#configUpdates = started;
    await started;
    if (this.#isStopping()) return;
    await this.#checkUpdatesAtBoot();
    this.#reportPlatformNotices();
    await this.#reportStartupNotice();
    if (!this.#updatesBlocked()) await this.#reportFailures();
  }

  #scheduleRecordPrune(delay: number) {
    this.#recordsTimer = setTimeout(() => {
      const { log, store } = this.#deps;
      try {
        const result = store.pruneRecords(
          this.#runtime.config.records?.maxBytes ?? defaultRecordsMaxBytes,
          this.#tasks.activeRecordRefs(),
        );
        if (result.bytes > 0) {
          log({ level: 'info', event: 'records.pruned', ...result });
          this.#notifyAdminReload();
        }
      } catch (error) {
        log({
          level: 'warn',
          event: 'records.prune_failed',
          error: this.#describe(error),
        });
      } finally {
        if (this.#state === 'running') this.#scheduleRecordPrune(60 * 60_000);
      }
    }, delay).unref();
  }

  /**
   * Checks when the agents' and runners' logins end, now and then hourly;
   * reading the end times calls no model.
   */
  #scheduleLoginExpiryCheck(delay: number) {
    clearTimeout(this.#loginExpiryTimer);
    this.#loginExpiryTimer = setTimeout(() => {
      void this.#checkLoginExpiry().finally(() => {
        if (this.#state === 'running')
          this.#scheduleLoginExpiryCheck(60 * 60_000);
      });
    }, delay).unref();
  }

  #checkLoginExpiry() {
    if (this.#isStopping() || this.#updatesBlocked()) return Promise.resolve();
    return this.#loginExpiry.check();
  }

  /**
   * The logins whose end is known: each agent's own, with the gateway-host
   * runners that report the same end as sharing it, and each runner's own.
   */
  async #loginExpiryTargets(): Promise<LoginExpiryTarget[]> {
    const runners = this.#deps.store.listRunners().map((runner) => ({
      runner,
      agents: this.#runners.capabilities(runner.id)?.agents ?? [],
    }));
    const targets: LoginExpiryTarget[] = [];
    for (const { id } of this.#runtime.config.agents) {
      const connector = this.#runtime.getAgent(id)?.agent;
      if (!connector?.loginExpiry) continue;
      let expiry;
      try {
        expiry = await connector.loginExpiry();
      } catch (error) {
        this.#deps.log({
          level: 'warn',
          event: 'login_expiry.read_failed',
          target: `agent/${id}`,
          error: this.#describe(error),
        });
        continue;
      }
      if (expiry.state !== 'known') continue;
      targets.push({
        kind: 'agent',
        id,
        expiresAt: expiry.expiresAt,
        sharedBy: runners
          .filter(({ agents }) =>
            agents.some(
              (agent) =>
                agent.login === 'shared' &&
                agent.loginExpiresAt === expiry.expiresAt,
            ),
          )
          .map(({ runner }) => runner.id),
      });
    }
    for (const { runner, agents } of runners)
      for (const agent of agents)
        if (agent.login !== 'shared' && agent.loginExpiresAt !== undefined)
          targets.push({
            kind: 'runner',
            id: runner.id,
            expiresAt: agent.loginExpiresAt,
          });
    return targets;
  }

  /**
   * Sends a login expiry reminder to the owner's DM with a button that starts
   * `/setup login <id>`; the text names the command too, because the button
   * ends with the gateway process. A send that may have arrived counts as
   * sent, so the owner does not get it twice.
   */
  async #sendLoginExpiry(
    text: string,
    target: LoginExpiryTarget,
  ): Promise<LoginExpirySend> {
    const m = systemMessages(this.#runtime.config.locale).loginExpiry;
    const delivery = await this.#deliverToOwner(
      `login-expiry/${target.kind}/${target.id}`,
      async ({ adapter, address, ownerId }) => {
        const message = {
          chatId: address.chatId,
          threadId: address.threadId,
          parseTextMentions: false,
          ...chatSetupText(text),
        };
        if (!supportsChoices(adapter)) {
          await this.#outbound.send(adapter, message);
          return;
        }
        await this.#chatChoices.send(
          adapter,
          message,
          ownerId,
          [{ value: 'login', label: m.button }],
          (_choice, finish, event) =>
            this.#setupButton(
              adapter,
              address,
              event,
              `login ${target.id}`,
              finish,
              'login_expiry',
            ),
          { owners: true },
        );
      },
    );
    return delivery.status === 'sent' || delivery.status === 'delivery_unknown'
      ? 'sent'
      : 'undelivered';
  }

  /** Runs `/setup <args>` for the owner who pressed a DM button. */
  async #setupButton(
    adapter: PlatformAdapter,
    address: { chatId: string; threadId?: string },
    event: Extract<PlatformInboundEvent, { type: 'callback' }>,
    args: string,
    finish: (text: FinishText) => Promise<void>,
    source: string,
  ) {
    const message: InboundMessage = {
      type: 'message',
      chatId: address.chatId,
      ...(address.threadId !== undefined && { threadId: address.threadId }),
      chatKind: 'dm',
      messageId: event.messageId,
      userId: event.userId,
      text: `/setup ${args}`,
      at: this.#now(),
    };
    const chat = { adapterId: adapter.id, chatId: address.chatId };
    await this.#trace.span(
      'trigger.command',
      { ...chat, command: 'setup', source },
      () =>
        this.#command(
          adapter,
          chat,
          message,
          // `/setup` reads no message sequence.
          0,
          this.#auth.isOwner({ adapterId: adapter.id, userId: event.userId }),
          { name: 'setup', args },
          { address: event, finish },
        ),
    );
  }

  waitForPlatformDetach(id: string) {
    return this.#runtime.waitForPlatformDetach(id);
  }

  /**
   * Reloads the configuration and restarts the login target. `write` runs
   * first in the same queued config update, so the config watcher never
   * applies the files between the login's write and its reload; when it
   * returns false nothing changed and the target is not restarted.
   */
  async activateLogin(
    target: RemovalTarget,
    signal?: AbortSignal,
    write?: () => Promise<boolean>,
  ) {
    if (this.#updatesBlocked())
      throw new SetupError('A framework update is in progress.');
    let changed = true;
    const reloaded = await this.#reload(undefined, {
      target,
      signal,
      write:
        write &&
        (async () => {
          changed = await write();
          return changed;
        }),
    });
    if (!changed) return;
    const { category, id } = target;
    // The gateway-host runner follows this login: it reports the new one now
    // instead of at its hourly check.
    if (category === 'agent') this.#runners.checkLocalAgents();
    if (!reloaded)
      throw new SetupError(
        systemMessages(this.#runtime.config.locale).setup.loginActivationFailed,
      );
    const entries =
      category === 'agent'
        ? this.#runtime.config.agents
        : this.#runtime.config.platforms;
    if (entries.find((entry) => entry.id === id)?.enabled === false) return;
    const attached =
      category === 'agent'
        ? this.#runtime.getAgent(id)
        : this.#runtime.getAdapter(id);
    if (signal && !attached)
      throw new SetupError(
        systemMessages(this.#runtime.config.locale).setup.loginActivationFailed,
      );
    // The new process may use a new profile or a different provider account.
    if (signal && category === 'agent') this.#deps.store.clearAgentSessions(id);
  }

  #reload(
    removal?: { current: Config; next: Config; plan: RemovalPlan },
    login?: {
      signal?: AbortSignal;
      target: RemovalTarget;
      write?: () => Promise<boolean>;
    },
  ) {
    const work = this.#configUpdates.then(() =>
      this.#trace.span('config.reload', {}, async () => {
        // Nothing changed, so nothing needs a reload.
        if (login?.write && !(await login.write())) return true;
        if (!removal && this.#activeRemoval) {
          this.#reloadPending = true;
          return false;
        }
        // Ingress setup saves its verified settings outside this queue; a
        // snapshot read before such a save must not undo it.
        const verifiedSaves = this.#webhooks.verifiedSaves;
        const snapshot = await loadConfig(this.#deps.workspace, this.#registry);
        if (removal && !isDeepStrictEqual(snapshot.config, removal.current))
          throw new SetupError(removalMessages(removal.plan.locale).changed);
        if (removal) {
          this.#reloadPending = true;
          await this.#apply(
            { ...snapshot, config: removal.next },
            removal.plan,
            undefined,
            verifiedSaves,
          );
        } else {
          login?.signal?.throwIfAborted();
          await this.#apply(snapshot, undefined, login, verifiedSaves);
        }
        return true;
      }),
    );
    // Each caller handles its reload failure. Keep the queue available for the next configuration.
    this.#configUpdates = work.then(
      () => {},
      () => {},
    );
    return work;
  }

  async #apply(
    snapshot: WorkspaceConfig,
    removal?: RemovalTarget,
    login?: { signal?: AbortSignal; target: RemovalTarget },
    verifiedSaves?: number,
  ) {
    const previous =
      this.#state === 'running' ? this.#runtime.config : undefined;
    const hooksDone = Promise.withResolvers<void>();
    this.#configHooksDone = hooksDone.promise;
    this.#applyingConfig = true;
    this.#platformAttachedDuringApply = false;
    try {
      await this.#expiry;
      await this.#runtime.apply(
        snapshot,
        removal,
        () =>
          this.#webhooks.configure(
            snapshot,
            this.#state === 'running',
            verifiedSaves,
          ),
        login,
      );
      const { config } = this.#runtime;
      if (previous?.exec?.network?.mode !== config.exec?.network?.mode)
        await this.#completeExpiredApprovals(
          this.#tasks.cancelStaleSandboxApprovals(),
          'sandbox-mode-changed',
        );
      await this.#routes.configure(config.web?.routes);
      const owned = new Set(Object.keys(config.owner));
      for (const { id, kind } of config.platforms)
        if (configuredOwners(config, id, kind)) owned.add(id);
      for (const id of owned) this.#deps.store.deletePairingCode(id);
      this.#commandMenus.refresh();
      this.#restoreApprovalPrompts();
      if (previous)
        await this.#hooks.lifecycle(
          'gateway.stopping',
          previous.plugins ?? {},
          (name) =>
            !this.#registry
              .enabled(config)
              .some((plugin) => plugin.name === name),
        );
      this.#pluginsConfigured = true;
      await this.#hooks.lifecycle('config.applied');
      // Runners follow the Claude CLI version the gateway runs.
      const claudeCli = this.#registry.workspaceService('claude.cli', config);
      if (claudeCli !== this.#claudeCliWatched) {
        this.#claudeCliUnsubscribe?.();
        this.#claudeCliWatched = claudeCli;
        this.#claudeCliUnsubscribe = claudeCli?.subscribe(() =>
          this.#runners.claudeCliChanged(),
        );
      }
      this.#runners.claudeCliChanged();
    } finally {
      hooksDone.resolve();
      this.#configHooksDone = undefined;
      this.#applyingConfig = false;
    }
    if (this.#state === 'running') {
      this.#notifyAdminReload();
      this.#scheduler.tick();
      void this.#jobs.deliverPending();
      this.#reportPlatformNotices();
      const { config } = this.#runtime;
      const checkMinutes = this.#updateCheckMinutes();
      if (
        checkMinutes !==
        (previous?.update?.checkMinutes ?? defaultUpdateCheckMinutes)
      )
        void this.#deps.updates?.connection
          .request('scheduleChecks', { checkMinutes })
          .catch((error: unknown) =>
            this.#deps.log({
              level: 'warn',
              event: 'update.schedule_failed',
              error: this.#describe(error),
            }),
          );
      if (
        this.#platformAttachedDuringApply ||
        (previous &&
          (previous.notifications.startup !== config.notifications.startup ||
            !isDeepStrictEqual(previous.owner, config.owner)))
      )
        void this.#reportStartupNotice();
    }
  }

  get ingress() {
    return this.#webhooks.publications;
  }

  webhookInfo(platformId?: string) {
    return {
      status: this.#webhooks.status(),
      paths: this.#webhooks.paths(),
      attached:
        platformId !== undefined && !!this.#runtime.getAdapter(platformId),
    };
  }

  /**
   * A startup install can supply what a failed check missed, such as browser
   * builds for a new Playwright release, so check again to restore the
   * plugin's tools and status without waiting for /doctor.
   */
  async #recheckAfterStartupUpdates(updated: readonly string[]) {
    const targets = new Set(updated.map((name) => `plugin/${name}`));
    if (
      this.#state !== 'running' ||
      !this.#runtime.environmentReports.some(
        ({ status, target }) => status === 'fail' && targets.has(target),
      )
    )
      return;
    try {
      await this.doctor();
    } catch (error) {
      this.#deps.log({
        level: 'warn',
        event: 'plugin.startup_recheck_failed',
        kind: updated.join(', '),
        error: this.#describe(error),
      });
    }
  }

  doctor() {
    const work = this.#configUpdates.then(async () => {
      if (this.#state !== 'running')
        throw new SetupError('The gateway is not ready.');
      const reports = await this.#runtime.doctor();
      this.#notifyAdminReload();
      void this.#checkLoginExpiry();
      return reports;
    });
    this.#configUpdates = work.then(
      () => {},
      () => {},
    );
    return work;
  }

  /** `install.sh` pairs the gateway-host runner through the control socket. */
  runnerPairing() {
    return this.#runnerSetup.pairHere({
      adapterId: 'cli',
      userId: 'installer',
    });
  }

  async promptReport() {
    const platforms = await Promise.all(
      this.#runtime.adapterIds.map(async (id) => {
        const adapter = this.#runtime.getAdapter(id);
        return adapter
          ? [
              platformPromptSizes(
                id,
                await this.#tasks.toolInventories(adapter),
              ),
            ]
          : [];
      }),
    );
    return buildPromptReport(
      this.#deps.store,
      platforms.flat(),
      this.#runtime.config.context.summary?.enabled !== false,
      (chat) => {
        const { selected } = this.#tasks.route(chat);
        return selected
          ? (selected.config.compactAt ?? defaultCompactAt)
          : null;
      },
    );
  }

  /** Measures the answered turns of the last `days` days against the speed targets. */
  speedReport(days: number) {
    const until = this.#now();
    const since = until - days * 86_400_000;
    return buildSpeedReport(this.#deps.store.listSpeedTurns(since), {
      days,
      since,
      until,
    });
  }

  #notifyAdminReload() {
    if (this.#state !== 'running') return;
    for (const listener of this.#adminReload) {
      try {
        listener({ kind: 'reload' });
      } catch (error) {
        this.#deps.log({
          level: 'error',
          event: 'admin.listener_failed',
          error: this.#describe(error),
        });
      }
    }
  }

  removeInstance(plan: RemovalPlan, actor?: string, adapterId?: string) {
    if (
      this.#activeRemoval ||
      this.#updatesBlocked() ||
      this.#state !== 'running'
    )
      throw new SetupError(removalMessages(plan.locale).busy);
    const work = this.removal
      .execute(plan, {
        actor,
        adapterId,
        detach: async (current, next) => {
          await this.#reload({ current, next, plan });
          if (plan.category === 'platform') {
            this.#chatRemoval.stop(plan.id);
            await this.#chatSetup.detach(plan.id);
            const inbound = [...this.#inbound]
              .filter(([, id]) => id === plan.id)
              .map(([job]) => job);
            await Promise.allSettled(inbound);
            await this.#commandMenus.detach(plan.id);
            await this.#scheduler.idle(plan.id);
            const deliveries = [...this.#ownerDeliveries]
              .filter(([, id]) => id === plan.id)
              .map(([job]) => job);
            await Promise.allSettled(deliveries);
            await this.#startupNotice;
            await this.#platformNotifications.get(plan.id);
            await this.#migratedPrompts.get(plan.id);
          }
        },
      })
      .finally(() => {
        this.#activeRemoval = undefined;
        this.#scheduler.tick();
        if (this.#reloadPending && this.#state === 'running') {
          this.#reloadPending = false;
          void this.#reload().catch((error: unknown) =>
            this.#deps.log({
              level: 'error',
              event: 'config.reload_failed',
              error: this.#describe(error),
            }),
          );
        }
      });
    this.#activeRemoval = { plan, work };
    return work;
  }

  /**
   * `/memory reorganize`: snapshots every memory file, then rewrites each
   * one in its own pass and reports the snapshot, the count and failures.
   */
  async #reorganizeMemory(
    chat: ChatRef,
    send: CommandSend,
    report: CommandSend,
    locale: Config['locale'],
  ) {
    const r = systemMessages(locale).memory.reorganize;
    const log = this.#deps.log;
    const stamp = new Date(this.#now())
      .toISOString()
      .replaceAll(':', '-')
      .replace(/\.\d+Z$/u, 'Z');
    let files: string[];
    try {
      files = await snapshotMemory(this.#deps.workspace, stamp);
    } catch (error) {
      log({
        level: 'error',
        event: 'memory.snapshot_failed',
        target: stamp,
        error: this.#describe(error),
      });
      await send(r.snapshotFailed);
      return;
    }
    log({
      level: 'info',
      event: 'memory.snapshot_saved',
      target: stamp,
      reason: `${files.length} files`,
    });
    const targets = files.map((path): ReorganizeTarget => {
      const parts = path.split(sep);
      if (parts[0] !== 'chats') return { path, global: true };
      return {
        path,
        chat: {
          adapterId: decodeURIComponent(parts[1]!),
          chatId: decodeURIComponent(parts[2]!),
        },
        filename: parts.slice(4).join('/'),
      };
    });
    await send(r.started(stamp, targets.length));
    try {
      const { done, failed, stopped } = await this.#backgroundMemory.reorganize(
        targets,
        chat,
        stamp,
      );
      await report(r.finished(stamp, done, failed, stopped));
    } catch (error) {
      log({
        level: 'error',
        event: 'memory.reorganize_failed',
        target: stamp,
        error: this.#describe(error),
      });
      await report(r.finished(stamp, 0, files, true));
    }
  }

  #removingPlatform(id: string) {
    const target = this.#activeRemoval?.plan;
    return target?.category === 'platform' && target.id === id;
  }

  #removingAgent(id: string) {
    const target = this.#activeRemoval?.plan;
    return target?.category === 'agent' && target.id === id;
  }

  #removingAgentRoute(chat: ChatRef) {
    const agent = this.#activeRemoval?.plan;
    return (
      agent?.category === 'agent' &&
      (agent.rows.routes.some(
        (ref) => ref.adapterId === chat.adapterId && ref.chatId === chat.chatId,
      ) ||
        this.#tasks.route(chat).agentId === agent.id)
    );
  }

  #updatesBlocked() {
    return this.#updateStartupHold || this.#updateDrainUntil > Date.now();
  }

  #updateCheckMinutes() {
    return (
      this.#runtime.config.update?.checkMinutes ?? defaultUpdateCheckMinutes
    );
  }

  #startUpdates() {
    const connection = this.#deps.updates?.connection;
    if (!connection) return;
    connection.handlers = {
      status: () => this.#updateStatus(),
      propose: async (proposal) => {
        if (!proposal.boot) return this.#proposeUpdate(proposal);
        const approval = this.#bootApproval;
        if (!approval || this.#bootApprovalStarted)
          throw new Error('The gateway has finished its boot update check');
        this.#bootApprovalStarted = true;
        try {
          return await this.#proposeUpdate(proposal);
        } finally {
          approval.resolve();
        }
      },
      approval: ({ id }) => this.#updateApproval(id),
      drain: ({ id, sha }) => this.#drainUpdate(id, sha),
      watch: ({ approvalId, requesterTasks }) =>
        this.#watchUpdate(approvalId, requesterTasks),
      report: ({ requesterTask, report, approvalId }) => {
        // A report with an approval is the attempt's final result.
        if (approvalId) {
          this.#deps.store.markDeploymentReported(approvalId, Date.now());
          this.#wakeUpdateWatchers(approvalId, report);
        }
        return this.#reportUpdate(report, requesterTask, approvalId).catch(
          (error: unknown) => {
            // The launcher only receives the message, so the full error stays here.
            const attrs = {
              kind: report.kind,
              ...(requesterTask && { taskId: requesterTask }),
              ...(approvalId && { approvalId }),
              error: this.#describe(error),
            };
            this.#deps.log({
              level: 'error',
              event: 'update.report_failed',
              ...attrs,
            });
            this.#trace.record('update.report_failed', attrs, 0, 'error');
            throw error;
          },
        );
      },
      resume: () => this.#releaseStartupHold(),
    };
  }

  async #endUpdateApproval(id: string) {
    const expired = this.#deps.store.expirePendingApprovals(
      deploymentAction,
      Date.now(),
      id,
    );
    await this.#completeExpiredApprovals(expired);
  }

  #releaseStartupHold() {
    clearTimeout(this.#updateStartupHoldTimer);
    const starting = this.#updateStartupHold;
    this.#updateStartupHold = false;
    this.#resumeUpdates();
    if (starting && this.#state === 'running' && !this.#bootApproval) {
      this.#reportPlatformNotices();
      void this.#reportStartupNotice();
      void this.#reportFailures();
    }
  }

  /** Releases a startup hold the launcher never ends, so messages do not wait forever. */
  #scheduleStartupHoldExpiry() {
    if (!this.#updateStartupHold) return;
    const holdMs = this.#deps.updates?.startupHoldMs ?? defaultStartupHoldMs;
    this.#updateStartupHoldTimer = setTimeout(() => {
      if (!this.#updateStartupHold || this.#isStopping()) return;
      const minutes = Math.ceil(holdMs / 60_000);
      this.#deps.log({
        level: 'warn',
        event: 'gateway.startup_hold_expired',
        durationMs: holdMs,
      });
      this.#releaseStartupHold();
      void this.#notifyOwner(
        systemMessages(this.#runtime.config.locale).startupHoldExpired(minutes),
        'gateway.startup_hold',
      );
    }, holdMs).unref();
  }

  async #checkUpdatesAtBoot() {
    const connection = this.#deps.updates?.connection;
    if (!connection) return;
    const signal = AbortSignal.any([
      this.#startupUpdates.signal,
      AbortSignal.timeout(20_000),
    ]);
    const approval = Promise.withResolvers<void>();
    this.#bootApproval = approval;
    const timedOut = () => {
      if (!this.#bootApprovalStarted || this.#startupUpdates.signal.aborted)
        approval.resolve();
    };
    signal.addEventListener('abort', timedOut, { once: true });
    this.#startupUpdates.signal.addEventListener('abort', timedOut, {
      once: true,
    });
    try {
      const { update } = await connection.request(
        'bootCheck',
        { checkMinutes: this.#updateCheckMinutes() },
        signal,
      );
      if (update) await approval.promise;
    } catch (error) {
      if (!this.#isStopping())
        this.#deps.log({
          level: 'warn',
          event: 'gateway.boot_update_check_failed',
          error: this.#describe(error),
        });
    } finally {
      this.#bootApproval = undefined;
      signal.removeEventListener('abort', timedOut);
      this.#startupUpdates.signal.removeEventListener('abort', timedOut);
    }
  }

  #updateStatus(): UpdateStatus {
    if (this.#state !== 'running' || this.#deps.updates?.ready?.() === false)
      throw new Error('Gateway is still starting');
    const { platforms, agents } = this.#runtime.config;
    return {
      agents: agents
        .filter(({ enabled }) => enabled !== false)
        .map(({ id }) => ({
          id,
          attached: Boolean(this.#runtime.getAgent(id)),
        })),
      platforms: platforms
        .filter(({ enabled }) => enabled !== false)
        .map(({ id }) => ({
          id,
          attached: Boolean(this.#runtime.getAdapter(id)),
        })),
      schemaMatches: this.#deps.store.deploymentSchemaMatches(),
      sha: this.#startup?.revision ?? '',
    };
  }

  #updateApproval(id: string): ApprovalState {
    const approval = this.#deps.store.getApproval(id);
    if (approval?.action !== deploymentAction) return { status: 'ended' };
    const automatic =
      approval.continuation?.kind === 'deployment' &&
      approval.continuation.automatic;
    const decidedBy = approval.decidedBy;
    if (
      approval.status === 'approved' &&
      approval.decidedAt !== null &&
      decidedBy !== null &&
      (automatic
        ? decidedBy === 'system'
        : this.#auth.isOwner({
            adapterId: approval.adapterId,
            userId: decidedBy,
          }) || this.#operators.has(approval, decidedBy, 'update'))
    )
      return { status: 'approved', automatic, decidedAt: approval.decidedAt };
    if (approval.status === 'pending' && (approval.expiresAt ?? 0) > Date.now())
      return { status: 'pending' };
    return { status: 'ended' };
  }

  #drainUpdate(id: string, sha: string): DrainResult {
    const { store } = this.#deps;
    if (
      this.#state !== 'running' ||
      this.#startup?.revision !== sha ||
      this.#updateApproval(id).status !== 'approved'
    )
      throw new Error('The update approval or deployed revision changed');
    if (
      this.#updateStartupHold ||
      this.#activeRemoval ||
      this.#tasks.busy ||
      this.#jobs.busy ||
      this.#scheduler.busy ||
      this.#inbound.size ||
      this.#applyingConfig ||
      store.deploymentBusy(Date.now())
    )
      return { busy: true };
    const database = store.deploymentDatabase();
    if (!isAbsolute(database))
      throw new Error('Updates require a file-backed database');
    const lease = 3 * 60_000;
    this.#updateDrainUntil = Date.now() + lease;
    clearTimeout(this.#updateDrainTimer);
    this.#updateDrainTimer = setTimeout(
      () => this.#resumeUpdates(),
      lease,
    ).unref();
    return { database };
  }

  #resumeUpdates() {
    clearTimeout(this.#updateDrainTimer);
    this.#updateDrainUntil = 0;
    if (this.#updatesBlocked() || this.#isStopping()) return;
    for (const { adapter, event } of this.#updateInbound.splice(0)) {
      if (this.#runtime.getAdapter(adapter.id) === adapter)
        void this.#receive(adapter, event);
    }
    this.#scheduler.tick();
    void this.#jobs.deliverPending();
    this.#deliverUpdateWakes();
  }

  async #proposeUpdate({
    boot,
    ...proposal
  }: UpdateProposal & { boot?: boolean }): Promise<UpdateApproval> {
    const { from, to } = proposal;
    if (
      this.#state !== 'running' ||
      this.#updatesBlocked() ||
      this.#startup?.revision !== from
    )
      throw new Error('The running gateway revision changed');
    const { store } = this.#deps;
    const automatic = store.autoUpdateEnabled();
    const existing = store.findDeploymentApproval(deploymentAction, to);
    if (existing) {
      if (
        existing.continuation?.kind === 'deployment' &&
        existing.continuation.proposal.from === from
      ) {
        const state = this.#updateApproval(existing.id);
        if (state.status === 'approved')
          return {
            id: existing.id,
            status: 'approved',
            automatic: state.automatic,
          };
        if (state.status === 'pending' && !automatic)
          return {
            id: existing.id,
            status: 'pending',
            expiresAt: existing.expiresAt!,
          };
      }
      if (!automatic || existing.status === 'denied')
        return { status: 'skipped' };
    }
    const now = Date.now();
    const expired = store.expirePendingApprovals(deploymentAction, now);
    const record = (chat: ChatRef, requester: string) => {
      const taskId = randomUUID();
      store.createTask({
        ...chat,
        id: taskId,
        agentId: null,
        createdAt: now,
        startedAt: null,
        finishedAt: now,
        model: null,
        status: 'completed',
        sourceMessageId: '',
      });
      return this.#auth.createApproval(
        chat,
        taskId,
        requester,
        { action: deploymentAction, resource: { type: 'global' } },
        { continuation: { kind: 'deployment', proposal, automatic } },
      );
    };
    const ownerChat = (route: OwnerRoute) => ({
      adapterId: route.adapter.id,
      chatId: conversationId(route.address),
    });
    if (automatic) {
      const route = this.#ownerRoute();
      const approval = record(
        route ? ownerChat(route) : { adapterId: '', chatId: '' },
        'system',
      );
      const decision = {
        status: 'approved',
        decidedBy: 'system',
        decidedAt: now,
      } as const;
      if (!store.decideApproval(approval.id, decision))
        throw new Error('The system could not record the update approval');
      const audit = {
        from,
        to,
        approvalId: approval.id,
        decidedBy: decision.decidedBy,
      };
      this.#trace.record('update.auto_approved', audit, 0);
      this.#deps.log({
        level: 'info',
        event: 'update.auto_approved',
        ...audit,
      });
      await this.#completeExpiredApprovals(expired);
      return { id: approval.id, status: 'approved', automatic };
    }
    await this.#completeExpiredApprovals(expired);
    const { locale } = this.#runtime.config;
    const { buttons } = approvalMessages(locale);
    const delivery = await this.#deliverToOwner(
      'update.approval',
      async (route) => {
        const { adapter, address } = route;
        const approval = record(ownerChat(route), route.ownerId);
        const useButtons = adapter.capabilities.inlineButtons === true;
        const text = [
          ...(boot ? [this.#startupText(this.#startup!), ''] : []),
          updatePrompt(locale, proposal, useButtons),
        ].join('\n');
        try {
          await this.#outbound.send(
            adapter,
            {
              chatId: address.chatId,
              threadId: address.threadId,
              // Outbound renders the marks as entities on an approval card.
              text,
              approval: true,
              parseTextMentions: false,
              buttons: useButtons
                ? [
                    {
                      id: approvalCallbackId(approval.id, 'approve'),
                      label: buttons.approve,
                    },
                    {
                      id: approvalCallbackId(approval.id, 'deny'),
                      label: buttons.deny,
                    },
                  ]
                : undefined,
            },
            {
              onReceipt: ({ messageId }) =>
                store.linkApproval(approval.id, messageId, {}),
            },
          );
        } catch (error) {
          store.cancelApproval(approval.id, Date.now());
          throw error;
        }
        return approval;
      },
    );
    if (delivery.status === 'no_owner_dm')
      throw new Error(
        'No owner direct message is available for the update approval',
      );
    if (delivery.status === 'delivery_unknown') {
      if (boot)
        this.#logStartupNotice(
          'delivery_unknown',
          delivery.route.adapter.id,
          delivery.error,
        );
      throw delivery.error;
    }
    if (delivery.status === 'failed') throw delivery.error;
    const approval = delivery.value;
    if (boot) this.#logStartupNotice('sent', delivery.route.adapter.id);
    return {
      id: approval.id,
      expiresAt: approval.expiresAt!,
      status: 'pending',
    };
  }

  #updateApprovalRoute(approval: ApprovalRecord) {
    const { store } = this.#deps;
    if (!approval.promptMessageId) return;
    const adapter = this.#runtime.getAdapter(approval.adapterId);
    const address = store.deliveryAddress(approval);
    if (adapter && address)
      return { adapter, address, replyTo: approval.promptMessageId };
  }

  async #reportUpdate(
    report: UpdateReport,
    taskId?: string,
    approvalId?: string,
  ) {
    const { store } = this.#deps;
    const approval = approvalId ? store.getApproval(approvalId) : undefined;
    if (approvalId && approval?.action !== deploymentAction) return;
    // A report ends the attempt, so it closes a card that is still pending.
    if (approvalId && approval?.status === 'pending')
      await this.#endUpdateApproval(approvalId);
    const continuation = approval?.continuation;
    const automatic =
      continuation?.kind === 'deployment' && continuation.automatic;
    const text = updateReportText(
      this.#runtime.config.locale,
      report,
      automatic ? continuation.proposal : undefined,
    );
    if (approvalId || !taskId) {
      // A report answers its card; without one it goes to the owner like any notice.
      const card =
        approval && !automatic
          ? this.#updateApprovalRoute(approval)
          : undefined;
      if (card)
        await this.#outbound.send(card.adapter, {
          chatId: card.address.chatId,
          threadId: card.address.threadId,
          replyTo: card.replyTo,
          parseTextMentions: false,
          text,
        });
      else await this.#notifyOwner(text, 'update.report');
      return;
    }
    const source = store.getTask(taskId);
    if (!source) return;
    const chat = store.resolveChat(source);
    const adapter = this.#runtime.getAdapter(chat.adapterId);
    const address = store.deliveryAddress(chat);
    if (!adapter || !address) return;
    await this.#outbound.send(adapter, {
      chatId: address.chatId,
      threadId: address.threadId,
      replyTo: sourceReplyTo(store, source),
      parseTextMentions: false,
      text,
    });
  }

  #reportStartupNotice(): Promise<void> | undefined {
    const startup = this.#startup;
    if (
      !startup ||
      this.#state !== 'running' ||
      this.#updatesBlocked() ||
      this.#bootApproval ||
      this.#startupNoticeOutcome === 'sent' ||
      this.#startupNoticeOutcome === 'delivery_unknown'
    )
      return;
    if (this.#startupNotice)
      return this.#startupNotice.then(() => this.#reportStartupNotice());
    this.#startupNotice = this.#deliverStartupNotice(startup)
      .catch((error: unknown) =>
        this.#logStartupNotice('failed', undefined, error),
      )
      .finally(() => {
        this.#startupNotice = undefined;
      });
    return this.#startupNotice;
  }

  #startupText(startup: StartupState) {
    const messages = systemMessages(this.#runtime.config.locale);
    const text = messages.startup(
      startup.revision.slice(0, 7),
      startup.previousStop,
    );
    return this.#deps.updates?.connection.hello.bootloaderOutdated
      ? text + '\n\n' + messages.bootloaderOutdated(installCommand)
      : text;
  }

  async #deliverStartupNotice(startup: StartupState) {
    if (!this.#runtime.config.notifications.startup) {
      this.#logStartupNotice('disabled');
      return;
    }
    const delivery = await this.#deliverToOwner(
      'gateway.startup_notice',
      ({ adapter, address }) =>
        this.#outbound.send(adapter, {
          chatId: address.chatId,
          threadId: address.threadId,
          parseTextMentions: false,
          ...chatSetupText(this.#startupText(startup)),
        }),
    );
    if (delivery.status === 'no_owner_dm')
      this.#logStartupNotice('no_owner_dm');
    else if (delivery.status === 'failed')
      this.#logStartupNotice('failed', undefined, delivery.error);
    else
      this.#logStartupNotice(
        delivery.status,
        delivery.route.adapter.id,
        delivery.status === 'delivery_unknown' ? delivery.error : undefined,
      );
  }

  /**
   * The owner's DM on every configured platform, in config order, so the
   * first configured platform is the primary channel. A message raised by a
   * request in a chat on `origin` tries that platform first when
   * `notifications.privatePlatform` is `origin`. Platforms that cannot take a
   * private owner message carry the reason instead of a route.
   */
  #ownerRoutes(
    origin?: string,
  ): (
    | { adapterId: string; reason: OwnerRouteSkip }
    | { adapterId: string; route: OwnerRoute }
  )[] {
    const { notifications, platforms } = this.#runtime.config;
    const ordered =
      origin !== undefined && notifications.privatePlatform === 'origin'
        ? [...platforms].sort(
            (a, b) => Number(b.id === origin) - Number(a.id === origin),
          )
        : platforms;
    return ordered.map(({ id: adapterId }) => {
      const adapter = this.#runtime.getAdapter(adapterId);
      if (!adapter) return { adapterId, reason: 'not_running' };
      if (this.#removingPlatform(adapterId))
        return { adapterId, reason: 'removing' };
      if (adapter.capabilities.outboundPush === 'none')
        return { adapterId, reason: 'no_push' };
      const ownerId = this.#auth.primaryOwner(adapterId);
      if (!ownerId) return { adapterId, reason: 'no_owner' };
      const address = ownerDirectMessage(this.#deps.store, adapterId, ownerId);
      if (!address) return { adapterId, reason: 'no_owner_dm' };
      return {
        adapterId,
        route: {
          adapter,
          ownerId,
          address: { chatId: address.chatId, threadId: address.threadId },
        },
      };
    });
  }

  /** The owner's DM on the first platform, in {@link #ownerRoutes} order, that has one. */
  #ownerRoute(origin?: string) {
    for (const entry of this.#ownerRoutes(origin))
      if ('route' in entry) return entry.route;
  }

  /**
   * Delivers a private owner message through the primary platform and falls
   * back to the next configured platforms. Every platform passed over and
   * every failed send is logged in full. A send that may have arrived stops
   * the fallback, so the owner does not get the message twice.
   */
  async #deliverToOwner<T>(
    target: string,
    send: (route: OwnerRoute) => Promise<T>,
    origin?: string,
  ): Promise<OwnerDelivery<T>> {
    const passed: { adapterId: string; reason: OwnerRouteSkip }[] = [];
    let failure: { error: unknown } | undefined;
    const logPassed = () => {
      for (const { adapterId, reason } of passed.splice(0))
        this.#deps.log({
          level: 'warn',
          event: 'gateway.owner_route_skipped',
          target,
          adapterId,
          reason,
        });
    };
    for (const entry of this.#ownerRoutes(origin)) {
      if (!('route' in entry)) {
        passed.push(entry);
        continue;
      }
      logPassed();
      const { route } = entry;
      const job = send(route);
      const settled = job.then(
        () => {},
        () => {},
      );
      this.#ownerDeliveries.set(settled, route.adapter.id);
      void settled.finally(() => this.#ownerDeliveries.delete(settled));
      try {
        return { status: 'sent', route, value: await job };
      } catch (error) {
        const unknown = deliveryMayHaveSucceeded(error);
        this.#deps.log({
          level: 'warn',
          event: 'gateway.owner_delivery_failed',
          target,
          adapterId: route.adapter.id,
          outcome: unknown ? 'delivery_unknown' : 'failed',
          error: this.#describe(error),
        });
        if (unknown) return { status: 'delivery_unknown', route, error };
        failure = { error };
      }
    }
    logPassed();
    if (failure) return { status: 'failed', error: failure.error };
    this.#deps.log({
      level: 'warn',
      event: 'gateway.owner_delivery_failed',
      target,
      reason: 'no_owner_dm',
    });
    return { status: 'no_owner_dm' };
  }

  /** Sends a private notice to the owner; failures are logged, not thrown. */
  async #notifyOwner(text: string, target: string) {
    await this.#deliverToOwner(target, ({ adapter, address }) =>
      this.#outbound.send(adapter, {
        chatId: address.chatId,
        threadId: address.threadId,
        parseTextMentions: false,
        ...chatSetupText(text),
      }),
    );
  }

  /** Sends a private setup code to the owner without recording it in history. */
  async #sendOwnerSecret(text: string, target: string, origin: string) {
    const delivery = await this.#deliverToOwner(
      target,
      async ({ adapter, address }) => {
        const sent = await this.#outbound.sendSecret(adapter, {
          chatId: address.chatId,
          threadId: address.threadId,
          ...chatSetupText(text),
        });
        if (!sent)
          throw new Error(
            `The private message to the owner on ${adapter.id} failed`,
          );
      },
      origin,
    );
    return delivery.status === 'sent';
  }

  #logStartupNotice(
    outcome: StartupNoticeOutcome,
    adapterId?: string,
    error?: unknown,
  ) {
    if (this.#startupNoticeOutcome === outcome) return;
    this.#startupNoticeOutcome = outcome;
    this.#deps.log({
      level:
        outcome === 'delivery_unknown' || outcome === 'failed'
          ? 'warn'
          : 'info',
      event: 'gateway.startup_notice',
      outcome,
      ...(adapterId && { adapterId }),
      ...(error !== undefined && { error: this.#describe(error) }),
    });
  }

  /** Logs an error that a host component, such as the admin server, handled, in full with secrets removed. */
  logError(event: string, error: unknown) {
    this.#deps.log({ level: 'error', event, error: this.#describe(error) });
  }

  /** Describes an error in full for logs and traces, with configured secrets removed. */
  #describe(error: unknown) {
    return describeError(error, (text) => this.#runtime.redactSecrets(text));
  }

  #reportFailures() {
    if (
      this.#environmentNotification ||
      this.#isStopping() ||
      this.#updatesBlocked()
    )
      return this.#environmentNotification;
    const { locale } = this.#runtime.config;
    const failures = failureText(this.#runtime.environmentReports, locale, {
      withCause: true,
    });
    // Without an owner DM the report waits until one becomes available.
    if (!failures || !this.#ownerRoute()) return;
    this.#environmentNotification = this.#notifyOwner(
      `${systemMessages(locale).environment}\n${failures}`,
      'environment',
    );
    return this.#environmentNotification;
  }

  #reportPlatformNotices() {
    if (this.#isStopping() || this.#applyingConfig || this.#updatesBlocked())
      return;
    // Notices wait until the owner has a DM on some platform.
    if (!this.#ownerRoute()) return;
    for (const id of this.#runtime.pendingPlatformNotices) {
      if (this.#platformNotifications.has(id)) continue;
      const batch = this.#runtime.takePlatformNotices(id);
      const job = this.#sendPlatformNotices(id, batch).finally(() => {
        this.#platformNotifications.delete(id);
        this.#reportPlatformNotices();
      });
      this.#platformNotifications.set(id, job);
    }
  }

  #sendPlatformNotices(id: string, notices: PlatformNotice[]) {
    const { locale } = this.#runtime.config;
    const m = systemMessages(locale);
    const text = notices
      .map((notice) => {
        if (notice.kind === 'environment')
          return `${m.environment}\n${failureText([notice.report], locale, { withCause: true })}`;
        return notice.kind === 'unavailable'
          ? m.platformUnavailable(id)
          : m.platformRecovered(id);
      })
      .join('\n');
    return this.#notifyOwner(text, `platform/${id}`);
  }

  async idle() {
    while (this.#inbound.size) await Promise.allSettled(this.#inbound.keys());
    await this.#tasks.idle();
    await this.#backgroundMemory.idle();
    await this.#replyReviewer.idle();
    await this.#commandMenus.idle();
    while (this.#migratedPrompts.size)
      await Promise.allSettled(this.#migratedPrompts.values());
    await this.#environmentNotification;
    await this.#loginExpiry.idle();
    await this.#startupNotice;
    while (this.#platformNotifications.size)
      await Promise.allSettled(this.#platformNotifications.values());
    await this.#trace.flush().catch((error: unknown) =>
      this.#deps.log({
        level: 'error',
        event: 'trace.flush_failed',
        error: this.#describe(error),
      }),
    );
  }

  stop() {
    this.#stopping ??= this.#stop();
    return this.#stopping;
  }

  async #stop() {
    const startup = this.#state === 'running' ? this.#startup : undefined;
    this.#state = 'stopping';
    this.#startupUpdates.abort();
    this.#deps.updates?.connection.close();
    const routesStopped = this.#routes.close();
    clearTimeout(this.#recordsTimer);
    clearTimeout(this.#loginExpiryTimer);
    clearTimeout(this.#updateDrainTimer);
    clearTimeout(this.#updateStartupHoldTimer);
    this.#updateInbound.length = 0;
    await Promise.allSettled(
      this.#activeRemoval ? [this.#activeRemoval.work] : [],
    );
    this.#chatRemoval.stop();
    this.#runtime.cancelStarts();
    this.#commandMenus.stop();
    this.#scheduler.stop();
    this.#conditions.stop();
    // Jobs still running stay recorded as running; the next start interrupts them.
    this.#jobs.close();
    this.#runnerRoutes.abort();
    this.#runners.close();
    void this.#runnerJobProgress.close();
    try {
      await this.#closeWatch?.();
      await this.#initialApply;
      await this.#configUpdates;
    } finally {
      try {
        await this.#chatSetup.stop();
        await this.#chatChoices.stop();
        await this.#stickers.stop();
        await this.#summaries.stop();
        await this.#backgroundMemory.stop();
        await this.#replyReviewer.stop();
        await this.#expiry;
        await this.#tickets.stop();
        await this.#runtime.stop();
        // Stop ingress first so publishers closing during shutdown keep their remote publications.
        await this.#webhooks.publications.stop();
        await this.#previews.stop();
        await this.#webhooks.stop();
        await this.idle();
        await this.#scheduler.idle();
        await this.#execution.stop();
      } finally {
        await this.#hooks.stop();
        if (this.#pluginsConfigured)
          await this.#hooks.lifecycle('gateway.stopping');
        await routesStopped;
        await this.#trace.flush();
      }
    }
    await startup?.markCleanShutdown().catch((error: unknown) =>
      this.#deps.log({
        level: 'warn',
        event: 'gateway.shutdown_marker_failed',
        error: this.#describe(error),
      }),
    );
    this.#deps.log({ level: 'info', event: 'gateway.stopped' });
  }

  #isStopping() {
    return this.#state === 'stopping';
  }

  #receive(adapter: PlatformAdapter, event: PlatformInboundEvent) {
    if (this.#isStopping() || this.#removingPlatform(adapter.id))
      return Promise.resolve();
    if (this.#updatesBlocked()) {
      this.#updateInbound.push({ adapter, event });
      return Promise.resolve();
    }
    const work = this.#process(adapter, event);
    this.#inbound.set(work, adapter.id);
    void work.then(
      () => this.#inbound.delete(work),
      (error: unknown) => {
        this.#inbound.delete(work);
        this.#deps.log({
          level: 'error',
          event: 'inbound.failed',
          adapterId: adapter.id,
          error: this.#describe(error),
        });
      },
    );
    return work;
  }

  #restoreApprovalPrompts(
    adapters = this.#runtime.adapterIds.flatMap((id) => {
      const adapter = this.#runtime.getAdapter(id);
      return adapter ? [adapter] : [];
    }),
  ) {
    if (this.#isStopping()) return;
    const { log, store } = this.#deps;
    const { locale } = this.#runtime.config;
    for (const adapter of adapters) {
      for (const approval of store.listMigratedApprovalPrompts(
        adapter.id,
        Date.now(),
      )) {
        const { id, chatId, migratedPrompt, promptFormat } = approval;
        if (!migratedPrompt || this.#migratedPrompts.has(id)) continue;
        const buttons = approvalButtons(approval, locale);
        const source = store.getTask(approval.taskId);
        const incognitoThreadId =
          source &&
          messageIncognitoThreadId(
            store.getMessage(
              { adapterId: adapter.id, chatId },
              source.sourceMessageId,
              source.sourceChatId ?? '',
              false,
            ),
          );
        const work = this.#outbound
          .send(
            adapter,
            {
              chatId,
              text: migratedPrompt,
              approval: true,
              parseTextMentions: false,
              entities:
                promptFormat?.entities ??
                (promptFormat?.pre && [{ ...promptFormat.pre, type: 'pre' }]),
              buttons:
                adapter.capabilities.inlineButtons &&
                (!sandboxReview(approval) ||
                  buttons.length <=
                    (adapter.capabilities.maxInlineButtons ?? Infinity))
                  ? buttons
                  : undefined,
            },
            {
              incognitoThreadId,
              threadReplyTo: source?.sourceMessageId,
              // The resent card is text even when the original was an image caption.
              onReceipt: ({ messageId }) =>
                store.linkApproval(
                  id,
                  messageId,
                  promptFormat
                    ? { entities: promptFormat.entities, pre: promptFormat.pre }
                    : undefined,
                ),
            },
          )
          .then(
            () => undefined,
            (error: unknown) =>
              log({
                level: 'error',
                event: 'approval.migration_prompt_failed',
                adapterId: adapter.id,
                taskId: approval.taskId,
                error: this.#describe(error),
              }),
          )
          .finally(() => this.#migratedPrompts.delete(id));
        this.#migratedPrompts.set(id, work);
      }
    }
  }

  #recordTrigger(decision: TriggerDecision, seq?: number) {
    const { store, log } = this.#deps;
    const { adapterId, chatId, messageId, triggered, reason, taskId } =
      decision;
    this.#trace.record('trigger.decided', {
      adapterId,
      chatId,
      messageId,
      triggered,
      reason,
      taskId: taskId ?? null,
    });
    try {
      store.saveTrigger(decision, seq);
    } catch (error) {
      log({
        level: 'warn',
        event: 'task.record_failed',
        adapterId,
        chatId,
        taskId: taskId ?? undefined,
        error: this.#describe(error),
      });
    }
  }

  async #process(adapter: PlatformAdapter, inbound: PlatformInboundEvent) {
    const at = this.#now();
    const { store } = this.#deps;
    if (inbound.type === 'chat-migrated')
      this.#commandMenus.migrateChat(adapter, inbound);
    const incoming =
      inbound.type === 'chat-migrated' ? inbound.message : inbound;
    if (!incoming) return;
    // From here on a forward in a group does not mention the bot.
    const original =
      incoming.type === 'message'
        ? withoutForwardedMention(incoming)
        : incoming;
    const { chatId } = store.resolveChat({
      adapterId: adapter.id,
      chatId: original.chatId,
    });
    const migratedFrom =
      chatId === original.chatId ? undefined : original.chatId;
    const event =
      migratedFrom === undefined
        ? original
        : original.type === 'message'
          ? {
              ...original,
              chatId,
              chatKind: 'supergroup' as const,
              chatTitle: undefined,
              migratedFromChatId: migratedFrom,
              threadId: undefined,
              replyTo: undefined,
            }
          : { ...original, chatId, threadId: undefined };
    const chat: ChatRef = {
      adapterId: adapter.id,
      chatId: conversationId(event),
    };
    const recordDecision = (
      reason: TriggerDecision['reason'],
      triggered: boolean,
      seq?: number,
      taskId?: string,
    ) =>
      this.#recordTrigger(
        { ...chat, messageId: event.messageId, at, triggered, reason, taskId },
        seq,
      );
    if (event.type === 'delete') {
      this.#trace.span('inbound.deleted', { ...chat }, () => {
        store.markDeleted(chat, event.messageId, migratedFrom);
        recordDecision(
          'deleted',
          false,
          store.getMessage(chat, event.messageId, migratedFrom ?? '')?.seq,
        );
        this.#tasks.cancelSource(chat, event.messageId, migratedFrom);
        // The ticket copy of a deleted message is deleted too.
        const origin = store.getMessage(
          chat,
          event.messageId,
          migratedFrom ?? '',
          false,
        );
        const mirror = origin && this.#tickets.deleted(origin);
        if (mirror) this.#tasks.cancelSource(mirror.chat, mirror.messageId);
      });
      return;
    }
    if (event.type === 'callback') {
      store.recordUser({
        adapterId: chat.adapterId,
        userId: event.userId,
        display: event.userDisplay ?? null,
        username: event.userUsername,
      });
      if (
        await this.#chatChoices.receive(
          adapter,
          event,
          migratedFrom !== undefined,
        )
      )
        return;
      if (await this.#questionOption(adapter, chat, event, migratedFrom))
        return;
      // Approval cards of ticket work chats are relayed platform messages.
      const relayed =
        migratedFrom === undefined
          ? this.#tickets.relayed(chat, event.messageId)
          : undefined;
      const cardAdapter = relayed ? this.#tickets.workAdapter : adapter;
      const cardChat = relayed?.chat ?? chat;
      const cardId = relayed?.messageId ?? event.messageId;
      const result =
        migratedFrom === undefined
          ? this.#resolveApproval(cardAdapter, {
              ...cardChat,
              callbackId: event.callbackId,
              messageId: cardId,
              userId: relayed
                ? this.#tickets.workUser({
                    adapterId: adapter.id,
                    userId: event.userId,
                  })
                : event.userId,
            })
          : undefined;
      await this.#approvalFeedback(
        cardAdapter,
        cardChat,
        {
          chatId: relayed ? cardChat.chatId : event.chatId,
          messageId: cardId,
          queryId: event.queryId,
          decision:
            result?.decision === 'owner-required'
              ? undefined
              : result?.decision,
          ...(result && 'record' in result
            ? result.record.promptFormat
            : undefined),
        },
        {
          edit: result?.decision !== 'expired',
          ownerRequired: result?.decision === 'owner-required',
          sandbox:
            result &&
            'record' in result &&
            result.record.action === sandboxRequestAction,
          sandboxGrant:
            result && 'record' in result ? result.sandboxGrant : undefined,
          sandboxPackages:
            result &&
            'record' in result &&
            sandboxReview(result.record)?.packageApproval,
          threadId: relayed ? undefined : event.threadId,
        },
      );
      if (result && 'record' in result)
        await this.#approvalOutcome(cardAdapter, result);
      return;
    }
    const user = {
      adapterId: chat.adapterId,
      userId: event.userId,
      display: event.userDisplay ?? null,
      username: event.userUsername,
    };
    // A command in a forward in a group was written by another author.
    const parsed = forwardedIntoGroup(event)
      ? undefined
      : parseCommand(event.text, adapter.botIdentity?.username);
    const command = parsed === 'other-bot' ? undefined : parsed;
    if (
      inbound.type !== 'chat-migrated' &&
      command?.name === 'cancel' &&
      (await this.#chatRemoval.receive(adapter, chat, event, true))
    ) {
      recordDecision('command', true);
      return;
    }
    if (
      inbound.type !== 'chat-migrated' &&
      (await this.#chatSetup.receive(
        adapter,
        chat,
        event,
        parsed === 'other-bot' ? parsed : parsed?.name,
      ))
    ) {
      store.recordUser(user);
      recordDecision('command', true);
      return;
    }
    // Owner replies to runner login prompts and escalated job questions.
    if (
      inbound.type !== 'chat-migrated' &&
      !command &&
      (await this.#runnerRelay.receive(adapter, chat, event))
    ) {
      store.recordUser(user);
      recordDecision('command', true);
      return;
    }
    if (
      inbound.type !== 'chat-migrated' &&
      command?.name !== 'stop' &&
      parsed !== 'other-bot' &&
      (await this.#chatRemoval.receive(adapter, chat, event, false))
    ) {
      if (this.#runtime.getAdapter(adapter.id)) recordDecision('command', true);
      return;
    }
    const privateCommand = command && hasPrivateArguments(command.name);
    const redactedText = redactPairingCodes(event.text);
    const sideQuestion = command?.name === 'btw';
    const incognitoPrompt = isIncognitoPrompt(command);
    const reset =
      command?.name === 'new' ||
      (command?.name === 'incognito' && !incognitoPrompt);
    const incognitoSetting =
      command?.name === 'incognito' && ['on', 'off'].includes(command.args)
        ? ` ${command.args}`
        : '';
    const privateReply =
      privateCommand || (!incognitoPrompt && redactedText !== event.text);
    const privateRaw = privateReply || reset || incognitoPrompt;
    const replyId = event.replyTo?.id;
    const {
      incognitoThreadId: replyThread,
      repliesToBot: quotesBot,
      replyTo: resolvedReply,
      sensitiveReply,
    } = resolveReplyTarget(
      {
        store,
        bot: adapter.botIdentity,
        locale: this.#runtime.config.locale,
      },
      chat,
      event.replyTo ??
        (original.type === 'message' ? original.replyTo : undefined),
      migratedFrom,
    );
    const replyTo =
      event.replyTo || replyThread !== undefined ? resolvedReply : undefined;
    // A stored bot message in this chat outlasts the platform's own record of it.
    const repliesToBot =
      event.repliesToBot === true ||
      (replyTo !== undefined && quotesBot === true);
    // Raw platform data repeats the quote, so a sensitive one drops it too.
    const sensitiveRaw =
      sensitiveReply === true && (replyTo !== undefined || !!event.replyTo);
    const replyThreadId = incognitoPrompt ? undefined : replyThread;
    const incognitoThread =
      replyThreadId !== undefined ||
      (incognitoPrompt && store.getChat(chat)?.incognitoId == null);
    const stored = this.#trace.span('inbound.received', { ...chat }, () =>
      store.recordInbound(
        {
          ...chat,
          kind: event.chatKind,
          title: event.chatTitle ?? null,
        },
        user,
        {
          ...chat,
          messageId: event.messageId,
          incognitoId: replyThreadId,
          migratedFromChatId: migratedFrom,
          direction: 'inbound',
          userId: event.userId,
          replyTo: replyTo?.id ?? null,
          albumId: event.albumId,
          metadata: {
            at: event.at,
            attachments: event.attachments,
            botMessage: event.botMessage === true,
            forwarded: event.forwarded === true,
            ...(event.forwarded &&
              event.forwardOrigin && { forwardOrigin: event.forwardOrigin }),
            replyTo,
            sender: event.sender,
            userDisplay: event.userDisplay,
            userUsername: event.userUsername,
            ...(event.mentionsBot === true && { mentionsBot: true }),
            ...(repliesToBot && { repliesToBot: true }),
            ...(privateReply && { privateReply }),
            ...(incognitoPrompt && { incognitoPrompt }),
            ...(incognitoThread && { incognitoThread }),
            ...(sideQuestion && { sideQuestion }),
          },
          threadId: event.threadId ?? null,
          text: reset
            ? `/${command.name}${incognitoSetting}`
            : privateCommand && command?.args
              ? `/${command.name} [redacted]`
              : redactedText ||
                (event.attachments?.length
                  ? `[${event.attachments[0]!.kind}]`
                  : ''),
          raw: privateRaw || sensitiveRaw ? null : (event.raw ?? null),
        },
        event.edited,
      ),
    );
    if (!stored) {
      recordDecision('duplicate', false);
      return;
    }
    const incognitoThreadId = messageIncognitoThreadId(stored);
    if (
      !event.edited &&
      !event.botMessage &&
      stored.incognitoId == null &&
      !incognitoThread
    )
      this.#backgroundMemory.observe(chat);
    this.#stickers.observe(adapter, chat, event.attachments);
    this.#stickers.observe(adapter, chat, replyTo?.attachments);
    if (inbound.type === 'chat-migrated') {
      recordDecision('not-addressed', false, stored.seq);
      return;
    }
    this.#commandMenus.observeChat(adapter, event);
    const message = {
      ...event,
      replyTo,
      ...(repliesToBot && { repliesToBot }),
      raw: privateRaw || sensitiveRaw ? undefined : event.raw,
      text: stored.text,
    };
    if (event.edited) {
      if (
        !stored.deleted &&
        !stored.metadata?.incognitoThread &&
        !stored.metadata?.incognitoPrompt &&
        !this.#isStopping() &&
        !this.#removingPlatform(adapter.id) &&
        !this.#removingAgentRoute(chat)
      )
        this.#tasks.collectContext(chat, {
          message: { ...message, at: message.at ?? stored.recordedAt ?? at },
          receivedAt: at,
          revision: stored.revision ?? 0,
          seq: stored.seq,
        });
      // An edited ticket message updates its copy and reaches a running ticket turn.
      const mirror = stored.deleted ? undefined : this.#tickets.edited(stored);
      if (mirror && !this.#isStopping()) {
        const work = this.#tickets.workMessage(message, mirror, {
          adapterId: adapter.id,
          userId: message.userId,
        });
        this.#tasks.collectContext(mirror, {
          message: { ...work, at: message.at ?? stored.recordedAt ?? at },
          receivedAt: at,
          revision: mirror.revision ?? 0,
          seq: mirror.seq,
          historySource: this.#tickets.historyScope(mirror, work),
        });
      }
      recordDecision('duplicate', false, stored.seq);
      return;
    }
    const received = this.#hooks.emit('inbound.received', { chat, message });
    if (reset && !this.#isStopping()) {
      await this.#trace.span(
        'trigger.command',
        { ...chat, command: command.name },
        async () => {
          try {
            // Apply the transition at the command's position in the message log.
            const response = this.#resetConversation(
              adapter,
              chat,
              message,
              stored.seq,
              command,
            );
            await received;
            if (response)
              await this.#outbound.send(
                adapter,
                { ...reply(message, ''), ...chatSetupText(response.text) },
                {
                  ...response,
                  incognitoThreadId:
                    response.incognitoId === undefined
                      ? incognitoThreadId
                      : undefined,
                },
              );
          } finally {
            recordDecision('command', true, stored.seq);
          }
        },
      );
      return;
    }
    await received;
    if (this.#isStopping() || parsed === 'other-bot') {
      recordDecision(
        parsed === 'other-bot' ? 'addressed-to-other' : 'stopping',
        false,
        stored.seq,
      );
      return;
    }

    if (replyId && command?.name !== 'stop') {
      const relayed = this.#tickets.relayed(chat, replyId, migratedFrom);
      const cardAdapter = relayed ? this.#tickets.workAdapter : adapter;
      const cardChat = relayed?.chat ?? chat;
      const cardId = relayed?.messageId ?? replyId;
      const result = this.#resolveApproval(cardAdapter, {
        ...cardChat,
        userId: relayed
          ? this.#tickets.workUser({
              adapterId: adapter.id,
              userId: event.userId,
            })
          : event.userId,
        replyTo: cardId,
        text: event.text,
      });
      if (result) {
        recordDecision('command', true, stored.seq);
        if (result.decision === 'owner-required') {
          await this.#outbound.send(
            adapter,
            reply(
              message,
              systemMessages(this.#runtime.config.locale).sandbox.ownerRequired,
            ),
          );
        } else if ('record' in result) {
          await this.#approvalFeedback(
            cardAdapter,
            cardChat,
            {
              chatId: relayed ? cardChat.chatId : event.chatId,
              messageId: cardId,
              decision: result.decision,
              ...result.record.promptFormat,
              ...(this.#denialTakesReply(result, relayed !== undefined) && {
                replyTo: event.messageId,
              }),
            },
            {
              sandbox: result.record.action === sandboxRequestAction,
              sandboxGrant: result.sandboxGrant,
              sandboxPackages: sandboxReview(result.record)?.packageApproval,
              threadId: relayed ? undefined : event.threadId,
            },
          );
          await this.#approvalOutcome(
            cardAdapter,
            result,
            relayed ? undefined : message,
          );
        }
        return;
      }
    }

    const owner = this.#auth.isOwner({
      adapterId: adapter.id,
      userId: event.userId,
    });
    if (command) {
      const finish = this.#chatChoices.claimReply(adapter, message, command);
      let recorded = false;
      const commandDecision = (taskId?: string) => {
        if (recorded) return;
        recorded = true;
        recordDecision('command', true, stored.seq, taskId);
      };
      await this.#trace.span(
        'trigger.command',
        {
          ...chat,
          command: command.name,
          ...(!owner &&
            this.#operators.has(
              chat,
              event.userId,
              systemCommandItem(command.name, command.args) ??
                `/${command.name}`,
            ) && {
              authority: 'operator',
              userId: event.userId,
            }),
        },
        async () => {
          try {
            await this.#command(
              adapter,
              chat,
              message,
              stored.seq,
              owner,
              command,
              {
                finish,
                incognitoThreadId,
                onTask: commandDecision,
                rawMessage:
                  command.name === 'stop' && original.type === 'message'
                    ? original
                    : event,
              },
            );
          } catch (error) {
            await finish?.(
              systemMessages(this.#runtime.config.locale).choices.failed,
            );
            throw error;
          } finally {
            commandDecision();
          }
        },
      );
      return;
    }

    const isPriorAlbumItem = () =>
      event.albumId !== undefined &&
      store.messageAlbum(
        chat,
        event.albumId,
        migratedFrom ?? '',
        incognitoThreadId,
      )[0]?.seq !== stored.seq;
    const allowlisted = this.#auth.isAllowlisted(chat);
    const getTriggerMode = () =>
      event.chatKind === 'dm'
        ? null
        : (this.#chatSettings.get(store.resolveChat(chat))?.triggerMode ??
          null);
    const triggerMode = getTriggerMode();
    const { triggered, reason } =
      (event.chatKind === 'dm' || triggerMode === 'always') &&
      isPriorAlbumItem()
        ? { triggered: false, reason: 'not-addressed' as const }
        : decideTrigger(
            message,
            owner,
            allowlisted,
            adapter.capabilities.ownerReplyTriggers,
            triggerMode,
          );
    if (
      !triggered &&
      (reason === 'not-addressed' || reason === 'forwarded') &&
      event.chatKind !== 'dm' &&
      incognitoThreadId === undefined &&
      (!replyId || message.replyTo) &&
      !this.#isStopping() &&
      !this.#removingPlatform(adapter.id) &&
      !this.#removingAgentRoute(chat) &&
      shouldTrigger(
        { ...message, mentionsBot: true },
        owner,
        allowlisted,
        adapter.capabilities.ownerReplyTriggers,
      ) &&
      !isPriorAlbumItem()
    )
      this.#tasks.collectContext(chat, {
        message: { ...message, at: message.at ?? stored.recordedAt ?? at },
        receivedAt: at,
        seq: stored.seq,
      });
    await this.#hooks.emit('trigger.decided', {
      chat,
      message,
      triggered,
      reason,
    });
    // A command can disable triggering while a plugin hook is running.
    if (triggered && getTriggerMode() === 'off') {
      recordDecision('off', false, stored.seq);
      return;
    }
    // A reply to a ticket message joins the ticket; nothing here delays a turn.
    const routesTickets =
      incognitoThreadId === undefined &&
      stored.incognitoId == null &&
      !this.#isStopping() &&
      !this.#removingPlatform(adapter.id);
    const routing: TicketRouting = {
      at,
      owner,
      reason,
      recordDecision,
      triggered,
    };
    if (routesTickets) {
      const inherited = this.#tickets.inherited(
        chat,
        stored.replyTo ?? undefined,
        stored.migratedFromChatId,
      );
      // In dev mode a reply is only a routing hint, which the ordinary turn
      // gets in its context; a reply to a question message still answers it.
      // A message that cannot be mirrored still gets its ordinary turn.
      if (
        inherited &&
        (inherited.questions !== undefined || !this.#tickets.devMode(chat)) &&
        this.#joinTicket(
          adapter,
          message,
          stored,
          inherited.ticket.id,
          routing,
          inherited.questions,
        )
      )
        return;
    }
    // A forward and an instruction from the same sender start a turn at once;
    // while that turn runs, later ones join it as context instead of starting another.
    if (triggered && !stored.replyTo && !this.#isStopping()) {
      const forwarded = message.forwarded === true;
      const joined = this.#tasks.collectContext(
        chat,
        {
          message: { ...message, at: message.at ?? stored.recordedAt ?? at },
          receivedAt: at,
          seq: stored.seq,
        },
        false,
        (source) =>
          source.userId === message.userId &&
          (forwarded || source.forwarded === true),
      );
      if (joined) {
        recordDecision(reason, triggered, stored.seq, joined);
        return;
      }
      // A forward after an instruction that started a ticket turn joins that ticket turn.
      const ticketId =
        forwarded && routesTickets
          ? this.#tickets.runningTicket(chat, message.userId)
          : undefined;
      const mirror =
        ticketId === undefined
          ? undefined
          : this.#tickets.join(stored, ticketId);
      if (ticketId !== undefined && mirror) {
        const work = this.#tickets.workMessage(message, mirror, {
          adapterId: adapter.id,
          userId: message.userId,
        });
        const joinedTicket = this.#tasks.collectContext(
          workChat(ticketId),
          {
            message: { ...work, at: message.at ?? stored.recordedAt ?? at },
            receivedAt: at,
            seq: mirror.seq,
            historySource: this.#tickets.historyScope(mirror, work),
          },
          false,
          (source) => source.userId === work.userId,
        );
        if (joinedTicket) {
          recordDecision(reason, triggered, stored.seq, joinedTicket);
          return;
        }
        // The ticket turn ended meanwhile; the forward stays an ordinary message.
        this.#tickets.leave(store.messageBySeq(stored.seq) ?? stored);
      }
    }
    this.#dispatchOrdinary(adapter, chat, message, stored, {
      ...routing,
      incognitoThreadId,
      triggerMode,
    });
  }

  #dispatchOrdinary(
    adapter: PlatformAdapter,
    chat: ChatRef,
    message: TaskInput['message'],
    stored: MessageRecord,
    {
      at,
      incognitoThreadId,
      reason,
      recordDecision,
      triggered,
      triggerMode,
      ownerStarted,
    }: TicketRouting & {
      incognitoThreadId?: number;
      /** The owner re-triggered the message from the console. */
      ownerStarted?: boolean;
      triggerMode: TriggerMode | null | undefined;
    },
  ) {
    const joined =
      triggered && reason === 'always' && incognitoThreadId === undefined
        ? this.#tasks.collectContext(
            chat,
            {
              message: {
                ...message,
                at: message.at ?? stored.recordedAt ?? at,
              },
              receivedAt: at,
              seq: stored.seq,
            },
            true,
          )
        : undefined;
    const held: TriggerDecision['reason'] | undefined = !triggered
      ? undefined
      : this.#isStopping()
        ? 'stopping'
        : this.#removingPlatform(adapter.id)
          ? 'platform-removing'
          : this.#removingAgentRoute(chat)
            ? 'route-removing'
            : undefined;
    if (joined) recordDecision(reason, triggered, stored.seq, joined);
    else if (held) recordDecision(held, false, stored.seq);
    else if (triggered) {
      this.#trace.span('task.dispatch', { ...chat }, () =>
        this.#tasks.dispatch(
          adapter,
          chat,
          {
            message,
            seq: stored.seq,
            incognitoThreadId,
            receivedAt: at,
            triggerMode,
            ...(ownerStarted && { ownerStarted }),
            // The chat reads every message; the agent decides whether to answer.
            ...(reason === 'always' && { unaddressed: true }),
            // A new mention, not a reply, may belong to a task already running.
            ...((reason === 'mention' || reason === 'dm-owner') &&
              !message.replyTo &&
              incognitoThreadId === undefined && { classify: true }),
          },
          (taskId) => recordDecision(reason, triggered, stored.seq, taskId),
        ),
      );
    } else recordDecision(reason, triggered, stored.seq);
  }

  /**
   * Puts a platform message into a ticket. A triggering message runs as a
   * task on the ticket's work chat; the reply goes back to the message.
   */
  #joinTicket(
    adapter: PlatformAdapter,
    message: TaskInput['message'],
    stored: MessageRecord,
    ticketId: number,
    { at, owner, reason, recordDecision, triggered }: TicketRouting,
    /** The questions of the questions message the message replies to. */
    questions?: readonly TicketQuestion[],
  ) {
    const tickets = this.#tickets;
    const { store } = this.#deps;
    const chat = workChat(ticketId);
    const starts =
      triggered &&
      !this.#isStopping() &&
      !this.#removingPlatform(adapter.id) &&
      !this.#removingAgentRoute(chat);
    // A turn that a forward from this sender started in the chat hands its
    // messages to the ticket ahead of the instruction, so the ticket turn, with
    // its header, answers both, in either order.
    const forwardTurn = starts
      ? this.#tasks.contextTask(
          stored,
          at,
          (source) =>
            source.userId === message.userId && source.forwarded === true,
        )
      : undefined;
    for (const seq of forwardTurn?.seqs ?? []) {
      const record = store.messageBySeq(seq);
      if (record && record.ticketId == null) tickets.join(record, ticketId);
    }
    const mirror = tickets.join(stored, ticketId);
    if (!mirror) {
      this.#deps.log({
        level: 'warn',
        event: 'ticket.mirror_failed',
        adapterId: adapter.id,
        chatId: stored.chatId,
        target: `#${ticketId}`,
      });
      return false;
    }
    // Only database updates happen before the turn starts.
    if (questions) tickets.replied(questions, stored, owner);
    else tickets.blanket(ticketId, stored, owner);
    if (!starts) {
      recordDecision(reason, triggered, stored.seq);
      return true;
    }
    if (forwardTurn) {
      // A forward turn that has not answered yet stops; one that has keeps its
      // reply, and the ticket turn still sees the forward in its history.
      const stopped =
        !forwardTurn.replied &&
        this.#tasks.stop(
          stored,
          { adapterId: adapter.id, userId: message.userId },
          true,
          {
            chatId: stored.chatId,
            messageId: forwardTurn.source.message.messageId,
            seq: forwardTurn.source.seq,
          },
        ) !== undefined;
      this.#trace.record('ticket.forward_handed_over', {
        taskId: forwardTurn.taskId,
        ticketId,
        stopped,
      });
    }
    const work = tickets.workMessage(message, mirror, {
      adapterId: adapter.id,
      userId: message.userId,
    });
    const input = {
      message: work,
      seq: mirror.seq,
      receivedAt: at,
      historySource: tickets.historyScope(chat, work),
    };
    this.#trace.span('task.dispatch', { ...chat }, () =>
      this.#tasks.dispatch(
        // Capabilities follow the platform the reply goes to.
        tickets.workAdapter.forTicket(ticketId, adapter.id),
        chat,
        input,
        (taskId) => {
          tickets.turnStarted(taskId, stored, message.userId, ticketId);
          recordDecision(reason, triggered, stored.seq, taskId);
        },
      ),
    );
    return true;
  }

  /**
   * The owner's message from the admin console: recorded in the ticket's work
   * chat, it starts a turn there like the owner's message in the chat would,
   * and the replies stay in the work chat for the console.
   */
  async #webMessage({
    ticketId,
    text,
  }: Parameters<DevelopWriter['sendMessage']>[0]): Promise<DevelopWriteResult> {
    const ticket = this.#tickets.get(ticketId);
    if (!ticket) return { ok: false, error: 'notFound' };
    if (this.#isStopping()) return { ok: false, error: 'unavailable' };
    const stored = this.#tickets.ownerMessage(ticket, text);
    if (!stored) return { ok: false, error: 'unavailable' };
    this.#ownerTurn(ticket, stored);
    return { ok: true };
  }

  /**
   * The owner's answer to a ticket question from the admin console, recorded
   * as a reply to its questions message would be; the agent's turn follows.
   */
  async #webAnswer({
    action,
    n,
    option,
    text,
    ticketId,
  }: Parameters<
    DevelopWriter['answerQuestion']
  >[0]): Promise<DevelopWriteResult> {
    const answer: QuestionAnswer | undefined =
      action === 'accept'
        ? { action }
        : action === 'change'
          ? text?.trim()
            ? { action, text: text.trim() }
            : undefined
          : option
            ? { action, option }
            : undefined;
    if (!answer) return { ok: false, error: 'invalid' };
    return this.#ownerAnswer(ticketId, n, answer);
  }

  /**
   * Handles a press of an option button on a questions message: the owner's
   * press records that option as the answer, through the same flow as the
   * console. Anyone else, and a press on a question that is no longer open
   * or a message that no longer lists it, gets a short notice instead. Every
   * press is traced with its outcome. Returns false for other callbacks.
   */
  async #questionOption(
    adapter: PlatformAdapter,
    chat: ChatRef,
    event: Extract<PlatformInboundEvent, { type: 'callback' }>,
    migratedFrom: string | undefined,
  ) {
    const pressed = parseOptionCallbackId(event.callbackId);
    if (!pressed) return false;
    const { ticketId, n, label } = pressed;
    const owner = this.#auth.isOwner({
      adapterId: adapter.id,
      userId: event.userId,
    });
    const relayed =
      migratedFrom === undefined
        ? this.#tickets.relayed(chat, event.messageId)
        : undefined;
    const question = this.#deps.store
      .ticketQuestions({ ticketId })
      .find((item) => item.n === n);
    const listed =
      relayed !== undefined &&
      relayed.chat.chatId === String(ticketId) &&
      question?.messageRef === relayed.messageId;
    const result: DevelopWriteResult | { error: 'ownerOnly'; ok: false } =
      !listed
        ? { ok: false, error: 'notOpen' }
        : !owner
          ? { ok: false, error: 'ownerOnly' }
          : this.#ownerAnswer(
              ticketId,
              n,
              { action: 'option', option: label },
              adapter,
            );
    const outcome = {
      ...chat,
      ticketId,
      n,
      option: label,
      userId: event.userId,
      outcome: result.ok ? 'recorded' : result.error,
    };
    this.#trace.record('ticket.question_option', outcome);
    // A press that records nothing says why in the log too.
    if (!result.ok)
      this.#deps.log({
        level: 'info',
        event: 'ticket.question_option_refused',
        adapterId: adapter.id,
        chatId: chat.chatId,
        target: `${questionId(ticketId, n)} (${label})`,
        userId: event.userId,
        outcome: outcome.outcome,
      });
    const m = ticketMessages(this.#runtime.config.locale).questions;
    const notice = result.ok
      ? ''
      : result.error === 'ownerOnly'
        ? m.ownerOnly
        : result.error === 'notOpen' || result.error === 'notFound'
          ? m.notOpen
          : systemMessages(this.#runtime.config.locale).choices.unavailable;
    if (event.queryId && adapter.respondToApproval)
      await this.#outbound
        .respondToApproval(adapter, {
          chatId: event.chatId,
          ...(event.threadId !== undefined && { threadId: event.threadId }),
          messageId: event.messageId,
          queryId: event.queryId,
          notice,
        })
        .catch((error: unknown) =>
          this.#deps.log({
            level: 'warn',
            event: 'ticket.question_option_feedback_failed',
            adapterId: adapter.id,
            error: describeError(error, (value) =>
              this.#runtime.redactSecrets(value),
            ),
          }),
        );
    return true;
  }

  /**
   * Records the owner's answer to one open question, from the admin console
   * or, with `platform`, from an option button on that platform: a message
   * in the ticket's work chat that says the answer, the answer itself, and
   * the agent's turn that follows. The turn replies in the console, or on
   * the platform of the button.
   */
  #ownerAnswer(
    ticketId: number,
    n: number,
    answer: QuestionAnswer,
    platform?: PlatformAdapter,
  ): DevelopWriteResult {
    const ticket = this.#tickets.get(ticketId);
    const question = ticket
      ? this.#deps.store
          .ticketQuestions({ ticketId })
          .find((item) => item.n === n)
      : undefined;
    if (!ticket || !question) return { ok: false, error: 'notFound' };
    if (question.status !== 'open') return { ok: false, error: 'notOpen' };
    const option =
      answer.action === 'option'
        ? question.options?.findIndex(({ label }) => label === answer.option)
        : undefined;
    if (option === -1) return { ok: false, error: 'invalid' };
    if (this.#isStopping()) return { ok: false, error: 'unavailable' };
    const id = questionId(ticketId, n);
    const m = ticketMessages(this.#runtime.config.locale).webAnswer;
    const chosen =
      option === undefined ? undefined : question.options![option]!;
    const stored = this.#tickets.ownerMessage(
      ticket,
      answer.action === 'accept'
        ? m.accepted(id)
        : answer.action === 'change'
          ? m.changed(id, answer.text)
          : m.option(id, chosen!.label, chosen!.text, option === 0),
      // A button press is no console message, so the console keeps it out of its conversation.
      platform ? `option-${randomUUID()}` : undefined,
    );
    if (!stored) return { ok: false, error: 'unavailable' };
    this.#tickets.answeredByOwner(
      question,
      stored,
      answer,
      platform?.id ?? 'web',
    );
    this.#ownerTurn(ticket, stored, platform);
    return { ok: true };
  }

  /**
   * Starts the turn for the owner's message in a ticket's work chat: one from
   * the console replies in the console, one from `platform` replies there.
   */
  #ownerTurn(
    ticket: TicketRecord,
    stored: MessageRecord,
    platform?: PlatformAdapter,
  ) {
    const chat = workChat(ticket.id);
    const at = stored.metadata?.at ?? this.#now();
    const message: InboundMessage = {
      type: 'message',
      chatId: chat.chatId,
      chatKind: 'dm',
      messageId: stored.messageId,
      userId: workOwnerId,
      text: stored.text,
      at,
      mentionsBot: true,
    };
    this.#trace.span(
      'task.dispatch',
      { ...chat, source: platform?.id ?? 'web' },
      () =>
        this.#tasks.dispatch(
          platform
            ? this.#tickets.workAdapter.forTicket(ticket.id, platform.id)
            : this.#tickets.workAdapter.forWeb(ticket.id),
          chat,
          { message, seq: stored.seq, receivedAt: at },
          (taskId) =>
            this.#tickets.turnStarted(taskId, chat, workOwnerId, ticket.id),
        ),
    );
  }

  /** The owner's answer to a runner job's question from the admin console. */
  async #webJobReply({
    jobId,
    text,
  }: Parameters<DevelopWriter['replyJob']>[0]): Promise<DevelopWriteResult> {
    const { store } = this.#deps;
    const job = store.getJob(jobId);
    if (!job || job.provider !== runnerJobProvider)
      return { ok: false, error: 'notFound' };
    const question =
      job.status === 'waiting_input' ? jobQuestion(store, job.id) : undefined;
    if (!question) return { ok: false, error: 'notWaiting' };
    if (!this.#runners.connected(job.runnerId ?? ''))
      return { ok: false, error: 'offline', detail: job.runnerId ?? undefined };
    try {
      const answered = await this.#runnerRelay.answer(
        job.id,
        question.questionId,
        text.trim(),
        'web',
      );
      return answered ? { ok: true } : { ok: false, error: 'notWaiting' };
    } catch (error) {
      const detail = describeError(error, (value) =>
        this.#runtime.redactSecrets(value),
      );
      this.#deps.log({
        level: 'warn',
        event: 'job.owner_reply_failed',
        jobId: job.id,
        error: detail,
      });
      this.#jobs.event(job.id, 'error', 'owner reply failed', { detail });
      return {
        ok: false,
        error: 'unavailable',
        detail: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * Applies an /operator change: choices, running work and schedules lose
   * the authority it removed, in `scope` or, for a global or system grant, in
   * every chat. Returns how many schedules it paused.
   */
  #operatorsChanged(scope: ChatRef | undefined) {
    this.#chatSetup.revokeOperators();
    this.#chatChoices.revokeOperators();
    this.#tasks.revokeAuthority();
    return this.#scheduler.revokeOperatorAuthority(scope);
  }

  /**
   * Adds a chat to the allowlist or removes it, for `/allowlist` and the
   * console, and records who did it. `null` clears a thread's own entry, so
   * it follows its parent chat again. A chat that is no longer allowed has
   * its pending approvals cancelled; returns how many.
   */
  #setAllowlisted(
    adapter: PlatformAdapter,
    ref: ChatRef,
    allowlisted: boolean | null,
    by: PrincipalRef,
    source: 'chat' | 'console',
  ) {
    const { store } = this.#deps;
    const chat = store.resolveChat(ref);
    store.setAllowlisted(chat, allowlisted);
    const add = allowlisted ?? this.#auth.isAllowlisted(chat);
    this.#commandMenus.sync(adapter);
    let cancelled = 0;
    if (add) this.#backgroundMemory.observe(chat);
    else {
      cancelled = this.#tasks.cancelApprovals(chat, undefined, undefined, {
        userId: by.userId,
        via: source,
      });
      this.#backgroundMemory.cancel(chat);
    }
    try {
      store.recordAllowlistChange({
        ...chat,
        added: add,
        at: this.#now(),
        by,
        cancelledApprovals: cancelled,
        source,
      });
    } catch (error) {
      this.#deps.log({
        level: 'warn',
        event: 'allowlist.record_failed',
        ...chat,
        error: this.#describe(error),
      });
    }
    return cancelled;
  }

  /**
   * The owner's decision on a pending approval from the console: the same
   * flow as the owner pressing the card's approve-once or deny button, so the
   * card is edited and the request continues the same way.
   */
  async #consoleApproval({
    decision,
    id,
  }: Parameters<ChatWriter['decideApproval']>[0]): Promise<ChatWriteResult> {
    const { store } = this.#deps;
    const record = store.getApproval(id);
    if (!record) return { ok: false, error: 'notFound' };
    const state = (current = store.getApproval(id)): ChatWriteResult => ({
      ok: false,
      error:
        current?.status === 'expired' ||
        (current?.status === 'pending' &&
          current.expiresAt !== null &&
          current.expiresAt <= this.#now())
          ? 'approvalExpired'
          : current?.status === 'pending'
            ? 'unavailable'
            : 'approvalDecided',
    });
    if (record.status !== 'pending') return state(record);
    const adapter = this.#runtime.getAdapter(record.adapterId);
    const userId = this.#auth.primaryOwner(record.adapterId);
    if (!adapter || userId === undefined || this.#isStopping())
      return { ok: false, error: 'unavailable' };
    const result = this.#resolveApproval(adapter, {
      adapterId: record.adapterId,
      chatId: record.chatId,
      userId,
      approvalId: id,
      choice: decision,
    });
    if (!result || !('record' in result)) return state();
    const { promptMessageId, promptFormat } = result.record;
    const address = store.deliveryAddress(result.record);
    if (address && promptMessageId)
      await this.#approvalFeedback(
        adapter,
        result.record,
        {
          ...promptFormat,
          chatId: address.chatId,
          messageId: promptMessageId,
          decision: result.decision,
        },
        {
          sandbox: result.record.action === sandboxRequestAction,
          sandboxGrant: result.sandboxGrant,
          sandboxPackages: sandboxReview(result.record)?.packageApproval,
          threadId: address.threadId,
        },
      );
    // The outcome can run the approved action; the chat hears how it went.
    void this.#approvalOutcome(adapter, result).catch((error: unknown) =>
      this.#deps.log({
        level: 'error',
        event: 'approval.outcome_failed',
        taskId: result.record.taskId,
        error: this.#describe(error),
      }),
    );
    return { ok: true };
  }

  /** Pauses, resumes or cancels a schedule from the console, as the owner. */
  async #consoleSchedule({
    action,
    id,
  }: Parameters<ChatWriter['changeSchedule']>[0]): Promise<ChatWriteResult> {
    const status = (
      { cancel: 'cancelled', pause: 'paused', resume: 'active' } as const
    )[action];
    const existing = this.#deps.store.getSchedule(id);
    if (!existing) return { ok: false, error: 'notFound' };
    if (status !== 'cancelled' && existing.status === status)
      return { ok: false, error: 'scheduleUnchanged' };
    try {
      const changed = await this.#scheduler.changeAsOwner(id, status);
      return changed ? { ok: true } : { ok: false, error: 'notFound' };
    } catch (error) {
      if (error instanceof ScheduleError)
        return {
          ok: false,
          error: `schedule${error.code[0]!.toUpperCase()}${error.code.slice(1)}`,
          detail: error.message,
        };
      this.#deps.log({
        level: 'error',
        event: 'schedule.console_change_failed',
        scheduleId: id,
        error: this.#describe(error),
      });
      return {
        ok: false,
        error: 'unavailable',
        detail: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /** Removes a standing grant from the console, as the owner. */
  async #consoleRevoke(input: ChatGrantRevocation): Promise<ChatWriteResult> {
    const { store } = this.#deps;
    const chat = store.resolveChat(input);
    if (!store.getChat(chat)) return { ok: false, error: 'notFound' };
    const global = input.scope === 'global';
    const missing: ChatWriteResult = { ok: false, error: 'notFound' };
    switch (input.kind) {
      case 'egress':
        return this.#execution.revokeDomain(
          chat,
          global ? 'all' : 'chat',
          input.name,
        )
          ? { ok: true }
          : missing;
      case 'package': {
        const owner = this.#auth.primaryOwner(chat.adapterId);
        if (!input.manager) return { ok: false, error: 'invalid' };
        if (owner === undefined) return { ok: false, error: 'unavailable' };
        try {
          const result = await this.#execution.changePackage(
            chat,
            global ? 'all' : 'chat',
            'remove',
            input.manager,
            input.name,
            () => !this.#isStopping(),
            { adapterId: chat.adapterId, userId: owner },
          );
          return result === 'changed'
            ? { ok: true }
            : result === 'unchanged'
              ? missing
              : { ok: false, error: 'unavailable', detail: result };
        } catch (error) {
          this.#deps.log({
            level: 'error',
            event: 'sandbox.console_package_failed',
            ...chat,
            error: this.#describe(error),
          });
          return {
            ok: false,
            error: 'unavailable',
            detail: error instanceof Error ? error.message : String(error),
          };
        }
      }
      case 'operator': {
        const scope = global ? undefined : chat;
        const system = input.system === true;
        const target: OperatorTarget =
          input.personAdapterId === undefined && input.name === 'chat'
            ? { chat: true }
            : {
                user:
                  input.personAdapterId === undefined
                    ? input.name
                    : this.#operators.userKey(
                        input.personAdapterId,
                        input.name,
                      ),
              };
        const directory = scope
          ? await this.#context.workdir(chat)
          : this.#deps.workspace;
        const result = await this.#operators.change(
          scope,
          directory,
          target,
          undefined,
          false,
          () => !this.#isStopping(),
          () => this.#tasks.revokeAuthority(),
          system,
        );
        if (result !== 'changed') return missing;
        forgetOperatorGrant(
          { operators: this.#operators, store },
          scope,
          target,
          system,
        );
        return { ok: true, paused: this.#operatorsChanged(scope) };
      }
    }
  }

  /** Adds the chat to the allowlist or removes it from the console. */
  async #consoleAllowlist({
    adapterId,
    allowlisted,
    chatId,
  }: Parameters<ChatWriter['setAllowlisted']>[0]): Promise<ChatWriteResult> {
    const { store } = this.#deps;
    const chat = store.resolveChat({ adapterId, chatId });
    if (!store.getChat(chat) || isWorkChat(chat))
      return { ok: false, error: 'notFound' };
    const adapter = this.#runtime.getAdapter(adapterId);
    const owner = this.#auth.primaryOwner(adapterId);
    if (!adapter || owner === undefined || this.#isStopping())
      return { ok: false, error: 'unavailable' };
    const cancelled = this.#setAllowlisted(
      adapter,
      chat,
      allowlisted,
      { adapterId, userId: owner },
      'console',
    );
    return { ok: true, cancelled };
  }

  /**
   * Starts the turn of a stored message from the console, as its original
   * sender: through the ordinary dispatch, with the trigger reason `manual`.
   * Only a message that never triggered or whose last turn failed qualifies.
   */
  async #consoleRetrigger({
    adapterId,
    chatId,
    seq,
  }: Parameters<ChatWriter['retrigger']>[0]): Promise<ChatWriteResult> {
    const { store } = this.#deps;
    const chat = store.resolveChat({ adapterId, chatId });
    const origin = store.getChat(chat);
    const stored = store.messageBySeq(seq);
    const sender = stored?.userId;
    if (
      !origin ||
      !stored ||
      !sender ||
      stored.adapterId !== chat.adapterId ||
      stored.chatId !== chat.chatId ||
      stored.direction !== 'inbound' ||
      stored.deleted ||
      isConsoleMessage(stored.messageId) ||
      isWorkChat(chat)
    )
      return { ok: false, error: 'notFound' };
    const refused = retriggerRefusal(store, stored.seq);
    if (refused) return refused;
    const adapter = this.#runtime.getAdapter(chat.adapterId);
    if (
      !adapter ||
      this.#isStopping() ||
      this.#removingPlatform(adapter.id) ||
      this.#removingAgentRoute(chat)
    )
      return { ok: false, error: 'unavailable' };
    const ownerAuthorized =
      !this.#auth.isAllowlisted(chat) &&
      !this.#auth.isOwner({ adapterId: chat.adapterId, userId: sender });
    const at = this.#now();
    let taskId: string | undefined;
    this.#dispatchOrdinary(
      adapter,
      chat,
      storedInbound(origin, { ...stored, userId: sender }),
      stored,
      {
        at,
        owner: false,
        reason: 'manual',
        triggered: true,
        triggerMode: this.#chatSettings.inherit(chat, origin).triggerMode,
        incognitoThreadId: messageIncognitoThreadId(stored),
        ownerStarted: true,
        recordDecision: (reason, triggered, messageSeq, id) => {
          taskId ??= id;
          this.#recordTrigger(
            {
              ...chat,
              messageId: stored.messageId,
              at,
              triggered,
              reason,
              taskId: id,
              ...(ownerAuthorized &&
                reason === 'manual' && { ownerAuthorized }),
            },
            messageSeq,
          );
        },
      },
    );
    return { ok: true, at, ...(taskId !== undefined && { taskId }) };
  }

  /**
   * The owner's private command from the console as a member of the chat:
   * stored as that member's side message, it runs through the ordinary
   * dispatch with the member's rights and memory. Nothing reaches the
   * platform, and the command and its replies stay out of ordinary history.
   */
  async #consoleMemberCommand({
    adapterId,
    chatId,
    text,
    userId,
  }: Parameters<ChatWriter['commandAs']>[0]): Promise<ChatWriteResult> {
    const { store } = this.#deps;
    const chat = store.resolveChat({ adapterId, chatId });
    const origin = store.getChat(chat);
    if (!origin || isWorkChat(chat)) return { ok: false, error: 'notFound' };
    const owner = this.#auth.isOwner({ adapterId, userId });
    if (
      !owner &&
      !store.adminChatMembers(chat).some((member) => member.userId === userId)
    )
      return { ok: false, error: 'notMember' };
    const platform = this.#runtime.getAdapter(adapterId);
    if (
      !platform ||
      this.#isStopping() ||
      this.#removingPlatform(adapterId) ||
      this.#removingAgentRoute(chat)
    )
      return { ok: false, error: 'unavailable' };
    const at = this.#now();
    const display = store.getUserDisplay({ adapterId, userId }) ?? null;
    const threadId = store.deliveryAddress(chat)?.threadId;
    const stored = store.recordInbound(
      { ...chat, kind: origin.kind, title: origin.title },
      { adapterId, userId, display },
      {
        ...chat,
        messageId: consoleMessageId(),
        direction: 'inbound',
        userId,
        replyTo: null,
        threadId: threadId ?? null,
        text,
        raw: null,
        metadata: {
          at,
          consoleCommand: true,
          mentionsBot: true,
          sideQuestion: true,
          ...(display && { userDisplay: display }),
        },
      },
    );
    if (!stored) return { ok: false, error: 'unavailable' };
    const message: InboundMessage = {
      type: 'message',
      chatId: platformChatId(chat, threadId),
      ...(threadId !== undefined && { threadId }),
      chatKind: origin.kind,
      messageId: stored.messageId,
      userId,
      text,
      at,
      mentionsBot: true,
      ...(display && { userDisplay: display }),
    };
    const ownerAuthorized = !owner && !this.#auth.isAllowlisted(chat);
    let taskId: string | undefined;
    this.#trace.span('task.dispatch', { ...chat, source: 'console' }, () =>
      this.#tasks.dispatch(
        new ConsoleAdapter(platform),
        chat,
        {
          message,
          seq: stored.seq,
          receivedAt: at,
          ownerStarted: true,
          sessionCommand: { mode: 'member', prompt: text },
        },
        (id) => {
          taskId = id;
          this.#recordTrigger(
            {
              ...chat,
              messageId: stored.messageId,
              at,
              triggered: true,
              reason: 'console-member',
              taskId: id,
              ...(ownerAuthorized && { ownerAuthorized }),
            },
            stored.seq,
          );
        },
      ),
    );
    return { ok: true, at, ...(taskId !== undefined && { taskId }) };
  }

  /** The adapter for a task in a chat; ticket work chats use their ticket's view. */
  #chatAdapter(chat: ChatRef) {
    const ticketId = ticketOfWorkChat(chat);
    return ticketId === undefined
      ? this.#runtime.getAdapter(chat.adapterId)
      : this.#tickets.workAdapter.forTicket(ticketId);
  }

  /** Posts a runner notice in the chat where its setup ran. */
  async #postRunnerNotice(
    target: { adapterId: string; chatId: string; threadId?: string } | null,
    text: string,
  ) {
    const adapter = target && this.#runtime.getAdapter(target.adapterId);
    if (!target || !adapter) {
      await this.#notifyOwner(text, 'runner');
      return;
    }
    await this.#outbound
      .send(adapter, {
        chatId: target.chatId,
        threadId: target.threadId,
        parseTextMentions: false,
        ...chatSetupText(text),
      })
      .catch((error: unknown) =>
        this.#deps.log({
          level: 'warn',
          event: 'runner.notice_failed',
          error: this.#describe(error),
        }),
      );
  }

  /** `/status` lines for runners; see {@link #runnerLine}. */
  #runnerStatusLines() {
    return this.#deps.store
      .listRunners()
      .map((runner) => this.#runnerLine(runner));
  }

  /**
   * A runner's status line: connection, backend, slots in use and tools; with
   * `details`, also revision, Claude login, each tool's login, unusable backends and a missing
   * journal mount. `/status` and `/runner show` use the details, `/runner list`
   * does not; it ends with the short revision instead (marked as last reported
   * when offline) and, when connected, a note if Claude is not logged in.
   */
  #runnerLine(runner: RunnerRecord, details = true) {
    const locale = this.#runtime.config.locale;
    const m = systemMessages(locale).runners;
    const { format } = new Intl.DateTimeFormat('sv-SE', {
      dateStyle: 'short',
      timeStyle: 'short',
      timeZone: this.#runtime.config.timezone,
    });
    const capabilities = this.#runners.capabilities(runner.id);
    const load = this.#runners.load(runner.id);
    const connected = this.#runners.connected(runner.id);
    const seen = runner.lastSeenAt ?? runner.lastConnectedAt;
    const journal = capabilities?.gatewayHost?.journal;
    const parts = [
      connected
        ? m.status.connected
        : seen === null
          ? m.status.neverConnected
          : m.status.offline(format(seen)),
      ...(capabilities
        ? [
            capabilities.backend,
            ...(load ? [m.status.jobs(load.used, load.max)] : []),
            ...(details && runner.sha
              ? [m.status.rev(runner.sha.slice(0, 7))]
              : []),
            ...(details
              ? capabilities.agents.map((agent) =>
                  m.status.claude(
                    agent.login,
                    agent.loginExpiresAt === undefined
                      ? undefined
                      : {
                          at: formatLoginExpiry(
                            agent.loginExpiresAt,
                            this.#runtime.config.timezone,
                          ),
                          ended: agent.loginExpiresAt <= this.#now(),
                        },
                  ),
                )
              : []),
            // Which login a gateway-host runner's jobs use, in both views.
            ...capabilities.agents.flatMap(({ auth }) =>
              auth
                ? [
                    m.status.claudeAuth(
                      auth.source,
                      auth.type === 'api-key'
                        ? setupCode(auth.prefix ?? 'sk-ant')
                        : m.status.claudeKeyType[auth.type],
                      auth.workspaceId,
                    ),
                  ]
                : [],
            ),
            m.status.tools(
              capabilities.tools
                .map((tool) =>
                  details
                    ? m.status.toolLogin(
                        tool,
                        capabilities.loggedInTools.includes(tool),
                      )
                    : tool,
                )
                .join(', ') || m.status.noTools,
            ),
            ...(details && capabilities.backendErrors.length
              ? [
                  m.status.backendsMissing(
                    capabilities.backendErrors
                      .map(({ backend }) => backend)
                      .join(', '),
                  ),
                ]
              : []),
            ...(details && capabilities.git
              ? [m.status.git(formatGitIdentity(capabilities.git))]
              : []),
            ...(details && journal && !journal.available
              ? [m.status.journalMissing(journal.error ?? '—')]
              : []),
          ]
        : []),
      ...(details
        ? []
        : [
            !runner.sha
              ? m.status.versionUnknown
              : connected
                ? m.status.version(runner.sha.slice(0, 7))
                : m.status.lastVersion(runner.sha.slice(0, 7)),
            // Without a reported Claude login state, no note.
            ...(connected &&
            capabilities?.agents.some(
              ({ kind, login }) =>
                kind === 'claude' &&
                (login === 'missing' || login === 'expired'),
            )
              ? [m.status.claudeLoggedOut]
              : []),
          ]),
    ];
    return m.line(runner.id, parts.join(' · '));
  }

  /** Shows a runner job's state and progress in its chat. */
  #runnerProgress(job: JobRecord, text?: string) {
    // The hub marks unfinished jobs offline while the gateway starts, before
    // the configuration that the progress display reads is loaded. The display
    // follows when the runner reconnects or the job changes.
    if (!this.#runtime.started) return;
    this.#runnerJobProgress.update(job, text);
  }

  /**
   * Where a job's progress appears: the platform chat its wake-up turn
   * replies to. In an ordinary chat it replies to the task's source message
   * like the task's own progress; a ticket work chat's wake-up turn replies
   * in the ticket's home chat, else its origin.
   */
  #jobProgressTarget(job: JobRecord) {
    const target = this.#jobAddress(job);
    if (!target) return;
    const replyTo =
      job.taskId && !(target.adapter instanceof WorkAdapter)
        ? this.#tasks.sourceReplyTo(job.taskId, target.address)
        : undefined;
    const shown = this.#tasks.progressTarget(target.adapter, target.chat, {
      ...target.address,
      ...(replyTo && { replyTo }),
    });
    return 'reason' in shown ? undefined : shown;
  }

  /**
   * `/setup runner <runner> host-gh [on|off]`: shows or changes whether the
   * runner's `pr` jobs get the gateway host's `gh` token, stored as
   * `runners.<id>.shareHostGh` in tsugimori.json.
   */
  async #hostGhCommand(
    args: string,
    send: (text: string, choices?: PromptChoice[]) => Promise<void>,
  ) {
    const m = systemMessages(this.#runtime.config.locale).runners;
    const match = /^(\S+)\s+host-gh(?:\s+(on|off))?$/iu.exec(args);
    if (!match) return send(m.hostGh.usage);
    const id = match[1]!;
    if (!this.#deps.store.getRunner(id)) return send(m.notFound(id));
    const value = match[2]?.toLowerCase();
    if (!value)
      return send(m.hostGh.status(id, this.#runnerGh.sharesHostGh(id)), [
        { value: `runner ${id} host-gh on`, label: m.hostGh.on },
        { value: `runner ${id} host-gh off`, label: m.hostGh.off },
      ]);
    const on = value === 'on';
    await updateSettings(this.#deps.workspace, this.#registry, (config) => {
      const runners = { ...config.runners };
      const rest = { ...runners[id] };
      delete rest.shareHostGh;
      if (on) runners[id] = { ...rest, shareHostGh: true };
      else if (Object.keys(rest).length) runners[id] = rest;
      else delete runners[id];
      if (Object.keys(runners).length) config.runners = runners;
      else delete config.runners;
    });
    await this.#reload();
    this.#trace.record('runner.host_gh', { runnerId: id, on });
    await send(m.hostGh.changed(id, on));
  }

  /** `/setup login <runner> gh [cancel]`: the runner's `gh` device flow. */
  async #runnerGhLogin(
    id: string,
    cancel: boolean,
    send: (text: string) => Promise<void>,
  ) {
    const m = systemMessages(this.#runtime.config.locale).runners;
    try {
      if (cancel) {
        const protocol = this.#runners.protocol(id);
        if (protocol === undefined) return send(m.gh.offline(id));
        return send(
          (await this.#runnerGh.cancel(id))
            ? m.gh.cancelSent(id)
            : m.gh.noneRunning(id),
        );
      }
      const outcome = await this.#runnerGh.login(id, 'command');
      await send(
        {
          started: m.gh.started,
          running: m.gh.running,
          logged_in: m.gh.alreadyLoggedIn,
          not_installed: m.gh.notInstalled,
          needs_update: m.gh.needsUpdate,
          offline: m.gh.offline,
        }[outcome](id),
      );
    } catch (error) {
      this.logError('runner.gh_login_command_failed', error);
      await send(
        m.gh.failed(id, error instanceof Error ? error.message : String(error)),
      );
    }
  }

  /** Runs a step of a runner's `gh` login and logs its failure in full. */
  async #runnerGhStep(
    step: string,
    runnerId: string,
    run: () => Promise<void>,
  ) {
    await run().catch((error: unknown) =>
      this.#deps.log({
        level: 'error',
        event: `runner.gh_${step}_failed`,
        runnerId,
        error: this.#describe(error),
      }),
    );
  }

  /**
   * Sends a private message to the owner's DM with buttons that run
   * `/setup <args>`; where the platform has no buttons, the text names the
   * commands instead. Kept out of history like `#sendOwnerSecret`.
   */
  async #sendOwnerButtons(
    text: string,
    target: string,
    buttons: readonly OwnerButton[] = [],
  ) {
    const delivery = await this.#deliverToOwner(
      target,
      async ({ adapter, address, ownerId }) => {
        const withButtons = buttons.length > 0 && supportsChoices(adapter);
        const message = {
          chatId: address.chatId,
          threadId: address.threadId,
          parseTextMentions: false,
          ...chatSetupText(
            withButtons || !buttons.length
              ? text
              : [
                  text,
                  ...buttons.map(
                    ({ args, label }) => `${label}: \`/setup ${args}\``,
                  ),
                ].join('\n'),
          ),
        };
        if (!withButtons) {
          if (!(await this.#outbound.sendSecret(adapter, message)))
            throw new Error(
              `The private message to the owner on ${adapter.id} failed`,
            );
          return;
        }
        await this.#chatChoices.send(
          adapter,
          message,
          ownerId,
          buttons.map(({ args, label }) => ({ value: args, label })),
          (choice, finish, event) =>
            this.#setupButton(
              adapter,
              address,
              event,
              String(choice.value),
              finish,
              'owner_dm',
            ),
          {
            owners: true,
            deliver: (outbound) =>
              this.#outbound.sendSecretReceipt(adapter, outbound),
          },
        );
      },
    );
    if (delivery.status !== 'sent' && delivery.status !== 'delivery_unknown')
      this.#deps.log({
        level: 'warn',
        event: 'runner.owner_dm_undelivered',
        target,
      });
  }

  /** Relays a runner's login prompt to the owner's DM. */
  async #runnerLoginPrompt(...args: Parameters<RunnerRelay['loginPrompt']>) {
    await this.#runnerRelay.loginPrompt(...args).catch((error: unknown) =>
      this.#deps.log({
        level: 'error',
        event: 'runner.login_prompt_failed',
        runnerId: args[0].id,
        error: this.#describe(error),
      }),
    );
  }

  /** Like `#sendOwnerSecret`, returning the sent message IDs. */
  async #sendOwnerSecretIds(text: string, target: string) {
    const delivery = await this.#deliverToOwner(
      target,
      async ({ adapter, address }) => {
        const sent = await this.#outbound.sendSecret(adapter, {
          chatId: address.chatId,
          threadId: address.threadId,
          ...chatSetupText(text),
        });
        if (!sent)
          throw new Error(
            `The private message to the owner on ${adapter.id} failed`,
          );
        return sent.map((part) => ({ ...part, adapterId: adapter.id }));
      },
    );
    return delivery.status === 'sent' ? delivery.value : undefined;
  }

  /**
   * The adapter and platform address of a job's chat. A ticket work chat
   * delivers messages without a reply target to the ticket's home chat, else
   * its origin chat.
   */
  #jobAddress(job: JobRecord) {
    const chat = this.#deps.store.resolveChat({
      adapterId: job.adapterId,
      chatId: job.chatId,
    });
    const adapter = this.#chatAdapter(chat);
    if (!adapter) return;
    const threadId = job.threadId ?? undefined;
    return {
      adapter,
      address: { chatId: platformChatId(chat, threadId), threadId },
      chat,
    };
  }

  async #wakeJob(
    job: JobRecord,
    { condition, instructions, text }: JobWakeText,
    messageId: string,
  ): Promise<JobWake> {
    const chat = { adapterId: job.adapterId, chatId: job.chatId };
    // Condition wake-ups set on this event in the same chat go into this turn.
    const merged = condition
      ? this.#conditions.fire(condition, messageId, { job, into: chat })
      : [];
    let wake: ChatWake;
    try {
      wake = this.#wakeChat({
        chat,
        threadId: job.threadId ?? undefined,
        userId: job.userId,
        text: text + this.#conditions.text(merged),
        instructions,
        messageId,
        reason: 'job',
        raw: { jobId: job.id },
        attrs: { jobId: job.id },
      });
    } catch (error) {
      this.#conditions.settle(merged, 'failed');
      throw error;
    }
    this.#conditions.settle(
      merged,
      typeof wake === 'string'
        ? wake
        : 'skipped' in wake
          ? 'skipped'
          : 'dispatched',
    );
    if (typeof wake !== 'object' || !('taskId' in wake)) return wake;
    // The chat's next wake waits for this task. The entry is dropped before
    // `ended` resolves, so a wake released by it is never held on it again.
    const key = this.#jobWakeKey(job);
    const running: RunningJobWake = {
      ended: Promise.resolve(wake.done).then(() => {
        if (this.#jobWakes.get(key) === running) this.#jobWakes.delete(key);
      }),
      taskId: wake.taskId,
    };
    this.#jobWakes.set(key, running);
    return 'dispatched';
  }

  /**
   * Starts a turn in a chat from a message the gateway writes, such as a job
   * wake-up or an update result. The message is stored like an inbound one,
   * so a repeated `messageId` wakes the chat only once; nothing replies to it
   * on the platform (see `startedByGateway`). `instructions` reach only this
   * turn, as trusted turn instructions, and are not stored in the message.
   */
  #wakeChat({
    chat: ref,
    threadId,
    userId: actor,
    text,
    instructions,
    messageId,
    reason,
    raw,
    attrs: extra,
  }: {
    attrs: Record<string, string>;
    chat: ChatRef;
    instructions?: string;
    messageId: string;
    raw: Record<string, string>;
    reason: 'condition' | 'job' | 'update';
    text: string;
    threadId: string | undefined;
    userId: string;
  }): ChatWake {
    const { store } = this.#deps;
    const { adapterId } = ref;
    const chat = {
      adapterId,
      chatId: store.resolveChat({ adapterId, chatId: ref.chatId }).chatId,
    };
    const attrs = { ...chat, ...extra };
    const adapter = this.#chatAdapter(chat);
    if (
      this.#state !== 'running' ||
      !adapter ||
      this.#updatesBlocked() ||
      this.#removingPlatform(adapterId)
    )
      return 'deferred';
    const origin = store.getChat(chat);
    const authorized = () =>
      !this.#removingAgentRoute(chat) &&
      (this.#auth.isAllowlisted(chat) ||
        this.#auth.isOwner({ adapterId, userId: actor }));
    if (!origin) return { skipped: 'chat-missing' };
    if (this.#removingAgentRoute(chat)) return { skipped: 'agent-removing' };
    if (!authorized()) return { skipped: 'not-allowlisted' };
    const parentChatId = platformChatId(chat, threadId);
    const message: InboundMessage = {
      type: 'message',
      chatId: parentChatId,
      ...(threadId !== undefined && { threadId }),
      chatKind: origin.kind,
      userId: actor,
      messageId,
      text,
    };
    const stored = this.#trace.span(`inbound.${reason}`, attrs, () =>
      store.recordInbound(
        { ...chat, kind: origin.kind, title: origin.title },
        { adapterId, userId: actor, display: null },
        {
          ...chat,
          messageId: message.messageId,
          direction: 'inbound',
          userId: actor,
          replyTo: null,
          threadId: threadId ?? null,
          text,
          raw,
        },
      ),
    );
    if (!stored) {
      this.#recordTrigger({
        ...chat,
        messageId: message.messageId,
        at: Date.now(),
        triggered: false,
        reason: 'duplicate',
      });
      return { skipped: 'duplicate' };
    }
    // Queues behind running tasks of the chat like any other inbound message.
    const wakeTask: { id?: string } = {};
    const done = this.#tasks
      .dispatch(
        adapter,
        chat,
        {
          message,
          seq: stored.seq,
          // Only the owner starts jobs in a ticket work chat, so wakes are never scoped.
          scheduled: {
            authorized,
            continuesSession: true,
            memory: false,
            target: { chatId: parentChatId, threadId },
            delayNote: '',
            ...(instructions && { instructions }),
          },
        },
        (taskId) => {
          wakeTask.id = taskId;
          this.#recordTrigger(
            {
              ...chat,
              messageId: message.messageId,
              at: Date.now(),
              triggered: true,
              reason,
              taskId,
            },
            stored.seq,
          );
        },
      )
      ?.catch((error: unknown) =>
        this.#deps.log({
          level: 'error',
          event: `${reason}.wake_task_failed`,
          ...extra,
          error: this.#describe(error),
        }),
      );
    return wakeTask.id === undefined
      ? 'dispatched'
      : { done, taskId: wakeTask.id };
  }

  /**
   * Starts the same check as `system.check_update` once a commit lands on
   * the branch the launcher takes updates from, without waiting for the
   * scheduled check. A launcher that is already checking or updating runs
   * one more check afterwards. No chat asked, so the result goes out as the
   * usual update notice only.
   */
  #checkAfterMerge(
    merge: BranchMerge,
    origin: { jobId: string } | { ticketId: number },
  ) {
    const connection = this.#deps.updates?.connection;
    const source = connection?.hello.source;
    if (
      !connection?.connected ||
      !source ||
      !mergesIntoUpdateSource(merge, source) ||
      this.#mergeChecked.has(merge.sha)
    )
      return;
    this.#mergeChecked.add(merge.sha);
    const attrs = { ...origin, branch: merge.branch, sha: merge.sha };
    this.#trace.record('update.merge_check', attrs, 0);
    this.#deps.log({ level: 'info', event: 'update.merge_check', ...attrs });
    connection.request('check', {}).then(
      (result) =>
        this.#deps.log({
          level: result.status === 'failed' ? 'warn' : 'info',
          event: 'update.merge_check_result',
          ...attrs,
          ...result,
        }),
      (error: unknown) => {
        const failure = { ...attrs, error: this.#describe(error) };
        this.#trace.record('update.merge_check_failed', failure, 0, 'error');
        this.#deps.log({
          level: 'warn',
          event: 'update.merge_check_failed',
          ...failure,
        });
      },
    );
  }

  /** Adds the chats of the tasks that asked for an update to its watchers. */
  #watchUpdate(approvalId: string, requesterTasks: readonly string[]) {
    const { store } = this.#deps;
    const watchers: UpdateWatcher[] = [];
    for (const taskId of requesterTasks) {
      const task = store.getTask(taskId);
      if (!task) continue;
      const chat = store.resolveChat(task);
      const source = store.getMessage(
        chat,
        task.sourceMessageId,
        task.sourceChatId ?? '',
      );
      if (!source?.userId) continue;
      watchers.push({
        ...chat,
        // A message from another chat says nothing about this chat's threads.
        threadId: task.sourceChatId ? null : source.threadId,
        userId: source.userId,
      });
    }
    if (!watchers.length) return;
    const added = store.addDeploymentWatchers(approvalId, watchers);
    const attrs = { approvalId, chats: watchers.length, added };
    this.#trace.record('update.watch', attrs, 0);
    this.#deps.log({ level: 'info', event: 'update.watch', ...attrs });
  }

  /**
   * Wakes every chat that asked for this update once with its final result.
   * While the switch holds the gateway, the wakes wait for `resume`.
   */
  #wakeUpdateWatchers(approvalId: string, report: UpdateReport) {
    const approval = this.#deps.store.getApproval(approvalId);
    const continuation = approval?.continuation;
    if (
      approval?.action !== deploymentAction ||
      continuation?.kind !== 'deployment'
    )
      return;
    for (const watcher of continuation.watchers ?? [])
      this.#updateWakes.push({
        approvalId,
        proposal: continuation.proposal,
        report,
        watcher,
      });
    this.#deliverUpdateWakes();
  }

  #deliverUpdateWakes() {
    if (this.#state !== 'running' || this.#updatesBlocked()) return;
    const { store } = this.#deps;
    for (const wake of this.#updateWakes.splice(0)) {
      const { approvalId, proposal, report, watcher } = wake;
      const running =
        this.#deps.updates?.connection.hello.sha ?? this.#startup?.revision;
      const text = updateWakeText({
        from: proposal.from,
        to: proposal.to,
        redact: (value) => this.#runtime.redactSecrets(value),
        report,
        running: running ?? proposal.from,
        runners: store
          .listRunners()
          .filter(({ pairedAt }) => pairedAt !== null)
          .map(({ id, sha }) => ({ id, sha })),
      });
      const attrs = {
        adapterId: watcher.adapterId,
        chatId: watcher.chatId,
        approvalId,
        kind: report.kind,
      };
      // Startup wake-ups held for this result go into its turn.
      const merged = this.#conditions.takeHeld(watcher);
      try {
        const outcome = this.#wakeChat({
          chat: watcher,
          threadId: watcher.threadId ?? undefined,
          userId: watcher.userId,
          text: text + this.#conditions.text(merged),
          messageId: `update:${approvalId}`,
          reason: 'update',
          raw: { approvalId },
          attrs: { approvalId },
        });
        if (outcome === 'deferred') {
          this.#conditions.hold(merged);
          this.#updateWakes.push(wake);
          continue;
        }
        const skipped =
          typeof outcome === 'object' && 'skipped' in outcome
            ? outcome.skipped
            : undefined;
        this.#conditions.settle(merged, skipped ? 'skipped' : 'dispatched');
        this.#trace.record('update.wake', {
          ...attrs,
          ...(skipped ? { skipped } : { dispatched: true }),
        });
        this.#deps.log({
          level: skipped ? 'warn' : 'info',
          event: skipped ? 'update.wake_skipped' : 'update.wake',
          ...attrs,
          ...(skipped && { reason: skipped }),
        });
      } catch (error) {
        this.#conditions.settle(merged, 'failed');
        const failure = { ...attrs, error: this.#describe(error) };
        this.#trace.record('update.wake_failed', failure, 0, 'error');
        this.#deps.log({
          level: 'error',
          event: 'update.wake_failed',
          ...failure,
        });
      }
    }
  }

  /** Job wakes of one adapter, chat and thread run one after another. */
  #jobWakeKey(job: JobRecord) {
    const { adapterId, chatId } = this.#deps.store.resolveChat({
      adapterId: job.adapterId,
      chatId: job.chatId,
    });
    return JSON.stringify([adapterId, chatId, job.threadId]);
  }

  async #fireSchedule(
    schedule: ScheduleRecord,
    run: ScheduleRun,
    delayed: boolean,
  ): Promise<Pick<ScheduleRun, 'script' | 'status'> | ScheduleRun['status']> {
    const { store } = this.#deps;
    const { id, adapterId, chatId, createdBy, action } = schedule;
    const actor = schedule.operatorMutation?.editedBy ?? createdBy;
    const metered =
      this.#runtime.getAdapter(adapterId)?.capabilities.outboundPush ===
      'metered';
    const attrs = {
      adapterId,
      chatId,
      scheduleId: id,
      dueAt: run.dueAt,
      ...(metered && { 'push.metered': true }),
    };
    const delayNote = delayed
      ? systemMessages(this.#runtime.config.locale).delayed(
          new Date(run.dueAt).toISOString(),
        ) + '\n\n'
      : '';
    const authorized = () => {
      const current = store.getSchedule(id);
      return (
        current !== undefined &&
        (current.status === 'active' || current.status === 'done') &&
        isDeepStrictEqual(
          {
            ...current,
            status: schedule.status,
            nextDueAt: schedule.nextDueAt,
          },
          schedule,
        ) &&
        this.#scheduler.canRun(current)
      );
    };
    return this.#trace.span('schedule.fire', attrs, async () => {
      await this.#hooks.emit('schedule.fired', { scheduleId: id });
      const chat = store.resolveChat({ adapterId, chatId });
      const adapter = this.#chatAdapter(chat);
      const origin = store.getChat(chat);
      if (
        !adapter ||
        !origin ||
        !authorized() ||
        this.#removingPlatform(adapterId) ||
        (action.kind === 'agent' && this.#removingAgentRoute(chat))
      )
        return 'skipped';
      if (action.kind === 'message') {
        let blocked = false;
        const reminder =
          action.mentions === undefined
            ? prepareReminder(
                action.text,
                schedule.mentions,
                (userId) => store.getUserDisplay({ adapterId, userId }),
                this.#runtime.mentionSyntax(adapterId),
              )
            : { mentions: action.mentions, text: action.text };
        try {
          await this.#outbound.send(
            adapter,
            {
              ...schedule.target,
              text: delayNote + reminder.text,
              entities: reminderEntities(reminder.mentions).map((entity) => ({
                ...entity,
                offset: entity.offset + delayNote.length,
              })),
              parseTextMentions: false,
              ...(action.linkPreview === false && { linkPreview: false }),
            },
            {
              scheduled: true,
              beforeDelivery: () => {
                blocked = !authorized();
                if (blocked)
                  throw new Error('Schedule is no longer authorized');
                return () => {};
              },
            },
          );
          return 'sent';
        } catch (error) {
          if (blocked) return 'skipped';
          this.#deps.log({
            level: 'error',
            event: 'schedule.delivery_failed',
            scheduleId: id,
            error: this.#describe(error),
          });
          return error instanceof SendFailure && !error.deliveryUnknown
            ? 'failed'
            : 'delivery-unknown';
        }
      }
      if (action.kind === 'script') {
        const destination = store.resolveChat({
          adapterId,
          chatId:
            schedule.target.threadId === undefined
              ? schedule.target.chatId
              : `${schedule.target.chatId}_${schedule.target.threadId}`,
        });
        return runScheduleScript(schedule, run, {
          authorized,
          delayNote,
          locale: this.#runtime.config.locale,
          log: (event, error) =>
            this.#deps.log({
              level: 'error',
              event,
              scheduleId: id,
              error: this.#describe(error),
            }),
          previous: () => store.lastScriptOutcome(id, run.dueAt),
          redact: this.#redact,
          run: (argv, options) =>
            this.#execution.runScript(destination, argv, options),
          send: async (text) => {
            let blocked = false;
            try {
              await this.#outbound.send(
                adapter,
                {
                  ...schedule.target,
                  text,
                  format: 'markdown',
                  ...(action.linkPreview === false && { linkPreview: false }),
                },
                {
                  scheduled: true,
                  beforeDelivery: () => {
                    blocked = !authorized();
                    if (blocked)
                      throw new Error('Schedule is no longer authorized');
                    return () => {};
                  },
                },
              );
              return 'sent';
            } catch (error) {
              if (blocked) return 'skipped';
              this.#deps.log({
                level: 'error',
                event: 'schedule.delivery_failed',
                scheduleId: id,
                error: this.#describe(error),
              });
              return error instanceof SendFailure && !error.deliveryUnknown
                ? 'failed'
                : 'delivery-unknown';
            }
          },
        });
      }
      if (schedule.trigger.kind === 'condition')
        return this.#fireCondition(schedule, actor);
      // The schedule's link preview setting covers the final reply and send.message.
      const target: Omit<OutboundMessage, 'text'> = {
        ...schedule.target,
        mentions: schedule.mentions,
        ...(action.linkPreview === false && { linkPreview: false }),
      };
      const event: ScheduledInboundEvent = {
        type: 'schedule',
        scheduleId: id,
        ...schedule.address,
        chatId: store.resolveChat({
          adapterId,
          chatId: schedule.address.chatId,
        }).chatId,
        chatKind: origin.kind,
        userId: actor,
        messageId: `schedule:${id}:${run.dueAt}`,
        text: `[Scheduled task] ${action.prompt}`,
      };
      const message: InboundMessage = { ...event, type: 'message' };
      const stored = this.#trace.span('inbound.scheduled', attrs, () =>
        store.recordInbound(
          { ...chat, kind: origin.kind, title: origin.title },
          { adapterId, userId: actor, display: null },
          {
            ...chat,
            messageId: event.messageId,
            direction: 'inbound',
            userId: actor,
            replyTo: null,
            threadId: event.threadId ?? null,
            text: event.text,
            raw: { scheduleId: event.scheduleId, dueAt: run.dueAt },
          },
        ),
      );
      if (!stored) {
        this.#recordTrigger({
          ...chat,
          messageId: message.messageId,
          at: Date.now(),
          triggered: false,
          reason: 'duplicate',
        });
        return 'skipped';
      }
      const status = await this.#tasks.dispatch(
        adapter,
        chat,
        {
          message,
          seq: stored.seq,
          historySource: this.#tickets.scopeForUser(chat, actor),
          scheduled: {
            authorized,
            memory: true,
            model: action.model,
            target,
            delayNote,
          },
        },
        (taskId) =>
          this.#recordTrigger(
            {
              ...chat,
              messageId: message.messageId,
              at: Date.now(),
              triggered: true,
              reason: 'scheduled',
              taskId,
            },
            stored.seq,
          ),
      );
      if (
        status === 'sent' ||
        status === 'completed' ||
        status === 'delivery-unknown'
      )
        return status;
      return status === 'cancelled' ? 'skipped' : 'failed';
    });
  }

  /**
   * Runs a condition wake-up as a turn of its chat that continues the chat's
   * session, like a job wake-up, with the to-do the agent left.
   */
  async #fireCondition(
    schedule: ScheduleRecord,
    actor: string,
  ): Promise<ScheduleRun['status']> {
    const { trigger, id, adapterId, chatId } = schedule;
    if (trigger.kind !== 'condition' || !trigger.fired) return 'skipped';
    const attrs = { scheduleId: id, condition: trigger.condition.event };
    const wake = this.#wakeChat({
      chat: { adapterId, chatId },
      threadId: schedule.address.threadId,
      userId: actor,
      text: conditionWakeText(schedule, trigger.fired),
      messageId: `condition:${id}:${trigger.fired.at}`,
      reason: 'condition',
      raw: { scheduleId: id },
      attrs,
    });
    if (wake === 'deferred' || wake === 'dispatched') {
      this.#trace.record('condition.wake', { ...attrs, outcome: wake });
      return wake === 'dispatched' ? 'sent' : 'failed';
    }
    if ('skipped' in wake) {
      this.#trace.record('condition.wake', {
        ...attrs,
        outcome: 'skipped',
        reason: wake.skipped,
      });
      this.#deps.log({
        level: 'warn',
        event: 'condition.wake_skipped',
        ...attrs,
        reason: wake.skipped,
      });
      return 'skipped';
    }
    this.#trace.record('condition.wake', {
      ...attrs,
      outcome: 'dispatched',
      taskId: wake.taskId,
    });
    const status = await wake.done;
    return status === 'sent' ||
      status === 'completed' ||
      status === 'delivery-unknown'
      ? status
      : status === 'cancelled'
        ? 'skipped'
        : 'failed';
  }

  #schedulePushFailure(
    chat: ChatRef,
    attrs: {
      approvalId?: string;
      dueAt?: number;
      scheduleId?: string;
      taskId?: string;
    },
  ) {
    if (
      this.#runtime.getAdapter(chat.adapterId)?.capabilities.outboundPush !==
      'none'
    )
      return;
    const reason =
      'Scheduled delivery is unavailable on this platform. It only supports replies to incoming messages.';
    this.#trace.record(
      'schedule.push_unavailable',
      { ...chat, ...attrs, reason },
      0,
      'error',
    );
    return reason;
  }

  #operatorCanApprove(
    input: Parameters<Auth['resolveApproval']>[0],
    approval: ApprovalRecord,
  ) {
    if (!('callbackId' in input)) return false;
    const call = approval.continuation;
    const systemItem =
      approval.action === deploymentAction
        ? 'update'
        : approval.action === workspaceEditAction
          ? 'workspace'
          : approval.action === browserSiteAction
            ? 'browser'
            : undefined;
    if (systemItem) return this.#operators.has(input, input.userId, systemItem);
    if (call?.kind === 'schedule') {
      const { previous, schedule } = call.change;
      return (
        call.change.operatorApproval === true &&
        schedule.adapterId === input.adapterId &&
        schedule.chatId === input.chatId &&
        conversationId(schedule.target) === input.chatId &&
        (!previous ||
          this.#deps.store.resolveChat({
            adapterId: previous.adapterId,
            chatId: conversationId(previous.target),
          }).chatId === input.chatId) &&
        (this.#operators.grant(input, input.userId, 'schedules') ?? false)
      );
    }
    if (
      !isContentWrite(approval.action) ||
      call?.kind !== 'tool' ||
      call.name !== approval.action ||
      !this.#operators.has(input, input.userId, 'approvals')
    )
      return false;
    const source = this.#deps.store.getTask(approval.taskId);
    if (
      !source ||
      source.adapterId !== input.adapterId ||
      source.chatId !== input.chatId
    )
      return false;
    const write = contentWriteApproval(
      this.#deps.workspace,
      input,
      approval,
      call,
    );
    return Boolean(
      write &&
      (approval.action !== rulesWriteAction ||
        (approval.requester !== input.userId &&
          this.#operators.has(input, input.userId, 'rules'))),
    );
  }

  #resolveApproval(
    adapter: PlatformAdapter,
    input: Parameters<Auth['resolveApproval']>[0],
  ): LinkedApproval | { decision: 'expired' | 'owner-required' } | undefined {
    this.#tasks.revokeAuthority();
    const { store } = this.#deps;
    const result = this.#trace.span(
      'approval.resolve',
      {
        adapterId: input.adapterId,
        chatId: input.chatId,
        userId: input.userId,
      },
      () =>
        this.#auth.resolveApproval(
          input,
          (approval, schedule) => {
            const target = {
              adapterId: schedule.adapterId,
              chatId: conversationId(schedule.target),
            };
            if (
              approval.continuation?.kind === 'schedule' &&
              approval.continuation.change.ownerReviewDestination
            ) {
              const destination = store.deliveryAddress(target);
              if (
                !destination ||
                destination.chatId !== schedule.target.chatId ||
                destination.threadId !== schedule.target.threadId
              )
                return 'Schedule destination is unavailable';
            }
            const failure = this.#schedulePushFailure(target, {
              taskId: approval.taskId,
              approvalId: approval.id,
              scheduleId: schedule.id,
            });
            if (failure) return failure;
            const source = store.getTask(approval.taskId);
            if (
              source &&
              this.#canCompleteApproval(source, approval.requester) &&
              this.#canWriteChatKnowledge(source) &&
              (this.#auth.isOwner(input) || this.#scheduler.canRun(schedule))
            )
              return this.#runtime.config.scheduler?.maxActivePerUser ?? 20;
          },
          (approval) => this.#operatorCanApprove(input, approval),
          (approval) => {
            if (approval.action === sandboxRequestAction)
              return Boolean(
                sandboxReview(approval) &&
                this.#tasks.hasLiveApproval(approval.id),
              );
            if (approval.action === workspaceEditAction)
              return this.#canApplyWorkspaceEdit(approval);
            return (
              !isContentWrite(approval.action) ||
              this.#contentWriteApplies(approval)
            );
          },
          (approval, choice) => {
            if (approval.action !== sandboxRequestAction) return;
            // Other bots approve like people; only this bot's own echo is ignored.
            if (input.userId === adapter.botIdentity?.id) return false;
            const review = sandboxReview(approval);
            if (!review) return false;
            const owner = this.#auth.isOwner(input);
            const option = choice === 'approve' ? 'once' : choice;
            return (
              sandboxApprovalOptions(review, owner).includes(option) &&
              (owner ||
                (this.#operators.has(approval, input.userId, 'sandbox') &&
                  !this.#execution.requiresOwner(review)))
            );
          },
        ),
    );
    if (!result) return;
    if (result.decision === 'expired' || result.decision === 'owner-required')
      return result;
    const record = store.getApproval(result.id);
    if (!record) return;
    const source = store.getTask(record.taskId);
    const call = record.continuation;
    let sandboxGrant: LinkedApproval['sandboxGrant'] = result.standing;
    const sandbox = sandboxReview(record);
    if (sandboxGrant && sandboxGrant !== 'turn' && sandbox)
      this.#execution.recordStandingApproval(
        record,
        sandboxGrant,
        { adapterId: input.adapterId, userId: input.userId },
        record.decidedAt ?? Date.now(),
      );
    if (sandboxGrant && sandboxGrant !== 'turn' && sandbox?.newDomains.length) {
      try {
        this.#execution.egress.grant(
          record,
          sandboxGrant,
          sandbox.args.domains ?? [],
        );
      } catch (error) {
        sandboxGrant = 'failed';
        this.#deps.log({
          level: 'error',
          event: 'approval.sandbox_grant_failed',
          taskId: record.taskId,
          error: this.#describe(error),
        });
      }
    }
    const operator = 'operatorAuthority' in result && result.operatorAuthority;
    if (operator)
      this.#trace.record(
        'approval.operator',
        {
          adapterId: input.adapterId,
          chatId: input.chatId,
          userId: input.userId,
          approvalId: record.id,
          action: record.action,
          decision: result.decision,
        },
        0,
      );
    const contentOutcome =
      result.approved &&
      (isContentWrite(record.action) ||
        record.action === workspaceEditAction) &&
      call?.kind === 'tool' &&
      call.name === record.action
        ? this.#applyContentApproval(adapter, source, record, () =>
            operator
              ? this.#operatorCanApprove(input, record) === true
              : this.#auth.isOwner(input),
          )
        : undefined;
    const sourceAdapter = source && this.#runtime.getAdapter(source.adapterId);
    // A background task's source message is not a request; it gets no reaction.
    const reaction =
      source &&
      !source.purpose &&
      sourceAdapter &&
      record.action !== deploymentAction &&
      record.action !== pushApprovalAction
        ? this.#outbound.setStatusReaction(
            sourceAdapter,
            source,
            result.approved && sandboxGrant !== 'failed'
              ? 'approved'
              : 'denied',
            'approval.reaction',
          )
        : undefined;
    const live = this.#tasks.resolveApproval(result.id, {
      ...result,
      contentOutcome,
      decidedBy: record.decidedBy ?? undefined,
      reaction,
      sandboxGrantFailed: sandboxGrant === 'failed',
      sandboxAuthorized:
        sandbox &&
        (() =>
          !this.#isStopping() &&
          this.#runtime.getAdapter(adapter.id) === adapter &&
          (this.#auth.isOwner(input) ||
            (result.standing !== 'all' &&
              !this.#execution.requiresOwner(sandbox) &&
              this.#operators.has(record, input.userId, 'sandbox')))),
    });
    return { ...result, live, contentOutcome, reaction, record, sandboxGrant };
  }

  #canApplyWorkspaceEdit(record: ApprovalRecord) {
    // The requester belongs to the platform of the requesting chat, which can
    // differ from the platform whose owner DM shows the card.
    const source = this.#deps.store.getTask(record.taskId);
    return (
      isWorkspaceEditApproval(record) &&
      source !== undefined &&
      this.#auth.isOwner({
        adapterId: source.adapterId,
        userId: record.requester,
      })
    );
  }

  /**
   * Whether a content write approval still names the file its arguments
   * resolve to in the requesting task's chat, which differs from the card's
   * chat when the card went to the owner's DM.
   */
  #contentWriteApplies(record: ApprovalRecord) {
    const { store, workspace } = this.#deps;
    const source = store.getTask(record.taskId);
    return Boolean(
      source &&
      contentWriteApproval(
        workspace,
        store.resolveChat(source),
        record,
        record.continuation,
      ),
    );
  }

  async #applyContentApproval(
    adapter: PlatformAdapter,
    source: TaskRecord | undefined,
    record: ApprovalRecord,
    authorized: () => boolean,
  ) {
    const current = () =>
      Boolean(
        source &&
        this.#canCompleteApproval(source, record.requester) &&
        this.#runtime.getAdapter(record.adapterId) === adapter &&
        (record.action === workspaceEditAction
          ? this.#canApplyWorkspaceEdit(record)
          : this.#contentWriteApplies(record)) &&
        authorized(),
      );
    try {
      if (source && current()) {
        const outcome = await this.#tasks.runApprovedTool(
          adapter,
          record,
          source,
          current,
        );
        if (outcome) return outcome.result as ContentWriteOutcome;
      }
    } catch (error) {
      this.#deps.log({
        level: 'warn',
        event: 'approval.content_write_failed',
        taskId: source?.id,
        error: this.#describe(error),
      });
    }
    return { error: 'The content write could not be completed' };
  }

  async #expireApprovals(now: number, adapterIds: readonly string[]) {
    await this.#completeExpiredApprovals(
      this.#deps.store.expireApprovals(now, adapterIds),
    );
  }

  async #completeExpiredApprovals(
    expired: ApprovalRecord[],
    reason: 'expired' | 'sandbox-mode-changed' = 'expired',
  ) {
    const { store } = this.#deps;
    const sandboxStale = reason === 'sandbox-mode-changed';
    // The waiting agent gets the expiry as its tool result and reports it.
    const live = new Set(
      expired
        .filter(({ id }) =>
          this.#tasks.resolveApproval(
            id,
            sandboxStale ? { approved: false, sandboxStale } : 'expired',
          ),
        )
        .map(({ id }) => id),
    );
    for (const record of expired) {
      const { adapterId, chatId, id, taskId, promptMessageId, promptFormat } =
        record;
      const chat = { adapterId, chatId };
      await this.#trace.span(
        sandboxStale ? 'approval.sandbox_mode_changed' : 'approval.expired',
        { ...chat, taskId, approvalId: id },
        async () => {
          const adapter = this.#runtime.getAdapter(adapterId);
          if (!adapter) return;
          const address = store.deliveryAddress(chat);
          if (address && promptMessageId)
            await this.#approvalFeedback(
              adapter,
              chat,
              {
                ...promptFormat,
                chatId: address.chatId,
                messageId: promptMessageId,
                decision: 'expired',
              },
              {
                sandbox: record.action === sandboxRequestAction,
                sandboxStale,
                threadId: address.threadId,
              },
            );
          this.#pushApprovals.discard(record);
          const source = store.getTask(taskId);
          // A background review's card is all the owner sees of it: its
          // reviewed chat gets no reaction and no notice.
          if (
            !source ||
            source.purpose ||
            record.action === deploymentAction ||
            record.action === pushApprovalAction
          )
            return;
          // The card can be in the owner's DM on another platform than the request.
          const sourceAdapter = this.#runtime.getAdapter(source.adapterId);
          if (!sourceAdapter) return;
          await this.#outbound.setStatusReaction(
            sourceAdapter,
            source,
            'none',
            'approval.reaction',
          );
          if (record.action === sandboxRequestAction || live.has(id)) return;
          const m = approvalMessages(this.#runtime.config.locale).outcomes;
          const continuation = record.continuation;
          const text =
            continuation?.kind === 'schedule'
              ? m.scheduleExpired(continuation.change.schedule.id.slice(0, 6))
              : m.expired;
          await this.#notifyApproval(sourceAdapter, source, text, record);
        },
      );
    }
  }

  // Remove the buttons from a card whose request was withdrawn before anyone
  // answered it, or that a newer reply review card replaced.
  async #closeWithdrawnApproval(id: string, replaced = false) {
    const { store } = this.#deps;
    const record = store.getApproval(id);
    if (record?.status !== 'cancelled') return;
    this.#tasks.resolveApproval(id);
    this.#pushApprovals.discard(record);
    if (!record.promptMessageId) return;
    const { adapterId, chatId, promptMessageId, promptFormat } = record;
    const chat = { adapterId, chatId };
    const adapter = this.#runtime.getAdapter(adapterId);
    const address = store.deliveryAddress(chat);
    if (!adapter || !address) return;
    await this.#approvalFeedback(
      adapter,
      chat,
      {
        ...promptFormat,
        chatId: address.chatId,
        messageId: promptMessageId,
        decision: 'cancelled',
      },
      {
        threadId: address.threadId,
        ...(replaced && {
          decisionText: approvalMessages(this.#runtime.config.locale)
            .replyReviewCard.replaced,
        }),
      },
    );
  }

  #canCompleteApproval(source: TaskRecord, requester: string) {
    const { store } = this.#deps;
    return (
      Boolean(store.getChat(source)) &&
      (this.#auth.isAllowlisted(source) ||
        this.#auth.isOwner({ ...source, userId: requester }) ||
        // The owner started this turn from the console in a chat that is not
        // allowlisted, and decides its approvals there.
        store.triggerForTask(source)?.ownerAuthorized === true)
    );
  }

  #canWriteChatKnowledge(source: TaskRecord) {
    const { store } = this.#deps;
    const chat = store.resolveChat(source);
    return (
      store.getMessage(
        chat,
        source.sourceMessageId,
        source.sourceChatId ?? '',
        false,
      )?.incognitoId == null
    );
  }

  /**
   * The task whose requester hears that their card was declined. Nobody does
   * when they declined it themselves, or when the agent still waits for the
   * card and tells them.
   */
  #denialNotice({ approved, live, record }: LinkedApproval) {
    const source = this.#deps.store.getTask(record.taskId);
    if (
      approved ||
      live ||
      !source ||
      source.purpose ||
      record.action === deploymentAction ||
      record.action === pushApprovalAction ||
      record.action === sandboxRequestAction ||
      this.#decidedByRequester(source, record)
    )
      return;
    return source;
  }

  #sameChat(a: ChatRef, b: ChatRef) {
    const { store } = this.#deps;
    const [first, second] = [store.resolveChat(a), store.resolveChat(b)];
    return (
      first.adapterId === second.adapterId && first.chatId === second.chatId
    );
  }

  #decidedByRequester(
    source: TaskRecord,
    { adapterId, decidedBy, requester }: ApprovalRecord,
  ) {
    if (decidedBy === null) return false;
    if (source.adapterId === adapterId) return decidedBy === requester;
    // Only the owner's DM shows a card on another platform than the request,
    // where the same person has another user ID.
    return (
      this.#auth.isOwner({ adapterId: source.adapterId, userId: requester }) &&
      this.#auth.isOwner({ adapterId, userId: decidedBy })
    );
  }

  /**
   * Whether the message that typed a denial is free to answer it, for a
   * platform that shows the decision as a reply: the agent does not report
   * the denial, and no notice to the requester needs the same message.
   */
  #denialTakesReply(result: LinkedApproval, relayed: boolean) {
    if (result.approved || result.live) return false;
    const { record } = result;
    const source = this.#denialNotice(result);
    return relayed || !source || !this.#sameChat(source, record);
  }

  /**
   * Keeps a denial that no waiting agent hears of where later turns read it:
   * in the card's stored text and, when the card went to another chat, as a
   * stored line without the card's content in the requesting chat. Nothing
   * is sent. A platform that shows no decision on its cards gets the card
   * edited.
   */
  async #recordDenial(adapter: PlatformAdapter, record: ApprovalRecord) {
    const { store, log } = this.#deps;
    const { promptMessageId, continuation } = record;
    if (promptMessageId && !isConsoleMessage(promptMessageId)) {
      await this.#showDenial(adapter, record, promptMessageId);
      this.#recordCardDecision(record, promptMessageId, 'deny');
    }
    const source = store.getTask(record.taskId);
    if (!source || source.purpose || !store.getChat(source)) return;
    if (continuation?.kind !== 'tool' && continuation?.kind !== 'schedule')
      return;
    const chat = store.resolveChat(source);
    if (this.#sameChat(chat, record)) return;
    const message = store.getMessage(
      chat,
      source.sourceMessageId,
      source.sourceChatId ?? '',
      false,
    );
    const { decisions } = approvalMessages(this.#runtime.config.locale);
    try {
      store.recordOutbound({
        ...chat,
        messageId: consoleMessageId(),
        direction: 'outbound',
        userId: null,
        incognitoId: message?.incognitoId ?? undefined,
        replyTo: sourceReplyTo(store, source) ?? null,
        threadId: message?.threadId ?? null,
        text: `${record.action} ${decisions.deny}`,
        raw: null,
        metadata: {
          botMessage: true,
          incognitoThread: message?.metadata?.incognitoThread,
        },
      });
    } catch (error) {
      log({
        level: 'error',
        event: 'approval.denial_record_failed',
        taskId: source.id,
        approvalId: record.id,
        error: this.#describe(error),
      });
    }
  }

  /** Edits a declined card on a platform that has no approval feedback. */
  async #showDenial(
    adapter: PlatformAdapter,
    record: ApprovalRecord,
    messageId: string,
  ) {
    const { store, log } = this.#deps;
    if (
      adapter.respondToApproval ||
      !adapter.updateChoices ||
      // The sandbox feedback already sent its decision.
      record.action === sandboxRequestAction
    )
      return;
    const address = store.deliveryAddress(record);
    const card = store.getMessage(record, messageId, '', false);
    if (!address || !card) return;
    const { decisions } = approvalMessages(this.#runtime.config.locale);
    const { entities, pre } = record.promptFormat ?? {};
    try {
      await this.#outbound.edit(
        adapter,
        { chatId: address.chatId, threadId: address.threadId, messageId },
        `${card.text}\n\n${decisions.deny}`,
        AbortSignal.timeout(8_000),
        {
          buttons: [],
          entities: entities ?? (pre && [{ ...pre, type: 'pre' }]),
        },
      );
    } catch (error) {
      log({
        level: 'error',
        event: 'approval.feedback_failed',
        adapterId: adapter.id,
        error: this.#describe(error),
      });
    }
  }

  async #approvalOutcome(
    cardAdapter: PlatformAdapter,
    result: LinkedApproval,
    message?: InboundMessage,
  ) {
    await result.reaction;
    const { store, log } = this.#deps;
    const { record, approved, scheduleApplied } = result;
    if (!approved && !result.live)
      await this.#recordDenial(cardAdapter, record);
    if (record.action === pushApprovalAction)
      return this.#pushApprovals.decide(record, approved);
    const source = store.getTask(record.taskId);
    if (
      !source ||
      record.action === deploymentAction ||
      record.action === sandboxRequestAction
    )
      return;
    const m = approvalMessages(this.#runtime.config.locale).outcomes;
    const outcomeText = (outcome: ContentWriteOutcome) =>
      'error' in outcome
        ? m.failed
        : 'stale' in outcome
          ? m.workspaceEditStale(outcome.stale)
          : m.applied('paths' in outcome ? outcome.paths : [outcome.path]);
    // A background review's card lives in the owner's DM and nothing reaches
    // the reviewed chat: the result of an applied change answers the card.
    if (source.purpose) {
      if (result.contentOutcome)
        await this.#answerCard(
          cardAdapter,
          record,
          outcomeText(await result.contentOutcome),
          message,
        );
      return;
    }
    // The waiting agent gets the outcome as its tool result and reports it.
    if (result.live || (!approved && !this.#denialNotice(result))) return;
    // A ticket's private card is decided in the owner's DM; its outcome goes to the ticket.
    const sameAdapter = source.adapterId === cardAdapter.id;
    const adapter = sameAdapter
      ? cardAdapter
      : this.#runtime.getAdapter(source.adapterId);
    if (!adapter) return;
    if (!sameAdapter) message = undefined;
    const { locale } = this.#runtime.config;
    if (result.contentOutcome) {
      await this.#notifyApproval(
        adapter,
        source,
        outcomeText(await result.contentOutcome),
        record,
        message,
      );
      return;
    }
    const continuation = record.continuation;
    let text = approved ? m.interrupted : m.denied;
    if (continuation?.kind === 'schedule') {
      const { schedule, previous } = continuation.change;
      const ref = schedule.id.slice(0, 6);
      if (!approved) text = m.scheduleDenied(ref);
      else if (!scheduleApplied) text = m.scheduleFailed(ref);
      else {
        const timing =
          schedule.trigger.kind === 'once'
            ? undefined
            : scheduleRecordTime(schedule, locale, Date.now());
        text = previous
          ? m.scheduleUpdated(ref, timing)
          : m.scheduleCreated(ref, timing);
      }
    } else if (approved && continuation?.kind === 'tool') {
      text = m.failed;
      try {
        if (
          this.#canCompleteApproval(source, record.requester) &&
          (await this.#tasks.runApprovedTool(adapter, record, source))
        )
          text = m.completed;
      } catch (error) {
        log({
          level: 'error',
          event: 'approval.action_failed',
          taskId: source.id,
          error: this.#describe(error),
        });
      }
    }
    await this.#notifyApproval(
      adapter,
      source,
      text,
      record,
      !approved && (adapter.capabilities.outboundPush ?? 'free') !== 'free'
        ? message
        : undefined,
    );
  }

  async #notifyApproval(
    adapter: PlatformAdapter,
    source: TaskRecord,
    text: string,
    card: ApprovalRecord,
    responseTo?: InboundMessage,
  ) {
    const { store, log } = this.#deps;
    const chat = store.resolveChat(source);
    if (
      responseTo &&
      store.resolveChat({ ...chat, chatId: conversationId(responseTo) })
        .chatId !== chat.chatId
    )
      responseTo = undefined;
    if (!responseTo && (adapter.capabilities.outboundPush ?? 'free') !== 'free')
      return;
    const message = store.getMessage(
      chat,
      source.sourceMessageId,
      source.sourceChatId ?? '',
      false,
    );
    const address = responseTo ?? store.deliveryAddress(source);
    if (!address) return;
    // A turn the gateway started has no platform message, so the outcome answers its card.
    const replyTo = startedByGateway(store, source)
      ? card.promptMessageId &&
        card.adapterId === adapter.id &&
        store.resolveChat(card).chatId === chat.chatId
        ? card.promptMessageId
        : undefined
      : message && !message.deleted
        ? sourceReplyTo(store, source)
        : undefined;
    try {
      await this.#outbound.send(
        adapter,
        {
          ...(responseTo
            ? reply(responseTo, '')
            : {
                chatId: address.chatId,
                threadId: address.threadId,
                replyTo,
              }),
          ...chatSetupText(text),
        },
        {
          incognitoThreadId: messageIncognitoThreadId(message),
          threadReplyTo: source.sourceMessageId,
        },
      );
    } catch (error) {
      log({
        level: 'error',
        event: 'approval.outcome_failed',
        taskId: source.id,
        error: this.#describe(error),
      });
    }
  }

  /**
   * Sends an approval's outcome into the card's own chat as a reply to the
   * card, or to the decision message where pushes are metered.
   */
  async #answerCard(
    adapter: PlatformAdapter,
    card: ApprovalRecord,
    text: string,
    responseTo?: InboundMessage,
  ) {
    const { store, log } = this.#deps;
    if (
      responseTo &&
      store.resolveChat({ ...card, chatId: conversationId(responseTo) })
        .chatId !== store.resolveChat(card).chatId
    )
      responseTo = undefined;
    if (!responseTo && (adapter.capabilities.outboundPush ?? 'free') !== 'free')
      return;
    const address = responseTo ?? store.deliveryAddress(card);
    if (!address) return;
    try {
      await this.#outbound.send(adapter, {
        ...(responseTo
          ? reply(responseTo, '')
          : {
              chatId: address.chatId,
              threadId: address.threadId,
              replyTo: card.promptMessageId ?? undefined,
            }),
        ...chatSetupText(text),
      });
    } catch (error) {
      log({
        level: 'error',
        event: 'approval.outcome_failed',
        taskId: card.taskId,
        approvalId: card.id,
        error: this.#describe(error),
      });
    }
  }

  /** Marks a card as decided in its stored text, keeping the pending text as an edit. */
  #recordCardDecision(
    chat: ChatRef,
    messageId: string,
    decision: ApprovalFeedback['decision'],
  ) {
    const { store } = this.#deps;
    const { locale, timezone } = this.#runtime.config;
    const card = decision && store.getMessage(chat, messageId, '', false);
    if (!card) return;
    const record = store.findApprovalByPrompt(chat, messageId);
    const userId = decision === 'expired' ? undefined : record?.decidedBy;
    const by =
      userId &&
      (store.getUserDisplay({ adapterId: chat.adapterId, userId }) ?? userId);
    const { format } = new Intl.DateTimeFormat('sv-SE', {
      dateStyle: 'short',
      timeStyle: 'short',
      timeZone: timezone,
    });
    store.reviseMessageText(
      card.seq,
      decidedCard(locale, card.text, decision, {
        at: format(record?.decidedAt ?? this.#now()),
        ...(by && { by }),
      }),
    );
  }

  async #approvalFeedback(
    adapter: PlatformAdapter,
    chat: ChatRef,
    feedback: Omit<ApprovalFeedback, 'decisionText' | 'notice' | 'prompt'>,
    {
      decisionText: shownDecision,
      edit = true,
      ownerRequired = false,
      sandbox = false,
      sandboxGrant,
      sandboxPackages,
      sandboxStale = false,
      threadId,
    }: {
      /** What the card says instead of the decision's usual wording. */
      decisionText?: string;
      edit?: boolean;
      ownerRequired?: boolean;
      sandbox?: boolean;
      sandboxGrant?: LinkedApproval['sandboxGrant'];
      sandboxPackages?: boolean;
      sandboxStale?: boolean;
      threadId?: string;
    } = {},
  ) {
    const { locale } = this.#runtime.config;
    // A card only the console shows has no platform message to edit.
    if (isConsoleMessage(feedback.messageId)) {
      this.#recordCardDecision(chat, feedback.messageId, feedback.decision);
      return;
    }
    const m = systemMessages(locale).sandbox;
    const decisionText =
      shownDecision ??
      (sandboxGrant === 'failed'
        ? m.grantFailed
        : sandboxStale
          ? m.networkMode.stale
          : sandboxPackages && feedback.decision === 'approve'
            ? m.packages.approved
            : sandboxGrant === 'turn'
              ? m.turnGranted
              : sandboxGrant
                ? m.granted(sandboxGrant)
                : sandbox && feedback.decision
                  ? {
                      approve: m.approved,
                      deny: m.denied,
                      expired: m.expired,
                      cancelled: undefined,
                    }[feedback.decision]
                  : undefined);
    if (!adapter.respondToApproval) {
      const text = ownerRequired ? m.ownerRequired : decisionText;
      if (text)
        await this.#outbound.send(adapter, {
          chatId: feedback.chatId,
          threadId,
          replyTo: feedback.messageId,
          text,
        });
      return;
    }
    const prompt =
      edit && feedback.decision
        ? this.#deps.store.getMessage(chat, feedback.messageId, '')?.text
        : undefined;
    try {
      await this.#trace.span('approval.feedback', { ...chat }, () =>
        this.#outbound.respondToApproval(adapter, {
          ...feedback,
          ...(threadId !== undefined && { threadId }),
          ...approvalDecisionText(locale, feedback.decision),
          ...(decisionText && { notice: decisionText, decisionText }),
          ...(ownerRequired && { notice: m.ownerRequired }),
          ...(!edit ? { decisionText: undefined } : undefined),
          prompt,
        }),
      );
    } catch (error) {
      this.#deps.log({
        level: 'error',
        event: 'approval.feedback_failed',
        adapterId: adapter.id,
        error: this.#describe(error),
      });
    }
  }

  async #chatAgentSetting(
    chat: ChatRef,
    name: 'fast' | 'thinking',
    args: string,
    send: (text: string, choices?: readonly PromptChoice[]) => Promise<void>,
    isCurrentOwner: () => boolean,
  ): Promise<void> {
    const { store } = this.#deps;
    const m = systemMessages(this.#runtime.config.locale);
    let current = store.getChat(chat);
    let route = this.#tasks.route(chat, current);
    const agent = route.selected?.agent;
    const field = name === 'fast' ? 'serviceTier' : name;
    const label = m.settingLabels[field];
    const fastTier = args === 'on' ? 'fast' : 'default';
    if (
      name === 'fast' &&
      (!agent ||
        (!acceptsServiceTier(agent, fastTier) &&
          (args || !acceptsServiceTier(agent, 'fast'))))
    )
      return send(m.fastUnsupported);

    let catalogLevels: readonly string[] | undefined;
    if (name === 'thinking') {
      catalogLevels = await this.#tasks.thinkingLevels(route);
      if (!isCurrentOwner()) return;
      current = store.getChat(chat);
      const latest = this.#tasks.route(chat, current);
      if (
        latest.selected !== route.selected ||
        latest.model.value !== route.model.value
      )
        return this.#chatAgentSetting(chat, name, args, send, isCurrentOwner);
      route = latest;
    }
    const levels = catalogLevels ?? agent?.settings?.thinking;
    const setting =
      name === 'thinking' ? route.resolveThinking(catalogLevels) : route[field];

    if (!args) {
      const { value, source } = setting;
      const status = this.#tasks.status(chat);
      const effective =
        field === 'serviceTier'
          ? formatServiceTier(
              status.serviceTier === undefined
                ? status.defaults?.serviceTier
                : status.serviceTier,
              m,
            )
          : (value ?? status.defaults?.effort ?? m.unset);
      return send(
        m.settingCurrent(label, effective, m.settingSources[source]),
        name === 'thinking'
          ? commandChoices([...(levels ?? []), 'default'])
          : commandChoices([
              ...(agent && acceptsServiceTier(agent, 'fast') ? ['on'] : []),
              ...(agent && acceptsServiceTier(agent, 'default')
                ? ['off', 'default']
                : []),
            ]),
      );
    }

    if (name === 'thinking' && args !== 'default') {
      if (!levels?.length) return send(m.thinkingUnsupported);
      if (!levels.includes(args))
        return send(m.thinkingUsage(levels.join('|')));
    }
    if (name === 'fast' && !['on', 'off', 'default'].includes(args))
      return send(m.fastUsage);

    const value = args === 'default' ? null : name === 'fast' ? fastTier : args;
    if (current && current[field] !== value) {
      const update: ChatRoute = { [field]: value };
      const next = this.#tasks.route(chat, { ...current, ...update });
      const nextSetting =
        name === 'thinking' ? next.resolveThinking(catalogLevels) : next[field];
      const invalidate =
        setting.value !== nextSetting.value &&
        !agent?.settings?.perTurn?.includes(field);
      if (invalidate) this.#tasks.invalidateSession(chat);
      store.setChatRoute(chat, update, invalidate);
    }
    return send(
      value === null
        ? m.settingCleared(label)
        : m.settingSet(
            label,
            field === 'serviceTier' ? formatServiceTier(value, m) : value,
          ),
    );
  }

  async #showProviderModels(
    chat: ChatRef,
    id: string,
    send: CommandSend,
    canChoose: () => boolean,
  ) {
    const m = systemMessages(this.#runtime.config.locale);
    const agent = this.#runtime.getAgent(id)?.agent;
    if (!canChoose()) return;
    if (!agent || this.#removingAgent(id))
      return send(this.#runtime.unavailable(id) || m.agentUnavailable);
    const available = () =>
      this.#runtime.getAgent(id)?.agent === agent && !this.#removingAgent(id);
    let models: readonly string[];
    try {
      models = agent.listModels
        ? await untilAborted(
            AbortSignal.timeout(this.#modelCatalogTimeoutMs),
            async () => agent.listModels?.() ?? [],
          )
        : [];
    } catch (error) {
      this.#deps.log({
        level: 'warn',
        event: 'choice.models_unavailable',
        ...chat,
        error: this.#describe(error),
      });
      if (canChoose()) await send(m.choices.unavailable);
      return;
    }
    if (!canChoose()) return;
    if (!available())
      return send(this.#runtime.unavailable(id) || m.agentUnavailable);
    const choices = commandChoices([...models, 'default']).map(({ label }) => ({
      label,
      value: `${id} ${label}`,
    }));
    return send(m.providerModels(id), choices, undefined, {
      canChoose: () => canChoose() && available(),
      describePage: (page) =>
        m.choices.values(page.map(({ label }) => label).join(' · ')),
    });
  }

  async #setChatModel(
    chat: ChatRef,
    provider: string | null | undefined,
    model: string | null,
    send: CommandSend,
    canChoose: () => boolean,
  ) {
    const { store } = this.#deps;
    const m = systemMessages(this.#runtime.config.locale);
    const target = provider ? this.#runtime.getAgent(provider) : undefined;
    let catalog:
      | {
          agent: NonNullable<typeof target>['agent'];
          levels: readonly string[] | undefined;
          model: string | undefined;
        }
      | undefined;

    while (canChoose()) {
      if (
        provider &&
        (!target ||
          this.#runtime.getAgent(provider) !== target ||
          this.#removingAgent(provider))
      )
        return send(this.#runtime.unavailable(provider) || m.agentUnavailable);
      const current = store.getChat(chat);
      const route = this.#tasks.route(chat, current);
      const update: ChatRoute = { model };
      // An explicit provider default takes precedence over a workspace model.
      if (
        target &&
        model === null &&
        store.getWorkspaceSettings(chat)?.agent?.model
      )
        update.model = target.config.model ?? 'default';
      if (
        provider === null ||
        (provider !== undefined && route.agentId !== provider)
      )
        update.agentId = provider;
      const next = this.#tasks.route(
        chat,
        current && { ...current, ...update },
      );
      const switching = route.agentId !== next.agentId;
      const agent = next.selected?.agent;
      if (next.agentId && this.#removingAgent(next.agentId))
        return send(m.choices.unavailable);

      const cleared: string[] = [];
      if (switching && agent) {
        if (current?.thinking) {
          const nextModel = next.model.value;
          if (
            !catalog ||
            catalog.agent !== agent ||
            catalog.model !== nextModel
          ) {
            catalog = {
              agent,
              model: nextModel,
              levels: await this.#tasks.thinkingLevels(next),
            };
            // Reload the chat route and recheck permission after the catalog call.
            continue;
          }
          if (
            !(catalog.levels ?? agent.settings?.thinking)?.includes(
              current.thinking,
            )
          ) {
            update.thinking = null;
            cleared.push(m.settingLabels.thinking);
          }
        }
        if (
          current?.serviceTier &&
          !acceptsServiceTier(agent, current.serviceTier)
        ) {
          update.serviceTier = null;
          cleared.push(m.settingLabels.serviceTier);
        }
      }
      if (
        current &&
        (current.model !== update.model ||
          (update.agentId !== undefined &&
            current.agentId !== update.agentId) ||
          cleared.length)
      ) {
        const invalidate =
          switching ||
          (route.model.value !== next.model.value &&
            !agent?.settings?.perTurn?.includes('model'));
        if (invalidate) this.#tasks.invalidateSession(chat);
        store.setChatRoute(chat, update, invalidate);
      }
      const text =
        provider === null
          ? m.modelRouteCleared
          : model === null
            ? m.providerModelDefault
            : m.settingSet(m.settingLabels.model, model);
      const result =
        switching && next.agentId
          ? [m.settingSet(m.settingLabels.provider, next.agentId), text]
          : [text];
      if (cleared.length)
        result.push(m.agentOverridesCleared(cleared.join(', ')));
      return send(result.join('\n'));
    }
  }

  /** Operators receive no code; it goes to the owner's direct message. */
  async #newPairingCode(
    adapter: PlatformAdapter,
    message: InboundMessage,
    args: string,
    operator?: () => boolean,
  ) {
    const { config } = this.#runtime;
    const { pairing } = systemMessages(config.locale);
    const send = (text: string) =>
      this.#outbound.send(adapter, {
        ...reply(message, ''),
        ...chatSetupText(text),
      });
    if (!operator && message.chatKind !== 'dm') {
      await send(pairing.directOnly);
      return;
    }
    const id = /^new\s+([A-Za-z0-9_][A-Za-z0-9_.:-]*)$/i.exec(args)?.[1];
    if (!id) {
      await send(pairing.useNew);
      return;
    }
    const target = this.#runtime.getAdapter(id);
    const link = await pairingContact(this.#trace, target);
    if (
      this.#isStopping() ||
      this.#runtime.getAdapter(adapter.id) !== adapter ||
      !(operator
        ? operator()
        : this.#auth.isOwner({ adapterId: adapter.id, userId: message.userId }))
    )
      return;
    const current = this.#runtime.config;
    if (!current.platforms.some((entry) => entry.id === id)) {
      await send(
        current.agents.some((entry) => entry.id === id)
          ? pairing.platformOnly(id)
          : pairing.unknown(id),
      );
      return;
    }
    if (this.#auth.owners(id).length) {
      await send(pairing.owned(id));
      return;
    }
    if (operator && !this.#ownerRoute(adapter.id)) {
      await send(pairing.ownerUnavailable);
      return;
    }
    const code = this.#auth.createPairingCode(id);
    const text = pairing.code(
      id,
      code,
      this.#runtime.getAdapter(id) === target ? link : undefined,
    );
    // The owner's own request is answered in place; an operator's goes to the owner privately.
    if (operator) {
      await send(
        (await this.#sendOwnerSecret(text, 'pairing.code', adapter.id))
          ? pairing.sentToOwner(id)
          : pairing.ownerUnavailable,
      );
      return;
    }
    const sent = await this.#outbound.sendSecret(adapter, {
      ...reply(message, ''),
      ...chatSetupText(text),
    });
    if (!sent) await send(pairing.sendFailed(id));
  }

  #resetConversation(
    adapter: PlatformAdapter,
    chat: ChatRef,
    message: InboundMessage,
    seq: number,
    { name, args }: Command,
  ) {
    const { store } = this.#deps;
    chat = store.resolveChat(chat);
    if (
      this.#removingPlatform(adapter.id) ||
      this.#removingAgentRoute(chat) ||
      !canRunCommand(
        name,
        this.#auth.isOwner({ adapterId: adapter.id, userId: message.userId }),
        this.#auth.isAllowlisted(chat),
      )
    )
      return;
    const m = systemMessages(this.#runtime.config.locale);
    const incognitoId = store.getChat(chat)?.incognitoId ?? undefined;
    const active = incognitoId !== undefined;
    const state = active ? m.incognitoEnabled : m.incognitoOff;
    const desired =
      name === 'incognito' && (args === 'on' || (args !== 'off' && !active));
    if (name === 'incognito' && active === desired)
      return { incognitoId, text: state };
    if (!this.#tasks.resetSession(chat, desired ? seq : null)) {
      const busy = m.newBusy(name);
      return {
        incognitoId,
        text: name === 'incognito' || active ? `${state} ${busy}` : busy,
      };
    }
    if (active || desired) {
      this.#summaries.cancelChat(chat);
      this.#backgroundMemory.cancel(chat);
      this.#replyReviewer.cancel(chat);
      if (!desired) this.#backgroundMemory.observe(chat);
    }
    return desired
      ? { incognitoId: seq, sessionBoundary: true, text: m.incognitoOn }
      : { text: active ? m.incognitoOff : m.newSuccess };
  }

  async #command(
    adapter: PlatformAdapter,
    chat: ChatRef,
    message: InboundMessage,
    seq: number,
    owner: boolean,
    { name, args }: Command,
    {
      address,
      finish,
      incognitoThreadId,
      onTask,
      rawMessage = message,
      operatorGrant: openingGrant,
    }: {
      address?: ChoiceAddress;
      finish?: (text: FinishText) => Promise<void>;
      incognitoThreadId?: number;
      onTask?: (taskId: string) => void;
      operatorGrant?: string;
      rawMessage?: InboundMessage;
    } = {},
  ) {
    const { store } = this.#deps;
    const { locale } = this.#runtime.config;
    const m = systemMessages(locale);
    const principal = { adapterId: adapter.id, userId: message.userId };
    const isCurrentOwner = () =>
      !this.#isStopping() &&
      this.#runtime.getAdapter(adapter.id) === adapter &&
      this.#auth.isOwner(principal);
    // System-scope commands map to system grant items, others to chat items.
    // `/forgot` beyond the sender's own messages needs the `forgot` item.
    const commandItem = (command: Command['name'], commandArgs = '') =>
      command === 'forgot'
        ? 'forgot'
        : (systemCommandItem(command, commandArgs) ?? `/${command}`);
    const canRunAsOperator = (command: Command['name']) =>
      !this.#isStopping() &&
      this.#runtime.getAdapter(adapter.id) === adapter &&
      this.#operators.has(chat, message.userId, commandItem(command));
    const operatorGrant = owner
      ? undefined
      : (openingGrant ??
        this.#operators.grant(chat, message.userId, commandItem(name, args)));
    const holdsGrant = (
      command: Command['name'],
      grant: string | undefined,
      commandArgs = '',
    ) =>
      grant !== undefined &&
      !this.#isStopping() &&
      this.#runtime.getAdapter(adapter.id) === adapter &&
      this.#operators.grant(
        chat,
        message.userId,
        commandItem(command, commandArgs),
        grant,
      ) === grant;
    const isCurrentAuthorized = () =>
      owner ? isCurrentOwner() : holdsGrant(name, operatorGrant, args);
    const selectedCommand = m.choices.answer(
      args ? `${commandText(name)} ${args}` : commandText(name),
    );
    const respond =
      (
        finish?: (text: FinishText) => Promise<void>,
        existing?: ChoiceAddress,
        selection = selectedCommand,
      ): CommandSend =>
      async (
        text,
        choices = [],
        fallback,
        { canChoose, command: choiceCommand = name, describePage, select } = {},
      ) => {
        const choiceGrant =
          choiceCommand === name
            ? operatorGrant
            : this.#operators.grant(
                chat,
                message.userId,
                commandItem(choiceCommand),
              );
        const mayChoose = () =>
          (canChoose?.() ?? isCurrentAuthorized()) &&
          (owner ? isCurrentOwner() : holdsGrant(choiceCommand, choiceGrant));
        const limit = adapter.capabilities.maxInlineButtons ?? Infinity;
        if (
          !choices.length ||
          !supportsChoices(adapter) ||
          (limit < 3 && choices.length > limit)
        ) {
          const body = choices.length
            ? [
                text,
                fallback ??
                  m.choices.values(
                    choices
                      .map(({ value }) =>
                        setupCode(`${commandText(choiceCommand)} ${value}`),
                      )
                      .join(' · '),
                  ),
              ].join('\n')
            : text;
          if (finish) await finish(chatSetupText(body));
          else
            await this.#outbound.send(
              adapter,
              {
                ...reply(message, ''),
                ...chatSetupText(body),
              },
              {
                incognitoThreadId,
              },
            );
          return;
        }
        const replace =
          finish && existing
            ? { address: existing, fallback: () => finish(selection) }
            : undefined;
        if (!replace && adapter.updateChoices) await finish?.(selection);
        const choicesPerPage =
          choices.length <= Math.min(defaultChoicesPerPage, limit)
            ? choices.length
            : Math.min(defaultChoicesPerPage, limit - 2);
        const pages = Math.ceil(choices.length / choicesPerPage);
        const showPage = async (index: number, replace?: ChoiceReplacement) => {
          if (!mayChoose()) {
            await replace?.fallback();
            return;
          }
          const offset = index * choicesPerPage;
          const page = choices.slice(offset, offset + choicesPerPage);
          const prompt = [
            text,
            pages > 1 ? m.choices.page(index + 1, pages) : undefined,
            describePage?.(page),
          ]
            .filter(Boolean)
            .join('\n');
          const previous = { value: '', label: m.choices.previous };
          const next = { value: '', label: m.choices.next };
          if (index > 0) page.push(previous);
          if (index + 1 < pages) page.push(next);
          await this.#chatChoices.send(
            adapter,
            { ...reply(message, ''), ...chatSetupText(prompt) },
            message.userId,
            page,
            async (choice, edit, event) => {
              if (choice === previous || choice === next) {
                const target = index + (choice === previous ? -1 : 1);
                await showPage(target, {
                  address: event,
                  fallback: () => edit(plainSetupText(prompt)),
                });
                return;
              }
              if (select) {
                await select(choice, edit, event);
                return;
              }
              await this.#trace.span(
                'trigger.command',
                {
                  ...chat,
                  command: choiceCommand,
                  ...(!isCurrentOwner() && {
                    authority: 'operator',
                    userId: message.userId,
                  }),
                },
                () =>
                  this.#command(
                    adapter,
                    chat,
                    message,
                    seq,
                    this.#auth.isOwner({
                      adapterId: adapter.id,
                      userId: message.userId,
                    }),
                    { name: choiceCommand, args: choice.value },
                    {
                      address: event,
                      finish: edit,
                      incognitoThreadId,
                      operatorGrant: choiceGrant,
                    },
                  ),
              );
            },
            {
              canChoose: mayChoose,
              command: select ? undefined : choiceCommand,
              deliver: (outbound) =>
                this.#outbound.send(adapter, outbound, { incognitoThreadId }),
              expires: true,
              operator: !owner,
              replace,
            },
          );
        };
        await showPage(0, replace);
      };
    const send = respond(finish, address);
    const setup = async (request: Parameters<ChatSetup['start']>[2]) => {
      const started = await this.#chatSetup.start(
        adapter,
        message,
        request,
        address,
        owner ? undefined : isCurrentAuthorized,
      );
      if (!started) await send(m.setup.alreadyRunning);
      else if (adapter.updateChoices) await finish?.(selectedCommand);
    };
    if (name === 'setup') {
      const [, action = '', rest = ''] = /^(\S*)\s*([\s\S]*)$/.exec(args) ?? [];
      const setupAction = action.toLowerCase();
      if (
        setupAction === 'add' ||
        setupAction === 'login' ||
        setupAction === 'remove'
      ) {
        name = setupAction;
        args = rest.trim();
      } else if (setupAction === 'runner') {
        if (!owner) await send(m.setup.ownerStep);
        else await this.#hostGhCommand(rest.trim(), send);
        return;
      } else if (setupAction !== 'pair') {
        if (owner || holdsGrant(name, operatorGrant, args))
          await send(m.setupUsage, [
            { value: 'add', label: 'add' },
            { value: 'login', label: 'login' },
            { value: 'remove', label: 'remove' },
            { value: 'pair new', label: 'pair new' },
          ]);
        return;
      }
    }
    if (name === 'setup') {
      const pairArgs = args.replace(/^pair\s*/i, '').trim();
      if (/^new(?:\s|$)/i.test(pairArgs)) {
        if (owner || holdsGrant(name, operatorGrant, pairArgs))
          await this.#newPairingCode(
            adapter,
            message,
            pairArgs,
            owner ? undefined : isCurrentAuthorized,
          );
        return;
      }
      if (owner && !pairArgs && message.chatKind === 'dm') {
        await send(m.pairing.useNew);
        return;
      }
      if (this.#auth.owners(adapter.id).length) {
        if (finish) await finish(m.choices.unavailable);
        return;
      }
      const paired = this.#auth.claimPairing(
        adapter.id,
        message.userId,
        pairArgs,
      );
      if (paired) this.#commandMenus.sync(adapter);
      await send(paired ? m.pairing.success : m.pairing.invalid);
      if (paired) {
        this.#reportPlatformNotices();
        await this.#reportFailures();
      }
      return;
    }
    const allowlisted = this.#auth.isAllowlisted(chat);
    if (name === 'update') {
      if (!isCurrentAuthorized()) return send(m.update.ownerRequired);
      const auto = /^auto\s+(on|off)$/.exec(args)?.[1];
      const interval = /^interval\s+(\d+)$/.exec(args)?.[1];
      if (args && !auto && !interval) return send(m.update.usage);
      if (auto) store.setAutoUpdate(auto === 'on');
      if (interval) {
        const checkMinutes = Number(interval);
        if (checkMinutes < minUpdateCheckMinutes)
          return send(m.update.intervalMinimum(minUpdateCheckMinutes));
        await updateSettings(this.#deps.workspace, this.#registry, (config) => {
          config.update = { ...config.update, checkMinutes };
        });
        await this.#reload();
      }
      const settings = m.update.settings(
        store.autoUpdateEnabled(),
        this.#updateCheckMinutes(),
      );
      const connection = this.#deps.updates?.connection;
      if (args || !connection) return send(settings);
      const result = await connection
        .request('check', {}, AbortSignal.timeout(120_000))
        .catch((error: unknown): CheckResult => {
          this.#deps.log({
            level: 'warn',
            event: 'update.check_failed',
            error: this.#describe(error),
          });
          return {
            status: 'failed',
            detail: error instanceof Error ? error.message : String(error),
          };
        });
      return send(
        `${m.update.check(connection.hello.sha.slice(0, 7), result)}\n${settings}`,
      );
    }
    const packageArgs =
      name === 'sandbox' &&
      /^(?:base(?:\s|$)|remove\s+(?:apt|pip)(?:\s|$))/u.test(args);
    if (packageArgs) {
      const base = /^base(?:\s|$)/u.test(args);
      const current = () =>
        isCurrentOwner() ||
        (!base &&
          !this.#isStopping() &&
          this.#runtime.getAdapter(adapter.id) === adapter &&
          this.#operators.has(chat, message.userId, 'sandbox'));
      await send(
        current()
          ? await this.#execution.editPackages(chat, args, locale, current, {
              adapterId: chat.adapterId,
              userId: message.userId,
            })
          : m.sandbox.ownerRequired,
      );
      return;
    }
    const networkArgs =
      name === 'sandbox' && /^network(?:\s+([\s\S]+))?$/.exec(args);
    if (networkArgs) {
      const value = networkArgs[1];
      if (value) {
        // Sandbox operators may change this chat's mode; the workspace default stays in config.
        if (
          !isCurrentOwner() &&
          !this.#operators.has(chat, message.userId, 'sandbox')
        )
          return send(m.sandbox.ownerRequired);
        const text = this.#execution.setNetworkMode(chat, value, locale);
        await this.#completeExpiredApprovals(
          this.#tasks.cancelStaleSandboxApprovals(),
          'sandbox-mode-changed',
        );
        await send(text);
      } else if (
        isCurrentOwner() ||
        allowlisted ||
        holdsGrant(name, operatorGrant) ||
        this.#operators.has(chat, message.userId, 'sandbox')
      )
        await send(this.#execution.networkStatus(chat, locale));
      return;
    }
    // Runners are owner-only; members and operators of this chat are told so.
    if (
      name === 'runner' &&
      !owner &&
      !finish &&
      (allowlisted ||
        this.#operators.effectiveItems(chat, message.userId).length > 0)
    )
      return send(m.runners.command.ownerOnly);
    if (
      !((name === 'stop' || name === 'jobs') && allowlisted) &&
      !canRunCommand(name, owner, allowlisted) &&
      !holdsGrant(name, operatorGrant) &&
      !(
        name === 'sandbox' &&
        this.#operators.has(chat, message.userId, 'sandbox')
      ) &&
      !(name === 'memory' && !args && allowlisted)
    ) {
      if (finish) await finish(m.choices.unavailable);
      return;
    }
    switch (name) {
      case 'operator':
        await operatorCommand(
          {
            authorized: isCurrentOwner,
            beforeChange: () => this.#tasks.revokeAuthority(),
            changed: (scope) => this.#operatorsChanged(scope),
            choices: this.#chatChoices,
            deliver: (outbound) =>
              this.#outbound.send(adapter, outbound, { incognitoThreadId }),
            locale,
            operators: this.#operators,
            store,
            workspace: this.#deps.workspace,
            workdir: () => this.#context.workdir(chat),
          },
          adapter,
          chat,
          message,
          rawMessage,
          args,
        );
        break;
      case 'sticker':
        await send(this.#stickers.command(args, locale));
        break;
      case 'help': {
        const commands = chatCommands(locale, 'help').owner.filter(
          ({ name }) =>
            canRunCommand(name, owner, this.#auth.isAllowlisted(chat)) ||
            canRunAsOperator(name) ||
            (name === 'memory' && allowlisted),
        );
        await send(
          commands
            .map(
              ({ name, description }) =>
                `${setupCode(`/${name}`)} · ${description}`,
            )
            .join('\n'),
        );
        break;
      }
      case 'ingress': {
        const w = m.ingress;
        if (args === 'check' || !args) {
          if (args) await this.#webhooks.check(true);
          await send(
            [
              ...this.ingress
                .status()
                .map(({ name, audience, allow, url, state, reason, retryAt }) =>
                  [
                    name,
                    audience,
                    allow.length ? allow.join(', ') : '[]',
                    url && linkPart(url),
                    state,
                    reason,
                    retryAt !== undefined &&
                      w.nextRetry(new Date(retryAt).toISOString()),
                  ]
                    .filter(Boolean)
                    .join(' · '),
                ),
              ...this.#webhooks
                .overview()
                .checks.filter(({ status }) => status === 'fail')
                .map(({ title, detail, localized }) => {
                  const translation =
                    locale === 'zh-TW' ? localized?.[locale] : undefined;
                  return [
                    translation?.title ?? title,
                    translation?.detail ?? detail,
                  ].join(' · ');
                }),
              webhookStatusLine(this.#webhooks.status(), locale),
            ].join('\n'),
            [{ value: 'check', label: w.check }],
          );
        } else await send(w.use);
        break;
      }
      case 'add': {
        const runnerRequest = /^runner(?:\s+([\s\S]*))?$/u.exec(args);
        if (runnerRequest) {
          if (!owner) await send(m.setup.ownerStep);
          else
            await this.#runnerSetup.add(runnerRequest[1] ?? '', {
              actor: { adapterId: adapter.id, userId: message.userId },
              chat: {
                adapterId: adapter.id,
                chatId: message.chatId,
                ...(message.threadId !== undefined && {
                  threadId: message.threadId,
                }),
              },
              reply: (text, choices) => send(text, choices),
              post: (text) =>
                this.#postRunnerNotice(
                  {
                    adapterId: adapter.id,
                    chatId: message.chatId,
                    ...(message.threadId !== undefined && {
                      threadId: message.threadId,
                    }),
                  },
                  text,
                ),
            });
          break;
        }
        const ingressRequest = /^ingress(?:\s+(\S+))?$/.exec(args);
        if (ingressRequest) {
          if (!owner) {
            await send(m.setup.ownerStep);
            break;
          }
          const providers = this.#registry.ingressProviders(
            this.#runtime.config,
          );
          const kind = ingressRequest[1];
          if (!kind)
            await send(
              m.ingress.providers,
              providers.map((id) => ({
                value: `ingress ${id}`,
                label: id === 'cloudflare' ? 'Cloudflare Tunnel' : id,
              })),
            );
          else if (!providers.includes(kind))
            await send(m.ingress.missingProvider(kind));
          else await setup({ mode: 'add', category: 'ingress', kind });
          break;
        }
        const plugins = this.#registry.workspacePlugins;
        const plugin = plugins.find(({ name }) => name === args);
        if (plugin) {
          if (!owner) await send(m.setup.ownerStep);
          else
            await setup({ mode: 'add', category: 'plugin', kind: plugin.name });
          break;
        }
        if (!args) {
          await send(m.addUsage, [
            {
              value: 'agent',
              label: 'Agent',
              localized: { 'zh-TW': '代理程式' },
            },
            {
              value: 'platform',
              label: 'Platform',
              localized: { 'zh-TW': '平台' },
            },
            ...(owner
              ? [
                  ...(this.#registry.ingressProviders(this.#runtime.config)
                    .length
                    ? [
                        {
                          value: 'ingress',
                          label: 'Ingress',
                          localized: { 'zh-TW': '入口' },
                        },
                      ]
                    : []),
                  ...plugins.map(({ name, workspaceSetup }) => ({
                    value: name,
                    label: workspaceSetup.label,
                  })),
                  {
                    value: 'runner',
                    label: 'Runner',
                    localized: { 'zh-TW': '執行器' },
                  },
                ]
              : []),
          ]);
          break;
        }
        if (args === 'agent' || args === 'platform') {
          const kinds =
            args === 'agent'
              ? this.#registry.agentKinds
              : this.#registry.platformKinds;
          const choices = [...kinds].map((kind) => {
            const value = `${args} ${kind}`;
            const label =
              args === 'platform'
                ? this.#registry.platformLabel(kind)
                : undefined;
            const suffix =
              args === 'platform' &&
              this.#registry.requiresWebhook(kind) &&
              this.#webhooks.status().state !== 'ok'
                ? m.ingress.suffix
                : '';
            return {
              value,
              label: (label ?? kind) + suffix,
              text:
                (label
                  ? `${label} (${setupCode(`/setup add ${value}`)})`
                  : setupCode(`/setup add ${value}`)) + suffix,
            };
          });
          await send(
            kinds.size ? m.choices.addKind(args) : m.choices.noPlugins(args),
            choices,
            m.choices.values(choices.map(({ text }) => text).join(' · ')),
          );
          break;
        }
        const match =
          /^(agent|platform)\s+([A-Za-z0-9_.:-]+)(?:\s+--id\s+([A-Za-z0-9_.:-]+))?$/.exec(
            args,
          );
        if (!match?.[2]) {
          await send(m.addUsage);
          break;
        }
        await setup({
          mode: 'add',
          category: match[1] === 'agent' ? 'agent' : 'platform',
          kind: match[2],
          id: match[3],
        });
        break;
      }
      case 'login': {
        const ingressProvider = this.#runtime.config.ingress?.provider;
        const [loginId = '', loginMethod = '', ...extra] = args.split(/\s+/u);
        const runnerLogin =
          store.getRunner(loginId) &&
          !this.#runtime.config.agents.some(({ id }) => id === loginId);
        if (runnerLogin) {
          if (!owner) await send(m.setup.ownerStep);
          else if (loginMethod === 'gh' && extra.join(' ') === 'cancel')
            await this.#runnerGhLogin(loginId, true, send);
          else if (loginMethod === 'gh' && extra.join(' ') === 'skip') {
            // The skip button under the question after pairing.
            this.#trace.record('runner.gh_login_skipped', {
              runnerId: loginId,
            });
            await send(systemMessages(locale).runners.gh.offerSkipped(loginId));
          } else if (loginMethod === 'gh' && !extra.length)
            await this.#runnerGhLogin(loginId, false, send);
          else if (extra.length)
            await send(systemMessages(locale).runners.loginUsage);
          else await this.#runnerSetup.login(loginId, loginMethod, send);
        } else if (args === 'ingress') {
          if (!owner) await send(m.setup.ownerStep);
          else if (
            !ingressProvider ||
            !this.#registry
              .ingressProviders(this.#runtime.config)
              .includes(ingressProvider)
          )
            await send(m.ingress.notConfigured);
          else
            await setup({
              mode: 'add',
              category: 'ingress',
              kind: ingressProvider,
            });
        } else if (!args)
          await send(
            m.loginUsage,
            commandChoices([
              ...this.#runtime.config.agents.map(({ id }) => id),
              ...(owner && ingressProvider ? ['ingress'] : []),
              ...(owner ? store.listRunners().map(({ id }) => id) : []),
            ]),
          );
        else
          await setup({
            mode: 'login',
            id: args,
          });
        break;
      }
      case 'remove': {
        if (message.edited) break;
        const removal = removalMessages(locale);
        if (!args) {
          await send(
            removal.usage,
            [
              {
                value: 'platform',
                label: 'Platform',
                localized: { 'zh-TW': '平台' },
              },
              {
                value: 'agent',
                label: 'Agent',
                localized: { 'zh-TW': '代理' },
              },
            ],
            removal.categories,
          );
          break;
        }
        if (args === 'agent' || args === 'platform') {
          const config = this.#runtime.config;
          const configured =
            args === 'agent' ? config.agents : config.platforms;
          const blocked = args === 'agent' ? defaultAgent(config) : adapter.id;
          const choices: PromptChoice[] = [];
          const lines = [removal.choose(args)];
          for (const { id, kind } of configured) {
            const label =
              locale === 'zh-TW' ? `${id}（${kind}）` : `${id} (${kind})`;
            const reason =
              id !== blocked
                ? undefined
                : args === 'platform'
                  ? removal.ownPlatform
                  : removal.defaultAgent(
                      id,
                      config.agents
                        .filter(
                          (agent) => agent.id !== id && agent.enabled !== false,
                        )
                        .map((agent) => agent.id),
                    );
            lines.push(reason ? `- ${label} · ${reason}` : `- ${label}`);
            if (!reason) choices.push({ value: `${args} ${id}`, label: id });
          }
          if (!choices.length) lines.push(removal.noRemovable);
          await send(lines.join('\n'), choices, removal.removeHint(args));
          break;
        }
        const runnerRemoval = /^runner(?:\s+(\S+))?$/u.exec(args);
        if (runnerRemoval) {
          const runners = store.listRunners().map(({ id }) => id);
          if (!owner) await send(m.setup.ownerStep);
          else if (!runnerRemoval[1])
            await send(
              systemMessages(locale).runners.removeUsage,
              runners.map((id) => ({ value: `runner ${id}`, label: id })),
            );
          else {
            const replace =
              finish && address
                ? { address, fallback: () => finish(selectedCommand) }
                : undefined;
            if (!replace && adapter.updateChoices)
              await finish?.(selectedCommand);
            await this.#chatRemoval.start(
              adapter,
              chat,
              message,
              { category: 'runner', id: runnerRemoval[1] },
              locale,
              replace,
            );
          }
          break;
        }
        const match =
          /^(agent|platform)\s+([A-Za-z0-9_][A-Za-z0-9_.:-]*)$/.exec(args);
        if (!match?.[2]) await send(removal.usage);
        else {
          const replace =
            finish && address
              ? { address, fallback: () => finish(selectedCommand) }
              : undefined;
          if (!replace && adapter.updateChoices)
            await finish?.(selectedCommand);
          await this.#chatRemoval.start(
            adapter,
            chat,
            message,
            {
              category: match[1] === 'agent' ? 'agent' : 'platform',
              id: match[2],
            },
            locale,
            replace,
          );
        }
        break;
      }
      case 'allowlist': {
        if (!args) {
          await send(
            this.#auth.isAllowlisted(chat) ? m.allowlistOn : m.allowlistOff,
          );
          break;
        }
        if (args === 'reset') {
          if (!this.#chatSettings.parent(store.resolveChat(chat))) {
            await send(m.allowlistResetUnavailable);
            break;
          }
          this.#setAllowlisted(
            adapter,
            chat,
            null,
            { adapterId: chat.adapterId, userId: message.userId },
            'chat',
          );
          await send(m.allowlistReset(this.#auth.isAllowlisted(chat)));
          break;
        }
        if (args !== 'add' && args !== 'remove') {
          await send(m.allowlistUsage);
          break;
        }
        const add = args === 'add';
        this.#setAllowlisted(
          adapter,
          chat,
          add,
          { adapterId: chat.adapterId, userId: message.userId },
          'chat',
        );
        await send(add ? m.allowlisted : m.removedFromAllowlist);
        break;
      }
      case 'memory': {
        const target = store.resolveChat(chat);
        if (args === 'reorganize' || args === 'reorganize stop') {
          const r = m.memory.reorganize;
          if (!owner || !isCurrentOwner()) await send(r.ownerOnly);
          else if (args === 'reorganize stop')
            await send(
              this.#backgroundMemory.stopReorganize() ? r.stopping : r.idle,
            );
          else if (this.#backgroundMemory.reorganizing) await send(r.busy);
          else
            void this.#reorganizeMemory(
              target,
              send,
              respond(undefined, address),
              locale,
            ).catch((error: unknown) =>
              this.#deps.log({
                level: 'error',
                event: 'memory.reorganize_failed',
                error: this.#describe(error),
              }),
            );
          break;
        }
        if (args === 'on' || args === 'off') {
          if (!isCurrentAuthorized()) break;
          store.setMemoryEnabled(target, args === 'on');
          if (args === 'on') this.#backgroundMemory.observe(target);
          else this.#backgroundMemory.cancel(target);
          await send(m.memory[args]);
        } else if (args) await send(m.memory.usage);
        else {
          const enabled = this.#chatSettings.get(target)?.memoryEnabled;
          await send(
            m.memory[enabled == null ? 'default' : enabled ? 'on' : 'off'],
            isCurrentAuthorized()
              ? ['on', 'off'].map((value) => ({ label: value, value }))
              : [],
            m.memory.usage,
          );
        }
        break;
      }
      case 'trigger': {
        if (message.chatKind === 'dm') {
          await send(m.trigger.groupOnly);
          break;
        }
        const target = store.resolveChat(chat);
        const mode = triggerModes.find((value) => value === args);
        if (mode) {
          store.setTriggerMode(target, mode);
          await send(m.trigger[mode]);
        } else if (args) await send(m.trigger.usage);
        else
          await send(
            m.trigger.current[
              this.#chatSettings.get(target)?.triggerMode ?? 'mention'
            ],
            triggerModes.map((value) => ({ label: value, value })),
          );
        break;
      }
      case 'model': {
        const canChoose = () =>
          isCurrentAuthorized() &&
          !this.#removingPlatform(adapter.id) &&
          !this.#removingAgentRoute(chat);
        if (!canChoose()) {
          if (finish) await finish(m.choices.unavailable);
          break;
        }
        if (!args) {
          const route = this.#tasks.route(chat);
          const provider = route.agentId ?? m.unset;
          const status = this.#tasks.status(chat);
          const model =
            (route.model.value === 'default' ? undefined : route.model.value) ??
            status.defaults?.model ??
            m.unset;
          const current = [
            locale === 'zh-TW'
              ? `${m.settingLabels.provider}：${provider}`
              : `${m.settingLabels.provider}: ${provider}`,
            m.settingCurrent(
              m.settingLabels.model,
              model,
              m.settingSources[route.model.source],
            ),
          ].join(' · ');
          const reset = { label: 'default', value: 'default' };
          const agents = this.#runtime.config.agents.flatMap(({ id }) => {
            const agent = this.#runtime.getAgent(id)?.agent;
            return agent && !this.#removingAgent(id) ? [agent] : [];
          });
          const choices = agents.map(({ id, implementation }) => {
            const label =
              implementation &&
              !agents.some(
                (other) =>
                  other.id !== id &&
                  (other.id === implementation ||
                    other.implementation === implementation),
              )
                ? implementation
                : id;
            return {
              label:
                label === reset.label
                  ? `${label} (${m.settingLabels.provider})`
                  : label,
              value: id,
            };
          });
          choices.push(reset);
          const describePage = (page: readonly PromptChoice[]) =>
            m.modelProviders(
              page
                .map(({ label, value }) =>
                  label === value ? label : `${label} (${value})`,
                )
                .join(' · '),
            );
          await send(current, choices, describePage(choices), {
            canChoose,
            describePage,
            select: (choice, edit, event) =>
              this.#trace.span(
                'trigger.command',
                {
                  ...chat,
                  command: name,
                  ...(!isCurrentOwner() && {
                    authority: 'operator',
                    userId: message.userId,
                  }),
                },
                () => {
                  const send = respond(
                    edit,
                    event,
                    m.choices.answer(`/model ${choice.value}`),
                  );
                  return choice === reset
                    ? this.#setChatModel(chat, null, null, send, canChoose)
                    : this.#showProviderModels(
                        chat,
                        choice.value,
                        send,
                        canChoose,
                      );
                },
              ),
          });
          break;
        }
        if (args === 'default') {
          await this.#setChatModel(chat, null, null, send, canChoose);
          break;
        }
        const [provider = args, model] = args.split(/\s+([\s\S]+)/, 2);
        if (model !== undefined)
          await this.#setChatModel(
            chat,
            provider,
            model === 'default' ? null : model,
            send,
            canChoose,
          );
        else if (this.#runtime.config.agents.some(({ id }) => id === provider))
          await this.#showProviderModels(chat, provider, send, canChoose);
        else
          await this.#setChatModel(chat, undefined, provider, send, canChoose);
        break;
      }
      case 'thinking':
      case 'fast':
        await this.#chatAgentSetting(
          chat,
          name,
          args,
          send,
          isCurrentAuthorized,
        );
        break;
      case 'parallel': {
        if (!isCurrentAuthorized()) break;
        if (args && args !== 'default' && !/^(?:[1-9]|10)$/.test(args)) {
          await send(m.parallel.usage);
          break;
        }
        const { limit, running } = this.#tasks.parallel(
          chat,
          args === 'default' ? null : args ? Number(args) : undefined,
        );
        await send(m.parallel.current(limit, running));
        break;
      }
      case 'compact':
        if (
          this.#removingPlatform(adapter.id) ||
          this.#removingAgentRoute(chat)
        )
          break;
        if (args) await send(m.compactUsage);
        else {
          this.#tasks.dispatch(
            adapter,
            chat,
            {
              message,
              seq,
              incognitoThreadId,
              compact: true,
              commandAuthorized: owner ? undefined : isCurrentAuthorized,
            },
            onTask,
          );
          if (finish) await finish(selectedCommand);
        }
        break;
      case 'forgot': {
        if (
          this.#removingPlatform(adapter.id) ||
          this.#removingAgentRoute(chat)
        )
          break;
        const f = m.forgot;
        const target = store.resolveChat(chat);
        const replyId = rawMessage.replyTo?.id;
        const request = parseForgetArgs(args, replyId !== undefined);
        if (!request) {
          await send(f.usage);
          break;
        }
        const { scope } = request;
        // The owner and `forgot` operators delete any record; members only their own messages.
        const full = isCurrentAuthorized();
        if (!full && (scope === 'session' || scope === 'all')) {
          await send(f.fullOnly);
          break;
        }
        if (this.#tasks.chatBusy(target)) {
          this.#trace.record('chat.forgot', {
            ...target,
            scope,
            userId: message.userId,
            outcome: 'busy',
          });
          await send(f.busy);
          break;
        }
        if (scope === 'reply' || scope === 'thread') {
          let selected = store.forgetSelection(target, {
            kind: 'reply',
            chain: scope === 'thread',
            messageId: replyId!,
            migratedFromChatId:
              rawMessage.chatId === message.chatId ? '' : rawMessage.chatId,
          });
          if (!selected.length) {
            await send(f.notFound);
            break;
          }
          if (!full) {
            selected = selected.filter(
              ({ direction, userId }) =>
                direction === 'inbound' && userId === message.userId,
            );
            if (!selected.length) {
              await send(f.ownOnly);
              break;
            }
          }
          await send(
            await this.#forgetting.run(
              target,
              scope,
              selected,
              message.userId,
              seq,
            ),
          );
          break;
        }
        const select = () =>
          store.forgetSelection(target, { kind: scope, beforeSeq: seq });
        const selected = select();
        if (!selected.length) {
          await send(f.empty);
          break;
        }
        if (request.confirmed) {
          await send(
            await this.#forgetting.run(
              target,
              scope,
              selected,
              message.userId,
              seq,
            ),
          );
          break;
        }
        const range = forgetRange(selected);
        const { format } = new Intl.DateTimeFormat('sv-SE', {
          dateStyle: 'short',
          timeStyle: 'short',
          timeZone: this.#runtime.config.timezone,
          hourCycle: 'h23',
        });
        await send(
          f.confirm(
            scope,
            selected.length,
            range && `${format(range.from)} – ${format(range.to)}`,
          ),
          [
            {
              value: `${scope} confirm`,
              label: 'Delete',
              localized: { 'zh-TW': '刪除' },
            },
            {
              value: 'cancel',
              label: 'Cancel',
              localized: { 'zh-TW': '取消' },
            },
          ],
          f.confirmHint(scope),
          {
            select: (choice, edit) =>
              this.#trace.span(
                'trigger.command',
                {
                  ...chat,
                  command: name,
                  ...(!isCurrentOwner() && {
                    authority: 'operator',
                    userId: message.userId,
                  }),
                },
                async () => {
                  if (choice.value === 'cancel') {
                    await edit(f.cancelled);
                    return;
                  }
                  const current = select();
                  await edit(
                    current.length
                      ? await this.#forgetting.run(
                          target,
                          scope,
                          current,
                          message.userId,
                          seq,
                        )
                      : f.empty,
                  );
                },
              ),
          },
        );
        break;
      }
      case 'tickets': {
        const home = /^home(?:\s+(.*))?$/u.exec(args);
        if (home) {
          const reply = home[1]
            ? await this.#tickets.setHome(
                home[1].trim(),
                store.resolveChat(chat),
                message.messageId,
              )
            : ticketMessages(this.#runtime.config.locale).home.usage;
          if (reply) await send(reply);
          break;
        }
        const view =
          args === ''
            ? undefined
            : (['remaining', 'waiting', 'today', 'stale'] as const).find(
                (name) => name === args,
              );
        await send(
          args && !view
            ? ticketMessages(this.#runtime.config.locale).usage
            : await this.#tickets.views(store.resolveChat(chat), view),
        );
        break;
      }
      case 'dev': {
        const target = store.resolveChat(chat);
        const m = ticketMessages(this.#runtime.config.locale).dev;
        if (args === 'on' || args === 'off') {
          store.setDevMode(target, args === 'on');
          await send(m[args]);
        } else if (args) await send(m.usage);
        else
          await send(
            m[this.#chatSettings.get(target)?.devMode ? 'on' : 'off'],
            commandChoices(['on', 'off']),
            m.usage,
          );
        break;
      }
      case 'runner': {
        const r = m.runners;
        const show = /^show(?:\s+(\S+))?$/u.exec(args);
        const runnerId = show?.[1];
        const git = /^git(?:\s+(\S+)(?:\s+([\s\S]*))?)?$/u.exec(args);
        if (git) {
          const id = git[1];
          const runner = id ? store.getRunner(id) : undefined;
          const identity = git[2] ? parseGitIdentity(git[2]) : undefined;
          if (!id || (git[2] && !identity)) await send(r.command.gitUsage);
          else if (!runner) await send(r.notFound(id));
          else if (!identity) {
            const current = this.#runners.capabilities(runner.id)?.git;
            await send(
              current
                ? r.command.gitCurrent(runner.id, formatGitIdentity(current))
                : r.command.gitUnknown(runner.id),
            );
          } else if (!this.#runners.connected(runner.id))
            await send(r.command.gitOffline(runner.id));
          else
            try {
              await this.#runners.setGitIdentity(runner.id, identity);
              await send(
                r.command.gitChanged(runner.id, formatGitIdentity(identity)),
              );
            } catch (error) {
              this.logError('runner.git_identity_failed', error);
              await send(
                r.command.gitFailed(runner.id, (error as Error).message),
              );
            }
        } else if (args === 'list') {
          const runners = store.listRunners();
          await send(
            runners.length
              ? runners
                  .map((runner) => this.#runnerLine(runner, false))
                  .join('\n')
              : r.command.none,
          );
        } else if (runnerId) {
          const runner = store.getRunner(runnerId);
          const key =
            runner && this.#runners.capabilities(runner.id)?.sshPublicKey;
          await send(
            !runner
              ? r.notFound(runnerId)
              : [
                  this.#runnerLine(runner),
                  ...(key
                    ? [r.command.key, setupCode(key), r.command.keyHint]
                    : [r.command.noKey(runner.id)]),
                ].join('\n'),
          );
        } else {
          // `/runner`, `/runner show` or other arguments: usage and a button per runner.
          const runners = store.listRunners();
          await send(
            runners.length
              ? r.command.usage
              : `${r.command.usage}\n${r.command.none}`,
            runners.map(({ id }) => ({ value: `show ${id}`, label: id })),
          );
        }
        break;
      }
      case 'jobs': {
        // Like /stop: requesters manage their own jobs; the owner and granted operators manage all.
        const resolved = store.resolveChat(chat);
        const cancel = /^cancel\s+(\S+)$/u.exec(args)?.[1];
        if (args && !cancel) {
          await send(m.jobs.usage);
          break;
        }
        if (cancel) {
          const job = this.#jobs.find(resolved, cancel);
          if (!job) await send(m.jobs.notFound(cancel));
          else if (!isCurrentAuthorized() && job.userId !== message.userId)
            await send(m.choices.unavailable);
          else
            await send(
              (await this.#jobs.cancel(job.id))
                ? m.jobs.cancelled(shortJobId(job.id))
                : m.jobs.notRunning(shortJobId(job.id)),
            );
          break;
        }
        // Unfinished jobs first, newest first within each group.
        const jobs = this.#jobs
          .list(resolved, 20)
          .sort(
            (a, b) =>
              Number(isFinalJobStatus(a.status)) -
              Number(isFinalJobStatus(b.status)),
          );
        const locale = this.#runtime.config.locale;
        await send(
          jobs.length
            ? [
                m.jobs.title,
                ...jobs.map((job) =>
                  job.provider === runnerJobProvider
                    ? m.jobs.runnerLine(
                        shortJobId(job.id),
                        runnerJobState(job, locale),
                        jobDuration(job),
                        job.runnerId ?? '—',
                        job.ticketId === null ? '' : `#${job.ticketId}`,
                        job.label,
                      )
                    : m.jobs.line(
                        shortJobId(job.id),
                        m.jobs.status[job.status],
                        jobDuration(job),
                        job.exitCode,
                        job.label,
                      ),
                ),
              ].join('\n')
            : m.jobs.empty,
        );
        break;
      }
      case 'stop':
      case 'context':
        if (
          this.#removingPlatform(adapter.id) ||
          this.#removingAgentRoute(chat)
        )
          break;
        if (name === 'stop') {
          if (args) await send(m.stopUsage);
          else {
            const targetId = rawMessage.replyTo?.id;
            const migratedFrom =
              rawMessage.chatId === message.chatId ? '' : rawMessage.chatId;
            const target =
              targetId === undefined
                ? undefined
                : store.getMessage(
                    store.resolveChat(chat),
                    targetId,
                    migratedFrom,
                    false,
                  );
            const canStopAny = isCurrentAuthorized();
            let result = this.#tasks.stop(
              chat,
              principal,
              canStopAny,
              targetId === undefined
                ? undefined
                : {
                    chatId: migratedFrom || chat.chatId,
                    messageId: targetId,
                    seq: target?.seq,
                  },
            );
            // Turns of this chat's tickets run in their work chats.
            const workPrincipal = {
              adapterId: workAdapterId,
              userId: this.#tickets.workUser(principal),
            };
            const ticketIds =
              targetId === undefined
                ? store
                    .chatTickets(
                      store.resolveChat(chat),
                      openTicketStatuses,
                      50,
                    )
                    .map(({ id }) => id)
                : target?.ticketId != null
                  ? [target.ticketId]
                  : [];
            const workStops: [
              ChatRef,
              { chatId: string; messageId: string; seq?: number } | undefined,
            ][] = ticketIds.map((ticketId) => {
              const work = workChat(ticketId);
              const mirror =
                target && store.getMessage(work, mirrorId(target), '', false);
              return [
                work,
                target && {
                  chatId: work.chatId,
                  messageId: mirrorId(target),
                  seq: mirror?.seq,
                },
              ];
            });
            // A ticket turn's progress message is shown in this chat but not
            // stored, so a reply to it finds the turn through its progress.
            const progressTurn =
              targetId !== undefined && target?.ticketId == null
                ? this.#tasks.ticketProgressChat(
                    adapter.id,
                    migratedFrom || chat.chatId,
                    targetId,
                  )
                : undefined;
            if (progressTurn)
              workStops.push([
                progressTurn,
                { chatId: migratedFrom || chat.chatId, messageId: targetId! },
              ]);
            for (const [work, workTarget] of workStops) {
              const stopped = this.#tasks.stop(
                work,
                workPrincipal,
                canStopAny,
                workTarget,
              );
              if (typeof stopped === 'object')
                result = {
                  stopped:
                    stopped.stopped +
                    (typeof result === 'object' ? result.stopped : 0),
                  cleared:
                    stopped.cleared +
                    (typeof result === 'object' ? result.cleared : 0),
                };
              else if (stopped === 'denied' && result === undefined)
                result = stopped;
            }
            const memory =
              (targetId === undefined ||
                (target !== undefined && result === undefined)) &&
              this.#backgroundMemory.stopActive(chat, canStopAny, target?.seq);
            const summary =
              targetId === undefined &&
              this.#summaries.stopActive(chat, canStopAny);
            const background = Number(memory) + Number(summary);
            const stopped =
              (typeof result === 'object' ? result.stopped : 0) +
              (canStopAny ? background : 0);
            const cleared = typeof result === 'object' ? result.cleared : 0;
            await send(
              stopped || cleared
                ? (targetId === undefined ? m.stopped : m.stoppedTarget)(
                    stopped,
                    cleared,
                  )
                : result === 'denied' || background
                  ? m.choices.unavailable
                  : targetId === undefined
                    ? m.stopIdle
                    : m.stopNoMatch,
            );
          }
        } else if (args) await send(m.contextUsage);
        else {
          await this.#trace.flush();
          await send(
            contextCard(
              { store, trace: this.#trace },
              this.#tasks.status(chat).sessionScope,
              locale,
              store.getChat(store.resolveChat(chat))?.incognitoId ?? null,
            ),
          );
        }
        break;
      case 'incognito':
      case 'ask':
      case 'btw':
      case 'review': {
        if (
          this.#removingPlatform(adapter.id) ||
          this.#removingAgentRoute(chat)
        )
          break;
        if (name === 'review') {
          // Only a reply to one of the agent's replies in this chat has a record to review.
          const reviewed =
            message.replyTo?.id !== undefined &&
            store.deliveringTask(chat, message.replyTo.id);
          if (reviewed)
            this.#tasks.dispatch(
              adapter,
              chat,
              {
                message,
                seq,
                incognitoThreadId,
                sessionCommand: {
                  mode: name,
                  prompt: redactPairingCodes(args),
                  taskId: reviewed.id,
                },
              },
              onTask,
            );
          else await send(message.replyTo ? m.reviewNoRecord : m.reviewUsage);
        } else if (name === 'incognito')
          this.#tasks.dispatch(
            adapter,
            chat,
            {
              message,
              seq,
              incognitoThreadId,
              incognitoPrompt: redactPairingCodes(args),
            },
            onTask,
          );
        else if (!args && !message.replyTo)
          await send(name === 'ask' ? m.askUsage : m.btwUsage);
        else
          this.#tasks.dispatch(
            adapter,
            chat,
            {
              message,
              seq,
              incognitoThreadId,
              sessionCommand: {
                mode: name,
                prompt: redactPairingCodes(args),
              },
            },
            onTask,
          );
        break;
      }
      case 'previews': {
        const open =
          this.#previews.list(
            chat.adapterId,
            owner ? undefined : chat.chatId,
          ) ?? [];
        await send(
          open.length
            ? open
                .map((item) =>
                  m.preview(
                    item.id,
                    item.url,
                    item.port,
                    new Date(item.expiresAt).toISOString(),
                  ),
                )
                .join('\n')
            : m.noPreviews,
        );
        break;
      }
      case 'preview': {
        if (!args || args === 'close') {
          const open =
            this.#previews.list(
              chat.adapterId,
              owner ? undefined : chat.chatId,
            ) ?? [];
          await send(
            open.length || !args ? m.previewCloseUsage : m.noPreviews,
            open.map(({ id }) => ({ value: `close ${id}`, label: id })),
          );
          break;
        }
        const match = /^close\s+(\S+)$/.exec(args);
        if (!match?.[1]) {
          await send(m.previewCloseUsage);
          break;
        }
        const closed = await this.#previews.ownerClose(
          chat.adapterId,
          match[1],
          owner ? undefined : chat.chatId,
        );
        await send(closed ? m.previewClosed : m.previewMissing);
        break;
      }
      case 'status': {
        const card = statusCard(
          {
            build: {
              ...gatewayBuild,
              revision: this.#startup?.revision.slice(0, 7),
            },
            runtime: this.#runtime,
            registry: this.#registry,
            operator: !owner,
            runners: owner ? this.#runnerStatusLines() : [],
            showRecentApproval:
              (adapter.capabilities.outboundPush ?? 'free') !== 'free',
            sandboxEnabled: this.#execution.enabled,
            startedAt: this.#startedAt,
            ingress: this.#webhooks.overview(),
            store,
            tasks: this.#tasks,
            trace: this.#trace,
          },
          chat,
          message,
        );
        if (finish) await finish(selectedCommand);
        await this.#outbound.send(adapter, {
          ...reply(message, card.text),
          ...card,
        });
        break;
      }
      case 'sandbox': {
        if (
          !isCurrentAuthorized() &&
          !this.#operators.has(chat, message.userId, 'sandbox')
        )
          return;
        const text = args
          ? isCurrentOwner()
            ? this.#execution.removeDomain(chat, args, locale)
            : m.sandbox.ownerRequired
          : [
              this.#execution.status(chat, locale),
              ...(isCurrentOwner()
                ? [this.#execution.standingDomains(chat, locale)]
                : []),
            ].join('\n\n');
        if (finish) await finish(selectedCommand);
        await this.#outbound.send(
          adapter,
          {
            ...reply(message, text),
            parseTextMentions: false,
          },
          { incognitoThreadId },
        );
        break;
      }
    }
  }
}

export { GuidedSetup, SetupCancelled } from './setup.ts';
export { chatSettingsFileMigration } from './chat-settings-migration.ts';
export { memorySectionsMigration } from './memory-sections-migration.ts';
export {
  claudeCliVersionMigration,
  execKindListMigration,
  migrateClaudeCliVersion,
  migrateExecKindList,
  migrateWorkspaceLayout,
  requireCurrentWorkspaceLayout,
  workspaceLayoutMigration,
} from './workspace-layout-migration.ts';
import { gatewayTimingDefaults } from './timing-defaults.ts';
export { platformGuidesDirectory } from '@tsugimori/context';
export { Removal } from './removal.ts';
export { formatRemovalPlan, removalMessages } from './removal-messages.ts';
export type { RemovalPlan } from './removal.ts';
export type { RemovalTarget } from '@tsugimori/storage';
export type { SetupIO, SetupRequest } from './setup.ts';

export { coreHostPrograms, findProgram } from './host-programs.ts';
export { installerPackages, systemInstallPlan } from './system-setup.ts';

/** The CLI entry of this build, for commands the gateway runs itself. */
const cliEntry = fileURLToPath(
  new URL(
    import.meta.url.endsWith('.js')
      ? '../../cli/dist/index.js'
      : '../../cli/src/cli.ts',
    import.meta.url,
  ),
);

/** Runs `tsugimori <args>` without a terminal and keeps the output tail. */
function runCli(args: string[]) {
  return new Promise<{ code: number; output: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [cliEntry, ...args], {
      cwd: homedir(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    const keep = (chunk: Buffer) => {
      output = (output + chunk.toString('utf8')).slice(-64 * 1024);
    };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    child.once('error', reject);
    child.once('close', (code, signal) =>
      resolve({ code: code ?? (signal ? 128 : 1), output }),
    );
  });
}

export { plainSetupText, SetupError } from '@tsugimori/plugin-sdk';
export type { SetupDependencies } from '@tsugimori/plugin-sdk';

export { Webhooks } from './webhooks.ts';
