import type { Config, PluginKinds } from '@tsugimori/config';
import type {
  AgentFactory,
  IngressProvider,
  PlatformFactory,
  PluginDefinition,
  SandboxBackend,
  ServiceContext,
  ServiceFactory,
  ServiceLookup,
  WorkspaceServiceLookup,
  WorkspaceServices,
} from '@tsugimori/plugin-sdk';

import {
  compileMentionSyntax,
  installationRuntimeDirectory,
} from '@tsugimori/plugin-sdk';
import { join } from 'node:path';

export function pluginRuntimeDir(workspace: string, name: string) {
  return join(installationRuntimeDirectory(workspace), name);
}

export function pluginEnabled(config: Pick<Config, 'plugins'>, name: string) {
  return config.plugins?.[name]?.enabled !== false;
}

export function contributesToolsOrServices(plugin: PluginDefinition) {
  return Boolean(
    plugin.tools?.length ||
    plugin.createTools ||
    plugin.createTaskTools ||
    plugin.services ||
    plugin.workspaceServices,
  );
}

export function serviceLookup(
  services: ReadonlyMap<string, ServiceFactory>,
  { chat, signal, taskId, checkAuthority }: ServiceContext,
): ServiceLookup {
  return <T>(name: string) =>
    services.get(name)?.({
      chat: { ...chat },
      signal,
      taskId,
      checkAuthority,
    }) as T | undefined;
}

/** Reject a platform whose declared patterns would fail or misbehave when used. */
function checkPlatformDeclarations(
  plugin: string,
  kind: string,
  { mentionSyntax, userIdPattern }: PlatformFactory,
) {
  if (mentionSyntax)
    try {
      compileMentionSyntax(mentionSyntax);
    } catch (error) {
      throw new Error(
        `Plugin ${plugin} declares an invalid mention syntax for platform ${kind}: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  if (userIdPattern && (userIdPattern.global || userIdPattern.sticky))
    throw new Error(
      `Plugin ${plugin} declares userIdPattern for platform ${kind} with the g or y flag, which makes matching depend on earlier calls`,
    );
}

export class PluginRegistry implements PluginKinds {
  readonly #ingress = new Map<
    string,
    { plugin: string; provider: IngressProvider }
  >();
  readonly #platforms = new Map<string, PlatformFactory>();
  readonly #exec = new Map<string, SandboxBackend>();
  readonly #agents = new Map<string, AgentFactory>();
  readonly #services = new Map<
    string,
    { factory: ServiceFactory; plugin: PluginDefinition }
  >();
  readonly plugins: readonly PluginDefinition[];

  constructor(plugins: readonly PluginDefinition[] = []) {
    this.plugins = [...plugins];
    for (const plugin of plugins) {
      for (const [name, factory] of Object.entries({
        ...plugin.services,
        ...plugin.workspaceServices,
      })) {
        if (this.#services.has(name))
          throw new Error(`Duplicate plugin service: ${name}`);
        this.#services.set(name, { factory, plugin });
      }
      for (const provider of plugin.ingressProviders ?? []) {
        if (this.#ingress.has(provider.id))
          throw new Error(`Duplicate ingress provider: ${provider.id}`);
        this.#ingress.set(provider.id, { plugin: plugin.name, provider });
      }
      for (const backend of plugin.execBackends ?? []) {
        if (this.#exec.has(backend.id))
          throw new Error(`Duplicate execution backend: ${backend.id}`);
        this.#exec.set(backend.id, backend);
      }
      for (const [kind, factory] of Object.entries(plugin.adapters ?? {})) {
        if (this.#platforms.has(kind))
          throw new Error(`Duplicate platform kind: ${kind}`);
        checkPlatformDeclarations(plugin.name, kind, factory);
        this.#platforms.set(kind, factory);
      }
      for (const [kind, factory] of Object.entries(plugin.agents ?? {})) {
        if (this.#agents.has(kind))
          throw new Error(`Duplicate agent kind: ${kind}`);
        this.#agents.set(kind, factory);
      }
    }
  }

  get workspacePlugins() {
    return this.plugins.filter(
      (
        plugin,
      ): plugin is PluginDefinition & { workspaceSetup: { label: string } } =>
        plugin.workspaceSetup !== undefined,
    );
  }

  get pluginConfigSchemas() {
    return new Map(
      this.plugins.map(({ configSchema, name }) => [
        name,
        configSchema ?? true,
      ]),
    );
  }

  get pluginConfigValidators() {
    return new Map(
      this.plugins.flatMap(({ name, validateConfig }) =>
        validateConfig ? [[name, validateConfig] as const] : [],
      ),
    );
  }

  enabled(config: Pick<Config, 'plugins'>) {
    return this.plugins.filter((plugin) => this.isEnabled(config, plugin));
  }

  isEnabled(config: Pick<Config, 'plugins'>, plugin: PluginDefinition) {
    return (
      (!plugin.requiresConfig ||
        Object.hasOwn(config.plugins ?? {}, plugin.name)) &&
      pluginEnabled(config, plugin.name)
    );
  }

  workspaceService<K extends keyof WorkspaceServices>(
    name: K,
    config: Config,
  ): WorkspaceServices[K] | undefined {
    const plugin = this.#services.get(name)?.plugin;
    if (plugin && this.isEnabled(config, plugin))
      return plugin.workspaceServices?.[name]?.();
  }

  services(
    config: Config,
    webAllowed: boolean,
    available: (plugin: string) => boolean,
    workspace: WorkspaceServiceLookup,
  ) {
    const services = new Map<string, ServiceFactory>();
    if (webAllowed) services.set('web.routes', () => workspace('web.routes'));
    for (const [name, { factory, plugin }] of this.#services) {
      if (
        this.isEnabled(config, plugin) &&
        available(plugin.name) &&
        (webAllowed || !plugin.webReaderServices?.includes(name)) &&
        (plugin.serviceAvailable?.(name) ?? true)
      )
        services.set(name, factory);
    }
    return services;
  }

  forInstance(category: 'agent' | 'platform', kind: string) {
    return this.plugins.find((plugin) =>
      Object.hasOwn(
        (category === 'agent' ? plugin.agents : plugin.adapters) ?? {},
        kind,
      ),
    );
  }

  forFeature(_category: 'exec', id: string) {
    return this.plugins.find((plugin) =>
      plugin.execBackends?.some((backend) => backend.id === id),
    );
  }

  ingressProviders(config: Pick<Config, 'plugins'> = {}) {
    return [...this.#ingress.values()]
      .filter(({ plugin }) => pluginEnabled(config, plugin))
      .map(({ provider }) => provider.id);
  }

  ingressProvider(id: string, config: Pick<Config, 'plugins'> = {}) {
    const entry = this.#ingress.get(id);
    if (entry && pluginEnabled(config, entry.plugin)) return entry.provider;
  }

  requiresWebhook(kind: string) {
    return (
      this.requiresMediaHost(kind) ||
      this.#platforms.get(kind)?.requires?.includes('webhook') === true
    );
  }

  requiresMediaHost(kind: string) {
    return this.#platforms.get(kind)?.requires?.includes('media-host') === true;
  }

  execution(id: string) {
    return this.#exec.get(id);
  }

  get platformKinds(): ReadonlySet<string> {
    return new Set(this.#platforms.keys());
  }

  platformLabel(kind: string) {
    return this.#platforms.get(kind)?.label;
  }

  /** User ID rules a platform declares, or undefined for an unregistered kind. */
  platformUsers(
    kind: string,
  ): Pick<PlatformFactory, 'serviceUserIds' | 'userIdPattern'> | undefined {
    const factory = this.#platforms.get(kind);
    if (!factory) return;
    const { serviceUserIds, userIdPattern } = factory;
    return { serviceUserIds, userIdPattern };
  }

  /** Mention link syntax a platform declares, or undefined when it has none. */
  mentionSyntax(kind: string) {
    return this.#platforms.get(kind)?.mentionSyntax;
  }

  supportsRichMessages(kind: string) {
    return this.#platforms.get(kind)?.richMessages === true;
  }

  get agentKinds(): ReadonlySet<string> {
    return new Set(this.#agents.keys());
  }

  agentImplementation(kind: string) {
    return this.#agents.get(kind)?.implementation;
  }

  platform(kind: string) {
    const factory = this.#platforms.get(kind);
    if (!factory) throw new Error(`Unregistered platform kind: ${kind}`);
    return factory;
  }

  agent(kind: string) {
    const factory = this.#agents.get(kind);
    if (!factory) throw new Error(`Unregistered agent kind: ${kind}`);
    return factory;
  }
}
