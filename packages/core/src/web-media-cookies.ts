import type { BrowserContext } from 'playwright-core';

import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { BrowseTask } from './web-browse.ts';

import { untilAborted } from './abort.ts';
import { browserSiteFor, matchesBrowserDomain } from './browser-network.ts';

interface Cookie {
  domain: string;
  expires: number;
  httpOnly: boolean;
  name: string;
  partitionKey?: unknown;
  partitionKeyOpaque?: boolean;
  path: string;
  secure: boolean;
  value: string;
}

export function siteMediaCookies(
  cookies: readonly Cookie[],
  registrableDomain: string,
) {
  return cookies.filter(
    (cookie) =>
      matchesBrowserDomain(
        cookie.domain.replace(/^\./u, ''),
        registrableDomain,
      ) &&
      !cookie.partitionKey &&
      !cookie.partitionKeyOpaque &&
      !(cookie.expires > 0 && cookie.expires <= Date.now() / 1000) &&
      [cookie.domain, cookie.path, cookie.name, cookie.value].every(
        (part) => !/[\r\n\t\0]/u.test(part),
      ),
  );
}

// Ask Chromium to apply its public suffix rules in a locally fulfilled document.
// A fresh page makes the origin-agent-cluster setting independent of the task tab.
async function registrableDomain(
  context: BrowserContext,
  url: URL,
  signal: AbortSignal,
) {
  const host = url.hostname.replace(/\.$/u, '');
  const source = new URL('/.tsugimori-media-site', `https://${host}`).href;
  const page = await context.newPage();
  const close = () => page.close().catch(() => {});
  const abort = () => {
    void close();
  };
  signal.addEventListener('abort', abort, { once: true });
  try {
    signal.throwIfAborted();
    await page.route('**/*', (route) =>
      route.request().url() === source
        ? route.fulfill({
            status: 200,
            contentType: 'text/html',
            headers: { 'origin-agent-cluster': '?0' },
            body: '<!doctype html>',
          })
        : route.abort(),
    );
    await page.goto(source, { waitUntil: 'domcontentloaded', timeout: 5000 });
    return await page.evaluate((hostname) => {
      const labels = hostname.split('.');
      for (let offset = labels.length - 2; offset > 0; offset--) {
        const suffix = labels.slice(offset).join('.');
        try {
          document.domain = suffix;
          if (document.domain === suffix) return suffix;
        } catch {
          // Public suffixes cannot be set as document.domain.
        }
      }
      return hostname;
    }, host);
  } finally {
    signal.removeEventListener('abort', abort);
    await close();
  }
}

export function netscapeCookies(cookies: readonly Cookie[]) {
  return (
    '# Netscape HTTP Cookie File\n' +
    cookies
      .map(
        (cookie) =>
          [
            (cookie.httpOnly ? '#HttpOnly_' : '') + cookie.domain,
            cookie.domain.startsWith('.') ? 'TRUE' : 'FALSE',
            cookie.path,
            cookie.secure ? 'TRUE' : 'FALSE',
            Math.max(0, Math.floor(cookie.expires)),
            cookie.name,
            cookie.value,
          ].join('\t') + '\n',
      )
      .join('')
  );
}

export async function exportMediaCookies(
  task: BrowseTask,
  url: URL,
  directory: string,
  signal: AbortSignal,
) {
  const persistent = task.persistent;
  const site = persistent && browserSiteFor(url, persistent.sites());
  if (!persistent || !site) return;
  const browser = persistent.browser();
  if (!browser) return;
  const selected = await browser.use(
    persistent.task,
    site,
    signal,
    async (page, _errors, operation) => {
      const session = await page.context().newCDPSession(page);
      try {
        const domain = await registrableDomain(page.context(), url, operation);
        const { cookies } = await untilAborted(operation, () =>
          session.send('Storage.getCookies'),
        );
        return siteMediaCookies(cookies, domain);
      } finally {
        await session.detach().catch(() => {});
      }
    },
    undefined,
    persistent.sites,
  );
  const current = browserSiteFor(url, persistent.sites());
  if (!current || current.match !== site.match) return;
  if (!selected.length) return;
  signal.throwIfAborted();
  const path = join(directory, 'cookies.txt');
  await writeFile(path, netscapeCookies(selected), {
    flag: 'wx',
    mode: 0o600,
    signal,
  });
  return {
    path,
    redact(value: string) {
      for (const { value: secret } of selected)
        if (value === secret) return '[redacted]';
        else if (secret.length >= 6)
          value = value.replaceAll(secret, '[redacted]');
      return value;
    },
  };
}
