/**
 * Keeps the Claude CLI version `plugins["agent-claude-sdk"].cliVersion`
 * names ready in a cache, in the background, so a turn only reads which
 * binary is ready and never waits for npm.
 *
 * `latest` is resolved on npm at start, when the setting changes and every
 * six hours. A failed lookup or download keeps the downloaded version that
 * runs, with the reason; the CLI the Agent SDK bundles runs only when none
 * was downloaded, or when `latest` resolves to an older version than it. An
 * exact version runs even when older than the bundled one, and one already
 * in the cache needs no request. Turns record the reason in their trace.
 */
import type { ClaudeCliService, ClaudeCliState } from '@tsugimori/plugin-sdk';

import {
  compareVersions,
  installationRuntimeDirectory,
  installClaudeCli,
  pruneClaudeCli,
  readyClaudeCli,
  resolveClaudeCliVersion,
} from '@tsugimori/plugin-sdk';
import { readFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const defaultCliVersion = 'latest';
export const cliRefreshMs = 6 * 60 * 60_000;

/** The CLI version the installed Agent SDK bundles (`claudeCodeVersion`). */
export function bundledCliVersion() {
  const entry = fileURLToPath(
    import.meta.resolve('@anthropic-ai/claude-agent-sdk'),
  );
  const manifest = JSON.parse(
    readFileSync(join(dirname(entry), 'package.json'), 'utf8'),
  ) as { claudeCodeVersion?: unknown };
  if (typeof manifest.claudeCodeVersion !== 'string')
    throw new Error('The Agent SDK names no bundled Claude CLI version');
  return manifest.claudeCodeVersion;
}

/** The cache of downloaded CLI versions, beside the other managed runtimes. */
export function cliCacheDirectory(workspace: string) {
  return join(installationRuntimeDirectory(workspace), 'claude-cli');
}

/** The `cliVersion` option, or `latest` when it is unset. */
export function cliVersionSetting(options: Readonly<Record<string, unknown>>) {
  return typeof options.cliVersion === 'string'
    ? options.cliVersion
    : defaultCliVersion;
}

export interface CliManagerDeps {
  bundled: string;
  dir: string;
  install?: typeof installClaudeCli;
  logError?(event: string, error: unknown): void;
  ready?: typeof readyClaudeCli;
  resolve?: typeof resolveClaudeCliVersion;
}

interface Stored {
  setting: string;
  version: string;
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export class ClaudeCliManager implements ClaudeCliService {
  readonly #deps: CliManagerDeps;
  readonly #listeners = new Set<(state: ClaudeCliState) => void>();
  #setting = defaultCliVersion;
  #state: ClaudeCliState;
  #previous?: string;
  #running?: Promise<void>;
  #again = false;
  #timer?: NodeJS.Timeout;

  constructor(deps: CliManagerDeps) {
    this.#deps = deps;
    this.#state = {
      bundled: true,
      setting: this.#setting,
      version: deps.bundled,
    };
  }

  get #statePath() {
    return join(this.#deps.dir, 'state.json');
  }

  current() {
    return this.#state;
  }

  subscribe(listener: (state: ClaudeCliState) => void) {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  }

  /**
   * Applies the setting and checks again in the background when it changed
   * or nothing was checked yet; the timer checks every six hours.
   */
  configure(setting: string) {
    const changed = setting !== this.#setting || !this.#timer;
    this.#setting = setting;
    this.#timer ??= setInterval(
      () => void this.refresh(),
      cliRefreshMs,
    ).unref();
    if (changed) void this.refresh();
  }

  stop() {
    clearInterval(this.#timer);
    this.#timer = undefined;
  }

  /** One check at a time; a request during a check runs once after it. */
  refresh(): Promise<void> {
    if (this.#running) {
      this.#again = true;
      return this.#running;
    }
    this.#running = (async () => {
      try {
        do {
          this.#again = false;
          await this.#check();
        } while (this.#again);
      } finally {
        this.#running = undefined;
      }
    })();
    return this.#running;
  }

  async #stored(): Promise<Stored | undefined> {
    try {
      const value = JSON.parse(
        await readFile(this.#statePath, 'utf8'),
      ) as Stored;
      return typeof value.setting === 'string' &&
        typeof value.version === 'string'
        ? value
        : undefined;
    } catch {
      return undefined;
    }
  }

  #set(state: ClaudeCliState) {
    const before = this.#state;
    if (!before.bundled && before.version !== state.version)
      this.#previous = before.version;
    this.#state = state;
    if (
      before.version !== state.version ||
      before.path !== state.path ||
      before.fallback !== state.fallback ||
      before.setting !== state.setting
    )
      for (const listener of this.#listeners) listener(state);
  }

  #bundled(setting: string, fallback?: string): ClaudeCliState {
    return {
      bundled: true,
      setting,
      version: this.#deps.bundled,
      ...(fallback && { fallback }),
    };
  }

  async #check() {
    const setting = this.#setting;
    const { bundled, dir } = this.#deps;
    const ready = this.#deps.ready ?? readyClaudeCli;
    // A restart runs the version the last check left, until this one ends.
    if (this.#state.bundled) {
      const stored = await this.#stored();
      const path =
        stored && stored.version !== bundled
          ? await ready(dir, stored.version)
          : undefined;
      if (stored && path)
        this.#set({ bundled: false, path, setting, version: stored.version });
    }
    let version: string;
    try {
      version = await (this.#deps.resolve ?? resolveClaudeCliVersion)(setting);
    } catch (error) {
      this.#deps.logError?.('claude.cli_resolve_failed', error);
      return this.#keep(
        setting,
        `Could not look up ${setting} on npm: ${message(error)}`,
      );
    }
    if (
      setting === defaultCliVersion &&
      compareVersions(version, bundled) < 0
    ) {
      this.#set(
        this.#bundled(
          setting,
          `npm latest ${version} is older than the bundled ${bundled}`,
        ),
      );
    } else if (version === bundled) {
      this.#set(this.#bundled(setting));
    } else {
      try {
        // A version already in the cache needs no request.
        const path = await (this.#deps.install ?? installClaudeCli)(
          dir,
          version,
        );
        this.#set({ bundled: false, path, setting, version });
      } catch (error) {
        this.#deps.logError?.('claude.cli_install_failed', error);
        return this.#keep(
          setting,
          `Could not download Claude CLI ${version}: ${message(error)}`,
        );
      }
    }
    await this.#save(setting);
  }

  /**
   * After a failed check, keeps the downloaded version that runs, with the
   * reason; only without one does the bundled CLI run.
   */
  #keep(setting: string, reason: string) {
    if (this.#state.bundled) this.#set(this.#bundled(setting, reason));
    else this.#set({ ...this.#state, setting, fallback: reason });
  }

  async #save(setting: string) {
    const { dir } = this.#deps;
    try {
      await mkdir(dir, { recursive: true });
      await writeFile(
        this.#statePath,
        JSON.stringify({ setting, version: this.#state.version }) + '\n',
      );
      await pruneClaudeCli(
        dir,
        [this.#state, { version: this.#previous }]
          .map(({ version }) => version)
          .filter((version): version is string => Boolean(version)),
      );
    } catch (error) {
      this.#deps.logError?.('claude.cli_cache_failed', error);
    }
  }
}

const managers = new Map<string, ClaudeCliManager>();

/** The workspace's manager, shared by its Claude agents and the gateway. */
export function cliManager(
  workspace: string,
  logError?: (event: string, error: unknown) => void,
) {
  let manager = managers.get(workspace);
  if (!manager) {
    manager = new ClaudeCliManager({
      bundled: bundledCliVersion(),
      dir: cliCacheDirectory(workspace),
      logError,
    });
    managers.set(workspace, manager);
  }
  return manager;
}

/** The one workspace's manager, for the `claude.cli` service. */
export function anyCliManager() {
  return managers.values().next().value;
}
