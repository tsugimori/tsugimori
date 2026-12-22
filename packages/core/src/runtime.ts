import type { Config, WorkspaceConfig } from '@tsugimori/config';
import type {
  AdapterContext,
  AgentConnector,
  AgentDefaults,
  MentionSyntax,
  PlatformAdapter,
  PlatformInboundEvent,
  PlatformInstanceConfig,
  PluginFactoryContext,
  PluginInstanceConfig,
} from '@tsugimori/plugin-sdk';
import type { RemovalTarget, Store } from '@tsugimori/storage';
import type { Tracer } from '@tsugimori/trace';

import { ConfigError, parseConfig } from '@tsugimori/config';
import {
  adapterDirectory,
  namedCredentialStore,
  PlatformStartError,
  untilAborted,
} from '@tsugimori/plugin-sdk';
import { HostedMedia } from '@tsugimori/plugin-sdk/hosted-media';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';

import type { CheckReport, EnvironmentChecks } from './checks.ts';
import type { Logger } from './hooks.ts';
import type { PluginRegistry } from './registry.ts';

import { failureText } from './checks.ts';
import { describeError } from './errors.ts';
import { contributesToolsOrServices, pluginEnabled } from './registry.ts';
import { systemMessages } from './system-messages.ts';
import { secretRedactor } from './tool-details.ts';

type AgentConfig = Config['agents'][number];
type AgentEntry = {
  agent: AgentConnector;
  config: AgentConfig;
  defaults?: AgentDefaults;
};
export type AttachmentStatus = { id: string } & (
  | { state: 'running' | 'disabled' | 'starting' }
  | { attempt: number; retryAt: number; state: 'retrying' }
  | { failure?: CheckReport; state: 'unavailable' }
);
type AgentAttachmentStatus = AttachmentStatus & {
  implementation?: string;
  kind: string;
};
type PlatformAttachmentStatus = AttachmentStatus & { label?: string };
export type PlatformNotice =
  | { kind: 'unavailable' | 'recovered' }
  | { kind: 'environment'; report: CheckReport };

type LoginStartup = { retry: boolean; signal: AbortSignal };
type AdapterEntry = {
  adapter: PlatformAdapter;
  alert?: NodeJS.Timeout;
  announced?: boolean;
  attempt: number;
  availableSince?: number;
  config: PlatformInstanceConfig;
  controller?: AbortController;
  failedAt?: number;
  failure?: CheckReport;
  inFlight?: Promise<void>;
  mediaHost?: HostedMedia;
  notices: PlatformNotice[];
  presenceStop?: Promise<void>;
  retry?: NodeJS.Timeout;
  retryAt?: number;
  state: 'starting' | 'active' | 'stopped';
};

const alertAfterMs = 5 * 60_000;
const maxTimerMs = 2 ** 31 - 1;

interface RuntimeDeps {
  checks: EnvironmentChecks;
  interrupt(
    adapters: ReadonlySet<string>,
    agents: ReadonlySet<string>,
  ): Promise<void>;
  log: Logger;
  platformChanged(ready: boolean): void;
  receive(adapter: PlatformAdapter, event: PlatformInboundEvent): Promise<void>;
  registry: PluginRegistry;
  store: Pick<
    Store,
    | 'clearAgentSessions'
    | 'getCursor'
    | 'getSetupRun'
    | 'getUser'
    | 'recentChats'
    | 'resolveChat'
    | 'saveCursor'
  >;
  trace: Tracer;
  workspace: string;
}

export class Runtime {
  readonly #deps: RuntimeDeps;
  #adapters = new Map<string, AdapterEntry>();
  /** Built-in adapters, such as ticket work chats. They have no platform service and no configuration entry. */
  readonly #builtin = new Map<string, PlatformAdapter>();
  #relaySyntax?: { key: string; syntax: MentionSyntax };
  #agents = new Map<string, AgentEntry>();
  #snapshot?: WorkspaceConfig;
  #namedSecrets: readonly string[] = [];
  #reports: CheckReport[] = [];
  #stopping = false;
  #transition?: Promise<void>;

  constructor(deps: RuntimeDeps) {
    this.#deps = deps;
  }

  /** Whether the configuration is loaded; `snapshot` and `config` throw before that. */
  get started() {
    return this.#snapshot !== undefined;
  }

  get snapshot() {
    if (!this.#snapshot) throw new Error('Gateway has not started');
    return this.#snapshot;
  }

  get credentialValues() {
    return this.#namedSecrets;
  }

  /** Removes configured secrets from text. Before the first config load no secret is known yet. */
  redactSecrets(text: string) {
    return this.#snapshot
      ? secretRedactor(this.#snapshot, this.#namedSecrets)(text)
      : text;
  }

  /** Describes an error in full for logs and traces, with configured secrets removed. */
  #describe(error: unknown) {
    return describeError(error, (text) => this.redactSecrets(text));
  }

  get config() {
    return this.snapshot.config;
  }

  get pluginOptions() {
    return this.#snapshot?.config.plugins ?? {};
  }

  get transition() {
    return this.#transition;
  }

  get attachments() {
    const failure = (category: 'agent' | 'platform', id: string) =>
      this.#reports.find(
        (item) =>
          item.target === `${category}/${id}` &&
          item.status === 'fail' &&
          (!item.capabilities || item.capabilities.includes(category)),
      );
    const platforms = this.config.platforms.map(
      ({ enabled, id, kind }): PlatformAttachmentStatus => {
        const identity = { id, label: this.#deps.registry.platformLabel(kind) };
        const plugin = this.#deps.registry.forInstance('platform', kind);
        if (
          enabled === false ||
          (plugin && !pluginEnabled(this.config, plugin.name))
        )
          return { ...identity, state: 'disabled' };
        const entry = this.#adapters.get(id);
        if (entry?.state === 'active') {
          if (entry.adapter.login !== 'required')
            return { ...identity, state: 'running' };
          return {
            ...identity,
            state: 'unavailable',
            failure: {
              id: 'platform-login',
              target: `platform/${id}`,
              status: 'fail',
              title: 'Platform sign-in',
              detail: `Sign-in required. Run /setup login ${id} from another platform or the terminal.`,
              localized: {
                'zh-TW': {
                  title: '平台登入',
                  hint: `請從另一個平台或終端機執行 /setup login ${id}。`,
                },
              },
            },
          };
        }
        if (entry?.retryAt !== undefined)
          return {
            ...identity,
            state: 'retrying',
            attempt: entry.attempt,
            retryAt: entry.retryAt,
          };
        if (entry?.state === 'starting' && !entry.failure)
          return { ...identity, state: 'starting' };
        return {
          ...identity,
          state: 'unavailable',
          failure: entry?.failure ?? failure('platform', id),
        };
      },
    );
    const agents = this.config.agents.map(
      ({ enabled, id, kind }): AgentAttachmentStatus => {
        const entry = this.#agents.get(id);
        const implementation =
          entry?.agent.implementation ||
          this.#deps.registry.agentImplementation(kind);
        const identity = { id, implementation, kind };
        const plugin = this.#deps.registry.forInstance('agent', kind);
        if (
          enabled === false ||
          (plugin && !pluginEnabled(this.config, plugin.name))
        )
          return { ...identity, state: 'disabled' };
        if (entry) return { ...identity, state: 'running' };
        return {
          ...identity,
          state: 'unavailable',
          failure: failure('agent', id),
        };
      },
    );
    return { platforms, agents };
  }

  get adapterIds() {
    return [...this.#adapters.keys()].filter((id) => this.getAdapter(id));
  }

  adapterKind(id: string) {
    return (
      this.#adapters.get(id)?.config.kind ??
      this.config.platforms.find((entry) => entry.id === id)?.kind
    );
  }

  /**
   * Mention link syntax of an adapter's platform, or undefined when it has none.
   * A built-in adapter relays to any configured platform, so it gets a syntax
   * that matches the mention links of all of them.
   */
  mentionSyntax(id: string): MentionSyntax | undefined {
    if (this.#builtin.has(id)) return this.#relayMentionSyntax();
    const kind = this.adapterKind(id);
    return kind === undefined
      ? undefined
      : this.#deps.registry.mentionSyntax(kind);
  }

  #relayMentionSyntax() {
    const syntaxes = [
      ...new Set(
        this.config.platforms.flatMap(
          ({ kind }) => this.#deps.registry.mentionSyntax(kind) ?? [],
        ),
      ),
    ];
    const [first, ...rest] = syntaxes;
    if (!first || !rest.length) return first;
    const key = JSON.stringify(syntaxes);
    // Keep one object per combination, because compiled patterns are cached per object.
    if (this.#relaySyntax?.key !== key) {
      const others = [
        ...(first.otherLinks ? [first.otherLinks] : []),
        ...rest.flatMap(({ linkPrefix, otherLinks }) => [
          linkPrefix.replaceAll(/[\\^$.*+?()[\]{}|/]/gu, '\\$&'),
          ...(otherLinks ? [otherLinks] : []),
        ]),
      ];
      this.#relaySyntax = {
        key,
        syntax: {
          ...first,
          otherLinks: others.map((source) => `(?:${source})`).join('|'),
        },
      };
    }
    return this.#relaySyntax.syntax;
  }

  registerBuiltinAdapter(adapter: PlatformAdapter) {
    this.#builtin.set(adapter.id, adapter);
  }

  getAdapter(id: string) {
    const builtin = this.#builtin.get(id);
    if (builtin) return builtin;
    const entry = this.#adapters.get(id);
    if (entry?.state === 'active' && entry.adapter.login !== 'required')
      return entry.adapter;
  }

  adapterSignal(adapter: PlatformAdapter) {
    const entry = this.#adapters.get(adapter.id);
    if (entry?.adapter === adapter) return entry.controller?.signal;
  }

  async waitForPlatformDetach(id: string, signal?: AbortSignal) {
    const timeout = AbortSignal.timeout(15_000);
    const wait = signal ? AbortSignal.any([signal, timeout]) : timeout;
    // The entry leaves the map after stop has settled, including in-flight startup.
    while (this.#adapters.has(id)) await delay(50, undefined, { signal: wait });
  }

  adminPlatforms() {
    return this.attachments.platforms.map((attachment) => {
      const { id, state } = attachment;
      const failure =
        state === 'unavailable' && attachment.failure
          ? this.#failureText(attachment.failure)
          : undefined;
      return {
        id,
        kind: this.adapterKind(id)!,
        state,
        ...(failure && { failure }),
        login:
          this.#adapters.get(id)?.adapter.login ??
          this.reports.find(
            (item) => item.target === `platform/${id}` && item.login,
          )?.login ??
          ('unknown' as const),
      };
    });
  }

  /** Logs a plugin's error in full, with the current secrets redacted when it is written. */
  #pluginErrorLog(target: string) {
    return (event: string, error: unknown) =>
      this.#deps.log({
        level: 'error',
        event,
        target,
        error: this.#describe(error),
      });
  }

  /** Returns a failure's detail and cause in the workspace locale for the admin console. */
  #failureText(report: CheckReport) {
    const { locale } = this.config;
    const translation =
      locale === 'zh-TW' ? report.localized?.['zh-TW'] : undefined;
    const detail = translation?.detail ?? translation?.hint ?? report.detail;
    return report.cause
      ? systemMessages(locale).withCause(detail, report.cause)
      : detail;
  }

  /** The gateway media host of a platform instance that publishes media by URL. */
  mediaHost(id: string) {
    return this.#adapters.get(id)?.mediaHost;
  }

  availableSince(id: string) {
    return this.#adapters.get(id)?.availableSince;
  }

  get pendingPlatformNotices() {
    return [...this.#adapters.entries()]
      .filter(([, entry]) => entry.notices.length)
      .map(([id]) => id);
  }

  takePlatformNotices(id: string) {
    return this.#adapters.get(id)?.notices.splice(0) ?? [];
  }

  adminAgentInfo(id: string) {
    const attachment = this.attachments.agents.find((agent) => agent.id === id);
    const config = this.config.agents.find((agent) => agent.id === id);
    const login = this.#reports.find(
      ({ target, id: check }) =>
        target === `agent/${id}` &&
        ['claude-login', 'codex-login', 'login-pending'].includes(check),
    );
    const failure =
      attachment?.state === 'unavailable' && attachment.failure
        ? this.#failureText(attachment.failure)
        : undefined;
    const cli = this.getAgent(id)?.agent.cli?.();
    return {
      ...(failure && { failure }),
      ...(cli && { cli }),
      implementation: attachment?.implementation,
      isDefault:
        id === (this.config.defaultAgent ?? this.defaultAgent()?.agent.id),
      model: config?.model ?? this.getAgent(id)?.defaults?.model,
      login:
        login?.status === 'ok'
          ? ('signed-in' as const)
          : login?.status === 'fail'
            ? ('required' as const)
            : ('unknown' as const),
      state:
        attachment?.state === 'disabled'
          ? ('disabled' as const)
          : attachment?.state === 'running'
            ? ('ready' as const)
            : ('error' as const),
    };
  }

  getAgent(id: string) {
    return this.#agents.get(id);
  }

  defaultAgent() {
    const id = this.config.defaultAgent;
    return (id && this.getAgent(id)) || this.#agents.values().next().value;
  }

  get reports() {
    return [
      ...this.#reports,
      ...[...this.#adapters.values()].flatMap(({ adapter, failure, state }) =>
        state === 'starting' ? [failure ?? unavailableReport(adapter.id)] : [],
      ),
    ];
  }

  get environmentReports() {
    return this.#reports;
  }

  pluginToolsEnabled(name: string) {
    return (
      pluginEnabled(this.config, name) &&
      !this.#reports.some(
        (item) =>
          item.target === `plugin/${name}` &&
          item.startup &&
          item.status === 'fail',
      )
    );
  }

  async doctor() {
    const { checks, registry } = this.#deps;
    const snapshot = this.snapshot;
    const reports = await checks.all(snapshot, registry);
    const targets = new Set(
      registry
        .enabled(snapshot.config)
        .filter(contributesToolsOrServices)
        .map(({ name }) => `plugin/${name}`),
    );
    this.#recordReports([
      ...this.#reports.filter(({ target }) => !targets.has(target)),
      ...reports.filter(({ target }) => targets.has(target)),
    ]);
    return reports;
  }

  /** The exec backend kind selected by the last configuration load. */
  get execBackend() {
    return execBackend(this.#reports);
  }

  disabled(capability: string) {
    if (capability === 'exec' && this.config.exec && !this.execBackend)
      return true;
    return this.#reports.some(
      (item) =>
        item.status === 'fail' && item.capabilities?.includes(capability),
    );
  }

  unavailable(id?: string) {
    const first =
      id ??
      this.config.defaultAgent ??
      this.config.agents.find(({ enabled }) => enabled !== false)?.id;
    if (!first || this.getAgent(first)) return '';
    return failureText(
      this.#reports.filter(({ target }) => target === `agent/${first}`),
      this.config.locale,
    );
  }

  async apply(
    snapshot: WorkspaceConfig,
    removal?: RemovalTarget,
    configureWebhooks?: () => Promise<void>,
    login?: { signal?: AbortSignal; target: RemovalTarget },
  ) {
    const { workspace, registry } = this.#deps;
    const config = parseConfig(JSON.stringify(snapshot.config), registry);
    if (
      this.#snapshot &&
      resolve(workspace, config.storage.path) !==
        resolve(workspace, this.config.storage.path)
    ) {
      throw new Error('Changing the database path requires a restart');
    }
    const refreshing = (category: RemovalTarget['category'], id: string) =>
      login?.target.category === category && login.target.id === id;
    const startup: LoginStartup | undefined = login
      ? {
          retry: !login.signal,
          signal: AbortSignal.any([
            AbortSignal.timeout(15_000),
            ...(login.signal ? [login.signal] : []),
          ]),
        }
      : undefined;
    const { checks, trace } = this.#deps;
    const measure = <T>(target: string, run: () => Promise<T>) =>
      trace.span('environment.check', { target }, run);
    const current = { config };
    const reloaded =
      this.#snapshot && !isDeepStrictEqual(current, this.#snapshot);
    const reports = await measure('core', () =>
      checks.core(current, this.#deps.registry),
    );
    const conflicts = reports.filter(({ id }) => id === 'listener-conflict');
    if (conflicts.length) throw new ConfigError(failureText(conflicts));
    await configureWebhooks?.();
    reports.push(
      ...(await measure('features', () =>
        checks.features(current, registry, true),
      )),
    );
    const readSecrets = async (
      category: 'agent' | 'platform' | 'ingress' | 'plugin',
      id: string,
    ) => {
      try {
        return await namedCredentialStore(workspace, category, id).read();
      } catch {
        // Plugin checks report an unreadable credential store.
      }
    };
    const instanceSecrets = await Promise.all([
      config.ingress?.provider
        ? readSecrets('ingress', config.ingress.provider)
        : undefined,
      ...Object.keys(config.plugins ?? {}).map((id) =>
        readSecrets('plugin', id),
      ),
      ...config.agents.map(({ id }) => readSecrets('agent', id)),
      ...config.platforms.map(({ id }) => readSecrets('platform', id)),
    ]);
    const check = async (
      category: 'agent' | 'platform',
      entry: PluginInstanceConfig,
    ) => {
      const target = `${category}/${entry.id}`;
      const items = await measure(target, () =>
        checks.plugin(
          registry.forInstance(category, entry.kind),
          checks
            .instance(entry, category, config)
            .then((context) => ({ ...context, startup: true })),
          target,
          category,
        ),
      );
      reports.push(...items);
      return !items.some(
        (item) =>
          item.status === 'fail' &&
          (item.capabilities ?? [category]).includes(category),
      );
    };
    const failed = (
      phase: 'start' | 'stop',
      category: 'agent' | 'platform',
      id: string,
      error: unknown,
    ) => {
      const target = `${category}/${id}`;
      const cause = describeError(
        error,
        secretRedactor(
          current,
          instanceSecrets.flatMap((entry) => Object.values(entry ?? {})),
        ),
      );
      this.#deps.log({
        level: 'error',
        event: `plugin.${phase}_failed`,
        target,
        error: cause,
      });
      reports.push(attachFailedReport(phase, target, cause));
    };
    const nextAgents = new Map<string, AgentEntry>();
    const nextAdapters = new Map<string, AdapterEntry>();
    const createdAgents: AgentEntry[] = [];
    const stoppedAdapters: AdapterEntry[] = [];
    const changedAdapters = new Set<string>();
    const changedAgents = new Set<string>();
    let removalStopFailed = false;
    const ready = Promise.withResolvers<void>();

    try {
      for (const entry of config.agents) {
        if (entry.enabled === false) {
          const pending = this.#deps.store.getSetupRun(
            JSON.stringify(['login', 'agent', entry.id]),
          );
          if (pending?.status === 'pending') {
            reports.push({
              target: `agent/${entry.id}`,
              id: 'login-pending',
              title: 'Login pending',
              status: 'fail',
              detail: `Sign-in is incomplete. Run /setup login ${entry.id} to resume.`,
              localized: {
                'zh-TW': {
                  title: '等待登入',
                  hint: `請執行 /setup login ${entry.id} 繼續登入。`,
                },
              },
            });
          }
          continue;
        }
        const plugin = registry.forInstance('agent', entry.kind);
        if (plugin && !pluginEnabled(config, plugin.name)) continue;
        const old = this.#agents.get(entry.id);
        if (
          old &&
          !refreshing('agent', entry.id) &&
          isDeepStrictEqual(old.config, entry)
        ) {
          nextAgents.set(entry.id, old);
          reports.push(
            ...this.#reports.filter(
              ({ target }) => target === `agent/${entry.id}`,
            ),
          );
        } else {
          if (!(await check('agent', entry))) continue;
          let agent: AgentConnector | undefined;
          try {
            agent = await registry.agent(entry.kind)(entry, {
              ...(await checks.instance(entry, 'agent')),
              logError: this.#pluginErrorLog(`agent/${entry.id}`),
            });
            checkIdentity(entry, agent);
            if (startup && refreshing('agent', entry.id))
              await untilAborted(startup.signal, async () => agent?.start?.());
            else await agent.start?.();
            const next = { config: entry, agent };
            createdAgents.push(next);
            nextAgents.set(entry.id, next);
          } catch (error) {
            await this.#stop(() => agent?.stop?.());
            failed('start', 'agent', entry.id, error);
          }
        }
      }
      for (const entry of config.platforms.filter((entry) => {
        const plugin = registry.forInstance('platform', entry.kind);
        return (
          entry.enabled !== false &&
          (!plugin || pluginEnabled(config, plugin.name))
        );
      })) {
        const old = this.#adapters.get(entry.id);
        if (
          old &&
          !refreshing('platform', entry.id) &&
          isDeepStrictEqual(old.config, entry)
        ) {
          nextAdapters.set(entry.id, old);
          reports.push(
            ...this.#reports.filter(
              ({ target }) => target === `platform/${entry.id}`,
            ),
          );
        } else {
          if (!(await check('platform', entry))) continue;
          try {
            const context = await checks.instance(entry, 'platform');
            let mediaHost: HostedMedia | undefined;
            if (registry.requiresMediaHost(entry.kind)) {
              mediaHost = platformMediaHost(context, entry);
            }
            const adapter = await registry.platform(entry.kind)(entry, {
              ...context,
              logError: this.#pluginErrorLog(`platform/${entry.id}`),
              mediaHost,
            });
            checkIdentity(entry, adapter);
            nextAdapters.set(entry.id, {
              config: entry,
              adapter,
              mediaHost,
              state: 'stopped',
              attempt: 0,
              notices: [],
            });
          } catch (error) {
            failed('start', 'platform', entry.id, error);
          }
        }
      }
      for (const [id, entry] of this.#adapters) {
        // Rebind pending retries to the new snapshot while preserving their cooldown.
        if (
          nextAdapters.get(id) !== entry ||
          (reloaded && entry.retryAt !== undefined)
        )
          changedAdapters.add(id);
      }
      for (const [id, entry] of this.#agents) {
        if (nextAgents.get(id) !== entry) changedAgents.add(id);
      }
      for (const [id, entry] of nextAgents) {
        if (!entry.agent.describeDefaults) continue;
        let defaults: AgentDefaults | undefined;
        try {
          defaults = await entry.agent.describeDefaults();
        } catch (error) {
          this.#deps.log({
            level: 'warn',
            event: 'agent.defaults_failed',
            target: `agent/${id}`,
            error: this.#describe(error),
          });
        }
        nextAgents.set(id, { ...entry, defaults });
      }
      const backend = execBackend(reports);
      const sandboxChanged =
        this.#snapshot &&
        (Boolean(this.config.exec) !== Boolean(config.exec) ||
          this.execBackend !== backend ||
          (backend === 'podman' &&
            (this.config.locale !== config.locale ||
              this.config.exec?.idleMinutes !== config.exec?.idleMinutes ||
              !isDeepStrictEqual(
                this.config.exec?.limits,
                config.exec?.limits,
              ))) ||
          !isDeepStrictEqual(
            this.config.exec?.denyRead,
            config.exec?.denyRead,
          ) ||
          !isDeepStrictEqual(
            sandboxHomes(
              this.config,
              removal?.category === 'agent' ? removal.id : undefined,
            ),
            sandboxHomes(config),
          ) ||
          this.disabled('exec') !==
            (Boolean(config.exec && !backend) ||
              reports.some(
                (item) =>
                  item.status === 'fail' && item.capabilities?.includes('exec'),
              )));
      if (changedAdapters.size || changedAgents.size || sandboxChanged)
        this.#transition = ready.promise;
      // Stop the previous receiver before starting a replacement for the same platform identity.
      for (const id of changedAdapters) {
        const entry = this.#adapters.get(id);
        if (!entry) continue;
        this.#suspend(entry);
        const replacement = nextAdapters.get(id);
        if (replacement && replacement !== entry) {
          replacement.announced = entry.announced;
          replacement.notices.push(...entry.notices);
        }
        stoppedAdapters.push(entry);
      }
      await this.#deps.interrupt(
        sandboxChanged ? new Set(this.#adapters.keys()) : changedAdapters,
        changedAgents,
      );
      for (const id of changedAgents) {
        const old = this.#agents.get(id)!;
        const next = nextAgents.get(id)?.config;
        if (
          (removal?.category !== 'agent' || removal.id !== id) &&
          (!next ||
            !isDeepStrictEqual(
              { ...old.config, compactAt: next.compactAt },
              next,
            ))
        )
          this.#deps.store.clearAgentSessions(id);
      }
      for (const entry of stoppedAdapters) {
        try {
          await this.#stopAdapter(entry);
        } catch (error) {
          nextAdapters.delete(entry.adapter.id);
          failed('stop', 'platform', entry.adapter.id, error);
          if (
            removal?.category === 'platform' &&
            removal.id === entry.adapter.id
          )
            removalStopFailed = true;
        }
      }
    } catch (error) {
      for (const entry of createdAgents)
        await this.#stop(() => entry.agent.stop?.());
      this.#transition = undefined;
      ready.resolve();
      for (const entry of stoppedAdapters) {
        try {
          await this.#stopAdapter(entry);
          await this.#resume(entry);
        } catch (failure) {
          this.#deps.log({
            level: 'error',
            event: 'platform.restore_failed',
            adapterId: entry.adapter.id,
            error: this.#describe(failure),
          });
        }
      }
      throw error;
    }

    for (const id of changedAgents) {
      const stop = () => this.#agents.get(id)?.agent.stop?.();
      if (removal?.category === 'agent' && removal.id === id) {
        try {
          await stop();
        } catch (error) {
          removalStopFailed = true;
          this.#deps.log({
            level: 'error',
            event: 'plugin.stop_failed',
            target: `agent/${id}`,
            error: this.#describe(error),
          });
        }
      } else {
        await this.#stop(stop);
      }
    }
    this.#namedSecrets = instanceSecrets.flatMap((entry) =>
      Object.values(entry ?? {}),
    );
    this.#snapshot = current;
    this.#recordReports(reports);
    this.#adapters = nextAdapters;
    this.#agents = nextAgents;
    this.#transition = undefined;
    ready.resolve();
    await Promise.all(
      [...nextAdapters.values()].map((entry) =>
        this.#resume(
          entry,
          refreshing('platform', entry.adapter.id) ? startup : undefined,
        ),
      ),
    );
    if (removalStopFailed)
      throw new Error('Removed plugin did not stop cleanly');
  }

  #recordReports(checked: CheckReport[]) {
    // Checks of a starting configuration run before its secrets are known.
    const reports = checked.map((item) => ({
      ...item,
      ...(item.cause && { cause: this.redactSecrets(item.cause) }),
      ...(item.output && { output: this.redactSecrets(item.output) }),
    }));
    const blocked = (items: CheckReport[]) =>
      new Map(
        items.flatMap((item) =>
          item.target.startsWith('plugin/') &&
          item.startup &&
          item.status === 'fail'
            ? [[item.target, item.id] as const]
            : [],
        ),
      );
    const previous = blocked(this.#reports);
    const current = blocked(reports);
    for (const [target, check] of current) {
      if (!previous.has(target))
        this.#deps.log({
          level: 'warn',
          event: 'plugin.tools_unavailable',
          target,
          check,
        });
    }
    for (const target of previous.keys()) {
      if (
        !current.has(target) &&
        pluginEnabled(this.config, target.slice('plugin/'.length))
      )
        this.#deps.log({
          level: 'warn',
          event: 'plugin.tools_restored',
          target,
        });
    }
    const selection = reports.find(isExecSelection);
    if (
      selection &&
      !isDeepStrictEqual(selection, this.#reports.find(isExecSelection))
    )
      this.#deps.log(
        selection.backend
          ? {
              level: selection.cause ? 'warn' : 'info',
              event: 'exec.backend_selected',
              kind: selection.backend,
              ...(selection.cause && { error: selection.cause }),
            }
          : {
              level: 'error',
              event: 'exec.backend_unavailable',
              error: selection.cause,
            },
      );
    for (const item of reports) {
      if (
        item.status === 'ok' ||
        isExecSelection(item) ||
        (item.startup && item.target.startsWith('plugin/')) ||
        this.#reports.some((old) => isDeepStrictEqual(old, item))
      )
        continue;
      this.#deps.log({
        level: 'warn',
        event: 'environment.check',
        target: item.target,
        check: item.id,
        reason: item.detail,
      });
    }
    this.#reports = reports;
  }

  #resume(entry: AdapterEntry, startup?: LoginStartup) {
    if (this.#stopping || entry.state === 'active' || entry.inFlight) return;
    entry.state = 'starting';
    if (entry.failure) {
      this.#schedule(entry);
      return;
    }
    return this.#launch(entry, startup);
  }

  #launch(entry: AdapterEntry, startup?: LoginStartup) {
    const controller = new AbortController();
    entry.controller = controller;
    entry.inFlight = this.#attempt(entry, controller.signal, startup).finally(
      () => {
        entry.inFlight = undefined;
      },
    );
    return entry.inFlight;
  }

  async #attempt(
    entry: AdapterEntry,
    signal: AbortSignal,
    startup?: LoginStartup,
  ) {
    const { adapter } = entry;
    const { store, log, trace } = this.#deps;
    const attempt = ++entry.attempt;
    const attrs = { adapterId: adapter.id, attempt };
    const buffered: PlatformInboundEvent[] = [];
    const ready = Promise.withResolvers<void>();
    let activated = false;
    try {
      await trace.span('platform.start', attrs, async () => {
        const context: AdapterContext = {
          emit: async (event) => {
            signal.throwIfAborted();
            if (activated) await this.#deps.receive(adapter, event);
            else buffered.push(event);
          },
          ready: ready.promise,
          signal,
          getUser: (userId) => store.getUser({ adapterId: adapter.id, userId }),
          resolveChatId: (chatId) =>
            store.resolveChat({ adapterId: adapter.id, chatId }).chatId,
          loadCursor: (stream) => store.getCursor(adapter.id, stream),
          saveCursor: (stream, cursor) =>
            store.saveCursor(adapter.id, stream, cursor),
          recentChats: (sinceMs, limit) =>
            store.recentChats(adapter.id, sinceMs, limit),
          logInfo: (event, fields) =>
            log({ ...fields, level: 'info', event, adapterId: adapter.id }),
          logDebug: (event) =>
            log({ level: 'debug', event, adapterId: adapter.id }),
          logError: (event, error) =>
            log({
              level: 'error',
              event,
              adapterId: adapter.id,
              ...(error === undefined ? {} : { error: this.#describe(error) }),
            }),
          logWarning: (event, reason) =>
            log({
              level: 'warn',
              event,
              adapterId: adapter.id,
              ...(reason === undefined ? {} : { reason }),
            }),
        };
        const start = async () => {
          await adapter.start(context);
          signal.throwIfAborted();
          await entry.mediaHost?.start(signal, context);
          signal.throwIfAborted();
        };
        if (startup) await untilAborted(startup.signal, start);
        else await start();
      });
    } catch (error) {
      if (signal.aborted) return;
      const hint =
        error instanceof PlatformStartError ? error.options : undefined;
      const terminal = hint && 'failure' in hint ? hint.failure : undefined;
      const cooldown = hint && 'retryAfterMs' in hint ? hint.retryAfterMs : 0;
      const base = Math.min(60_000, 1_000 * 2 ** (attempt - 1));
      const nextDelayMs = terminal
        ? null
        : Math.max(
            Math.ceil(base * (0.75 + Math.random() * 0.25)),
            Number.isFinite(cooldown) ? cooldown : 0,
          );
      const now = Date.now();
      entry.failure = terminal
        ? { ...terminal, target: `platform/${adapter.id}` }
        : unavailableReport(adapter.id);
      entry.failedAt ??= now;
      entry.retryAt = nextDelayMs === null ? undefined : now + nextDelayMs;
      const detail = this.#describe(error);
      log({
        level: 'warn',
        event: 'platform.start_failed',
        ...attrs,
        nextDelayMs,
        error: detail,
      });
      trace.record(
        'platform.start_failed',
        { ...attrs, nextDelayMs, error: detail },
        0,
        'error',
      );

      if (terminal) {
        clearTimeout(entry.alert);
        entry.alert = undefined;
        entry.announced = true;
        entry.notices.push({ kind: 'environment', report: entry.failure });
        this.#deps.platformChanged(false);
      } else {
        this.#scheduleAlert(entry, entry.failedAt);
      }
      const controller = entry.controller;
      entry.controller = undefined;
      controller?.abort();
      await this.#stop(() => this.#stopPlatform(entry));
      if (
        (startup?.retry ?? true) &&
        entry.state === 'starting' &&
        !this.#stopping
      )
        this.#schedule(entry);
      return;
    }

    clearTimeout(entry.alert);
    entry.alert = undefined;
    entry.retryAt = undefined;
    entry.failure = undefined;
    entry.failedAt = undefined;
    entry.availableSince = Date.now();
    entry.state = 'active';
    void this.#setPresence(adapter, 'online', signal);
    while (buffered.length && !signal.aborted) {
      try {
        await this.#deps.receive(adapter, buffered.shift()!);
      } catch (error) {
        log({
          level: 'error',
          event: 'inbound.failed',
          adapterId: adapter.id,
          error: this.#describe(error),
        });
      }
    }
    if (signal.aborted) return;
    activated = true;
    ready.resolve();
    if (entry.announced) {
      entry.announced = false;
      entry.notices.push({ kind: 'recovered' });
    }
    entry.attempt = 0;
    this.#deps.platformChanged(true);
  }

  #schedule(entry: AdapterEntry) {
    const { retryAt, failedAt } = entry;
    if (retryAt === undefined || failedAt === undefined) return;
    this.#scheduleAlert(entry, failedAt);
    if (entry.retry) return;
    entry.retry = setTimeout(
      () => {
        entry.retry = undefined;
        if (retryAt > Date.now()) {
          this.#schedule(entry);
          return;
        }
        void this.#launch(entry).catch((error: unknown) =>
          this.#deps.log({
            level: 'error',
            event: 'platform.retry_failed',
            adapterId: entry.adapter.id,
            error: this.#describe(error),
          }),
        );
      },
      Math.min(maxTimerMs, Math.max(0, Math.ceil(retryAt - Date.now()))),
    );
    entry.retry.unref();
  }

  #scheduleAlert(entry: AdapterEntry, failedAt: number) {
    if (entry.alert || entry.announced) return;
    entry.alert = setTimeout(
      () => {
        entry.alert = undefined;
        entry.announced = true;
        entry.notices.push({ kind: 'unavailable' });
        this.#deps.platformChanged(false);
      },
      Math.max(0, failedAt + alertAfterMs - Date.now()),
    );
    entry.alert.unref();
  }

  async #setPresence(
    adapter: PlatformAdapter,
    state: 'online' | 'offline',
    active?: AbortSignal,
  ) {
    if (!adapter.capabilities.presence?.states.includes(state)) return;
    const setPresence = adapter.setPresence?.bind(adapter);
    if (!setPresence) return;
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), 1000);
    const signal = active
      ? AbortSignal.any([active, deadline.signal])
      : deadline.signal;
    const aborted = Promise.withResolvers<void>();
    const onAbort = () => aborted.reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      await Promise.race([
        Promise.resolve().then(() => {
          signal.throwIfAborted();
          return setPresence({ state }, signal);
        }),
        aborted.promise,
      ]);
    } catch (error) {
      if (!active?.aborted)
        this.#deps.log({
          level: 'warn',
          event: 'platform.presence_failed',
          adapterId: adapter.id,
          reason: state,
          error: this.#describe(error),
        });
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    }
  }

  #suspend(entry: AdapterEntry) {
    if (entry.state === 'active')
      entry.presenceStop = this.#setPresence(entry.adapter, 'offline');
    entry.state = 'stopped';
    clearTimeout(entry.alert);
    clearTimeout(entry.retry);
    entry.alert = entry.retry = undefined;
    entry.controller?.abort();
  }

  async #stopAdapter(entry: AdapterEntry) {
    await entry.inFlight;
    await entry.presenceStop;
    entry.presenceStop = undefined;
    if (entry.controller) {
      entry.controller = undefined;
      await this.#stopPlatform(entry);
    }
  }

  async #stopPlatform(entry: AdapterEntry) {
    try {
      await entry.adapter.stop();
    } finally {
      await entry.mediaHost?.stop();
    }
  }

  cancelStarts() {
    this.#stopping = true;
    for (const entry of this.#adapters.values()) {
      if (entry.state === 'starting') this.#suspend(entry);
    }
  }

  async #stop(stop: () => void | Promise<void>) {
    try {
      await stop();
    } catch (error) {
      this.#deps.log({
        level: 'error',
        event: 'plugin.stop_failed',
        error: this.#describe(error),
      });
    }
  }

  async stop() {
    this.cancelStarts();
    for (const entry of this.#adapters.values()) this.#suspend(entry);
    await this.#deps.interrupt(new Set(this.#adapters.keys()), new Set());
    for (const entry of this.#adapters.values())
      await this.#stop(() => this.#stopAdapter(entry));
    for (const entry of this.#agents.values())
      await this.#stop(() => entry.agent.stop?.());
    this.#adapters.clear();
    this.#agents.clear();
  }
}

/**
 * Reports a plugin that failed to start or stop. The redacted cause stays in
 * its own field so that only owner-only surfaces show it.
 */
function attachFailedReport(
  phase: 'start' | 'stop',
  target: string,
  cause: string,
): CheckReport {
  const start = phase === 'start';
  return {
    target,
    id: 'attach',
    title: start ? 'Plugin startup' : 'Plugin shutdown',
    status: 'fail',
    detail: `The plugin could not ${phase}. Check its configuration and try again.`,
    cause,
    localized: {
      'zh-TW': {
        title: start ? '插件啟動' : '插件停止',
        detail: `插件無法${start ? '啟動' : '停止'}。請檢查插件設定後重試。`,
        hint: '請檢查插件設定後重試。',
      },
    },
  };
}

function unavailableReport(id: string): CheckReport {
  return {
    target: `platform/${id}`,
    id: 'attach',
    title: 'Platform startup',
    status: 'fail',
    detail:
      'The platform is unavailable. Startup will be retried automatically.',
    localized: {
      'zh-TW': {
        title: '平台啟動',
        hint: '平台目前無法使用，系統會自動重試。',
      },
    },
  };
}

function checkIdentity(
  entry: { id: string; kind: string },
  plugin: { id: string; kind: string },
) {
  if (entry.id !== plugin.id || entry.kind !== plugin.kind) {
    throw new Error('Plugin instance identity differs from its configuration');
  }
}

function isExecSelection({ id, target }: CheckReport) {
  return target === 'exec' && id === 'exec-backend';
}

/** The exec backend kind that the checks selected, if any. */
function execBackend(reports: readonly CheckReport[]) {
  return reports.find(isExecSelection)?.backend;
}

function sandboxHomes(config: Config, excluded?: string) {
  return config.agents
    .filter(({ id }) => id !== excluded)
    .flatMap(({ options }) => [options?.codexHome, options?.claudeHome])
    .filter((value): value is string => typeof value === 'string')
    .sort();
}

function platformMediaHost(
  { workspace, webhookIngress }: PluginFactoryContext,
  { id, kind }: PlatformInstanceConfig,
) {
  if (!webhookIngress)
    throw new Error('Hosted media needs gateway webhook ingress.');
  return new HostedMedia({
    directory: adapterDirectory(workspace, id, 'media'),
    eventPrefix: kind,
    ingress: webhookIngress,
    path: `/media/adapter-${id}/`,
    workspace,
  });
}
