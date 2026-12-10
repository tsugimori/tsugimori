import type { Config } from '@tsugimori/config';
import type {
  Audience,
  CheckItem,
  Ingress,
  IngressConfig,
  IngressEndpoint,
  IngressIdentity,
  IngressProvider,
  IngressProviderContext,
  Publication,
  PublicationRequest,
  PublicationStatus,
  VerifiedIdentity,
} from '@tsugimori/plugin-sdk';
import type { IncomingMessage } from 'node:http';

import {
  ingressHostnamePattern,
  IngressProviderError,
} from '@tsugimori/plugin-sdk';
import { isDeepStrictEqual } from 'node:util';

import { OriginRouter, Route } from './router.ts';

interface Entry {
  active?: {
    endpoint: IngressEndpoint;
    ephemeral: boolean;
    hostname: string;
    origin: string;
    route: Route;
  };
  armed: AbortController;
  closed?: AbortController;
  remote?: IngressEndpoint;
  request: PublicationRequest;
  retryDelay?: number;
  retryTimer?: NodeJS.Timeout;
}

interface PublishEvent {
  code?: number;
  endpoint: string;
  error?: string;
  event: 'ingress.publish_failed' | 'ingress.publish_ok';
  level: 'warn' | 'info';
  provider?: string;
  reason?: string;
  reasonCode?: string;
}

const builtIn: Record<string, Audience> = {
  web: 'restricted',
  webhooks: 'public',
  'handoff.control': 'restricted',
  'handoff.viewer': 'restricted',
};
const noProvider = [
  'No ingress provider is configured.',
  '尚未設定入口服務。',
] as const;
const emptyAllow = [
  'Endpoint allow list is empty.',
  '端點的允許清單是空的。',
] as const;

const checkMessages = {
  en: {
    configured: 'Configured.',
    provider: 'Ingress provider',
    providerFailed: 'Ingress provider checks failed.',
    nextRetry: (date: string) => `Next retry at ${date}.`,
  },
  'zh-TW': {
    configured: '已設定。',
    provider: '入口服務',
    providerFailed: '入口服務檢查失敗。',
    nextRetry: (date: string) => `下次重試時間為 ${date}。`,
  },
};

export class Publications implements Ingress {
  readonly #entries = new Map<string, Entry>();
  readonly #statuses = new Map<string, PublicationStatus>();
  readonly #listeners = new Set<() => void>();
  readonly #shutdown = new AbortController();
  readonly #log?: (event: PublishEvent) => void;
  #context?: IngressProviderContext;
  #provider?: IngressProvider;
  #providerError?: IngressProviderError;
  #queue = Promise.resolve();
  #router?: OriginRouter;
  #stopping?: Promise<void>;
  #locale: Config['locale'] = 'en';

  constructor(log?: (event: PublishEvent) => void) {
    this.#log = log;
  }

  get providerId() {
    return this.#context?.config.provider;
  }

  get namedPreviews() {
    const config = this.#context?.config;
    return Boolean(
      config?.provider === 'cloudflare' && config.cloudflare?.previewDomain,
    );
  }

  onChange(listener: () => void) {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  status() {
    const names = new Set([
      ...Object.keys(builtIn),
      'preview',
      ...Object.keys(this.#context?.config.endpoints ?? {}),
      ...this.#statuses.keys(),
    ]);
    return [...names].map((name): PublicationStatus => {
      const saved = this.#statuses.get(name);
      if (saved) return saved;
      const audience =
        name === 'preview'
          ? this.namedPreviews
            ? 'restricted'
            : 'link'
          : builtIn[name];
      const settings = this.#context?.config.endpoints?.[name];
      const allow = settings?.allow ?? ['owner'];
      if (!audience) {
        if (!this.providerId)
          return {
            name,
            allow,
            state: 'unconfigured',
            reason: this.#text(...noProvider),
          };
        if (!allow.length)
          return {
            name,
            allow,
            state: 'failed',
            reasonCode: 'empty_allow',
            reason: this.#text(...emptyAllow),
          };
        return {
          name,
          allow,
          state: settings?.hostname ? 'ready' : 'unconfigured',
        };
      }
      return this.#plan(name, audience, allow).status;
    });
  }

  inspect(
    context: IngressProviderContext | undefined,
    provider: IngressProvider | undefined,
    locale: Config['locale'],
  ) {
    this.#context = context;
    this.#provider = provider;
    this.#locale = locale;
  }

  configure(
    context: IngressProviderContext | undefined,
    provider: IngressProvider | undefined,
    locale: Config['locale'],
    force = false,
  ) {
    return this.#enqueue(async () => {
      this.#locale = locale;
      if (this.#shutdown.signal.aborted) return;
      if (
        !force &&
        this.#provider === provider &&
        isDeepStrictEqual(this.#context?.config, context?.config)
      )
        return;
      const oldConfig = this.#context?.config;
      const sameProvider = oldConfig?.provider === context?.config.provider;
      const retained = new Set(
        Object.values(context?.config.endpoints ?? {}).map(({ hostname }) =>
          hostname?.toLowerCase(),
        ),
      );
      const removed = new Map<string, string>();
      for (const [name, endpoint] of Object.entries(
        oldConfig?.endpoints ?? {},
      )) {
        const hostname = endpoint.hostname?.toLowerCase();
        if (hostname && !retained.has(hostname)) removed.set(hostname, name);
      }
      const oldPreviewDomain = oldConfig?.cloudflare?.previewDomain;
      const previewDomain = context?.config.cloudflare?.previewDomain;
      if (oldPreviewDomain && oldPreviewDomain !== previewDomain)
        removed.set('pv-*.' + oldPreviewDomain, 'preview');
      const retainedHostnames: string[] = [];
      for (const [name, entry] of this.#entries) {
        const preview = name.startsWith('preview.');
        const hostname = entry.remote?.hostname;
        const previousHost =
          hostname ?? oldConfig?.endpoints?.[name]?.hostname?.toLowerCase();
        const nextHost =
          context?.config.endpoints?.[name]?.hostname?.toLowerCase();
        const keep =
          sameProvider &&
          (preview
            ? entry.request.audience === 'restricted' &&
              Boolean(previewDomain) &&
              previewDomain === oldPreviewDomain
            : Boolean(previousHost && previousHost === nextHost));
        if (keep) {
          this.#detach(entry);
          if (hostname) retainedHostnames.push(hostname);
          continue;
        }
        const unconfigured = hostname !== undefined && removed.delete(hostname);
        await this.#deactivate(
          entry,
          unconfigured,
          sameProvider && Boolean(hostname && retained.has(hostname)),
        );
        this.#resetRetry(entry);
        this.#statuses.delete(name);
        if (preview) this.#forget(entry);
      }
      for (const [hostname, name] of removed) {
        await this.#remove(
          {
            name,
            hostname,
            allow: [],
            audience: builtIn[name] ?? 'restricted',
            signal: this.#shutdown.signal,
          },
          false,
          true,
        );
      }
      await this.#stopProvider();
      this.#context = context;
      this.#provider = provider;
      this.#providerError = undefined;
      this.#router = undefined;
      if (context && provider) {
        const router = new OriginRouter((event, error) =>
          this.#context?.logError?.(event, error),
        );
        try {
          await router.start(context.listen);
          await provider.start({ ...context, retainedHostnames });
          this.#router = router;
        } catch (error) {
          await router.stop();
          if (!(error instanceof IngressProviderError))
            context.logError?.('ingress.provider_start_failed', error);
          this.#providerError =
            error instanceof IngressProviderError
              ? error
              : new IngressProviderError(
                  'provider_start',
                  'Could not start the ingress provider or bind the loopback router.',
                  '無法啟動入口服務或監聽本機路由器位址。',
                );
        }
      }
      for (const entry of this.#entries.values())
        await this.#ensure(entry, force);
      this.#changed();
    });
  }

  publish(request: PublicationRequest) {
    return this.#enqueue(async () => {
      if (request.signal.aborted || this.#shutdown.signal.aborted) return;
      if (
        !/^[a-z][a-z0-9.-]{0,127}$/.test(request.name) ||
        !Number.isInteger(request.port) ||
        request.port < 1 ||
        request.port > 65535 ||
        (request.host !== undefined &&
          !['127.0.0.1', '::1'].includes(request.host)) ||
        (request.protocol !== undefined &&
          !['http:', 'https:'].includes(request.protocol)) ||
        (request.path !== undefined &&
          !/^\/(?!\/)[^?#\s\\]*$/.test(request.path)) ||
        (request.until !== undefined &&
          !Number.isFinite(request.until.getTime()))
      )
        throw new Error('Invalid ingress publication target');
      let entry = this.#entries.get(request.name);
      if (
        entry &&
        entry.request.signal === request.signal &&
        isDeepStrictEqual(entry.request, request)
      ) {
        if (!entry.active) await this.#ensure(entry);
        return this.#handle(entry);
      }
      const hostname = this.#plan(
        request.name,
        request.audience,
        request.defaultAllow ?? ['owner'],
      ).hostname;
      const remote =
        entry?.remote?.hostname === hostname ? entry?.remote : undefined;
      if (entry) {
        await this.#deactivate(entry, false, Boolean(remote));
        this.#forget(entry);
      }
      entry = { request, remote, armed: new AbortController() };
      this.#entries.set(request.name, entry);
      const current = entry;
      const close = () =>
        void this.#close(current).catch((error: unknown) =>
          this.#context?.logError?.('ingress.close_failed', error),
        );
      request.signal.addEventListener('abort', close, {
        once: true,
        signal: entry.armed.signal,
      });
      if (request.until) {
        const timer = setTimeout(
          close,
          Math.max(0, request.until.getTime() - Date.now()),
        ).unref();
        entry.armed.signal.addEventListener(
          'abort',
          () => clearTimeout(timer),
          { once: true },
        );
      }
      await this.#ensure(entry);
      return this.#handle(entry);
    });
  }

  #handle(entry: Entry): Publication | undefined {
    const active = entry.active;
    if (!active) return;
    return {
      audience: entry.request.audience,
      get allow() {
        return entry.active?.endpoint.allow ?? active.endpoint.allow;
      },
      closed: entry.closed!.signal,
      identity: (req) => entry.active?.route.identity(req),
      url: active.route.url(active.origin, true),
      close: () => this.#close(entry),
    };
  }

  async #close(entry: Entry) {
    // Revoke access immediately, including upgrades.
    entry.active?.route.close();
    await this.#enqueue(async () => {
      if (this.#entries.get(entry.request.name) !== entry) return;
      await this.#deactivate(entry);
      this.#forget(entry);
      this.#changed();
    });
  }

  #forget(entry: Entry) {
    this.#resetRetry(entry);
    entry.armed.abort();
    this.#entries.delete(entry.request.name);
    this.#statuses.delete(entry.request.name);
  }

  #plan(name: string, audience: Audience, defaultAllow: readonly string[]) {
    const config = this.#context?.config;
    const preview = name === 'preview' || name.startsWith('preview.');
    const options = config?.endpoints?.[preview ? 'preview' : name];
    const allow = options?.allow ?? defaultAllow;
    const status: PublicationStatus = { name, audience, allow, state: 'ready' };
    const failure = (
      reasonCode: string,
      reason: string,
      zh?: string,
      state: PublicationStatus['state'] = 'failed',
    ) => ({
      status: { ...status, reasonCode, reason: this.#text(reason, zh), state },
      hostname: undefined,
      ephemeral: false,
    });
    if (!config?.provider)
      return failure('not_configured', ...noProvider, 'unconfigured');
    let hostname = options?.hostname?.toLowerCase();
    if (preview && config.provider === 'cloudflare') {
      const domain = config.cloudflare?.previewDomain;
      hostname =
        audience === 'restricted' && domain ? `pv-*.${domain}` : undefined;
    }
    if (preview && name !== 'preview' && hostname?.includes('*'))
      hostname = hostname.replace('*', name.slice('preview.'.length));
    const ephemeral =
      audience === 'link' &&
      preview &&
      !hostname &&
      Boolean(this.#provider?.openLink && this.#provider.closeLink);
    if (!allow.length) return failure('empty_allow', ...emptyAllow);
    if (!hostname && !ephemeral)
      return failure(
        'not_configured',
        'Endpoint is not configured.',
        '尚未設定此端點。',
        'unconfigured',
      );
    if (
      audience === 'restricted' &&
      !Object.values(config.owner ?? {}).some(Boolean)
    )
      return failure(
        'owner_missing',
        'Configure an ingress owner identity for restricted endpoints.',
        '請為受限端點設定入口擁有者的身分。',
      );
    if (!this.#provider)
      return failure(
        'provider_missing',
        'Ingress provider is unavailable.',
        '入口服務無法使用。',
      );
    if (this.#providerError)
      return failure('provider_start', this.#message(this.#providerError));
    if (
      !this.#provider.audiences(config).includes(audience) ||
      (audience === 'restricted' && !this.#provider.verify)
    )
      return failure(
        'audience_unsupported',
        `The provider cannot enforce the ${audience} audience.`,
        `入口服務無法套用 ${audience} 存取限制。`,
      );
    if (
      hostname &&
      !ingressHostnamePattern.test(hostname.replace(/^pv-\*\./, 'pv-test.'))
    )
      return failure(
        'invalid_hostname',
        'Configure a valid endpoint hostname.',
        '請設定有效的端點主機名稱。',
      );
    return { status, hostname, ephemeral };
  }

  async #ensure(entry: Entry, immediate = false) {
    const { request } = entry;
    const { name, audience, signal } = request;
    const { status, hostname, ephemeral } = this.#plan(
      name,
      audience,
      request.defaultAllow ?? ['owner'],
    );
    const provider = this.#provider;
    const context = this.#context;
    const router = this.#router;
    if (
      signal.aborted ||
      this.#shutdown.signal.aborted ||
      (request.until && request.until.getTime() <= Date.now())
    )
      return;
    if (!provider || !context || !router || status.state !== 'ready') {
      this.#resetRetry(entry);
      this.#set(
        status,
        status.reasonCode === 'provider_start'
          ? this.#providerError
          : undefined,
      );
      return;
    }
    const retryAt = this.#statuses.get(name)?.retryAt;
    if (!immediate && retryAt !== undefined && retryAt > Date.now()) return;
    if (ephemeral && entry.active) return;
    const endpoint: IngressEndpoint = {
      name,
      audience,
      allow: status.allow,
      hostname,
      signal: AbortSignal.any([signal, this.#shutdown.signal, context.signal]),
    };
    try {
      if (hostname && router.routes.has(hostname) && !entry.active)
        throw new IngressProviderError(
          'host_conflict',
          'Another endpoint uses this hostname.',
          '另一個端點已使用此主機名稱。',
        );
      const result = ephemeral
        ? await provider.openLink!(endpoint)
        : await provider.ensure(endpoint);
      if (!ephemeral) entry.remote = endpoint;
      const url = new URL(result.url);
      if (
        url.protocol !== 'https:' ||
        url.username ||
        url.password ||
        url.port ||
        url.pathname !== '/' ||
        url.search ||
        url.hash ||
        !ingressHostnamePattern.test(url.hostname) ||
        (hostname && url.hostname !== hostname)
      )
        throw new IngressProviderError(
          'invalid_url',
          'The provider returned an invalid publication URL.',
          '入口服務傳回無效的發布網址。',
        );
      endpoint.signal.throwIfAborted();
      if ('closed' in result)
        (result.closed as AbortSignal | undefined)?.throwIfAborted();
      if (!entry.active) {
        if (router.routes.has(url.hostname))
          throw new IngressProviderError(
            'host_conflict',
            'Another endpoint uses this hostname.',
            '另一個端點已使用此主機名稱。',
          );
        const route = new Route(request, async (req: IncomingMessage) => {
          try {
            const verified = await provider.verify?.(req, endpoint);
            return allowedIdentity(context.config, endpoint.allow, verified);
          } catch (error) {
            // Deny the request; the owner needs the provider's reason.
            context.logError?.('ingress.verify_failed', error);
            return undefined;
          }
        });
        const closed = (entry.closed ??= new AbortController());
        const active = {
          endpoint,
          route,
          hostname: url.hostname,
          origin: url.origin,
          ephemeral,
        };
        entry.active = active;
        router.routes.set(url.hostname, route);
        if ('closed' in result)
          (result.closed as AbortSignal | undefined)?.addEventListener(
            'abort',
            () => {
              if (entry.active === active)
                void this.#close(entry).catch((error: unknown) =>
                  this.#context?.logError?.('ingress.close_failed', error),
                );
            },
            { once: true, signal: closed.signal },
          );
      }
      this.#resetRetry(entry);
      this.#set({
        ...status,
        state: 'published',
        url: entry.active.route.url(url.origin, false),
      });
    } catch (error) {
      if (ephemeral) await this.#remove(endpoint, true);
      if (endpoint.signal.aborted) return;
      if (!(error instanceof IngressProviderError))
        this.#context?.logError?.('ingress.ensure_failed', error);
      const failure =
        error instanceof IngressProviderError
          ? error
          : new IngressProviderError(
              'ensure_failed',
              'The ingress provider could not publish this endpoint.',
              '入口服務無法發布此端點。',
            );
      entry.retryDelay = Math.min(
        entry.retryDelay === undefined ? 30_000 : entry.retryDelay * 2,
        30 * 60_000,
      );
      const retryAt =
        Date.now() + Math.max(entry.retryDelay, failure.retryAfterMs ?? 0);
      this.#set(
        {
          ...status,
          state: 'failed',
          reasonCode: failure.code,
          reason: this.#message(failure),
          retryAt,
        },
        failure,
        true,
      );
      this.#scheduleRetry(entry, retryAt);
    }
  }

  #message(error: IngressProviderError) {
    return this.#text(error.message, error.zh);
  }

  #text(en: string, zh = en) {
    return this.#locale === 'zh-TW' ? zh : en;
  }

  async #remove(
    endpoint: IngressEndpoint,
    ephemeral: boolean,
    unconfigured?: boolean,
  ) {
    try {
      const cleanup = { ...endpoint, signal: AbortSignal.timeout(30_000) };
      if (ephemeral) await this.#provider?.closeLink?.(cleanup);
      else await this.#provider?.remove(cleanup, { unconfigured });
    } catch (error) {
      this.#context?.logError?.('ingress.remove_failed', error);
      this.#context?.log?.(
        'Ingress provider could not remove a publication. Its origin route was closed.',
      );
    }
  }

  #detach(entry: Entry) {
    const active = entry.active;
    if (!active) return;
    entry.active = undefined;
    active.route.close();
    this.#router?.routes.delete(active.hostname);
  }

  async #deactivate(entry: Entry, unconfigured?: boolean, keepRemote = false) {
    const active = entry.active;
    const remote = entry.remote;
    this.#detach(entry);
    entry.remote = undefined;
    entry.closed?.abort();
    entry.closed = undefined;
    if (active?.ephemeral) await this.#remove(active.endpoint, true);
    else if (remote && !keepRemote)
      await this.#remove(remote, false, unconfigured);
  }

  #resetRetry(entry: Entry) {
    clearTimeout(entry.retryTimer);
    entry.retryTimer = undefined;
    entry.retryDelay = undefined;
  }

  #scheduleRetry(entry: Entry, retryAt: number) {
    clearTimeout(entry.retryTimer);
    const timer = setTimeout(
      () => {
        void this.#enqueue(async () => {
          if (entry.retryTimer !== timer || this.#shutdown.signal.aborted)
            return;
          if (retryAt > Date.now()) this.#scheduleRetry(entry, retryAt);
          else await this.#ensure(entry);
        }).catch((error: unknown) =>
          this.#context?.logError?.('ingress.retry_failed', error),
        );
      },
      Math.min(2_147_483_647, Math.max(0, retryAt - Date.now())),
    ).unref();
    entry.retryTimer = timer;
  }

  check(immediate = false) {
    return this.#enqueue(async () => {
      for (const entry of this.#entries.values())
        await this.#ensure(entry, immediate);
    });
  }

  checks(): readonly CheckItem[] {
    // Reasons are already written in the workspace locale where they arise.
    return this.status().map(({ name, state, reason, retryAt, url }) => {
      const detail = (locale: Config['locale']) =>
        [
          reason ?? url ?? checkMessages[locale].configured,
          retryAt &&
            checkMessages[locale].nextRetry(new Date(retryAt).toISOString()),
        ]
          .filter(Boolean)
          .join(' ');
      return {
        id: 'ingress-' + name,
        title: name,
        status:
          state === 'failed' ? 'fail' : state === 'published' ? 'ok' : 'info',
        detail: detail('en'),
        localized: { 'zh-TW': { title: name, detail: detail('zh-TW') } },
      };
    });
  }

  async providerChecks(): Promise<readonly CheckItem[]> {
    const context = this.#context;
    const provider = this.#provider;
    if (!context || !provider) return [];
    try {
      return await provider.checks(context);
    } catch (error) {
      if (!(error instanceof IngressProviderError))
        context.logError?.('ingress.checks_failed', error);
      const detail = (locale: Config['locale']) =>
        error instanceof IngressProviderError
          ? locale === 'en'
            ? error.message
            : (error.zh ?? error.message)
          : checkMessages[locale].providerFailed;
      return [
        {
          id: 'ingress-provider',
          title: checkMessages.en.provider,
          status: 'fail',
          detail: detail('en'),
          localized: {
            'zh-TW': {
              title: checkMessages['zh-TW'].provider,
              detail: detail('zh-TW'),
            },
          },
        },
      ];
    }
  }

  #set(
    status: PublicationStatus,
    error?: IngressProviderError,
    attempted = false,
  ) {
    const previous = this.#statuses.get(status.name);
    if (
      status.state === 'failed' &&
      (attempted || !isDeepStrictEqual(previous, status))
    )
      this.#log?.({
        level: 'warn',
        event: 'ingress.publish_failed',
        endpoint: status.name,
        provider: this.providerId,
        reasonCode: status.reasonCode,
        reason: status.reason,
        code: error?.apiCode,
        error: error?.apiMessage,
      });
    if (status.state === 'published' && previous?.state !== 'published')
      this.#log?.({
        level: 'info',
        event: 'ingress.publish_ok',
        endpoint: status.name,
        provider: this.providerId,
      });
    if (isDeepStrictEqual(this.#statuses.get(status.name), status)) return;
    this.#statuses.set(status.name, status);
    this.#changed();
  }

  #changed() {
    for (const listener of this.#listeners) listener();
  }

  #enqueue<T>(work: () => Promise<T>) {
    const result = this.#queue.then(work);
    this.#queue = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  async #stopProvider() {
    try {
      await this.#provider?.stop();
    } finally {
      await this.#router?.stop();
      this.#router = undefined;
    }
  }

  stop() {
    if (this.#stopping) return this.#stopping;
    this.#shutdown.abort();
    for (const entry of this.#entries.values()) entry.active?.route.close();
    return (this.#stopping = this.#enqueue(async () => {
      // Stopping only stops serving locally. Remote publications stay so a restart
      // or update does not tear them down; cancelling or unconfiguring removes them.
      for (const entry of this.#entries.values()) {
        await this.#deactivate(entry, false, true);
        this.#forget(entry);
      }
      await this.#stopProvider();
      this.#context = undefined;
      this.#provider = undefined;
    }));
  }
}

function allowedIdentity(
  config: IngressConfig,
  allow: readonly string[],
  verified?: VerifiedIdentity,
): IngressIdentity | undefined {
  if (!verified) return;
  const owner = config.owner;
  const email = verified.email?.toLowerCase();
  const token = verified.serviceToken?.toLowerCase();
  if (
    owner &&
    ((owner.email && owner.email.toLowerCase() === email) ||
      (owner.sub && owner.sub === verified.sub) ||
      (owner.serviceToken && owner.serviceToken === token)) &&
    allow.includes('owner')
  )
    return { id: 'owner', kind: 'owner' };
  if (email && allow.includes(email)) return { id: email, kind: 'email' };
  if (token && allow.includes(token))
    return { id: token, kind: 'service-token' };
}
