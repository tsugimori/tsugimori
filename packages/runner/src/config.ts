import type {
  RunnerBackendKind,
  RunnerTool,
} from '@tsugimori/core/runner-protocol';

import { runnerTools } from '@tsugimori/core/runner-protocol';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/** `~/tsugimori-runner/runner.json`, mode 0600. */
export interface RunnerConfig {
  /** Per-agent settings; a job's `model` overrides `agent.model`. */
  agent: { model: null | string };
  /** Variables passed to every job; values are redacted from everything sent. */
  env: Record<string, string | { fromEnv: string }>;
  gateway: { runnerId: string; token: string; url: string };
  git: { email: string; name: string };
  isolation: RunnerBackendKind[];
  /** Gateway-host runner only, written by `connect --local`. */
  local?: { claudeHome: string; journal?: string; workspace: string };
  maxJobs: number;
  resources: { minDiskMiB: number; minMemoryMiB: number };
  /** Read-only mounts of non-rotating host logins (container backends). */
  share: { path: string; target?: string }[];
  /** `gh` and `glab` installed in the runner image (container backends). */
  tools: RunnerTool[];
}

export const defaultIsolation: RunnerBackendKind[] = ['podman', 'docker'];

export const runnerDefaults = {
  isolation: defaultIsolation,
  maxJobs: 10,
  resources: { minDiskMiB: 2048, minMemoryMiB: 1024 },
  share: [] as RunnerConfig['share'],
  env: {} as RunnerConfig['env'],
  agent: { model: null as null | string },
  tools: [] as RunnerTool[],
} as const;

export function defaultRunnerDir() {
  return join(homedir(), 'tsugimori-runner');
}

export function runnerPaths(dir: string) {
  const root = resolve(dir);
  return {
    root,
    config: join(root, 'runner.json'),
    ssh: join(root, 'ssh'),
    key: join(root, 'ssh', 'id_ed25519'),
    // Writable for the lead too, so a host it reaches first is recorded.
    hosts: join(root, 'hosts'),
    knownHosts: join(root, 'hosts', 'known_hosts'),
    outbox: join(root, 'outbox'),
    jobs: join(root, 'jobs'),
    work: join(root, 'work'),
    repos: join(root, 'work', 'repos'),
    trees: join(root, 'work', 'trees'),
    secrets: join(root, 'secrets'),
    proxyEnv: join(root, 'proxy.env'),
    /**
     * The last Claude CLI version the gateway sent (`claude.cli`), which a
     * container runner's image installs.
     */
    claudeCliVersion: join(root, 'claude-cli.json'),
  };
}

export type RunnerPaths = ReturnType<typeof runnerPaths>;

export class RunnerConfigError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'RunnerConfigError';
  }
}

const backends = new Set<RunnerBackendKind>(['podman', 'docker', 'host']);

/** Validates a parsed `runner.json` and fills in defaults. */
export function parseRunnerConfig(value: unknown): RunnerConfig {
  const fail = (message: string): never => {
    throw new RunnerConfigError(`runner.json: ${message}`);
  };
  if (!value || typeof value !== 'object') fail('expected an object');
  const raw = value as Partial<RunnerConfig> & Record<string, unknown>;
  const gateway = raw.gateway;
  if (
    !gateway ||
    typeof gateway.url !== 'string' ||
    typeof gateway.runnerId !== 'string' ||
    typeof gateway.token !== 'string'
  )
    fail('gateway needs url, runnerId and token');
  const isolation = raw.isolation ?? runnerDefaults.isolation;
  if (
    !Array.isArray(isolation) ||
    !isolation.length ||
    isolation.some((kind) => !backends.has(kind))
  )
    fail('isolation must list podman, docker or host');
  const maxJobs = raw.maxJobs ?? runnerDefaults.maxJobs;
  if (!Number.isInteger(maxJobs) || maxJobs < 1 || maxJobs > 50)
    fail('maxJobs must be 1 to 50');
  const resources = { ...runnerDefaults.resources, ...raw.resources };
  if (
    !Number.isFinite(resources.minDiskMiB) ||
    !Number.isFinite(resources.minMemoryMiB)
  )
    fail('resources.minDiskMiB and minMemoryMiB must be numbers');
  const share = raw.share ?? [];
  if (
    !Array.isArray(share) ||
    share.some(
      (entry) =>
        typeof entry?.path !== 'string' ||
        (entry.target !== undefined && typeof entry.target !== 'string'),
    )
  )
    fail('share entries need a path and an optional target');
  const env = raw.env ?? {};
  if (
    typeof env !== 'object' ||
    Object.entries(env).some(
      ([name, entry]) =>
        !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ||
        (typeof entry !== 'string' &&
          (typeof entry !== 'object' ||
            typeof (entry as { fromEnv?: unknown }).fromEnv !== 'string')),
    )
  )
    fail('env maps variable names to a string or {fromEnv}');
  const tools = raw.tools ?? runnerDefaults.tools;
  if (
    !Array.isArray(tools) ||
    tools.some((tool) => !(runnerTools as readonly string[]).includes(tool))
  )
    fail(`tools lists ${runnerTools.join(' or ')}`);
  const git = raw.git;
  if (!git || typeof git.name !== 'string' || typeof git.email !== 'string')
    fail('git needs name and email');
  return {
    gateway: gateway!,
    isolation: isolation as RunnerBackendKind[],
    maxJobs: maxJobs as number,
    resources,
    share,
    env,
    git: git!,
    tools: runnerTools.filter((tool) => tools.includes(tool)),
    agent: { model: raw.agent?.model ?? null },
    ...(raw.local && { local: raw.local }),
  };
}

export async function readRunnerConfig(paths: RunnerPaths) {
  let text: string;
  try {
    text = await readFile(paths.config, 'utf8');
  } catch (error) {
    throw new RunnerConfigError(
      `Cannot read ${paths.config}. Pair first with tsugimori runner connect <url> <code>.`,
      { cause: error },
    );
  }
  try {
    return parseRunnerConfig(JSON.parse(text));
  } catch (error) {
    if (error instanceof RunnerConfigError) throw error;
    throw new RunnerConfigError(`${paths.config} is not valid JSON`, {
      cause: error,
    });
  }
}

/** Writes `runner.json` atomically with mode 0600. */
export async function writeRunnerConfig(
  paths: RunnerPaths,
  config: RunnerConfig,
) {
  await mkdir(paths.root, { recursive: true, mode: 0o700 });
  await chmod(paths.root, 0o700);
  const temporary = `${paths.config}.${process.pid}.tmp`;
  await writeFile(temporary, JSON.stringify(config, null, 2) + '\n', {
    mode: 0o600,
  });
  await rename(temporary, paths.config);
}

/** The job environment from `runner.env`; missing `fromEnv` values fail. */
export function resolveRunnerEnv(
  env: RunnerConfig['env'],
  source: NodeJS.ProcessEnv = process.env,
) {
  const resolved: Record<string, string> = {};
  for (const [name, entry] of Object.entries(env)) {
    const value = typeof entry === 'string' ? entry : source[entry.fromEnv];
    if (value === undefined)
      throw new RunnerConfigError(
        `runner.json env.${name} reads ${(entry as { fromEnv: string }).fromEnv}, which is not set`,
      );
    resolved[name] = value;
  }
  return resolved;
}
