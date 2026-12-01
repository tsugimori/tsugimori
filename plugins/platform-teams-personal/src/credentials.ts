import { credentialStore as sharedStore } from '@tsugimori/plugin-sdk';

import { mri, object, string } from './wire.ts';

export interface SavedLogin {
  account: string;
  displayName: string;
  refreshToken: string;
}

export const credentialName = 'refresh-token.json';

export function credentialStore(workspace: string, home: string) {
  const store = sharedStore(workspace, home, {
    filename: credentialName,
    label: 'Teams Personal login file',
    validate(value): SavedLogin {
      const data = object(value) ?? {};
      const account = mri(data.account);
      const displayName = string(data.displayName);
      const refreshToken = string(data.refreshToken);
      if (!account || !displayName || !refreshToken)
        throw new Error('Invalid Teams Personal credential file');
      return { account, displayName, refreshToken };
    },
  });
  return {
    ...store,
    async readVersion() {
      const saved = await store.readVersion();
      if (saved) return { login: saved.value, version: saved.version };
    },
  };
}
