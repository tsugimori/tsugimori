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
