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
} from '@tsugimori/plugin-sdk';
import { isDeepStrictEqual } from 'node:util';

import type { Logger } from './hooks.ts';
import type { PluginRegistry } from './registry.ts';

import { runCommand } from './commands.ts';
import { systemMessages } from './system-messages.ts';
import { WebhookListener } from './webhook-listener.ts';

const unavailable: WebhookStatus = { state: 'unconfigured' };

interface Dependencies extends SetupDependencies {
  log?: Logger;
  now?: () => number;
  onStatus?(): void;
  registry: PluginRegistry;
  timeout?: () => AbortSignal;
  trace?: Tracer;
  workspace: string;
}

export class Webhooks implements WebhookIngress {
  readonly publications = new Publications();
  readonly #deps: Dependencies;
  readonly #listener: WebhookListener;
  readonly #stop = new AbortController();
  #status: WebhookStatus = unavailable;
  #lastState?: WebhookStatus['state'];
  #snapshot?: WorkspaceConfig;
  #providerChecks: readonly CheckItem[] = [];
  #context?: IngressProviderContext;
  #revision = new AbortController();
  #queue = Promise.resolve<unknown>(undefined);
  #timer?: NodeJS.Timeout;
  #interval?: NodeJS.Timeout;

  constructor(deps: Dependencies) {
    this.#deps = deps;
    this.#listener = new WebhookListener(deps);
    this.publications.onChange(() => deps.onStatus?.());
  }

  register(...args: Parameters<WebhookIngress['register']>) {
    return this.#listener.register(...args);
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
        signal: AbortSignal.any([this.#stop.signal, this.#revision.signal]),
      });
    } catch {
      if (hostname)
        this.#publish({
          state: 'failed',
          provider,
          reasonCode: 'listen_in_use',
          reason: systemMessages(config.locale).ingress.occupied,
        });
    }
  }

  async configure(snapshot: WorkspaceConfig, running = false) {
    const changed = await this.#enqueue(() => this.#configure(snapshot));
    if (changed && running) void this.check().catch(() => {});
  }

  start() {
    this.#timer = setTimeout(
      () => void this.check().catch(() => {}),
      5_000,
    ).unref();
    this.#interval = setInterval(
      () => void this.check().catch(() => {}),
      30 * 60_000,
    ).unref();
  }

  check(ensure = false) {
    return this.#enqueue(async () => {
      if (ensure) {
        const snapshot = this.#snapshot;
        if (
          snapshot &&
          (this.#status.reasonCode === 'listen_in_use' ||
            this.publications
              .status()
              .some(({ reasonCode }) => reasonCode === 'provider_start'))
        ) {
          await this.#configure(snapshot, true);
        }
        await this.publications.check();
        this.#providerChecks = await this.publications.providerChecks();
        this.#deps.onStatus?.();
      }
      return this.#probe();
    });
  }

  verifySetup(
    config: IngressConfig,
    snapshot: WorkspaceConfig,
    signal: AbortSignal,
    save: (verified: IngressConfig) => Promise<void>,
  ) {
    return this.#enqueue(async () => {
      const previous = this.#snapshot ?? snapshot;
      const previousContext = this.#context;
      const oldStatus = this.#status;
      let saved = false;
      try {
        signal.throwIfAborted();
        await this.#configure(
          { ...snapshot, config: { ...snapshot.config, ingress: config } },
          true,
        );
        const result = await this.#probe(signal);
        if (!config.endpoints?.webhooks?.hostname || result.state === 'ok') {
          signal.throwIfAborted();
          await save(config);
          saved = true;
        }
        return result;
      } finally {
        if (!saved) {
          await this.#configure(previous, true, previousContext);
          const restored = this.publications
            .status()
            .find(({ name }) => name === 'webhooks');
          if (
            oldStatus.state === 'ok' &&
            restored?.state === 'published' &&
            restored.url === oldStatus.baseUrl
          )
            this.#publish(oldStatus);
          else await this.#probe();
        }
      }
    });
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

  async ingressChecks(): Promise<readonly CheckItem[]> {
    this.#providerChecks = await this.publications.providerChecks();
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
    const fail = (reasonCode: string, reason: string) => {
      this.#publish({
        provider,
        state: 'failed',
        checkedAt,
        baseUrl,
        reasonCode,
        reason,
      });
      return this.status();
    };
    if (route?.state !== 'published' || !baseUrl)
      return fail(
        route?.reasonCode ?? 'not_published',
        route?.reason ?? 'The webhooks endpoint is unpublished.',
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
    } catch {
      return fail(
        'unreachable',
        m.unreachable(timeout.aborted ? 'timeout' : 'connection failed'),
      );
    } finally {
      finish?.(this.#status.state === 'ok' ? 'ok' : 'error');
    }
  }

  #publish(status: WebhookStatus) {
    if (isDeepStrictEqual(status, this.#status)) return;
    if (status.state === 'failed' && this.#lastState !== 'failed')
      this.#deps.log?.({
        level: 'warn',
        event: 'ingress.webhook_probe_failed',
        reasonCode: status.reasonCode,
      });
    if (status.state === 'ok' && this.#lastState !== 'ok')
      this.#deps.log?.({ level: 'info', event: 'ingress.webhook_probe_ok' });
    if (status.state !== 'checking') this.#lastState = status.state;
    this.#status = status;
    this.#deps.onStatus?.();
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
