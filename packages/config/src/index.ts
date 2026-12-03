import type {
  AgentInstanceConfig,
  AgentWebPolicy,
  JSONSchema,
  PlatformInstanceConfig,
  WebhookConfig,
} from '@tsugimori/plugin-sdk';

import {
  defaultWebhookListen,
  parseWebhookBaseUrl,
  parseWebhookListen,
} from '@tsugimori/plugin-sdk';
import { Ajv } from 'ajv';
import { readFileSync, watch as watchDirectory } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { isAbsolute, join } from 'node:path';

const schema: Record<string, unknown> = JSON.parse(
  readFileSync(
    new URL('../../../schema/tsugimori.schema.json', import.meta.url),
    'utf8',
  ),
) as Record<string, unknown>;

export const configFilename = 'tsugimori.json';
export const defaultRecordsMaxBytes = 2 * 1024 ** 3;

export class ConfigError extends Error {}

export interface BrowserSite {
  concurrent?: boolean;
  match: string;
  profile: string;
  route?: string;
}

export interface BrowserRouteConfig {
  command: [string, ...string[]];
  socks5: string;
}

export interface WebMediaConfig {
  cleanupDelayMs?: number;
  domains?: Record<string, string[]>;
  extractors?: string[];
  maxBytes?: number;
  timeoutMs?: number;
}

export interface Config {
  $schema?: string;
  agents: AgentInstanceConfig[];
  agentWeb?: Partial<AgentWebPolicy>;
  browser?: { controlUrl?: string; display: string; sites: BrowserSite[] };
  context: {
    recentMessages: number;
    summary?: {
      enabled?: boolean;
      maxBatchChars?: number;
      maxMessageChars?: number;
      maxMessages?: number;
      minIntervalMinutes?: number;
      minMessages?: number;
      model?: string;
      thinking?: string;
      timeoutMs?: number;
    };
  };
  defaultAgent?: string;
  exec?: { denyRead?: string[]; kind?: 'local-sandbox' };
  locale: 'en' | 'zh-TW';
  name?: string;
  notifications: { startup: boolean };
  owner: Record<string, string>;
  platforms: PlatformInstanceConfig[];
  plugins?: Record<string, Record<string, unknown>>;
  preview?: {
    maxTtlMinutes?: number;
    named?: {
      accessAud: string;
      accessTeam?: string;
      domain: string;
      listen?: string;
      ownerEmail?: string;
      ownerSub?: string;
      tokenEnv?: string;
      tunnelId: string;
      zoneId: string;
    };
  };
  records?: { maxBytes?: number };
  scheduler?: {
    highCostModels?: string[];
    maxActivePerUser?: number;
    minIntervalMinutes?: number;
  };
  stickers?: { model?: string };
  storage: { kind: 'sqlite'; path: string };
  timezone: string;
  web?: {
    accessAud?: string;
    accessTeam?: string;
    allowLocalWithoutAccess?: boolean;
    enabled?: boolean;
    listen?: string;
    media?: WebMediaConfig;
    ownerEmail?: string;
    ownerSub?: string;
    routes?: Record<string, BrowserRouteConfig>;
    toolDetails?: { enabled?: boolean; maxChars?: number };
    viewerEmails?: string[];
    viewerServiceTokens?: string[];
  };
  webhooks?: WebhookConfig;
}

export interface PluginKinds {
  agentKinds: ReadonlySet<string>;
  platformKinds: ReadonlySet<string>;
  pluginConfigSchemas?: ReadonlyMap<string, JSONSchema>;
}

export interface WorkspaceConfig {
  config: Config;
  warnings?: readonly string[];
}

export const noPluginKinds: PluginKinds = {
  agentKinds: new Set(),
  platformKinds: new Set(),
};

const ajv = new Ajv({
  allErrors: true,
  useDefaults: true,
});
ajv.addFormat('https-server-url', (value: string) => {
  const url = URL.parse(value);
  return Boolean(
    /^https:\/\//iu.test(value) &&
    url?.protocol === 'https:' &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash,
  );
});
const validate = ajv.compile<Config>(schema);

export function parseConfig(
  contents: string,
  kinds: PluginKinds = noPluginKinds,
  warn: (message: string) => void = () => {},
): Config {
  let value: unknown;
  try {
    value = JSON.parse(contents);
  } catch {
    throw new ConfigError('tsugimori.json is not valid JSON');
  }
  if (!validate(value)) {
    const details = validate.errors?.map(
      (error) => `${error.instancePath || '/'} ${error.keyword}`,
    );
    throw new ConfigError(`Invalid tsugimori.json: ${details?.join(', ')}`);
  }
  try {
    new Intl.DateTimeFormat('en', { timeZone: value.timezone });
  } catch {
    throw new ConfigError(
      'Invalid tsugimori.json: /timezone must be a valid time zone',
    );
  }
  checkEntries(value.platforms, kinds.platformKinds, 'platform');
  checkEntries(value.agents, kinds.agentKinds, 'agent');
  for (const [name, options] of Object.entries(value.plugins ?? {})) {
    const schema = kinds.pluginConfigSchemas?.get(name);
    if (schema === undefined)
      throw new ConfigError(`Unknown workspace plugin: ${name}`);
    const { enabled, ...settings } = options;
    if (enabled !== undefined && typeof enabled !== 'boolean')
      throw new ConfigError(
        `Invalid tsugimori.json: /plugins/${name}/enabled must be a boolean`,
      );
    const check = ajv.compile(schema);
    if (!check(settings)) {
      const details = check.errors?.map(
        (error) => `/plugins/${name}${error.instancePath} ${error.keyword}`,
      );
      throw new ConfigError(`Invalid tsugimori.json: ${details?.join(', ')}`);
    }
    value.plugins![name] = {
      ...settings,
      ...(enabled !== undefined && { enabled }),
    };
  }
  const routes = value.web?.routes ?? {};
  for (const [name, route] of Object.entries(routes)) {
    const path = `/web/routes/${name}`;
    if (!parseWebhookListen(route.socks5))
      throw new ConfigError(
        `Invalid tsugimori.json: ${path}/socks5 must use 127.0.0.1 or [::1] and a valid port`,
      );
    if (
      !isAbsolute(route.command[0]) ||
      route.command.some((arg) => arg.includes('\0'))
    )
      throw new ConfigError(
        `Invalid tsugimori.json: ${path}/command must start with an absolute executable path and contain valid arguments`,
      );
  }
  if (value.browser) validateBrowserSites(value.browser.sites, routes);
  if (value.webhooks) {
    value.webhooks.provider ??= 'manual';
    validateWebhookUrl(value.webhooks.publicBaseUrl, '/webhooks/publicBaseUrl');
    if (!parseWebhookListen(value.webhooks.listen))
      throw new ConfigError(
        'Invalid tsugimori.json: /webhooks/listen must use 127.0.0.1 or [::1] and a valid port',
      );
  }
  const legacy = legacyWebhookListen(value);
  for (const [index, entry] of value.platforms.entries()) {
    if (entry.kind !== 'line') continue;
    if (Object.hasOwn(entry, 'listen'))
      warn(
        index === legacy?.index
          ? `platforms/${index}/listen is used as webhooks.listen for this release; move it to webhooks.listen`
          : `platforms/${index}/listen is ignored; use webhooks.listen`,
      );
    if (Object.hasOwn(entry, 'publicUrl'))
      warn(
        `platforms/${index}/publicUrl is ignored; use webhooks.publicBaseUrl`,
      );
  }
  if (legacy && value.webhooks) value.webhooks.listen = legacy.listen;
  return value;
}

function validateBrowserSites(
  sites: BrowserSite[],
  routes: Readonly<Record<string, BrowserRouteConfig>>,
) {
  const hosts = new Set<string>();
  for (const [index, site] of sites.entries()) {
    const host = site.match.toLowerCase().replace(/\.$/u, '');
    const url = URL.parse(`https://${host}`);
    const path = `/browser/sites/${index}`;
    if (url?.hostname !== host || isIP(host))
      throw new ConfigError(
        `Invalid tsugimori.json: ${path}/match must be a domain name`,
      );
    if (hosts.has(host))
      throw new ConfigError(
        `Invalid tsugimori.json: ${path}/match duplicates ${host}`,
      );
    if (site.route !== undefined && !Object.hasOwn(routes, site.route))
      throw new ConfigError(
        `Invalid tsugimori.json: ${path}/route must name a configured web route`,
      );
    if (
      site.profile.toLowerCase() === 'anonymous' ||
      site.profile !== sites[0]?.profile
    )
      throw new ConfigError(
        `Invalid tsugimori.json: ${path}/profile must name the shared profile and cannot be anonymous`,
      );
    hosts.add(host);
    site.match = host;
  }
}

function legacyWebhookListen(config: Config) {
  if (config.webhooks?.listen !== undefined) return;
  const fallback = parseWebhookListen(defaultWebhookListen)!;
  for (const [index, entry] of config.platforms.entries()) {
    if (entry.kind !== 'line' || typeof entry.listen !== 'string') continue;
    const address = parseWebhookListen(entry.listen);
    if (
      address &&
      (address.host !== fallback.host || address.port !== fallback.port)
    )
      return { index, listen: entry.listen };
  }
}

export function webhookListen(config: Config) {
  return (
    config.webhooks?.listen ??
    legacyWebhookListen(config)?.listen ??
    defaultWebhookListen
  );
}

function validateWebhookUrl(value: unknown, path: string) {
  if (value !== undefined && !parseWebhookBaseUrl(value))
    throw new ConfigError(
      `Invalid tsugimori.json: ${path} must be an HTTPS base URL`,
    );
}

function checkEntries(
  entries: readonly AgentInstanceConfig[],
  kinds: ReadonlySet<string>,
  category: string,
) {
  const ids = new Set<string>();
  for (const [index, entry] of entries.entries()) {
    if (ids.has(entry.id))
      throw new ConfigError(`Duplicate ${category} id at index ${index}`);
    ids.add(entry.id);
    if (entry.enabled !== false && !kinds.has(entry.kind)) {
      throw new ConfigError(`Unknown ${category} kind at index ${index}`);
    }
  }
}

export async function loadSettings(
  workspace: string,
  kinds: PluginKinds = noPluginKinds,
) {
  const contents = await readFile(join(workspace, configFilename), 'utf8');
  return parseConfig(contents, kinds);
}

export async function loadConfig(
  workspace: string,
  kinds: PluginKinds = noPluginKinds,
): Promise<WorkspaceConfig> {
  const warnings: string[] = [];
  const config = parseConfig(
    await readFile(join(workspace, configFilename), 'utf8'),
    kinds,
    (warning) => warnings.push(warning),
  );
  return { config, warnings };
}

export function configuredOwner(
  config: Config,
  adapterId: string,
  kind?: string,
) {
  if (Object.hasOwn(config.owner, adapterId)) return config.owner[adapterId];
  if (kind && Object.hasOwn(config.owner, kind)) return config.owner[kind];
  return undefined;
}

export interface WatchOptions {
  debounceMs?: number;
  onConfig(config: WorkspaceConfig): void | Promise<void>;
  onError(error: unknown): void;
}

export function watch(
  workspace: string,
  kinds: PluginKinds,
  options: WatchOptions,
) {
  let timer: NodeJS.Timeout | undefined;
  let pending = Promise.resolve();
  let closed = false;

  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(() => {
      pending = pending.then(async () => {
        if (closed) return;
        try {
          const snapshot = await loadConfig(workspace, kinds);
          if (!closed) await options.onConfig(snapshot);
        } catch (error) {
          if (!closed) options.onError(error);
        }
      });
    }, options.debounceMs ?? 75);
  }

  const watcher = watchDirectory(workspace, (_event, filename) => {
    if (filename === null || filename === configFilename) schedule();
  });
  watcher.on('error', options.onError);
  schedule();

  return async function close() {
    closed = true;
    clearTimeout(timer);
    watcher.close();
    await pending;
  };
}

export { updateSettings } from './workspace-write.ts';
