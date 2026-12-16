import type { Config, SandboxNetworkMode } from '@tsugimori/config';
import type { EgressProxy } from '@tsugimori/egress';
import type {
  AgentInstanceConfig,
  ChatRef,
  JobRecord,
  JobResult,
  SandboxPackages as PackageManifest,
  PrincipalRef,
  RunResult,
  SandboxBackend,
  SandboxEnvironment,
  SandboxSpec,
  ToolContext,
  ToolDefinition,
} from '@tsugimori/plugin-sdk';
import type {
  ApprovalRecord,
  Store,
  WorkspaceSettings,
} from '@tsugimori/storage';

import { sandboxNetworkModes } from '@tsugimori/config';
import {
  coversSandboxDomain,
  normalizeSandboxDomain,
  sandboxDomains,
  startEgressProxy,
} from '@tsugimori/egress';
import {
  adaptersDirectory,
  agentHome,
  chatMemoryDirectory,
  ingressHomes,
  pluginHomes,
  ToolFailure,
} from '@tsugimori/plugin-sdk';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import type { Logger } from './hooks.ts';
import type { Jobs } from './jobs.ts';
import type { Manager, SandboxPackages } from './sandbox-packages.ts';

import { describeError, describeErrorForModel } from './errors.ts';
import { jobLimits, outputTail } from './jobs.ts';
import { permissionsFilename } from './operators.ts';
import { SandboxEgress, sandboxEgressFilename } from './sandbox-egress.ts';
import {
  baseManifestFilename,
  chatManifestsFilename,
  defaultIdleMinutes,
  hasPackages,
  packageList,
  packageName,
  packageRequestSchema,
  requestedPackages,
} from './sandbox-packages.ts';
import { systemMessages } from './system-messages.ts';
import { writeWorkspaceSettings } from './workspace-files.ts';

const string = { type: 'string', minLength: 1 };
const setting = { ...string, maxLength: 128 };
const file = { ...string, maxLength: 1024 };
const port = { type: 'integer', minimum: 1, maximum: 65_535 };
const command = {
  type: 'array',
  minItems: 1,
  maxItems: 128,
  items: { type: 'string', maxLength: 4096 },
};
const foregroundTimeoutMs = 300_000;
const timeout = {
  type: 'integer',
  minimum: 1,
  maximum: jobLimits.maxTimeoutMs,
  description: `Up to ${foregroundTimeoutMs} ms in the foreground. Background runs default to 1 hour and allow up to 6 hours.`,
};
const background = {
  type: 'boolean',
  description:
    'Run as a background job and return its jobId at once. The agent is woken in this chat when it finishes.',
};

export const sandboxRequestAction = 'exec.request';
export const execJobProvider = 'exec';

/** Converts a sandbox run result, or a refusal returned instead of a run, into a job result. */
function execJobResult(value: unknown): JobResult {
  const result = (value ?? {}) as Partial<RunResult> & { message?: string };
  const output = [result.stdout, result.stderr, result.message]
    .filter((part): part is string => typeof part === 'string' && part !== '')
    .join('\n');
  const exitCode = typeof result.exitCode === 'number' ? result.exitCode : null;
  return {
    status: exitCode === 0 ? 'done' : 'failed',
    exitCode,
    output: outputTail(output),
  };
}
export const sandboxApprovalTtlMs = 120_000;

export interface SandboxRequest {
  background?: boolean;
  cmd: string[];
  domains?: string[];
  packages?: { apt?: string[]; pip?: string[] };
  reason: string;
  timeoutMs?: number;
}

export function sandboxReview({ action, continuation }: ApprovalRecord) {
  if (
    action === sandboxRequestAction &&
    continuation?.kind === 'tool' &&
    continuation.name === action &&
    continuation.sandbox
  )
    return {
      ...continuation.sandbox,
      args: continuation.args as SandboxRequest,
    };
}

export function sandboxDeniedResult(
  locale: Config['locale'],
  mode: SandboxNetworkMode,
  stale = false,
  reason?: string,
  install = false,
) {
  const m = systemMessages(locale).sandbox;
  return {
    denied: true,
    mode,
    message: stale
      ? m.networkMode.stale
      : reason
        ? m.packages.deniedReason(reason)
        : install
          ? m.packages.denied
          : mode === 'strict'
            ? m.networkMode.strict
            : m.deniedResult,
  };
}

function object(properties: Record<string, unknown>, required: string[]) {
  return { type: 'object', additionalProperties: false, properties, required };
}

/** A setting the caller may also set to null to clear it. */
function clearable(schema: Record<string, unknown>) {
  return { anyOf: [schema, { type: 'null' }] };
}

/**
 * Applies a partial settings update: a sent value replaces the current one,
 * null removes it, an omitted field keeps it, and objects merge by key.
 * Objects left empty are removed.
 */
export function mergeSettings(
  current: Record<string, unknown>,
  update: unknown,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...current };
  for (const [key, value] of Object.entries(
    update as Record<string, unknown>,
  )) {
    if (value === null) delete next[key];
    else if (typeof value === 'object' && !Array.isArray(value)) {
      const previous = next[key];
      const merged = mergeSettings(
        previous && typeof previous === 'object' && !Array.isArray(previous)
          ? (previous as Record<string, unknown>)
          : {},
        value,
      );
      if (Object.keys(merged).length) next[key] = merged;
      else delete next[key];
    } else next[key] = value;
  }
  return next;
}

export function sandboxSpec(
  workspace: string,
  workdir: string,
  denyRead: string[] = [],
  agents: readonly AgentInstanceConfig[] = [],
  pluginPaths: readonly string[] = [],
): SandboxSpec {
  const home = homedir();
  return {
    workdir,
    writable: [workdir],
    references: join(workspace, 'references'),
    denyRead: [
      ...['.ssh', '.cloudflared', '.codex', '.claude', '.aws'].map((name) =>
        join(home, name),
      ),
      join(workspace, '.env'),
      join(workspace, chatMemoryDirectory),
      join(workspace, permissionsFilename),
      join(workspace, sandboxEgressFilename),
      join(workspace, baseManifestFilename),
      join(workspace, chatManifestsFilename),
      join(workspace, 'data', 'run'),
      join(workspace, 'data', 'backups'),
      join(workspace, 'agents'),
      ...pluginPaths,
      resolve(workspace, '..', 'runtime', 'browser'),
      adaptersDirectory(workspace),
      pluginHomes(workspace),
      ingressHomes(workspace),
      join(workspace, 'data', 'previews'),
      join(workspace, 'data', 'webhooks'),
      ...agents.map(({ id }) => agentHome(workspace, id)),
      ...agents.flatMap((agent) =>
        ['codexHome', 'claudeHome'].flatMap((key) => {
          const value = agent.options?.[key];
          return typeof value === 'string' ? [resolve(workspace, value)] : [];
        }),
      ),
      ...['.git', '.env', '.codex', '.claude', chatMemoryDirectory].map(
        (name) => join(workdir, name),
      ),
      ...denyRead.map((path) =>
        path.startsWith('~/')
          ? resolve(home, path.slice(2))
          : resolve(workspace, path),
      ),
    ],
  };
}

interface Dependencies {
  backend(): SandboxBackend | undefined;
  idleMinutes(): number | undefined;
  invalidateSession(chat: ChatRef): void;
  jobs: Jobs;
  locale(): Config['locale'];
  log: Logger;
  networkDefault(): SandboxNetworkMode | undefined;
  packages: SandboxPackages;
  recordWorkspace(): boolean;
  /** Removes secrets from error text that the model sees. */
  redact(text: string): string;
  scope(workdir: string): SandboxSpec;
  /**
   * The chat's effective agent and the settings it fixes for a whole
   * session; a change needs a fresh session.
   */
  sessionSettings(chat: ChatRef): string;
  /** Shows a background job's progress in its chat; returns the function that ends it. */
  showJobProgress?(job: JobRecord): () => Promise<void>;
  store: Store;
  workdir(chat: ChatRef): Promise<string>;
  workspace: string;
}

type EnvironmentEntry = {
  adapterId: string;
  backend: SandboxBackend;
  env: Promise<SandboxEnvironment>;
  spec: SandboxSpec;
  stopping?: Promise<void>;
};

export class Executions {
  readonly egress: SandboxEgress;
  readonly packages: SandboxPackages;
  readonly #deps: Dependencies;
  readonly #environments = new Map<string, EnvironmentEntry>();
  #closed = false;

  constructor(deps: Dependencies) {
    this.#deps = deps;
    this.egress = new SandboxEgress(deps.workspace);
    this.packages = deps.packages;
  }

  get enabled() {
    return Boolean(this.#deps.backend());
  }

  networkMode(chat?: ChatRef) {
    const override = chat && this.egress.mode(chat);
    if (override) return { mode: override, source: 'chat' } as const;
    const fallback = this.#deps.networkDefault();
    return fallback
      ? ({ mode: fallback, source: 'global' } as const)
      : ({ mode: 'allowlist', source: 'builtin' } as const);
  }

  networkStatus(chat: ChatRef, locale: Config['locale']) {
    const { mode, source } = this.networkMode(chat);
    const m = systemMessages(locale).sandbox.networkMode;
    return m.current(mode, m.source[source]);
  }

  setNetworkMode(chat: ChatRef, value: string, locale: Config['locale']) {
    const mode = sandboxNetworkModes.find((mode) => mode === value);
    if (!mode && value !== 'default')
      return systemMessages(locale).sandbox.networkMode.usage;
    this.egress.setMode(chat, mode);
    return this.networkStatus(chat, locale);
  }

  logNetworkDecision(
    chat: ChatRef,
    taskId: string,
    mode: SandboxNetworkMode,
    outcome: string,
    request?: { cmd: string[]; packages: PackageManifest },
  ) {
    this.#deps.log({
      level: 'info',
      event: sandboxRequestAction,
      ...chat,
      taskId,
      mode,
      outcome,
      ...(request && {
        packages: request.packages,
        cmd: request.cmd.map((part) => this.#deps.redact(part)),
      }),
    });
  }

  requiresOwner(review: NonNullable<ReturnType<typeof sandboxReview>>) {
    const backend = this.#deps.backend();
    if (backend?.id !== review.backendId) return true;
    return [review.capabilities, backend.capabilities()].some(
      ({ remote, cost }) => remote || cost !== undefined,
    );
  }

  status(chat: ChatRef, locale: Config['locale'], now = Date.now()) {
    const m = systemMessages(locale).sandbox;
    const backend = this.#deps.backend();
    const pending = this.#deps.store
      .listPendingApprovals(chat)
      .flatMap((record) => {
        const review = sandboxReview(record);
        if (
          !review ||
          record.chatId !== chat.chatId ||
          record.adapterId !== chat.adapterId ||
          !record.promptMessageId ||
          (record.expiresAt ?? 0) <= now
        )
          return [];
        const { cmd, reason, domains, packages } = review.args;
        const name = this.#deps.store.getUserDisplay({
          ...chat,
          userId: record.requester,
        });
        const requester = name
          ? `${name} (${record.requester})`
          : record.requester;
        const seconds = Math.max(
          0,
          Math.floor((now - (record.requestedAt ?? now)) / 1000),
        );
        return [
          m.request(
            JSON.stringify(cmd),
            reason,
            domains?.join(', ') || m.noDomains,
            requester,
            seconds,
          ) +
            (packages
              ? '\n' +
                m.packages.requested(
                  packageList(requestedPackages(packages)) || m.noDomains,
                )
              : ''),
        ];
      });
    let manifests: string[];
    try {
      const {
        base,
        chat: local,
        baseStatus,
        chatStatus,
      } = this.packages.status(chat);
      manifests = [
        m.packages.base(
          packageList(base) || m.noDomains,
          m.packages.status[baseStatus],
        ),
        m.packages.chat(
          packageList(local) || m.noDomains,
          m.packages.status[chatStatus],
        ),
      ];
    } catch {
      manifests = [m.packages.invalidManifest];
    }
    return [
      backend ? m.backend(backend.id, backend.capabilities()) : m.disabled,
      this.networkStatus(chat, locale),
      ...manifests,
      m.packages.idle(this.#deps.idleMinutes() ?? defaultIdleMinutes),
      m.pending,
      pending.join('\n\n') || m.empty,
    ].join('\n\n');
  }

  /**
   * Records who approved the standing domains and packages of a sandbox card
   * and when, so the console can show each grant's approver.
   */
  recordStandingApproval(
    approval: ApprovalRecord,
    scope: 'chat' | 'all',
    grantedBy: PrincipalRef,
    grantedAt: number,
  ) {
    const review = sandboxReview(approval);
    if (!review) return;
    const at = scope === 'all' ? null : approval;
    const record = (kind: 'egress' | 'package', subject: string) =>
      this.#deps.store.recordStandingGrant({
        kind,
        scope: at && { adapterId: at.adapterId, chatId: at.chatId },
        subject,
        grantedBy,
        grantedAt,
      });
    for (const domain of sandboxDomains(review.newDomains))
      record('egress', domain);
    if (!review.packageApproval) return;
    let requested;
    try {
      requested = requestedPackages(review.args.packages);
    } catch {
      return;
    }
    for (const manager of ['apt', 'pip'] as const)
      for (const name of requested[manager])
        record('package', `${manager}:${name}`);
  }

  standingDomains(chat: ChatRef, locale: Config['locale']) {
    const m = systemMessages(locale).sandbox;
    const { chat: local, global } = this.egress.domains(chat);
    return [
      m.standing,
      m.chatDomains(local.join(', ') || m.noDomains),
      m.globalDomains(global.join(', ') || m.noDomains),
    ].join('\n');
  }

  removeDomain(chat: ChatRef, args: string, locale: Config['locale']) {
    const m = systemMessages(locale).sandbox;
    const match = /^remove\s+(?:(--global)\s+)?(\S+)$/.exec(args);
    if (!match) return m.removeUsage;
    const [, global, requested] = match;
    const domain = normalizeSandboxDomain(requested!);
    return this.revokeDomain(chat, global ? 'all' : 'chat', domain)
      ? m.removedDomain(domain)
      : m.missingDomain(domain);
  }

  /**
   * Removes a standing egress domain and its approver record, for
   * `/sandbox remove` and the console. False when the scope has no such domain.
   */
  revokeDomain(chat: ChatRef, scope: 'all' | 'chat', domain: string) {
    if (!this.egress.remove(chat, scope, domain)) return false;
    this.#deps.store.removeStandingGrantRecords(
      'egress',
      scope === 'all' ? null : chat,
      domain,
    );
    return true;
  }

  /**
   * Adds or removes a standing sandbox package and rebuilds the image, for
   * `/sandbox` and the console, keeping the approver records current.
   */
  async changePackage(
    chat: ChatRef,
    scope: 'all' | 'chat',
    action: 'add' | 'remove',
    manager: Manager,
    name: string,
    current: () => boolean,
    grantedBy: PrincipalRef,
  ) {
    const backend = this.#deps.backend();
    if (!backend?.capabilities().packages) return 'unsupported';
    const result = await this.packages.edit(
      backend,
      chat,
      scope,
      action,
      manager,
      name,
      () => current() && backend === this.#deps.backend(),
    );
    if (result === 'changed') {
      const at = scope === 'all' ? null : chat;
      if (action === 'add')
        this.#deps.store.recordStandingGrant({
          kind: 'package',
          scope: at,
          subject: `${manager}:${name}`,
          grantedBy,
          grantedAt: Date.now(),
        });
      else
        this.#deps.store.removeStandingGrantRecords(
          'package',
          at,
          `${manager}:${name}`,
        );
    }
    return result;
  }

  async editPackages(
    chat: ChatRef,
    args: string,
    locale: Config['locale'],
    current: () => boolean,
    grantedBy: PrincipalRef,
  ) {
    const m = systemMessages(locale).sandbox.packages;
    const match = /^(?:(base)\s+)?(add|remove)\s+(apt|pip)\s+(\S+)$/u.exec(
      args,
    );
    if (!match || (!match[1] && match[2] === 'add')) return m.usage;
    const [, base, action, manager, raw] = match as RegExpExecArray &
      [string, string | undefined, 'add' | 'remove', Manager, string];
    if (!this.#deps.backend()?.capabilities().packages) return m.unsupported;
    let name: string;
    try {
      name = packageName(manager, raw);
    } catch {
      return m.invalid;
    }
    try {
      const result = await this.changePackage(
        chat,
        base ? 'all' : 'chat',
        action,
        manager,
        name,
        current,
        grantedBy,
      );
      return result === 'unsupported'
        ? m.unsupported
        : result === 'stale'
          ? m.stale
          : result === 'unchanged'
            ? m.unchanged
            : m.updated;
    } catch (error) {
      return m.buildFailed(
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  async #get(
    chat: ChatRef,
    signal: AbortSignal,
  ): Promise<{ backend: SandboxBackend; env: SandboxEnvironment }> {
    signal.throwIfAborted();
    if (this.#closed) throw new ToolFailure('Execution is stopping');
    const workdir = await this.#deps.workdir(chat);
    signal.throwIfAborted();
    if (this.#closed) throw new ToolFailure('Execution is stopping');
    // Mount the reserved directories even if the first memory write happens later.
    for (const name of ['.git', chatMemoryDirectory])
      await mkdir(join(workdir, name), { recursive: true, mode: 0o700 });
    const spec = this.#deps.scope(workdir);
    const key = JSON.stringify([chat.adapterId, chat.chatId]);
    signal.throwIfAborted();
    if (this.#closed) throw new ToolFailure('Execution is stopping');
    const backend = this.#deps.backend();
    if (!backend) throw new ToolFailure('No execution backend is configured');
    const current = this.#environments.get(key);
    if (current) {
      if (current.stopping) {
        await current.stopping;
        return this.#get(chat, signal);
      }
      if (
        current.backend !== backend ||
        JSON.stringify(current.spec) !== JSON.stringify(spec)
      )
        throw new ToolFailure(
          'Sandbox permissions changed. Stop this chat execution session first.',
        );
      return { backend, env: await current.env };
    }
    const env = backend.prepare(spec, signal);
    this.#environments.set(key, {
      adapterId: chat.adapterId,
      backend,
      spec,
      env,
    });
    try {
      return { backend, env: await env };
    } catch (error) {
      if (this.#environments.get(key)?.env === env)
        this.#environments.delete(key);
      throw error;
    }
  }

  async endpoint(chat: ChatRef, port: number) {
    const found = this.#environments.get(
      JSON.stringify([chat.adapterId, chat.chatId]),
    );
    if (!found || found.stopping)
      throw new ToolFailure('No running execution session in this chat');
    return (await found.env).exposePort(port);
  }

  async stop(adapters?: ReadonlySet<string>) {
    if (!adapters) this.#closed = true;
    await Promise.allSettled(
      [...this.#environments.entries()]
        .filter(([, entry]) => !adapters || adapters.has(entry.adapterId))
        .map(([key, entry]) => this.#stopEntry(key, entry)),
    );
  }

  async stopChat({ adapterId, chatId }: ChatRef) {
    const key = JSON.stringify([adapterId, chatId]);
    const entry = this.#environments.get(key);
    if (!entry) return false;
    await this.#stopEntry(key, entry);
    return true;
  }

  async stopTask(
    { adapterId, chatId }: ChatRef,
    taskId: string,
    taskOnly: boolean,
  ) {
    const key = JSON.stringify([adapterId, chatId]);
    const entry = this.#environments.get(key);
    if (!entry) return;
    const [env] = await Promise.allSettled([entry.env]);
    if (env.status === 'fulfilled') {
      if (env.value.stopTask) await env.value.stopTask(taskId);
      // A chat-wide stop would also stop other tasks and background jobs.
      else if (
        !taskOnly &&
        !this.#deps.jobs.running({ adapterId, chatId }, execJobProvider).length
      )
        await this.#stopEntry(key, entry);
    }
  }

  async #stopEntry(key: string, entry: EnvironmentEntry) {
    if (this.#environments.get(key) !== entry) return;
    entry.stopping ??= (async () => {
      const [env] = await Promise.allSettled([entry.env]);
      if (env.status === 'fulfilled') await entry.backend.stop(env.value);
    })()
      .then(() => {
        if (this.#environments.get(key) === entry)
          this.#environments.delete(key);
      })
      .finally(() => {
        entry.stopping = undefined;
      });
    await entry.stopping;
  }

  #checkRun(
    background: boolean | undefined,
    timeoutMs: number | undefined,
    backgroundPort?: number,
  ) {
    const m = systemMessages(this.#deps.locale()).jobs;
    if (background && backgroundPort !== undefined)
      throw new ToolFailure(m.exclusive);
    if (
      !background &&
      timeoutMs !== undefined &&
      timeoutMs > foregroundTimeoutMs
    )
      throw new ToolFailure(m.foregroundTimeout(foregroundTimeoutMs));
  }

  /** Starts a run as a chat job. It uses the job's signal so the task ending does not stop it. */
  #background(
    task: ToolContext,
    cmd: readonly string[],
    timeoutMs: number | undefined,
    execute: (signal: AbortSignal, owner: string) => Promise<unknown>,
  ) {
    // Backends stop processes by owner; a job owner keeps /stop and task cleanup away from it.
    const owner = `job:${randomUUID()}`;
    const started = Promise.withResolvers<() => Promise<void>>();
    const job = this.#deps.jobs.start(
      {
        chat: task.chat,
        taskId: task.taskId,
        userId: task.principal.userId,
      },
      {
        provider: execJobProvider,
        label: cmd.join(' '),
        timeoutMs,
        run: async (signal) => {
          try {
            return execJobResult(await execute(signal, owner));
          } finally {
            // The wake-up does not wait for the progress message to close.
            void (await started.promise)();
          }
        },
      },
    );
    try {
      started.resolve(this.#deps.showJobProgress?.(job) ?? (async () => {}));
    } catch (error) {
      started.resolve(async () => {});
      this.#deps.log({
        level: 'warn',
        event: 'job.progress_failed',
        jobId: job.id,
        error: describeError(error),
      });
    }
    return {
      jobId: job.id,
      status: job.status,
      message: systemMessages(this.#deps.locale()).jobs.started,
    };
  }

  /**
   * Runs a script schedule's command in the chat sandbox without a task or an
   * approval card. The network follows the chat's mode: open admits any
   * public host, strict none, and the modes that ask per request admit only
   * domains with standing approval. Throws when the sandbox cannot run it.
   */
  async runScript(
    chat: ChatRef,
    argv: string[],
    {
      owner,
      signal,
      timeoutMs,
    }: {
      owner: string;
      signal: AbortSignal;
      timeoutMs: number;
    },
  ): Promise<RunResult & { deniedHosts: string[] }> {
    const { mode } = this.networkMode(chat);
    const { backend, env } = await this.#get(chat, signal);
    const capabilities = backend.capabilities();
    // Remote and paid backends ask the owner for every network run.
    if (capabilities.remote || capabilities.cost !== undefined)
      throw new ToolFailure(
        'This sandbox backend needs an approval for each network run',
      );
    const options = { argv, signal, taskId: owner, timeoutMs };
    const result = await this.packages.useImage(
      backend,
      chat,
      signal,
      async (image) => {
        if (mode === 'strict')
          return {
            ...(await backend.run(env, {
              ...options,
              image,
              network: { mode: 'none' },
            })),
            deniedHosts: [],
          };
        if (capabilities.network !== 'proxy')
          throw new ToolFailure(
            systemMessages(this.#deps.locale()).sandbox.networkMode.unsupported,
          );
        const standing = () => {
          const { chat: local, global } = this.egress.domains(chat);
          return [...global, ...local];
        };
        const directory = await mkdtemp(join(tmpdir(), 'tsugimori-egress-'));
        const socketPath = join(directory, 'proxy.sock');
        const denied = new Set<string>();
        let proxy: EgressProxy | undefined;
        try {
          proxy = await startEgressProxy(signal, {
            kind: 'Sandbox egress',
            allowlist: {
              // Read per connection, so a removed standing approval applies at once.
              allows: (host) =>
                this.networkMode(chat).mode === 'open' ||
                (this.networkMode(chat).mode !== 'strict' &&
                  standing().some((domain) =>
                    coversSandboxDomain(domain, host),
                  )),
              deny: (host) => {
                if (denied.size < 10) denied.add(host.replace(/\.$/u, ''));
              },
              socketPath,
            },
          });
          signal.throwIfAborted();
          const result = await backend.run(env, {
            ...options,
            image,
            network: {
              mode: 'proxy',
              domains: mode === 'open' ? [] : standing(),
              socketPath,
            },
          });
          return { ...result, deniedHosts: [...denied] };
        } finally {
          proxy?.close();
          await rm(directory, { recursive: true, force: true });
        }
      },
    );
    if (!result) throw new ToolFailure('No approved sandbox image is ready');
    return result;
  }

  workspaceTools(): ToolDefinition[] {
    return [
      {
        name: 'workspace.configure',
        deferred: {
          summary:
            'Change this chat’s agent, model, thinking, fast mode, or progress-line setting (e.g. "use Codex in this chat", "think harder here", "keep the progress lines").',
        },
        description:
          'Change this chat’s settings after linked owner approval: agent holds the chat’s default agent id, model, thinking and fast mode; tasks.progress.keep is "keep" to leave progress lines in the chat after a task or "delete" to remove them. Only the fields you send change; send null to clear a field. Changing the agent defaults starts a fresh session.',
        schema: object(
          {
            agent: object(
              {
                id: clearable(setting),
                model: clearable(setting),
                thinking: clearable(setting),
                fast: clearable({ type: 'boolean' }),
              },
              [],
            ),
            tasks: object(
              {
                progress: object(
                  { keep: clearable({ enum: ['delete', 'keep'] }) },
                  [],
                ),
              },
              [],
            ),
          },
          [],
        ),
        permission: {
          action: 'workspace.configure',
          describe: (args) =>
            `Requested chat settings: ${JSON.stringify(args)}`,
          resource: (args, { chat }) => ({
            type: 'project',
            id: createHash('sha256')
              .update(JSON.stringify([chat, args]))
              .digest('hex'),
          }),
        },
        run: async (args, task) => {
          task.signal.throwIfAborted();
          const workdir = await this.#deps.workdir(task.chat);
          const before = this.#deps.sessionSettings(task.chat);
          const previous = this.#deps.store.getWorkspaceSettings(task.chat);
          const settings: WorkspaceSettings = mergeSettings(
            { ...previous },
            args,
          );
          await writeWorkspaceSettings(
            workdir,
            JSON.stringify(settings, null, 2) + '\n',
            task.principal.userId,
            this.#deps.recordWorkspace(),
          );
          this.#deps.store.setWorkspaceSettings(task.chat, settings);
          // Like /model, /thinking and /fast, keep the session unless the
          // effective agent or a setting fixed for its session changed.
          if (this.#deps.sessionSettings(task.chat) !== before) {
            this.#deps.store.clearSession(task.chat);
            this.#deps.invalidateSession(task.chat);
          }
          return settings;
        },
      },
    ];
  }

  tools(chat?: ChatRef): ToolDefinition[] {
    const { mode, source } = this.networkMode(chat);
    const { networkMode: m, packages: pm } = systemMessages(
      this.#deps.locale(),
    ).sandbox;
    const environment = (task: ToolContext) =>
      this.#get(task.chat, task.signal);
    return [
      {
        name: 'exec.run',
        description:
          'Run a command in the chat sandbox without network access. Use exec.request when a command needs network access. /references holds read-only shared reference files listed in AGENTS.md. Supply backgroundPort to start a persistent HTTP service listening on that port inside the sandbox. Use argv instead of a shell command string.',
        schema: object(
          {
            cmd: command,
            timeoutMs: timeout,
            backgroundPort: port,
            background,
          },
          ['cmd'],
        ),
        run: async (args, task) => {
          const { cmd, timeoutMs, backgroundPort, background } = args as {
            background?: boolean;
            backgroundPort?: number;
            cmd: string[];
            timeoutMs?: number;
          };
          this.#checkRun(background, timeoutMs, backgroundPort);
          const { backend, env } = await environment(task);
          const execute = (signal: AbortSignal, taskId: string) =>
            this.packages.useImage(backend, task.chat, signal, (image) =>
              backend.run(env, {
                argv: cmd,
                image,
                network: { mode: 'none' },
                timeoutMs: background
                  ? (timeoutMs ?? jobLimits.defaultTimeoutMs)
                  : timeoutMs,
                backgroundPort,
                signal,
                taskId,
              }),
            );
          return background
            ? this.#background(task, cmd, timeoutMs, execute)
            : execute(task.signal, task.taskId);
        },
      },
      {
        name: sandboxRequestAction,
        description: [
          m.current(mode, m.source[source]),
          ...(mode === 'strict' ? [] : [m.tool]),
          m.description[mode],
          ...(this.#deps.backend()?.capabilities().packages ? [pm.tool] : []),
        ].join(' '),
        schema: object(
          {
            cmd: command,
            domains: {
              type: 'array',
              minItems: 1,
              maxItems: 20,
              items: { type: 'string', minLength: 1, maxLength: 256 },
            },
            packages: packageRequestSchema,
            reason: { type: 'string', maxLength: 300 },
            timeoutMs: timeout,
            background,
          },
          ['cmd', 'reason'],
        ),
        permission: {
          action: sandboxRequestAction,
          preflight: (args) => {
            const { background, packages, timeoutMs } = args as SandboxRequest;
            this.#checkRun(background, timeoutMs);
            // Reject invalid package names before an approval card shows them.
            try {
              requestedPackages(packages);
            } catch {
              throw new ToolFailure(pm.invalid);
            }
            return undefined;
          },
          resource: (_args, { chat }) => ({ type: 'chat', ...chat }),
        },
        run: async (args, task) => {
          const { mode } = this.networkMode(task.chat);
          const {
            background,
            cmd,
            timeoutMs: requestedTimeout,
            domains: requested = [],
            packages,
          } = args as SandboxRequest;
          this.#checkRun(background, requestedTimeout);
          const timeoutMs = background
            ? (requestedTimeout ?? jobLimits.defaultTimeoutMs)
            : requestedTimeout;
          const installs = requestedPackages(packages);
          const install = hasPackages(installs);
          const current = () =>
            task.approvalCurrent?.() === true &&
            mode === this.networkMode(task.chat).mode;
          const deniedResult = () => {
            const effective = this.networkMode(task.chat).mode;
            this.logNetworkDecision(task.chat, task.taskId, effective, 'stale');
            return sandboxDeniedResult(
              this.#deps.locale(),
              effective,
              mode !== effective,
              undefined,
              install,
            );
          };
          if (
            !current() ||
            (mode === 'strict' && (!install || requested.length))
          )
            return deniedResult();
          const domains = sandboxDomains(requested);
          const { backend, env } = await environment(task);
          task.signal.throwIfAborted();
          if (!current()) return deniedResult();
          const execute = async (
            signal: AbortSignal,
            owner: string,
            valid: () => boolean,
          ) => {
            const run = async (image?: string, ephemeral = false) => {
              if (!valid()) return deniedResult();
              const options = {
                argv: cmd,
                image,
                ephemeral:
                  ephemeral || (task.sandboxPackageScope === 'once' && install),
                timeoutMs,
                signal,
                taskId: owner,
              };
              // Open mode admits any public host, so a command that installs
              // more packages itself still reaches the network.
              if (!domains.length && install && mode !== 'open') {
                const result = await backend.run(env, {
                  ...options,
                  network: { mode: 'none' },
                });
                return { ...result, mode };
              }
              const directory = await mkdtemp(
                join(tmpdir(), 'tsugimori-egress-'),
              );
              const socketPath = join(directory, 'proxy.sock');
              const denied = new Set<string>();
              let proxy: EgressProxy | undefined;
              try {
                proxy = await startEgressProxy(signal, {
                  kind: 'Sandbox egress',
                  allowlist: {
                    allows: (host) =>
                      mode === 'open' ||
                      domains.some((domain) =>
                        coversSandboxDomain(domain, host),
                      ),
                    deny: (host) => {
                      if (denied.size < 10)
                        denied.add(host.replace(/\.$/u, ''));
                    },
                    socketPath,
                  },
                });
                signal.throwIfAborted();
                if (!valid()) return deniedResult();
                const result = await backend.run(env, {
                  ...options,
                  network: { mode: 'proxy', domains, socketPath },
                });
                const m = systemMessages(this.#deps.locale()).sandbox;
                const hosts = [...denied].join(', ');
                return {
                  ...result,
                  mode,
                  ...(denied.size && {
                    message:
                      mode === 'open'
                        ? m.networkMode.blockedHosts(hosts)
                        : m.deniedHosts(hosts),
                  }),
                };
              } finally {
                proxy?.close();
                await rm(directory, { recursive: true, force: true });
              }
            };
            let running = false;
            try {
              return (
                (await this.packages.useImage(
                  backend,
                  task.chat,
                  signal,
                  (image, ephemeral) => {
                    running = true;
                    return run(image, ephemeral);
                  },
                  {
                    requested: installs,
                    scope: task.sandboxPackageScope,
                    current: valid,
                  },
                )) ?? deniedResult()
              );
            } catch (error) {
              signal.throwIfAborted();
              if (running) throw error;
              this.logNetworkDecision(
                task.chat,
                task.taskId,
                mode,
                'build-failed',
              );
              this.#deps.log({
                level: 'warn',
                event: 'sandbox.build_failed',
                ...task.chat,
                taskId: task.taskId,
                error: describeError(error, this.#deps.redact),
              });
              return {
                mode,
                message: systemMessages(
                  this.#deps.locale(),
                ).sandbox.packages.buildFailed(
                  // The model sees the message and cause chain; the stack stays in logs.
                  describeErrorForModel(
                    error instanceof Error ? error : new Error(String(error)),
                    this.#deps.redact,
                  ),
                ),
              };
            }
          };
          // The approval was checked above; a background run keeps rechecking the network mode.
          return background
            ? this.#background(task, cmd, requestedTimeout, (signal, owner) =>
                execute(
                  signal,
                  owner,
                  () => mode === this.networkMode(task.chat).mode,
                ),
              )
            : execute(task.signal, task.taskId, current);
        },
      },
      {
        name: 'exec.read',
        deferred: {
          summary:
            'Read a text file in this chat workspace without a sandbox command (e.g. "show me notes.md", "what does that file say").',
        },
        description:
          'Read a UTF-8 file in the conversation workspace, including skill files.',
        schema: object({ path: file }, ['path']),
        run: async (args, task) => {
          const { backend, env } = await environment(task);
          return this.packages.useImage(
            backend,
            task.chat,
            task.signal,
            async (image) => {
              const data = await env.readFile((args as { path: string }).path, {
                ...task,
                image,
              });
              return Buffer.from(data).toString('utf8');
            },
          );
        },
      },
      {
        name: 'exec.write',
        deferred: {
          summary:
            'Write a text file in this chat workspace without a sandbox command (e.g. "save this as a file", "put this into config.txt").',
        },
        description:
          'Write a UTF-8 file inside the conversation workspace. Use workspace.configure for agent settings.',
        schema: object(
          { path: file, text: { type: 'string', maxLength: 1_000_000 } },
          ['path', 'text'],
        ),
        run: async (args, task) => {
          const { path, text } = args as { path: string; text: string };
          const { backend, env } = await environment(task);
          await this.packages.useImage(
            backend,
            task.chat,
            task.signal,
            (image) =>
              env.writeFile(path, Buffer.from(text), { ...task, image }),
          );
          return { path };
        },
      },
      {
        name: 'exec.stop',
        deferred: {
          summary:
            'Stop this chat’s sandbox and its background services (e.g. "shut down the server you started", "kill everything that is running").',
        },
        description:
          'Stop this chat’s sandbox, its background services and its running background exec jobs.',
        schema: object({}, []),
        run: async (_args, task) => {
          // Cancelled jobs end first so they still record their output. The
          // agent stopped them itself, so their end does not wake the chat.
          const jobs = this.#deps.jobs.running(
            this.#deps.store.resolveChat(task.chat),
            execJobProvider,
          );
          await Promise.all(
            jobs.map(({ id }) => this.#deps.jobs.cancel(id, { wake: false })),
          );
          return {
            stopped: await this.stopChat(task.chat),
            ...(jobs.length && { cancelledJobs: jobs.map(({ id }) => id) }),
          };
        },
      },
    ];
  }
}
