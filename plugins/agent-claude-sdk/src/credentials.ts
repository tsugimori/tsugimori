import { credentialStore } from '@tsugimori/plugin-sdk';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';

export const claudeCredentials = {
  filename: '.credentials.json',
  label: 'Claude login file',
  validate(value: unknown) {
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new Error('Invalid Claude login file');
    const data = value as Record<string, unknown>;
    const oauth = data.claudeAiOauth as Record<string, unknown> | undefined;
    if (typeof oauth?.accessToken !== 'string' || !oauth.accessToken)
      throw new Error('Invalid Claude login file');
    return data;
  },
};

export async function validateClaudeCredential(
  workspace: string,
  home: string,
) {
  try {
    await lstat(join(home, claudeCredentials.filename));
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
      return;
    throw error;
  }
  await credentialStore(workspace, home, claudeCredentials).read();
}

export function claudeAccountState(workspace: string, home: string) {
  return credentialStore(workspace, home, {
    filename: '.claude.json',
    label: 'Claude account state',
    maxBytes: 8 * 1024 * 1024,
    validate(value): Record<string, unknown> {
      if (!value || typeof value !== 'object' || Array.isArray(value))
        throw new Error('Invalid Claude account state');
      return value as Record<string, unknown>;
    },
  });
}

/**
 * Why the login's end cannot be read: a setup token keeps its expiry to
 * itself, a login kept in the system keychain leaves no file, and an older
 * login file has no `refreshTokenExpiresAt`.
 */
export type ClaudeExpiryUnknown = 'token' | 'no-file' | 'no-field';

export type ClaudeLoginExpiry =
  | { expiresAt: number; state: 'known' }
  | { state: 'none' }
  | { reason: ClaudeExpiryUnknown; state: 'unknown' };

/**
 * When the browser login stops working unless the owner logs in again: the
 * refresh token's end in `.credentials.json`, which refreshing the access
 * token does not move. Reads only that time field, never a token. An API key
 * does not expire; a read error, such as unsafe file permissions, throws.
 */
export async function claudeLoginExpiry(
  workspace: string,
  home: string,
  { apiKey, token }: { apiKey?: string; token?: string },
): Promise<ClaudeLoginExpiry> {
  if (token) return { state: 'unknown', reason: 'token' };
  if (apiKey) return { state: 'none' };
  const data = await credentialStore(workspace, home, claudeCredentials).read();
  if (!data) return { state: 'unknown', reason: 'no-file' };
  const oauth = data.claudeAiOauth as Record<string, unknown>;
  const expiresAt = oauth.refreshTokenExpiresAt;
  return typeof expiresAt === 'number' && Number.isFinite(expiresAt)
    ? { state: 'known', expiresAt }
    : { state: 'unknown', reason: 'no-field' };
}
