import type {
  AdminEvent,
  AdminReader,
  ChatWriter,
  DevelopReader,
  DevelopWriter,
} from '@tsugimori/plugin-sdk';

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { get, IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { createFixtureReader } from '../scripts/fixtures.ts';
import { AdminServer, webRole } from '../src/index.ts';

const payload = '<script>alert(1)</script> "><img src=x onerror=alert(1)>';
const ref = { adapterId: 'telegram-main', chatId: 'room' };
const headers = { 'X-Fixture-Identity': 'trusted' };
const tool = {
  args: '{"name":"example"}',
  callId: 'call',
  endedAt: 2,
  name: 'fixture.call',
  result: JSON.stringify({ payload }),
  seq: 11,
  startedAt: 1,
  status: 'error' as const,
};

/** A development data fake that records the writes it receives. */
/** Chat page writes that record their input; `missing` and `decided` IDs fail. */
function chatFake() {
  const writes: unknown[] = [];
  const result = (id: string) =>
    id === 'missing'
      ? ({ ok: false, error: 'notFound' } as const)
      : id === 'decided'
        ? ({ ok: false, error: 'approvalDecided' } as const)
        : ({ ok: true } as const);
  const chat: ChatWriter = {
    async decideApproval(input) {
      writes.push(['approval', input]);
      return result(input.id);
    },
    async changeSchedule(input) {
      writes.push(['schedule', input]);
      return input.id === 'closed'
        ? {
            ok: false,
            error: 'scheduleClosed',
            detail: 'Schedule is already closed',
          }
        : result(input.id);
    },
    async revokeGrant(input) {
      writes.push(['grant', input]);
      return input.kind === 'operator'
        ? { ok: true, paused: 2 }
        : result(input.name);
    },
    async setAllowlisted(input) {
      writes.push(['allowlist', input]);
      return result(input.chatId);
    },
    async retrigger(input) {
      writes.push(['retrigger', input]);
      return input.seq === 7
        ? { ok: false, error: 'retriggered', at: 5 }
        : { ok: true, at: 9, taskId: 'task' };
    },
    async commandAs(input) {
      writes.push(['command', input]);
      return result(input.chatId);
    },
  };
  return { chat, writes };
}

function developFake() {
  const writes: unknown[] = [];
  const filters: unknown[] = [];
  const develop: DevelopReader & DevelopWriter = {
    runners: () => [
      {
        id: 'runner-a',
        connected: true,
        used: 1,
        max: 2,
        offlineSince: null,
        revision: 'abc',
        loginExpiresAt: null,
        backend: 'podman',
        claude: {
          login: 'ok',
          account: null,
          cliVersion: '2.1.354',
          cliTarget: '2.1.354',
          cliError: null,
        },
        tools: [{ name: 'gh', loggedIn: true }],
        waitingQuota: 0,
      },
    ],
    jobs: (filter) => {
      filters.push(filter);
      return {
        jobs: [],
        total: 0,
        summary: {
          running: 0,
          waitingInput: 0,
          queued: 0,
          waitingQuota: 0,
          failed: 0,
        },
        options: { runners: [], projects: [], tickets: [], unticketed: 0 },
      };
    },
    job: (id) =>
      id === 'job-1'
        ? ({
            id,
            label: payload,
          } as unknown as import('@tsugimori/plugin-sdk').DevelopJobPage)
        : undefined,
    runnerJobs: () => ({ revision: 'abc', runners: [] }),
    overview: () => ({
      tickets: [],
      projects: [],
      chats: [],
      unticketedJobs: [],
    }),
    activity: () => ({ questions: [], jobs: [], deliveries: [], runners: [] }),
    ticket: (id) =>
      id === 60
        ? {
            ticket: {
              id,
              title: payload,
            } as unknown as import('@tsugimori/plugin-sdk').DevelopTicketDetail,
          }
        : { missing: { latestId: 61 } },
    async answerQuestion(input) {
      writes.push(['answer', input]);
      return input.n === 9 ? { ok: false, error: 'notOpen' } : { ok: true };
    },
    async replyJob(input) {
      writes.push(['job', input]);
      return input.jobId === 'gone'
        ? { ok: false, error: 'offline', detail: 'runner-a' }
        : { ok: true };
    },
    async sendMessage(input) {
      writes.push(['message', input]);
      return { ok: true };
    },
  };
  return { develop, filters, writes };
}

async function fixture(overrides: Partial<AdminReader> = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'tsugimori-web-'));
  const listeners = new Set<(event: AdminEvent) => void>();
  const demo = createFixtureReader().reader;
  const chat = {
    ...ref,
    title: payload,
    allowlisted: false,
    kind: 'dm',
    platform: 'telegram',
    threadId: '66',
    lastActivity: null,
    messageCount: 1,
    pendingApprovals: 0,
    activeTasks: [],
    lastTaskStatus: null,
    latestSeq: 1,
    route: { isDefault: true },
    summary: null,
  };
  const reader: AdminReader = {
    globalMemory: async () => [
      'Agent birthday is January 22 (2026-12-02, msg 1, chat fake-main/room)',
    ],
    agents: () => [],
    workspace: () => ({ locale: 'zh-TW', timezone: 'Asia/Taipei' }),
    overview: () => ({
      ingress: {
        publications: [],
        probe: { state: 'unconfigured' },
        checks: [],
        checksAt: '2026-12-10T07:00:00.000Z',
      },
      records: { bytes: 0, maxBytes: 2147483648 },
      chats: [chat],
      totals: {
        chats: 1,
        tasksToday: 4,
        failedToday: 2,
        pendingApprovals: 0,
        silentToday: 1,
      },
      tasks: { running: 2, queued: 1 },
    }),
    task: async (id) =>
      id === 'task'
        ? {
            tickets: [{ id: 60, title: payload }],
            pruned: false,
            sender: payload,
            task: {
              ...ref,
              id,
              createdAt: 1,
              agentId: 'agent',
              model: 'resolved',
              startedAt: 2,
              finishedAt: 3,
              status: 'sent',
              tools: [],
              turn: 5,
            },
            events: [
              { kind: 'text', at: 2, seq: 1, data: { text: 'Agent reply' } },
            ],
            context: [
              { kind: 'new', title: 'Owner message', ref: '1', text: payload },
              {
                kind: 'new',
                title: 'message · owner',
                ref: '2',
                text: '[sticker]',
                message: {
                  at: 2,
                  id: 'sticker-message',
                  from: ['owner'],
                  attachments: [
                    {
                      index: 0,
                      kind: 'sticker',
                      set: '11537',
                      stickerId: '52002734',
                      keywords: [
                        'over board',
                        'Sparkle',
                        'emo',
                        'Satisfied',
                        'good',
                      ],
                    },
                  ],
                },
              },
            ],
            outcome: { kind: 'delivered' },
            output: 'Agent reply',
          }
        : demo.task(id),
    messageRaw: (requested, seq) =>
      requested.adapterId === ref.adapterId &&
      requested.chatId === ref.chatId &&
      seq === 1
        ? { payload }
        : undefined,
    pendingApprovals: () => 0,
    approvals: () => ({ approvals: [], grants: [] }),
    chat: (requested, before) =>
      requested.chatId === ref.chatId
        ? {
            chat,
            older: before === undefined ? 2 : undefined,
            taskCount: 7,
            tasks: [],
            approvals: [
              {
                ...ref,
                id: 'approval',
                action: 'exec.run',
                resource: { type: 'chat', ...ref },
                requester: 'u',
                status: 'pending',
                decidedAt: null,
                decidedBy: null,
                expiresAt: null,
                taskId: 'task',
                summary: 'Run the nightly backup',
              },
            ],
            messages: [
              {
                deleted: false,
                direction: 'inbound',
                displayName: payload,
                userId: 'u',
                recordedAt: 1,
                seq: before === undefined ? 2 : 1,
                text: payload,
              },
            ],
          }
        : undefined,
    chats: () => [chat],
    chatDetails: async (requested) =>
      requested.chatId === ref.chatId
        ? {
            allowlisted: false,
            grants: [
              {
                kind: 'egress',
                scope: 'global',
                name: 'api.github.com',
                granted: {
                  at: 5,
                  by: {
                    adapterId: 'telegram-main',
                    userId: 'owner',
                    display: payload,
                    owner: true,
                  },
                },
              },
            ],
            members: [],
            memory: { chat: [payload], global: [] },
            allowlistLog: [],
            unreadable: [],
          }
        : undefined,
    tasks: demo.tasks,
    trace: () => undefined,
    toolCall: (task, seq) =>
      task === 'task' && seq === tool.seq ? tool : undefined,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    ...overrides,
  };
  const { develop, filters, writes } = developFake();
  const { chat: chatWrites, writes: chatWriteLog } = chatFake();
  const server = new AdminServer(
    {
      reader,
      chat: chatWrites,
      develop,
      uiDirectory: directory,
      pingMs: 25,
      ingress: {
        onChange: () => () => {},
        status: () => [],
        async publish() {
          return {
            allow: ['owner', 'viewer@example.test'],
            audience: 'restricted',
            closed: new AbortController().signal,
            url: 'https://web.example.test',
            async close() {},
            identity(req) {
              const identity = req.headers['x-fixture-identity'];
              if (identity === 'trusted') return { id: 'owner', kind: 'owner' };
              if (identity === 'viewer')
                return { id: 'viewer@example.test', kind: 'email' };
            },
          };
        },
      },
    },
    {
      listen: '127.0.0.1:0',
    },
  );
  const { port } = await server.start();
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    writes,
    filters,
    chatWrites: chatWriteLog,
    directory,
    emit: (event: AdminEvent) => {
      for (const listener of listeners) listener(event);
    },
    stop: async () => {
      await server.stop();
      await rm(directory, { recursive: true, force: true });
      assert.equal(listeners.size, 0);
    },
  };
}

test('web console distinguishes owner, verified viewer and direct loopback access', () => {
  const socket = new Socket();
  Object.defineProperty(socket, 'remoteAddress', { value: '127.0.0.1' });
  const req = new IncomingMessage(socket);
  req.headers.host = 'localhost:8787';
  assert.equal(webRole(req), undefined);
  assert.equal(webRole(req, undefined, true), 'owner');
  req.headers['x-tsugimori-ingress-identity'] = 'forged';
  assert.equal(webRole(req, undefined, true), undefined);
  assert.equal(
    webRole(req, { identity: () => ({ id: 'owner', kind: 'owner' }) }),
    'owner',
  );
  assert.equal(
    webRole(req, {
      identity: () => ({ id: 'guest@example.test', kind: 'email' }),
    }),
    'viewer',
  );
});

test('gates HTML, assets, API and SSE and serves only manifest assets', async (t) => {
  const f = await fixture();
  t.after(f.stop);
  await mkdir(join(f.directory, '_nuxt'));
  await mkdir(join(f.directory, 'tasks'));
  await writeFile(
    join(f.directory, 'index.html'),
    '<!doctype html><title>Admin SPA</title>',
  );
  await writeFile(join(f.directory, '200.html'), '<title>Admin SPA</title>');
  await writeFile(
    join(f.directory, 'tasks', 'index.html'),
    '<title>Tasks</title>',
  );
  await writeFile(
    join(f.directory, 'files.json'),
    JSON.stringify([
      'index.html',
      '200.html',
      'tasks/index.html',
      '_nuxt/abcABC12.js',
      '_nuxt/ui.abcABC12.woff2',
      '_nuxt/builds/latest.json',
      'theme.js',
    ]),
  );
  await writeFile(join(f.directory, 'theme.js'), 'theme()');
  await mkdir(join(f.directory, '_nuxt', 'builds'));
  await writeFile(join(f.directory, '_nuxt', 'abcABC12.js'), 'app()');
  await writeFile(join(f.directory, '_nuxt', 'private.js'), 'not in manifest');
  await writeFile(
    join(f.directory, '_nuxt', 'ui.abcABC12.woff2'),
    'font fixture',
  );
  await writeFile(join(f.directory, '_nuxt', 'builds', 'latest.json'), '{}');

  for (const route of [
    '/',
    '/_nuxt/abcABC12.js',
    '/api/workspace',
    '/api/memory/global',
    '/api/events',
  ]) {
    for (const jwt of [undefined, 'invalid']) {
      const denied = await fetch(f.url + route, {
        headers: jwt ? { 'X-Fixture-Identity': jwt } : {},
      });
      assert.equal(denied.status, 403);
      assert.notEqual(denied.headers.get('content-type'), 'text/event-stream');
      await denied.text();
    }
  }
  // Read-only viewers (listed Access service tokens) can load the console.
  const viewer = await fetch(f.url + '/api/workspace', {
    headers: { 'X-Fixture-Identity': 'viewer' },
  });
  assert.equal(viewer.status, 200);
  await viewer.text();
  const memory = await fetch(f.url + '/api/memory/global', {
    headers: { 'X-Fixture-Identity': 'viewer' },
  });
  assert.equal(memory.status, 200);
  assert.deepEqual(await memory.json(), {
    entries: [
      'Agent birthday is January 22 (2026-12-02, msg 1, chat fake-main/room)',
    ],
  });
  for (const route of [
    '/',
    '/chat/telegram-main/room/66',
    '/unknown',
    // Chat IDs are percent-encoded and may end in what looks like an
    // extension; a reload must still reach the page, not a missing file.
    '/chats/teams-personal-069193/19%3Aa925e2553a3f4452867af3183994cbff%40thread.v2',
    '/chats/line-main/Cabc.def',
    '/chats/telegram-main/-100123_45',
  ]) {
    const response = await fetch(f.url + route, { headers });
    assert.equal(response.status, 200);
    assert.match(await response.text(), /Admin SPA/);
    assert.equal(
      response.headers.get('content-security-policy'),
      "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    );
  }
  assert.match(
    await (await fetch(f.url + '/tasks', { headers })).text(),
    /Tasks/,
  );
  const font = await fetch(f.url + '/_nuxt/ui.abcABC12.woff2', { headers });
  assert.equal(font.headers.get('content-type'), 'font/woff2');
  const metadata = await fetch(f.url + '/_nuxt/builds/latest.json', {
    headers,
  });
  assert.match(metadata.headers.get('content-type') ?? '', /application\/json/);
  assert.equal(metadata.headers.get('cache-control'), 'no-store');
  const theme = await fetch(f.url + '/theme.js', { headers });
  assert.equal(await theme.text(), 'theme()');
  assert.match(theme.headers.get('content-type') ?? '', /text\/javascript/);
  const asset = await fetch(f.url + '/_nuxt/abcABC12.js', { headers });
  assert.equal(await asset.text(), 'app()');
  assert.equal(
    asset.headers.get('cache-control'),
    'public, max-age=31536000, immutable',
  );
  for (const path of [
    '/_nuxt/missing.js',
    '/_nuxt/private.js',
    '/_nuxt/app-456.css',
    '/_nuxt/../index.html',
    '/_nuxt/%2e%2e/index.html',
    '/_nuxt/..%2findex.html',
  ]) {
    const status = await new Promise<number | undefined>((resolve, reject) => {
      get({ host: '127.0.0.1', port: f.port, path, headers }, (response) => {
        response.resume();
        resolve(response.statusCode);
      }).on('error', reject);
    });
    assert.equal(status, 404, path);
  }
  assert.equal((await fetch(f.url, { headers, method: 'POST' })).status, 405);
});

test('error pages still render when the workspace locale cannot be read', async (t) => {
  const f = await fixture({
    workspace: () => {
      throw new Error('config unavailable');
    },
  });
  t.after(f.stop);
  const page = await fetch(f.url + '/', { headers });
  assert.equal(page.status, 500);
  assert.match(await page.text(), /An internal server error occurred\./);
});

test('offers the APIs before the UI is built', async (t) => {
  const f = await fixture();
  t.after(f.stop);
  const index = await fetch(f.url + '/develop', { headers });
  assert.equal(index.status, 503);
  assert.match(
    await index.text(),
    /<html lang="zh-TW"><title>無法使用管理介面<\/title><p>管理介面尚未建置。/,
  );
  const conversation = await fetch(
    f.url + '/api/chat?adapter=telegram-main&id=room',
    { headers },
  );
  assert.equal(conversation.headers.get('cache-control'), 'no-store');
  assert.equal(
    conversation.headers.get('content-type'),
    'application/json; charset=utf-8',
  );
  assert.equal((await conversation.json()).messages[0].text, payload);
  const result = await fetch(f.url + '/api/tool-call?task=task&seq=11', {
    headers,
  });
  assert.deepEqual(await result.json(), tool);
  assert.equal(
    (await fetch(f.url + '/api/tool-call?task=missing&seq=11', { headers }))
      .status,
    404,
  );
  const taskUrl = f.url + '/api/task?id=task';
  const rawUrl =
    f.url + '/api/message-raw?adapter=telegram-main&chat=room&seq=1';
  for (const url of [taskUrl, rawUrl])
    assert.equal((await fetch(url)).status, 403);
  const execution = await (await fetch(taskUrl, { headers })).json();
  assert.equal(execution.task.model, 'resolved');
  assert.equal(execution.context[0].text, payload);
  assert.equal(execution.context[1].text, '[sticker]');
  assert.deepEqual(execution.context[1].message.attachments[0].keywords, [
    'over board',
    'Sparkle',
    'emo',
    'Satisfied',
    'good',
  ]);
  assert.equal(execution.events[0].data.text, execution.output);
  const completed = await (
    await fetch(f.url + '/api/task?id=fixture-completed', { headers })
  ).json();
  assert.equal(completed.task.cachedInputTokens, 36_150);
  assert.equal(completed.task.cacheWriteTokens, 400);
  assert.equal(completed.task.agentRuns[0].prompt.instructionsChanged, true);
  assert.deepEqual(await (await fetch(rawUrl, { headers })).json(), {
    payload,
  });
  assert.equal(
    (await fetch(rawUrl.replace('seq=1', 'seq=no'), { headers })).status,
    400,
  );
  assert.equal(
    (await fetch(rawUrl.replace('chat=room', 'chat=wrong'), { headers }))
      .status,
    404,
  );
  // Old console routes have no redirects; the new console shows its not-found page.
  for (const path of ['/trace?task=task', '/agents', '/approvals'])
    assert.equal(
      (await fetch(f.url + path, { headers, redirect: 'manual' })).status,
      503,
    );
});

async function open(url: string, last?: string) {
  const response = await fetch(url + '/api/events', {
    headers: {
      ...headers,
      ...(last === undefined ? {} : { 'Last-Event-ID': last }),
    },
  });
  assert.equal(response.headers.get('content-type'), 'text/event-stream');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('x-accel-buffering'), 'no');
  assert.equal(response.headers.get('content-encoding'), null);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  return {
    cancel: () => reader.cancel(),
    async until(pattern: RegExp) {
      let match: RegExpMatchArray | null;
      while (!(match = buffer.match(pattern))) {
        const { value, done } = await reader.read();
        if (done) assert.fail(`Stream ended waiting for ${pattern}: ${buffer}`);
        buffer += decoder.decode(value, { stream: true });
      }
      buffer = buffer.slice(match.index! + match[0].length);
      return match;
    },
    async end() {
      while (!(await reader.read()).done) {
        /* drain buffered frames */
      }
    },
  };
}

test(
  'SSE flushes, pings, replays, resets after gaps, and closes on reload',
  { timeout: 5000 },
  async (t) => {
    const f = await fixture();
    t.after(f.stop);
    const first = await open(f.url);
    const [, initial] = await first.until(
      /id: (\d+)\nevent: ready\ndata: {}\n\n/,
    );
    await first.until(/: ping\n\n/);
    f.emit({ kind: 'message', ...ref, seq: 1, direction: 'inbound' });
    const [, message] = await first.until(
      /id: (\d+)\nevent: message\ndata: [^\n]+\n\n/,
    );
    assert.ok(Number(message) > Number(initial));
    await first.cancel();
    f.emit({
      kind: 'task',
      ...ref,
      id: 'x',
      status: 'running',
      agentId: 'a',
      model: 'm',
      startedAt: 1,
      endedAt: null,
    });
    f.emit({
      kind: 'tool',
      taskId: 'x',
      seq: 11,
      name: 'fixture.call',
      status: 'ok',
      startedAt: 1,
      endedAt: 2,
    });
    f.emit({ kind: 'approval', ...ref, id: 'pending', status: 'pending' });
    f.emit({ kind: 'summary', ...ref, throughSeq: 1 });
    const resumed = await open(f.url, message);
    await resumed.until(/event: task\n/);
    await resumed.until(
      /event: tool\ndata: {"taskId":"x","seq":11,"name":"fixture.call","status":"ok","startedAt":1,"endedAt":2}\n/,
    );
    await resumed.until(/event: approval\n/);
    await resumed.until(/event: summary\n/);
    await resumed.cancel();
    for (let i = 0; i < 496; i++) {
      f.emit({
        kind: 'tool',
        taskId: 'x',
        seq: i + 12,
        name: 'a'.repeat(256),
        status: 'ok',
        startedAt: 1,
        endedAt: 2,
      });
    }
    const full = await open(f.url, message);
    await full.until(/"seq":507,/);
    await full.cancel();
    for (let i = 0; i < 501; i++)
      f.emit({ kind: 'message', ...ref, seq: i + 2, direction: 'inbound' });
    const stale = await open(f.url, message);
    await stale.until(/event: reset\ndata: {}\n\n/);
    f.emit({ kind: 'reload' });
    await stale.until(/event: reset\ndata: {}\n\n/);
    await stale.end();
  },
);

test(
  'SSE evicts the oldest of nine streams and closes all when stopped',
  { timeout: 5000 },
  async (t) => {
    const f = await fixture();
    t.after(f.stop);
    const streams = [];
    for (let i = 0; i < 9; i++) streams.push(await open(f.url));
    await streams[0]!.end();
    f.emit({ kind: 'chat', ...ref });
    await Promise.all(
      streams.slice(1).map((stream) => stream.until(/event: chat\n/)),
    );
    await f.stop();
    await Promise.all(streams.slice(1).map((stream) => stream.end()));
  },
);

test('task list authenticates viewers, validates filters, and returns opaque cursors', async (t) => {
  const f = await fixture();
  t.after(f.stop);
  const url = f.url + '/api/tasks';
  assert.equal((await fetch(url)).status, 403);
  const viewer = { 'X-Fixture-Identity': 'viewer' };
  const first = await fetch(url + '?limit=1', { headers: viewer });
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('cache-control'), 'no-store');
  const page = await first.json();
  assert.equal(page.tasks.length, 1);
  assert.match(page.nextCursor, /^[\w-]+$/);
  const next = await fetch(
    url + '?' + new URLSearchParams({ limit: '1', cursor: page.nextCursor }),
    { headers },
  );
  assert.equal(next.status, 200);
  const nextPage = await next.json();
  assert.equal(nextPage.tasks.length, 1);
  assert.notEqual(nextPage.tasks[0].id, page.tasks[0].id);
  assert.ok(nextPage.tasks[0].createdAt <= page.tasks[0].createdAt);

  const filtered = await fetch(
    url +
      '?' +
      new URLSearchParams({
        status: 'completed',
        platform: 'telegram',
        chat: JSON.stringify(['telegram', '-1000000000123']),
        agent: 'claude-sdk',
        since: new Date(page.tasks[0].createdAt - 10 * 60_000).toISOString(),
        before: new Date(page.tasks[0].createdAt).toISOString(),
        q: '健康檢查',
      }),
    { headers },
  );
  assert.equal(filtered.status, 200);
  const matches = await filtered.json();
  assert.deepEqual(
    matches.tasks.map((row: { id: string }) => row.id),
    ['fixture-completed'],
  );
  assert.equal(matches.tasks[0].cachedInputTokens, 36_150);
  assert.equal(matches.tasks[0].cacheWriteTokens, 400);
  assert.equal(matches.nextCursor, null);

  for (const query of [
    'limit=101',
    'limit=0',
    'limit=1.5',
    'status=bad',
    'sort=unknown',
    'sort=',
    'chat=room',
    'cursor=invalid',
    'before=yesterday',
    'since=2026-02-30',
    'since=2026-11-28&before=2026-11-27',
  ]) {
    const result = await fetch(url + '?' + query, { headers });
    assert.equal(result.status, 400, query);
    assert.deepEqual(await result.json(), { error: 'invalidTaskFilter' });
  }
  assert.equal(
    (await fetch(url, { method: 'POST', headers: viewer })).status,
    405,
  );
});

test('task list follows cursors in each sort order', async (t) => {
  const f = await fixture();
  t.after(f.stop);
  const url = f.url + '/api/tasks?';
  const newest = [
    'fixture-queued',
    'fixture-running',
    'fixture-completed',
    'fixture-silent',
    'fixture-failed',
    'fixture-task-1',
    'fixture-task-2',
    'fixture-task-3',
    'fixture-task-4',
    'fixture-sticker',
    'fixture-memory',
    'fixture-pruned',
  ];
  const orders = {
    newest,
    oldest: [...newest].reverse(),
    // Longest first, ties newest first, unfinished tasks last.
    duration: [
      'fixture-memory',
      'fixture-completed',
      'fixture-pruned',
      'fixture-failed',
      'fixture-task-1',
      'fixture-task-2',
      'fixture-task-3',
      'fixture-task-4',
      'fixture-sticker',
      'fixture-silent',
      'fixture-queued',
      'fixture-running',
    ],
  };
  for (const [sort, expected] of Object.entries(orders)) {
    const params = new URLSearchParams({ limit: '1', sort });
    for (const [index, id] of expected.entries()) {
      const response = await fetch(url + params, { headers });
      assert.equal(response.status, 200);
      const { tasks, nextCursor } = await response.json();
      assert.deepEqual(
        tasks.map((row: { id: string }) => row.id),
        [id],
        sort,
      );
      if (index === expected.length - 1) assert.equal(nextCursor, null);
      else {
        assert.equal(typeof nextCursor, 'string');
        params.set('cursor', nextCursor);
        if (index === 0) {
          const other = new URLSearchParams(params);
          other.set('sort', sort === 'newest' ? 'oldest' : 'newest');
          assert.equal((await fetch(url + other, { headers })).status, 400);
        }
      }
    }
  }
});

test('a failed request passes its error to logError', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'tsugimori-web-'));
  const failure = new Error('database is locked');
  const logged: unknown[] = [];
  const server = new AdminServer(
    {
      reader: {
        ...createFixtureReader().reader,
        chats: () => {
          throw failure;
        },
      },
      uiDirectory: directory,
      logError: (error) => logged.push(error),
    },
    { listen: '127.0.0.1:0', allowLocalWithoutAccess: true },
  );
  const { port } = await server.start();
  t.after(async () => {
    await server.stop();
    await rm(directory, { recursive: true, force: true });
  });
  const status = await new Promise<number | undefined>((resolve, reject) =>
    get(`http://127.0.0.1:${port}/api/chats`, (response) => {
      response.resume();
      resolve(response.statusCode);
    }).on('error', reject),
  );
  assert.equal(status, 500);
  assert.deepEqual(logged, [failure]);
});

const viewerHeaders = { 'X-Fixture-Identity': 'viewer' };

test('the console root redirects to the overview and every page gets the console', async (t) => {
  const f = await fixture();
  t.after(f.stop);
  await writeFile(join(f.directory, '200.html'), '<title>Admin SPA</title>');
  await writeFile(
    join(f.directory, 'files.json'),
    JSON.stringify(['200.html']),
  );
  const root = await fetch(f.url + '/', { headers, redirect: 'manual' });
  assert.equal(root.status, 302);
  assert.equal(root.headers.get('location'), '/overview');
  for (const path of [
    '/overview',
    '/develop',
    '/develop/60',
    '/tasks',
    '/task/task',
    '/chat/telegram-main/room',
    '/ops',
  ]) {
    const page = await fetch(f.url + path, { headers: viewerHeaders });
    assert.equal(page.status, 200, path);
    assert.match(await page.text(), /Admin SPA/);
  }
});

test('owners and viewers read the development APIs and the requester role', async (t) => {
  const f = await fixture();
  t.after(f.stop);
  for (const [who, role] of [
    [headers, 'owner'],
    [viewerHeaders, 'viewer'],
  ] as const) {
    const workspace = await (
      await fetch(f.url + '/api/workspace', { headers: who })
    ).json();
    assert.equal(workspace.role, role);
    assert.equal(workspace.timezone, 'Asia/Taipei');
    for (const path of [
      '/api/develop',
      '/api/develop/activity',
      '/api/runners',
    ])
      assert.equal((await fetch(f.url + path, { headers: who })).status, 200);
    const ticket = await fetch(f.url + '/api/develop/ticket?id=60', {
      headers: who,
    });
    assert.equal((await ticket.json()).ticket.title, payload);
  }
  const missing = await fetch(f.url + '/api/develop/ticket?id=7', { headers });
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), {
    error: 'notFound',
    missing: { latestId: 61 },
  });
  assert.equal(
    (await fetch(f.url + '/api/develop/ticket?id=x', { headers })).status,
    404,
  );
  assert.equal((await fetch(f.url + '/api/develop')).status, 403);
});

test('viewers read the overview, task list, task detail and chat page with their new fields', async (t) => {
  const f = await fixture();
  t.after(f.stop);
  for (const who of [headers, viewerHeaders]) {
    const overview = await (
      await fetch(f.url + '/api/overview', { headers: who })
    ).json();
    assert.deepEqual(overview.tasks, { running: 2, queued: 1 });
    assert.equal(overview.totals.silentToday, 1);
    assert.equal(overview.ingress.checksAt, '2026-12-10T07:00:00.000Z');
    const detail = await (
      await fetch(f.url + '/api/task?id=task', { headers: who })
    ).json();
    assert.deepEqual(detail.tickets, [{ id: 60, title: payload }]);
    assert.equal(detail.pruned, false);
    assert.equal(detail.sender, payload);
    assert.equal(detail.task.turn, 5);
    const list = await fetch(f.url + '/api/tasks?limit=25', { headers: who });
    assert.equal(list.status, 200);
    const { tasks } = (await list.json()) as {
      tasks: { errorCode: string | null; sender: string | null }[];
    };
    assert.ok(tasks.some(({ errorCode }) => errorCode));
    assert.ok(tasks.some(({ sender }) => sender));
    const conversation = await (
      await fetch(f.url + '/api/chat?adapter=telegram-main&id=room', {
        headers: who,
      })
    ).json();
    assert.equal(conversation.taskCount, 7);
    assert.equal(conversation.approvals[0].summary, 'Run the nightly backup');
  }
});

function post(
  url: string,
  body: unknown,
  who: Record<string, string> = headers,
  type = 'application/json',
) {
  return fetch(url, {
    method: 'POST',
    headers: { ...who, 'Content-Type': type },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

test('the owner writes from the development pages with JSON', async (t) => {
  const f = await fixture();
  t.after(f.stop);
  const answer = await post(f.url + '/api/develop/answer', {
    ticketId: 60,
    n: 2,
    action: 'change',
    text: 'Use B',
  });
  assert.equal(answer.status, 200);
  assert.deepEqual(await answer.json(), { ok: true });
  const accept = await post(f.url + '/api/develop/answer', {
    ticketId: 60,
    n: 1,
    action: 'accept',
    text: 'ignored',
  });
  assert.equal(accept.status, 200);
  const option = await post(f.url + '/api/develop/answer', {
    ticketId: 60,
    n: 3,
    action: 'option',
    option: 'b',
    text: 'ignored',
  });
  assert.equal(option.status, 200);
  const job = await post(f.url + '/api/develop/job-reply', {
    jobId: 'job-1',
    text: 'Option A',
  });
  assert.equal(job.status, 200);
  const message = await post(f.url + '/api/develop/message', {
    ticketId: 60,
    text: 'Keep going',
  });
  assert.equal(message.status, 200);
  assert.deepEqual(f.writes, [
    ['answer', { ticketId: 60, n: 2, action: 'change', text: 'Use B' }],
    ['answer', { ticketId: 60, n: 1, action: 'accept' }],
    ['answer', { ticketId: 60, n: 3, action: 'option', option: 'b' }],
    ['job', { jobId: 'job-1', text: 'Option A' }],
    ['message', { ticketId: 60, text: 'Keep going' }],
  ]);
  const closed = await post(f.url + '/api/develop/answer', {
    ticketId: 60,
    n: 9,
    action: 'accept',
  });
  assert.equal(closed.status, 409);
  assert.deepEqual(await closed.json(), { error: 'notOpen' });
  const offline = await post(f.url + '/api/develop/job-reply', {
    jobId: 'gone',
    text: 'x',
  });
  assert.equal(offline.status, 503);
  assert.deepEqual(await offline.json(), {
    error: 'offline',
    detail: 'runner-a',
  });
});

test('viewers cannot write, and writes take only JSON', async (t) => {
  const f = await fixture();
  t.after(f.stop);
  const body = {
    ticketId: 60,
    n: 1,
    action: 'option',
    option: 'a',
    text: 'hello',
  };
  for (const path of [
    '/api/develop/answer',
    '/api/develop/job-reply',
    '/api/develop/message',
  ]) {
    const viewer = await post(f.url + path, body, viewerHeaders);
    assert.equal(viewer.status, 403, path);
    assert.deepEqual(await viewer.json(), { error: 'forbidden' });
    const anonymous = await post(f.url + path, body, {});
    assert.equal(anonymous.status, 403, path);
    const form = await post(
      f.url + path,
      'ticketId=60&text=hello',
      headers,
      'application/x-www-form-urlencoded',
    );
    assert.equal(form.status, 415, path);
    const text = await post(f.url + path, 'hello', headers, 'text/plain');
    assert.equal(text.status, 415, path);
    const broken = await post(f.url + path, '{"ticketId":', headers);
    assert.equal(broken.status, 400, path);
    const list = await post(f.url + path, '[]', headers);
    assert.equal(list.status, 400, path);
    const read = await fetch(f.url + path, { headers });
    assert.equal(read.status, 405, path);
    assert.equal(read.headers.get('allow'), 'POST');
  }
  for (const invalid of [
    { ticketId: 60, n: 1, action: 'change' },
    { ticketId: 60, n: 1, action: 'reject' },
    { ticketId: 60, n: 1, action: 'option' },
    { ticketId: 60, n: 1, action: 'option', option: ' ' },
    { ticketId: '60', n: 1, action: 'accept' },
  ])
    assert.equal(
      (await post(f.url + '/api/develop/answer', invalid)).status,
      400,
    );
  assert.equal(
    (await post(f.url + '/api/develop/message', { ticketId: 60, text: ' ' }))
      .status,
    400,
  );
  const large = await post(f.url + '/api/develop/message', {
    ticketId: 60,
    text: 'x'.repeat(70_000),
  });
  assert.equal(large.status, 413);
  assert.deepEqual(f.writes, []);
});

test('every route other than the development writes stays GET only', async (t) => {
  const f = await fixture();
  t.after(f.stop);
  for (const path of [
    '/api/workspace',
    '/api/develop',
    '/api/develop/ticket?id=60',
    '/api/tasks',
    '/api/task?id=task',
    '/api/chat?adapter=telegram-main&id=room',
    '/develop',
  ]) {
    const response = await post(f.url + path, {});
    assert.equal(response.status, 405, path);
    assert.equal(response.headers.get('allow'), 'GET');
  }
});

test('owners and viewers read the job and runner APIs; the job list validates its filters', async (t) => {
  const f = await fixture();
  t.after(f.stop);
  for (const who of [headers, viewerHeaders]) {
    const list = await fetch(f.url + '/api/jobs', { headers: who });
    assert.equal(list.status, 200);
    assert.deepEqual((await list.json()).options.unticketed, 0);
    const job = await fetch(f.url + '/api/job?id=job-1', { headers: who });
    assert.equal(job.status, 200);
    assert.equal((await job.json()).job.label, payload);
    const runners = await fetch(f.url + '/api/runner-jobs', { headers: who });
    assert.deepEqual(await runners.json(), { revision: 'abc', runners: [] });
    const runner = (
      await (await fetch(f.url + '/api/runners', { headers: who })).json()
    )[0];
    assert.deepEqual(
      [runner.backend, runner.claude, runner.tools, runner.waitingQuota],
      [
        'podman',
        {
          login: 'ok',
          account: null,
          cliVersion: '2.1.354',
          cliTarget: '2.1.354',
          cliError: null,
        },
        [{ name: 'gh', loggedIn: true }],
        0,
      ],
    );
  }
  const missing = await fetch(f.url + '/api/job?id=gone', { headers });
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { error: 'notFound' });
  assert.equal((await fetch(f.url + '/api/job', { headers })).status, 404);
  const filtered = await fetch(
    f.url +
      '/api/jobs?status=failures&runner=runner-a&ticket=60&project=gateway&q=api&range=1d',
    { headers },
  );
  assert.equal(filtered.status, 200);
  assert.equal(
    (await fetch(f.url + '/api/jobs?ticket=none&range=all', { headers }))
      .status,
    200,
  );
  assert.deepEqual(f.filters, [
    { range: '7d' },
    { range: '7d' },
    {
      range: '1d',
      status: 'failures',
      runner: 'runner-a',
      project: 'gateway',
      q: 'api',
      ticket: 60,
    },
    { range: 'all', ticket: 'none' },
  ]);
  for (const query of [
    'status=sleeping',
    'range=2d',
    'ticket=0',
    'ticket=abc',
    'q=' + 'x'.repeat(201),
    'other=1',
    'status=done&status=failed',
  ]) {
    const bad = await fetch(f.url + '/api/jobs?' + query, { headers });
    assert.equal(bad.status, 400, query);
    assert.deepEqual(await bad.json(), { error: 'invalidJobFilter' });
  }
  assert.equal(f.filters.length, 4);
  for (const path of ['/api/jobs', '/api/job?id=job-1', '/api/runner-jobs']) {
    assert.equal((await fetch(f.url + path)).status, 403, path);
    const write = await post(f.url + path, {});
    assert.equal(write.status, 405, path);
    assert.equal(write.headers.get('allow'), 'GET');
  }
});

test('owners and viewers read chat details, which stay GET only', async (t) => {
  const f = await fixture();
  t.after(f.stop);
  for (const identity of ['trusted', 'viewer']) {
    const response = await fetch(
      f.url + '/api/chat/details?adapter=telegram-main&id=room',
      { headers: { 'X-Fixture-Identity': identity } },
    );
    assert.equal(response.status, 200);
    const details = await response.json();
    assert.equal(details.allowlisted, false);
    assert.equal(details.grants[0].granted.by.display, payload);
    assert.deepEqual(details.memory.chat, [payload]);
  }
  const missing = await fetch(
    f.url + '/api/chat/details?adapter=telegram-main&id=other',
    { headers },
  );
  assert.equal(missing.status, 404);
  await missing.text();
  const invalid = await fetch(f.url + '/api/chat/details?adapter=x', {
    headers,
  });
  assert.equal(invalid.status, 400);
  assert.deepEqual(await invalid.json(), { error: 'invalidChat' });
  const denied = await fetch(
    f.url + '/api/chat/details?adapter=telegram-main&id=room',
  );
  assert.equal(denied.status, 403);
  await denied.text();
  const post = await fetch(
    f.url + '/api/chat/details?adapter=telegram-main&id=room',
    { headers, method: 'POST' },
  );
  assert.equal(post.status, 405);
  await post.text();
});

test('the fixture chats cover every chat page state', async () => {
  const { reader } = createFixtureReader();
  const chats = reader.chats();
  const family = chats.find(({ title }) => title === '家庭群組')!;
  const conversation = reader.chat(family)!;
  assert.ok(conversation.approvals?.[0]?.expiresAt);
  assert.ok(conversation.approvals?.[0]?.args);
  assert.ok(conversation.schedules?.some(({ status }) => status === 'failed'));
  assert.deepEqual(
    new Set(conversation.recentApprovals?.map(({ status }) => status)),
    new Set(['approved', 'denied', 'expired', 'cancelled']),
  );
  assert.deepEqual(
    new Set(conversation.recentApprovals?.map(({ decidedVia }) => decidedVia)),
    new Set(['console', 'chat', null]),
  );
  const details = await reader.chatDetails(family);
  assert.ok(details?.grants.some(({ scope }) => scope === 'global'));
  assert.ok(details?.members.some(({ memory }) => memory.length));
  assert.equal(
    await createFixtureReader(true).reader.chatDetails(family),
    undefined,
  );
});

test('the plain chat history is server-rendered, escaped and paged', async (t) => {
  const f = await fixture();
  t.after(f.stop);
  await writeFile(
    join(f.directory, 'index.html'),
    '<html><head><script src="/theme.js"></script><link rel="stylesheet" href="/_nuxt/a.css"></head><body></body></html>',
  );
  await writeFile(
    join(f.directory, 'files.json'),
    JSON.stringify(['index.html']),
  );
  for (const identity of ['trusted', 'viewer']) {
    const page = await fetch(f.url + '/chats/telegram-main/room?view=history', {
      headers: { 'X-Fixture-Identity': identity },
    });
    assert.equal(page.status, 200);
    const text = await page.text();
    assert.match(text, /&lt;script&gt;alert\(1\)/);
    assert.doesNotMatch(text, /<script>alert/);
    assert.match(text, /<link rel="stylesheet" href="\/_nuxt\/a.css">/);
    assert.match(text, /view=history&amp;before=2#newest/);
    assert.match(text, /純文字紀錄/);
  }
  const older = await fetch(
    f.url + '/chats/telegram-main/room?view=history&before=2',
    { headers },
  );
  assert.match(await older.text(), /已到最早的訊息/);
  for (const [path, status] of [
    ['/chats/telegram-main/room?view=history&before=x', 400],
    ['/chats/telegram-main/missing?view=history', 404],
  ] as const) {
    const response = await fetch(f.url + path, { headers });
    assert.equal(response.status, status, path);
    await response.text();
  }
});

test('the plain chat history decodes chat IDs that look like file names', async (t) => {
  const requested: unknown[] = [];
  const f = await fixture({
    chat: (ref) => {
      requested.push(ref);
      return undefined;
    },
  });
  t.after(f.stop);
  await writeFile(join(f.directory, 'index.html'), '<html></html>');
  await writeFile(
    join(f.directory, 'files.json'),
    JSON.stringify(['index.html']),
  );
  const response = await fetch(
    f.url +
      '/chats/teams-personal-069193/19%3Aa925e2553a3f4452867af3183994cbff%40thread.v2?view=history',
    { headers },
  );
  assert.equal(response.status, 404);
  assert.match(await response.text(), /找不到聊天室/);
  assert.deepEqual(requested, [
    {
      adapterId: 'teams-personal-069193',
      chatId: '19:a925e2553a3f4452867af3183994cbff@thread.v2',
    },
  ]);
});

const chatBody = { adapter: 'telegram-main', chat: 'room' };
const chatWrites: [string, Record<string, unknown>][] = [
  ['/api/chat/approval', { id: 'a1', decision: 'approve' }],
  ['/api/chat/schedule', { id: 's1', action: 'pause' }],
  [
    '/api/chat/grant',
    { ...chatBody, kind: 'egress', scope: 'global', name: 'a.example' },
  ],
  ['/api/chat/allowlist', { ...chatBody, allowlisted: true }],
  ['/api/chat/retrigger', { ...chatBody, seq: 3 }],
  ['/api/chat/command', { ...chatBody, userId: 'u1', text: 'hello' }],
];

test('the owner writes from the chat page with JSON', async (t) => {
  const f = await fixture();
  t.after(f.stop);
  for (const [path, body] of chatWrites) {
    const response = await post(f.url + path, body);
    assert.equal(response.status, 200, path);
    assert.equal((await response.json()).ok, true, path);
  }
  assert.deepEqual(f.chatWrites, [
    ['approval', { id: 'a1', decision: 'approve' }],
    ['schedule', { id: 's1', action: 'pause' }],
    [
      'grant',
      {
        ...ref,
        kind: 'egress',
        scope: 'global',
        name: 'a.example',
      },
    ],
    ['allowlist', { ...ref, allowlisted: true }],
    ['retrigger', { ...ref, seq: 3 }],
    ['command', { ...ref, userId: 'u1', text: 'hello' }],
  ]);
  const retriggered = await post(f.url + '/api/chat/retrigger', {
    ...chatBody,
    seq: 3,
  });
  assert.deepEqual(await retriggered.json(), {
    ok: true,
    at: 9,
    taskId: 'task',
  });
  const operator = await post(f.url + '/api/chat/grant', {
    ...chatBody,
    kind: 'operator',
    scope: 'chat',
    name: 'u1',
    personAdapterId: 'telegram-main',
  });
  assert.deepEqual(await operator.json(), { ok: true, paused: 2 });
});

test('chat page writes report not found and conflicts', async (t) => {
  const f = await fixture();
  t.after(f.stop);
  const missing = await post(f.url + '/api/chat/approval', {
    id: 'missing',
    decision: 'deny',
  });
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { error: 'notFound' });
  const decided = await post(f.url + '/api/chat/approval', {
    id: 'decided',
    decision: 'approve',
  });
  assert.equal(decided.status, 409);
  assert.deepEqual(await decided.json(), { error: 'approvalDecided' });
  const closed = await post(f.url + '/api/chat/schedule', {
    id: 'closed',
    action: 'cancel',
  });
  assert.equal(closed.status, 409);
  assert.deepEqual(await closed.json(), {
    error: 'scheduleClosed',
    detail: 'Schedule is already closed',
  });
  const again = await post(f.url + '/api/chat/retrigger', {
    ...chatBody,
    seq: 7,
  });
  assert.equal(again.status, 409);
  assert.deepEqual(await again.json(), { error: 'retriggered', at: 5 });
  const noChat = await post(f.url + '/api/chat/allowlist', {
    adapter: 'telegram-main',
    chat: 'missing',
    allowlisted: false,
  });
  assert.equal(noChat.status, 404);
});

test('viewers cannot write from the chat page, and its writes take only valid JSON', async (t) => {
  const f = await fixture();
  t.after(f.stop);
  for (const [path, body] of chatWrites) {
    const viewer = await post(f.url + path, body, viewerHeaders);
    assert.equal(viewer.status, 403, path);
    assert.deepEqual(await viewer.json(), { error: 'forbidden' });
    const anonymous = await post(f.url + path, body, {});
    assert.equal(anonymous.status, 403, path);
    const form = await post(f.url + path, 'id=a1', headers, 'text/plain');
    assert.equal(form.status, 415, path);
    const read = await fetch(f.url + path, { headers });
    assert.equal(read.status, 405, path);
    assert.equal(read.headers.get('allow'), 'POST');
  }
  for (const [path, body] of [
    ['/api/chat/approval', { id: 'a1', decision: 'maybe' }],
    ['/api/chat/schedule', { id: 's1', action: 'delete' }],
    [
      '/api/chat/grant',
      { ...chatBody, kind: 'package', scope: 'chat', name: 'x' },
    ],
    [
      '/api/chat/grant',
      { ...chatBody, kind: 'egress', scope: 'all', name: 'x' },
    ],
    ['/api/chat/allowlist', { ...chatBody, allowlisted: 'yes' }],
    ['/api/chat/retrigger', { ...chatBody, seq: 0 }],
    ['/api/chat/command', { ...chatBody, userId: 'u1', text: ' ' }],
    [
      '/api/chat/command',
      { adapter: 'telegram-main', userId: 'u1', text: 'x' },
    ],
  ] as const) {
    const response = await post(f.url + path, body);
    assert.equal(response.status, 400, path);
  }
  const large = await post(f.url + '/api/chat/command', {
    ...chatBody,
    userId: 'u1',
    text: 'x'.repeat(70_000),
  });
  assert.equal(large.status, 413);
  assert.deepEqual(f.chatWrites, []);
});
