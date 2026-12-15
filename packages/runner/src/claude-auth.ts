import type { RunnerClaudeAuth } from '@tsugimori/core/runner-protocol';

import {
  anthropicWorkspaceHeaders,
  namedCredentialStore,
} from '@tsugimori/plugin-sdk';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import type { Backend } from './backends.ts';
import type { RunnerConfig, RunnerPaths } from './config.ts';
import type { AgentStatus } from './loop.ts';

/** A token or API key relayed from the owner's DM, stored only on the runner. */
export interface ClaudeSecrets {
  apiKey?: string;
  token?: string;
  /** The `wrkspc_…` ID an organization-wide API key needs on every request. */
  workspaceId?: string;
}

const secretsFile = (paths: RunnerPaths) => join(paths.secrets, 'claude.json');

export async function readClaudeSecrets(
  paths: RunnerPaths,
): Promise<ClaudeSecrets> {
  try {
    return JSON.parse(
      await readFile(secretsFile(paths), 'utf8'),
    ) as ClaudeSecrets;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
}

export async function writeClaudeSecrets(
  paths: RunnerPaths,
  secrets: ClaudeSecrets,
) {
  await mkdir(paths.secrets, { recursive: true, mode: 0o700 });
  const file = secretsFile(paths);
  await writeFile(`${file}.tmp`, JSON.stringify(secrets), { mode: 0o600 });
  await rename(`${file}.tmp`, file);
}

/** Removes the runner's own Claude login, so a gateway-host runner follows the gateway again. */
export async function clearClaudeSecrets(paths: RunnerPaths) {
  await rm(secretsFile(paths), { force: true });
}

interface GatewayAgentEntry {
  id: string;
  kind: string;
  options?: {
    apiKeyEnv?: unknown;
    claudeHome?: unknown;
    tokenEnv?: unknown;
    workspaceId?: unknown;
  };
}

async function gatewayAgents(workspace: string) {
  const config = JSON.parse(
    await readFile(join(workspace, 'tsugimori.json'), 'utf8'),
  ) as { agents?: GatewayAgentEntry[] };
  return (config.agents ?? []).filter((agent) => agent.kind === 'claude-sdk');
}

const agentClaudeHome = (workspace: string, agent: GatewayAgentEntry) =>
  resolve(
    workspace,
    typeof agent.options?.claudeHome === 'string'
      ? agent.options.claudeHome
      : join('agents', agent.id, 'home'),
  );

/** Claude homes of the gateway's `claude-sdk` agents, from `tsugimori.json`. */
export async function gatewayClaudeHomes(workspace: string) {
  return (await gatewayAgents(workspace)).map((agent) => ({
    id: agent.id,
    home: agentClaudeHome(workspace, agent),
  }));
}

/**
 * The API key or setup token of the gateway's `claude-sdk` agent whose Claude
 * home this runner shares, read as the gateway reads it: `apiKeyEnv`,
 * `tokenEnv` and `workspaceId` from `tsugimori.json`, the values from the
 * agent's named credential store (`agents/<id>/home/credentials.json`).
 * Neither option set at all falls back to a stored `ANTHROPIC_API_KEY`, as
 * the agent does. Empty when the gateway uses its browser login.
 */
export async function gatewayClaudeSecrets(
  local: NonNullable<RunnerConfig['local']>,
): Promise<ClaudeSecrets> {
  const home = resolve(local.workspace, local.claudeHome);
  let agents: GatewayAgentEntry[];
  try {
    agents = await gatewayAgents(local.workspace);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
  const agent = agents.find(
    (entry) => agentClaudeHome(local.workspace, entry) === home,
  );
  if (!agent) return {};
  const { apiKeyEnv, tokenEnv, workspaceId } = agent.options ?? {};
  const stored =
    (await namedCredentialStore(local.workspace, 'agent', agent.id).read()) ??
    {};
  const value = (name: unknown) =>
    typeof name === 'string' && Object.hasOwn(stored, name)
      ? stored[name]
      : undefined;
  const token = value(tokenEnv);
  const apiKey =
    typeof apiKeyEnv === 'string'
      ? value(apiKeyEnv)
      : apiKeyEnv === undefined && tokenEnv === undefined
        ? value('ANTHROPIC_API_KEY')
        : undefined;
  return {
    ...(token && { token }),
    ...(apiKey && { apiKey }),
    ...(apiKey &&
      typeof workspaceId === 'string' &&
      workspaceId && { workspaceId }),
  };
}

/**
 * The `sk-ant-xxx` part of an API key, which tells its kind (`api`, `usr`, …)
 * apart; at most five letters past `sk-ant-`, so no part of the secret
 * follows.
 */
export function apiKeyPrefix(key: string) {
  return /^(sk-ant-[a-z]{2,5})[0-9_-]/u.exec(key)?.[1] ?? 'sk-ant';
}

/** What `secrets` log in with, without the secret. */
export function claudeAuth(
  secrets: ClaudeSecrets,
  source: RunnerClaudeAuth['source'],
): RunnerClaudeAuth {
  if (secrets.apiKey)
    return {
      source,
      type: 'api-key',
      prefix: apiKeyPrefix(secrets.apiKey),
      ...(secrets.workspaceId && { workspaceId: secrets.workspaceId }),
    };
  return { source, type: secrets.token ? 'token' : 'subscription' };
}

/**
 * The login jobs use: the runner's stored one; on the gateway host without
 * one, the gateway agent's, read again on every call so a changed gateway
 * login applies to the next job.
 */
export async function jobClaudeLogin(
  paths: RunnerPaths,
  local: RunnerConfig['local'],
): Promise<{ auth?: RunnerClaudeAuth; secrets: ClaudeSecrets }> {
  const own = await readClaudeSecrets(paths);
  if (!local) return { secrets: own };
  if (own.apiKey || own.token)
    return { secrets: own, auth: claudeAuth(own, 'runner') };
  const gateway = await gatewayClaudeSecrets(local);
  return { secrets: gateway, auth: claudeAuth(gateway, 'gateway') };
}

export function claudeSecretEnv(
  secrets: ClaudeSecrets,
): Record<string, string> {
  return {
    ...(secrets.token && { CLAUDE_CODE_OAUTH_TOKEN: secrets.token }),
    ...(secrets.apiKey && { ANTHROPIC_API_KEY: secrets.apiKey }),
    ...(secrets.apiKey &&
      secrets.workspaceId && {
        ANTHROPIC_CUSTOM_HEADERS: anthropicWorkspaceHeaders(
          secrets.workspaceId,
        ),
      }),
  };
}

/**
 * Whether jobs run on a claude.ai account login, which Claude Design
 * artifacts need: a stored setup token or API key in the job environment
 * replaces it.
 */
export function claudeAiLogin(env: Record<string, string>) {
  return !env.CLAUDE_CODE_OAUTH_TOKEN && !env.ANTHROPIC_API_KEY;
}

/**
 * The end of a Claude browser login, from the `refreshTokenExpiresAt` field
 * of `.credentials.json`. Only that number is matched, so no token is read
 * into a log or a message.
 */
export function loginExpiresAt(text: string) {
  const match = /"refreshTokenExpiresAt"\s*:\s*(\d+)/.exec(text);
  const value = match ? Number(match[1]) : NaN;
  return Number.isSafeInteger(value) ? value : undefined;
}

/**
 * The claude.ai account of a browser login, from the `emailAddress` field of
 * Claude Code's `.claude.json`. Only that field is matched.
 */
export function claudeAccount(text: string) {
  return /"emailAddress"\s*:\s*"([^"\\]{1,320})"/.exec(text)?.[1];
}

/** The account of the shared login: `.claude.json` in its home, else beside it. */
async function sharedAccount(home: string) {
  for (const file of [
    join(home, '.claude.json'),
    join(dirname(home), '.claude.json'),
  ])
    try {
      const account = claudeAccount(await readFile(file, 'utf8'));
      if (account) return account;
    } catch {
      // Not there; the account stays unknown.
    }
}

async function sharedExpiry(home: string) {
  try {
    return loginExpiresAt(
      await readFile(join(home, '.credentials.json'), 'utf8'),
    );
  } catch {
    // A missing or unreadable file reports no expiry; the gateway's own
    // doctor names the reason.
    return undefined;
  }
}

/**
 * Claude Code's login state for jobs: `ok` with the runner's own token, key
 * or credentials file, `shared` on the gateway host following the gateway's
 * login, otherwise `missing`. A browser login, own or shared, also reports
 * when it ends; the gateway host also reports `auth`, which login applies.
 */
export async function claudeStatus(
  backend: Backend,
  paths: RunnerPaths,
  { local }: { local?: RunnerConfig['local'] },
): Promise<AgentStatus> {
  let version: string | undefined;
  try {
    const result = await backend.exec('claude --version', {
      timeoutMs: 60_000,
    });
    if (result.code === 0) version = result.stdout.trim().split(/\s+/)[0];
  } catch {
    // Reported as missing below.
  }
  if (local) {
    const { auth } = await jobClaudeLogin(paths, local);
    if (auth?.source === 'runner')
      return { login: 'ok', auth, ...(version && { version }) };
    if (auth && auth.type !== 'subscription')
      return { login: 'shared', auth, ...(version && { version }) };
    const sharedHome = resolve(local.workspace, local.claudeHome);
    const [expiresAt, account] = await Promise.all([
      sharedExpiry(sharedHome),
      sharedAccount(sharedHome),
    ]);
    return {
      login: 'shared',
      ...(auth && { auth }),
      ...(version && { version }),
      ...(expiresAt !== undefined && { loginExpiresAt: expiresAt }),
      ...(account && { account }),
    };
  }
  const secrets = await readClaudeSecrets(paths);
  if (secrets.token || secrets.apiKey)
    return { login: 'ok', ...(version && { version }) };
  const configDir =
    backend.kind === 'host' ? process.env.CLAUDE_CONFIG_DIR : undefined;
  const credentials =
    backend.kind === 'host'
      ? join(configDir ?? join(homedir(), '.claude'), '.credentials.json')
      : '/root/.claude/.credentials.json';
  // Claude Code keeps `.claude.json` in its config directory when one is
  // set, else in the home directory.
  const settings =
    backend.kind === 'host'
      ? join(configDir ?? homedir(), '.claude.json')
      : '/root/.claude.json';
  // One call checks the file and prints only the expiry and account fields.
  const check = await backend
    .exec(
      `test -s '${credentials}' && { grep -o '"refreshTokenExpiresAt" *: *[0-9]*' '${credentials}' || true; grep -o '"emailAddress" *: *"[^"]*"' '${settings}' 2>/dev/null | head -n 1 || true; }`,
      { timeoutMs: 60_000 },
    )
    .catch(() => ({ code: 1, stdout: '' }));
  const ok = check.code === 0;
  const expiresAt = ok ? loginExpiresAt(check.stdout) : undefined;
  const account = ok ? claudeAccount(check.stdout) : undefined;
  return {
    login: ok ? 'ok' : 'missing',
    ...(version && { version }),
    ...(expiresAt !== undefined && { loginExpiresAt: expiresAt }),
    ...(account && { account }),
  };
}
