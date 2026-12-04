import type { Config, SandboxNetworkMode } from '@tsugimori/config';
import type { EgressProxy } from '@tsugimori/egress';
import type {
  AgentInstanceConfig,
  ChatRef,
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
  agentHome,
  chatMemoryDirectory,
  ingressHomes,
  platformHomes,
  pluginHomes,
  ToolFailure,
} from '@tsugimori/plugin-sdk';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import type { Logger } from './hooks.ts';
import type { Manager, SandboxPackages } from './sandbox-packages.ts';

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
const timeout = { type: 'integer', minimum: 1, maximum: 300_000 };

export const sandboxRequestAction = 'exec.request';
export const sandboxApprovalTtlMs = 120_000;

export interface SandboxRequest {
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
      join(workspace, 'data', '.remove'),
      join(workspace, 'data', 'backups'),
      join(workspace, 'agents'),
      ...pluginPaths,
      resolve(workspace, '..', 'runtime', 'browser'),
      platformHomes(workspace),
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
  locale(): Config['locale'];
  log: Logger;
  networkDefault(): SandboxNetworkMode | undefined;
  packages: SandboxPackages;
  recordWorkspace(): boolean;
  scope(workdir: string): SandboxSpec;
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
  ) {
    this.#deps.log({
      level: 'info',
      event: sandboxRequestAction,
      ...chat,
      taskId,
      mode,
      outcome,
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
    return this.egress.remove(chat, global ? 'all' : 'chat', domain)
      ? m.removedDomain(domain)
      : m.missingDomain(domain);
  }

  async editPackages(
    chat: ChatRef,
    args: string,
    locale: Config['locale'],
    current: () => boolean,
  ) {
    const m = systemMessages(locale).sandbox.packages;
    const match = /^(?:(base)\s+)?(add|remove)\s+(apt|pip)\s+(\S+)$/u.exec(
      args,
    );
    if (!match || (!match[1] && match[2] === 'add')) return m.usage;
    const [, base, action, manager, raw] = match as RegExpExecArray &
      [string, string | undefined, 'add' | 'remove', Manager, string];
    const backend = this.#deps.backend();
    if (!backend?.capabilities().packages) return m.unsupported;
    let name: string;
    try {
      name = packageName(manager, raw);
    } catch {
      return m.invalid;
    }
    try {
      const result = await this.packages.edit(
        backend,
        chat,
        base ? 'all' : 'chat',
        action,
        manager,
        name,
        () => current() && backend === this.#deps.backend(),
      );
      return result === 'stale'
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
      // A chat-wide stop would also stop other tasks.
      else if (!taskOnly) await this.#stopEntry(key, entry);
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

  workspaceTools(): ToolDefinition[] {
    return [
      {
        name: 'workspace.configure',
        description:
          'Set this chat’s default agent, model or thinking after linked owner approval; omit fields to clear previous defaults.',
        schema: object(
          { agentId: setting, model: setting, thinking: setting },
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
          const settings = args as WorkspaceSettings;
          const workdir = await this.#deps.workdir(task.chat);
          await writeWorkspaceSettings(
            workdir,
            JSON.stringify(settings, null, 2) + '\n',
            task.principal.userId,
            this.#deps.recordWorkspace(),
          );
          this.#deps.store.setWorkspaceSettings(task.chat, settings);
          this.#deps.store.clearSession(task.chat);
          this.#deps.invalidateSession(task.chat);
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
          },
          ['cmd'],
        ),
        run: async (args, task) => {
          const { cmd, timeoutMs, backgroundPort } = args as {
            backgroundPort?: number;
            cmd: string[];
            timeoutMs?: number;
          };
          const { backend, env } = await environment(task);
          return this.packages.useImage(
            backend,
            task.chat,
            task.signal,
            (image) =>
              backend.run(env, {
                argv: cmd,
                image,
                network: { mode: 'none' },
                timeoutMs,
                backgroundPort,
                signal: task.signal,
                taskId: task.taskId,
              }),
          );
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
          },
          ['cmd', 'reason'],
        ),
        permission: {
          action: sandboxRequestAction,
          authorize: (args) => {
            if (args && typeof args === 'object' && 'packages' in args) {
              try {
                requestedPackages(args.packages);
              } catch {
                throw new ToolFailure(pm.invalid);
              }
            }
          },
          resource: (_args, { chat }) => ({ type: 'chat', ...chat }),
        },
        run: async (args, task) => {
          const { mode } = this.networkMode(task.chat);
          const {
            cmd,
            timeoutMs,
            domains: requested = [],
            packages,
          } = args as SandboxRequest;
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
          const run = async (image?: string, ephemeral = false) => {
            if (!current()) return deniedResult();
            const options = {
              argv: cmd,
              image,
              ephemeral:
                ephemeral || (task.sandboxPackageScope === 'once' && install),
              timeoutMs,
              signal: task.signal,
              taskId: task.taskId,
            };
            if (!domains.length && install) {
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
              proxy = await startEgressProxy(task.signal, {
                kind: 'Sandbox egress',
                allowlist: {
                  allows: (host) =>
                    mode === 'open' ||
                    domains.some((domain) => coversSandboxDomain(domain, host)),
                  deny: (host) => {
                    if (denied.size < 10) denied.add(host.replace(/\.$/u, ''));
                  },
                  socketPath,
                },
              });
              task.signal.throwIfAborted();
              if (!current()) return deniedResult();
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
                task.signal,
                (image, ephemeral) => {
                  running = true;
                  return run(image, ephemeral);
                },
                {
                  requested: installs,
                  scope: task.sandboxPackageScope,
                  current,
                },
              )) ?? deniedResult()
            );
          } catch (error) {
            task.signal.throwIfAborted();
            if (running) throw error;
            this.logNetworkDecision(
              task.chat,
              task.taskId,
              mode,
              'build-failed',
            );
            return {
              mode,
              message: systemMessages(
                this.#deps.locale(),
              ).sandbox.packages.buildFailed(
                error instanceof Error ? error.message : String(error),
              ),
            };
          }
        },
      },
      {
        name: 'exec.read',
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
        description: 'Stop this chat’s sandbox and its background services.',
        schema: object({}, []),
        run: async (_args, task) => ({
          stopped: await this.stopChat(task.chat),
        }),
      },
    ];
  }
}
