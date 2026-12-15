import { anthropicWorkspaceHeaders } from '@tsugimori/plugin-sdk';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import type { Backend } from './backends.ts';
import type { RunnerPaths } from './config.ts';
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
 * Claude Code's login state for jobs: `shared` on the gateway host, `ok`
 * with a stored token, key or credentials file, otherwise `missing`. A
 * browser login, own or shared, also reports when it ends.
 */
export async function claudeStatus(
  backend: Backend,
  paths: RunnerPaths,
  { sharedHome }: { sharedHome?: string },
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
  if (sharedHome !== undefined) {
    const [expiresAt, account] = await Promise.all([
      sharedExpiry(sharedHome),
      sharedAccount(sharedHome),
    ]);
    return {
      login: 'shared',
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
