import type { TestContext } from 'node:test';
import type { BrowserContext } from 'playwright-core';

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { BrowserDownloads } from '../src/browser-downloads.ts';
import { TaskBrowserSession } from '../src/browser-session.ts';
import {
  browserSiteFor,
  PersistentBrowser,
} from '../src/persistent-browser.ts';
import { browseWebPage } from '../src/web-browse.ts';

const serialSite = { concurrent: false, match: 'threads.com', profile: 'main' };
const otherSite = { match: 'x.com', profile: 'main' };

async function fakeProfile(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'tsugimori-profile-'));
  class Tab extends EventEmitter {
    closed = false;
    address = '';

    async goto(address: string) {
      this.address = address;
      return { status: () => 200 };
    }

    url = () => this.address;
    waitForLoadState = async () => {};
    evaluate = async () => ({
      content: 'Page body',
      replyLoginRequired: false,
      scripts: [],
      title: 'Page title',
      truncated: false,
    });

    async close() {
      this.closed = true;
      this.emit('close');
    }
  }
  const tabs: Tab[] = [];
  const context = Object.assign(new EventEmitter(), {
    async newPage() {
      const tab = new Tab();
      tabs.push(tab);
      return tab;
    },
    async close() {
      await Promise.all(
        tabs.filter((tab) => !tab.closed).map((tab) => tab.close()),
      );
      context.emit('close');
    },
  });
  let launches = 0;
  const browser = new PersistentBrowser(directory, ':99', async () => {
    launches++;
    return {
      context: context as unknown as BrowserContext,
      errors: {
        TimeoutError: class extends Error {},
      } as typeof import('playwright-core').errors,
    };
  });
  t.after(async () => {
    await browser.close();
    await rm(directory, { recursive: true, force: true });
  });
  return {
    browser,
    lock: join(directory, 'owner.lock'),
    tabs,
    launches: () => launches,
  };
}

test('browser sites match DNS labels and prefer the most specific domain', () => {
  const specific = { ...serialSite, match: 'help.threads.com' };
  const sites = [serialSite, specific];
  for (const host of ['threads.com', 'www.threads.com.', 'WWW.THREADS.COM'])
    assert.equal(
      browserSiteFor(new URL(`https://${host}/`), sites),
      serialSite,
    );
  assert.equal(
    browserSiteFor(new URL('https://docs.help.threads.com/'), sites),
    specific,
  );
  for (const host of ['notthreads.com', 'threads.com.example.org'])
    assert.equal(browserSiteFor(new URL(`https://${host}/`), sites), undefined);
});

test('a headed browser shares one process and keeps a separate tab and site lease per task', async (t) => {
  const { browser, tabs, launches } = await fakeProfile(t);
  const first = new AbortController();
  const second = new AbortController();
  const read = async (page: unknown) => page;
  const firstTab = await browser.use(
    first.signal,
    serialSite,
    first.signal,
    read,
  );
  assert.equal(
    await browser.use(first.signal, otherSite, first.signal, read),
    firstTab,
  );
  const secondTab = await browser.use(
    second.signal,
    otherSite,
    second.signal,
    read,
  );
  assert.notEqual(firstTab, secondTab);
  assert.equal(launches(), 1);
  const pending = browser.use(
    second.signal,
    serialSite,
    second.signal,
    async (page) => {
      assert.equal(tabs[0]!.closed, true);
      return page;
    },
  );
  await setImmediate();
  assert.equal(tabs[0]!.closed, false);
  first.abort();
  await browser.closeTask(first.signal);
  assert.equal(await pending, secondTab);
  assert.equal(tabs[1]!.closed, false);
  assert.equal(tabs.length, 2);
});

test('the owner lock stops an active read, reports a busy deadline, and allows reads after disconnect', async (t) => {
  const { browser, lock, tabs } = await fakeProfile(t);
  const active = new AbortController();
  const timer = setTimeout(
    () => active.abort(new Error('Owner lock did not clear')),
    3_000,
  );
  t.after(() => clearTimeout(timer));
  const started = Promise.withResolvers<void>();
  const interrupted = Promise.withResolvers<unknown>();
  const reading = browser.use(
    active.signal,
    otherSite,
    active.signal,
    async (page, _errors, signal) => {
      if (tabs.length > 1) return page;
      started.resolve();
      signal.addEventListener(
        'abort',
        () => interrupted.resolve(signal.reason),
        { once: true },
      );
      return new Promise<never>(() => {});
    },
  );
  await started.promise;
  await writeFile(lock, '');
  assert.match(String(await interrupted.promise), /in use by the owner/);
  const deadline = new AbortController();
  const queued = browser.use(
    new AbortController().signal,
    otherSite,
    deadline.signal,
    async () => assert.fail('opened a page while the owner held the lock'),
  );
  const rejected = assert.rejects(queued, /in use by the owner/);
  deadline.abort();
  await rejected;
  assert.equal(tabs[0]!.closed, true);
  await rm(lock);
  await reading;
  assert.equal(tabs.length, 2);
  assert.equal(tabs[1]!.closed, false);
});

test('web.browse returns the configured identity and uses the same persistent tab on repeat calls', async (t) => {
  const { browser, tabs } = await fakeProfile(t);
  const lifetime = new AbortController();
  const task = {
    browser: new TaskBrowserSession(lifetime.signal, async () =>
      assert.fail('launched an anonymous browser'),
    ),
    downloads: new BrowserDownloads(lifetime.signal),
    persistent: {
      browser: () => browser,
      // Use a public IP in this fixture to avoid a DNS lookup.
      sites: () => [{ match: '1.1.1.1', profile: 'main' }],
      task: lifetime.signal,
    },
  };
  for (const suffix of ['one', 'two']) {
    const url = `https://1.1.1.1/${suffix}`;
    const result = await browseWebPage(url, lifetime.signal, 0, task);
    assert.equal(result.url, url);
    assert.equal(result.identity, 'main');
  }
  assert.equal(tabs.length, 1);
  lifetime.abort();
  await browser.closeTask(lifetime.signal);
  assert.equal(tabs[0]!.closed, true);
});
