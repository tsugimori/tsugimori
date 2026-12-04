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
    closed: AbortController;
    endpoint: IngressEndpoint;
    ephemeral: boolean;
    hostname: string;
    origin: string;
    route: Route;
  };
  armed: AbortController;
  request: PublicationRequest;
}

const builtIn: Record<string, Audience> = {
  web: 'restricted',
  webhooks: 'public',
  'handoff.control': 'restricted',
  'handoff.viewer': 'restricted',
};

export class Publications implements Ingress {
  readonly #entries = new Map<string, Entry>();
  readonly #statuses = new Map<string, PublicationStatus>();
  readonly #listeners = new Set<() => void>();
  readonly #shutdown = new AbortController();
  #context?: IngressProviderContext;
  #provider?: IngressProvider;
  #providerError?: string;
  #queue = Promise.resolve();
  #router?: OriginRouter;
  #stopping?: Promise<void>;
  #locale: Config['locale'] = 'en';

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
        if (!allow.length)
          return {
            name,
            allow,
            state: 'failed',
            reasonCode: 'empty_allow',
            reason: 'Endpoint allow list is empty.',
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
      for (const entry of this.#entries.values()) entry.active?.route.close();
      const oldConfig = this.#context?.config;
      const retained = context?.config.endpoints ?? {};
      const removed = new Map<string, string>();
      for (const [name, endpoint] of Object.entries(
        oldConfig?.endpoints ?? {},
      )) {
        if (endpoint.hostname && !retained[name]?.hostname)
          removed.set(name, endpoint.hostname);
      }
      const oldPreviewDomain = oldConfig?.cloudflare?.previewDomain;
      if (oldPreviewDomain && !context?.config.cloudflare?.previewDomain)
        removed.set('preview', 'pv-*.' + oldPreviewDomain);
      for (const [name, entry] of this.#entries) {
        const configuredName = name.startsWith('preview.') ? 'preview' : name;
        const unconfigured = removed.has(configuredName);
        if (unconfigured && entry.active && !entry.active.ephemeral)
          removed.delete(configuredName);
        await this.#deactivate(entry, unconfigured);
        if (name.startsWith('preview.')) this.#forget(entry);
      }
      for (const [name, hostname] of removed) {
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
      this.#statuses.clear();
      if (context && provider) {
        const router = new OriginRouter();
        try {
          await router.start(context.listen);
          await provider.start(context);
          this.#router = router;
        } catch (error) {
          await router.stop();
          this.#providerError =
            error instanceof IngressProviderError
              ? this.#message(error)
              : 'Could not start the ingress provider or bind the loopback router.';
        }
      }
      for (const entry of this.#entries.values()) await this.#ensure(entry);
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
      if (entry) {
        await this.#deactivate(entry);
        this.#forget(entry);
      }
      entry = { request, armed: new AbortController() };
      this.#entries.set(request.name, entry);
      const current = entry;
      const close = () => void this.#close(current).catch(() => {});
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
      allow: active.endpoint.allow,
      closed: active.closed.signal,
      identity: (req) => active.route.identity(req),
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
      state: PublicationStatus['state'] = 'failed',
    ) => ({
      status: { ...status, reasonCode, reason, state },
      hostname: undefined,
      ephemeral: false,
    });
    let hostname = options?.hostname;
    if (preview && config?.provider === 'cloudflare') {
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
    if (!allow.length)
      return failure('empty_allow', 'Endpoint allow list is empty.');
    if (!config || (!hostname && !ephemeral))
      return failure(
        'not_configured',
        audience === 'link' && config?.provider === 'reverse-proxy'
          ? 'Link previews require an ingress.endpoints.preview.hostname pattern (pv-*.example.com).'
          : 'Endpoint is not configured.',
        'unconfigured',
      );
    if (
      audience === 'restricted' &&
      !Object.values(config.owner ?? {}).some(Boolean)
    )
      return failure(
        'owner_missing',
        'Configure an ingress owner identity for restricted endpoints.',
      );
    if (!this.#provider)
      return failure('provider_missing', 'Ingress provider is unavailable.');
    if (this.#providerError)
      return failure('provider_start', this.#providerError);
    if (
      !this.#provider.audiences(config).includes(audience) ||
      (audience === 'restricted' && !this.#provider.verify)
    )
      return failure(
        'audience_unsupported',
        `The provider cannot enforce the ${audience} audience.`,
      );
    if (
      preview &&
      name === 'preview' &&
      config.provider === 'reverse-proxy' &&
      !hostname?.startsWith('pv-*.')
    )
      return failure(
        'preview_pattern',
        'Link previews require a preview hostname pattern (pv-*.example.com).',
      );
    if (
      hostname &&
      !ingressHostnamePattern.test(hostname.replace(/^pv-\*\./, 'pv-test.'))
    )
      return failure(
        'invalid_hostname',
        'Configure a valid endpoint hostname.',
      );
    return { status, hostname, ephemeral };
  }

  async #ensure(entry: Entry) {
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
      this.#set(status);
      return;
    }
    if (
      name.startsWith('preview.') &&
      context.config.provider === 'reverse-proxy' &&
      !context.config.endpoints?.preview?.hostname?.startsWith('pv-*.')
    ) {
      this.#set({
        ...status,
        state: 'failed',
        reason:
          'Link previews require a preview hostname pattern (pv-*.example.com).',
      });
      return;
    }
    if (ephemeral && entry.active) return;
    const endpoint: IngressEndpoint = {
      name,
      audience,
      allow: status.allow,
      hostname,
      signal: AbortSignal.any([signal, this.#shutdown.signal, context.signal]),
    };
    let ensured = false;
    try {
      if (hostname && router.routes.has(hostname) && !entry.active)
        throw new IngressProviderError(
          'host_conflict',
          'Another endpoint uses this hostname.',
        );
      const result = ephemeral
        ? await provider.openLink!(endpoint)
        : await provider.ensure(endpoint);
      ensured = true;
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
        );
      endpoint.signal.throwIfAborted();
      if ('closed' in result)
        (result.closed as AbortSignal | undefined)?.throwIfAborted();
      if (entry.active) return;
      if (router.routes.has(url.hostname))
        throw new IngressProviderError(
          'host_conflict',
          'Another endpoint uses this hostname.',
        );
      const route = new Route(
        request,
        async (req: IncomingMessage) => {
          try {
            const verified = await provider.verify?.(req, endpoint);
            return allowedIdentity(context.config, endpoint.allow, verified);
          } catch {
            return undefined;
          }
        },
        context.config[
          'reverse-proxy'
        ]?.restricted?.identityHeader.toLowerCase(),
      );
      const closed = new AbortController();
      const active = {
        endpoint,
        route,
        closed,
        hostname: url.hostname,
        origin: url.origin,
        ephemeral: Boolean(ephemeral),
      };
      entry.active = active;
      router.routes.set(url.hostname, route);
      if ('closed' in result)
        (result.closed as AbortSignal | undefined)?.addEventListener(
          'abort',
          () => {
            if (entry.active === active)
              void this.#close(entry).catch(() => {});
          },
          { once: true, signal: closed.signal },
        );
      this.#set({
        ...status,
        state: 'published',
        url: route.url(url.origin, false),
      });
    } catch (error) {
      if (entry.active) await this.#deactivate(entry);
      else if (ensured) await this.#remove(endpoint, Boolean(ephemeral));
      this.#set({
        ...status,
        state: 'failed',
        reasonCode:
          error instanceof IngressProviderError ? error.code : 'ensure_failed',
        reason:
          error instanceof IngressProviderError
            ? this.#message(error)
            : 'The ingress provider could not publish this endpoint.',
      });
    }
  }

  #message(error: IngressProviderError) {
    return this.#locale === 'zh-TW'
      ? (error.zh ?? error.message)
      : error.message;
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
    } catch {
      this.#context?.log?.(
        'Ingress provider could not remove a publication. Its origin route was closed.',
      );
    }
  }

  async #deactivate(entry: Entry, unconfigured?: boolean) {
    const active = entry.active;
    if (!active) return;
    entry.active = undefined;
    active.route.close();
    active.closed.abort();
    this.#router?.routes.delete(active.hostname);
    await this.#remove(active.endpoint, active.ephemeral, unconfigured);
  }

  check() {
    return this.#enqueue(async () => {
      for (const entry of this.#entries.values()) await this.#ensure(entry);
    });
  }

  checks(): readonly CheckItem[] {
    return this.status().map(({ name, state, reason, url }) => ({
      id: 'ingress-' + name,
      title: name,
      status:
        state === 'failed' ? 'fail' : state === 'published' ? 'ok' : 'info',
      detail: reason ?? url ?? 'Configured.',
    }));
  }

  async providerChecks(): Promise<readonly CheckItem[]> {
    const context = this.#context;
    const provider = this.#provider;
    if (!context || !provider) return [];
    try {
      return await provider.checks(context);
    } catch (error) {
      return [
        {
          id: 'ingress-provider',
          title: 'Ingress provider',
          status: 'fail',
          detail:
            error instanceof IngressProviderError
              ? this.#message(error)
              : 'Ingress provider checks failed.',
        },
      ];
    }
  }

  #set(status: PublicationStatus) {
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
      for (const entry of this.#entries.values()) {
        await this.#deactivate(entry);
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
