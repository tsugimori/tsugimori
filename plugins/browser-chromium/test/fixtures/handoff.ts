import type { DisplayHandoffService } from '@tsugimori/plugin-sdk';

export function fakeHandoff(controlUrl = 'https://browser.example.test') {
  let active = false;
  const listeners = new Set<() => void>();
  const service: DisplayHandoffService = {
    available: () => true,
    begin: async () => ({ url: controlUrl, async end() {} }),
    viewerUrl: () => undefined,
    controlUrl: () => controlUrl,
    display: ':99',
    onOwnerChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    ownerActive: () => active,
  };
  return {
    service,
    async setOwner(connected: boolean) {
      active = connected;
      for (const listener of listeners) listener();
    },
  };
}
