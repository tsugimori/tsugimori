import type { Browser, BrowserContext } from 'playwright-core';

interface BrowserProfile {
  open(browser: Browser): Promise<BrowserContext>;
}

const anonymous: BrowserProfile = {
  open: (browser) =>
    browser.newContext({
      acceptDownloads: false,
      permissions: [],
      serviceWorkers: 'block',
    }),
};

export const browserProfileFor: (url: URL) => BrowserProfile = () => anonymous;
