import type { Config, WorkspaceConfig } from '@tsugimori/config';
import type {
  CheckContext,
  CheckItem,
  HostProgram,
  PluginDefinition,
  PluginInstanceConfig,
  SetupDependencies,
  WebhookIngress,
} from '@tsugimori/plugin-sdk';

import { webhookListen } from '@tsugimori/config';
import {
  defaultIngressListen,
  namedCredentialStore,
} from '@tsugimori/plugin-sdk';
import { constants } from 'node:fs';
import { access, lstat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

import type { Logger } from './hooks.ts';
import type { PluginRegistry } from './registry.ts';

import { runCommand } from './commands.ts';
import { describeError } from './errors.ts';
import { coreHostPrograms, hostProgramReports } from './host-programs.ts';
import {
  contributesToolsOrServices,
  pluginEnabled,
  pluginRuntimeDir,
} from './registry.ts';
import { SandboxPackages } from './sandbox-packages.ts';
import { systemMessages } from './system-messages.ts';
import { Webhooks } from './webhooks.ts';

export interface CheckReport extends Omit<CheckItem, 'error'> {
  /** The exec backend kind that the `exec-backend` check selected. */
  backend?: string;
  /**
   * Full redacted error behind a failure. Only owner-only surfaces show it;
   * chat text shows its first line.
   */
  cause?: string;
  /** The declaration behind a missing host program, for its install command. */
  hostProgram?: HostProgram;
  target: string;
}

export class EnvironmentChecks {
  readonly #workspace: string;
  readonly #deps: SetupDependencies;
  readonly #webhooks?: WebhookIngress;
  readonly #sandboxPackages: SandboxPackages;
  readonly #redact: (text: string) => string;
  readonly #log?: Logger;

  /**
   * `redact` removes configured secrets from the causes that reports record
   * and from errors that plugin checks log through `log`.
   */
  constructor(
    deps: SetupDependencies,
    workspace: string,
    webhooks?: WebhookIngress,
    sandboxPackages = new SandboxPackages(workspace),
    redact: (text: string) => string = (text) => text,
    log?: Logger,
  ) {
    this.#log = log;
    this.#workspace = workspace;
    this.#deps = deps;
    this.#webhooks = webhooks;
    this.#sandboxPackages = sandboxPackages;
    this.#redact = redact;
  }

  context(
    entry: PluginInstanceConfig,
    config?: Config,
    pluginName = entry.kind,
  ): CheckContext {
    return {
      entry,
      workspace: this.#workspace,
      credential: (name) => process.env[name],
      platform: this.#deps.platform ?? process.platform,
      arch: this.#deps.arch ?? process.arch,
      fetch: this.#deps.fetch ?? globalThis.fetch,
      runCommand: this.#deps.runCommand ?? runCommand,
      runtimeDir: pluginRuntimeDir(this.#workspace, pluginName),
      webhookIngress: this.#webhooks,
      ingress: config?.ingress,
      ...(config && { timezone: config.timezone }),
    };
  }

  async instance(
    entry: PluginInstanceConfig,
    category: 'agent' | 'platform' | 'ingress' | 'plugin',
    config?: Config,
    id = entry.id,
    pluginName = entry.kind,
  ): Promise<CheckContext> {
    const ctx = this.context(entry, config, pluginName);
    const saved = await namedCredentialStore(
      this.#workspace,
      category,
      id,
    ).read();
    const log = this.#log;
    return {
      ...ctx,
      credential: (name) =>
        saved && Object.hasOwn(saved, name)
          ? saved[name]
          : ctx.credential(name),
      ...(log && {
        logError: (event: string, error: unknown) =>
          log({
            level: 'error',
            event,
            target: `${category}/${id}`,
            error: describeError(error, this.#redact),
          }),
      }),
    };
  }

  async core(
    snapshot: WorkspaceConfig,
    registry: Pick<PluginRegistry, 'requiresWebhook'>,
  ): Promise<CheckReport[]> {
    const major = Number(process.versions.node.split('.')[0]);
    const ctx = this.context({ id: 'core', kind: 'core' });
    const location = resolve(this.#workspace, snapshot.config.storage.path);
    const [database, git] = await Promise.all([
      databaseWritable(location),
      commandWorks(ctx, ['git', '--version']),
    ]);
    const checks = [
      {
        id: 'node',
        title: 'Node.js',
        status: major >= 24 ? 'ok' : 'fail',
        detail: 'Node.js ' + process.versions.node,
        fix: major >= 24 ? undefined : { hint: 'Install Node.js 24 or newer.' },
        localized: {
          'zh-TW': { title: 'Node.js', hint: '請安裝 Node.js 24 或更新版本。' },
        },
      },
      {
        id: 'database',
        title: 'SQLite database path',
        status: database ? 'ok' : 'fail',
        detail: database
          ? location
          : `Cannot write SQLite data at ${location}.`,
        fix: database
          ? undefined
          : { hint: 'Choose a writable database path in tsugimori.json.' },
        localized: {
          'zh-TW': {
            title: 'SQLite 資料庫路徑',
            hint: '請在 tsugimori.json 設定可寫入的資料庫路徑。',
          },
        },
      },
      {
        id: 'git',
        title: 'Git',
        status: git ? 'ok' : 'fail',
        detail: git
          ? 'Git is available.'
          : 'Git is unavailable. Workspace version recording is disabled.',
        fix: git
          ? undefined
          : { hint: 'Run tsugimori setup to see the install command.' },
        localized: {
          'zh-TW': {
            title: 'Git',
            hint: '請執行 tsugimori setup 查看安裝指令。',
          },
        },
        capabilities: ['workspace.record'],
      },
    ].map((item): CheckReport => ({
      ...item,
      status: item.status as CheckItem['status'],
      target: 'core',
    }));
    return [
      ...checks,
      ...(await hostProgramReports(
        coreHostPrograms,
        'core',
        checks,
        this.#deps.findProgram,
      )),
      ...listenerConflicts(snapshot.config, registry),
    ];
  }

  async plugin(
    plugin: PluginDefinition | undefined,
    ctx: CheckContext | Promise<CheckContext>,
    target: string,
    capability: string,
  ): Promise<CheckReport[]> {
    try {
      const context = await ctx;
      const reports: CheckReport[] = (
        (await plugin?.checks?.({
          ...context,
          runtimeDir: pluginRuntimeDir(this.#workspace, plugin.name),
        })) ?? []
      ).map(({ error, output, ...item }) => ({
        ...item,
        ...(error !== undefined && {
          cause: describeError(error, this.#redact),
        }),
        ...(output && { output: describeError(output, this.#redact) }),
        target,
      }));
      return [
        ...reports,
        ...(await hostProgramReports(
          plugin?.hostPrograms ?? [],
          target,
          reports,
          this.#deps.findProgram,
        )),
      ];
    } catch (error) {
      return [
        {
          target,
          id: 'check-error',
          status: 'fail',
          title: 'Plugin checks',
          detail: 'The plugin could not complete its checks.',
          cause: describeError(error, this.#redact),
          fix: { hint: 'Check the plugin configuration and try again.' },
          localized: {
            'zh-TW': { title: '插件檢查', hint: '請檢查插件設定後重試。' },
          },
          capabilities: [capability],
          ...(target.startsWith('plugin/') &&
            plugin &&
            contributesToolsOrServices(plugin) && { startup: true }),
        },
      ];
    }
  }

  async updateAtStartup(
    snapshot: WorkspaceConfig,
    registry: PluginRegistry,
    signal: AbortSignal,
    warn: (kind: string, error: unknown) => void,
  ): Promise<string[]> {
    /** Plugins whose installer finished, so their checks may pass now. */
    const updated: string[] = [];
    await Promise.all(
      registry.workspacePlugins.map(async (plugin) => {
        const options = snapshot.config.plugins?.[plugin.name];
        if (
          !options ||
          options.enabled === false ||
          !plugin.updateOnStartup ||
          !plugin.install
        )
          return;
        try {
          await plugin.install(
            this.context({ id: plugin.name, kind: plugin.name, options }),
            { upgrade: true, signal },
          );
          updated.push(plugin.name);
        } catch (error) {
          if (!signal.aborted) warn(plugin.name, error);
        }
      }),
    );
    return updated;
  }

  features(
    snapshot: WorkspaceConfig,
    registry: PluginRegistry,
    startup = false,
  ) {
    const { config } = snapshot;
    const checks: Promise<CheckReport[]>[] = [];
    if (config.exec) checks.push(this.#execBackend(config, registry));
    for (const plugin of registry.enabled(config)) {
      const options = config.plugins?.[plugin.name];
      if (
        (!plugin.checks && !plugin.hostPrograms?.length) ||
        (!contributesToolsOrServices(plugin) &&
          (!plugin.workspaceSetup || !options))
      )
        continue;
      checks.push(
        this.plugin(
          plugin,
          this.instance(
            { id: plugin.name, kind: plugin.name, options: options ?? {} },
            'plugin',
            config,
          ).then((context) => ({ ...context, startup })),
          `plugin/${plugin.name}`,
          plugin.name,
        ),
      );
    }
    return Promise.all(checks).then((items) => items.flat());
  }

  /**
   * Checks every backend in `exec.kind` and selects the first one whose
   * checks pass. The `exec-backend` report names the selection in `backend`.
   * Reports of backends listed before it become warnings so they do not
   * disable execution, and reports of later backends are dropped. Without a
   * usable backend every report keeps its failure and `exec-backend` fails
   * with each backend's error.
   */
  async #execBackend(
    config: Config,
    registry: PluginRegistry,
  ): Promise<CheckReport[]> {
    const kinds = config.exec?.kind ?? [];
    const results = await Promise.all(
      kinds.map(async (kind) => {
        const target = `exec/${kind}`;
        const sandbox = registry.forFeature('exec', kind);
        const reports =
          sandbox && pluginEnabled(config, sandbox.name)
            ? await this.plugin(
                sandbox,
                {
                  ...this.context({ id: kind, kind }),
                  buildSandboxBase: (backend) =>
                    this.#sandboxPackages.buildBase(
                      backend,
                      AbortSignal.timeout(15 * 60_000),
                    ),
                },
                target,
                'exec',
              )
            : [
                {
                  target,
                  id: 'exec-plugin',
                  status: 'fail' as const,
                  title: 'Sandbox plugin',
                  detail: sandbox
                    ? `The ${sandbox.name} plugin is turned off.`
                    : `No installed plugin provides the ${kind} backend.`,
                  localized: {
                    'zh-TW': {
                      title: '沙箱插件',
                      detail: sandbox
                        ? `${sandbox.name} 插件已關閉。`
                        : `沒有已安裝的插件提供 ${kind} 後端。`,
                    },
                  },
                  capabilities: ['exec'],
                },
              ];
        // A missing host program is reported, not a reason to skip the backend.
        const failures = reports.filter(
          ({ hostProgram, status }) => status === 'fail' && !hostProgram,
        );
        return {
          kind,
          reports,
          summary: failures.length
            ? failures.map(({ detail }) => detail).join(' ')
            : undefined,
          error: failures.length
            ? failures
                .map(({ cause, detail }) =>
                  cause ? `${detail}\n${cause}` : detail,
                )
                .join('\n')
            : undefined,
        };
      }),
    );
    const selected = results.findIndex(({ error }) => error === undefined);
    const title = 'Sandbox backend';
    const zhTitle = '沙箱後端';
    if (selected === -1) {
      const summaries = results.map(
        ({ kind, summary }) => `${kind}: ${summary}`,
      );
      const errors = results.map(({ error, kind }) => `${kind}: ${error}`);
      return [
        ...results.flatMap(({ reports }) => reports),
        {
          target: 'exec',
          id: 'exec-backend',
          status: 'fail',
          title,
          detail: `No sandbox backend is usable. ${summaries.join(' ')}`,
          cause: errors.join('\n'),
          fix: { hint: 'Fix one of the backends above, or change exec.kind.' },
          localized: {
            'zh-TW': {
              title: zhTitle,
              detail: `沒有可用的沙箱後端。${summaries.join(' ')}`,
              hint: '請修正上列其中一個後端，或修改 exec.kind。',
            },
          },
          capabilities: ['exec'],
        },
      ];
    }
    const { kind, reports } = results[selected]!;
    const skipped = results.slice(0, selected);
    const summaries = skipped.map(({ kind, summary }) => `${kind}: ${summary}`);
    const errors = skipped.map(({ error, kind }) => `${kind}: ${error}`);
    return [
      ...skipped.flatMap(({ reports }) =>
        // A skipped backend's failures must not turn execution off.
        reports.map((item) =>
          item.status === 'fail'
            ? { ...item, status: 'warn' as const, capabilities: undefined }
            : item,
        ),
      ),
      ...reports,
      {
        target: 'exec',
        id: 'exec-backend',
        status: skipped.length ? 'warn' : 'ok',
        title,
        detail: skipped.length
          ? `Using ${kind}. Skipped unusable backends: ${summaries.join(' ')}`
          : `Using ${kind}.`,
        ...(skipped.length && { cause: errors.join('\n') }),
        localized: {
          'zh-TW': {
            title: zhTitle,
            detail: skipped.length
              ? `使用 ${kind}。已略過無法使用的後端：${summaries.join(' ')}`
              : `使用 ${kind}。`,
          },
        },
        backend: kind,
      },
    ];
  }

  async all(snapshot: WorkspaceConfig, registry: PluginRegistry) {
    const items = await this.core(snapshot, registry);
    items.push(...(await this.features(snapshot, registry)));
    const live =
      this.#webhooks instanceof Webhooks ? this.#webhooks : undefined;
    const ingress =
      live ??
      new Webhooks({ ...this.#deps, registry, workspace: this.#workspace });
    if (!live) await ingress.inspect(snapshot);
    const status = this.#webhooks?.status() ?? ingress.status();
    items.push(
      ...(await ingress.ingressChecks()).map((item) => ({
        ...item,
        target: 'ingress',
      })),
    );
    for (const [category, entries] of [
      ['agent', snapshot.config.agents],
      ['platform', snapshot.config.platforms],
    ] as const) {
      for (const entry of entries) {
        const plugin = registry.forInstance(category, entry.kind);
        if (
          entry.enabled !== false &&
          (!plugin || pluginEnabled(snapshot.config, plugin.name))
        )
          items.push(
            ...(await this.plugin(
              plugin,
              this.instance(entry, category, snapshot.config).then(
                (context) => ({
                  ...context,
                  webhookIngress: {
                    status: () => status,
                    onStatus: ingress.onStatus.bind(ingress),
                    register: ingress.register.bind(ingress),
                    registerUpgrade: ingress.registerUpgrade.bind(ingress),
                    url: ingress.url.bind(ingress),
                  },
                }),
              ),
              `${category}/${entry.id}`,
              category,
            )),
          );
      }
    }
    return items;
  }
}

export function listenerConflicts(
  config: Config,
  registry: Pick<PluginRegistry, 'requiresWebhook'>,
): CheckReport[] {
  const listeners = new Map<string, { name: string; service: string }[]>();
  function add(name: string, value: unknown, service = name) {
    if (typeof value !== 'string') return;
    const split = value.lastIndexOf(':');
    const port = Number(value.slice(split + 1));
    if (port < 1 || port > 65535) return;
    const address = `${value.slice(0, split)}:${port}`;
    const entries = listeners.get(address) ?? [];
    entries.push({ name, service });
    listeners.set(address, entries);
  }

  if (config.web?.enabled !== false) add('web.listen', config.web?.listen);
  if (config.ingress?.provider) {
    add('ingress.listen', config.ingress.listen ?? defaultIngressListen);
    if (
      config.ingress.endpoints?.webhooks?.hostname ||
      config.platforms.some(
        (entry) =>
          entry.enabled !== false && registry.requiresWebhook(entry.kind),
      )
    )
      add('ingress.webhookListen', webhookListen(config));
  }

  return [...listeners]
    .filter(
      ([, entries]) => new Set(entries.map(({ service }) => service)).size > 1,
    )
    .map(([address, entries]) => {
      const names = entries.map(({ name }) => name);
      const detail = `${names.join('、')} 皆設定為 ${address}。請在 tsugimori.json 中為每個監聽服務設定不同的位址。`;
      return {
        target: 'core',
        id: 'listener-conflict',
        title: 'Listener addresses',
        status: 'fail',
        detail: `${address} is configured for ${names.join(', ')}. Assign each listener a unique address in tsugimori.json.`,
        localized: {
          'zh-TW': { title: '監聽位址', detail, hint: detail },
        },
      };
    });
}

async function databaseWritable(path: string) {
  let current = path;
  for (;;) {
    try {
      const stat = await lstat(current);
      if (current === path && !stat.isFile()) return false;
      if (current !== path && !stat.isDirectory()) return false;
      if (current === path) {
        await access(current, constants.W_OK | constants.R_OK);
        current = dirname(current);
        continue;
      }
      await access(current, constants.W_OK | constants.X_OK);
      return true;
    } catch (error) {
      if (!(
        error instanceof Error &&
        'code' in error &&
        error.code === 'ENOENT'
      ))
        return false;
      const parent = dirname(current);
      if (parent === current) return false;
      current = parent;
    }
  }
}

async function commandWorks(ctx: CheckContext, command: [string, ...string[]]) {
  try {
    return (await ctx.runCommand(command)).exitCode === 0;
  } catch {
    return false;
  }
}

/**
 * Formats failed checks. Pass `withCause` only for text that reaches the
 * owner alone, because a cause can name internal hosts and paths.
 */
export function failureText(
  items: readonly CheckReport[],
  locale?: Config['locale'],
  { withCause = false } = {},
) {
  const separator = locale === 'zh-TW' ? '：' : ': ';
  return items
    .filter((item) => item.status === 'fail')
    .map(({ target, title, detail, fix, localized, cause }) => {
      const translation = locale === 'zh-TW' ? localized?.[locale] : undefined;
      // A translated check never falls back to its English hint.
      const hint = translation
        ? (translation.hint ??
          fix?.command?.join(' ') ??
          translation.detail ??
          detail)
        : ((locale && (fix?.hint || fix?.command?.join(' '))) ?? detail);
      const text = `${target} · ${translation?.title ?? title}${separator}${hint}`;
      return (
        withCause && cause
          ? systemMessages(locale ?? 'en').withCause(text, firstLine(cause))
          : text
      ).replace(/[\r\n\u2028\u2029]+/g, ' ');
    })
    .join('\n');
}

/** Returns the first line of a multi-line error, such as one with a stack. */
export function firstLine(text: string) {
  return text.split(/[\r\n\u2028\u2029]/u, 1)[0]!;
}
