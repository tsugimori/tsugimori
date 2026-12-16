import type { Config, SandboxNetworkMode } from '@tsugimori/config';
import type {
  Hook,
  HookEvents,
  HookName,
  PluginDefinition,
  WorkspaceServiceLookup,
} from '@tsugimori/plugin-sdk';
import type { Tracer } from '@tsugimori/trace';

import { untilAborted } from '@tsugimori/plugin-sdk';

import type { PluginRegistry } from './registry.ts';

import { describeError } from './errors.ts';
import { pluginRuntimeDir } from './registry.ts';

type LifecycleHook = 'config.applied' | 'gateway.started' | 'gateway.stopping';
const lifecycleTimeoutMs = 5_000;

export type Logger = (entry: {
  adapterId?: string;
  approvalId?: string;
  approverId?: string;
  attempt?: number;
  /** Details a setup step or check records, without secrets. */
  attrs?: Readonly<Record<string, boolean | null | number | string>>;
  bytes?: number;
  /** The platform of an approval card when it differs from `adapterId`. */
  cardAdapterId?: string;
  category?: string;
  chatId?: string;
  check?: string;
  /** The argv of a sandbox command, redacted. */
  cmd?: readonly string[];
  code?: number | null;
  /** Row counts per table, such as the records `/forgot` deleted. */
  counts?: Record<string, number>;
  deliveredParts?: number;
  durationMs?: number;
  endpoint?: string;
  error?: string;
  event: string;
  jobId?: string;
  kind?: string;
  level: 'debug' | 'error' | 'info' | 'warn';
  match?: string;
  mediaCount?: number;
  /** Queued media handles, such as media that could not be sent. */
  mediaIds?: readonly string[];
  method?: string;
  migratedToChatId?: string;
  mode?: SandboxNetworkMode;
  model?: string | null;
  nextDelayMs?: number | null;
  original?: boolean;
  outcome?: string;
  /** Packages a sandbox request installs. */
  packages?: { apt: readonly string[]; pip: readonly string[] };
  preview?: boolean;
  profile?: string;
  provider?: string;
  pushMode?: 'ask' | 'never';
  reason?: string;
  reasonCode?: string;
  retryAfterMs?: number;
  route?: string;
  runnerId?: string;
  scheduleId?: string;
  scope?: string;
  site?: string;
  /** Stack frames of `error`, without its message. */
  stack?: string;
  step?: string;
  target?: string;
  taskId?: string;
  tasks?: number;
  textLength?: number;
  userId?: string;
  verdict?: 'approve' | 'escalate';
}) => void;

export const logToStderr: Logger = (entry) =>
  console.error(JSON.stringify(entry));

export class HookRunner {
  readonly #registry: PluginRegistry;
  readonly #trace: Tracer;
  readonly #log: Logger;
  readonly #options: () => NonNullable<Config['plugins']>;
  readonly #workspace: string;
  readonly #getService: WorkspaceServiceLookup;
  readonly #redact: (text: string) => string;
  readonly #background = new Set<Promise<void>>();
  readonly #shutdown = new AbortController();

  constructor({
    registry,
    trace,
    log,
    options,
    workspace,
    getService,
    redact,
  }: {
    getService: WorkspaceServiceLookup;
    log: Logger;
    options(): NonNullable<Config['plugins']>;
    redact(text: string): string;
    registry: PluginRegistry;
    trace: Tracer;
    workspace: string;
  }) {
    this.#registry = registry;
    this.#trace = trace;
    this.#log = log;
    this.#options = options;
    this.#workspace = workspace;
    this.#getService = getService;
    this.#redact = redact;
  }

  #run<N extends HookName>(
    name: N,
    plugin: PluginDefinition,
    hook: Hook<N>,
    event: HookEvents[N],
    timeoutMs?: number,
  ) {
    return this.#trace
      .span('hook.run', { hook: name, plugin: plugin.name }, async () => {
        if (timeoutMs === undefined) {
          const { signal } = this.#shutdown;
          await untilAborted(signal, async () => hook.run(event, signal));
          return;
        }
        const timeout = new AbortController();
        const expired = new Error('Hook timed out');
        const deadline = performance.now() + timeoutMs;
        const timer = setTimeout(() => timeout.abort(expired), timeoutMs);
        try {
          await untilAborted(timeout.signal, async () =>
            hook.run(event, timeout.signal),
          );
          if (performance.now() > deadline) throw expired;
        } finally {
          clearTimeout(timer);
          timeout.abort();
        }
      })
      .catch((error: unknown) => {
        if (timeoutMs !== undefined || !this.#shutdown.signal.aborted)
          this.#log({
            level: 'error',
            event: 'hook.failed',
            kind: plugin.name,
            step: name,
            error: describeError(error, this.#redact),
          });
      });
  }

  async emit<N extends Exclude<HookName, LifecycleHook>>(
    name: N,
    event: HookEvents[N],
  ) {
    if (this.#shutdown.signal.aborted) return;
    for (const plugin of this.#registry.enabled({ plugins: this.#options() })) {
      const hook = plugin.hooks?.[name];
      if (!hook) continue;
      if (hook.mode === 'sync') {
        await this.#run(name, plugin, hook, event, hook.timeoutMs);
      } else {
        const pending = new Promise<void>((resolve, reject) => {
          setImmediate(() => {
            void this.#run(name, plugin, hook, event).then(resolve, reject);
          });
        });
        this.#background.add(pending);
        void pending.finally(() => this.#background.delete(pending));
      }
    }
  }

  async lifecycle(
    name: LifecycleHook,
    options = this.#options(),
    include: (plugin: string) => boolean = () => true,
  ) {
    await Promise.all(
      this.#registry.enabled({ plugins: options }).map(async (plugin) => {
        const hook = plugin.hooks?.[name];
        if (!hook || !include(plugin.name)) return;
        const timeout =
          hook.mode === 'sync' ? hook.timeoutMs : lifecycleTimeoutMs;
        await this.#run(
          name,
          plugin,
          hook,
          {
            getService: this.#getService,
            logError: (event, error) =>
              this.#log({
                event,
                error: describeError(error, this.#redact),
                kind: plugin.name,
                level: 'error',
              }),
            warn: (event, reason) =>
              this.#log({
                event,
                reason,
                kind: plugin.name,
                level: 'warn',
              }),
            options: options[plugin.name] ?? {},
            workspace: this.#workspace,
            runtimeDir: pluginRuntimeDir(this.#workspace, plugin.name),
          },
          name === 'gateway.stopping'
            ? Math.min(timeout, lifecycleTimeoutMs)
            : timeout,
        );
      }),
    );
  }

  async stop() {
    this.#shutdown.abort();
    await Promise.all(this.#background);
  }
}
