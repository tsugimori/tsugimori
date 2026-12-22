import type { Config } from '@tsugimori/config';
import type { ScheduleRecord, Store } from '@tsugimori/storage';
import type { Dirent } from 'node:fs';

import { configFilename } from '@tsugimori/config';
import { platformGuidesDirectory } from '@tsugimori/context';
import {
  adapterDirectory,
  adaptersDirectory,
  chatConfigDirectory,
  chatMemoryDirectory,
  credentialKey,
  installationRuntimeDirectory,
  isInstanceId,
  isPlatformInstanceId,
  pathId,
  platformInstanceId,
  SetupError,
} from '@tsugimori/plugin-sdk';
import {
  adapterIdRewriter,
  agentIdRewriter,
  workAdapterId,
} from '@tsugimori/storage';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmod,
  cp,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  rmdir,
  stat,
  writeFile,
} from 'node:fs/promises';
import { createConnection } from 'node:net';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';

import type { Logger } from './hooks.ts';

import {
  chatSettingsFileMigration,
  migrateChatSettingsFiles,
} from './chat-settings-migration.ts';
import { describeError } from './errors.ts';
import { logToStderr } from './hooks.ts';
import {
  memorySectionsMigration,
  migrateMemorySections,
} from './memory-sections-migration.ts';
import { grantIdentity, permissionsFilename, userKey } from './operators.ts';
import { sandboxEgressFilename } from './sandbox-egress.ts';
import {
  baseManifestFilename,
  chatManifestsFilename,
} from './sandbox-packages.ts';
import { systemMessages } from './system-messages.ts';
import { originGrantee } from './tickets.ts';

export const workspaceLayoutMigration = 'workspace-layout';
export const execKindListMigration = 'exec-kind-list';
export const claudeCliVersionMigration = 'claude-cli-version';

/** Database backups kept in `data/backups/` after the migration. */
export const keptDatabaseBackups = 10;

type MigrationStore = Pick<
  Store,
  | 'backup'
  | 'dataMigrationApplied'
  | 'deleteAgentSessions'
  | 'getTicket'
  | 'listOperatorSchedules'
  | 'recordDataMigration'
  | 'renameAdapters'
  | 'renameAgents'
  | 'updateSchedule'
> & { close(): void };

interface Options {
  log?: Logger;
  now?: () => number;
  openStore(path: string): MigrationStore;
}

interface RawPlatform {
  [key: string]: unknown;
  id?: unknown;
  kind?: unknown;
}

interface RawConfig {
  [key: string]: unknown;
  agents?: RawPlatform[];
  approvals?: { review?: { agent?: unknown } };
  defaultAgent?: unknown;
  exec?: { kind?: unknown };
  locale?: unknown;
  owner?: Record<string, unknown>;
  platforms?: RawPlatform[];
  plugins?: Record<string, Record<string, unknown>>;
  replyReview?: { agent?: unknown };
  storage?: { path?: unknown };
}

type Rewriter = ReturnType<typeof adapterIdRewriter>;

const hostedMediaFile = /^[A-Za-z0-9_-]{32}(?:\.json)?$/;
const sqliteHeader = Buffer.from('SQLite format 3\0');

function missing(error: unknown) {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

async function entries(directory: string): Promise<Dirent[]> {
  try {
    return await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (missing(error)) return [];
    throw error;
  }
}

async function present(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if (missing(error)) return;
    throw error;
  }
}

function decoded(name: string) {
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

function localeOf(config: RawConfig): Config['locale'] {
  return config.locale === 'zh-TW' ? 'zh-TW' : 'en';
}

/**
 * Moves a file or directory. When the target directory exists, the source
 * entries move into it one by one. A file that exists in both places stops
 * the migration instead of overwriting either copy.
 */
async function moveInto(source: string, target: string) {
  const from = await present(source);
  if (!from) return;
  if (source === target) return;
  const to = await present(target);
  if (!to) {
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await rename(source, target);
    return;
  }
  if (!from.isDirectory() || !to.isDirectory())
    throw new Error(`Both ${source} and ${target} exist`);
  for (const entry of await entries(source))
    await moveInto(join(source, entry.name), join(target, entry.name));
  await rmdir(source);
}

async function removeEmptyDirectory(path: string) {
  try {
    await rmdir(path);
  } catch (error) {
    if (missing(error)) return;
    throw new Error(`Expected ${path} to be empty after the migration`, {
      cause: error,
    });
  }
}

/** Replaces a file atomically, keeping the mode of an existing file. */
async function writeAtomically(path: string, text: string) {
  const mode = ((await present(path))?.mode ?? 0o600) & 0o777;
  const temporary = join(dirname(path), `.tsugimori-${randomUUID()}`);
  try {
    await writeFile(temporary, text, { flag: 'wx', mode });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

function writeJson(path: string, value: unknown) {
  return writeAtomically(path, JSON.stringify(value, null, 2) + '\n');
}

/** The new ID for an instance: `<kind>-<name>` without `:`. */
export function migratedPlatformId(id: string, kind?: string) {
  if (kind !== undefined && isPlatformInstanceId(kind, id)) return id;
  // An ID that already starts with its kind, in any case and with `:` or
  // `-`, keeps only the name: `LINE-6cfb83` becomes `line-6cfb83`.
  const name =
    (kind === undefined
      ? id
      : id.replace(
          new RegExp(
            `^${kind.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}[:-]`,
            'iu',
          ),
          '',
        )) || id;
  const safe = name.replace(/[^A-Za-z0-9_.-]/gu, '-').replace(/^[.-]/u, '_');
  return kind === undefined ? safe : platformInstanceId(kind, safe);
}

/** The directory name earlier releases used for a chat or adapter ID. */
function earlierPathId(id: string) {
  return pathId(id).replaceAll('%3A', ':');
}

async function isSqliteFile(path: string) {
  const file = await open(path, 'r').catch(() => undefined);
  if (!file) return false;
  try {
    const header = Buffer.alloc(sqliteHeader.length);
    const { bytesRead } = await file.read(header, 0, header.length, 0);
    return bytesRead === header.length && header.equals(sqliteHeader);
  } finally {
    await file.close();
  }
}

function readRawConfig(text: string) {
  try {
    return JSON.parse(text) as RawConfig;
  } catch {
    // Configuration loading reports the invalid file.
    return;
  }
}

async function readConfigText(workspace: string) {
  try {
    return await readFile(join(workspace, configFilename), 'utf8');
  } catch (error) {
    if (missing(error)) return;
    throw error;
  }
}

/**
 * Stops a command other than `start` on a workspace that still lists platform
 * IDs from earlier releases, because only the gateway start converts it.
 */
export async function requireCurrentWorkspaceLayout(workspace: string) {
  const text = await readConfigText(workspace);
  const config = text === undefined ? undefined : readRawConfig(text);
  if (
    typeof config?.exec?.kind === 'string' ||
    config?.platforms?.some(
      ({ id, kind }) =>
        typeof id === 'string' &&
        typeof kind === 'string' &&
        !isPlatformInstanceId(kind, id),
    ) ||
    (Array.isArray(config?.agents) &&
      config.agents.some(
        (entry) =>
          (typeof entry?.id === 'string' && !isInstanceId(entry.id)) ||
          // Moved to `plugins["agent-claude-sdk"].cliVersion`.
          (entry?.kind === 'claude-sdk' && 'version' in entry),
      ))
  )
    throw new SetupError(
      systemMessages(localeOf(config)).workspaceLayout.startOnce,
    );
}

/** The old ID -> new ID map that the migration saves before it changes anything. */
function renameMapPath(workspace: string) {
  return join(
    workspace,
    'data',
    'migrations',
    `${workspaceLayoutMigration}.json`,
  );
}

/** The database copy taken once before the migration changes anything. */
function workspaceLayoutBackupPath(workspace: string) {
  return join(
    workspace,
    'data',
    'backups',
    workspaceLayoutMigration,
    'tsugimori.db',
  );
}

/**
 * What the migration saves before it changes anything: the platform and
 * agent ID maps, and whether the database renames may have started. Until
 * they may have, every attempt takes the pre-migration backup again; after
 * that the backup is never replaced.
 */
interface SavedState {
  agents: ReadonlyMap<string, string>;
  databaseRenamesStarted: boolean;
  renames: ReadonlyMap<string, string>;
}

function idMap(path: string, value: unknown, name: string) {
  if (value === undefined) return new Map<string, string>();
  if (
    !value ||
    typeof value !== 'object' ||
    Object.values(value).some((to) => typeof to !== 'string')
  )
    throw new Error(`${path} has no valid ${name}`);
  return new Map(Object.entries(value as Record<string, string>));
}

async function savedState(workspace: string): Promise<SavedState> {
  const path = renameMapPath(workspace);
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (missing(error))
      return {
        agents: new Map(),
        databaseRenamesStarted: false,
        renames: new Map(),
      };
    throw error;
  }
  const value = JSON.parse(text) as {
    agents?: unknown;
    databaseRenamesStarted?: unknown;
    renames?: unknown;
  };
  if (value.renames === undefined)
    throw new Error(`${path} has no valid renames`);
  return {
    agents: idMap(path, value.agents, 'agents'),
    databaseRenamesStarted: value.databaseRenamesStarted === true,
    renames: idMap(path, value.renames, 'renames'),
  };
}

async function saveState(workspace: string, state: SavedState) {
  await mkdir(dirname(renameMapPath(workspace)), {
    recursive: true,
    mode: 0o700,
  });
  await writeJson(renameMapPath(workspace), {
    renames: Object.fromEntries(state.renames),
    agents: Object.fromEntries(state.agents),
    databaseRenamesStarted: state.databaseRenamesStarted,
  });
}

/** Earlier releases allowed `:` in agent IDs; it becomes `-`. */
export function migratedAgentId(id: string) {
  return id.replaceAll(':', '-');
}

/**
 * Converts a workspace to the current layout once, before the configuration
 * is loaded:
 *
 * - platform IDs become `<kind>-<name>` in the database, `tsugimori.json`,
 *   permission and sandbox files, credential names, operator grant
 *   identities, and memory notes;
 * - agent IDs with `:` use `-` instead in the database, `tsugimori.json`,
 *   chat agent settings, `agents/<id>/`, and credential names;
 * - each platform's credential home, hosted media, and adapter state move to
 *   `data/adapters/<id>/home`, `media`, and `state`;
 * - chat directories and person memory files use the current path encoding,
 *   and agent sessions of chats whose directory moved are cleared;
 * - `platforms/` becomes `platform-guides/`, the stale `data/.remove/`
 *   socket directory is removed, and managed Codex releases move from the
 *   workspace `runtime/` to the installation's `runtime/`;
 * - stray database copies move into `data/backups/`, which keeps the newest
 *   ten plain database backups once the migration is recorded.
 *
 * The rename maps are saved to `data/migrations/workspace-layout.json` before
 * anything changes. Every attempt backs up the database again until the saved
 * file records, just before the first database commit, that the renames may
 * have started; a failure after that point keeps the backup. Each step can run
 * again, so a failed run is logged in full and retried on the next start.
 * The database renames come from the saved map, so a database restored from
 * before the migration converges even when the files are already converted.
 * `tsugimori.json` is rewritten last.
 *
 * Afterwards, and recorded separately as `chat-settings-file`, each chat's
 * `.config/agents.json` becomes `.config/settings.json`; see
 * `migrateChatSettingsFiles`. Then, recorded as `memory-sections`, memory
 * files without section headings get one; see `migrateMemorySections`.
 *
 * The caller must hold the workspace gateway socket, so no current gateway
 * runs. A gateway of an earlier release listens on `data/.remove/`; the
 * migration refuses to run while it answers.
 */
export async function migrateWorkspaceLayout(
  workspace: string,
  { log = logToStderr, now = Date.now, openStore }: Options,
) {
  const text = await readConfigText(workspace);
  const config = text === undefined ? undefined : readRawConfig(text);
  if (!config) return;
  const data = join(workspace, 'data');
  const database = databasePath(workspace, config);
  let recorded = false;
  try {
    // Before the database opens, so an earlier gateway's database stays untouched.
    if (await earlierGatewayRunning(data))
      throw new SetupError(
        systemMessages(localeOf(config)).workspaceLayout.earlierGateway,
      );
    await mkdir(dirname(database), { recursive: true });
    const store = openStore(database);
    try {
      if (!store.dataMigrationApplied(workspaceLayoutMigration)) {
        await migrate(workspace, config, database, store, log);
        store.recordDataMigration(workspaceLayoutMigration, now());
        recorded = true;
        log({ level: 'info', event: 'workspace.layout_migrated' });
      }
      // After the layout migration, which rewrites the earlier file in place.
      if (!store.dataMigrationApplied(chatSettingsFileMigration)) {
        await migrateChatSettingsFiles(workspace, log);
        store.recordDataMigration(chatSettingsFileMigration, now());
        log({ level: 'info', event: 'workspace.chat_settings_migrated' });
      }
      if (!store.dataMigrationApplied(memorySectionsMigration)) {
        await migrateMemorySections(workspace, localeOf(config), log);
        store.recordDataMigration(memorySectionsMigration, now());
      }
    } finally {
      store.close();
    }
  } catch (error) {
    log({
      level: 'error',
      event: 'workspace.layout_migration_failed',
      error: describeError(error),
    });
    throw error;
  }
  if (!recorded) return;
  // Only now: until the migration is recorded, its backup must survive.
  try {
    const removed = await pruneDatabaseBackups(
      join(data, 'backups'),
      keptDatabaseBackups,
    );
    if (removed.length)
      log({
        level: 'info',
        event: 'workspace.backups_pruned',
        reason: removed.join(', '),
      });
  } catch (error) {
    log({
      level: 'error',
      event: 'workspace.backups_prune_failed',
      error: describeError(error),
    });
  }
}

/**
 * Converts `exec.kind` in `tsugimori.json` from one backend name to the
 * ordered backend list, keeping exactly the configured backend: `"podman"`
 * becomes `["podman"]`. Recorded as a data migration, so it runs once.
 * Runs at gateway start after {@link migrateWorkspaceLayout}, before the
 * configuration is validated.
 */
export async function migrateExecKindList(
  workspace: string,
  { log = logToStderr, now = Date.now, openStore }: Options,
) {
  const text = await readConfigText(workspace);
  const config = text === undefined ? undefined : readRawConfig(text);
  if (!config) return;
  const database = databasePath(workspace, config);
  try {
    await mkdir(dirname(database), { recursive: true });
    const store = openStore(database);
    try {
      if (store.dataMigrationApplied(execKindListMigration)) return;
      const kind = config.exec?.kind;
      if (typeof kind === 'string') {
        config.exec!.kind = [kind];
        await writeJson(join(workspace, configFilename), config);
      }
      store.recordDataMigration(execKindListMigration, now());
      log({
        level: 'info',
        event: 'workspace.exec_kind_migrated',
        ...(typeof kind === 'string' && { kind }),
      });
    } finally {
      store.close();
    }
  } catch (error) {
    log({
      level: 'error',
      event: 'workspace.exec_kind_migration_failed',
      error: describeError(error),
    });
    throw error;
  }
}

/**
 * Moves `version` off the `claude-sdk` agents in `tsugimori.json`, where
 * nothing read it, to `plugins["agent-claude-sdk"].cliVersion`, which picks
 * the Claude CLI the gateway and runners run. With several values the
 * default agent's wins, then the first agent's; a `cliVersion` already set
 * is kept. Codex agents keep their `version`, which pins the Codex CLI.
 * Recorded as a data migration, so it runs once, before the configuration
 * is validated.
 */
export async function migrateClaudeCliVersion(
  workspace: string,
  { log = logToStderr, now = Date.now, openStore }: Options,
) {
  const text = await readConfigText(workspace);
  const config = text === undefined ? undefined : readRawConfig(text);
  if (!config) return;
  const database = databasePath(workspace, config);
  try {
    await mkdir(dirname(database), { recursive: true });
    const store = openStore(database);
    try {
      if (store.dataMigrationApplied(claudeCliVersionMigration)) return;
      const claude = (Array.isArray(config.agents) ? config.agents : []).filter(
        (agent) => agent?.kind === 'claude-sdk' && 'version' in agent,
      );
      const chosen =
        claude.find((agent) => agent.id === config.defaultAgent) ?? claude[0];
      const version = chosen?.version;
      if (claude.length) {
        const plugins = (config.plugins ??= {});
        const options = (plugins['agent-claude-sdk'] ??= {});
        if (typeof version === 'string' && options.cliVersion === undefined)
          options.cliVersion = version;
        for (const agent of claude) delete agent.version;
        await writeJson(join(workspace, configFilename), config);
      }
      store.recordDataMigration(claudeCliVersionMigration, now());
      log({
        level: 'info',
        event: 'workspace.claude_cli_version_migrated',
        ...(typeof version === 'string' && { reason: version }),
      });
    } finally {
      store.close();
    }
  } catch (error) {
    log({
      level: 'error',
      event: 'workspace.claude_cli_version_migration_failed',
      error: describeError(error),
    });
    throw error;
  }
}

function databasePath(workspace: string, config: RawConfig) {
  return resolve(
    workspace,
    typeof config.storage?.path === 'string'
      ? config.storage.path
      : join('data', 'tsugimori.db'),
  );
}

/** Whether a gateway of an earlier release answers on its socket. */
async function earlierGatewayRunning(data: string) {
  const directory = join(data, '.remove');
  let path = join(directory, 'gateway.sock');
  if (!(await present(path))?.isSocket()) return false;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  if (Buffer.byteLength(path) >= 104) {
    // Earlier releases reached long socket paths only through /proc on Linux.
    if (process.platform !== 'linux') return false;
    handle = await open(directory, 'r');
    path = `/proc/self/fd/${handle.fd}/gateway.sock`;
  }
  try {
    return await new Promise<boolean>((resolve, reject) => {
      const socket = createConnection(path);
      socket.once('connect', () => {
        socket.destroy();
        resolve(true);
      });
      socket.once('error', (error) => {
        if (
          'code' in error &&
          (error.code === 'ECONNREFUSED' || error.code === 'ENOENT')
        )
          resolve(false);
        else reject(error);
      });
    });
  } finally {
    await handle?.close();
  }
}

/**
 * Old ID -> new ID for configured platforms and for leftover files of
 * platforms that are no longer configured, merged into the saved map.
 */
async function platformIds(workspace: string, config: RawConfig) {
  const data = join(workspace, 'data');
  const saved = await savedState(workspace);
  const ids = new Map(saved.renames);
  // An ID that the saved map produced is already converted.
  const converted = new Set(saved.renames.values());
  // Legacy directories under a converted ID merge into its new directories.
  const merged = new Set<string>();
  const add = (id: string, kind?: string) => {
    if (ids.has(id)) return;
    if (!converted.has(id)) ids.set(id, migratedPlatformId(id, kind));
    else if (kind === undefined) {
      ids.set(id, id);
      merged.add(id);
    }
  };
  for (const entry of config.platforms ?? [])
    if (typeof entry.id === 'string' && typeof entry.kind === 'string')
      add(entry.id, entry.kind);
  for (const { name } of await entries(join(data, 'platforms'))) add(name);
  for (const directory of ['hosted-media', 'platform-line'])
    for (const { name } of await entries(join(data, directory)))
      if (name.startsWith('adapter-'))
        add(decoded(name.slice('adapter-'.length)));
  checkCollisions('Platform', ids, merged);
  const renames = new Map([...ids].filter(([from, to]) => from !== to));

  const agents = new Map(saved.agents);
  const convertedAgents = new Set(saved.agents.values());
  const addAgent = (id: string) => {
    if (!agents.has(id) && !convertedAgents.has(id))
      agents.set(id, migratedAgentId(id));
  };
  for (const entry of Array.isArray(config.agents) ? config.agents : [])
    if (typeof entry?.id === 'string') addAgent(entry.id);
  checkCollisions('Agent', agents, new Set());
  const agentRenames = new Map([...agents].filter(([from, to]) => from !== to));

  const state: SavedState = {
    agents: agentRenames,
    databaseRenamesStarted: saved.databaseRenamesStarted,
    renames,
  };
  if (
    [...renames].some(([from, to]) => saved.renames.get(from) !== to) ||
    [...agentRenames].some(([from, to]) => saved.agents.get(from) !== to)
  )
    await saveState(workspace, state);
  return { ids, state };
}

/** Two IDs that would become one stop the migration, except legacy merges. */
function checkCollisions(
  name: string,
  ids: ReadonlyMap<string, string>,
  merged: ReadonlySet<string>,
) {
  const targets = new Map<string, string>();
  for (const [from, to] of ids) {
    if (merged.has(from)) continue;
    const other = targets.get(to);
    if (other !== undefined)
      throw new Error(
        `${name} IDs ${JSON.stringify(other)} and ${JSON.stringify(from)} both become ${JSON.stringify(to)}`,
      );
    targets.set(to, from);
  }
}

async function migrate(
  workspace: string,
  config: RawConfig,
  database: string,
  store: MigrationStore,
  log: Logger,
) {
  const data = join(workspace, 'data');
  const legacyHomes = join(data, 'platforms');
  const legacyMedia = join(data, 'hosted-media');
  const legacyLine = join(data, 'platform-line');

  // 1. Save the rename maps, then back up the database. Until the saved file
  // records that the database renames may have started, each attempt
  // replaces the backup with a fresh copy; after that it is never replaced.
  const { ids, state } = await platformIds(workspace, config);
  const { agents, renames } = state;
  const rewrite = adapterIdRewriter(renames);
  const agentRewrite = agentIdRewriter(agents);
  const backup = workspaceLayoutBackupPath(workspace);
  if (!state.databaseRenamesStarted) {
    await mkdir(dirname(backup), { recursive: true, mode: 0o700 });
    const partial = backup + '.partial';
    await rm(partial, { force: true });
    store.backup(partial);
    await rename(partial, backup);
    log({ level: 'info', event: 'workspace.layout_backup', target: backup });
    await saveState(workspace, { ...state, databaseRenamesStarted: true });
  }

  // 2. Platform and agent IDs in the database, operator grants, and agent
  // sessions. Each is idempotent, so a later attempt finishes them.
  let changed;
  try {
    changed = store.renameAdapters(renames);
  } catch (error) {
    // Its one transaction rolled back, so nothing has changed yet.
    if (!state.databaseRenamesStarted)
      try {
        await saveState(workspace, state);
      } catch (failure) {
        throw new AggregateError(
          [error, failure],
          'The database renames failed, and the saved migration state could not be reset',
          { cause: error },
        );
      }
    throw error;
  }
  const agentRows = store.renameAgents(agents);
  const grants = renameOperatorGrants(store, renames);
  log({
    level: 'info',
    event: 'workspace.layout_ids',
    reason: JSON.stringify({
      ids: Object.fromEntries(renames),
      agents: Object.fromEntries(agents),
      rows: changed,
      agentRows,
      operatorSchedules: grants,
    }),
  });
  const earlier = new Map([...renames].map(([from, to]) => [to, from]));
  const reset = store.deleteAgentSessions(
    ({ adapterId, chatId }) =>
      earlierPathId(earlier.get(adapterId) ?? adapterId) !==
        pathId(adapterId) || earlierPathId(chatId) !== pathId(chatId),
  );
  if (reset.length)
    log({
      level: 'info',
      event: 'workspace.layout_sessions_reset',
      reason: `The chat directory moved, so the next turn starts a new agent session: ${reset
        .map(({ adapterId, chatId }) => `${adapterId}/${chatId}`)
        .join(', ')}`,
    });

  // 3. Per-instance files.
  if (ids.size)
    await mkdir(adaptersDirectory(workspace), { recursive: true, mode: 0o700 });
  for (const [from, to] of ids) {
    const instance = adapterDirectory(workspace, to);
    for (const entry of await entries(join(legacyHomes, from)))
      await moveInto(
        join(legacyHomes, from, entry.name),
        join(instance, entry.name),
      );
    await removeEmptyDirectory(join(legacyHomes, from));
    const encoded = 'adapter-' + encodeURIComponent(from);
    await moveInto(join(legacyMedia, encoded), join(instance, 'media'));
    const line = join(legacyLine, encoded);
    for (const entry of await entries(line))
      await moveInto(
        join(line, entry.name),
        join(
          instance,
          hostedMediaFile.test(entry.name) ? 'media' : 'state',
          entry.name,
        ),
      );
    await removeEmptyDirectory(line);
    for (const area of ['home', 'media', 'state'])
      if (await present(join(instance, area)))
        await chmod(join(instance, area), 0o700);
    if (await present(instance)) await chmod(instance, 0o700);
    if (from !== to) await renameCredentials(join(instance, 'home'), from, to);
  }
  for (const directory of [legacyHomes, legacyMedia, legacyLine])
    await removeEmptyDirectory(directory);
  for (const [from, to] of agents) {
    const directory = join(workspace, 'agents', to);
    await moveInto(join(workspace, 'agents', from), directory);
    await renameCredentials(join(directory, 'home'), from, to);
  }

  // 4. Chat directories, person memory files, and work chat memory.
  await migrateChats(workspace, ids, rewrite, (value) =>
    agentRewrite.json(rewrite.json(value)),
  );

  // 5. Workspace files that name platforms.
  for (const name of [
    permissionsFilename,
    sandboxEgressFilename,
    baseManifestFilename,
    chatManifestsFilename,
  ])
    await rewriteJsonFile(join(workspace, name), rewrite.json);
  await rewriteMemoryFile(
    join(workspace, chatMemoryDirectory, 'global.md'),
    ids,
    rewrite,
    false,
  );

  // 6. Directory renames and leftovers.
  const guides = join(workspace, 'platforms');
  for (const entry of await entries(guides))
    await moveInto(
      join(guides, entry.name),
      join(workspace, platformGuidesDirectory, entry.name),
    );
  await removeEmptyDirectory(guides);
  await mkdir(join(workspace, platformGuidesDirectory), { recursive: true });
  await rm(join(data, '.remove'), { recursive: true, force: true });
  await moveManagedRuntime(workspace, log);

  // 7. Stray database copies. They are pruned after the migration is recorded.
  await collectDatabaseBackups(workspace, database, join(data, 'backups'));

  // 8. The configuration, last.
  const before = JSON.stringify(config);
  const kinds = new Set<string>();
  for (const entry of config.platforms ?? []) {
    if (typeof entry.kind === 'string') kinds.add(entry.kind);
    if (typeof entry.id !== 'string') continue;
    const from = entry.id;
    const to = ids.get(from) ?? from;
    await renameCredentialOptions(
      entry,
      from,
      to,
      join(adapterDirectory(workspace, to), 'home'),
    );
    entry.id = to;
  }
  for (const entry of Array.isArray(config.agents) ? config.agents : []) {
    if (typeof entry?.id !== 'string') continue;
    const from = entry.id;
    const to = agents.get(from) ?? from;
    if (to === from) continue;
    await renameCredentialOptions(
      entry,
      from,
      to,
      join(workspace, 'agents', to, 'home'),
    );
    const options = entry.options;
    if (options && typeof options === 'object')
      for (const [key, value] of Object.entries(options))
        if (typeof value === 'string') {
          const moved = movedAgentPath(workspace, value, from, to);
          if (moved !== undefined)
            (options as Record<string, unknown>)[key] = moved;
        }
    entry.id = to;
  }
  if (typeof config.defaultAgent === 'string')
    config.defaultAgent =
      agents.get(config.defaultAgent) ?? config.defaultAgent;
  const review = config.approvals?.review;
  if (typeof review?.agent === 'string')
    review.agent = agents.get(review.agent) ?? review.agent;
  const replyReview = config.replyReview;
  if (typeof replyReview?.agent === 'string')
    replyReview.agent = agents.get(replyReview.agent) ?? replyReview.agent;
  if (config.owner)
    config.owner = Object.fromEntries(
      Object.entries(config.owner).map(([key, value]) => [
        kinds.has(key) ? key : (renames.get(key) ?? key),
        value,
      ]),
    );
  if (JSON.stringify(config) !== before)
    await writeJson(join(workspace, configFilename), config);
}

/**
 * A path option such as `claudeHome` that points into `agents/<from>/`
 * follows the moved directory. The value keeps its form: absolute,
 * `./`-relative, or relative to the workspace.
 */
function movedAgentPath(
  workspace: string,
  value: string,
  from: string,
  to: string,
) {
  if (!value) return;
  const root = resolve(workspace);
  const earlier = join(root, 'agents', from);
  const inner = relative(earlier, resolve(root, value));
  if (inner === '..' || inner.startsWith('..' + sep) || isAbsolute(inner))
    return;
  const moved = join(root, 'agents', to, inner);
  if (isAbsolute(value)) return moved;
  const local = relative(root, moved);
  return value.startsWith('./') ? './' + local : local;
}

/**
 * A credential option such as `tokenEnv`, at the top of the entry or in its
 * `options`, follows its saved credential. A name that only the process
 * environment provides stays unchanged.
 */
async function renameCredentialOptions(
  entry: RawPlatform,
  from: string,
  to: string,
  home: string,
) {
  if (from === to) return;
  const saved = await readCredentials(home);
  if (!saved) return;
  const rename = (values: Record<string, unknown>) => {
    for (const [key, value] of Object.entries(values)) {
      if (typeof value !== 'string') continue;
      const name = renamedCredential(value, from, to);
      if (name !== value && Object.hasOwn(saved, name)) values[key] = name;
    }
  };
  rename(entry);
  if (entry.options && typeof entry.options === 'object')
    rename(entry.options as Record<string, unknown>);
}

/**
 * Earlier releases installed managed Codex releases in the workspace's
 * `runtime/codex/<version>`. Each version moves to the installation's
 * `runtime/codex/<version>` unless that version is already there, in which
 * case the workspace copy is deleted. The workspace `runtime/` is then
 * removed; anything else left in it is kept and logged.
 */
async function moveManagedRuntime(workspace: string, log: Logger) {
  const legacy = join(workspace, 'runtime');
  const codex = join(legacy, 'codex');
  const target = join(installationRuntimeDirectory(workspace), 'codex');
  for (const entry of await entries(codex)) {
    const source = join(codex, entry.name);
    // `.<version>.install-*` directories are interrupted downloads.
    if (entry.name.startsWith('.')) {
      await rm(source, { recursive: true, force: true });
      continue;
    }
    try {
      if (await present(join(target, entry.name)))
        await rm(source, { recursive: true, force: true });
      else {
        await mkdir(target, { recursive: true, mode: 0o700 });
        await moveAcrossDevices(source, join(target, entry.name));
        log({
          level: 'info',
          event: 'workspace.codex_runtime_moved',
          target: join(target, entry.name),
        });
      }
    } catch (error) {
      // The installation's runtime/ may not be writable, for example when the
      // workspace's parent belongs to another user. Startup goes on and the
      // release stays where it is; Codex uses only the installation's copy.
      log({
        level: 'warn',
        event: 'workspace.codex_runtime_kept',
        target: source,
        error: describeError(error),
      });
    }
  }
  for (const directory of [codex, legacy])
    try {
      await rmdir(directory);
    } catch (error) {
      if (missing(error)) continue;
      if (
        error instanceof Error &&
        'code' in error &&
        error.code === 'ENOTEMPTY'
      )
        log({
          level: 'warn',
          event: 'workspace.runtime_kept',
          reason: `${directory} holds files that are not managed releases, so it stays: ${(
            await entries(directory)
          )
            .map(({ name }) => name)
            .join(', ')}`,
        });
      else throw error;
    }
}

/** Renames, or copies and then deletes when the target is on another device. */
async function moveAcrossDevices(source: string, target: string) {
  try {
    await rename(source, target);
    return;
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EXDEV'))
      throw error;
  }
  const partial = `${target}.partial-${randomUUID()}`;
  try {
    await cp(source, partial, {
      recursive: true,
      errorOnExist: true,
      force: false,
      preserveTimestamps: true,
      verbatimSymlinks: true,
    });
    await rename(partial, target);
  } finally {
    await rm(partial, { recursive: true, force: true });
  }
  await rm(source, { recursive: true, force: true });
}

/**
 * Operator schedules store the identity of the grant that authorized them,
 * which hashes the platform ID. Re-derives each identity for the new ID so
 * the schedule keeps its authority. Returns the number of changed schedules.
 */
function renameOperatorGrants(
  store: MigrationStore,
  renames: ReadonlyMap<string, string>,
) {
  if (!renames.size) return 0;
  const earlier = new Map([...renames].map(([from, to]) => [to, from]));
  const renamed = (
    schedule: ScheduleRecord,
    holder: null | string | undefined,
    grantId: string | undefined,
  ) => {
    if (!holder || !grantId) return grantId;
    const { chat, userId } = originGrantee(store, schedule, holder) ?? {
      chat: { adapterId: schedule.adapterId, chatId: schedule.chatId },
      userId: holder,
    };
    const from = earlier.get(chat.adapterId);
    if (from === undefined) return grantId;
    for (const scoped of [true, false])
      for (const personal of [true, false]) {
        const identity = (adapterId: string, key: string) =>
          grantIdentity(
            scoped ? [adapterId, chat.chatId] : null,
            personal ? key : true,
            'schedules',
          );
        // Earlier releases keyed a person by the URI-encoded platform ID.
        if (identity(from, `${encodeURIComponent(from)}:${userId}`) === grantId)
          return identity(chat.adapterId, userKey(chat.adapterId, userId));
      }
    return grantId;
  };
  let changed = 0;
  for (const schedule of store.listOperatorSchedules()) {
    const mutation = schedule.operatorMutation;
    if (!mutation) continue;
    const next = {
      ...mutation,
      deliveryGrant: renamed(
        schedule,
        schedule.deliveryApprovedBy,
        mutation.deliveryGrant,
      ),
      editGrant: renamed(
        schedule,
        mutation.editGrantUserId ?? mutation.editedBy,
        mutation.editGrant,
      ),
      resumeGrant: renamed(schedule, mutation.resumedBy, mutation.resumeGrant),
    };
    if (
      next.deliveryGrant === mutation.deliveryGrant &&
      next.editGrant === mutation.editGrant &&
      next.resumeGrant === mutation.resumeGrant
    )
      continue;
    for (const key of ['deliveryGrant', 'editGrant', 'resumeGrant'] as const)
      if (next[key] === undefined) delete next[key];
    if (
      !store.updateSchedule(
        { ...schedule, operatorMutation: next },
        schedule,
        Infinity,
      )
    )
      throw new Error(`Schedule ${schedule.id} changed during the migration`);
    changed++;
  }
  return changed;
}

/** Credential names end with the uppercase hex of the instance ID. */
function renamedCredential(name: string, from: string, to: string) {
  const suffix = credentialKey('', from);
  return name.endsWith(suffix)
    ? name.slice(0, -suffix.length) + credentialKey('', to)
    : name;
}

/** Saved credentials of one platform home, or none. */
async function readCredentials(home: string) {
  try {
    return JSON.parse(
      await readFile(join(home, 'credentials.json'), 'utf8'),
    ) as Record<string, unknown>;
  } catch (error) {
    if (missing(error)) return;
    throw error;
  }
}

/** Renames saved credentials whose names end with the hex of the old ID. */
async function renameCredentials(home: string, from: string, to: string) {
  const values = await readCredentials(home);
  if (!values) return;
  const next = Object.fromEntries(
    Object.entries(values).map(([key, value]) => [
      renamedCredential(key, from, to),
      value,
    ]),
  );
  if (Object.keys(next).some((key) => !Object.hasOwn(values, key)))
    await writeJson(join(home, 'credentials.json'), next);
}

async function rewriteJsonFile(
  path: string,
  rewrite: (value: unknown) => unknown,
) {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (missing(error)) return;
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    // The feature that owns the file reports a malformed file.
    return;
  }
  const next = rewrite(value);
  if (next !== value) await writeJson(path, next);
}

function personStem(userId: string) {
  const encoded = pathId(userId);
  return Buffer.byteLength(encoded) > 200
    ? `@sha256-${createHash('sha256').update(userId).digest('hex')}`
    : encoded;
}

async function migrateChats(
  workspace: string,
  ids: ReadonlyMap<string, string>,
  rewrite: Rewriter,
  rewriteSettings: (value: unknown) => unknown,
) {
  const root = join(workspace, 'chats');
  for (const adapter of await entries(root)) {
    if (!adapter.isDirectory()) continue;
    const adapterId = decoded(adapter.name);
    const directory = join(root, pathId(ids.get(adapterId) ?? adapterId));
    await moveInto(join(root, adapter.name), directory);
  }
  for (const adapter of await entries(root)) {
    if (!adapter.isDirectory()) continue;
    for (const chat of await entries(join(root, adapter.name))) {
      if (!chat.isDirectory()) continue;
      const workdir = join(root, adapter.name, pathId(decoded(chat.name)));
      await moveInto(join(root, adapter.name, chat.name), workdir);
      const people = join(workdir, chatMemoryDirectory, 'people');
      for (const person of await entries(people)) {
        if (!person.isFile() || !person.name.endsWith('.md')) continue;
        const stem = person.name.slice(0, -3);
        if (stem.startsWith('@sha256-')) continue;
        await moveInto(
          join(people, person.name),
          join(people, personStem(decoded(stem)) + '.md'),
        );
      }
      for (const file of await entries(join(workdir, chatConfigDirectory)))
        if (file.isFile() && file.name.endsWith('.json'))
          await rewriteJsonFile(
            join(workdir, chatConfigDirectory, file.name),
            rewriteSettings,
          );
      // Work chat notes cite mirrored messages, whose IDs name the platform.
      if (adapter.name === pathId(workAdapterId))
        for (const file of await markdownFiles(
          join(workdir, chatMemoryDirectory),
        ))
          await rewriteMemoryFile(file, ids, rewrite, true);
    }
  }
}

async function markdownFiles(directory: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await entries(directory)) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) found.push(...(await markdownFiles(path)));
    else if (entry.isFile() && entry.name.endsWith('.md')) found.push(path);
  }
  return found;
}

/** A memory note's message ID, which is URI-encoded when it contains `%`, spaces or parentheses. */
function renamedSourceId(id: string, rewrite: Rewriter) {
  const raw = id.includes('%') ? decoded(id) : id;
  const next = rewrite.text(raw);
  if (next === raw) return id;
  return /[\s()%]/u.test(next)
    ? encodeURIComponent(next).replaceAll('(', '%28').replaceAll(')', '%29')
    : next;
}

/**
 * Memory notes end with `(<date>, msg <id>)`, and global notes add
 * `, chat <adapter>/<chat>`. Re-encodes the chat of global notes and renames
 * platform IDs inside mirrored message IDs of work chat notes.
 */
async function rewriteMemoryFile(
  path: string,
  ids: ReadonlyMap<string, string>,
  rewrite: Rewriter,
  work: boolean,
) {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (missing(error)) return;
    throw error;
  }
  const source = (id: string) =>
    pathId(id).replaceAll('(', '%28').replaceAll(')', '%29');
  const next = text.replace(
    / \((\d{4}-\d{2}-\d{2}), msg ([^\s)]+)(?:, chat ([^/\s)]+)\/([^\s)]+))?\)$/gmu,
    (
      match,
      date: string,
      id: string,
      adapter: string | undefined,
      chat: string | undefined,
    ) => {
      if (adapter === undefined || chat === undefined)
        return work ? ` (${date}, msg ${renamedSourceId(id, rewrite)})` : match;
      const adapterId = decoded(adapter);
      const message =
        adapterId === workAdapterId ? renamedSourceId(id, rewrite) : id;
      return ` (${date}, msg ${message}, chat ${source(ids.get(adapterId) ?? adapterId)}/${source(decoded(chat))})`;
    },
  );
  if (next !== text) await writeAtomically(path, next);
}

/**
 * Moves SQLite copies found in the workspace root or directly in `data/`
 * into `data/backups/`. The live database and its sidecar files stay; they
 * are found by device and inode, so another path to the same file matches.
 * A database with a `-wal` file next to it may be open and never moves.
 */
async function collectDatabaseBackups(
  workspace: string,
  database: string,
  backups: string,
) {
  const live = new Set<string>();
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const found = await stat(database + suffix).catch((error: unknown) => {
      if (!missing(error)) throw error;
    });
    if (found) live.add(`${found.dev}:${found.ino}`);
  }
  for (const directory of [workspace, join(workspace, 'data')])
    for (const entry of await entries(directory)) {
      const path = join(directory, entry.name);
      if (!entry.isFile()) continue;
      const found = await stat(path);
      if (
        live.has(`${found.dev}:${found.ino}`) ||
        (await present(path + '-wal')) ||
        !(await isSqliteFile(path))
      )
        continue;
      await mkdir(backups, { recursive: true, mode: 0o700 });
      let target = join(backups, basename(path));
      for (let n = 2; await present(target); n++)
        target = join(backups, `${basename(path)}-${n}`);
      await rename(path, target);
    }
}

/**
 * Keeps the newest plain database backups in `data/backups/` and deletes the
 * rest. A plain backup is a SQLite file, such as a stray copy the migration
 * moved in, or a directory that holds only SQLite files, such as an update's
 * `<approval-id>/before.db`. Removal backups (`remove-*`), the migration's
 * own `workspace-layout/` backup, and directories with any other file stay.
 */
async function pruneDatabaseBackups(backups: string, keep: number) {
  const found: { name: string; time: number }[] = [];
  for (const entry of await entries(backups)) {
    if (
      entry.name.startsWith('remove-') ||
      entry.name === workspaceLayoutMigration
    )
      continue;
    const path = join(backups, entry.name);
    let time: number | undefined;
    if (entry.isFile() && (await isSqliteFile(path)))
      time = (await stat(path)).mtimeMs;
    else if (entry.isDirectory())
      for (const file of await entries(path)) {
        const child = join(path, file.name);
        if (!file.isFile() || !(await isSqliteFile(child))) {
          time = undefined;
          break;
        }
        time = Math.max(time ?? 0, (await stat(child)).mtimeMs);
      }
    if (time !== undefined) found.push({ name: entry.name, time });
  }
  const removed = found
    .sort((a, b) => b.time - a.time)
    .slice(keep)
    .map(({ name }) => name);
  for (const name of removed)
    await rm(join(backups, name), { recursive: true, force: true });
  return removed;
}
