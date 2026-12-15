import type {
  AgentInstanceConfig,
  AgentWebPolicy,
  IngressConfig,
  JSONSchema,
  PlatformInstanceConfig,
} from '@tsugimori/plugin-sdk';

import {
  defaultWebhookListen,
  isPlatformInstanceId,
  parseWebhookListen,
} from '@tsugimori/plugin-sdk';
import { Ajv } from 'ajv';
import { readFileSync, watch as watchDirectory } from 'node:fs';
import { isAbsolute } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { readSettings } from './workspace-write.ts';

const schema: Record<string, unknown> = JSON.parse(
  readFileSync(
    new URL('../../../schema/tsugimori.schema.json', import.meta.url),
    'utf8',
  ),
) as Record<string, unknown>;

export const configFilename = 'tsugimori.json';
export const defaultRecordsMaxBytes = 2 * 1024 ** 3;
export const defaultUpdateCheckMinutes = 60;
export const minUpdateCheckMinutes = 5;
export const sandboxNetworkModes = [
  'strict',
  'allowlist',
  'auto-approve',
  'open',
] as const;
export type SandboxNetworkMode = (typeof sandboxNetworkModes)[number];

export class ConfigError extends Error {}

export interface WebRouteConfig {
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

export interface ApprovalReviewConfig {
  agent?: string;
  model?: string;
  timeoutMs?: number;
}

/**
 * Background reply review. A present block turns it on. `agent` and `model`
 * pick who reviews; `ticket` is the ticket that collects the framework
 * problems it finds; `weeklyBudgetUsd` caps what its runs may cost over the
 * last 7 days.
 */
export interface ReplyReviewConfig {
  agent?: string;
  model?: string;
  ticket?: number;
  weeklyBudgetUsd?: number;
}

/** `keep` leaves a task's progress lines in the chat; `delete` removes the message when the task ends. */
export type ProgressKeep = 'delete' | 'keep';

export interface TasksConfig {
  /** `enabled: false` turns classification off, so every such mention starts a parallel task. */
  classifier?: { enabled?: boolean; model?: string };
  progress?: { keep?: ProgressKeep };
}

export interface Config {
  $schema?: string;
  agents: AgentInstanceConfig[];
  agentWeb?: Partial<AgentWebPolicy>;
  approvals?: { review?: ApprovalReviewConfig };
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
  exec?: {
    denyRead?: string[];
    idleMinutes?: number;
    /** Backends in order of preference; the first one whose checks pass runs. */
    kind: ('local-sandbox' | 'podman')[];
    limits?: { memoryMiB?: number; pids?: number };
    network?: { mode?: SandboxNetworkMode };
  };
  ingress?: IngressConfig;
  locale: 'en' | 'zh-TW';
  name?: string;
  notifications: {
    /**
     * Where a card or prompt that a chat request sends to the owner's DM goes:
     * the primary platform, or the platform of the request.
     */
    privatePlatform: 'origin' | 'primary';
    startup: boolean;
  };
  /**
   * Owner user IDs per platform instance ID or kind, without duplicates. The
   * file may give one ID or a list; the first ID is the primary owner.
   */
  owner: Record<string, string[]>;
  platforms: PlatformInstanceConfig[];
  plugins?: Record<string, Record<string, unknown>>;
  preview?: {
    maxTtlMinutes?: number;
  };
  records?: { maxBytes?: number };
  replyReview?: ReplyReviewConfig;
  /**
   * Per-runner settings by runner ID. `shareHostGh` gives the runner's
   * `pr` jobs the gateway host's `gh` token; off unless set.
   */
  runners?: Record<string, { shareHostGh?: boolean }>;
  scheduler?: {
    highCostModels?: string[];
    maxActivePerUser?: number;
    minIntervalMinutes?: number;
  };
  stickers?: { model?: string };
  storage: { kind: 'sqlite'; path: string };
  tasks?: TasksConfig;
  /** `staleDays`: idle days after which `/tickets stale` lists an open ticket (default 7). */
  tickets?: { staleDays?: number };
  timezone: string;
  update?: { checkMinutes: number };
  web?: {
    allowLocalWithoutAccess?: boolean;
    enabled?: boolean;
    listen?: string;
    media?: WebMediaConfig;
    routes?: Record<string, WebRouteConfig>;
    toolDetails?: { enabled?: boolean; maxChars?: number };
  };
}

export interface PluginKinds {
  agentKinds: ReadonlySet<string>;
  platformKinds: ReadonlySet<string>;
  pluginConfigSchemas?: ReadonlyMap<string, JSONSchema>;
  pluginConfigValidators?: ReadonlyMap<
    string,
    (
      options: Record<string, unknown>,
      context: { webRouteNames: readonly string[] },
    ) => string | void
  >;
}

export interface WorkspaceConfig {
  config: Config;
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
/** The file form of the config, where an owner may be a single ID. */
type ConfigFile = Omit<Config, 'owner'> & {
  owner: Record<string, string | string[]>;
};
const validate = ajv.compile<ConfigFile>(schema);

export function parseConfig(
  contents: string,
  kinds: PluginKinds = noPluginKinds,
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
  const config: Config = {
    ...value,
    owner: Object.fromEntries(
      Object.entries(value.owner).map(([key, ids]) => [
        key,
        [...new Set(typeof ids === 'string' ? [ids] : ids)],
      ]),
    ),
  };
  checkEntries(value.platforms, kinds.platformKinds, 'platform');
  checkEntries(value.agents, kinds.agentKinds, 'agent');
  for (const [index, { id, kind }] of value.platforms.entries())
    if (!isPlatformInstanceId(kind, id))
      throw new ConfigError(
        `Invalid tsugimori.json: /platforms/${index}/id must be ${kind}-<name>, where the name uses letters, digits, _, ., or -`,
      );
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
  const webRouteNames = Object.keys(routes);
  for (const [name, options] of Object.entries(value.plugins ?? {})) {
    const issue = kinds.pluginConfigValidators?.get(name)?.(options, {
      webRouteNames,
    });
    if (issue)
      throw new ConfigError(`Invalid tsugimori.json: /plugins/${name}${issue}`);
  }
  if (value.ingress) {
    for (const key of ['listen', 'webhookListen'] as const) {
      if (!parseWebhookListen(value.ingress[key]))
        throw new ConfigError(
          `Invalid tsugimori.json: /ingress/${key} must use 127.0.0.1 or [::1] and a valid port`,
        );
    }
    for (const endpoint of Object.values(value.ingress.endpoints ?? {})) {
      if (endpoint.hostname)
        endpoint.hostname = endpoint.hostname.toLowerCase();
      if (endpoint.allow)
        endpoint.allow = [
          ...new Set(endpoint.allow.map((id) => id.toLowerCase())),
        ];
    }
  }
  return config;
}

/** The file form of one owner entry: a single ID, or the list. */
export function ownerEntry(ids: readonly string[]) {
  return ids.length === 1 ? ids[0]! : [...ids];
}

/**
 * The file text for a config. An owner list with one ID is written as that ID,
 * so a single-owner file keeps its form.
 */
export function serializeConfig(config: Config) {
  const file: ConfigFile = {
    ...config,
    owner: Object.fromEntries(
      Object.entries(config.owner).map(([key, ids]) => [key, ownerEntry(ids)]),
    ),
  };
  return JSON.stringify(file, null, 2) + '\n';
}

export function webhookListen(config: Config) {
  return config.ingress?.webhookListen ?? defaultWebhookListen;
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
  return readSettings(workspace, kinds);
}

export async function loadConfig(
  workspace: string,
  kinds: PluginKinds = noPluginKinds,
): Promise<WorkspaceConfig> {
  return { config: await readSettings(workspace, kinds) };
}

/**
 * The configured owner IDs of a platform instance, primary owner first: its
 * own entry, or else the entry for its kind.
 */
export function configuredOwners(
  config: Config,
  adapterId: string,
  kind?: string,
): readonly string[] | undefined {
  if (Object.hasOwn(config.owner, adapterId)) return config.owner[adapterId];
  if (kind && Object.hasOwn(config.owner, kind)) return config.owner[kind];
  return undefined;
}

export interface WatchOptions {
  /**
   * The configuration the caller already applied. The first check, which
   * catches edits made before the watcher started, skips `onConfig` while the
   * file still matches it and no save has happened since the watcher started.
   */
  current?: WorkspaceConfig;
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
  let current = options.current;

  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(() => {
      pending = pending.then(async () => {
        if (closed) return;
        const unchanged = current;
        current = undefined;
        try {
          const snapshot = await loadConfig(workspace, kinds);
          if (unchanged && isDeepStrictEqual(snapshot, unchanged)) return;
          if (!closed) await options.onConfig(snapshot);
        } catch (error) {
          if (!closed) options.onError(error);
        }
      });
    }, options.debounceMs ?? 75);
  }

  const watcher = watchDirectory(workspace, (_event, filename) => {
    if (filename !== null && filename !== configFilename) return;
    // A save always reloads, even when it keeps the content.
    current = undefined;
    schedule();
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
