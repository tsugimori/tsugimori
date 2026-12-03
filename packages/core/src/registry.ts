import type { Config, PluginKinds } from '@tsugimori/config';
import type {
  AgentFactory,
  PlatformFactory,
  PluginDefinition,
  SandboxBackend,
  ServiceContext,
  ServiceFactory,
  ServiceLookup,
  WebhookProvider,
} from '@tsugimori/plugin-sdk';

import { resolve } from 'node:path';

export function pluginRuntimeDir(workspace: string, name: string) {
  return resolve(workspace, '..', 'runtime', name);
}

export function pluginEnabled(config: Pick<Config, 'plugins'>, name: string) {
  return config.plugins?.[name]?.enabled !== false;
}

export function contributesTools(plugin: PluginDefinition) {
  return Boolean(
    plugin.tools?.length || plugin.createTools || plugin.createTaskTools,
  );
}

export function serviceLookup(
  services: ReadonlyMap<string, ServiceFactory>,
  { chat, signal, taskId }: ServiceContext,
): ServiceLookup {
  return <T>(name: string) =>
    services.get(name)?.({ chat: { ...chat }, signal, taskId }) as
      T | undefined;
}

export class PluginRegistry implements PluginKinds {
  readonly #webhooks = new Map<
    string,
    { plugin: string; provider: WebhookProvider }
  >();
  readonly #platforms = new Map<string, PlatformFactory>();
  readonly #exec = new Map<string, SandboxBackend>();
  readonly #agents = new Map<string, AgentFactory>();
  readonly #services = new Map<
    string,
    { factory: ServiceFactory; plugin: string }
  >();
  readonly plugins: readonly PluginDefinition[];

  constructor(plugins: readonly PluginDefinition[] = []) {
    this.plugins = [...plugins];
    for (const plugin of plugins) {
      for (const [name, factory] of Object.entries(plugin.services ?? {})) {
        if (this.#services.has(name))
          throw new Error(`Duplicate plugin service: ${name}`);
        this.#services.set(name, { factory, plugin: plugin.name });
      }
      for (const provider of plugin.webhookProviders ?? []) {
        if (provider.id === 'manual' || this.#webhooks.has(provider.id))
          throw new Error(`Duplicate webhook provider: ${provider.id}`);
        this.#webhooks.set(provider.id, { plugin: plugin.name, provider });
      }
      for (const backend of plugin.execBackends ?? []) {
        if (this.#exec.has(backend.id))
          throw new Error(`Duplicate execution backend: ${backend.id}`);
        this.#exec.set(backend.id, backend);
      }
      for (const [kind, factory] of Object.entries(plugin.adapters ?? {})) {
        if (this.#platforms.has(kind))
          throw new Error(`Duplicate platform kind: ${kind}`);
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

  enabled(config: Pick<Config, 'plugins'>) {
    return this.plugins.filter(({ name }) => pluginEnabled(config, name));
  }

  services(config: Config, builtins: PluginDefinition['services']) {
    const services = new Map(Object.entries(builtins ?? {}));
    for (const [name, { factory, plugin }] of this.#services) {
      if (pluginEnabled(config, plugin)) services.set(name, factory);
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

  forFeature(category: 'exec' | 'preview', id: string) {
    return this.plugins.find((plugin) =>
      category === 'exec'
        ? plugin.execBackends?.some((backend) => backend.id === id)
        : plugin.name === id,
    );
  }

  webhookProvider(id: string, config: Pick<Config, 'plugins'> = {}) {
    const entry = this.#webhooks.get(id);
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
