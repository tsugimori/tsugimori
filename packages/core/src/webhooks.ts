import type { Config, WorkspaceConfig } from '@tsugimori/config';
import type {
  CheckItem,
  IngressConfig,
  IngressProviderContext,
  SetupDependencies,
  WebhookIngress,
  WebhookStatus,
} from '@tsugimori/plugin-sdk';
import type { Tracer } from '@tsugimori/trace';

import { webhookListen } from '@tsugimori/config';
import { Publications } from '@tsugimori/ingress';
import {
  defaultIngressListen,
  namedCredentialStore,
  parseWebhookListen,
  SetupError,
} from '@tsugimori/plugin-sdk';
import { isDeepStrictEqual } from 'node:util';

import type { Logger } from './hooks.ts';
import type { PluginRegistry } from './registry.ts';

import { runCommand } from './commands.ts';
import { describeError } from './errors.ts';
import { systemMessages } from './system-messages.ts';
import { WebhookListener } from './webhook-listener.ts';

const unavailable: WebhookStatus = { state: 'unconfigured' };

interface Dependencies extends SetupDependencies {
  log?: Logger;
  now?: () => number;
  onStatus?(): void;
  /** Removes configured secrets from logged errors. */
  redact?(text: string): string;
  registry: PluginRegistry;
  timeout?: () => AbortSignal;
  trace?: Tracer;
  workspace: string;
}

interface SetupVerification {
  activateCredentials?(): Promise<(() => Promise<void>) | undefined>;
  save(config: IngressConfig): Promise<void>;
  webhookOnly?: boolean;
}

export class Webhooks implements WebhookIngress {
  readonly publications: Publications;
  readonly #deps: Dependencies;
  readonly #listener: WebhookListener;
  readonly #stop = new AbortController();
  #status: WebhookStatus = unavailable;
  readonly #listeners = new Set<() => void>();
  #lastState?: WebhookStatus['state'];
  #snapshot?: WorkspaceConfig;
  #providerChecks: readonly CheckItem[] = [];
  /** When `#providerChecks` were last refreshed. */
  #providerChecksAt?: string;
  #context?: IngressProviderContext;
  #revision = new AbortController();
  #queue = Promise.resolve<unknown>(undefined);
  #timer?: NodeJS.Timeout;
  #interval?: NodeJS.Timeout;
  #verifiedSaves = 0;

  constructor(deps: Dependencies) {
    this.#deps = deps;
    this.#listener = new WebhookListener(deps);
    this.publications = new Publications(deps.log);
    this.publications.onChange(() => {
      deps.onStatus?.();
      if (
        this.#status.state === 'failed' &&
        !this.#status.baseUrl &&
        this.publications
          .status()
          .some(
            ({ name, state }) => name === 'webhooks' && state === 'published',
          )
      )
        void this.#enqueue(async () => {
          if (this.#status.state === 'failed' && !this.#status.baseUrl)
            await this.#probe();
        }).catch((error: unknown) => this.#logFailure('check', error));
    });
  }

  #logFailure(step: 'check' | 'listen', error: unknown) {
    if (this.#stop.signal.aborted) return;
    this.#deps.log?.({
      level: 'warn',
      event: `ingress.webhook_${step}_failed`,
      error: describeError(error, this.#deps.redact),
    });
  }

  register(...args: Parameters<WebhookIngress['register']>) {
    return this.#listener.register(...args);
  }

  registerUpgrade(
    ...args: Parameters<NonNullable<WebhookIngress['registerUpgrade']>>
  ) {
    return this.#listener.registerUpgrade(...args);
  }

  /** The loopback base URL of the listener, such as `http://127.0.0.1:8789`. */
  localUrl(path: string) {
    const binding = parseWebhookListen(this.#listener.listen);
    if (!binding) return;
    const host = binding.host === '::1' ? '[::1]' : binding.host;
    return `http://${host}:${binding.port}${path}`;
  }

  paths() {
    return this.#listener.paths();
  }

  status() {
    return { ...this.#status };
  }

  overview() {
    return {
      publications: this.publications.status(),
      probe: this.status(),
      checks: this.#providerChecks,
      ...(this.#providerChecksAt && { checksAt: this.#providerChecksAt }),
    };
  }

  url(path: string) {
    if (
      this.#status.state === 'ok' &&
      this.#status.baseUrl &&
      this.#listener.isListening() &&
      this.#listener.has(path)
    )
      return this.#status.baseUrl + path;
  }

  async #makeContext(config: Readonly<IngressConfig>, signal: AbortSignal) {
    const { workspace, fetch, log } = this.#deps;
    const saved = config.provider
      ? await namedCredentialStore(workspace, 'ingress', config.provider).read()
      : undefined;
    return {
      config,
      signal,
      workspace,
      listen: config.listen ?? defaultIngressListen,
      credential: (name: string) =>
        (saved && Object.hasOwn(saved, name) ? saved[name] : undefined) ??
        process.env[name],
      fetch: fetch ?? globalThis.fetch,
      runCommand: this.#deps.runCommand ?? runCommand,
      log: (reason: string) =>
        log?.({ level: 'warn', event: 'ingress.provider', reason }),
      logError: (event: string, error: unknown) =>
        log?.({
          level: 'error',
          event,
          error: describeError(error, this.#deps.redact),
        }),
    } satisfies IngressProviderContext;
  }

  async #configure(
    snapshot: WorkspaceConfig,
    force = false,
    context?: IngressProviderContext,
  ) {
    const previous = this.#snapshot;
    const { config } = snapshot;
    const settings = config.ingress;
    const provider = settings?.provider
      ? this.#deps.registry.ingressProvider(settings.provider, config)
      : undefined;
    const previousId = previous?.config.ingress?.provider;
    const previousProvider = previousId
      ? this.#deps.registry.ingressProvider(previousId, previous.config)
      : undefined;
    if (
      !force &&
      previous &&
      provider === previousProvider &&
      isDeepStrictEqual(previous.config.ingress, settings) &&
      this.#listener.listen === webhookListen(config)
    ) {
      this.#snapshot = snapshot;
      return false;
    }
    this.#revision.abort();
    this.#providerChecks = [];
    this.#providerChecksAt = undefined;
    this.#revision = new AbortController();
    const signal = AbortSignal.any([this.#stop.signal, this.#revision.signal]);
    this.#context = settings
      ? context
        ? { ...context, signal }
        : await this.#makeContext(settings, signal)
      : undefined;
    this.#publish(
      settings?.provider && settings.endpoints?.webhooks?.hostname
        ? { state: 'checking', provider: settings.provider }
        : unavailable,
    );
    await this.publications.configure(
      this.#context,
      provider,
      config.locale,
      force,
    );
    await this.#publishEndpoint(config);
    this.#snapshot = snapshot;
    return true;
  }

  async #publishEndpoint(config: Config) {
    const { ingress } = config;
    const provider = ingress?.provider;
    const hostname = provider && ingress.endpoints?.webhooks?.hostname;
    try {
      await this.#listener.configure(webhookListen(config));
      await this.#listener.keepListening(Boolean(hostname));
      const address = parseWebhookListen(webhookListen(config))!;
      await this.publications.publish({
        name: 'webhooks',
        ...address,
        audience: 'public',
        signal: this.#stop.signal,
      });
    } catch (error) {
      this.#logFailure('listen', error);
      if (hostname)
        this.#publish({
          state: 'failed',
          provider,
          reasonCode: 'listen_in_use',
          reason: systemMessages(config.locale).ingress.occupied,
        });
    }
  }

  /**
   * How many ingress settings `verifySetup` has saved. A config reload reads
   * this before it reads the workspace file and passes it to `configure`.
   */
  get verifiedSaves() {
    return this.#verifiedSaves;
  }

  /**
   * Applies a workspace snapshot. With `verifiedSaves`, a snapshot read before
   * a later `verifySetup` save is stale and is skipped, so it cannot undo the
   * verified ingress; that save triggers another reload with the new file.
   */
  async configure(
    snapshot: WorkspaceConfig,
    running = false,
    verifiedSaves?: number,
  ) {
    const changed = await this.#enqueue(async () =>
      verifiedSaves === undefined || verifiedSaves === this.#verifiedSaves
        ? this.#configure(snapshot)
        : false,
    );
    if (changed && running) this.#checkInBackground();
  }

  start() {
    this.#timer = setTimeout(() => this.#checkInBackground(), 5_000).unref();
    this.#interval = setInterval(
      () => this.#checkInBackground(),
      30 * 60_000,
    ).unref();
  }

  #checkInBackground() {
    void this.check().catch((error: unknown) =>
      this.#logFailure('check', error),
    );
  }

  check(ensure = false) {
    return this.#enqueue(async () => {
      if (ensure) {
        const snapshot = this.#snapshot;
        const reconfigure =
          snapshot &&
          (this.#status.reasonCode === 'listen_in_use' ||
            this.publications
              .status()
              .some(({ reasonCode }) => reasonCode === 'provider_start'));
        if (reconfigure) await this.#configure(snapshot, true);
        else await this.publications.check(true);
        await this.#refreshProviderChecks();
        this.#deps.onStatus?.();
      }
      return this.#probe();
    });
  }

  verifySetup(
    config: IngressConfig,
    snapshot: WorkspaceConfig,
    signal: AbortSignal,
    { activateCredentials, save, webhookOnly }: SetupVerification,
  ) {
    return this.#enqueue(async () => {
      signal.throwIfAborted();
      const previous = this.#snapshot ?? snapshot;
      const previousContext =
        this.#context ??
        (previous.config.ingress &&
          (await this.#makeContext(
            previous.config.ingress,
            this.#stop.signal,
          )));
      const { locale } = snapshot.config;
      const m = systemMessages(locale).ingress;
      let undoCredentials: (() => Promise<void>) | undefined;
      try {
        undoCredentials = await activateCredentials?.();
        await this.#configure(
          { ...snapshot, config: { ...snapshot.config, ingress: config } },
          true,
        );
        await this.#probe(signal);
        signal.throwIfAborted();
        const failures = this.#verificationFailures(
          config,
          locale,
          webhookOnly,
        );
        if (failures.length) throw new SetupError(failures.join('\n'));
        await save(config);
        this.#verifiedSaves++;
      } catch (error) {
        const restoreFailures: string[] = [];
        const restoreErrors: unknown[] = [];
        try {
          await undoCredentials?.();
        } catch (failure) {
          restoreFailures.push(m.restoreCredentialsFailed);
          restoreErrors.push(failure);
        }
        try {
          await this.#configure(previous, true, previousContext);
          await this.#probe();
          restoreFailures.push(
            ...this.#verificationFailures(
              previous.config.ingress,
              locale,
              webhookOnly,
            ),
          );
        } catch (failure) {
          restoreFailures.push(m.restorePublicationsFailed);
          restoreErrors.push(failure);
        }
        throw new SetupError(
          [
            m.verificationFailed,
            error instanceof SetupError ? error.message : undefined,
            restoreFailures.length ? m.restoreFailed : m.restored,
            ...restoreFailures,
          ]
            .filter(Boolean)
            .join('\n'),
          {
            cause: restoreErrors.length
              ? new AggregateError(
                  [error, ...restoreErrors],
                  'Could not restore the previous ingress',
                )
              : error,
          },
        );
      }
    });
  }

  #verificationFailures(
    config: IngressConfig | undefined,
    locale: Config['locale'],
    webhookOnly = false,
  ) {
    if (!config?.provider) return [];
    const m = systemMessages(locale).ingress;
    const status = new Map(
      this.publications.status().map((entry) => [entry.name, entry]),
    );
    const names = new Set(
      Object.entries(config.endpoints ?? {})
        .filter(
          ([name, { hostname }]) =>
            hostname && (!webhookOnly || name === 'webhooks'),
        )
        .map(([name]) => name),
    );
    if (!webhookOnly && config.cloudflare?.previewDomain) {
      const previews = [...status.values()].filter(
        ({ name, audience }) =>
          name.startsWith('preview.') && audience === 'restricted',
      );
      if (previews.length) names.delete('preview');
      for (const { name } of previews) names.add(name);
    }
    const failures = [];
    for (const name of names) {
      const entry = status.get(name);
      if (
        name === 'webhooks' &&
        this.#status.state !== 'ok' &&
        (entry?.state === 'published' ||
          this.#status.reasonCode === 'listen_in_use')
      )
        failures.push(
          m.endpointFailed(
            name,
            this.#status.reason ?? m.states[this.#status.state],
          ),
        );
      else if (entry?.state !== 'published')
        failures.push(
          m.endpointFailed(name, entry?.reason ?? m.inactiveEndpoint),
        );
    }
    return failures;
  }

  async inspect(snapshot: WorkspaceConfig) {
    const { config } = snapshot;
    const { ingress } = config;
    const provider = ingress?.provider
      ? this.#deps.registry.ingressProvider(ingress.provider, config)
      : undefined;
    const context =
      ingress && (await this.#makeContext(ingress, this.#stop.signal));
    this.publications.inspect(context, provider, config.locale);
    this.#publish(
      ingress?.provider && ingress.endpoints?.webhooks?.hostname
        ? {
            state: 'checking',
            provider: ingress.provider,
            reason: 'The public webhook probe runs in the active gateway.',
          }
        : unavailable,
    );
  }

  async #refreshProviderChecks() {
    this.#providerChecks = await this.publications.providerChecks();
    this.#providerChecksAt = new Date(
      this.#deps.now?.() ?? Date.now(),
    ).toISOString();
  }

  async ingressChecks(): Promise<readonly CheckItem[]> {
    await this.#refreshProviderChecks();
    return [
      ...this.publications.checks(),
      ...this.#providerChecks,
      webhookCheckItem(this.#status),
    ];
  }

  async #probe(caller?: AbortSignal): Promise<WebhookStatus> {
    const settings = this.#snapshot?.config.ingress;
    if (
      this.#stop.signal.aborted ||
      !settings?.provider ||
      !settings.endpoints?.webhooks?.hostname
    )
      return this.status();
    if (this.#status.reasonCode === 'listen_in_use') return this.status();
    const route = this.publications
      .status()
      .find(({ name }) => name === 'webhooks');
    const provider = settings.provider;
    const checkedAt = new Date().toISOString();
    const baseUrl = route?.url;
    const fail = (reasonCode: string, reason: string, error?: unknown) => {
      this.#publish(
        {
          provider,
          state: 'failed',
          checkedAt,
          baseUrl,
          reasonCode,
          reason,
        },
        error,
      );
      return this.status();
    };
    if (route?.state !== 'published' || !baseUrl)
      return fail(
        route?.reasonCode ?? 'not_published',
        route?.reason ??
          systemMessages(this.#snapshot?.config.locale ?? 'en').ingress
            .inactiveEndpoint,
      );
    const timeout = this.#deps.timeout?.() ?? AbortSignal.timeout(10_000);
    const signal = AbortSignal.any([
      this.#stop.signal,
      this.#revision.signal,
      timeout,
      ...(caller ? [caller] : []),
    ]);
    const m = systemMessages(this.#snapshot?.config.locale ?? 'en').ingress;
    const finish = this.#deps.trace?.begin('ingress.webhook_probe', {
      provider,
    });
    this.#publish({
      provider,
      state: 'checking',
      baseUrl,
      checkedAt: this.#status.checkedAt,
    });
    try {
      const probe = await this.#listener.probe(
        baseUrl,
        this.#deps.fetch ?? globalThis.fetch,
        signal,
      );
      if (!probe.ok) return fail('wrong_target', m.wrongTarget(probe.status));
      this.#publish({ provider, state: 'ok', checkedAt, baseUrl });
      return this.status();
    } catch (error) {
      return fail(
        'unreachable',
        m.unreachable(timeout.aborted ? 'timeout' : 'connection failed'),
        error,
      );
    } finally {
      finish?.(this.#status.state === 'ok' ? 'ok' : 'error');
    }
  }

  #publish(status: WebhookStatus, error?: unknown) {
    if (isDeepStrictEqual(status, this.#status)) return;
    if (status.state === 'failed' && this.#lastState !== 'failed')
      this.#deps.log?.({
        level: 'warn',
        event: 'ingress.webhook_probe_failed',
        reasonCode: status.reasonCode,
        ...(error !== undefined && {
          error: describeError(error, this.#deps.redact),
        }),
      });
    if (status.state === 'ok' && this.#lastState !== 'ok')
      this.#deps.log?.({ level: 'info', event: 'ingress.webhook_probe_ok' });
    if (status.state !== 'checking') this.#lastState = status.state;
    this.#status = status;
    this.#deps.onStatus?.();
    for (const listener of this.#listeners) {
      try {
        listener();
      } catch (error) {
        this.#deps.log?.({
          level: 'error',
          event: 'ingress.status_listener_failed',
          error: describeError(error, this.#deps.redact),
        });
      }
    }
  }

  onStatus(listener: () => void, signal: AbortSignal) {
    if (signal.aborted) return;
    this.#listeners.add(listener);
    signal.addEventListener('abort', () => this.#listeners.delete(listener), {
      once: true,
    });
  }

  #enqueue<T>(run: () => Promise<T>) {
    const work = this.#queue.then(run);
    this.#queue = work.catch(() => {});
    return work;
  }

  async stop() {
    clearTimeout(this.#timer);
    clearInterval(this.#interval);
    this.#stop.abort();
    await this.#queue;
    await this.publications.stop();
    await this.#listener.stop();
  }
}

export function webhookCheckItem(status: WebhookStatus): CheckItem {
  return {
    id: 'ingress-webhook-probe',
    title: 'Public webhook probe',
    status:
      status.state === 'ok'
        ? 'ok'
        : status.state === 'failed'
          ? 'fail'
          : 'info',
    detail: status.reason ?? systemMessages('en').ingress.states[status.state],
    localized: {
      'zh-TW': {
        title: '公開 Webhook 探測',
        detail:
          status.reason ?? systemMessages('zh-TW').ingress.states[status.state],
        hint: systemMessages('zh-TW').ingress.states[status.state],
      },
    },
  };
}
