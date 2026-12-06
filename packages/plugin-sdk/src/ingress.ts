import type { IncomingMessage } from 'node:http';

import type { PluginFactoryContext } from './index.ts';
import type { CheckItem, CommandRunner, SetupStep } from './setup.ts';

export type Audience = 'public' | 'link' | 'restricted';

export interface IngressOwner {
  email?: string;
  serviceToken?: string;
  sub?: string;
}

export interface IngressIdentity {
  id: string;
  kind: 'owner' | 'email' | 'service-token';
}

/** Claims authenticated by the provider, before applying the workspace allow list. */
export interface VerifiedIdentity {
  email?: string;
  serviceToken?: string;
  sub?: string;
}

export interface IngressEndpointConfig {
  allow?: string[];
  hostname?: string;
}

export interface IngressConfig {
  cloudflare?: {
    accessTeam?: string;
    accountId?: string;
    previewDomain?: string;
    tokenEnv?: string;
    tunnelId?: string;
    zoneId?: string;
  };
  endpoints?: Record<string, IngressEndpointConfig>;
  listen?: string;
  owner?: IngressOwner;
  provider?: string;
  webhookListen?: string;
}

export interface PublicationRequest {
  audience: Audience;
  defaultAllow?: readonly string[];
  /** Loopback address of the service. Defaults to 127.0.0.1. */
  host?: string;
  name: string;
  path?: string;
  port: number;
  protocol?: 'http:' | 'https:';
  signal: AbortSignal;
  until?: Date;
}

export interface Publication {
  readonly allow: readonly string[];
  readonly audience: Audience;
  close(): Promise<void>;
  readonly closed: AbortSignal;
  identity(req: IncomingMessage): IngressIdentity | undefined;
  readonly url: string;
}

export interface PublicationStatus {
  allow: readonly string[];
  audience?: Audience;
  name: string;
  reason?: string;
  reasonCode?: string;
  retryAt?: number;
  state: 'unconfigured' | 'failed' | 'ready' | 'published';
  url?: string;
}

export interface Ingress {
  onChange(listener: () => void): () => void;
  publish(request: PublicationRequest): Promise<Publication | undefined>;
  status(): readonly PublicationStatus[];
}

export interface IngressEndpoint {
  allow: readonly string[];
  audience: Audience;
  hostname?: string;
  name: string;
  signal: AbortSignal;
}

export interface IngressProviderContext extends PluginFactoryContext {
  config: Readonly<IngressConfig>;
  fetch: typeof globalThis.fetch;
  listen: string;
  log?(message: string): void;
  retainedHostnames?: readonly string[];
  runCommand: CommandRunner;
  signal: AbortSignal;
}

export interface IngressProvider {
  audiences(config: Readonly<IngressConfig>): readonly Audience[];
  checks(ctx: IngressProviderContext): Promise<readonly CheckItem[]>;
  closeLink?(endpoint: IngressEndpoint): Promise<void>;
  credentialNames?(config: Readonly<IngressConfig>): readonly string[];
  ensure(endpoint: IngressEndpoint): Promise<{ url: string }>;
  id: string;
  openLink?(
    endpoint: IngressEndpoint,
  ): Promise<{ closed?: AbortSignal; url: string }>;
  remove(
    endpoint: IngressEndpoint,
    options?: { unconfigured?: boolean },
  ): Promise<void>;
  setupSteps: readonly SetupStep[];
  start(ctx: IngressProviderContext): Promise<void>;
  stop(): Promise<void>;
  verify?(
    req: IncomingMessage,
    endpoint: IngressEndpoint,
  ): Promise<VerifiedIdentity | undefined>;
}

export const defaultIngressListen = '127.0.0.1:8788';
export const ingressIdentityHeader = 'x-tsugimori-ingress-identity';
export const serviceTokenPattern = /^[a-f0-9]{32}\.access$/;
export const ingressEmailPattern = /^[^\s@]+@[^\s@]+$/;
export const ingressHostnamePattern =
  /^(?=.{1,253}$)[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?(?:\.[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?)+$/i;

export class IngressProviderError extends Error {
  readonly code: string;
  readonly apiCode?: number;
  readonly apiMessage?: string;
  readonly retryAfterMs?: number;
  readonly zh?: string;

  constructor(
    code: string,
    message: string,
    zh?: string,
    options?: {
      apiCode?: number;
      apiMessage?: string;
      /** The underlying error, such as a network failure, for logs. */
      cause?: unknown;
      retryAfterMs?: number;
    },
  ) {
    super(
      message,
      options?.cause === undefined ? undefined : { cause: options.cause },
    );
    this.code = code;
    this.apiCode = options?.apiCode;
    this.apiMessage = options?.apiMessage;
    this.retryAfterMs = options?.retryAfterMs;
    this.zh = zh;
  }
}
