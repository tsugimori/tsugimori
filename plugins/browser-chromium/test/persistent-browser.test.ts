import type { TcpEgressProxy } from '@tsugimori/egress';
import type { PageSourceResult } from '@tsugimori/egress/web-page-source';
import type { BrowserSite } from '@tsugimori/plugin-sdk';
import type {
  BrowserEgressAudit,
  ToolContext,
  ToolDefinition,
} from '@tsugimori/plugin-sdk';
import type { TestContext } from 'node:test';
import type {
  Browser,
  BrowserContext,
  Page,
  Request,
  Route,
  WebSocketRoute,
} from 'playwright-core';

import { parseConfig } from '@tsugimori/config';
import { RouteTunnels, startEgressProxy } from '@tsugimori/egress';
import { renderWebText } from '@tsugimori/egress/web-page-source';
import { splitToolResult, ToolFailure } from '@tsugimori/plugin-sdk';
import { SqliteStore } from '@tsugimori/storage-sqlite';
import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import { EventEmitter } from 'node:events';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay, setImmediate } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { inflateSync } from 'node:zlib';
import { chromium, errors } from 'playwright-core';

import type { BrowserPopupLog } from '../src/browser-egress.ts';
import type { BrowserPopupOptions } from '../src/browser-popups.ts';

import { TaskRecorder } from '../../../packages/core/src/task-recorder.ts';
import { ToolDetails } from '../../../packages/core/src/tool-details.ts';
import {
  browserProxyRequest,
  fakeRoute,
} from '../../../packages/egress/test/fixtures/route.ts';
import { browserCredentials } from '../src/browser-credentials.ts';
import { BrowserDownloads } from '../src/browser-downloads.ts';
import {
  BrowserEgress,
  isInProcessFrame,
  removedFrameNote,
  withRemovedFrameNotes,
} from '../src/browser-egress.ts';
import { BrowserPopups, withPopupReport } from '../src/browser-popups.ts';
import {
  browserStartupWarning,
  TaskBrowserSession,
} from '../src/browser-session.ts';
import {
  BrowserOwnerBusy,
  PersistentBrowser,
} from '../src/persistent-browser.ts';
import { consequentialBrowserControl, webActTool } from '../src/web-act.ts';
import { browseWebPage, webBrowseTool } from '../src/web-browse.ts';
import { webHandoffTool, webHandoffUsable } from '../src/web-handoff.ts';
import { fakeHandoff } from './fixtures/handoff.ts';
import { testBrowserTiming } from './fixtures/timing.ts';

const serialSite = { concurrent: false, match: 'threads.com', profile: 'main' };
const otherSite = { match: 'x.com', profile: 'main' };
const fixturePng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jEL8AAAAASUVORK5CYII=',
  'base64',
);

interface FixtureControl {
  alt?: string;
  autocomplete?: string;
  checked?: boolean;
  click?(): Promise<void>;
  connected?: boolean;
  disabled?: boolean;
  href?: string;
  name?: string;
  options?: { label: string; value: string }[];
  origin?: string;
  pressed?: string;
  role: string;
  submitName?: string;
  tagName: string;
  text?: string;
  title?: string;
  type?: string;
  value?: string;
  visible?: boolean;
}

function loginInput(
  id: string,
  options: {
    autocomplete?: string;
    form?: { action: string };
    label?: string;
    maxLength?: number;
    type?: string;
    value?: string;
  } = {},
) {
  const {
    autocomplete = '',
    form,
    label = '',
    maxLength = -1,
    type = 'text',
    value = '',
  } = options;
  return {
    autocomplete,
    form,
    id,
    isConnected: true,
    labels: [{ textContent: label }],
    maxLength,
    type,
    value,
    getAttribute: () => null,
    getClientRects: () => [{}],
    hasAttribute: (attr: string) => attr === 'maxlength' && maxLength !== -1,
    matches: () => false,
  };
}

function isSnapshotArgument(arg: unknown) {
  return typeof arg === 'object' && arg !== null && 'textOffset' in arg;
}

async function fakeProfile(
  t: TestContext,
  routing?: ConstructorParameters<typeof PersistentBrowser>[3],
  initialBodyText = 'Page body '.repeat(25).trimEnd(),
) {
  const directory = await mkdtemp(join(tmpdir(), 'tsugimori-profile-'));
  class Tab extends EventEmitter {
    closed = false;
    address = '';
    bodyText = initialBodyText;
    documentSource = '';
    domSource = '<title>Page title</title><body>Page body</body>';
    navigations: string[] = [];
    front = false;
    fields = new Set<string>();
    inputs?: ReturnType<typeof loginInput>[];
    focused?: string;
    typed: string[] = [];
    pressed: string[] = [];
    controls: Record<string, FixtureControl> = {};
    devtools?: EventEmitter;
    redirectSession?: EventEmitter;
    socketHandler?: (socket: WebSocketRoute) => Promise<void>;
    readonly cdpCalls: { method: string; options: unknown }[] = [];
    #refsValid = false;

    context = () => context;
    content = async () => this.domSource;
    frames = () => [this];
    mainFrame = () => this;
    page = () => this;
    parentFrame = () => null;
    routeWebSocket = async (
      _pattern: string,
      handler: Tab['socketHandler'],
    ) => {
      this.socketHandler = handler;
    };
    isClosed = () => this.closed;
    locator = () => ({ evaluateAll: async () => {} });
    screenshot = async () => fixturePng;
    keyboard = {
      press: async (key: string) => {
        this.pressed.push(key);
        const input = this.inputs?.find(({ id }) => id === this.focused);
        if (input && key === 'Backspace') input.value = '';
      },
      type: async (key: string, { delay }: { delay: number }) => {
        const { max, min } = testBrowserTiming.typingDelayMs;
        assert.ok(delay >= min && delay <= max);
        this.typed.push(key);
        const input = this.inputs?.find(({ id }) => id === this.focused);
        if (input) input.value += key;
      },
    };

    async evaluateHandle(
      find: unknown,
      {
        anchor,
        ...args
      }: {
        anchor?: { node?: ReturnType<typeof loginInput> };
        name: string;
      },
    ) {
      const location = new URL(this.address);
      const node = this.inputs
        ? (runInNewContext(`(${find})(args)`, {
            args: { ...args, anchor: anchor?.node },
            document: { querySelectorAll: () => this.inputs },
            getComputedStyle: () => ({ visibility: 'visible' }),
            location,
            URL,
          }) as ReturnType<typeof loginInput> | null)
        : undefined;
      const match = this.inputs
        ? node?.id
        : this.fields.has(args.name)
          ? args.name
          : undefined;
      const input = match
        ? {
            dispose: async () => {},
            evaluate: async (evaluate: unknown, arg: unknown) =>
              node
                ? runInNewContext(`(${evaluate})(node, arg)`, {
                    arg,
                    document: {
                      activeElement: this.inputs?.find(
                        ({ id }) => id === this.focused,
                      ),
                    },
                    location: new URL(this.address),
                    node,
                    URL,
                  })
                : this.focused === match,
            focus: async () => {
              this.focused = match;
            },
            node,
          }
        : null;
      return { asElement: () => input, dispose: async () => {} };
    }

    navigate(address: string) {
      this.address = address;
      this.emit('framenavigated', this);
    }

    async goto(address: string) {
      this.navigations.push(address);
      this.address = address;
      return {
        status: () => 200,
        text: async () => this.documentSource,
        url: () => address,
      };
    }

    async bringToFront() {
      this.front = true;
    }

    title = async () => 'Page title';
    url = () => this.address;
    waitForLoadState = async () => {};
    ariaSnapshotJSON = async () => {
      this.#refsValid = true;
      return Object.entries(this.controls).map(
        ([ref, { disabled, name, role }]) => ({
          disabled,
          name,
          ref,
          role,
        }),
      );
    };
    getByRef(ref: string) {
      const control = this.controls[ref]!;
      const view = { origin: control.origin ?? new URL(this.address).origin };
      const element = {
        get isConnected() {
          return control.connected !== false;
        },
        autocomplete: control.autocomplete ?? '',
        baseURI: this.address,
        get checked() {
          return control.checked;
        },
        checkVisibility: () => control.visible !== false,
        closest: () => null,
        getAttribute: (attribute: string) => {
          if (attribute === 'aria-checked' && control.checked !== undefined)
            return String(control.checked);
          if (attribute === 'href') return control.href ?? null;
          return null;
        },
        getBoundingClientRect: () => ({ width: 10, height: 10 }),
        getRootNode: () => ({ nodeType: 9 }),
        innerText: control.text,
        matches: (selector: string) =>
          selector === 'a[href], area[href]'
            ? (control.tagName === 'A' || control.tagName === 'AREA') &&
              control.href !== undefined
            : control.disabled === true,
        options: control.options?.map((option) => ({
          ...option,
          matches: () => false,
        })),
        ownerDocument: { defaultView: { ...view, top: undefined } },
        querySelectorAll: (selector: string) => {
          if (selector === 'img[alt]')
            return control.alt === undefined
              ? []
              : [{ getAttribute: () => control.alt }];
          return control.title === undefined
            ? []
            : [
                {
                  getAttribute: (attribute: string) =>
                    attribute === 'title' ? control.title : null,
                },
              ];
        },
        form: control.submitName
          ? {
              getRootNode: () => ({
                querySelectorAll: () => [
                  {
                    get form() {
                      return element.form;
                    },
                    getAttribute: () => null,
                    getRootNode: () => ({}),
                    innerText: control.submitName,
                    parentNode: { children: [] },
                    matches: () => false,
                    tagName: 'BUTTON',
                    type: 'submit',
                  },
                ],
              }),
            }
          : undefined,
        tagName: control.tagName,
        type: control.type,
        get value() {
          return control.value;
        },
      };
      Object.assign(element.ownerDocument.defaultView, {
        top: element.ownerDocument.defaultView,
      });
      return {
        ariaSnapshotJSON: async () => {
          this.#refsValid = false;
          return [{ name: control.name ?? control.text, role: control.role }];
        },
        elementHandle: async () =>
          this.#refsValid
            ? {
                boundingBox: async () =>
                  control.connected === false
                    ? null
                    : { x: 4, y: 6, width: 10, height: 10 },
                click: async () => control.click?.(),
                dispose: async () => {},
                evaluate: async (
                  fn: (node: Element, options: { origin: string }) => unknown,
                  options: { origin: string },
                ) => fn(element as unknown as Element, options),
                ownerFrame: async () => ({
                  locator: (selector: string) => ({
                    ariaSnapshotJSON: async () => [
                      {
                        name: selector.includes(':nth-child(0)')
                          ? control.submitName
                          : (control.name ?? control.text),
                        role: control.role,
                      },
                    ],
                  }),
                }),
                fill: async (value: string) => {
                  control.value = value;
                },
                press: async (key: string) => {
                  control.pressed = key;
                },
                selectOption: async ({ value }: { value: string }) => {
                  control.value = value;
                },
                setChecked: async (checked: boolean) => {
                  control.checked = checked;
                },
              }
            : undefined,
      };
    }
    evaluate = async (fn?: unknown, arg?: unknown) =>
      fn && isSnapshotArgument(arg)
        ? // Run the real page snapshot so textOffset paging is covered.
          structuredClone(
            runInNewContext(`(${fn})(arg)`, {
              arg,
              document: {
                body: { innerText: this.bodyText },
                title: 'Page title',
              },
            }),
          )
        : fn && arg === undefined
          ? structuredClone(
              runInNewContext(`(${fn})()`, {
                document: { body: { innerText: this.bodyText } },
                innerHeight: 600,
                innerWidth: 800,
              }),
            )
          : {
              content: this.bodyText,
              height: 600,
              replyLoginRequired: false,
              scripts: [],
              text: this.bodyText,
              title: 'Page title',
              truncated: false,
              url: this.address,
              width: 800,
            };

    async close() {
      this.closed = true;
      this.emit('close');
    }
  }
  const tabs: Tab[] = [];
  let routeRequest: ((route: Route) => Promise<void>) | undefined;
  let routeSocket: Tab['socketHandler'];
  const context = Object.assign(new EventEmitter(), {
    async route(_pattern: string, handler: typeof routeRequest) {
      routeRequest = handler;
    },
    async routeWebSocket(_pattern: string, handler: Tab['socketHandler']) {
      routeSocket = handler;
    },
    async newPage() {
      const tab = new Tab();
      tabs.push(tab);
      return tab;
    },
    async newCDPSession(
      tab: Tab & {
        cdpError?: Error;
        cdpGate?: Promise<void>;
        detached?: number;
        fetchError?: Error;
        history?: string;
      },
    ) {
      await tab.cdpGate;
      if (tab.cdpError) throw tab.cdpError;
      const session = new EventEmitter();
      if (tab.history !== undefined)
        return Object.assign(session, {
          detach: async () => {},
          send: async (method: string) => {
            assert.equal(method, 'Page.getNavigationHistory');
            const url = tab.history;
            tab.history = undefined;
            return { currentIndex: 0, entries: [{ url }] };
          },
        });
      if (tab.redirectSession) tab.devtools = session;
      else tab.redirectSession = session;
      return Object.assign(session, {
        async detach() {
          tab.detached = (tab.detached ?? 0) + 1;
          if (tab.devtools === session) tab.devtools = undefined;
        },
        async send(method: string, options: unknown) {
          tab.cdpCalls.push({ method, options });
          if (method === 'Fetch.enable' && tab.fetchError) throw tab.fetchError;
          if (method === 'Page.getFrameTree')
            return { frameTree: { frame: { id: 'main' } } };
        },
      });
    },
    async close() {
      await Promise.all(
        tabs.filter((tab) => !tab.closed).map((tab) => tab.close()),
      );
      context.emit('close');
    },
  });
  const handoff = fakeHandoff();
  let launches = 0;
  let ownerAccess: () => boolean = () => false;
  let proxy: TcpEgressProxy | undefined;
  const browser = new PersistentBrowser(
    directory,
    ':99',
    async (_directory, _display, signal, access, resolveRoute) => {
      ownerAccess = access;
      launches++;
      if (routing)
        proxy = await startEgressProxy(signal, {
          kind: 'Browser page',
          shared: true,
          resolveRoute,
        });
      return {
        context: context as unknown as BrowserContext,
        proxy,
        errors: {
          TimeoutError: class extends Error {},
        } as typeof import('playwright-core').errors,
      };
    },
    routing,
    handoff.service,
    testBrowserTiming,
  );
  t.after(async () => {
    await browser.close();
    await rm(directory, { recursive: true, force: true });
  });
  return {
    browser,
    anonymousBrowser: Object.assign(new EventEmitter(), {
      newContext: async () => context,
      version: () => '159.0.0.0',
    }) as unknown as Browser,
    setOwner: handoff.setOwner,
    tabs,
    launches: () => launches,
    ownerAccess: () => ownerAccess(),
    proxy: () => proxy!.url,
    ownerTab: () => context.newPage(),
    /** Open a popup from `opener`, as Playwright reports it. */
    openPopup(
      opener: Tab,
      {
        address = '',
        ...options
      }: { address?: string; cdpGate?: Promise<void>; history?: string } = {},
    ) {
      const popup = Object.assign(new Tab(), options);
      popup.address = options.history
        ? 'chrome-error://chromewebdata/'
        : address;
      tabs.push(popup);
      opener.emit('popup', popup);
      return popup;
    },
    async request(
      tab: Tab | undefined,
      url: string,
      method = 'POST',
      options?: { body?: string; navigation?: boolean; status?: number },
    ) {
      const request = {
        url: () => url,
        frame: () => {
          if (!tab) throw new Error('No frame');
          return tab;
        },
        headers: () => ({ 'x-fixture-private': 'private-header' }),
        isNavigationRequest: () => Boolean(options?.navigation),
        method: () => method,
        postDataBuffer: () =>
          options?.body === undefined ? null : Buffer.from(options.body),
        response: async () => ({ status: () => options?.status ?? 201 }),
        redirectedFrom: () => null,
        sizes: async () => ({ responseBodySize: 8 }),
      } as unknown as Request;
      let continued = false;
      let aborted = false;
      await routeRequest!({
        request: () => request,
        continue: async () => {
          continued = true;
          context.emit('requestfinished', request);
        },
        abort: async () => {
          aborted = true;
        },
      } as unknown as Route);
      assert.notEqual(continued, aborted);
      return continued;
    },
    async socket(tab: Tab | undefined, url: string) {
      const sent: (string | Buffer)[] = [];
      let connected = false;
      let clientClosed = false;
      let serverClosed = false;
      let outgoing: ((message: string | Buffer) => void) | undefined;
      const socket = {
        close: async () => {
          clientClosed = true;
        },
        connectToServer: () => {
          connected = true;
          return {
            close: async () => {
              serverClosed = true;
            },
            send: (message: string | Buffer) => sent.push(message),
          };
        },
        onMessage: (handler: typeof outgoing) => {
          outgoing = handler;
        },
        url: () => url,
      } as unknown as WebSocketRoute;
      await (tab?.socketHandler ?? routeSocket)!(socket);
      return {
        get closed() {
          return clientClosed && serverClosed;
        },
        connected,
        send: (message: string | Buffer) => outgoing?.(message),
        sent,
      };
    },
  };
}

function fakeBrowserDns(t: TestContext) {
  const lookup = t.mock.method(dns, 'lookup', async (hostname: string) => [
    {
      address: hostname === 'private.threads.com' ? '127.0.0.1' : '1.1.1.1',
      family: 4,
    },
  ]);
  syncBuiltinESMExports();
  t.after(() => {
    lookup.mock.restore();
    syncBuiltinESMExports();
  });
}

test(
  'persistent browsing routes only matching sites, supports defaults and direct overrides, and audits the selected route',
  { timeout: 6_000 },
  async (t) => {
    fakeBrowserDns(t);
    const fake = await fakeRoute(t);
    const events: {
      event: string;
      route?: string;
      site?: string;
      taskId?: string;
    }[] = [];
    const routes = new RouteTunnels(({ event, route, site, taskId }) =>
      events.push({ event, route, site, taskId }),
    );
    t.after(() => routes.close());
    await routes.configure({ tpe: fake.config() });
    const sites = [otherSite, { ...serialSite, route: 'tpe' }];
    const f = await fakeProfile(t, { routes, sites: () => sites });
    await f.browser.start();
    assert.equal(f.browser.routeName('api.threads.com'), 'tpe');
    assert.deepEqual(await fake.records(), []);

    const directConnect = net.connect;
    const directServer = net.createServer((socket) =>
      socket.once('data', () =>
        socket.end(
          'HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 11\r\n\r\ndirect page',
        ),
      ),
    );
    directServer.listen(0, '127.0.0.1');
    t.after(() => void directServer.close());
    await EventEmitter.once(directServer, 'listening');
    const address = directServer.address();
    assert.ok(address && typeof address !== 'string');
    const dial = t.mock.method(
      net,
      'connect',
      (options: net.TcpNetConnectOpts) =>
        options.host === '1.1.1.1'
          ? new net.Socket().connect({ host: '127.0.0.1', port: address.port })
          : directConnect(options),
    );
    syncBuiltinESMExports();
    t.after(() => {
      dial.mock.restore();
      syncBuiltinESMExports();
    });
    const get = (host: string) =>
      browserProxyRequest(f.proxy(), `GET http://${host}/ HTTP/1.1`, host);
    assert.match(await get('api.threads.com'), /routed page$/);
    assert.match(await get('x.com'), /direct page$/);

    const task = conversationBrowseTask(f.browser, 'route-test', sites);
    const { signal } = task.lifetime;
    t.after(() => task.lifetime.abort());
    const tool = webBrowseTool(
      async () => assert.fail(),
      task,
      undefined,
      routes,
    );
    assert.ok(tool.schema && typeof tool.schema === 'object');
    const { properties } = tool.schema;
    assert.ok(
      properties && typeof properties === 'object' && 'route' in properties,
    );
    const routeSchema = properties.route;
    assert.ok(
      routeSchema && typeof routeSchema === 'object' && 'enum' in routeSchema,
    );
    assert.deepEqual(routeSchema.enum, ['tpe', 'direct']);
    const browse = (route?: string) =>
      tool.run(
        { url: 'https://x.com/', wait: 0, ...(route && { route }) },
        actContext(signal),
      );
    const audit: BrowserEgressAudit[] = [];
    f.browser.registerTask(signal, 'route-test', task.persistent.redactions, {
      audit(row) {
        audit.push(row);
        return undefined;
      },
      notify() {
        assert.fail();
      },
    });
    assert.equal(((await browse('tpe')) as { route: string }).route, 'tpe');
    assert.equal(((await browse()) as { route: string }).route, 'tpe');
    assert.match(await get('x.com'), /routed page$/);
    assert.match(await get('api.x.com'), /routed page$/);
    assert.match(await get('elsewhere.test'), /direct page$/);
    await f.request(f.tabs[0], 'https://api.x.com/write');
    assert.equal(audit[0]?.route, 'tpe');
    const proxy = new URL(f.proxy());
    const existing = net.connect({
      host: proxy.hostname,
      port: Number(proxy.port),
    });
    t.after(() => void existing.destroy());
    existing.write(
      'CONNECT api.x.com:443 HTTP/1.1\r\nHost: api.x.com:443\r\n\r\n',
    );
    const [response] = await EventEmitter.once(existing, 'data');
    assert.match(String(response), /^HTTP\/1\.1 200 /);
    const closed = EventEmitter.once(existing, 'close');
    assert.equal(
      ((await browse('direct')) as { route: string }).route,
      'direct',
    );
    await closed;
    assert.match(await get('api.x.com'), /direct page$/);
    assert.match(await get('threads.com'), /routed page$/);
    assert.deepEqual(
      events.filter(({ event }) => event === 'browser.route_set'),
      [
        {
          event: 'browser.route_set',
          route: 'tpe',
          site: 'x.com',
          taskId: 'test',
        },
        {
          event: 'browser.route_set',
          route: 'direct',
          site: 'x.com',
          taskId: 'test',
        },
      ],
    );
    await routes.close();
  },
);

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

test('a second tab that holds leases for its task shares them, and they end with that task', async (t) => {
  const { browser, tabs } = await fakeProfile(t);
  const turn = new AbortController();
  const other = new AbortController();
  const read = async (page: unknown) => page;
  const turnTab = await browser.use(turn.signal, serialSite, turn.signal, read);
  // A reader tab of the same turn, as web.read_posts opens, does not wait
  // for the turn's own hold on a one-task-at-a-time site.
  const reader = new AbortController();
  const readerTab = AbortSignal.any([turn.signal, reader.signal]);
  browser.registerTask(readerTab, undefined, new Set(), undefined, turn.signal);
  const readerPage = await browser.use(
    readerTab,
    serialSite,
    turn.signal,
    read,
  );
  assert.notEqual(readerPage, turnTab);
  reader.abort();
  await browser.closeTask(readerTab);
  assert.equal(tabs[1]!.closed, true);
  // Another task still waits for the turn, and gets the site when the turn
  // ends, even though the reader took the lease without the turn's own tab.
  const waiting = browser.use(other.signal, serialSite, other.signal, read);
  await setImmediate();
  assert.equal(tabs.length, 2);
  const memberTurn = new AbortController();
  const memberReader = AbortSignal.any([memberTurn.signal]);
  browser.registerTask(
    memberReader,
    undefined,
    new Set(),
    undefined,
    memberTurn.signal,
  );
  turn.abort();
  await browser.closeTask(turn.signal);
  const otherPage = await waiting;
  assert.ok(otherPage);
  other.abort();
  await browser.closeTask(other.signal);
  // A turn whose only tab was a reader releases the site when it ends.
  const memberPage = browser.use(
    memberReader,
    serialSite,
    memberTurn.signal,
    read,
  );
  assert.ok(await memberPage);
  const later = new AbortController();
  const next = browser.use(later.signal, serialSite, later.signal, read);
  await setImmediate();
  memberTurn.abort();
  await browser.closeTask(memberReader);
  assert.ok(await next);
  later.abort();
  await browser.closeTask(later.signal);
});

test(
  'owner takeover pauses an active read and retries on the same tab',
  { timeout: 3_000 },
  async (t) => {
    const { browser, setOwner, ownerAccess, tabs } = await fakeProfile(t);
    const active = new AbortController();
    const started = Promise.withResolvers<unknown>();
    const interrupted = Promise.withResolvers<unknown>();
    let reads = 0;
    const reading = browser.use(
      active.signal,
      otherSite,
      active.signal,
      async (page, _errors, signal) => {
        if (++reads > 1) return page;
        started.resolve(page);
        signal.addEventListener(
          'abort',
          () => interrupted.resolve(signal.reason),
          { once: true },
        );
        return new Promise<never>(() => {});
      },
    );
    const page = await started.promise;
    await setOwner(true);
    assert.equal(ownerAccess(), true);
    assert.match(String(await interrupted.promise), /in use by the owner/);
    assert.equal(tabs[0]!.closed, false);
    assert.equal(reads, 1);
    await setOwner(false);
    assert.equal(await reading, page);
    assert.equal(reads, 2);
    assert.equal(tabs.length, 1);
    assert.equal(tabs[0]!.closed, false);
    assert.equal(ownerAccess(), false);
  },
);

function resultControls(result: unknown) {
  return (
    result as {
      controls: {
        checked?: boolean;
        href?: string;
        name: string;
        ref: string;
        role: string;
        value?: string;
      }[];
    }
  ).controls;
}

function actContext(signal: AbortSignal): ToolContext {
  return {
    chat: { adapterId: 'fake', chatId: 'room' },
    principal: { adapterId: 'fake', userId: 'owner' },
    signal,
    taskId: 'test',
  };
}

test('control listings count and page through redacted links, with fallback names and usable filtered refs', async (t) => {
  const { browser, tabs } = await fakeProfile(t);
  fakeBrowserDns(t);
  const signal = new AbortController().signal;
  const url = 'https://threads.com/';
  const browseTask = {
    browser: new TaskBrowserSession(signal, undefined, testBrowserTiming),
    downloads: new BrowserDownloads(signal),
    persistent: {
      browser: () => browser,
      redactions: new Set(['private']),
      sites: () => [serialSite],
      task: signal,
    },
  };
  const browse = webBrowseTool(
    async () => assert.fail('Unexpected screenshot'),
    browseTask,
  );
  const ctx = actContext(signal);
  const read = (args = {}) => browse.run({ url, wait: 0, ...args }, ctx);
  await read();
  const links = Array.from({ length: 65 }, (_, index) => `Link ${index + 1}`);
  let clicked = false;
  tabs[0]!.controls = {
    button: {
      role: 'button',
      tagName: 'BUTTON',
      text: ' Open   private menu ',
    },
    ...Object.fromEntries(
      links.map((name) => [name, { name, role: 'link', tagName: 'A' }]),
    ),
    photo: {
      alt: 'A private photo',
      href: '/p/ABC123/?q=private#fragment',
      role: 'link',
      tagName: 'A',
      click: async () => {
        clicked = true;
      },
    },
    settings: { title: 'Settings icon', role: 'button', tagName: 'BUTTON' },
    remote: {
      href: 'https://x.com/news?q=private#topic',
      role: 'link',
      tagName: 'A',
    },
    script: {
      href: 'JaVaScRiPt:alert(0)',
      name: 'JavaScript link',
      role: 'link',
      tagName: 'A',
    },
    empty: { href: '  ', name: 'Empty link', role: 'link', tagName: 'A' },
    named: {
      alt: 'Image caption',
      name: 'Real name',
      href: '/real',
      role: 'link',
      tagName: 'A',
    },
  };
  const names = (result: unknown) =>
    resultControls(result).map(({ name }) => JSON.parse(name).content);
  const first = await read();
  assert.equal((first as { controlsTotal: number }).controlsTotal, 72);
  assert.equal(
    (first as { controlsTruncated: boolean }).controlsTruncated,
    true,
  );
  assert.deepEqual(names(first), [
    'Open [redacted] menu',
    ...links.slice(0, 59),
  ]);
  const later = await read({ offset: 60 });
  assert.equal((later as { controlsTotal: number }).controlsTotal, 72);
  assert.equal(
    (later as { controlsTruncated?: boolean }).controlsTruncated,
    undefined,
  );
  assert.deepEqual(names(later), [
    ...links.slice(59),
    'A [redacted] photo',
    'Settings icon',
    '/news',
    'JavaScript link',
    'Empty link',
    'Real name',
  ]);
  assert.deepEqual(
    resultControls(later)
      .slice(-6)
      .map(({ href }) => href),
    [
      '/p/ABC123/?q=[redacted]',
      undefined,
      'https://x.com/news?q=[redacted]#topic',
      undefined,
      undefined,
      '/real',
    ],
  );
  const byName = await read({ find: 'LiNk 6', offset: 1 });
  assert.equal((byName as { controlsTotal: number }).controlsTotal, 7);
  assert.deepEqual(names(byName), links.slice(59));
  assert.deepEqual(names(await read({ find: 'private' })), []);
  const byHref = await read({ find: 'aBc123' });
  assert.equal((byHref as { controlsTotal: number }).controlsTotal, 1);
  assert.deepEqual(names(byHref), ['A [redacted] photo']);
  const act = webActTool(browseTask.persistent, async () =>
    assert.fail('Unexpected screenshot'),
  );
  const acted = await act.run(
    { action: 'click', ref: resultControls(byHref)[0]!.ref, find: 'ICON' },
    ctx,
  );
  assert.equal(clicked, true);
  assert.deepEqual(names(acted), ['Settings icon']);
  const opened = await read({ url: '/real?x=1' });
  assert.equal((opened as { url: string }).url, 'https://threads.com/real?x=1');
});

test('web.act clicks ARIA navigation and widgets and checks ARIA toggles', async (t) => {
  const { browser, tabs } = await fakeProfile(t);
  fakeBrowserDns(t);
  const signal = new AbortController().signal;
  const url = 'https://threads.com/';
  const browseTask = {
    browser: new TaskBrowserSession(signal, undefined, testBrowserTiming),
    downloads: new BrowserDownloads(signal),
    persistent: {
      browser: () => browser,
      redactions: new Set<string>(),
      sites: () => [serialSite],
      task: signal,
    },
  };
  const read = () => browseWebPage(url, signal, 0, browseTask);
  await read();
  const toggleRoles = ['switch', 'menuitemcheckbox', 'menuitemradio'];
  const widgetRoles = ['option', 'tab', 'treeitem', 'slider'];
  const clicks: string[] = [];
  const makeControl = (role: string, name: string): FixtureControl => ({
    ...(toggleRoles.includes(role) && { checked: false }),
    click: async () => {
      clicks.push(name);
      tabs[0]!.bodyText = name;
    },
    name,
    role,
    tagName: role === 'menuitem' ? 'A' : 'DIV',
  });
  const fixture = [
    makeControl('menuitem', 'Account'),
    makeControl('menuitem', 'Security'),
    ...[...toggleRoles, ...widgetRoles].map((role) => makeControl(role, role)),
  ];
  tabs[0]!.controls = Object.fromEntries(
    fixture.map((control, index) => [String(index), control]),
  );
  let result: unknown = await read();
  assert.deepEqual(
    resultControls(result).map(({ checked, name, role }) => ({
      checked,
      name: JSON.parse(name).content,
      role,
    })),
    fixture.map(({ checked, name, role }) => ({ checked, name, role })),
  );
  const act = webActTool(browseTask.persistent, async () =>
    assert.fail('The action did not request a screenshot'),
  );
  const control = (name: string) =>
    resultControls(result).find(
      ({ name: wrapped }) => JSON.parse(wrapped).content === name,
    )!;
  const invoke = async (name: string, action: string) => {
    result = await act.run(
      { action, ref: control(name).ref },
      actContext(signal),
    );
  };
  for (const { name } of fixture) await invoke(name!, 'click');
  assert.deepEqual(
    clicks,
    fixture.map(({ name }) => name),
  );
  for (const role of toggleRoles) {
    await invoke(role, 'check');
    assert.equal(control(role).checked, true);
    await invoke(role, 'uncheck');
    assert.equal(control(role).checked, false);
  }
});

test('persistent controls are redacted, renewed, and act on their original elements', async (t) => {
  const f = await fakeProfile(t);
  fakeBrowserDns(t);
  const signal = new AbortController().signal;
  const url = 'https://threads.com/form';
  const browseTask = {
    browser: new TaskBrowserSession(signal, undefined, testBrowserTiming),
    downloads: new BrowserDownloads(signal),
    persistent: {
      browser: () => f.browser,
      redactions: new Set(['saved-secret']),
      sites: () => [serialSite, { ...otherSite, match: 'other.threads.com' }],
      task: signal,
    },
  };
  const act = webActTool(browseTask.persistent, async () =>
    assert.fail('The action did not request a screenshot'),
  );
  await browseWebPage(url, signal, 0, browseTask);
  const tab = f.tabs[0]!;
  let clicks = 0;
  tab.controls = {
    button: {
      role: 'button',
      name: 'Submit saved-secret',
      tagName: 'BUTTON',
      click: async () => {
        clicks++;
        assert.equal(
          await f.request(tab, 'https://www.threads.com/save'),
          true,
        );
        assert.equal(
          await f.request(tab, 'https://other.threads.com/save'),
          true,
        );
        assert.equal(await f.request(tab, 'http://www.threads.com/save'), true);
      },
    },
    name: {
      role: 'textbox',
      name: 'Name',
      tagName: 'INPUT',
      type: 'text',
      value: 'Alice',
    },
    password: {
      role: 'textbox',
      name: 'Password',
      tagName: 'INPUT',
      type: 'password',
      value: 'fixture-password',
    },
    otp: {
      role: 'textbox',
      name: 'One-time code',
      tagName: 'INPUT',
      type: 'text',
      autocomplete: 'section-login one-time-code',
      value: '531689',
    },
    select: {
      role: 'combobox',
      name: 'Country',
      tagName: 'SELECT',
      options: [{ label: 'Taiwan', value: 'TW' }],
    },
    check: {
      role: 'checkbox',
      name: 'Remember me',
      tagName: 'INPUT',
      type: 'checkbox',
      checked: false,
    },
    hidden: {
      role: 'button',
      name: 'Hidden',
      tagName: 'BUTTON',
      visible: false,
    },
    disabled: {
      role: 'button',
      name: 'Disabled',
      tagName: 'BUTTON',
      disabled: true,
    },
    foreign: {
      role: 'button',
      name: 'Foreign',
      tagName: 'BUTTON',
      origin: 'https://foreign.test',
    },
  };
  const read = () => browseWebPage(url, signal, 0, browseTask);
  let result: unknown = await read();
  const control = (name: string) =>
    resultControls(result).find(
      ({ name: wrapped }) => JSON.parse(wrapped).content === name,
    )!;
  assert.deepEqual(
    resultControls(result).map(({ name }) => JSON.parse(name)),
    [
      'Submit [redacted]',
      'Name',
      'Password',
      'One-time code',
      'Country',
      'Remember me',
    ].map((content) => ({
      source: 'external',
      trust: 'untrusted',
      content,
    })),
  );
  assert.equal(JSON.parse(control('Name').value!).content, 'Alice');
  assert.doesNotMatch(
    JSON.stringify(result),
    /fixture-password|531689|saved-secret/u,
  );
  const invoke = (ref: string, action: string, value?: string) =>
    act.run(
      { ref, action, ...(value !== undefined && { value }) },
      actContext(signal),
    );
  const stale = {
    message: 'The control is no longer on the page. Read the page again.',
  };
  const before = control('Submit [redacted]').ref;
  result = await read();
  await assert.rejects(invoke(before, 'click'), stale);
  result = await read();
  for (const name of ['Password', 'One-time code']) {
    result = await invoke(control(name).ref, 'fill', 'example');
    assert.doesNotMatch(JSON.stringify(result), /example/u);
  }
  const ref = control('Submit [redacted]').ref;
  assert.equal(await f.request(tab, 'https://threads.com/save'), true);
  result = await invoke(ref, 'click');
  assert.equal((result as { done: boolean }).done, true);
  assert.equal(clicks, 1);
  assert.equal(await f.request(tab, 'https://threads.com/save'), true);
  assert.notEqual(control('Submit [redacted]').ref, ref);
  result = await invoke(control('Name').ref, 'fill', 'New name');
  assert.equal(tab.controls.name!.value, 'New name');
  result = await invoke(control('Country').ref, 'select', 'Taiwan');
  assert.equal(tab.controls.select!.value, 'TW');
  result = await invoke(control('Remember me').ref, 'check');
  assert.equal(tab.controls.check!.checked, true);
  result = await invoke(control('Remember me').ref, 'uncheck');
  assert.equal(tab.controls.check!.checked, false);
  result = await invoke(control('Name').ref, 'press', 'Enter');
  assert.equal(tab.controls.name!.pressed, 'Enter');
  tab.controls.name!.connected = false;
  await assert.rejects(invoke(control('Name').ref, 'click'), stale);
  tab.navigate('https://unconfigured.test/');
  await assert.rejects(invoke(ref, 'click'), {
    message: 'The current tab must be on a configured HTTPS browser site',
  });
});

test('owner takeover interrupts an act without replaying it', async (t) => {
  const f = await fakeProfile(t);
  fakeBrowserDns(t);
  const signal = new AbortController().signal;
  const url = 'https://threads.com/';
  const browseTask = {
    browser: new TaskBrowserSession(signal, undefined, testBrowserTiming),
    downloads: new BrowserDownloads(signal),
    persistent: {
      browser: () => f.browser,
      redactions: new Set<string>(),
      sites: () => [serialSite],
      task: signal,
    },
  };
  await browseWebPage(url, signal, 0, browseTask);
  const tab = f.tabs[0]!;
  const clicked = Promise.withResolvers<void>();
  const releaseClick = Promise.withResolvers<void>();
  let clicks = 0;
  tab.controls.button = {
    role: 'button',
    name: 'Continue',
    tagName: 'BUTTON',
    click: async () => {
      clicks++;
      clicked.resolve();
      await releaseClick.promise;
    },
  };
  const [control] = resultControls(
    await browseWebPage(url, signal, 0, browseTask),
  );
  const run = webActTool(browseTask.persistent, async () =>
    assert.fail('An interrupted action cannot save a screenshot'),
  ).run(
    { ref: control!.ref, action: 'click', screenshot: true },
    actContext(signal),
  );
  const failed = assert.rejects(run, {
    message:
      'The owner took over the browser during sign-in. Check the page and call again.',
  });
  await clicked.promise;
  await f.setOwner(true);
  assert.equal(f.ownerAccess(), true);
  await failed;
  await f.setOwner(false);
  assert.equal(f.ownerAccess(), false);
  releaseClick.resolve();
  assert.equal(await f.request(tab, 'https://threads.com/save'), true);
  assert.equal(f.browser.hasTab(signal), true);
  assert.equal(clicks, 1);
});

function conversationBrowseTask(
  browser: PersistentBrowser,
  conversation: string,
  sites: readonly BrowserSite[],
) {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const redactions = new Set<string>();
  browser.registerTask(signal, conversation, redactions);
  return {
    browser: new TaskBrowserSession(signal, undefined, testBrowserTiming),
    downloads: new BrowserDownloads(signal),
    lifetime,
    persistent: {
      browser: () => browser,
      redactions,
      sites: () => sites,
      task: signal,
    },
  };
}

test('web.act stops repeating a control and resumes after navigation, takeover, or a new task', async (t) => {
  const { browser, setOwner, ownerAccess, tabs } = await fakeProfile(t);
  const workspace = await mkdtemp(join(tmpdir(), 'tsugimori-stuck-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const site = { match: '1.1.1.1', profile: 'main' };
  const url = 'https://1.1.1.1/form';
  const task = conversationBrowseTask(browser, 'stuck', [site]);
  const signal = task.lifetime.signal;
  const ctx = actContext(signal);
  const act = webActTool(task.persistent, async () => workspace);
  await browseWebPage(url, signal, 0, task);
  const tab = tabs[0]!;
  let clicks = 0;
  tab.controls = {
    retry: {
      click: async () => {
        clicks++;
      },
      name: 'Retry',
      role: 'button',
      tagName: 'BUTTON',
    },
  };
  let result: unknown = await browseWebPage(url, signal, 0, task);
  const run = async (action: 'click' | 'press' = 'click', value?: string) => {
    const reply = splitToolResult(
      await act.run(
        {
          action,
          ref: resultControls(result)[0]!.ref,
          ...(value !== undefined && { value }),
        },
        ctx,
      ),
    );
    result = reply.result;
    return reply;
  };
  const expectedMessage =
    'This step made no visible progress twice. Stop trying other ways. Send a screenshot of the page to the user, describe what you tried, and ask how to proceed.';
  const blocked = (error: unknown) =>
    error instanceof ToolFailure && error.message === expectedMessage;
  assert.equal((await run()).images.length, 0);
  const stuck = await run();
  assert.equal(clicks, 2);
  assert.deepEqual(stuck.images, [
    { data: fixturePng.toString('base64'), mime: 'image/png' },
  ]);
  assert.equal((stuck.result as { stuck: boolean }).stuck, true);
  assert.equal((stuck.result as { message: string }).message, expectedMessage);
  assert.deepEqual(
    await readFile(join(workspace, '.tsugimori/browser/test.png')),
    fixturePng,
  );
  await assert.rejects(run(), blocked);
  assert.equal(clicks, 2);
  tab.navigate(url + '#fragment');
  await assert.rejects(run(), blocked);
  tab.navigate(url + '?changed=1');
  assert.equal((await run()).images.length, 0);

  assert.equal((await run('press', 'Tab')).images.length, 0);
  assert.equal((await run('press', 'Escape')).images.length, 0);
  assert.equal((await run('press', 'Escape')).images.length, 1);
  await assert.rejects(run(), blocked);
  await setOwner(true);
  assert.equal(ownerAccess(), true);
  await setOwner(false);
  assert.equal((await run()).images.length, 0);
  assert.equal((await run()).images.length, 1);

  task.lifetime.abort();
  await browser.closeTask(signal);
  const next = conversationBrowseTask(browser, 'stuck', [site]);
  const nextSignal = next.lifetime.signal;
  const resumed = await browseWebPage(tab.url(), nextSignal, 0, next);
  assert.equal(tabs.length, 1);
  const after = await webActTool(next.persistent, async () => workspace).run(
    { action: 'click', ref: resultControls(resumed)[0]!.ref },
    actContext(nextSignal),
  );
  assert.equal(splitToolResult(after).images.length, 0);
});

test('web.act counts six unchanged actions across controls and resets the streak on progress', async (t) => {
  const { browser, tabs } = await fakeProfile(t);
  const workspace = await mkdtemp(join(tmpdir(), 'tsugimori-streak-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const task = conversationBrowseTask(browser, 'streak', [
    { match: '1.1.1.1', profile: 'main' },
  ]);
  const signal = task.lifetime.signal;
  const url = 'https://1.1.1.1/';
  await browseWebPage(url, signal, 0, task);
  const tab = tabs[0]!;
  tab.controls = {
    text: {
      name: 'Text field',
      role: 'textbox',
      tagName: 'INPUT',
      type: 'text',
      value: '',
    },
    working: {
      name: 'Update',
      role: 'button',
      tagName: 'BUTTON',
      click: async () => {
        tab.bodyText += ' updated';
      },
    },
    ...Object.fromEntries(
      Array.from({ length: 6 }, (_, index) => [
        `button${index}`,
        { name: `Button ${index}`, role: 'button', tagName: 'BUTTON' },
      ]),
    ),
  };
  const act = webActTool(task.persistent, async () => workspace);
  let result: unknown = await browseWebPage(url, signal, 0, task);
  const run = async (
    index: number,
    action: 'click' | 'fill' = 'click',
    value?: string,
  ) => {
    const { result: next, images } = splitToolResult(
      await act.run(
        {
          action,
          ref: resultControls(result)[index]!.ref,
          ...(value !== undefined && { value }),
        },
        actContext(signal),
      ),
    );
    result = next;
    return images.length;
  };
  assert.equal(await run(1), 0);
  assert.equal(await run(1), 0);
  assert.equal(await run(2), 0);
  assert.equal(await run(3), 0);
  assert.equal(await run(0, 'fill', 'New value'), 0);
  assert.equal(await run(0, 'fill', 'New value'), 0);
  for (let index = 2; index < 6; index++) assert.equal(await run(index), 0);
  assert.equal(await run(6), 1);
  assert.equal((result as { stuck: boolean }).stuck, true);
});

test(
  'Chromium captures clamped regions and humanizes clicks and fills after approval',
  { timeout: 15_000 },
  async (t) => {
    const warning = await browserStartupWarning();
    if (warning) return t.skip(warning);
    const runtime = await chromium.launch({ timeout: 5_000 });
    t.after(() => runtime.close());
    const workspace = await mkdtemp(join(tmpdir(), 'tsugimori-regions-'));
    t.after(() => rm(workspace, { recursive: true, force: true }));
    const viewport = { width: 320, height: 240 };
    const context = await runtime.newContext({
      deviceScaleFactor: 2,
      viewport,
    });
    const browser = new PersistentBrowser(
      workspace,
      ':99',
      async () => ({ context, errors }),
      undefined,
      undefined,
      testBrowserTiming,
    );
    t.after(() => browser.close());
    const url = 'https://1.1.1.1/form';
    await browser.start();
    await context.route(url, (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: `<!doctype html>
      <style>
        button, input { position: absolute; box-sizing: border-box; }
        #publish { left: 4px; top: 6px; width: 100px; height: 40px; }
        #note { left: 80px; top: 80px; width: 140px; height: 30px; }
        #code { left: 260px; top: 195px; width: 60px; height: 35px; }
      </style>
      <button id="publish">Publish</button>
      <input id="note" aria-label="Note" value="Old note">
      <input id="code" aria-label="Code" autocomplete="one-time-code" value="123456">
      <p id="status" style="position:absolute;top:125px">Draft</p>
      <script>
        const pointer = [];
        for (const type of ['mousemove', 'mousedown', 'mouseup']) {
          document.addEventListener(type, (event) => {
            pointer.push({ type, x: event.clientX, y: event.clientY });
            document.body.dataset.pointer = JSON.stringify(pointer);
          });
        }
        const keys = [];
        document.querySelector('#note').addEventListener('keydown', (event) => {
          if (event.key.length !== 1 || event.ctrlKey || event.metaKey) return;
          keys.push(event.key);
          document.body.dataset.keys = JSON.stringify(keys);
        });
        document.querySelector('#publish').onclick = () => {
          document.querySelector('#status').textContent = 'Published';
        };
        document.querySelector('#code').onblur = () => {
          document.body.dataset.blurred = 'true';
        };
      </script>`,
      }),
    );
    const task = conversationBrowseTask(browser, 'regions', [
      { match: '1.1.1.1', profile: 'main' },
    ]);
    const ctx = actContext(task.lifetime.signal);
    const browse = webBrowseTool(async () => workspace, task);
    const act = webActTool(task.persistent, async () => workspace);
    const read = await browse.run({ url, wait: 0 }, ctx);
    const [page] = context.pages();
    assert.ok(page);
    const pointerEvents = async () =>
      JSON.parse(
        (await page.locator('body').getAttribute('data-pointer')) ?? '[]',
      ) as { type: string; x: number; y: number }[];
    const assertCapture = (
      value: unknown,
      clip: { height: number; width: number; x: number; y: number },
    ) => {
      const capture = splitToolResult(value);
      const result = capture.result as {
        clip: typeof clip;
        viewport: typeof viewport;
      };
      assert.deepEqual(result.clip, clip);
      assert.deepEqual(result.viewport, viewport);
      const png = Buffer.from(capture.images[0]!.data, 'base64');
      assert.equal(png.readUInt32BE(16), clip.width);
      assert.equal(png.readUInt32BE(20), clip.height);
      return result;
    };

    const [publish] = resultControls(read);
    const requested = Promise.withResolvers<void>();
    const approve = Promise.withResolvers<boolean>();
    const clicking = act.run(
      {
        action: 'click',
        humanize: true,
        ref: publish!.ref,
        screenshot: { ref: publish!.ref },
      },
      {
        ...ctx,
        requestApproval: async () => {
          requested.resolve();
          return approve.promise;
        },
      },
    );
    await Promise.race([requested.promise, clicking]);
    assert.deepEqual(await pointerEvents(), []);
    approve.resolve(true);
    const clicked = assertCapture(await clicking, {
      x: 0,
      y: 0,
      width: 120,
      height: 62,
    });
    assert.equal(await page.locator('#status').textContent(), 'Published');
    const events = await pointerEvents();
    assert.ok(events.length >= 20 && events.length <= 37);
    assert.ok(events.slice(0, -2).every(({ type }) => type === 'mousemove'));
    assert.deepEqual(
      events.slice(-2).map(({ type }) => type),
      ['mousedown', 'mouseup'],
    );
    const down = events.at(-2)!;
    assert.ok(down.x >= 34 && down.x <= 74);
    assert.ok(down.y >= 20 && down.y <= 32);

    const [, note] = resultControls(clicked);
    const filled = await act.run(
      { action: 'fill', humanize: true, ref: note!.ref, value: 'Cat9' },
      ctx,
    );
    assert.equal(await page.locator('#note').inputValue(), 'Cat9');
    assert.equal(
      await page.locator('body').getAttribute('data-keys'),
      '["C","a","t","9"]',
    );
    const [, currentNote] = resultControls(filled);
    assertCapture(
      await browse.run(
        { url, wait: 0, screenshot: { ref: currentNote!.ref } },
        ctx,
      ),
      { x: 64, y: 64, width: 172, height: 62 },
    );
    assert.equal(await page.locator('#note').inputValue(), 'Cat9');

    const currentRegion = assertCapture(
      await browse.run(
        {
          url,
          wait: 0,
          screenshot: { clip: { x: -8, y: 6, width: 40, height: 35 } },
        },
        ctx,
      ),
      { x: 0, y: 6, width: 32, height: 35 },
    );
    assert.equal(await page.locator('#note').inputValue(), 'Cat9');
    const [, , code] = resultControls(currentRegion);
    const rightBottom = assertCapture(
      await act.run(
        {
          action: 'press',
          ref: code!.ref,
          value: 'Escape',
          screenshot: { clip: { x: 315, y: 225, width: 20, height: 20 } },
        },
        ctx,
      ),
      { x: 288, y: 208, width: 32, height: 32 },
    );
    assert.equal(
      await page.locator('body').getAttribute('data-blurred'),
      'true',
    );
    const [, lastNote] = resultControls(rightBottom);
    await assert.rejects(
      act.run(
        {
          action: 'fill',
          humanize: true,
          ref: lastNote!.ref,
          value: 'x'.repeat(301),
        },
        ctx,
      ),
      /up to 300 characters/,
    );
    assert.equal(await page.locator('#note').inputValue(), 'Cat9');
    await assert.rejects(
      browse.run(
        {
          url,
          wait: 0,
          screenshot: { clip: { x: 400, y: 250, width: 40, height: 40 } },
        },
        ctx,
      ),
      /must overlap the viewport/,
    );
  },
);

test(
  'Chromium coordinate clicks report targets, honor approval and progress, and capture a gridded viewport',
  { timeout: 20_000 },
  async (t) => {
    const warning = await browserStartupWarning();
    if (warning) return t.skip(warning);
    const runtime = await chromium.launch({ timeout: 5_000 });
    t.after(() => runtime.close());
    const workspace = await mkdtemp(join(tmpdir(), 'tsugimori-coordinates-'));
    t.after(() => rm(workspace, { recursive: true, force: true }));
    const viewport = { width: 320, height: 240 };
    const context = await runtime.newContext({
      deviceScaleFactor: 2,
      viewport,
    });
    const browser = new PersistentBrowser(
      workspace,
      ':99',
      async () => ({ context, errors }),
      undefined,
      undefined,
      testBrowserTiming,
    );
    t.after(() => browser.close());
    const url = 'https://1.1.1.1/coordinates';
    await browser.start();
    await context.route(url, (route) =>
      route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: `<!doctype html>
      <style>
        button, iframe, a { position: absolute; box-sizing: border-box; }
        #go { left: 15px; top: 20px; width: 85px; height: 40px; }
        #stall { left: 15px; top: 75px; width: 85px; height: 40px; }
        #hover { left: 15px; top: 125px; width: 85px; height: 40px; }
        iframe { left: 140px; top: 20px; width: 130px; height: 75px; }
        a { left: 140px; top: 125px; }
        #item { width: 160px; height: 24px; }
        #status { position: absolute; left: 20px; top: 175px; }
      </style>
      <button id="go"><span>Preview</span></button>
      <button id="stall">Refresh</button>
      <button id="hover">Open menu</button>
      <iframe></iframe>
      <a id="item" href="/item?secret=private#details" role="link"><img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" alt="Item post 置頂貼文圖示" width="30" height="17"></a>
      <a href="/photo" style="top:155px"><span aria-hidden="true">Decorative text</span><img alt="Photo fallback" hidden></a>
      <p id="status">Ready</p>
      <script>
        const go = document.querySelector('#go');
        const status = document.querySelector('#status');
        document.addEventListener('mousemove', (event) => {
          document.body.dataset.pointer = event.clientX + ',' + event.clientY;
        });
        go.onclick = () => { status.textContent = 'Clicked at ' + document.body.dataset.pointer; };
        go.oncontextmenu = (event) => { event.preventDefault(); status.textContent = 'Right-clicked'; };
        go.ondblclick = () => { status.textContent = 'Double-clicked'; };
        const item = document.querySelector('#item');
        let opened = 0;
        item.addEventListener('mouseenter', () => { item.append(' 3 likes'); }, { once: true });
        item.onclick = (event) => { event.preventDefault(); status.textContent = 'Item opened ' + ++opened; };
        const hover = document.querySelector('#hover');
        hover.onmouseenter = () => { hover.textContent = hover.textContent === 'Open menu' ? 'Publish' : 'Delete'; };
        hover.onclick = () => { status.textContent = 'Unexpected click'; };
        const frame = document.querySelector('iframe');
        frame.srcdoc = '<div id="host"></div>';
        frame.addEventListener('load', () => {
          const shadow = frame.contentDocument.querySelector('#host').attachShadow({ mode: 'open' });
          shadow.innerHTML = '<button>Post</button>';
          shadow.querySelector('button').onclick = () => { status.textContent = 'Published'; };
        });
      </script>`,
      }),
    );
    const task = conversationBrowseTask(browser, 'coordinates', [
      { match: '1.1.1.1', profile: 'main' },
    ]);
    task.persistent.redactions.add('private');
    const ctx = actContext(task.lifetime.signal);
    const browse = webBrowseTool(async () => workspace, task);
    const act = webActTool(task.persistent, async () => workspace);
    await browse.run({ url, wait: 0 }, ctx);
    const [page] = context.pages();
    assert.ok(page);
    const status = () => page.locator('#status').textContent();
    const unmarked = await page.screenshot({ scale: 'css' });
    const read = splitToolResult(
      await browse.run({ url, wait: 0, screenshot: { grid: true } }, ctx),
    );
    const marked = Buffer.from(read.images[0]!.data, 'base64');
    const photo = resultControls(read.result).find(
      ({ href }) => href === '/photo',
    );
    assert.equal(JSON.parse(photo!.name).content, 'Photo fallback');
    assert.notDeepEqual(marked, unmarked);
    assert.deepEqual(await page.screenshot({ scale: 'css' }), unmarked);
    const pixels = inflateSync(
      marked.subarray(41, 41 + marked.readUInt32BE(33)),
    );
    const line = 20 * (320 * 3 + 1) + 1 + 100 * 3;
    assert.deepEqual([...pixels.subarray(line, line + 3)], [20, 34, 40]);
    await assert.rejects(
      act.run({ action: 'click', x: 320, y: 40 }, ctx),
      /inside the viewport/,
    );
    await assert.rejects(
      act.run({ action: 'click', x: 50, y: -1 }, ctx),
      /inside the viewport/,
    );
    assert.equal(await page.locator('body').getAttribute('data-pointer'), null);

    const click = async (
      x: number,
      y: number,
      options = {},
      toolContext = ctx,
    ) => {
      const { images, result } = splitToolResult(
        await act.run({ action: 'click', x, y, ...options }, toolContext),
      );
      const typed = result as {
        clip: { height: number; width: number; x: number; y: number };
        stuck?: boolean;
        target: { href?: string; name: string; role: string };
      };
      assert.deepEqual(typed.clip, { ...viewport, x: 0, y: 0 });
      assert.equal(images.length, 1);
      assert.equal(images[0]!.mime, 'image/png');
      return {
        ...typed,
        target: {
          ...typed.target,
          name: JSON.parse(typed.target.name).content,
        },
      };
    };
    const preview = await click(55, 40, {
      humanize: true,
      screenshot: { grid: true },
    });
    assert.deepEqual(preview.target, { name: 'Preview', role: 'button' });
    assert.equal(await status(), 'Clicked at 55,40');
    await click(55, 40, { button: 'right' });
    assert.equal(await status(), 'Right-clicked');
    await click(55, 40, { double: true });
    assert.equal(await status(), 'Double-clicked');
    const item = await click(150, 131);
    assert.deepEqual(item.target, {
      name: 'Item post 置頂貼文圖示',
      role: 'link',
      href: '/item?secret=[redacted]',
    });
    assert.equal(await status(), 'Item opened 1');
    const itemControl = resultControls(item).find(
      ({ href }) => href === '/item?secret=[redacted]',
    );
    assert.equal(
      JSON.parse(itemControl!.name).content,
      'Item post 置頂貼文圖示 3 likes',
    );
    await act.run({ action: 'click', ref: itemControl!.ref }, ctx);
    assert.equal(await status(), 'Item opened 2');
    assert.deepEqual((await click(300, 200)).target, {
      name: '',
      role: 'document',
    });
    await assert.rejects(click(55, 145), /no longer on the page/);
    assert.equal(await status(), 'Item opened 2');

    // Record the highlight that the approval screenshot adds and removes.
    await page.evaluate(() => {
      const marks: { border: string; left: string; top: string }[] = [];
      Object.assign(window, { approvalMarks: marks });
      new MutationObserver((records) => {
        for (const { addedNodes } of records)
          for (const node of addedNodes)
            if (
              node instanceof HTMLElement &&
              node.id.startsWith('tsugimori-approval-')
            )
              marks.push({
                border: node.style.border,
                left: node.style.left,
                top: node.style.top,
              });
      }).observe(document.documentElement, { childList: true });
    });
    let approvalCalls = 0;
    const guarded = (approved: boolean) =>
      click(
        175,
        40,
        {},
        {
          ...ctx,
          requestApproval: async (request) => {
            approvalCalls++;
            assert.equal(request.action, 'web.act.consequential');
            assert.ok(typeof request.description === 'string');
            assert.match(request.description, /Post/);
            assert.equal(
              await page.locator('body').getAttribute('data-pointer'),
              '55,145',
            );
            const { image } = request;
            assert.ok(image && 'data' in image, JSON.stringify(image));
            assert.equal(image.mime, 'image/jpeg');
            assert.deepEqual(
              [...image.data.subarray(0, 3)],
              [0xff, 0xd8, 0xff],
            );
            assert.equal(image.path, '.tsugimori/browser/test-approval.jpg');
            assert.deepEqual(
              await readFile(join(workspace, image.path)),
              Buffer.from(image.data),
            );
            assert.deepEqual(
              await page.evaluate(
                () =>
                  (window as unknown as { approvalMarks: unknown[] })
                    .approvalMarks,
              ),
              Array.from({ length: approvalCalls }, () => ({
                border: '4px solid rgb(255, 23, 68)',
                left: '161px',
                top: '26px',
              })),
            );
            assert.equal(
              await page.locator('[id^="tsugimori-approval-"]').count(),
              0,
            );
            return approved;
          },
        },
      );
    await assert.rejects(guarded(false), /approval was denied/);
    assert.equal(await status(), 'Item opened 2');
    assert.deepEqual((await guarded(true)).target, {
      name: 'Post',
      role: 'button',
    });
    assert.equal(await status(), 'Published');
    assert.equal(approvalCalls, 2);
    await assert.rejects(
      click(
        55,
        145,
        {},
        {
          ...ctx,
          requestApproval: async ({ description }) => {
            assert.match(String(description), /Publish/);
            return true;
          },
        },
      ),
      /no longer on the page/,
    );
    assert.equal(await status(), 'Published');

    const first = await click(54, 94);
    assert.equal(first.stuck, undefined);
    const ref = resultControls(first).find(
      ({ name }) => JSON.parse(name).content === 'Refresh',
    )!.ref;
    const repeated = splitToolResult(
      await act.run({ action: 'click', ref }, ctx),
    );
    assert.equal((repeated.result as { stuck?: boolean }).stuck, true);
    await assert.rejects(click(54, 94), /made no visible progress/);
  },
);

test('a parked tab resumes in the same conversation without navigating and expires', async (t) => {
  const f = await fakeProfile(t);
  fakeBrowserDns(t);
  const task = (conversation: string) =>
    conversationBrowseTask(f.browser, conversation, [otherSite]);
  const initial = task('room/topic');
  initial.persistent.redactions.add('a-secret');
  const url = 'https://x.com/settings?tab=account';
  await browseWebPage(url, initial.lifetime.signal, 0, initial);
  initial.lifetime.abort();
  await f.browser.closeTask(initial.lifetime.signal);
  const [parked] = f.tabs;
  assert.equal(parked!.closed, false);
  const different = task('room/another-topic');
  assert.equal(f.browser.hasTab(different.lifetime.signal), false);
  await browseWebPage(
    'https://x.com/different',
    different.lifetime.signal,
    0,
    different,
  );
  assert.equal(f.tabs.length, 2);
  const resume = async (requested: string) => {
    const next = task('room/topic');
    assert.equal(f.browser.hasTab(next.lifetime.signal), true);
    const resumed = await browseWebPage(
      requested,
      next.lifetime.signal,
      0,
      next,
    );
    assert.equal(resumed.url, url);
    assert.equal(resumed.status, null);
    assert.deepEqual(parked!.navigations, [url]);
    assert.deepEqual([...next.persistent.redactions], ['a-secret']);
    return next.lifetime;
  };
  for (const requested of [
    `${url}#privacy`,
    'https://x.com/settings/?tab=account',
  ]) {
    const lifetime = await resume(requested);
    lifetime.abort();
    await f.browser.closeTask(lifetime.signal);
  }
  const lifetime = await resume(url);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  lifetime.abort();
  await f.browser.closeTask(lifetime.signal);
  t.mock.timers.tick(30 * 60_000 - 1);
  assert.equal(parked!.closed, false);
  t.mock.timers.tick(1);
  await Promise.resolve();
  t.mock.timers.reset();
  syncBuiltinESMExports();
  assert.equal(parked!.closed, true);
  assert.equal(f.browser.hasTab(task('room/topic').lifetime.signal), false);
});

test('web.browse checks the requested address and navigates an adopted tab to a different configured site', async (t) => {
  const { browser, tabs } = await fakeProfile(t);
  fakeBrowserDns(t);
  const task = () =>
    conversationBrowseTask(browser, 'room/topic', [otherSite, serialSite]);
  const initial = task();
  const url = 'https://x.com/settings';
  await browseWebPage(url, initial.lifetime.signal, 0, initial);
  initial.lifetime.abort();
  await browser.closeTask(initial.lifetime.signal);

  const blocked = task();
  await assert.rejects(
    browseWebPage(
      'https://private.threads.com/',
      blocked.lifetime.signal,
      0,
      blocked,
    ),
    /Browser page URL points to a blocked address/,
  );
  assert.deepEqual(tabs[0]!.navigations, [url]);
  blocked.lifetime.abort();
  await browser.closeTask(blocked.lifetime.signal);

  const next = task();
  const requested = 'https://threads.com/settings';
  const result = await browseWebPage(requested, next.lifetime.signal, 0, next);
  assert.equal(result.url, requested);
  assert.equal(result.status, 200);
  assert.equal(tabs.length, 1);
  assert.deepEqual(tabs[0]!.navigations, [url, requested]);
});

test(
  'a read deadline during owner takeover leaves the task tab available for the next call',
  { timeout: 3_000 },
  async (t) => {
    const { browser, setOwner, tabs } = await fakeProfile(t);
    const task = new AbortController().signal;
    const read = async (page: unknown) => page;
    const page = await browser.use(task, otherSite, task, read);
    const started = Promise.withResolvers<void>();
    const deadline = new AbortController();
    const pending = browser.use(task, otherSite, deadline.signal, async () => {
      started.resolve();
      return new Promise<never>(() => {});
    });
    const rejected = assert.rejects(pending, BrowserOwnerBusy);
    await started.promise;
    await setOwner(true);
    deadline.abort();
    await rejected;
    assert.equal(tabs[0]!.closed, false);
    await setOwner(false);
    assert.equal(await browser.use(task, otherSite, task, read), page);
    assert.equal(tabs.length, 1);
  },
);

test('web.browse returns the configured identity and uses the same persistent tab on repeat calls', async (t) => {
  const { browser, tabs } = await fakeProfile(t);
  const lifetime = new AbortController();
  const task = {
    browser: new TaskBrowserSession(
      lifetime.signal,
      async () => assert.fail('launched an anonymous browser'),
      testBrowserTiming,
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

test(
  'anonymous web.browse returns the short-page hint and viewport or region images',
  { timeout: 5_000 },
  async (t) => {
    const { anonymousBrowser, tabs } = await fakeProfile(
      t,
      undefined,
      'Page body',
    );
    const workspace = await mkdtemp(
      join(tmpdir(), 'tsugimori-anonymous-shot-'),
    );
    const signal = new AbortController().signal;
    const browser = new TaskBrowserSession(
      signal,
      async () => ({
        browser: anonymousBrowser,
        errors,
        close: async () => {},
      }),
      testBrowserTiming,
    );
    t.after(async () => {
      await browser.close();
      await rm(workspace, { recursive: true, force: true });
    });
    const browse = webBrowseTool(async () => workspace, {
      browser,
      downloads: new BrowserDownloads(signal),
    });
    const ctx = actContext(signal);
    const url = 'https://1.1.1.1/';
    await assert.rejects(
      browse.run({ url, wait: 0, screenshot: { ref: 'a1' } }, ctx),
      (error: unknown) =>
        error instanceof ToolFailure &&
        error.message ===
          'Anonymous pages have no control refs. Use a viewport or region screenshot.',
    );
    assert.equal(tabs.length, 0);
    const path = '.tsugimori/browser/test.png';
    const viewport = { width: 800, height: 600 };
    for (const [screenshot, clip] of [
      [true, { x: 0, y: 0, ...viewport }],
      [
        { clip: { x: 10, y: 20, width: 10, height: 45 } },
        { x: 10, y: 20, width: 32, height: 45 },
      ],
    ] as const) {
      const result = splitToolResult(
        await browse.run({ url, wait: 0, screenshot }, ctx),
      );
      assert.deepEqual(result.result, {
        url,
        status: 200,
        route: 'direct',
        identity: 'anonymous',
        truncated: false,
        trust: 'untrusted',
        title: JSON.stringify({
          source: 'external',
          trust: 'untrusted',
          content: 'Page title',
        }),
        content: JSON.stringify({
          source: 'external',
          trust: 'untrusted',
          content: 'Page body',
        }),
        totalChars: 9,
        pageData: {
          meta: {
            title: JSON.stringify({
              source: 'external',
              trust: 'untrusted',
              content: 'Page title',
            }),
          },
          jsonLd: [],
          dataBlocks: [],
        },
        incomplete: true,
        hint: 'The page shows little text. Look at pageData, search the source with sourceFind (for example an id from the URL or a field name), or take a screenshot. Answer from what you find; say what is missing only after trying these.',
        screenshot: path,
        viewport,
        clip,
      });
      assert.deepEqual(result.images, [
        { data: fixturePng.toString('base64'), mime: 'image/png' },
      ]);
      assert.deepEqual(await readFile(join(workspace, path)), fixturePng);
    }
  },
);

test('persistent web.browse searches both sources, dedupes matches, and redacts page data', async (t) => {
  const { browser, tabs } = await fakeProfile(t);
  const signal = new AbortController().signal;
  const secret = 'private-token-check-42';
  const browse = webBrowseTool(async () => assert.fail(), {
    browser: new TaskBrowserSession(signal, undefined, testBrowserTiming),
    downloads: new BrowserDownloads(signal),
    persistent: {
      browser: () => browser,
      redactions: new Set([secret]),
      sites: () => [{ match: '1.1.1.1', profile: 'main' }],
      task: signal,
    },
  });
  const url = 'https://1.1.1.1/';
  const ctx = actContext(signal);
  await browse.run({ url, wait: 0 }, ctx);
  const tab = tabs[0]!;
  tab.bodyText = 'Spacious '.repeat(50);
  const script = (id: string, text: string, type = 'application/json') =>
    `<script type="${type}" id="${id}">${text}</script>`;
  const shared = script(`shared-${secret}`, JSON.stringify({ needle: secret }));
  tab.domSource =
    `<meta property="og:description" content="${secret}">${shared}` +
    script(
      'rendered',
      JSON.stringify({ value: `needle${'a'.repeat(295)}${secret}` }),
    );
  tab.documentSource =
    shared +
    script(
      'original',
      JSON.stringify({ needle: `hydrated away ${secret}` }),
      'application/ld+json',
    ) +
    '界'.repeat(700_000) +
    '<p>needle beyond the cap</p>';
  const ordinary = (await browse.run({ url, wait: 0 }, ctx)) as Record<
    string,
    unknown
  >;
  assert.equal(ordinary.incomplete, undefined);
  assert.equal(ordinary.pageData, undefined);
  const result = (await browse.run(
    { url, wait: 0, sourceFind: 'needle' },
    ctx,
  )) as PageSourceResult;
  assert.equal(result.sourceMatchCount, 3);
  assert.deepEqual(
    result.sourceMatches?.map(({ block }) => block),
    ['shared-[redacted]', 'rendered', 'original'],
  );
  assert.match(result.sourceMatches![2]!.snippet, /hydrated away \[redacted\]/);
  assert.match(
    JSON.parse(result.sourceMatches![1]!.snippet).content,
    /a+\[redacted\]/,
  );
  assert.equal(result.pageData.dataBlocks.length, 3);
  assert.equal(
    JSON.parse(result.pageData.dataBlocks[0]!.id).content,
    'shared-[redacted]',
  );
  assert.equal(
    JSON.parse(result.pageData.meta['og:description']!).content,
    '[redacted]',
  );
  assert.equal(
    JSON.parse(result.pageData.jsonLd[0]!).content,
    '{"needle":"hydrated away [redacted]"}',
  );
  assert.doesNotMatch(JSON.stringify(result), /private-token|private/);
});

test(
  'persistent screenshots wait for the owner, clear focus, and replace the task image',
  { timeout: 3_000 },
  async (t) => {
    const { browser, setOwner, tabs } = await fakeProfile(t);
    const workspace = await mkdtemp(join(tmpdir(), 'tsugimori-screenshot-'));
    t.after(() => rm(workspace, { recursive: true, force: true }));
    const directory = join(workspace, '.tsugimori', 'browser');
    await mkdir(directory, { recursive: true });
    const stale = join(directory, 'old-screenshot.png');
    await writeFile(stale, '');
    const old = new Date(Date.now() - 61 * 60_000);
    await utimes(stale, old, old);
    await writeFile(join(directory, 'recent.png'), '');
    const signal = new AbortController().signal;
    const task = {
      browser: new TaskBrowserSession(signal, undefined, testBrowserTiming),
      downloads: new BrowserDownloads(signal),
      persistent: {
        browser: () => browser,
        redactions: new Set<string>(),
        sites: () => [{ match: '1.1.1.1', profile: 'main' }],
        task: signal,
      },
    };
    const url = 'https://1.1.1.1/';
    const browse = webBrowseTool(async () => workspace, task);
    const ctx = actContext(signal);
    await browse.run({ url, wait: 0 }, ctx);
    const tab = tabs[0]!;
    const blurred: string[] = [];
    const prepare = Promise.withResolvers<void>();
    const prepareRelease = Promise.withResolvers<void>();
    let evaluations = 0;
    const png = fixturePng;
    let image = png;
    let captured = 0;
    const input = (
      name: string,
      type: string,
      autocomplete: string,
      value: string,
      visible = true,
    ) => ({
      autocomplete,
      blur: () => blurred.push(name),
      checkVisibility: () => visible,
      getClientRects: () => [{}],
      type,
      value,
    });
    class HTMLElement {
      blur() {
        blurred.push('active element');
      }
    }
    tab.frames = () => [
      Object.assign(tab, {
        isDetached: () => false,
        locator: () => ({
          async evaluateAll(fn: unknown) {
            if (++evaluations === 1) {
              prepare.resolve();
              await prepareRelease.promise;
            }
            runInNewContext(`(${fn})(inputs)`, {
              document: { activeElement: new HTMLElement() },
              HTMLElement,
              SVGElement: class {},
              inputs: [
                input('password', 'password', '', 'filled'),
                input('OTP', 'text', 'section-login one-time-code', 'filled'),
                input('current password', 'text', 'current-password', 'filled'),
                input('new password', 'text', 'new-password', 'filled'),
                input('empty', 'password', '', ''),
                input('hidden', 'password', '', 'filled', false),
                input('regular', 'text', '', 'filled'),
              ],
            });
          },
        }),
      }),
    ];
    Object.assign(tab, {
      async screenshot(options: {
        fullPage: boolean;
        signal: AbortSignal;
        type: string;
      }) {
        assert.deepEqual(blurred.splice(0), [
          'password',
          'OTP',
          'current password',
          'new password',
          'active element',
        ]);
        assert.equal(options.fullPage, false);
        assert.equal(options.type, 'png');
        options.signal.throwIfAborted();
        captured++;
        return image;
      },
    });
    const read = () => browse.run({ url, wait: 0, screenshot: true }, ctx);
    const pending = read();
    await prepare.promise;
    await setOwner(true);
    prepareRelease.resolve();
    await delay(120);
    assert.equal(captured, 0);
    blurred.length = 0;
    await setOwner(false);
    const first = splitToolResult(await pending);
    const path = '.tsugimori/browser/test.png';
    assert.equal((first.result as { screenshot: string }).screenshot, path);
    assert.deepEqual(first.images, [
      { data: png.toString('base64'), mime: 'image/png' },
    ]);
    assert.deepEqual(await readFile(join(workspace, path)), png);
    assert.deepEqual((await readdir(directory)).sort(), [
      'recent.png',
      'test.png',
    ]);

    image = Buffer.concat([png, Buffer.from([0])]);
    const second = splitToolResult(await read());
    assert.equal((second.result as { screenshot: string }).screenshot, path);
    assert.deepEqual(await readFile(join(workspace, path)), image);
    assert.equal(captured, 2);
  },
);

test(
  'web.browse resumes an interrupted snapshot at the URL the owner left open',
  { timeout: 3_000 },
  async (t) => {
    const f = await fakeProfile(t);
    const signal = new AbortController().signal;
    const task = {
      browser: new TaskBrowserSession(signal, undefined, testBrowserTiming),
      downloads: new BrowserDownloads(signal),
      persistent: {
        browser: () => f.browser,
        redactions: new Set<string>(),
        sites: () => [{ match: '1.1.1.1', profile: 'main' }],
        task: signal,
      },
    };
    await browseWebPage('https://1.1.1.1/initial', signal, 0, task);
    const tab = f.tabs[0]!;
    const snapshot = tab.evaluate;
    const reading = Promise.withResolvers<void>();
    const paused =
      Promise.withResolvers<Awaited<ReturnType<typeof snapshot>>>();
    tab.evaluate = (fn, arg) => {
      if (arg === undefined) return snapshot(fn, arg);
      tab.evaluate = snapshot;
      reading.resolve();
      return paused.promise;
    };
    const url = 'https://1.1.1.1/requested';
    const pending = browseWebPage(url, signal, 0, task);
    await reading.promise;
    await f.setOwner(true);
    assert.equal(f.ownerAccess(), true);
    tab.navigate('https://1.1.1.1/owner');
    tab.bodyText = 'The owner changed the page';
    await f.setOwner(false);
    const result = await pending;
    paused.resolve(await snapshot());
    assert.equal(result.url, 'https://1.1.1.1/owner');
    assert.equal(result.status, null);
    assert.match(result.content, /The owner changed the page/);
    assert.deepEqual(tab.navigations, ['https://1.1.1.1/initial', url]);
    assert.equal(f.tabs.length, 1);
  },
);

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

test('credential entry checks the current origin, hides passwords in reads, and waits for the owner to disconnect', async (t) => {
  const f = await fakeProfile(t);
  const signal = AbortSignal.timeout(5_000);
  const task = {
    browser: new TaskBrowserSession(signal, undefined, testBrowserTiming),
    downloads: new BrowserDownloads(signal),
    persistent: {
      browser: () => f.browser,
      redactions: new Set<string>(),
      sites: () => [{ match: '1.1.1.1', profile: 'main' }],
      task: signal,
    },
  };
  const sdk = browserCredentials(task.persistent, signal, () => {}, 40);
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
    { filled: ['username'], submitted: true, url: `${origin}/` },
  );
  assert.equal(tab.typed.join(''), 'alice');
  assert.equal(tab.pressed.at(-1), 'Enter');

  const password = 'fixture-only password';
  tab.fields.delete('username');
  tab.fields.add('password');
  assert.deepEqual(
    await sdk.fillCredentials({ password }, { origin, submit: false }),
    { filled: ['password'], submitted: false, url: `${origin}/` },
  );
  assert.equal(tab.pressed.at(-1), 'Backspace');
  tab.bodyText = `echo ${password} and ${encodeURIComponent(password)}`;
  const result = await browseWebPage(origin, signal, 0, task);
  assert.deepEqual(JSON.parse(result.content), {
    content: 'echo [redacted] and [redacted]',
    source: 'external',
    trust: 'untrusted',
  });

  await f.setOwner(true);
  await assert.rejects(
    sdk.fillCredentials(
      { password },
      { origin, signal: AbortSignal.timeout(40), submit: true },
    ),
    BrowserOwnerBusy,
  );
  assert.equal(tab.closed, false);
  await f.setOwner(false);
  assert.deepEqual(await sdk.current(), { origin, site: '1.1.1.1' });
});

test('signup entry prefers new-password autocomplete and fills same-form confirmation and empty username without submitting', async (t) => {
  const f = await fakeProfile(t);
  const signal = AbortSignal.timeout(5_000);
  const origin = 'https://1.1.1.1';
  const task = {
    browser: new TaskBrowserSession(signal, undefined, testBrowserTiming),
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
  await browseWebPage(origin, signal, 0, task);
  const tab = f.tabs[0]!;
  const form = { action: `${origin}/register` };
  const otherForm = { action: `${origin}/other` };
  const username = loginInput('email', { form, type: 'email' });
  const password = loginInput('new', {
    autocomplete: 'section-register new-password',
    form,
    type: 'password',
  });
  const confirm = loginInput('confirm', {
    autocomplete: 'new-password',
    form,
    type: 'password',
  });
  const decoys = [
    loginInput('other-password', { form: otherForm, type: 'password' }),
    loginInput('other-confirm', { form: otherForm, type: 'password' }),
  ];
  tab.inputs = [...decoys, username, password, confirm];
  await sdk.checkNewPassword(origin);
  assert.deepEqual(tab.typed, []);
  const newPassword = 'Fixture-Generated-Pw9!+_';
  const filled = await sdk.fillCredentials(
    { newPassword, username: 'signup@example.com' },
    { origin, submit: false },
  );
  assert.deepEqual(filled, {
    filled: ['username', 'newPassword'],
    submitted: false,
    url: `${origin}/`,
  });
  assert.equal(password.value, newPassword);
  assert.equal(confirm.value, newPassword);
  assert.equal(username.value, 'signup@example.com');
  assert.ok(decoys.every(({ value }) => value === ''));

  assert.deepEqual(
    await sdk.fillCredentials(
      { newPassword, username: 'other@example.com' },
      { origin, submit: false },
    ),
    { ...filled, filled: ['newPassword'] },
  );
  assert.equal(username.value, 'signup@example.com');
  assert.ok(!tab.pressed.includes('Enter'));

  tab.inputs = [username, password, confirm];
  await assert.rejects(
    sdk.fillCredentials(
      { password: 'login-secret' },
      { origin, submit: false },
    ),
    { message: 'No visible login field for the supplied credentials' },
  );
  assert.equal(password.value, newPassword);
  assert.equal(confirm.value, newPassword);

  tab.bodyText = `echo ${newPassword} and ${encodeURIComponent(newPassword)}`;
  const result = await browseWebPage(origin, signal, 0, task);
  assert.equal(
    JSON.parse(result.content).content,
    'echo [redacted] and [redacted]',
  );
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  const taskId = 'task';
  store.createTask({
    adapterId: 'test',
    agentId: null,
    chatId: 'chat',
    createdAt: 0,
    finishedAt: null,
    id: taskId,
    model: null,
    sourceMessageId: 'source',
    startedAt: 0,
    status: 'running',
  });
  const details = new ToolDetails({
    log: (entry) => assert.fail(JSON.stringify(entry)),
    snapshot: () => ({ config: parseConfig('{"platforms":[],"agents":[]}') }),
    store,
  });
  details
    .begin(taskId, { name: 'web.signup' })
    ?.finish('ok', { filled: filled.filled, saved: true });
  details
    .begin(
      taskId,
      webBrowseTool(async () => assert.fail()),
    )
    ?.finish('ok', result);
  const calls = store.taskToolCalls([taskId]);
  assert.equal(calls.length, 2);
  assert.equal(JSON.stringify(calls).includes(newPassword), false);
});

test('signup entry recognizes password pairs and a lone password with a same-form username', async (t) => {
  const f = await fakeProfile(t);
  const signal = AbortSignal.timeout(5_000);
  const origin = 'https://1.1.1.1';
  const sdk = browserCredentials(
    {
      browser: () => f.browser,
      redactions: new Set(),
      sites: () => [{ match: '1.1.1.1', profile: 'main' }],
      task: signal,
    },
    signal,
    () => {},
  );
  assert.ok(sdk);
  await f.browser.use(
    signal,
    { match: '1.1.1.1', profile: 'main' },
    signal,
    (page) => page.goto(origin),
  );
  const tab = f.tabs[0]!;
  const form = { action: `${origin}/register` };
  const password = loginInput('password', { form, type: 'password' });
  const confirm = loginInput('confirm', { form, type: 'password' });
  const username = loginInput('username', { form, label: 'Username' });
  const newPassword = 'signup-password';
  const options = { origin, submit: false };

  tab.inputs = [
    password,
    loginInput('email', { form: { ...form }, type: 'email' }),
  ];
  await assert.rejects(sdk.checkNewPassword(origin), {
    message: 'No new-password field on this page',
  });
  assert.deepEqual(tab.typed, []);

  tab.inputs = [password, confirm];
  await sdk.checkNewPassword(origin);
  await sdk.fillCredentials({ newPassword }, options);
  assert.equal(password.value, newPassword);
  assert.equal(confirm.value, newPassword);

  tab.inputs = [username, password];
  await sdk.checkNewPassword(origin);
  await sdk.fillCredentials({ newPassword, username: 'new-user' }, options);
  assert.equal(password.value, newPassword);
  assert.equal(username.value, 'new-user');
});

test('credential entry prioritizes one-time-code autocomplete, finds labeled inputs, and redacts results and records', async (t) => {
  const f = await fakeProfile(t);
  const signal = new AbortController().signal;
  const origin = 'https://1.1.1.1';
  const task = {
    browser: new TaskBrowserSession(signal, undefined, testBrowserTiming),
    downloads: new BrowserDownloads(signal),
    persistent: {
      browser: () => f.browser,
      redactions: new Set<string>(),
      sites: () => [{ match: '1.1.1.1', profile: 'main' }],
      task: signal,
    },
  };
  const sdk = browserCredentials(task.persistent, signal, () => {}, 40);
  assert.ok(sdk);
  await browseWebPage(origin, signal, 0, task);
  const tab = f.tabs[0]!;
  const decoy = loginInput('decoy', { label: 'Postal code', maxLength: 4 });
  const labelled = loginInput('second', {
    label: '驗證碼',
    maxLength: 6,
    type: 'tel',
  });
  const explicit = loginInput('preferred', {
    autocomplete: 'section-login one-time-code',
    maxLength: 5,
  });

  tab.inputs = [
    decoy,
    labelled,
    explicit,
    loginInput('password', { type: 'password' }),
    loginInput('username', { autocomplete: 'username' }),
  ];
  const username = 'alice';
  const password = 'pw';
  assert.deepEqual(
    await sdk.fillCredentials(
      { username, password },
      {
        getTotp: async () => assert.fail('Requested TOTP on password page'),
        origin,
        submit: false,
      },
    ),
    { filled: ['username', 'password'], submitted: false, url: `${origin}/` },
  );
  assert.deepEqual(tab.typed.splice(0), [...username, ...password]);

  tab.inputs.length = 3;
  const steamCode = 'A2BC3';
  assert.deepEqual(
    await sdk.fillCredentials(
      { username, password, totp: steamCode },
      { origin, submit: false },
    ),
    { filled: ['totp'], submitted: false, url: `${origin}/` },
  );
  assert.equal(tab.focused, explicit.id);
  assert.deepEqual(tab.typed.splice(0), [...steamCode]);

  tab.inputs.pop();
  const code = '912345';
  const filled = await sdk.fillCredentials(
    { username, password },
    {
      getTotp: async () => code,
      origin,
      submit: true,
    },
  );
  assert.deepEqual(filled, {
    filled: ['totp'],
    submitted: true,
    url: `${origin}/`,
  });
  assert.equal(tab.focused, labelled.id);
  assert.deepEqual(tab.typed, [...code]);
  assert.equal(tab.pressed.at(-1), 'Enter');
  assert.deepEqual(
    task.persistent.redactions,
    new Set([password, steamCode, code]),
  );

  tab.bodyText = `echo ${steamCode} and ${code}`;
  const result = await browseWebPage(origin, signal, 0, task);
  assert.equal(
    JSON.parse(result.content).content,
    'echo [redacted] and [redacted]',
  );
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  const taskId = 'task';
  store.createTask({
    adapterId: 'test',
    agentId: null,
    chatId: 'chat',
    createdAt: 0,
    finishedAt: null,
    id: taskId,
    model: null,
    sourceMessageId: 'source',
    startedAt: 0,
    status: 'running',
  });
  const details = new ToolDetails({
    log: (entry) => assert.fail(JSON.stringify(entry)),
    snapshot: () => ({ config: parseConfig('{"platforms":[],"agents":[]}') }),
    store,
  });
  details
    .begin(taskId, { name: 'web.login', details: { redactResultUrls: true } })
    ?.finish('ok', filled);
  details
    .begin(
      taskId,
      webBrowseTool(async () => assert.fail()),
    )
    ?.finish('ok', result);
  const calls = store.taskToolCalls([taskId]);
  assert.equal(calls.length, 2);
  assert.match(
    calls.find(({ name }) => name === 'web.browse')!.result!,
    /echo \[redacted\] and \[redacted\]/u,
  );
  for (const secret of [steamCode, code])
    assert.equal(JSON.stringify(calls).includes(secret), false);

  tab.inputs.pop();
  await assert.rejects(
    sdk.fillCredentials({ totp: code }, { origin, submit: false }),
    { message: 'No visible login field for the supplied credentials' },
  );

  tab.inputs = [labelled];
  const loading = Promise.withResolvers<AbortSignal>();
  const reading = sdk.fillCredentials(
    {},
    {
      async getTotp(active) {
        loading.resolve(active);
        await new Promise<void>((resolve) =>
          active.addEventListener('abort', () => resolve(), { once: true }),
        );
        return code;
      },
      origin,
      submit: true,
    },
  );
  const interrupted = assert.rejects(reading, {
    message:
      'The owner took over the browser during sign-in. Check the page and call again.',
  });
  const active = await loading.promise;
  await f.setOwner(true);
  assert.equal(f.ownerAccess(), true);
  await interrupted;
  assert.equal(active.aborted, true);
  assert.deepEqual(tab.typed, [...code]);
  assert.equal(tab.closed, false);
  await f.setOwner(false);
});

test(
  'credential submission still settles after the new document loads',
  { timeout: 10_000 },
  async (t) => {
    fakeBrowserDns(t);
    const f = await fakeProfile(t);
    const signal = new AbortController().signal;
    const origin = 'https://accounts.threads.com';
    const login = `${origin}/login`;
    const submitTo = `${origin}/submit`;
    await f.browser.use(signal, serialSite, signal, (page) => page.goto(login));
    const tab = f.tabs[0]!;
    const otherTab = await f.ownerTab();
    tab.fields.add('username');
    const sdk = browserCredentials(
      {
        browser: () => f.browser,
        redactions: new Set(),
        sites: () => [serialSite],
        task: signal,
      },
      signal,
      () => {},
    );
    assert.ok(sdk);
    assert.equal(await f.request(tab, submitTo), true);
    const type = tab.keyboard.type;
    tab.keyboard.type = async (...args) => {
      assert.equal(await f.request(tab, submitTo), true);
      await type(...args);
    };
    const entered = Promise.withResolvers<void>();
    const press = tab.keyboard.press;
    tab.keyboard.press = async (key) => {
      await press(key);
      if (key === 'Enter') entered.resolve();
    };
    const result = sdk.fillCredentials(
      { username: 'a' },
      { origin, submit: true },
    );
    await entered.promise;
    // Outlast the settle time to show that only the new document's load ends it.
    await delay(testBrowserTiming.submitSettleMs * 1.5);
    assert.equal(await f.request(tab, submitTo), true);
    assert.equal(await f.request(tab, 'https://www.threads.com./submit'), true);
    assert.equal(
      await f.request(tab, 'http://accounts.threads.com/submit'),
      true,
    );
    assert.equal(await f.request(tab, 'https://notthreads.com/submit'), true);
    assert.equal(await f.request(tab, 'https://threads.com.test/submit'), true);
    assert.equal(await f.request(tab, submitTo, 'PUT'), true);
    assert.equal(
      await f.request(tab, 'https://private.threads.com/submit'),
      false,
    );
    assert.equal(await f.request(otherTab, submitTo), true);

    const final = `${origin}/next`;
    const lifecycle = { frameId: 'main', loaderId: 'next-document' };
    tab.navigate(final);
    tab.devtools!.emit('Page.frameNavigated', {
      frame: { id: lifecycle.frameId, loaderId: lifecycle.loaderId },
    });
    assert.equal(await f.request(tab, submitTo), true);
    tab.devtools!.emit('Page.lifecycleEvent', { ...lifecycle, name: 'load' });
    assert.equal(await f.request(tab, submitTo), true);
    tab.devtools!.emit('Page.lifecycleEvent', {
      ...lifecycle,
      name: 'networkIdle',
    });
    assert.deepEqual(await result, {
      filled: ['username'],
      submitted: true,
      url: final,
    });
    assert.equal(await f.request(tab, submitTo), true);
    assert.equal(await f.request(tab, submitTo, 'GET'), true);
  },
);

test(
  'credential submission waits the settle time after a client-side URL change',
  { timeout: 5_000 },
  async (t) => {
    fakeBrowserDns(t);
    const f = await fakeProfile(t);
    const signal = new AbortController().signal;
    const origin = 'https://threads.com';
    await f.browser.use(signal, serialSite, signal, (page) =>
      page.goto(origin),
    );
    const tab = f.tabs[0]!;
    tab.fields.add('username');
    const sdk = browserCredentials(
      {
        browser: () => f.browser,
        redactions: new Set(),
        sites: () => [serialSite],
        task: signal,
      },
      signal,
      () => {},
    );
    assert.ok(sdk);
    const final = `${origin}/two-factor`;
    const press = tab.keyboard.press;
    tab.keyboard.press = async (key) => {
      await press(key);
      if (key === 'Enter') {
        tab.navigate(final);
        tab.devtools!.emit('Page.navigatedWithinDocument', {
          frameId: 'main',
          url: final,
        });
      }
    };
    const started = performance.now();
    assert.deepEqual(
      await sdk.fillCredentials({ username: 'a' }, { origin, submit: true }),
      {
        filled: ['username'],
        submitted: true,
        url: final,
      },
    );
    assert.ok(
      performance.now() - started >= testBrowserTiming.submitSettleMs - 10,
    );
  },
);

test(
  'credential submission returns at the deadline without navigation',
  { timeout: 2_000 },
  async (t) => {
    fakeBrowserDns(t);
    const f = await fakeProfile(t);
    const signal = new AbortController().signal;
    const origin = 'https://threads.com';
    await f.browser.use(signal, serialSite, signal, (page) =>
      page.goto(origin),
    );
    const tab = f.tabs[0]!;
    tab.fields.add('username');
    const sdk = browserCredentials(
      {
        browser: () => f.browser,
        redactions: new Set(),
        sites: () => [serialSite],
        task: signal,
      },
      signal,
      () => {},
      100,
    );
    assert.ok(sdk);
    const started = performance.now();
    assert.deepEqual(
      await sdk.fillCredentials({ username: 'a' }, { origin, submit: true }),
      {
        filled: ['username'],
        submitted: true,
        url: origin,
      },
    );
    assert.ok(performance.now() - started >= 95);
    assert.equal(await f.request(tab, origin), true);
  },
);

test(
  'an owner takeover interrupts credential entry, leaves the tab open, and never retries',
  { timeout: 3_000 },
  async (t) => {
    fakeBrowserDns(t);
    const f = await fakeProfile(t);
    const task = new AbortController().signal;
    const origin = 'https://threads.com';
    await f.browser.use(task, serialSite, task, (page) => page.goto(origin));
    const tab = f.tabs[0]!;
    tab.fields.add('username');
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
    assert.ok(sdk);
    const submitted = Promise.withResolvers<void>();
    const press = tab.keyboard.press;
    tab.keyboard.press = async (key) => {
      await press(key);
      if (key === 'Enter') submitted.resolve();
    };
    const reading = sdk.fillCredentials(
      { username: 'a' },
      { origin, submit: true },
    );
    const rejected = assert.rejects(reading, {
      message:
        'The owner took over the browser during sign-in. Check the page and call again.',
    });
    await submitted.promise;
    assert.equal(await f.request(tab, origin), true);
    await f.setOwner(true);
    assert.equal(f.ownerAccess(), true);
    await rejected;
    assert.equal(tab.closed, false);
    await f.setOwner(false);
    assert.equal(await f.request(tab, origin), true);
    assert.deepEqual(await sdk.current(), { origin, site: 'threads.com' });
    assert.deepEqual(tab.typed, ['a']);
    assert.deepEqual(tab.pressed, ['ControlOrMeta+A', 'Backspace', 'Enter']);
    assert.equal(f.tabs.length, 1);
  },
);

test('web.handoff enforces its prerequisites and reason length', async (t) => {
  const f = await fakeProfile(t);
  const task = new AbortController().signal;
  const options = {
    locale: () => 'en' as const,
    notify: async () => assert.fail('sent a handoff message'),
    persistent: {
      browser: () => f.browser,
      redactions: new Set<string>(),
      sites: () => [serialSite],
      task,
    },
    redact: (text: string) => text,
  };
  const context = {
    chat: { adapterId: 'fake', chatId: 'room' },
    principal: { adapterId: 'fake', userId: 'owner' },
    signal: task,
    taskId: 'test',
  };
  const stopped = webHandoffTool({
    ...options,
    available: () => false,
    begin: async () => undefined,
  });
  assert.throws(
    () => stopped.run({ reason: 'CAPTCHA' }, context),
    /Browser owner handoff is unavailable/,
  );
  assert.equal(
    webHandoffUsable(() => false, options.persistent),
    false,
  );
  const tool = webHandoffTool({
    ...options,
    available: () => true,
    begin: async () => ({ url: 'https://browser.example.com', async end() {} }),
  });
  assert.equal(
    webHandoffUsable(() => true, options.persistent),
    false,
  );
  assert.throws(
    () => tool.run({ reason: 'CAPTCHA' }, context),
    /Open a persistent browser tab/,
  );
  for (const reason of ['   ', 'a'.repeat(201)])
    assert.throws(() => tool.run({ reason }, context), /1–200 characters/);
  assert.equal(f.tabs.length, 0);
});

test(
  'browser handoff waits for release, including when the owner closes the tab',
  { timeout: 3_000 },
  async (t) => {
    const f = await fakeProfile(t);
    const task = new AbortController().signal;
    await f.browser.use(task, serialSite, task, (page) =>
      page.goto('https://threads.com'),
    );
    const tab = f.tabs[0]!;
    const returned = await f.browser.handoff(task, task, async () => {
      assert.equal(tab.front, true);
      await f.setOwner(true);
      assert.equal(f.ownerAccess(), true);
      await tab.close();
      await f.setOwner(false);
    });
    assert.deepEqual(returned, { returned: true, tabClosed: true });
    assert.equal(f.browser.hasTab(task), false);
    await f.browser.use(task, serialSite, task, (page) =>
      page.goto('https://threads.com'),
    );
    assert.equal(f.tabs.length, 2);
  },
);

test(
  'browser handoff has distinct takeover and release timeouts and honors task cancellation',
  { timeout: 3_000 },
  async (t) => {
    const f = await fakeProfile(t);
    const task = new AbortController();
    await f.browser.use(task.signal, serialSite, task.signal, (page) =>
      page.goto('https://threads.com'),
    );
    await assert.rejects(
      f.browser.handoff(task.signal, task.signal, async () => {}, 30),
      { message: 'The owner did not take over within 15 minutes' },
    );
    await assert.rejects(
      f.browser.handoff(task.signal, task.signal, () => f.setOwner(true), 40),
      { message: 'The owner still has the browser after 15 minutes' },
    );
    await f.setOwner(false);
    const abort = new Error('task cancelled');
    await assert.rejects(
      f.browser.handoff(task.signal, new AbortController().signal, async () =>
        task.abort(abort),
      ),
      abort,
    );
    await f.browser.closeTask(task.signal);
    assert.equal(f.tabs[0]!.closed, true);
  },
);

test('persistent browser audits background POSTs and refuses unconfigured navigation', async (t) => {
  fakeBrowserDns(t);
  const f = await fakeProfile(t);
  const task = conversationBrowseTask(f.browser, 'egress', [
    serialSite,
    otherSite,
  ]);
  const signal = task.lifetime.signal;
  const rows: BrowserEgressAudit[] = [];
  f.browser.registerTask(signal, 'egress', task.persistent.redactions, {
    audit: (row) => {
      rows.push(row);
      return (update) => Object.assign(row, update);
    },
    notify: () => assert.fail('No secrets were filled'),
  });
  const origin = 'https://threads.com';
  const read = () => browseWebPage(origin, signal, 0, task);
  await read();
  const tab = f.tabs[0]!;
  tab.controls.next = { name: '下一步', role: 'button', tagName: 'BUTTON' };
  const [next] = resultControls(await read());
  await webActTool(task.persistent, async () => assert.fail()).run(
    { action: 'click', ref: next!.ref },
    { ...actContext(signal), requestApproval: async () => assert.fail() },
  );
  assert.equal(await f.request(tab, origin + '/save?private-query=1'), true);
  assert.equal(
    await f.request(
      tab,
      'https://outside.test/collect?private-query=2',
      'POST',
      { body: 'private-body' },
    ),
    true,
  );
  assert.equal(await f.request(tab, 'https://x.com/save', 'PUT'), true);
  assert.equal(
    await f.request(tab, 'https://outside.test/exit', 'GET', {
      navigation: true,
    }),
    false,
  );
  const socket = await f.socket(
    tab,
    'wss://outside.test/socket?private-query=3',
  );
  assert.ok(socket.connected);
  tab.redirectSession!.emit('Network.webSocketCreated', {
    requestId: 'ws',
    url: 'wss://outside.test/socket?private-query=3',
  });
  tab.redirectSession!.emit('Network.webSocketHandshakeResponseReceived', {
    requestId: 'ws',
    response: { status: 101 },
  });
  assert.deepEqual(rows, [
    {
      destination: 'threads.com/save',
      flag: 'none',
      method: 'POST',
      origin,
      responseBytes: 8,
      route: 'direct',
      status: 201,
    },
    {
      destination: 'outside.test/collect',
      flag: 'yellow',
      method: 'POST',
      origin,
      responseBytes: 8,
      route: 'direct',
      status: 201,
    },
    {
      destination: 'x.com/save',
      flag: 'none',
      method: 'PUT',
      origin,
      responseBytes: 8,
      route: 'direct',
      status: 201,
    },
    {
      destination: 'outside.test/socket',
      flag: 'yellow',
      method: 'WS',
      origin,
      responseBytes: 0,
      route: 'direct',
      status: 101,
    },
  ]);
  assert.doesNotMatch(
    JSON.stringify(rows),
    /private-query|private-body|private-header|headers/i,
  );
});

test('web.act reports unconfigured top-level navigation with the blocked hostname', async (t) => {
  fakeBrowserDns(t);
  const f = await fakeProfile(t);
  const task = conversationBrowseTask(f.browser, 'blocked-navigation', [
    serialSite,
  ]);
  const signal = task.lifetime.signal;
  const read = () => browseWebPage('https://threads.com', signal, 0, task);
  await read();
  const tab = f.tabs[0]!;
  const url = 'https://outside.test/profile';
  const act = webActTool(task.persistent, async () => assert.fail());
  tab.controls.link = {
    name: 'Profile',
    role: 'link',
    tagName: 'A',
    click: async () => {
      assert.equal(
        await f.request(tab, url, 'GET', { navigation: true }),
        false,
      );
    },
  };
  const [link] = resultControls(await read());
  await assert.rejects(
    act.run({ action: 'click', ref: link!.ref }, actContext(signal)),
    /outside\.test.*use web\.request_site to ask the owner to allow it/u,
  );
  assert.equal(await f.request(tab, url, 'GET'), true);
  assert.equal((await read()).url, 'https://threads.com/');
});

test('persistent browser guards filled credentials in requests and outgoing frames, including parked tabs', async (t) => {
  fakeBrowserDns(t);
  const f = await fakeProfile(t);
  const sites = [serialSite, otherSite];
  const task = conversationBrowseTask(f.browser, 'credentials', sites);
  const signal = task.lifetime.signal;
  const rows: BrowserEgressAudit[] = [];
  const notices: [string, string][] = [];
  const audit = {
    audit: (row: BrowserEgressAudit) => {
      rows.push(row);
      return (update: Partial<BrowserEgressAudit>) =>
        Object.assign(row, update);
    },
    notify: (host: string, site: string) => notices.push([host, site]),
  };
  f.browser.registerTask(
    signal,
    'credentials',
    task.persistent.redactions,
    audit,
  );
  const origin = 'https://threads.com';
  const read = () => browseWebPage(origin, signal, 0, task);
  await read();
  const tab = f.tabs[0]!;
  const sdk = browserCredentials(task.persistent, signal, () => {});
  assert.ok(sdk);
  tab.fields.add('password');
  const password = 'p"ss word+[]';
  await sdk.fillCredentials({ password }, { origin, submit: false });
  for (const body of [
    password,
    encodeURIComponent(password),
    new URLSearchParams({ p: password }).toString(),
    JSON.stringify({ p: password }),
    Buffer.from(password).toString('base64'),
  ]) {
    assert.equal(
      await f.request(
        undefined,
        'https://outside.test/collect?query=hidden',
        'POST',
        { body },
      ),
      false,
    );
    assert.equal(
      await f.request(tab, origin + '/submit', 'POST', { body }),
      true,
    );
    assert.equal(notices.at(-1)?.join(' '), 'outside.test threads.com');
  }
  assert.equal(
    await f.request(
      tab,
      'https://x.com/' + encodeURIComponent(password),
      'GET',
    ),
    false,
  );
  assert.equal(rows.at(-1)?.destination, 'x.com/[redacted]');
  const external = await f.socket(tab, 'wss://outside.test/ws');
  assert.ok(external.connected);
  external.send('ordinary message');
  external.send(Buffer.from(password));
  assert.deepEqual(external.sent, ['ordinary message']);
  assert.equal(external.closed, true);
  assert.equal(rows.at(-1)?.flag, 'red');
  const own = await f.socket(tab, 'wss://api.threads.com/ws');
  own.send(password);
  assert.deepEqual(own.sent, [password]);

  tab.controls.code = {
    autocomplete: 'one-time-code',
    name: 'Code',
    role: 'textbox',
    tagName: 'INPUT',
    type: 'text',
  };
  const [code] = resultControls(await read());
  const totp = '531689';
  await webActTool(task.persistent, async () => assert.fail()).run(
    { action: 'fill', ref: code!.ref, value: totp },
    actContext(signal),
  );
  assert.equal(
    await f.request(tab, 'https://x.com/collect', 'POST', { body: totp }),
    false,
  );
  assert.equal(
    await f.request(tab, 'https://x.com/collect?num=' + totp, 'GET'),
    true,
  );

  tab.redirectSession!.emit('Fetch.requestPaused', {
    redirectedRequestId: 'initial',
    request: {
      method: 'POST',
      postData: password,
      url: 'https://x.com/redirected',
    },
    requestId: 'redirect',
    resourceType: 'Fetch',
  });
  assert.deepEqual(tab.cdpCalls.at(-1), {
    method: 'Fetch.failRequest',
    options: { errorReason: 'BlockedByClient', requestId: 'redirect' },
  });
  assert.equal(rows.at(-1)?.flag, 'red');

  await f.browser.closeTask(signal);
  assert.equal(
    await f.request(tab, 'https://x.com/parked', 'POST', { body: password }),
    false,
  );
  const nextTask = conversationBrowseTask(f.browser, 'credentials', sites);
  const nextSignal = nextTask.lifetime.signal;
  f.browser.registerTask(
    nextSignal,
    'credentials',
    nextTask.persistent.redactions,
    audit,
  );
  await browseWebPage(origin, nextSignal, 0, nextTask);
  assert.equal(f.tabs.length, 1);
  assert.equal(
    await f.request(tab, 'https://x.com/adopted', 'POST', { body: password }),
    false,
  );
  for (const secret of [
    password,
    encodeURIComponent(password),
    Buffer.from(password).toString('base64'),
    totp,
  ])
    assert.ok(!JSON.stringify({ notices, rows }).includes(secret));

  await f.setOwner(true);
  assert.equal(
    await f.request(tab, 'https://x.com/owner', 'POST', { body: password }),
    true,
  );
  await f.setOwner(false);
  assert.equal(
    await f.request(tab, 'https://x.com/owner', 'POST', { body: password }),
    false,
  );
});

test('consequential browser control patterns use English word boundaries', () => {
  for (const name of [
    ...'發佈 發布 發文 貼文 刪除 移除 購買 結帳 付款 支付 訂閱 傳送 送出訊息 授權 同意 允許'.split(
      ' ',
    ),
    ...'publish post tweet delete remove buy purchase checkout pay subscribe send authorize allow agree accept'
      .split(' ')
      .map((word) => 'Confirm ' + word.toUpperCase()),
  ])
    assert.ok(consequentialBrowserControl.test(name), name);
  for (const name of [
    '下一步',
    'preview',
    'postcard',
    'payment',
    'allowance',
    'agreement',
  ])
    assert.ok(!consequentialBrowserControl.test(name), name);
});

test('web.act gates consequential clicks and Enter, and owner takeover needs no approval', async (t) => {
  fakeBrowserDns(t);
  const f = await fakeProfile(t);
  const task = conversationBrowseTask(f.browser, 'approval', [serialSite]);
  const signal = task.lifetime.signal;
  const origin = 'https://threads.com';
  const read = () => browseWebPage(origin, signal, 0, task);
  await read();
  const tab = f.tabs[0]!;
  let clicks = 0;
  tab.controls = {
    publish: {
      click: async () => {
        clicks++;
      },
      name: '發文',
      role: 'button',
      tagName: 'BUTTON',
    },
    input: {
      name: 'Title',
      role: 'textbox',
      submitName: 'Post',
      tagName: 'INPUT',
      type: 'text',
    },
  };
  const act = webActTool(task.persistent, async () => assert.fail());
  const approved: string[] = [];
  const context: ToolContext = {
    ...actContext(signal),
    requestApproval: async ({ description, image }) => {
      assert.equal(typeof description, 'string');
      // The screenshot cannot be saved here, so the card falls back to text.
      assert.ok(image && 'failed' in image);
      assert.match(image.failed, /^capture-(?:failed|timeout)/);
      approved.push(description as string);
      return approved.length === 3;
    },
  };
  const [publish] = resultControls(await read());
  await assert.rejects(
    act.run({ action: 'click', ref: publish!.ref }, context),
    /approval was denied or timed out/,
  );
  assert.equal(clicks, 0);
  const [, input] = resultControls(await read());
  await assert.rejects(
    act.run({ action: 'press', ref: input!.ref, value: 'Enter' }, context),
    /approval was denied or timed out/,
  );
  assert.equal(tab.controls.input?.pressed, undefined);
  const [retry] = resultControls(await read());
  await act.run({ action: 'click', ref: retry!.ref }, context);
  assert.deepEqual(approved, [
    origin + ' · Click · 發文',
    origin + ' · Enter · Post',
    origin + ' · Click · 發文',
  ]);
  assert.equal(clicks, 1);

  const [changed] = resultControls(await read());
  await assert.rejects(
    act.run(
      { action: 'click', ref: changed!.ref },
      {
        ...context,
        requestApproval: async () => {
          tab.controls.publish!.name = 'Delete';
          return true;
        },
      },
    ),
    /The control is no longer on the page/,
  );
  assert.equal(clicks, 1);

  await f.setOwner(true);
  assert.ok(f.ownerAccess());
  await tab.controls.publish?.click?.();
  await f.setOwner(false);
  assert.equal(clicks, 2);
  assert.equal(approved.length, 3);
});

test('web.act exempts link targets and fallback display names from approval', async (t) => {
  fakeBrowserDns(t);
  const f = await fakeProfile(t);
  const task = conversationBrowseTask(f.browser, 'link-approval', [serialSite]);
  const signal = task.lifetime.signal;
  const read = () => browseWebPage('https://threads.com', signal, 0, task);
  await read();
  const tab = f.tabs[0]!;
  let clicks = 0;
  const click = async () => {
    tab.bodyText = `Clicked ${++clicks}`;
  };
  tab.controls = {
    ariaLink: { click, name: 'Post', role: 'link', tagName: 'DIV' },
    nativeLink: {
      click,
      href: '/post',
      name: 'Post',
      role: 'button',
      tagName: 'A',
    },
    imageButton: { alt: 'Post', click, role: 'button', tagName: 'BUTTON' },
  };
  const act = webActTool(task.persistent, async () => assert.fail());
  const ctx = actContext(signal);
  for (const [index, key] of Object.keys(tab.controls).entries()) {
    const control = async () => resultControls(await read())[index]!;
    const { name, ref } = await control();
    assert.equal(JSON.parse(name).content, 'Post');
    await act.run({ action: 'click', ref }, ctx);
    await act.run(
      { action: 'press', ref: (await control()).ref, value: 'Enter' },
      ctx,
    );
    assert.equal(tab.controls[key]?.pressed, 'Enter');
  }
  assert.equal(clicks, 3);
});

test(
  'web.act clicks after approval outlasts the action timeout',
  { timeout: 3_000 },
  async (t) => {
    fakeBrowserDns(t);
    const f = await fakeProfile(t);
    const task = conversationBrowseTask(f.browser, 'slow-approval', [
      serialSite,
    ]);
    const signal = task.lifetime.signal;
    const read = () => browseWebPage('https://threads.com', signal, 0, task);
    await read();
    let clicks = 0;
    f.tabs[0]!.controls.publish = {
      click: async () => {
        clicks++;
      },
      name: 'Publish',
      role: 'button',
      tagName: 'BUTTON',
    };
    const [publish] = resultControls(await read());
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const timeout = AbortSignal.timeout;
    t.mock.method(AbortSignal, 'timeout', (ms: number) => {
      if (ms !== 40_000) return timeout(ms);
      const deadline = new AbortController();
      setTimeout(
        () => deadline.abort(new DOMException('Timed out', 'TimeoutError')),
        ms,
      );
      return deadline.signal;
    });
    const waiting = Promise.withResolvers<void>();
    const act = webActTool(task.persistent, async () => assert.fail());
    await Promise.all([
      act.run(
        { action: 'click', ref: publish!.ref },
        {
          ...actContext(signal),
          requestApproval: async () => {
            const decision = new Promise<void>((resolve) =>
              setTimeout(resolve, 41_000),
            );
            waiting.resolve();
            await decision;
            return true;
          },
        },
      ),
      (async () => {
        await waiting.promise;
        t.mock.timers.tick(41_000);
        await setImmediate();
        t.mock.timers.tick(500);
      })(),
    ]);
    assert.equal(clicks, 1);
  },
);

test(
  'owner handoff cancels a pending web.act approval',
  { timeout: 3_000 },
  async (t) => {
    fakeBrowserDns(t);
    const f = await fakeProfile(t);
    const task = conversationBrowseTask(f.browser, 'approval-handoff', [
      serialSite,
    ]);
    const signal = task.lifetime.signal;
    const read = () => browseWebPage('https://threads.com', signal, 0, task);
    await read();
    let clicks = 0;
    const tab = f.tabs[0]!;
    tab.controls.publish = {
      click: async () => {
        clicks++;
      },
      name: 'Publish',
      role: 'button',
      tagName: 'BUTTON',
    };
    const [publish] = resultControls(await read());
    const waiting = Promise.withResolvers<AbortSignal | undefined>();
    const decision = Promise.withResolvers<boolean>();
    const act = webActTool(task.persistent, async () => assert.fail());
    const cancelled = assert.rejects(
      async () =>
        act.run(
          { action: 'click', ref: publish!.ref },
          {
            ...actContext(signal),
            requestApproval: async (_request, approvalSignal) => {
              waiting.resolve(approvalSignal);
              return decision.promise;
            },
          },
        ),
      BrowserOwnerBusy,
    );
    const approval = await waiting.promise;
    const returned = await f.browser.handoff(
      signal,
      signal,
      async () => {
        await f.setOwner(true);
        assert.ok(f.ownerAccess());
        await cancelled;
        assert.ok(approval?.aborted);
        await f.setOwner(false);
      },
      1_000,
    );
    assert.equal(returned.returned, true);
    assert.equal(tab.closed, false);
    decision.resolve(true);
    await setImmediate();
    assert.equal(clicks, 0);
  },
);

test('task audit caps the stored rows and persists counts and late updates', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  const taskId = 'egress-audit';
  store.createTask({
    adapterId: 'test',
    agentId: null,
    chatId: 'chat',
    createdAt: 0,
    finishedAt: null,
    id: taskId,
    model: null,
    sourceMessageId: 'source',
    startedAt: 0,
    status: 'running',
  });
  const recorder = new TaskRecorder(
    {
      log: (entry) => assert.fail(JSON.stringify(entry)),
      redact: (text) => text,
      store,
      taskId,
      workspace: '.',
    },
    0,
  );
  const row: BrowserEgressAudit = {
    destination: 'outside.test/collect',
    flag: 'yellow',
    method: 'POST',
    origin: 'https://threads.com',
    responseBytes: null,
    status: null,
  };
  const update = recorder.browserEgress({ ...row });
  for (let i = 0; i < 502; i++) recorder.browserEgress({ ...row });
  recorder.finish({ kind: 'silent' });
  update?.({ flag: 'red', responseBytes: 0 });
  recorder.browserEgress({ ...row });
  t.mock.timers.tick(100);
  const events = store.getTaskEvents(taskId);
  const egress = events.filter(({ kind }) => kind === 'browser-egress');
  assert.equal(egress.length, 500);
  assert.deepEqual(egress[0]?.data, { ...row, flag: 'red', responseBytes: 0 });
  assert.deepEqual(events.at(-1)?.data, { omitted: 4 });
});

test('headed Chromium cancels downloads unless the handoff service reports an active owner', async (t) => {
  const directory = await mkdtemp(
    join(tmpdir(), 'tsugimori-browser-download-guard-'),
  );
  const page = new EventEmitter();
  const context = Object.assign(new EventEmitter(), {
    pages: () => [page],
    route: async () => {},
    routeWebSocket: async () => {},
    close: async () => {
      context.emit('close');
    },
  });
  t.mock.method(chromium, 'launchPersistentContext', async () => context);
  const browser = new PersistentBrowser(directory, ':99');
  t.after(async () => {
    await browser.close();
    await rm(directory, { recursive: true, force: true });
  });
  await browser.start();

  let cancelled = 0;
  const download = {
    cancel: async () => {
      cancelled++;
    },
  };
  page.emit('download', download);
  assert.equal(cancelled, 1);
  const owner = fakeHandoff();
  browser.setHandoff(owner.service);
  await owner.setOwner(true);
  page.emit('download', download);
  assert.equal(cancelled, 1);
  await owner.setOwner(false);
  page.emit('download', download);
  assert.equal(cancelled, 2);
});

function frameFixture(
  t: TestContext,
  f: Awaited<ReturnType<typeof fakeProfile>>,
) {
  const task = conversationBrowseTask(f.browser, 'frames', [serialSite]);
  const { signal } = task.lifetime;
  t.after(() => task.lifetime.abort());
  const logged: [string, string, string][] = [];
  const audited: BrowserEgressAudit[] = [];
  f.browser.registerTask(signal, 'frames', task.persistent.redactions, {
    audit: (row) => void audited.push(row),
    frameUnchecked: (outcome, target, reason) => {
      // Each step's full error keeps its stack; compare the steps by heading.
      assert.match(reason, /\n\s+at /u);
      logged.push([
        outcome,
        target,
        reason
          .split('\n')
          .filter((line) => !/^\s+at /u.test(line))
          .join('\n')
          .replace(/^(\w+): Error: /gmu, '$1: '),
      ]);
    },
    notify: () => {},
  });
  const takeRemovedFrames = () => f.browser.takeRemovedFrames(signal);
  const browse = withRemovedFrameNotes(
    webBrowseTool(async () => assert.fail('Unexpected screenshot'), task),
    takeRemovedFrames,
    () => 'en',
  );
  const read = async () =>
    (await browse.run(
      { url: 'https://threads.com/', wait: 0 },
      actContext(signal),
    )) as { notes?: string[] };
  const child = (
    address: string,
    options: {
      blankError?: Error;
      cdpError?: Error;
      fetchError?: Error;
      // The frame element cannot be found, or the frame vanishes meanwhile.
      stuck?: 'element' | 'vanished';
    } = {},
  ) => {
    const tab = f.tabs[0]!;
    let detached = false;
    const frame = Object.assign(new EventEmitter(), {
      ...options,
      blanked: false,
      cdpCalls: [] as { method: string; options: unknown }[],
      detached: 0,
      redirectSession: undefined as EventEmitter | undefined,
      removed: false,
      frameElement: async () => {
        if (options.stuck === 'vanished') detached = true;
        if (options.stuck) throw new Error('Frame has been detached.');
        return {
          dispose: async () => {},
          evaluate: async () => {
            frame.removed = true;
            detached = true;
            tab.emit('framedetached', frame);
          },
        };
      },
      goto: async (url: string, goto: unknown) => {
        assert.equal(url, 'about:blank');
        assert.deepEqual(goto, { timeout: 5_000, waitUntil: 'commit' });
        if (options.blankError) throw options.blankError;
        frame.blanked = true;
      },
      isDetached: () => detached,
      page: () => tab,
      parentFrame: () => tab,
      url: () => address,
    });
    tab.emit('framenavigated', frame);
    return frame;
  };
  return { audited, child, logged, read, signal, takeRemovedFrames };
}

const removedNote =
  'An embedded frame was removed because its network traffic could not be checked: https://ads.test';

test('frame egress skips in-process frames, intercepts out-of-process frames, and removes frames it cannot check', async (t) => {
  fakeBrowserDns(t);
  const f = await fakeProfile(t);
  const { audited, child, logged, read, signal } = frameFixture(t, f);
  assert.equal((await read()).notes, undefined);
  const tab = f.tabs[0]!;
  const secret = 'frame-secret-value';
  f.browser.trackSecret(signal, secret, 'threads.com', false);

  const inProcess = child('https://threads.com/embed', {
    cdpError: new Error(
      "browserContext.newCDPSession: This frame does not have a separate CDP session, it is a part of the parent frame's session",
    ),
  });
  const attached = child('https://x.com/embed');
  await setImmediate();
  assert.equal(inProcess.removed, false);
  assert.deepEqual(attached.cdpCalls, [
    {
      method: 'Fetch.enable',
      options: { patterns: [{ urlPattern: '*', requestStage: 'Request' }] },
    },
  ]);
  attached.redirectSession!.emit('Fetch.requestPaused', {
    request: { method: 'POST', postData: secret, url: 'https://x.com/save' },
    requestId: 'frame-post',
    resourceType: 'Fetch',
  });
  await setImmediate();
  assert.equal(attached.removed, false);
  assert.deepEqual(attached.cdpCalls.at(-1), {
    method: 'Fetch.failRequest',
    options: { errorReason: 'BlockedByClient', requestId: 'frame-post' },
  });
  assert.deepEqual(logged, []);
  assert.equal((await read()).notes, undefined);
  audited.length = 0;

  const unchecked = child(`https://ads.test/frame/${secret}?q=1`, {
    cdpError: new Error(`Target closed: ${secret}`),
  });
  await setImmediate();
  assert.equal(unchecked.removed, true);
  assert.equal(tab.closed, false);
  assert.deepEqual(logged, [
    [
      'removed',
      'ads.test/frame/[redacted]',
      'attach: Target closed: [redacted]',
    ],
  ]);
  assert.deepEqual(audited, [
    {
      destination: 'ads.test/frame/[redacted]',
      flag: 'red',
      method: 'FRAME',
      origin: 'https://threads.com',
      responseBytes: null,
      route: 'direct',
      status: null,
    },
  ]);
  assert.deepEqual((await read()).notes, [removedNote]);
  assert.equal((await read()).notes, undefined);
  assert.equal(
    removedFrameNote('zh-TW', 'https://ads.test'),
    '已移除一個內嵌框架，因為無法檢查它的網路流量：https://ads.test',
  );
});

test('frame egress removes a frame whose Fetch session fails after attaching', async (t) => {
  fakeBrowserDns(t);
  const f = await fakeProfile(t);
  const { audited, child, logged, read } = frameFixture(t, f);
  await read();
  audited.length = 0;
  const frame = child('https://ads.test/frame', {
    fetchError: new Error('Session closed'),
  });
  await setImmediate();
  assert.equal(frame.removed, true);
  assert.equal(frame.detached, 1);
  assert.equal(f.tabs[0]!.closed, false);
  assert.deepEqual(logged, [
    ['removed', 'ads.test/frame', 'attach: Session closed'],
  ]);
  assert.deepEqual(
    audited.map(({ destination, method }) => [method, destination]),
    [['FRAME', 'ads.test/frame']],
  );
  assert.deepEqual((await read()).notes, [removedNote]);
});

test('frame egress navigates a frame it cannot remove to about:blank and keeps the tab', async (t) => {
  fakeBrowserDns(t);
  const f = await fakeProfile(t);
  const { audited, child, logged, read } = frameFixture(t, f);
  await read();
  audited.length = 0;
  const frame = child('https://ads.test/frame', {
    cdpError: new Error('Target closed'),
    stuck: 'element',
  });
  await setImmediate();
  assert.equal(frame.removed, false);
  assert.equal(frame.blanked, true);
  assert.equal(f.tabs[0]!.closed, false);
  assert.deepEqual(logged, [
    [
      'blanked',
      'ads.test/frame',
      'attach: Target closed\nremoved: Frame has been detached.',
    ],
  ]);
  assert.deepEqual(
    audited.map(({ destination, method }) => [method, destination]),
    [['FRAME', 'ads.test/frame']],
  );
  assert.deepEqual((await read()).notes, [removedNote]);
});

test('frame egress records a frame that vanishes before it can be removed without a note', async (t) => {
  fakeBrowserDns(t);
  const f = await fakeProfile(t);
  const { audited, child, logged, read } = frameFixture(t, f);
  await read();
  audited.length = 0;
  const frame = child('https://ads.test/frame', {
    cdpError: new Error('Target closed'),
    stuck: 'vanished',
  });
  await setImmediate();
  assert.equal(frame.blanked, false);
  assert.equal(f.tabs[0]!.closed, false);
  assert.deepEqual(logged, [
    [
      'detached',
      'ads.test/frame',
      'attach: Target closed\nremoved: Frame has been detached.',
    ],
  ]);
  assert.deepEqual(audited, []);
  assert.equal((await read()).notes, undefined);
});

test('frame egress closes the tab when it can neither remove nor blank a frame, and a failing tool still reports it', async (t) => {
  fakeBrowserDns(t);
  const f = await fakeProfile(t);
  const { child, logged, read, signal, takeRemovedFrames } = frameFixture(t, f);
  await read();
  child('https://ads.test/frame', {
    blankError: new Error('Navigation failed'),
    cdpError: new Error('Target closed'),
    stuck: 'element',
  });
  await setImmediate();
  assert.equal(f.tabs[0]!.closed, true);
  assert.deepEqual(logged, [
    [
      'tab_closed',
      'ads.test/frame',
      'attach: Target closed\nremoved: Frame has been detached.\nblanked: Navigation failed',
    ],
  ]);
  const failing = withRemovedFrameNotes(
    {
      description: 'Fails because the tab closed',
      name: 'fixture.closed',
      schema: { type: 'object' },
      async run() {
        throw new Error('Target page, context or browser has been closed');
      },
    },
    takeRemovedFrames,
    () => 'zh-TW',
  );
  await assert.rejects(failing.run({}, actContext(signal)), (error) => {
    assert.ok(error instanceof ToolFailure);
    assert.equal(
      error.message,
      'Target page, context or browser has been closed\n已移除一個內嵌框架，因為無法檢查它的網路流量：https://ads.test',
    );
    return true;
  });
  await assert.rejects(
    failing.run({}, actContext(signal)),
    /^Error: Target page, context or browser has been closed$/u,
  );
});

test('removed-frame notes wrap results that are not objects', async () => {
  let pending = ['https://ads.test', 'https://ads.test'];
  const tool = withRemovedFrameNotes(
    {
      description: 'Returns text',
      name: 'fixture.text',
      schema: { type: 'object' },
      run: async () => 'page text',
    },
    () => pending.splice(0),
    () => 'en',
  );
  const ctx = actContext(new AbortController().signal);
  assert.deepEqual(await tool.run({}, ctx), {
    notes: [removedNote],
    result: 'page text',
  });
  pending = [];
  assert.equal(await tool.run({}, ctx), 'page text');
});

test(
  'Chromium reports same-process frames with the error that frame egress skips',
  { timeout: 15_000 },
  async (t) => {
    const warning = await browserStartupWarning();
    if (warning) return t.skip(warning);
    const runtime = await chromium.launch({ timeout: 5_000 });
    t.after(() => runtime.close());
    const page = await runtime.newPage();
    await page.setContent('<iframe srcdoc="<p>Same process</p>"></iframe>');
    const frame = page.frames().find((frame) => frame.parentFrame());
    assert.ok(frame);
    await assert.rejects(page.context().newCDPSession(frame), (error) => {
      assert.equal(isInProcessFrame(error), true);
      return true;
    });
  },
);

test(
  'Chromium navigates an out-of-process frame to about:blank',
  { timeout: 15_000 },
  async (t) => {
    const warning = await browserStartupWarning();
    if (warning) return t.skip(warning);
    const runtime = await chromium.launch({
      args: ['--site-per-process'],
      timeout: 5_000,
    });
    t.after(() => runtime.close());
    const context = await runtime.newContext();
    await context.route('https://page.test/', (route) =>
      route.fulfill({
        body: '<iframe src="https://frame.test/"></iframe>',
        contentType: 'text/html',
      }),
    );
    await context.route('https://frame.test/', (route) =>
      route.fulfill({ body: '<p>Frame</p>', contentType: 'text/html' }),
    );
    const page = await context.newPage();
    await page.goto('https://page.test/');
    const frame = page.frames().find((frame) => frame.parentFrame());
    assert.ok(frame);
    // A separate session means Chromium put the frame in its own renderer.
    await (await context.newCDPSession(frame)).detach();
    await frame.goto('about:blank', { timeout: 5_000, waitUntil: 'commit' });
    assert.equal(frame.url(), 'about:blank');
    assert.equal(frame.isDetached(), false);
  },
);

test(
  'Chromium reports a popup whose first navigation the egress refused, with the refused address',
  { timeout: 15_000 },
  async (t) => {
    const warning = await browserStartupWarning();
    if (warning) return t.skip(warning);
    const runtime = await chromium.launch({ timeout: 5_000 });
    t.after(() => runtime.close());
    const context = await runtime.newContext();
    const egress = new BrowserEgress(new AbortController().signal, () => false);
    await egress.install(context);
    const page = await context.newPage();
    await page.setContent(
      '<a target="_blank" href="https://popup.test/start?step=1">Open</a>',
    );
    const waiting = page.waitForEvent('popup');
    await page.click('a');
    const popup = await waiting;
    assert.equal(popup.url(), 'chrome-error://chromewebdata/');
    assert.deepEqual(await egress.takeDeferredNavigation(popup), {
      method: 'GET',
      url: 'https://popup.test/start?step=1',
    });
    assert.equal(await egress.takeDeferredNavigation(popup), undefined);
  },
);

async function refusedPopup(
  history: (attempt: number) => string,
  isClosed = () => false,
) {
  let route: ((route: Route) => Promise<void>) | undefined;
  const context = {
    on() {},
    async route(_: string, handler: typeof route) {
      route = handler;
    },
    async routeWebSocket() {},
  } as unknown as BrowserContext;
  const egress = new BrowserEgress(new AbortController().signal, () => false);
  await egress.install(context);
  // Chromium sends the popup's first navigation before the popup exists.
  await route!({
    abort: async () => {},
    request: () =>
      ({
        frame: () => assert.fail('The popup has no frame yet'),
        isNavigationRequest: () => true,
        method: () => 'GET',
        url: () => 'https://popup.test/start?step=1',
      }) as unknown as Request,
  } as unknown as Route);
  let attempts = 0;
  const popup = {
    context: () => ({
      newCDPSession: async () => ({
        detach: async () => {},
        send: async (method: string) => {
          assert.equal(method, 'Page.getNavigationHistory');
          const url = history(attempts++);
          return { currentIndex: 0, entries: [{ url }] };
        },
      }),
    }),
    isClosed,
  } as unknown as Page;
  return { attempts: () => attempts, egress, popup };
}

test('a popup whose page Chromium has not activated yet still reports its refused first navigation', async () => {
  const { attempts, egress, popup } = await refusedPopup((attempt) => {
    if (attempt < 2)
      throw new Error(
        'cdpSession.send: Protocol error (Page.getNavigationHistory): Not attached to an active page',
      );
    return 'https://popup.test/start?step=1';
  });
  assert.deepEqual(await egress.takeDeferredNavigation(popup), {
    method: 'GET',
    url: 'https://popup.test/start?step=1',
  });
  assert.equal(attempts(), 3);
});

test('reading a popup’s refused navigation stops at other errors and at a closed popup', async () => {
  const failed = await refusedPopup(() => {
    throw new Error('Target page, context or browser has been closed');
  });
  await assert.rejects(failed.egress.takeDeferredNavigation(failed.popup), {
    message: 'Target page, context or browser has been closed',
  });
  assert.equal(failed.attempts(), 1);

  const closed = await refusedPopup(
    () => {
      throw new Error('Not attached to an active page');
    },
    () => true,
  );
  await assert.rejects(closed.egress.takeDeferredNavigation(closed.popup), {
    message: 'Not attached to an active page',
  });
  assert.equal(closed.attempts(), 1);
});

interface PopupResult {
  activePage?: string;
  notes?: string[];
  popups?: {
    active?: boolean;
    id: string;
    opener: string;
    title: string;
    url: string;
  }[];
  url?: string;
}

async function until(condition: () => boolean) {
  for (let turn = 0; turn < 100 && !condition(); turn++) await setImmediate();
  assert.ok(condition());
}

async function popupFixture(t: TestContext) {
  fakeBrowserDns(t);
  const f = await fakeProfile(t);
  const task = conversationBrowseTask(f.browser, 'popups', [serialSite]);
  const { signal } = task.lifetime;
  t.after(() => task.lifetime.abort());
  const logged: BrowserPopupLog[] = [];
  f.browser.registerTask(signal, 'popups', task.persistent.redactions, {
    audit: () => undefined,
    notify: () => assert.fail('No secrets were filled'),
    popup: (entry) => void logged.push(entry),
  });
  const report = (tool: ToolDefinition) => {
    const reported = withPopupReport(
      tool,
      () => f.browser.takePopupReport(signal),
      () => 'en',
      () => (text) => text,
    );
    return async (args: Record<string, unknown>) =>
      (await reported.run(args, actContext(signal))) as PopupResult;
  };
  const browse = report(
    webBrowseTool(async () => assert.fail('Unexpected screenshot'), task),
  );
  const act = report(
    webActTool(task.persistent, async () =>
      assert.fail('Unexpected screenshot'),
    ),
  );
  await browse({ url: 'https://threads.com/', wait: 0 });
  return { act, browse, f, logged, main: f.tabs[0]!, signal };
}

test('a popup from the agent’s click loads only after its guards attach, is listed, and returns the agent to its opener when the site closes it', async (t) => {
  const { act, browse, f, logged, main } = await popupFixture(t);
  const gate = Promise.withResolvers<void>();
  let popup: ReturnType<typeof f.openPopup> | undefined;
  main.controls.google = {
    click: async () => {
      // Chromium starts the popup's first navigation before Playwright
      // reports the popup, so the request has no page yet.
      assert.equal(
        await f.request(undefined, 'https://threads.com/oauth', 'GET', {
          navigation: true,
        }),
        false,
      );
      popup = f.openPopup(main, {
        cdpGate: gate.promise,
        history: 'https://threads.com/oauth',
      });
    },
    name: 'Sign in with Google',
    role: 'button',
    tagName: 'BUTTON',
  };
  const [google] = resultControls(
    await browse({ url: 'https://threads.com/', wait: 0 }),
  );
  const clicked = await act({ action: 'click', ref: google!.ref });
  assert.ok(popup);
  // The popup still shows Chromium's error page for its refused navigation.
  assert.deepEqual(clicked.popups, [
    {
      id: 'popup-1',
      opener: 'main',
      title: renderWebText('Page title', 512),
      url: 'chrome-error://chromewebdata/',
    },
  ]);
  assert.equal(clicked.activePage, 'main');

  // Requests wait until the popup's guards are attached.
  let settled = false;
  const held = f
    .request(popup, 'https://threads.com/api', 'POST')
    .finally(() => (settled = true));
  for (let turn = 0; turn < 10; turn++) await setImmediate();
  assert.equal(settled, false);
  assert.deepEqual(popup.navigations, []);
  gate.resolve();
  assert.equal(await held, true);
  await until(() => popup!.navigations.length === 1);
  assert.deepEqual(popup.navigations, ['https://threads.com/oauth']);

  const switched = await act({ action: 'switch', pages: ['popup-1'] });
  assert.equal(switched.url, 'https://threads.com/oauth');
  assert.equal(switched.activePage, 'popup-1');
  assert.equal(switched.popups?.[0]?.active, true);
  const mainNavigations = main.navigations.length;
  await browse({ url: '/consent', wait: 0 });
  assert.equal(popup.navigations.at(-1), 'https://threads.com/consent');
  assert.equal(main.navigations.length, mainNavigations);

  await popup.close();
  const back = await browse({ url: '/', wait: 0 });
  assert.deepEqual(back.notes, [
    'Popup popup-1 closed (closed by the site): https://threads.com/consent. You are back on its opener page main.',
  ]);
  assert.equal(back.activePage, 'main');
  assert.equal(back.popups, undefined);
  assert.equal(main.navigations.at(-1), 'https://threads.com/');
  assert.equal((await browse({ url: '/', wait: 0 })).activePage, undefined);
  assert.deepEqual(logged, [
    {
      event: 'opened',
      id: 'popup-1',
      reason: 'agent_click, opener main',
      url: 'https://threads.com/oauth',
    },
    {
      event: 'closed',
      id: 'popup-1',
      reason: 'site',
      url: 'https://threads.com/consent',
    },
  ]);
});

test('the gateway closes popups a page opens on its own and the oldest beyond three per tab, and keeps owner popups', async (t) => {
  const { act, browse, f, logged, main, signal } = await popupFixture(t);
  const script = f.openPopup(main, { address: 'https://ads.test/' });
  await until(() => script.closed);
  const opened: ReturnType<typeof f.openPopup>[] = [];
  await f.browser.withAgentGesture(signal, async () => {
    for (let index = 0; index < 3; index++)
      opened.push(
        f.openPopup(main, { address: `https://threads.com/${index}` }),
      );
    // A popup opened from a popup counts towards the same tab.
    opened.push(f.openPopup(opened[2]!, { address: 'https://threads.com/3' }));
  });
  await until(() => opened[0]!.closed);
  assert.deepEqual(
    opened.map(({ closed }) => closed),
    [true, false, false, false],
  );
  await f.setOwner(true);
  const owned = f.openPopup(main, { address: 'https://threads.com/owner' });
  await f.setOwner(false);
  await until(() => opened[1]!.closed);
  assert.equal(owned.closed, false);

  const result = await browse({ url: '/', wait: 0 });
  assert.deepEqual(result.notes, [
    'Popup popup-1 closed (the page opened it without your click): https://ads.test/',
    'Popup popup-2 closed (more than 3 popups were open, so the oldest closed): https://threads.com/0',
    'Popup popup-3 closed (more than 3 popups were open, so the oldest closed): https://threads.com/1',
  ]);
  assert.deepEqual(
    result.popups?.map(({ id, opener, url }) => [id, opener, url]),
    [
      ['popup-4', 'main', 'https://threads.com/2'],
      ['popup-5', 'popup-4', 'https://threads.com/3'],
      ['popup-6', 'main', 'https://threads.com/owner'],
    ],
  );
  assert.deepEqual(
    logged
      .filter(({ event }) => event === 'opened')
      .map(({ reason }) => reason),
    [
      'page_script, opener main',
      'agent_click, opener main',
      'agent_click, opener main',
      'agent_click, opener main',
      'agent_click, opener popup-4',
      'owner, opener main',
    ],
  );

  await assert.rejects(act({ action: 'switch', pages: ['popup-2'] }), {
    message:
      /^Unknown page popup-2\. Open pages: main, popup-4, popup-5, popup-6\nOpen popups: \[\{"id":"popup-4","opener":"main","url":"https:\/\/threads\.com\/2"/u,
  });
  await assert.rejects(act({ action: 'close', pages: ['main'] }), {
    message:
      /^Only popups can be closed\. Switch to main to leave a popup open\.\n/u,
  });
  await act({ action: 'switch', pages: ['popup-5'] });
  const closed = await act({ action: 'close', pages: ['popup-4', 'popup-5'] });
  assert.equal(closed.activePage, 'main');
  assert.equal(closed.url, 'https://threads.com/');
  assert.deepEqual(closed.notes, [
    'Popup popup-4 closed (closed by you): https://threads.com/2',
    'Popup popup-5 closed (closed by you): https://threads.com/3. You are back on its opener page main.',
  ]);
  assert.deepEqual(
    closed.popups?.map(({ id }) => id),
    ['popup-6'],
  );
});

class FakePopupPage extends EventEmitter {
  closed = false;
  closeError?: Error;
  address: string;
  constructor(address = 'https://threads.com/') {
    super();
    this.address = address;
  }
  isClosed = () => this.closed;
  mainFrame = () => this;
  title = async () => 'Popup title';
  url = () => this.address;
  async close() {
    if (this.closeError) throw this.closeError;
    this.closed = true;
    this.emit('close');
  }
}

function popupTracker(options: Partial<BrowserPopupOptions> = {}) {
  const main = new FakePopupPage();
  const logged: BrowserPopupLog[] = [];
  const popups = new BrowserPopups(main as unknown as Page, {
    guard: async () => {},
    hold: () => () => {},
    idleMs: 30,
    isInternal: () => false,
    log: (entry) => void logged.push(entry),
    ownerAccess: () => false,
    takeDeferredNavigation: async () => undefined,
    ...options,
  });
  const open = (opener: FakePopupPage = main, address?: string) => {
    const popup = new FakePopupPage(address);
    opener.emit('popup', popup);
    return popup;
  };
  return { logged, main, open, popups };
}

test('popups the agent leaves unused for the idle time close, while a popup in use stays open', async () => {
  const { open, popups } = popupTracker();
  const [used, unused] = await popups.gesture(async () => [open(), open()]);
  const done = popups.use(used as unknown as Page);
  await delay(80);
  assert.equal(unused!.closed, true);
  assert.equal(used!.closed, false);
  done();
  await delay(80);
  assert.equal(used!.closed, true);
  assert.deepEqual(
    popups.takeClosed().map(({ id, reason }) => [id, reason]),
    [
      ['popup-2', 'idle'],
      ['popup-1', 'idle'],
    ],
  );
});

test('a popup whose guards cannot attach is closed and logged with the full error, and closing the tab closes its popups quietly', async () => {
  const failure = new Error('Fetch.enable failed', {
    cause: new Error('Target closed'),
  });
  let fail = true;
  const released: boolean[] = [];
  const { logged, main, open, popups } = popupTracker({
    guard: async () => {
      if (fail) throw failure;
    },
    hold: () => (guarded) => void released.push(guarded),
  });
  const [unguarded] = await popups.gesture(async () => [open()]);
  await until(() => unguarded!.closed);
  assert.deepEqual(released.slice(0, 1), [false]);
  const closed = logged.find(({ event }) => event === 'closed');
  assert.equal(closed?.reason, 'guard_failed');
  assert.match(closed?.error ?? '', /Fetch\.enable failed[\s\S]+\n\s+at /u);
  assert.match(closed?.error ?? '', /Target closed/u);
  assert.deepEqual(
    popups.takeClosed().map(({ reason }) => reason),
    ['guard_failed'],
  );

  fail = false;
  const [parent] = await popups.gesture(async () => [open()]);
  const [child] = await popups.gesture(async () => [open(parent)]);
  popups.select('popup-3');
  await parent!.close();
  await child!.close();
  assert.deepEqual(
    popups.takeClosed().map(({ id, returnedTo }) => [id, returnedTo]),
    [
      ['popup-2', undefined],
      ['popup-3', 'main'],
    ],
  );
  assert.equal(popups.active(), main as unknown as Page);

  const [stuck] = await popups.gesture(async () => [open()]);
  stuck!.closeError = new Error('Page.close timed out');
  await popups.dispose();
  const failed = logged.at(-1);
  assert.equal(failed?.reason, 'tab_closed: the popup could not be closed');
  assert.match(failed?.error ?? '', /Page\.close timed out[\s\S]+\n\s+at /u);
  stuck!.closeError = undefined;
  await stuck!.close();
  assert.equal(logged.at(-1)?.reason, 'tab_closed');
  assert.deepEqual(popups.takeClosed(), []);
});

test('popup reports follow a failed browser tool error', async () => {
  const tool = withPopupReport(
    {
      name: 'web.browse',
      description: '',
      schema: {},
      run: async () => {
        throw new ToolFailure('Browser page timed out');
      },
    },
    () => ({
      activePage: 'main',
      closed: [{ id: 'popup-1', reason: 'idle', url: 'https://x.com/' }],
      popups: [],
    }),
    () => 'zh-TW',
    () => (text) => text,
  );
  await assert.rejects(tool.run({}, actContext(new AbortController().signal)), {
    message:
      'Browser page timed out\n彈出視窗 popup-1 已關閉（5 分鐘未使用）：https://x.com/',
  });
});

test(
  'anonymous web.browse pages long text with textOffset',
  { timeout: 5_000 },
  async (t) => {
    const paragraphs = Array.from(
      { length: 300 },
      (_, index) =>
        `Paragraph ${String(index).padStart(3, '0')} ` + 'x'.repeat(84),
    );
    const text = paragraphs.join('\n\n');
    const { anonymousBrowser } = await fakeProfile(t, undefined, text);
    const signal = new AbortController().signal;
    const browser = new TaskBrowserSession(
      signal,
      async () => ({
        browser: anonymousBrowser,
        errors,
        close: async () => {},
      }),
      testBrowserTiming,
    );
    t.after(() => browser.close());
    const browse = webBrowseTool(async () => tmpdir(), {
      browser,
      downloads: new BrowserDownloads(signal),
    });
    const ctx = actContext(signal);
    const url = 'https://1.1.1.1/';
    interface Part {
      content: string;
      hint?: string;
      incomplete?: true;
      totalChars: number;
      truncated: boolean;
    }
    const read = async (args: Record<string, unknown>) =>
      splitToolResult(await browse.run({ url, wait: 0, ...args }, ctx))
        .result as Part;
    const first = await read({});
    assert.equal(JSON.parse(first.content).content, text.slice(0, 12_000));
    assert.equal(first.totalChars, text.length);
    assert.equal(first.truncated, true);
    assert.equal(first.incomplete, true);
    assert.ok(
      first.hint!.startsWith(
        `This part is characters 0–12000 of ${text.length}. Read the rest with textOffset 12000, 24000;`,
      ),
    );
    assert.match(
      first.hint!,
      /If you answer without reading every part, say in your reply which parts you did not read\.$/,
    );
    const rest = await Promise.all(
      [12_000, 24_000].map((textOffset) => read({ textOffset })),
    );
    assert.equal(
      [first, ...rest]
        .map(({ content }) => JSON.parse(content).content)
        .join(''),
      text,
    );
    assert.equal(rest[1]!.truncated, false);
    assert.ok(!Object.hasOwn(rest[1]!, 'incomplete'));
    assert.ok(!Object.hasOwn(rest[1]!, 'hint'));
    const past = await read({ textOffset: 40_000 });
    assert.equal(JSON.parse(past.content).content, '');
    assert.equal(
      past.hint,
      `textOffset 40000 is at or past the end of the text, which has ${text.length} characters.`,
    );
  },
);
