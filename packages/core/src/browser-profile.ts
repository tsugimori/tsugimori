import type {
  Browser,
  BrowserContext,
  CDPSession,
  Page,
} from 'playwright-core';

interface BrowserProfile {
  open(browser: Browser, proxy: string): Promise<BrowserSession>;
}

interface BrowserSession {
  context: BrowserContext;
  newPage(prepare?: (session: CDPSession) => Promise<void>): Promise<Page>;
}

// Chrome adds the q-values: zh-TW,zh;q=0.9,en;q=0.8.
const acceptLanguage = 'zh-TW,zh,en';

/** Desktop Chrome identity for the bundled browser version, without the headless markers. */
// Match the Chromium major in the pinned Playwright package for HTTP downloads
// that run without a browser. Browser contexts supply their actual version.
export function desktopIdentity(version = '159') {
  const major = /^\d+/u.exec(version)?.[0] ?? '0';
  return {
    userAgent: `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`,
    acceptLanguage,
    // Client hints otherwise report a "HeadlessChrome" brand.
    userAgentMetadata: {
      brands: [
        { brand: 'Google Chrome', version: major },
        { brand: 'Chromium', version: major },
        { brand: 'Not/A)Brand', version: '24' },
      ],
      fullVersion: version,
      platform: 'Linux',
      platformVersion: '',
      architecture: 'x86',
      model: '',
      mobile: false,
    },
  };
}

const anonymous: BrowserProfile = {
  async open(browser, proxy) {
    const identity = desktopIdentity(browser.version());
    const context = await browser.newContext({
      acceptDownloads: false,
      locale: 'zh-TW',
      permissions: [],
      proxy: { bypass: '<-loopback>', server: proxy },
      serviceWorkers: 'block',
      timezoneId: 'Asia/Taipei',
      userAgent: identity.userAgent,
      viewport: { width: 1366, height: 768 },
    });
    return {
      context,
      async newPage(prepare) {
        const page = await context.newPage();
        const session = await context.newCDPSession(page);
        await session.send('Emulation.setUserAgentOverride', identity);
        await prepare?.(session);
        return page;
      },
    };
  },
};

export const browserProfileFor: (url: URL) => BrowserProfile = () => anonymous;
