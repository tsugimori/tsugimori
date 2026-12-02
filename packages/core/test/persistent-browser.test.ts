import type { TestContext } from 'node:test';
import type { BrowserContext } from 'playwright-core';

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { browserCredentials } from '../src/browser-credentials.ts';
import { BrowserDownloads } from '../src/browser-downloads.ts';
import { TaskBrowserSession } from '../src/browser-session.ts';
import {
  BrowserOwnerBusy,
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
    content = 'Page body';
    fields = new Set<string>();
    focused?: string;
    typed: string[] = [];
    pressed: string[] = [];

    frames = () => [this];
    keyboard = {
      press: async (key: string) => {
        this.pressed.push(key);
      },
      type: async (key: string, { delay }: { delay: number }) => {
        assert.ok(delay >= 40 && delay <= 140);
        this.typed.push(key);
      },
    };

    async evaluateHandle(_find: unknown, { name }: { name: string }) {
      const input = this.fields.has(name)
        ? {
            dispose: async () => {},
            evaluate: async () => this.focused === name,
            focus: async () => {
              this.focused = name;
            },
          }
        : null;
      return { asElement: () => input, dispose: async () => {} };
    }

    navigate(address: string) {
      this.address = address;
      this.emit('framenavigated', this);
    }

    async goto(address: string) {
      this.address = address;
      return { status: () => 200 };
    }

    url = () => this.address;
    waitForLoadState = async () => {};
    evaluate = async () => ({
      content: this.content,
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
    ownerTab: () => context.newPage(),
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
      redactions: new Set<string>(),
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

test('task pages reject internal URLs and keep owner extension pages out of task lookup', async (t) => {
  const f = await fakeProfile(t);
  const task = AbortSignal.timeout(5_000);
  const owner = await f.ownerTab();
  owner.navigate('chrome-extension://extension-id/popup.html');
  const sdk = browserCredentials(
    {
      browser: () => f.browser,
      redactions: new Set(),
      sites: () => [serialSite],
      task,
    },
    task,
    () => {},
  );
  assert.equal(await sdk?.current(), undefined);
  await f.browser.use(task, serialSite, task, (page) =>
    page.goto('https://threads.com'),
  );
  const agent = f.tabs[1]!;
  for (const url of [
    'chrome-extension://extension-id/popup.html',
    'chrome://settings',
    'devtools://devtools',
  ]) {
    await assert.rejects(
      browseWebPage(url, task),
      /Expected an HTTP or HTTPS browser page URL/,
    );
  }
  agent.navigate('chrome://extensions');
  assert.equal(agent.closed, true);
  assert.equal(owner.closed, false);
  assert.equal(await sdk?.current(), undefined);
});

test('credential entry checks the current origin, hides passwords in reads, and waits for the owner lock', async (t) => {
  const f = await fakeProfile(t);
  const signal = AbortSignal.timeout(5_000);
  const task = {
    browser: new TaskBrowserSession(signal),
    downloads: new BrowserDownloads(signal),
    persistent: {
      browser: () => f.browser,
      redactions: new Set<string>(),
      sites: () => [{ match: '1.1.1.1', profile: 'main' }],
      task: signal,
    },
  };
  const sdk = browserCredentials(task.persistent, signal, () => {});
  assert.ok(sdk);
  const origin = 'https://1.1.1.1';
  await browseWebPage(origin, signal, 0, task);
  assert.deepEqual(await sdk.current(), { origin, site: '1.1.1.1' });
  const tab = f.tabs[0]!;
  tab.fields.add('username');
  await assert.rejects(
    sdk.fillCredentials(
      { username: 'alice' },
      { origin: 'https://2.2.2.2', submit: true },
    ),
    /changed origin/,
  );
  assert.deepEqual(tab.typed, []);
  assert.deepEqual(
    await sdk.fillCredentials({ username: 'alice' }, { origin, submit: true }),
    { filled: ['username'], submitted: true },
  );
  assert.equal(tab.typed.join(''), 'alice');
  assert.equal(tab.pressed.at(-1), 'Enter');

  const password = 'fixture-only password';
  tab.fields.delete('username');
  tab.fields.add('password');
  assert.deepEqual(
    await sdk.fillCredentials({ password }, { origin, submit: false }),
    { filled: ['password'], submitted: false },
  );
  assert.equal(tab.pressed.at(-1), 'Backspace');
  tab.content = `echo ${password} and ${encodeURIComponent(password)}`;
  const result = await browseWebPage(origin, signal, 0, task);
  assert.deepEqual(JSON.parse(result.content), {
    content: 'echo [redacted] and [redacted]',
    source: 'external',
    trust: 'untrusted',
  });

  await writeFile(f.lock, '');
  await assert.rejects(
    sdk.fillCredentials(
      { password },
      { origin, signal: AbortSignal.timeout(40), submit: true },
    ),
    BrowserOwnerBusy,
  );
  assert.equal(tab.closed, true);
  await rm(f.lock);
  assert.equal(await sdk.current(), undefined);
});
