import { lstat, mkdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import { credentialStore } from './credential-store.ts';
import { agentHome, platformHome, SetupError } from './setup.ts';

export function webhookHomes(workspace: string) {
  return resolve(workspace, 'data', 'webhooks');
}

export function previewHomes(workspace: string) {
  return resolve(workspace, 'data', 'previews');
}

export function pluginHomes(workspace: string) {
  return resolve(workspace, '..', 'runtime', 'plugins');
}

export function namedCredentialStore(
  workspace: string,
  category: 'agent' | 'platform' | 'webhook' | 'preview' | 'plugin',
  id: string,
) {
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.:-]*$/.test(id))
    throw new SetupError('Invalid credential instance ID');
  const home =
    category === 'agent'
      ? agentHome(workspace, id)
      : category === 'platform'
        ? platformHome(workspace, id)
        : category === 'plugin'
          ? pluginHomes(workspace)
          : join(
              category === 'webhook'
                ? webhookHomes(workspace)
                : previewHomes(workspace),
              id,
              'home',
            );
  const filename = category === 'plugin' ? `${id}.json` : 'credentials.json';
  const store = credentialStore(workspace, home, {
    filename,
    validate(value): Record<string, string> {
      if (
        !value ||
        typeof value !== 'object' ||
        Array.isArray(value) ||
        !Object.entries(value).every(
          ([key, secret]) =>
            /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && typeof secret === 'string',
        )
      )
        throw new Error('Invalid named credential file');
      return value as Record<string, string>;
    },
  });
  async function readVersion() {
    // A manually configured instance may already have a home but no saved credential.
    try {
      await lstat(join(home, filename));
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
        return;
      throw error;
    }
    return store.readVersion();
  }

  const prepare = async () => {
    if (category === 'plugin')
      await mkdir(dirname(home), { recursive: true, mode: 0o700 });
  };
  return {
    ...store,
    stage(value: Record<string, string>) {
      const candidate = store.stage(value);
      return {
        ...candidate,
        async activate(authorize: () => Promise<void>) {
          await prepare();
          return candidate.activate(authorize);
        },
      };
    },
    async save(...args: Parameters<typeof store.save>) {
      await prepare();
      return store.save(...args);
    },
    readVersion,
    async read() {
      return (await readVersion())?.value;
    },
  };
}
