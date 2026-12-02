import type { Browser, CDPSession } from 'playwright-core';

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { BrowserDownloads } from '../src/browser-downloads.ts';
import { TaskBrowserSession } from '../src/browser-session.ts';
import { browseWebPage } from '../src/web-browse.ts';
import { webDownloadTool } from '../src/web-download.ts';

const pageUrl = 'https://1.1.1.1/';
const imageUrl = 'https://cdn.example.test/image.png';
const image = Buffer.from('89504e470d0a1a0a', 'hex');

class FakeCDP extends EventEmitter {
  readonly reads: string[] = [];
  readonly #bodies = new Map<string, Buffer>();

  async send(method: string, args?: { requestId: string }) {
    if (
      method === 'Network.enable' ||
      method === 'Emulation.setUserAgentOverride'
    )
      return;
    assert.equal(method, 'Network.getResponseBody');
    const id = args!.requestId;
    this.reads.push(id);
    return {
      body: this.#bodies.get(id)!.toString('base64'),
      base64Encoded: true,
    };
  }

  setupCapture(downloads: BrowserDownloads, signal: AbortSignal) {
    return downloads.record(this as unknown as CDPSession, signal);
  }

  response(
    requestId: string,
    url: string,
    bytes: Buffer,
    options: {
      advertised?: number;
      from?: string;
      mime?: string;
      status?: number;
    } = {},
  ) {
    if (options.from)
      this.emit('Network.requestWillBeSent', {
        requestId,
        redirectResponse: { url: options.from },
      });
    this.#bodies.set(requestId, bytes);
    this.emit('Network.responseReceived', {
      requestId,
      type: 'Image',
      response: {
        url,
        mimeType: options.mime ?? 'image/png',
        status: options.status ?? 200,
        headers:
          options.advertised === undefined
            ? {}
            : { 'Content-Length': options.advertised },
      },
    });
    this.emit('Network.dataReceived', { requestId, dataLength: bytes.length });
    this.emit('Network.loadingFinished', { requestId });
  }
}

function fakeBrowser(truncated = false) {
  let launches = 0;
  let closes = 0;
  const pages: { closed: boolean; url: string }[] = [];
  class TimeoutError extends Error {}
  return {
    get launches() {
      return launches;
    },
    get closes() {
      return closes;
    },
    pages,
    async launch() {
      launches++;
      const contexts: (() => void)[] = [];
      const browser = Object.assign(new EventEmitter(), {
        version: () => '159',
        async newContext() {
          const cdp = new FakeCDP();
          const page = { closed: false, url: '' };
          const context = Object.assign(new EventEmitter(), {
            route: async () => {},
            routeWebSocket: async () => {},
            newCDPSession: async () => cdp,
            async newPage() {
              pages.push(page);
              return {
                async goto(url: string) {
                  page.url = url;
                  cdp.response('img', imageUrl, image);
                  return {
                    status: () => 200,
                    text: async () =>
                      '<title>Page title</title><p>Page body</p>',
                  };
                },
                content: async () =>
                  '<title>Page title</title><p>Page body</p>',
                url: () => page.url,
                waitForLoadState: async () => {},
                evaluate: async () => ({
                  content: 'Page body',
                  title: 'Page title',
                  replyLoginRequired: false,
                  scripts: [],
                  truncated,
                }),
              };
            },
            async close() {
              page.closed = true;
              cdp.emit('close');
              context.emit('close');
            },
          });
          contexts.push(() => void context.close());
          return context;
        },
      });
      return {
        browser: browser as unknown as Browser,
        errors: { TimeoutError } as typeof import('playwright-core').errors,
        async close() {
          closes++;
          for (const close of contexts) close();
          browser.emit('disconnected');
        },
      };
    },
  };
}

test('two web.browse calls keep their pages open in one browser and close it at task end', async (t) => {
  const lifetime = new AbortController();
  const fake = fakeBrowser(true);
  const browser = new TaskBrowserSession(lifetime.signal, fake.launch);
  const downloads = new BrowserDownloads(lifetime.signal);
  t.after(async () => {
    lifetime.abort();
    await browser.close();
    await downloads.close();
  });
  for (const suffix of ['one', 'two']) {
    const url = pageUrl + suffix;
    const result = await browseWebPage(
      url,
      lifetime.signal,
      0,
      { browser, downloads },
      {
        taskId: 'test',
        workdir: async () => assert.fail('No screenshot was requested'),
      },
    );
    assert.equal(result.url, url);
    assert.equal(result.identity, 'anonymous');
    assert.equal(result.truncated, true);
    assert.equal(result.capture, undefined);
  }
  assert.equal(fake.launches, 1);
  assert.deepEqual(
    fake.pages.map(({ closed, url }) => [closed, url]),
    [
      [false, pageUrl + 'one'],
      [false, pageUrl + 'two'],
    ],
  );
  await browser.close();
  assert.equal(fake.closes, 1);
  assert.ok(fake.pages.every(({ closed }) => closed));
});

test('an abort closes the task browser and its pages', async (t) => {
  const lifetime = new AbortController();
  const fake = fakeBrowser();
  const browser = new TaskBrowserSession(lifetime.signal, fake.launch);
  const downloads = new BrowserDownloads(lifetime.signal);
  t.after(async () => {
    lifetime.abort();
    await browser.close();
    await downloads.close();
  });
  await browseWebPage(pageUrl, lifetime.signal, 0, { browser, downloads });
  lifetime.abort();
  await browser.close();
  assert.equal(fake.launches, 1);
  assert.equal(fake.closes, 1);
  assert.equal(fake.pages[0]!.closed, true);
});

test('a waiting task evicts an idle browser and a task can browse again after eviction', async (t) => {
  const lifetime = new AbortController();
  const fake = fakeBrowser();
  const browsers = Array.from(
    { length: 3 },
    () => new TaskBrowserSession(lifetime.signal, fake.launch),
  );
  t.after(async () => {
    lifetime.abort();
    await Promise.all(browsers.map((browser) => browser.close()));
  });
  for (const browser of browsers)
    await browser.use(lifetime.signal, async () => {});
  assert.equal(fake.launches, 3);
  assert.equal(fake.closes, 1);
  await browsers[0]!.use(lifetime.signal, async () => {});
  assert.equal(fake.launches, 4);
  assert.equal(fake.closes, 2);
});

test('a task browser expires after ten minutes', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const lifetime = new AbortController();
  const fake = fakeBrowser();
  const browser = new TaskBrowserSession(lifetime.signal, fake.launch);
  t.after(() => browser.close());
  await browser.use(lifetime.signal, async () => {});
  t.mock.timers.tick(600_000);
  await browser.use(lifetime.signal, async () => {});
  assert.equal(fake.launches, 2);
  assert.equal(fake.closes, 1);
});

test('web.download uses a recorded redirected image without a new network request and falls back on misses', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'tsugimori-page-download-'));
  const lifetime = new AbortController();
  const downloads = new BrowserDownloads(lifetime.signal);
  t.after(async () => {
    lifetime.abort();
    await downloads.close();
    await rm(directory, { recursive: true, force: true });
  });
  const from = 'https://example.test/redirect';
  const cdp = new FakeCDP();
  await cdp.setupCapture(downloads, lifetime.signal);
  cdp.response('image', imageUrl, image, { from });
  let requests = 0;
  const temporaryFiles = new Set<string>();
  const tool = webDownloadTool({
    workdir: async () => directory,
    task: {
      signal: lifetime.signal,
      temporaryFiles,
      page: (url, signal) => downloads.get(url, signal),
    },
    io: {
      connect: () => assert.fail('DNS must reject the uncached host'),
      request: async () => assert.fail('DNS must reject the uncached host'),
      resolve: async () => {
        requests++;
        return [];
      },
    },
  });
  const context = {
    chat: { adapterId: 'fake', chatId: 'one' },
    principal: { adapterId: 'fake', userId: 'user' },
    taskId: 'task-one',
    signal: lifetime.signal,
  };
  for (const url of [imageUrl, from]) {
    const file = (await tool.run({ url }, context)) as {
      path: string;
      source: string;
      url: string;
    };
    assert.equal(file.source, 'page');
    assert.equal(file.url, imageUrl);
    assert.deepEqual(await readFile(file.path), image);
  }
  assert.equal(requests, 0);
  assert.equal(temporaryFiles.size, 2);
  await assert.rejects(
    tool.run({ url: 'https://uncached.example.test/' }, context),
    /could not be resolved/,
  );
  assert.equal(requests, 1);
});

test('browser recordings enforce both budgets before asking Chromium for the body', async (t) => {
  const lifetime = new AbortController();
  const downloads = new BrowserDownloads(lifetime.signal, 8, 14);
  const cdp = new FakeCDP();
  const second = new FakeCDP();
  t.after(async () => {
    lifetime.abort();
    await downloads.close();
  });
  await cdp.setupCapture(downloads, lifetime.signal);
  await second.setupCapture(downloads, lifetime.signal);
  const url = (id: string) => new URL(id, 'https://files.example.test/');
  const load = (
    session: FakeCDP,
    id: string,
    size: number,
    advertised?: number,
    status?: number,
  ) =>
    session.response(id, url(id).href, Buffer.alloc(size), {
      advertised,
      status,
    });
  load(cdp, 'header-over', 4, 9);
  load(cdp, 'stream-over', 9);
  load(cdp, 'range', 4, 4, 206);
  load(cdp, 'first', 8);
  load(second, 'total-over', 7);
  load(second, 'second', 6);
  assert.equal(
    (await downloads.get(url('first'), lifetime.signal))?.bytes.length,
    8,
  );
  assert.equal(
    (await downloads.get(url('second'), lifetime.signal))?.bytes.length,
    6,
  );
  for (const id of ['header-over', 'stream-over', 'range', 'total-over'])
    assert.equal(await downloads.get(url(id), lifetime.signal), undefined);
  assert.deepEqual(cdp.reads, ['first']);
  assert.deepEqual(second.reads, ['second']);
});
