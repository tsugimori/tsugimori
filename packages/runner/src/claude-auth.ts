import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import type { Backend } from './backends.ts';
import type { RunnerPaths } from './config.ts';
import type { AgentStatus } from './loop.ts';

/** A token or API key relayed from the owner's DM, stored only on the runner. */
export interface ClaudeSecrets {
  apiKey?: string;
  token?: string;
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
 * Claude Code's login state for jobs: `shared` on the gateway host, `ok`
 * with a stored token, key or credentials file, otherwise `missing`.
 */
export async function claudeStatus(
  backend: Backend,
  paths: RunnerPaths,
  { shared }: { shared: boolean },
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
  if (shared) return { login: 'shared', ...(version && { version }) };
  const secrets = await readClaudeSecrets(paths);
  if (secrets.token || secrets.apiKey)
    return { login: 'ok', ...(version && { version }) };
  const credentials =
    backend.kind === 'host'
      ? join(
          process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'),
          '.credentials.json',
        )
      : '/root/.claude/.credentials.json';
  const check = await backend
    .exec(`test -s '${credentials}'`, { timeoutMs: 60_000 })
    .catch(() => ({ code: 1 }));
  return {
    login: check.code === 0 ? 'ok' : 'missing',
    ...(version && { version }),
  };
}
