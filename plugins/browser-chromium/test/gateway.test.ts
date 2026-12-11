import type {
  AgentConnector,
  OutboundMessage,
  ToolDefinition,
} from '@tsugimori/plugin-sdk';
import type { TestContext } from 'node:test';

import { parseConfig } from '@tsugimori/config';
import { renderMarkdown, splitToolResult } from '@tsugimori/plugin-sdk';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import dns from 'node:dns/promises';
import { EventEmitter } from 'node:events';
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

import type { BrowserOptions } from '../src/config.ts';

import {
  adapterId,
  chat,
  fixture,
  inbound,
  staticStickerPng,
  until,
} from '../../../packages/core/test/fixtures/gateway.ts';
import { fakeRoute } from '../../../packages/egress/test/fixtures/route.ts';
import { createYtDlpExtractor } from '../../yt-dlp/src/extract.ts';
import { BrowserDownloads } from '../src/browser-downloads.ts';
import { browserOptions } from '../src/config.ts';
import browserChromium from '../src/index.ts';
import {
  BrowserOwnerBusy,
  PersistentBrowser,
} from '../src/persistent-browser.ts';
import { webActTool } from '../src/web-act.ts';
import { webHandoffTool } from '../src/web-handoff.ts';
import { fakeHandoff } from './fixtures/handoff.ts';
import { testBrowserTiming } from './fixtures/timing.ts';

// Navigate an out-of-process frame whose Fetch session cannot attach.
function uncheckedFrame(page: EventEmitter, address: string) {
  const frame = Object.assign(new EventEmitter(), {
    removed: false,
    frameElement: async () => ({
      dispose: async () => {},
      evaluate: async () => {
        frame.removed = true;
      },
    }),
    isDetached: () => frame.removed,
    parentFrame: () => page,
    url: () => address,
  });
  page.emit('framenavigated', frame);
  return frame;
}

function cdpSession(page: unknown) {
  return async (target: unknown) => {
    if (target !== page) throw new Error('Target closed');
    return Object.assign(new EventEmitter(), {
      send: async () => ({ frameTree: { frame: { id: 'main' } } }),
    });
  };
}

function browserFixture(
  t: TestContext,
  run: AgentConnector['run'],
  enableAgent = true,
  options: NonNullable<Parameters<typeof fixture>[3]> & {
    browser?: BrowserOptions;
  } = {},
) {
  const { browser, ...rest } = options;
  return fixture(t, run, enableAgent, {
    ...rest,
    isolatedRuntime: true,
    plugins: [
      { ...browserChromium({ timing: testBrowserTiming }), checks: () => [] },
      ...(options.plugins ?? []),
    ],
    pluginOptions: {
      'browser-chromium': { ...browser },
      ...options.pluginOptions,
    },
  });
}

test('web.media gives yt-dlp a proxy that uses the web.routes service', async (t) => {
  const { arch, platform: host } = process;
  if (
    (host !== 'linux' && host !== 'darwin') ||
    (arch !== 'x64' && arch !== 'arm64')
  )
    return t.skip('No managed yt-dlp binary for this platform');
  const runtime = await mkdtemp(join(tmpdir(), 'tsugimori-test-yt-dlp-'));
  t.after(() => rm(runtime, { recursive: true, force: true }));
  const version = join(runtime, '2026.12.01');
  await mkdir(version);
  const asset =
    host === 'darwin'
      ? 'yt-dlp_macos'
      : arch === 'x64'
        ? 'yt-dlp_linux'
        : 'yt-dlp_linux_aarch64';
  await writeFile(
    join(version, asset),
    `#!${process.execPath}
const http = require('node:http');
const args = process.argv.slice(2);
const proxy = new URL(args[args.indexOf('--proxy') + 1]);
http.get({ hostname: proxy.hostname, port: proxy.port, path: args.at(-1),
  headers: { connection: 'close' } }, async (response) => {
  if (response.statusCode !== 200) process.exit(1);
  const title = await require('node:stream/consumers').text(response);
  console.log(JSON.stringify({ title }));
}).on('error', () => process.exit(1));
`,
    { mode: 0o700 },
  );
  const fake = await fakeRoute(t);
  const lookup = t.mock.method(dns, 'lookup', async (hostname: string) => {
    assert.equal(hostname, 'media.example.test');
    return [{ address: '1.1.1.1', family: 4 }];
  });
  const connect = net.connect;
  const dial = t.mock.method(
    net,
    'connect',
    (options: net.TcpNetConnectOpts) => {
      assert.equal(options.host, '127.0.0.1');
      return connect(options);
    },
  );
  syncBuiltinESMExports();
  t.after(() => {
    lookup.mock.restore();
    dial.mock.restore();
    syncBuiltinESMExports();
  });
  t.mock.method(PersistentBrowser.prototype, 'start', async () => ({}));
  t.mock.method(PersistentBrowser.prototype, 'use', async () => []);
  let output: unknown;
  const f = await browserFixture(
    t,
    async function* ({ tools }) {
      const media = tools.find(({ name }) => name === 'web.media');
      assert.ok(media);
      output = splitToolResult(
        await media.run({
          download: false,
          extractor: 'yt-dlp',
          url: 'http://media.example.test/watch',
        }),
      ).result;
      yield { type: 'text.final', text: 'Checked the media.' };
    },
    true,
    {
      browser: {
        display: ':99',
        sites: [{ match: 'example.test', profile: 'main', route: 'fixture' }],
      },
      pluginOptions: { 'yt-dlp': {} },
      plugins: [
        {
          name: 'yt-dlp',
          mediaExtractors: () => [createYtDlpExtractor(runtime)],
        },
      ],
      web: { routes: { fixture: fake.config() } },
    },
  );
  await f.platform.emit(inbound('media-route', 'Check the media.'));
  await f.gateway.idle();
  assert.equal(
    (output as { title?: string } | undefined)?.title,
    'routed page',
  );
  assert.ok((await fake.records()).includes('connect 05010001010101010050'));
});

test('a fresh task offers web.act and web.handoff to every sender before a tab or the handoff display is ready', async (t) => {
  // Regression: the tools were hidden until a tab existed. Claude never saw
  // them appear after web.browse, so no Claude task could act or hand off.
  t.mock.method(
    PersistentBrowser.prototype,
    'start',
    () => new Promise(() => {}),
  );
  const display = fakeHandoff();
  display.service.available = () => false;
  const seen = new Map<unknown, string[]>();
  const failures = new Map<unknown, unknown>();
  const f = await browserFixture(
    t,
    async function* (request) {
      const input = request.context.at(-1)?.content;
      seen.set(
        input,
        request.tools.map(({ name }) => name),
      );
      try {
        await request.tools
          .find(({ name }) => name === 'web.handoff')!
          .run({ reason: 'CAPTCHA' });
      } catch (error) {
        failures.set(input, error);
      }
      yield { type: 'text.final', text: 'Checked tools.' };
    },
    true,
    {
      browser: {
        display: ':99',
        sites: [{ match: 'example.test', profile: 'main' }],
      },
      plugins: [
        {
          name: 'fixture-handoff',
          workspaceServices: { 'display.handoff': () => display.service },
        },
      ],
    },
  );
  const group = { chatKind: 'group' } as const;
  await f.platform.emit(inbound('allow', '/allowlist add', group));
  await f.platform.emit(
    inbound('owner-task', 'Owner asks', { ...group, mentionsBot: true }),
  );
  await f.gateway.idle();
  await f.platform.emit(
    inbound('bot-task', 'Bot member asks', {
      ...group,
      botMessage: true,
      mentionsBot: true,
      userId: 'helper-bot',
    }),
  );
  await f.gateway.idle();
  const owner = seen.get('Owner asks');
  const member = seen.get('Bot member asks');
  assert.ok(owner?.includes('web.act'));
  assert.ok(owner?.includes('web.handoff'));
  assert.ok(owner?.includes('web.read_posts'));
  assert.deepEqual(member, owner);
  assert.match(
    String(failures.get('Owner asks')),
    /Browser owner handoff is unavailable/,
  );
  // A bot is a sender like any other: without the owner's role or the
  // browser grant, its turn may not operate the browser.
  assert.match(
    String(failures.get('Bot member asks')),
    /Only the owner or an operator with the browser grant/,
  );
});

test('gateway read-only and web reader metadata matches the previous tool lists', async (t) => {
  let agentTools: readonly Pick<
    ToolDefinition,
    'name' | 'readOnly' | 'webReader'
  >[] = [];
  const { gateway, platform } = await browserFixture(
    t,
    async function* ({ tools }) {
      agentTools = tools;
      yield { type: 'text.final', text: 'Checked metadata.' };
    },
    true,
    { downloadAttachment: async () => assert.fail('Unexpected download') },
  );
  platform.platform.editMessage = async () => {};
  platform.platform.deleteMessage = async () => {};
  await platform.emit(inbound('metadata', 'Check tool metadata'));
  await gateway.idle();
  const persistent = {
    browser: () => undefined,
    sites: () => [],
    redactions: new Set<string>(),
    task: new AbortController().signal,
  };
  const tools = [
    ...agentTools,
    webActTool(persistent, async () => assert.fail()),
    webHandoffTool({
      available: () => true,
      begin: async () => ({
        url: 'https://browser.example.test',
        async end() {},
      }),
      locale: () => 'en',
      notify: async () => {},
      persistent,
      redact: (text) => text,
    }),
  ];
  assert.deepEqual(
    tools
      .filter(({ readOnly }) => readOnly)
      .map(({ name }) => name)
      .sort(),
    [
      'attachment.get',
      'guide.read',
      'history.chats',
      'history.read',
      'history.read_chat',
      'history.search',
      'history.search_chats',
      'memory.view',
      'schedule.list',
      'send.progress',
      'web.browse',
      'web.download',
      'web.fetch',
      'web.media',
      'web.read_posts',
    ],
  );
  assert.deepEqual(
    tools
      .filter(({ webReader }) => webReader)
      .map(({ name }) => name)
      .sort(),
    [
      'web.act',
      'web.browse',
      'web.download',
      'web.fetch',
      'web.handoff',
      'web.media',
      'web.read_posts',
    ],
  );
});

test('web.download returns prepared PNGs and records image metadata without the payload', async (t) => {
  if (spawnSync('ffmpeg', ['-version']).status !== 0) {
    t.skip('ffmpeg is unavailable on PATH');
    return;
  }
  const png = execFileSync('ffmpeg', [
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=s=120x80',
    '-frames:v',
    '1',
    '-threads',
    '1',
    '-c:v',
    'png',
    '-f',
    'image2pipe',
    'pipe:1',
  ]);
  const oversized = Buffer.concat([png, Buffer.from([0])]);
  const pdf = Buffer.from('%PDF-1.6');
  const corrupt = png.subarray(0, 8);
  const files = new Map([
    ['/photo.png', png],
    ['/large.png', oversized],
    ['/corrupt.png', corrupt],
    ['/file.pdf', pdf],
  ]);
  t.mock.method(BrowserDownloads.prototype, 'get', async (url: URL) => ({
    bytes: files.get(url.pathname)!,
    status: 200,
    url,
  }));
  const origin = 'https://cdn.example.test';
  let imageData: string | undefined;
  let recorded: unknown;
  const limits = {
    maxBytes: 750,
    maxEdge: 48,
    maxPixels: 1_600,
    sourceMaxBytes: png.length,
  };
  const f = await browserFixture(
    t,
    async function* (request) {
      const download = request.tools.find(
        ({ name }) => name === 'web.download',
      );
      assert.ok(download);
      for (const [name, bytes] of files) {
        const url = origin + name + '?signature=private-value';
        const { result, images } = splitToolResult(await download.run({ url }));
        const file = result as {
          mime: string;
          note?: string;
          path: string;
          size: number;
          source: string;
          url: string;
        };
        assert.equal(file.url, url);
        assert.equal(file.source, 'page');
        assert.equal(file.size, bytes.length);
        assert.deepEqual(await readFile(file.path), bytes);
        assert.equal(
          file.mime,
          name === '/file.pdf' ? 'application/pdf' : 'image/png',
        );
        if (name === '/photo.png') {
          const [attachment] = request.images ?? [];
          assert.ok(attachment);
          const { data, mime } = attachment;
          assert.deepEqual(images, [{ data, mime }]);
          assert.equal(mime, 'image/jpeg');
          assert.ok(Buffer.byteLength(data, 'base64') <= limits.maxBytes);
          imageData = data;
          recorded = {
            imageCount: 1,
            images: [{ mime, size: Buffer.byteLength(data, 'base64') }],
            result: { ...file, url: origin + name },
          };
        } else {
          assert.deepEqual(images, []);
        }
        if (name === '/large.png')
          assert.match(file.note ?? '', /source size limit/);
        else if (name === '/corrupt.png')
          assert.match(file.note ?? '', /could not be prepared/);
        else assert.equal(file.note, undefined);
      }
      yield { type: 'text.final', text: 'Downloaded files.' };
    },
    true,
    {
      downloadAttachment: async (_attachment, _signal, maxBytes) => {
        assert.equal(maxBytes, limits.sourceMaxBytes);
        return { bytes: png, mime: 'image/png' };
      },
      imageLimits: limits,
    },
  );
  await f.platform.emit(
    inbound('download', 'Download the files', {
      attachments: [
        { fileId: 'photo', index: 0, kind: 'image', mime: 'image/png' },
      ],
    }),
  );
  await f.gateway.idle();
  await f.trace.flush();
  assert.equal(f.platform.sent.at(-1)?.text, 'Downloaded files.');
  assert.ok(imageData);
  const [task] = f.store.listChatTasks(chat);
  assert.ok(task);
  const calls = f.store.taskToolCalls([task.id]);
  const spans = f.store.taskTrace(task.id);
  assert.equal(calls.length, files.size);
  assert.deepEqual(JSON.parse(calls[0]!.result!), recorded);
  const traceResult = spans.find(
    ({ name, attrs }) =>
      name === 'tool.run' && attrs.toolCallSeq === calls[0]!.seq,
  )?.attrs.result;
  assert.equal(traceResult, calls[0]!.result);
  const diagnostics = JSON.stringify({ calls, spans, logs: f.logs });
  assert.ok(!diagnostics.includes(imageData));
  assert.ok(!diagnostics.includes('private-value'));
});

test(
  'web.request_site validates before approval and makes an approved site usable in the same turn',
  { timeout: 8_000 },
  async (t) => {
    const lookup = t.mock.method(dns, 'lookup', async () => [
      { address: '1.1.1.1', family: 4 },
    ]);
    syncBuiltinESMExports();
    t.after(() => {
      lookup.mock.restore();
      syncBuiltinESMExports();
    });
    const initial = { match: 'instagram.com', profile: 'shared' };
    const hostname = 'accounts.example.com';
    const reason = 'Read the reports that require sign-in';
    const destination = `https://${hostname}/reports`;
    const bodyText = 'Reports '.repeat(30).trimEnd();
    let address = '';
    let blocked = false;
    let launches = 0;
    const navigations: string[] = [];
    const session = Object.assign(new EventEmitter(), {
      async send(method: string) {
        blocked = method === 'Fetch.failRequest';
        return { frameTree: { frame: { id: 'main' } } };
      },
    });
    const page = Object.assign(new EventEmitter(), {
      ariaSnapshotJSON: async () => [],
      close: async () => {
        page.emit('close');
      },
      context: () => ({ newCDPSession: async () => session }),
      content: async () => '<p>Reports</p>',
      evaluate: async (_fn: unknown, arg?: unknown) =>
        arg === undefined
          ? bodyText.length
          : { content: bodyText, scripts: [], title: '', truncated: false },
      frames: () => [],
      goto: async (url: string) => {
        navigations.push(url);
        const target = url === `https://${initial.match}/` ? destination : url;
        session.emit('Fetch.requestPaused', {
          request: { method: 'GET', url: target },
          frameId: 'main',
          resourceType: 'Document',
        });
        if (blocked) throw new Error('net::ERR_BLOCKED_BY_CLIENT');
        address = target;
        return {
          status: () => 200,
          text: async () => '<p>Reports</p>',
          url: () => target,
        };
      },
      routeWebSocket: async () => {},
      url: () => address,
      waitForLoadState: async () => {},
    });
    t.mock.method(PersistentBrowser.prototype, 'start', async () => ({
      context: {
        newPage: async () => {
          launches++;
          return page;
        },
      },
      errors: { TimeoutError: class extends Error {} },
    }));
    let checkedValidation = false;
    let denied = false;
    let added: unknown;
    let browsed:
      | { identity: string; route: string; status: number; url: string }
      | undefined;
    const f = await browserFixture(
      t,
      async function* (request) {
        const tool = request.tools.find(
          ({ name }) => name === 'web.request_site',
        )!;
        const input = request.context.at(-1)!.content;
        if (input === 'validate') {
          for (const match of [
            '127.0.0.1',
            '8.8.8.8',
            '0x7f.1',
            '::1',
            '[2001:4860::8888]',
            'localhost',
            'intranet',
            '*.example.com',
            'https://example.com',
            'example.com/path',
            'example.com:443',
            '.example.com',
            'example.com.',
            '-bad.example.com',
            'device.local',
            'service.internal',
            'router.lan',
            'nas.home.arpa',
            'home.arpa',
          ])
            await assert.rejects(
              tool.run({ match, reason }),
              /public DNS hostname/u,
            );
          for (const route of ['missing', 'direct'])
            await assert.rejects(
              tool.run({ match: hostname, reason, route }),
              /Invalid tool arguments/u,
            );
          await assert.rejects(
            tool.run({ match: hostname, reason: 'a'.repeat(301) }),
            /Invalid tool arguments/u,
          );
          assert.deepEqual(
            await tool.run({ match: 'WWW.Instagram.COM', reason }),
            {
              status: 'already_allowed',
              match: initial.match,
            },
          );
          checkedValidation = true;
        } else if (input === 'add') {
          const browse = request.tools.find(
            ({ name }) => name === 'web.browse',
          )!;
          await assert.rejects(
            browse.run({ url: `https://${initial.match}/`, wait: 0 }),
            /accounts\.example\.com.*use web\.request_site to ask the owner to allow it/u,
          );
          added = await tool.run({
            match: hostname.toUpperCase(),
            reason,
            route: 'tpe',
          });
          browsed = (await browse.run({
            url: destination,
            wait: 0,
          })) as typeof browsed;
        } else {
          await assert.rejects(
            tool.run({ match: 'denied.example.com', reason }),
            /The action could not be completed/u,
          );
          denied = true;
        }
      },
      true,
      {
        browser: { display: ':99', sites: [initial] },
        web: {
          routes: {
            tpe: { command: [process.execPath], socks5: '127.0.0.1:18080' },
          },
        },
      },
    );
    const cards = () => f.platform.sent.filter(({ approval }) => approval);
    const group = { chatKind: 'group' as const };
    const member = { ...group, userId: 'member', mentionsBot: true };
    const press = (
      card: (typeof f.platform.sent)[number],
      userId: string,
      button = 0,
    ) =>
      f.platform.emit({
        type: 'callback',
        chatId: card.chatId,
        messageId: card.messageId,
        callbackId: card.buttons![button]!.id,
        userId,
      });
    await f.platform.emit(
      inbound('allow-site-request', '/allowlist add', group),
    );
    await f.platform.emit(
      inbound(
        'grant-site-operator',
        '/operator chat add alice approvals',
        group,
      ),
    );
    // The site is used in the same turn only in a turn that may use the
    // signed-in browser, such as an operator's with the browser grant.
    const operator = { ...group, userId: 'carol', mentionsBot: true };
    await writeFile(
      join(dirname(f.path), 'permissions.json'),
      JSON.stringify({
        grants: [
          { user: `${adapterId}:carol`, system: true, items: ['browser'] },
        ],
      }),
    );
    const original = await readFile(f.path, 'utf8');
    await f.platform.emit(inbound('validate-site-request', 'validate', member));
    await f.gateway.idle();
    assert.ok(checkedValidation);
    assert.deepEqual(f.store.listApprovals(), []);

    await f.platform.emit(inbound('add-site-request', 'add', operator));
    await until(t, () => Boolean(f.store.listApprovals()[0]?.promptMessageId));
    const [card] = cards();
    assert.match(card!.text, /Allow a site in the logged-in browser/u);
    for (const value of [
      hostname,
      'tpe',
      'shared',
      reason,
      'After approval: this site opens in the logged-in browser from now on. If it is not signed in yet, the agent signs in with a saved Bitwarden login or hands the tab to you. If there is no account, it asks you before signing up.',
    ])
      assert.ok(card!.text.includes(value));
    const [approval] = f.store.listApprovals();
    assert.equal(approval?.action, 'browser.site_add');
    await press(card!, 'alice');
    assert.equal(f.store.getApproval(approval!.id)?.status, 'pending');
    assert.equal(await readFile(f.path, 'utf8'), original);
    await press(card!, 'owner');
    await f.gateway.idle();
    const updated = await readFile(f.path, 'utf8');
    assert.deepEqual(
      browserOptions(
        parseConfig(updated, f.registry).plugins!['browser-chromium']!,
      ).sites,
      [
        { ...initial, concurrent: true },
        { match: hostname, profile: 'shared', concurrent: true, route: 'tpe' },
      ],
    );
    assert.deepEqual(added, {
      status: 'added',
      match: hostname,
      profile: 'shared',
      route: 'tpe',
    });
    assert.equal(browsed?.url, destination);
    assert.equal(browsed?.status, 200);
    assert.equal(browsed?.identity, 'shared');
    assert.equal(browsed?.route, 'tpe');
    assert.deepEqual(navigations, [`https://${initial.match}/`, destination]);
    assert.equal(launches, 1);
    assert.deepEqual(
      f.logs.filter(({ event }) => event === 'browser.site_added'),
      [
        {
          level: 'info',
          event: 'browser.site_added',
          match: hostname,
          profile: 'shared',
          route: 'tpe',
          taskId: approval!.taskId,
          approverId: 'owner',
        },
      ],
    );

    await f.platform.emit(inbound('deny-site-request', 'deny', member));
    await until(t, () =>
      f.store
        .listApprovals()
        .some(
          ({ requester, status, promptMessageId }) =>
            requester === 'member' &&
            status === 'pending' &&
            Boolean(promptMessageId),
        ),
    );
    await press(cards()[1]!, 'owner', 1);
    await f.gateway.idle();
    assert.ok(denied);
    assert.equal(await readFile(f.path, 'utf8'), updated);
    assert.equal(cards().length, 2);
  },
);

test(
  'web.request_site supports a deferred approval with an empty site list',
  { timeout: 5_000 },
  async (t) => {
    const wait = new AbortController();
    const timeout = AbortSignal.timeout;
    const approvalTimeout = t.mock.method(
      AbortSignal,
      'timeout',
      (ms: number) => (ms === 120_000 ? wait.signal : timeout(ms)),
    );
    t.mock.method(PersistentBrowser.prototype, 'start', async () => ({}));
    const match = 'accounts.example.com';
    let pending: unknown;
    const f = await browserFixture(
      t,
      async function* (request) {
        assert.ok(request.tools.some(({ name }) => name === 'web.remove_site'));
        const tool = request.tools.find(
          ({ name }) => name === 'web.request_site',
        )!;
        pending = await tool.run({ match, reason: 'Sign in to the account' });
      },
      true,
      { browser: { display: ':99', sites: [] }, locale: 'zh-TW' },
    );
    await f.platform.emit(inbound('first-site', 'Add the first site'));
    await until(t, () => Boolean(f.store.listApprovals()[0]?.promptMessageId));
    const prompt = f.platform.sent.find(({ approval }) => approval)!;
    assert.match(prompt.text, /允許登入瀏覽器使用新網站/u);
    assert.match(prompt.text, /Profile: main/u);
    wait.abort();
    await f.gateway.idle();
    approvalTimeout.mock.restore();
    assert.equal(
      (pending as { summary: string }).summary,
      '確認後會允許登入瀏覽器使用該網站。',
    );
    assert.deepEqual(
      browserOptions(
        parseConfig(await readFile(f.path, 'utf8'), f.registry).plugins![
          'browser-chromium'
        ]!,
      ).sites,
      [],
    );
    await f.platform.emit({
      type: 'callback',
      chatId: prompt.chatId,
      messageId: prompt.messageId,
      callbackId: prompt.buttons![0]!.id,
      userId: 'owner',
    });
    await f.gateway.idle();
    assert.deepEqual(
      browserOptions(
        parseConfig(await readFile(f.path, 'utf8'), f.registry).plugins![
          'browser-chromium'
        ]!,
      ).sites,
      [{ match, profile: 'main', concurrent: true }],
    );
    assert.equal(
      f.logs.filter(({ event }) => event === 'browser.site_added').length,
      1,
    );
  },
);

test('web.act uses the previous turn’s tab and records redacted arguments and screenshot paths', async (t) => {
  const url = 'https://example.test/recovery';
  const secret = 'fixture-browser-value';
  const lookup = t.mock.method(dns, 'lookup', async () => [
    { address: '1.1.1.1', family: 4 },
  ]);
  syncBuiltinESMExports();
  t.after(() => {
    lookup.mock.restore();
    syncBuiltinESMExports();
  });
  let address = '';
  let entered = '';
  let opens = 0;
  let navigations = 0;
  let ref = '';
  let browsePath = '';
  let actPath = '';
  let uploaded = '';
  let workdir = '';
  let browseKeptInTurn = false;
  const bodyText = 'Account recovery '.repeat(15).trimEnd();
  const height = staticStickerPng.readUInt32BE(20);
  const width = staticStickerPng.readUInt32BE(16);
  const page = Object.assign(new EventEmitter(), {
    ariaSnapshotJSON: async () => [
      { role: 'textbox', name: 'Recovery note', ref: 'e1' },
    ],
    close: async () => {
      page.emit('close');
    },
    context: () => ({ newCDPSession: cdpSession(page) }),
    isClosed: () => false,
    content: async () => '<p>Account recovery</p>',
    evaluate: async (fn: unknown, arg?: unknown) =>
      arg === undefined
        ? structuredClone(
            runInNewContext(`(${fn})()`, {
              document: { body: { innerText: bodyText } },
              innerHeight: height,
              innerWidth: width,
            }),
          )
        : {
            content: bodyText,
            height,
            scripts: [],
            text: bodyText,
            title: '',
            truncated: false,
            url: address,
            width,
          },
    frames: () => [{ locator: () => ({ evaluateAll: async () => {} }) }],
    getByRef: () => ({
      elementHandle: async () => ({
        dispose: async () => {},
        evaluate: async (_fn: unknown, args: { action?: string }) =>
          args.action ? entered : { order: [], text: true, value: entered },
        fill: async (value: string) => {
          entered = value;
        },
      }),
    }),
    goto: async (url: string) => {
      navigations++;
      address = url;
      return {
        status: () => 200,
        text: async () => '<p>Account recovery</p>',
        url: () => url,
      };
    },
    routeWebSocket: async () => {},
    title: async () => 'Account recovery',
    screenshot: async () => staticStickerPng,
    url: () => address,
    waitForLoadState: async () => {},
  });
  t.mock.method(PersistentBrowser.prototype, 'start', async () => ({
    context: {
      newPage: async () => {
        opens++;
        return page;
      },
    },
  }));
  let turn = 0;
  const f = await browserFixture(
    t,
    async function* (request) {
      const act = request.tools.find(({ name }) => name === 'web.act')!;
      workdir = request.workdir;
      assert.deepEqual(
        request.tools
          .filter(({ returnsImages }) => returnsImages)
          .map(({ name }) => name)
          .sort(),
        ['web.act', 'web.browse', 'web.download', 'web.media'],
      );
      assert.equal(
        request.tools.some(({ name }) => name === 'web.handoff'),
        false,
      );
      if (turn++ === 0) {
        await request.tools
          .find(({ name }) => name === 'fixture.redact')!
          .run({});
        const { images, result } = splitToolResult(
          await request.tools
            .find(({ name }) => name === 'web.browse')!
            .run({ url, wait: 0, screenshot: true }),
        );
        const { controls, screenshot } = result as {
          controls: { ref: string }[];
          screenshot: string;
        };
        ref = controls[0]!.ref;
        browsePath = screenshot;
        assert.deepEqual(images, [
          { data: staticStickerPng.toString('base64'), mime: 'image/png' },
        ]);
        await request.tools
          .find(({ name }) => name === 'send.image')!
          .run({ path: browsePath });
        browseKeptInTurn = (await stat(join(workdir, browsePath))).isFile();
        yield {
          type: 'text.final',
          text: 'What recovery note should I enter?',
        };
      } else if (turn === 2) {
        yield { type: 'text.final', text: 'This is another topic.' };
      } else {
        const frame = uncheckedFrame(page, 'https://ads.test/frame');
        await until(t, () => frame.removed);
        const { images, result } = splitToolResult(
          await act.run({
            ref,
            action: 'fill',
            humanize: false,
            screenshot: true,
            value: secret,
          }),
        );
        const action = result as {
          done: boolean;
          notes: string[];
          screenshot: string;
          url: string;
        };
        assert.equal(action.done, true);
        assert.deepEqual(action.notes, [
          'An embedded frame was removed because its network traffic could not be checked: https://ads.test',
        ]);
        assert.equal(action.url, url);
        actPath = action.screenshot;
        assert.match(actPath, /^\.tsugimori\/browser\/[\da-f]{8}\.png$/u);
        assert.notEqual(actPath, browsePath);
        assert.deepEqual(
          await readFile(join(request.workdir, actPath)),
          staticStickerPng,
        );
        assert.deepEqual(images, [
          { data: staticStickerPng.toString('base64'), mime: 'image/png' },
        ]);
        assert.doesNotMatch(JSON.stringify(result), /fixture-browser-value/u);
        yield { type: 'text.final', text: 'I entered the note.' };
      }
    },
    true,
    {
      browser: {
        display: ':99',
        sites: [{ match: 'example.test', profile: 'main' }],
      },
      plugins: [
        {
          name: 'fixture',
          tools: [
            {
              name: 'fixture.redact',
              description: 'Register a test value for browser redaction',
              schema: { type: 'object' },
              async run(_args, { getService }) {
                const browser = getService?.('browser.credentials');
                assert.ok(browser);
                browser.redact([secret]);
                return {};
              },
            },
          ],
        },
      ],
    },
  );
  const { platform } = f.platform;
  platform.capabilities.images = { maxBytes: 1024 * 1024 };
  platform.sendImage = async ({ file }) => {
    assert.equal(file.mime, 'image/png');
    assert.deepEqual(Buffer.from(file.bytes), staticStickerPng);
    uploaded = file.name;
    return { messageId: 'browser-image' };
  };
  await f.platform.emit(
    inbound('question', 'Check recovery', { threadId: '7' }),
  );
  await f.gateway.idle();
  await f.platform.emit(inbound('other', 'Check tools', { threadId: '8' }));
  await f.gateway.idle();
  await f.platform.emit(inbound('answer', 'Enter the note', { threadId: '7' }));
  await f.gateway.idle();
  assert.equal(opens, 1);
  assert.equal(navigations, 1);
  assert.equal(entered, secret);
  // Screenshots stay for the rest of their turn and are deleted when it ends.
  assert.ok(browseKeptInTurn);
  for (const path of [browsePath, actPath])
    await assert.rejects(stat(join(workdir, path)), { code: 'ENOENT' });
  assert.equal('.tsugimori/browser/' + uploaded, browsePath);
  assert.deepEqual(
    f.platform.sent.map(({ text, threadId }) => [text, threadId]),
    [
      ['What recovery note should I enter?', '7'],
      ['This is another topic.', '8'],
      ['I entered the note.', '7'],
    ],
  );
  const tasks = f.store.listChatTasks({ adapterId, chatId: 'room_7' });
  const calls = f.store.taskToolCalls(tasks.map(({ id }) => id));
  const read = calls.find(({ name }) => name === 'web.browse');
  assert.equal(read?.status, 'ok');
  assert.deepEqual(JSON.parse(read.result!), { screenshot: browsePath });
  const call = calls.find(({ name }) => name === 'web.act');
  assert.equal(call?.status, 'ok');
  assert.deepEqual(JSON.parse(call.args!), {
    ref,
    action: 'fill',
    humanize: false,
    screenshot: true,
    value: '[redacted]',
  });
  assert.deepEqual(JSON.parse(call.result!), { screenshot: actPath });
});

test(
  'web.handoff sends one localized reply that links the control URL and records only the redacted reason',
  { timeout: 5_000 },
  async (t) => {
    const controlUrl = 'https://browser.example.com/control_path';
    const site = { match: 'example.test', profile: 'main' };
    const initial = 'https://example.test/captcha';
    const returned = 'https://example.test/account';
    const bodyText = 'Page body '.repeat(25).trimEnd();
    const lookup = t.mock.method(dns, 'lookup', async () => [
      { address: '1.1.1.1', family: 4 },
    ]);
    syncBuiltinESMExports();
    t.after(() => {
      lookup.mock.restore();
      syncBuiltinESMExports();
    });
    const browserConfig = { display: ':99', sites: [site] };
    for (const locale of ['en', 'zh-TW'] as const) {
      await t.test(locale, async (t) => {
        const owner = fakeHandoff(controlUrl);
        let address = '';
        let front = false;
        const page = Object.assign(new EventEmitter(), {
          ariaSnapshotJSON: async () => [],
          bringToFront: async () => {
            front = true;
          },
          close: async () => {
            page.emit('close');
          },
          context: () => ({ newCDPSession: cdpSession(page) }),
          isClosed: () => false,
          content: async () => '<p>Page body</p>',
          evaluate: async (_fn: unknown, arg?: unknown) =>
            arg === undefined
              ? bodyText.length
              : { content: bodyText, scripts: [], title: '', truncated: false },
          goto: async (url: string) => {
            address = url;
            return {
              status: () => 200,
              text: async () => '<p>Page body</p>',
              url: () => url,
            };
          },
          routeWebSocket: async () => {},
          title: async () => 'Owner page title',
          url: () => address,
          waitForLoadState: async () => {},
        });
        const browsers: PersistentBrowser[] = [];
        t.mock.method(
          PersistentBrowser.prototype,
          'start',
          async function (this: PersistentBrowser) {
            browsers.push(this);
            return {
              context: {
                newPage: async () => page,
              },
            };
          },
        );
        const f = await browserFixture(
          t,
          async function* (request) {
            if (request.context.at(-1)?.content === 'While you wait') {
              yield { type: 'text.final', text: 'Concurrent reply' };
              return;
            }
            const handoff = request.tools.find(
              ({ name }) => name === 'web.handoff',
            );
            assert.equal(handoff?.timeoutMs, 15 * 60_000);
            const result = await request.tools
              .find(({ name }) => name === 'web.browse')!
              .run({ url: initial, wait: 0 });
            assert.equal(
              (result as { handoffTool?: string }).handoffTool,
              'web.handoff',
            );
            // The task that replied meanwhile is reported with the result.
            const handed = (await handoff!.run({
              reason: '  CAPTCHA token=fixture-secret  ',
            })) as {
              otherTasks: { actions: { action: string }[] };
              result: unknown;
            };
            assert.deepEqual(
              handed.otherTasks.actions.map(({ action }) => action),
              ['replied: Concurrent reply'],
            );
            assert.deepEqual(handed.result, {
              notes: [
                locale === 'en'
                  ? 'An embedded frame was removed because its network traffic could not be checked: https://ads.test'
                  : '已移除一個內嵌框架，因為無法檢查它的網路流量：https://ads.test',
              ],
              returned: true,
              title: 'Owner page title',
              url: returned,
            });
            yield { type: 'text.final', text: 'Done' };
          },
          true,
          {
            browser: browserConfig,
            locale,
            outboundPush: 'metered',
            plugins: [
              {
                name: 'fixture-handoff',
                workspaceServices: { 'display.handoff': () => owner.service },
              },
            ],
          },
        );
        const notices = Promise.withResolvers<OutboundMessage>();
        const send = f.platform.platform.send;
        f.platform.platform.send = async (message, options) => {
          const result = await send(message, options);
          if (message.text.includes(controlUrl)) notices.resolve(message);
          return result;
        };
        await f.platform.emit(
          inbound('source', 'Check the page', { threadId: '7' }),
        );
        const notice = await notices.promise;
        assert.equal(front, true);
        // The reason shows as written and the control URL as an exact link.
        assert.equal(notice.format, 'markdown');
        assert.equal(notice.chatId, 'room');
        assert.equal(notice.threadId, '7');
        assert.equal(notice.replyTo, 'source');
        const prefix =
          locale === 'en'
            ? 'I need you to take over the browser: '
            : '需要你接手瀏覽器：';
        const shown = renderMarkdown(notice.text, new Map(), false);
        assert.equal(
          shown.text,
          `${prefix}CAPTCHA token=[redacted]\n${controlUrl}`,
        );
        assert.deepEqual(shown.entities, [
          {
            type: 'text_link',
            offset: shown.text.length - controlUrl.length,
            length: controlUrl.length,
            url: controlUrl,
          },
        ]);

        await owner.setOwner(true);
        const frame = uncheckedFrame(page, 'https://ads.test/frame');
        await until(t, () => frame.removed);
        await assert.rejects(
          browsers[0]!.use(
            new AbortController().signal,
            site,
            AbortSignal.timeout(20),
            async () =>
              assert.fail('opened a tab while the owner was connected'),
          ),
          BrowserOwnerBusy,
        );
        await f.platform.emit(
          inbound('parallel', 'While you wait', { threadId: '7' }),
        );
        await until(t, () =>
          f.platform.sent.some(
            ({ replyTo, text }) =>
              replyTo === 'parallel' && text === 'Concurrent reply',
          ),
        );
        assert.equal(
          f.platform.sent.some(({ text }) => text === 'Done'),
          false,
        );
        address = returned;
        await owner.setOwner(false);
        await f.gateway.idle();
        assert.deepEqual(
          f.platform.sent.map(({ text }) => text),
          [notice.text, 'Concurrent reply', 'Done'],
        );
        const task = f.store
          .listChatTasks({ adapterId, chatId: 'room_7' })
          .find(({ sourceMessageId }) => sourceMessageId === 'source');
        const call = f.store
          .taskToolCalls([task!.id])
          .find(({ name }) => name === 'web.handoff');
        assert.equal(call?.status, 'ok');
        assert.deepEqual(JSON.parse(call.args!), {
          reason: 'CAPTCHA token=[redacted]',
        });
        assert.equal(call.result, null);
      });
    }
  },
);

test('an unconfigured or disabled browser plugin contributes no browser features', async (t) => {
  for (const pluginOptions of [
    undefined,
    { 'browser-chromium': { enabled: false } },
  ]) {
    const f = await fixture(
      t,
      async function* ({ tools }) {
        const names = tools.map(({ name }) => name);
        for (const name of ['web.fetch', 'web.download', 'web.media'])
          assert.ok(names.includes(name));
        for (const name of [
          'web.browse',
          'web.act',
          'web.handoff',
          'web.request_site',
          'web.remove_site',
        ])
          assert.ok(!names.includes(name));
        yield { type: 'text.final', text: 'Checked tools.' };
      },
      true,
      {
        pluginOptions,
        plugins: [
          {
            ...browserChromium(),
            checks: () => assert.fail('Unexpected browser checks'),
            mediaExtractors: () => assert.fail('Unexpected browser extractor'),
          },
        ],
        isolatedRuntime: true,
      },
    );
    await f.platform.emit(
      inbound('no-browser', 'Which web tools are available?'),
    );
    await f.gateway.idle();
    assert.equal(f.platform.sent.at(-1)?.text, 'Checked tools.');
  }
});

test('the browser keeps its tools and omits handoff when the service is missing or fails a startup check', async (t) => {
  t.mock.method(PersistentBrowser.prototype, 'start', async () => ({}));
  const handoff = fakeHandoff();
  for (const provider of [
    undefined,
    {
      name: 'fixture-handoff',
      workspaceServices: { 'display.handoff': () => handoff.service },
      checks: () => [
        {
          id: 'control-port',
          title: 'Control port',
          startup: true as const,
          status: 'fail' as const,
          detail: 'Fixture port is occupied.',
          fix: { command: ['ss', '-ltnp'] },
        },
      ],
    },
  ]) {
    const { gateway, platform } = await browserFixture(
      t,
      async function* ({ tools }) {
        assert.ok(tools.some(({ name }) => name === 'web.browse'));
        assert.equal(
          tools.some(({ name }) => name === 'web.handoff'),
          false,
        );
        yield { type: 'text.final', text: 'Checked tools.' };
      },
      true,
      {
        browser: {
          display: ':99',
          sites: [{ match: 'example.test', profile: 'main' }],
        },
        plugins: provider ? [provider] : [],
      },
    );
    await platform.emit(
      inbound('no-handoff', 'Which web tools are available?'),
    );
    await gateway.idle();
    assert.equal(platform.sent.at(-1)?.text, 'Checked tools.');
    if (provider) {
      await platform.emit(inbound('status', '/status'));
      assert.match(
        platform.sent.at(-1)?.text ?? '',
        /fixture-handoff.*ss -ltnp/u,
      );
    }
  }
});
