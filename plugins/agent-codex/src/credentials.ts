import { credentialStore } from '@tsugimori/plugin-sdk';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';

export const codexCredentials = {
  filename: 'auth.json',
  label: 'Codex login file',
  validate(value: unknown) {
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new Error('Invalid Codex login file');
    const data = value as Record<string, unknown>;
    const tokens = data.tokens as Record<string, unknown> | undefined;
    if (
      !(typeof data.OPENAI_API_KEY === 'string' && data.OPENAI_API_KEY) &&
      !(typeof tokens?.access_token === 'string' && tokens.access_token)
    )
      throw new Error('Invalid Codex login file');
    return data;
  },
};

export const codexFileAuth = ['-c', 'cli_auth_credentials_store="file"'];

export async function codexAuthArgs(workspace: string, home: string) {
  if (
    !lstatSync(join(home, codexCredentials.filename), { throwIfNoEntry: false })
  )
    return [];
  const file = await credentialStore(workspace, home, codexCredentials).read();
  return file ? codexFileAuth : [];
}
