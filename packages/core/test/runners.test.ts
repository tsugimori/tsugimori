import type { Config } from '@tsugimori/config';
import type { DeliveryMode, JobRecord } from '@tsugimori/plugin-sdk';

import { plainSetupText } from '@tsugimori/plugin-sdk';
import { workAdapterId } from '@tsugimori/storage';
import { SqliteStore } from '@tsugimori/storage-sqlite';
import { Tracer } from '@tsugimori/trace';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { WebSocket } from 'ws';

import type { OwnerButton } from '../src/runner-gh.ts';
import type {
  GatewayMessage,
  RunnerCapabilities,
  RunnerDispatch,
  RunnerJobActivity,
  RunnerMessage,
} from '../src/runner-protocol.ts';
import type { RunnerLimits, RunnerNotices } from '../src/runners.ts';

// The runner's own outbox numbers the events, as on a real runner.
import { Outbox } from '../../runner/src/outbox.ts';
import {
  jobProgressRequest,
  jobQuestion,
  Jobs,
  jobWakeText,
  shortJobId,
  stoppedSubagents,
  undeliveredSupplements,
} from '../src/jobs.ts';
import { projectForRemote, resolveDelivery } from '../src/projects.ts';
import { RunnerGh } from '../src/runner-gh.ts';
import {
  runnerClaudeCliProtocol,
  runnerCloseCodes,
  runnerGhProtocol,
  runnerProtocol,
  runnerSupplementProtocol,
} from '../src/runner-protocol.ts';
import { RunnerRelay } from '../src/runner-relay.ts';
import { runnerTools } from '../src/runner-tools.ts';
import { hashRunnerSecret, RunnerHub } from '../src/runners.ts';
import { systemMessages } from '../src/system-messages.ts';
import { WebhookListener } from '../src/webhook-listener.ts';

const chat = { adapterId: 'fake-main', chatId: 'room' };

async function freePort() {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

export const capabilities: RunnerCapabilities = {
  os: 'linux',
  arch: 'x64',
  hostname: 'box',
  backend: 'podman',
  backendErrors: [],
  agents: [{ kind: 'claude', login: 'ok', version: '2.0.0' }],
  maxJobs: 2,
  git: { name: 'Runner', email: 'runner@example.com' },
  sshPublicKey: 'ssh-ed25519 AAAA tsugimori-runner-box',
  proxy: { https: false },
  tools: ['gh'],
  loggedInTools: ['gh'],
};

export async function hubFixture(
  t: TestContext,
  {
    claudeCli,
    deliveryNote,
    ghToken,
    limits,
    notices: extraNotices,
    now,
    revision = 'sha-1',
  }: {
    claudeCli?: () => string | undefined;
    deliveryNote?: ConstructorParameters<typeof RunnerHub>[0]['deliveryNote'];
    ghToken?: ConstructorParameters<typeof RunnerHub>[0]['ghToken'];
    limits?: Partial<RunnerLimits>;
    notices?: Partial<RunnerNotices>;
    now?: () => number;
    revision?: string;
  } = {},
) {
  const store = new SqliteStore(':memory:');
  const trace = new Tracer(store, { ringSize: 1000 });
  const woken: {
    instructions: string;
    job: JobRecord;
    messageId: string;
    text: string;
  }[] = [];
  const notices: { kind: string; value: unknown }[] = [];
  const progress: { job: JobRecord; text?: string }[] = [];
  const shownActivity: JobRecord[] = [];
  const jobs = new Jobs({
    locale: () => 'en',
    log: () => {},
    ...(now && { now }),
    redact: (text) => text.replaceAll('hunter2', '[REDACTED]'),
    store,
    trace,
    wake: async (job, { instructions, text }, messageId) => {
      woken.push({ instructions, job, messageId, text });
      return 'dispatched';
    },
  });
  const logs: Record<string, unknown>[] = [];
  const hub = new RunnerHub({
    activity: (job) => shownActivity.push(job),
    ...(claudeCli && { claudeCli }),
    ...(deliveryNote && { deliveryNote }),
    ...(ghToken && { ghToken }),
    jobs,
    limits,
    ...(now && { now }),
    locale: () => 'en',
    log: (entry) => logs.push(entry),
    notices: {
      connected: (runner) =>
        notices.push({ kind: 'connected', value: runner.id }),
      offline: (runnerId, list) =>
        notices.push({ kind: 'offline', value: [runnerId, list.length] }),
      loginPrompt: (_runner, value) =>
        notices.push({ kind: 'loginPrompt', value }),
      loginResult: (_runner, value) =>
        notices.push({ kind: 'loginResult', value }),
      updateFailed: (_runner, value) =>
        notices.push({ kind: 'updateFailed', value }),
      ...extraNotices,
    },
    progress: (job, text) =>
      progress.push({ job, ...(text !== undefined && { text }) }),
    redact: (text) => text.replaceAll('hunter2', '[REDACTED]'),
    revision: () => revision,
    store,
    trace,
  });
  jobs.attachRunners({
    activeMs: (job) => hub.activeMs(job),
    cancel: (job, options) => hub.cancel(job, options),
    isOwner: ({ userId }) => userId === 'owner',
    pause: (job, reason) => hub.pause(job, reason),
    supplement: (job, supplement) => hub.supplement(job, supplement),
    summaries: () => hub.summaries(),
  });
  const port = await freePort();
  const listener = new WebhookListener();
  await listener.configure(`127.0.0.1:${port}`);
  const routes = new AbortController();
  await hub.attach(listener, routes.signal);
  hub.start();
  const base = `http://127.0.0.1:${port}`;
  const clients: WebSocket[] = [];
  t.after(async () => {
    for (const client of clients) client.terminate();
    routes.abort();
    hub.close();
    jobs.close();
    await listener.stop();
    await trace.flush();
    store.close();
  });
  const pair = async (code: string, headers: Record<string, string> = {}) => {
    const response = await fetch(`${base}/runner/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ code, hostname: 'box', protocol: runnerProtocol }),
    });
    return {
      status: response.status,
      body: (await response.json().catch(() => ({}))) as {
        error?: string;
        local?: boolean;
        runnerId?: string;
        token?: string;
      },
    };
  };
  const register = async (id = 'box', local = false) => {
    const code = hub.createPairing(id, {
      actor: { adapterId: chat.adapterId, userId: 'owner' },
      local,
      setupChat: chat,
    });
    await hub.syncRoutes();
    const { body } = await pair(code);
    return body.token!;
  };
  const connect = async (
    token: string,
    hello: Partial<Extract<RunnerMessage, { type: 'hello' }>> = {},
  ) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/runner`, {
      headers: { authorization: `Bearer ${token}` },
      perMessageDeflate: true,
    });
    clients.push(socket);
    const received: GatewayMessage[] = [];
    const waiters: { check(): boolean; resolve(): void }[] = [];
    const closed = Promise.withResolvers<{ code: number }>();
    socket.on('message', (data) => {
      received.push(JSON.parse(String(data)) as GatewayMessage);
      for (const waiter of [...waiters])
        if (waiter.check()) {
          waiters.splice(waiters.indexOf(waiter), 1);
          waiter.resolve();
        }
    });
    socket.on('close', (code) => closed.resolve({ code }));
    const opened = Promise.withResolvers<void>();
    socket.once('open', opened.resolve);
    socket.once('unexpected-response', (_req, res) =>
      opened.reject(new Error(`status ${res.statusCode}`)),
    );
    socket.once('error', opened.reject);
    await opened.promise;
    const send = (message: RunnerMessage) =>
      socket.send(JSON.stringify(message));
    const next = async <T extends GatewayMessage['type']>(
      type: T,
      after = 0,
    ) => {
      const find = () =>
        received.slice(after).find((message) => message.type === type);
      if (!find()) {
        const { promise, resolve } = Promise.withResolvers<void>();
        waiters.push({ check: () => Boolean(find()), resolve });
        await promise;
      }
      return find() as Extract<GatewayMessage, { type: T }>;
    };
    send({
      type: 'hello',
      protocol: runnerProtocol,
      sha: 'sha-1',
      version: '0.0.0',
      capabilities,
      jobs: [],
      ...hello,
    });
    const welcome = await next('welcome');
    return { closed: closed.promise, next, received, send, socket, welcome };
  };
  const startJob = (
    overrides: Partial<JobRecord> = {},
    owner: { adapterId: string; chatId: string } = chat,
  ) =>
    hub.startJob(
      { chat: owner, userId: 'owner' },
      {
        runnerId: 'box',
        label: 'fix it',
        then: 'Review, then merge.',
        timeoutMs: 60_000,
        ticketId: null,
        display: null,
        threadId: null,
        request: {
          agent: 'claude',
          base: 'main',
          branch: 'tsugimori/x',
          continue: null,
          delivery: 'pr',
          isolated: false,
          model: null,
          prompt: 'Do it',
          query: false,
          repo: 'git@example.com:o/r.git',
        },
        ...overrides,
      },
    );
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 1000 && !check(); i++)
      await new Promise((resolve) => setTimeout(resolve, 5));
    assert.ok(check(), 'condition not reached');
  };
  return {
    base,
    connect,
    hub,
    jobs,
    logs,
    notices,
    pair,
    progress,
    register,
    shownActivity,
    startJob,
    store,
    trace,
    until,
    woken,
  };
}

test('pairing swaps a one-use code for a token stored only as a hash', async (t) => {
  const f = await hubFixture(t);
  const code = f.hub.createPairing('box', {
    actor: { adapterId: chat.adapterId, userId: 'owner' },
    local: true,
    setupChat: chat,
  });
  await f.hub.syncRoutes();
  // A newer code replaces the pending one.
  const newer = f.hub.createPairing('box', {
    actor: { adapterId: chat.adapterId, userId: 'owner' },
    local: true,
    setupChat: chat,
  });
  assert.equal((await f.pair(code)).status, 401);
  const paired = await f.pair(newer);
  assert.equal(paired.status, 200);
  assert.equal(paired.body.runnerId, 'box');
  // Loopback without proxy headers keeps the local flag.
  assert.equal(paired.body.local, true);
  const runner = f.store.getRunner('box')!;
  assert.equal(runner.tokenHash, hashRunnerSecret(paired.body.token!));
  assert.equal(runner.pairingDigest, null);
  assert.ok(!JSON.stringify(runner).includes(paired.body.token!));
  // The code is spent: no other machine can pair with it.
  assert.equal((await f.pair(newer)).status, 401);
  assert.deepEqual(f.logs.at(-1), {
    level: 'warn',
    event: 'runner.pair_rejected',
    reason: 'not_found',
    target: '127.0.0.1',
  });
  assert.equal((await f.pair('wrong-code-value')).status, 401);
  const rejected = f.trace.recent.filter(
    ({ name }) => name === 'runner.pair_rejected',
  );
  assert.equal(rejected.length, 3);
  // Re-pairing replaces the token.
  const again = f.hub.createPairing('box', {
    actor: { adapterId: chat.adapterId, userId: 'owner' },
    local: true,
    setupChat: chat,
  });
  const repaired = await f.pair(again, { 'cf-connecting-ip': '203.0.113.9' });
  assert.equal(repaired.status, 200);
  assert.notEqual(repaired.body.token, paired.body.token);
  // Through the tunnel it is not the gateway host.
  assert.equal(repaired.body.local, false);
  assert.equal(f.store.getRunner('box')?.local, false);
});

test('a remote runner that paired but never connected pairs again under its ID; the old token stops working', async (t) => {
  const f = await hubFixture(t);
  const actor = { adapterId: chat.adapterId, userId: 'owner' };
  const first = f.hub.createPairing('far', {
    actor,
    local: false,
    setupChat: chat,
  });
  await f.hub.syncRoutes();
  const old = (await f.pair(first)).body.token!;
  const again = f.hub.createPairing('far', {
    actor,
    local: false,
    setupChat: chat,
  });
  const paired = await f.pair(again);
  assert.equal(paired.status, 200);
  assert.equal(paired.body.runnerId, 'far');
  assert.equal(f.store.listRunners().length, 1);
  await assert.rejects(f.connect(old), /status 401/);
  const live = await f.connect(paired.body.token!);
  assert.equal(live.welcome.protocol, runnerProtocol);
});

test('an expired code is refused and failed attempts are rate limited', async (t) => {
  let now = 1_000_000;
  const f = await hubFixture(t, { limits: { failedAttemptsPerMinute: 3 } });
  const code = f.hub.createPairing('box', {
    actor: { adapterId: chat.adapterId, userId: 'owner' },
    local: false,
    setupChat: chat,
  });
  const runner = f.store.getRunner('box')!;
  f.store.saveRunner({ ...runner, pairingExpiresAt: Date.now() - 1 });
  await f.hub.syncRoutes();
  const refused = await f.pair(code);
  assert.equal(refused.status, 401);
  // The response names nothing but the refusal.
  assert.deepEqual(refused.body, { error: 'invalid_code' });
  assert.ok(
    f.trace.recent.some(
      ({ attrs, name }) =>
        name === 'runner.pair_rejected' &&
        attrs.reason === 'expired' &&
        attrs.address === '127.0.0.1',
    ),
  );
  assert.deepEqual(f.logs.at(-1), {
    level: 'warn',
    event: 'runner.pair_rejected',
    reason: 'expired',
    target: '127.0.0.1',
  });
  now += 1;
  await f.pair('nope-nope-nope-1');
  await f.pair('nope-nope-nope-2');
  assert.equal((await f.pair('nope-nope-nope-3')).status, 429);
  assert.ok(now);
});

test('unknown tokens get 401 before the upgrade; a second connection replaces the first; removal closes with 4401', async (t) => {
  const f = await hubFixture(t);
  const token = await f.register();
  await assert.rejects(f.connect('not-a-token'), /status 401/);
  assert.ok(
    f.trace.recent.some(
      ({ attrs, name }) =>
        name === 'runner.auth_rejected' && attrs.reason === 'unknown_token',
    ),
  );
  const first = await f.connect(token);
  assert.equal(first.welcome.protocol, runnerProtocol);
  assert.equal(f.notices.filter(({ kind }) => kind === 'connected').length, 1);
  const second = await f.connect(token);
  assert.equal((await first.closed).code, runnerCloseCodes.replaced);
  // Only the first connect is announced.
  assert.equal(f.notices.filter(({ kind }) => kind === 'connected').length, 1);
  assert.equal(f.hub.connected('box'), true);
  // Another runner keeps the routes published.
  await f.register('other');
  const removed = await f.hub.remove('box');
  assert.equal(removed.cancelled, 0);
  assert.equal((await second.closed).code, runnerCloseCodes.revoked);
  await assert.rejects(f.connect(token), /status 401/);
  // Without runners the routes are gone.
  await f.hub.remove('other');
  await assert.rejects(f.connect(token), /ECONNREFUSED/);
});

test('an incompatible protocol is told to update and closed with 4426; a different SHA updates when idle', async (t) => {
  const f = await hubFixture(t, { revision: 'sha-2' });
  const token = await f.register();
  const old = await f.connect(token, { protocol: runnerProtocol + 1 });
  assert.deepEqual(old.welcome.update, { sha: 'sha-2', required: true });
  assert.equal((await old.closed).code, runnerCloseCodes.updateRequired);
  const current = await f.connect(token);
  assert.deepEqual(current.welcome.update, { sha: 'sha-2', required: false });
  current.send({
    type: 'capacity',
    free: 10,
    maxJobs: 10,
    resources: { cpus: 2, diskFreeBytes: 1e10, memAvailableBytes: 1e10 },
  });
  const started = (jobId: string, seq: number) =>
    current.send({
      type: 'job.started',
      jobId,
      seq,
      branch: 'tsugimori/x',
      baseSha: 'base',
      sessionId: `session-${jobId}`,
    });
  // While an update is pending the gateway still dispatches new jobs,
  // queries included, and the runner starts them beside the running one.
  const running = f.startJob();
  await f.until(() =>
    current.received.some(
      (message) =>
        message.type === 'job.dispatch' && message.jobId === running.id,
    ),
  );
  started(running.id, 1);
  await f.until(() => f.store.getJob(running.id)?.status === 'running');
  const beside = f.startJob();
  const query = f.startJob({
    request: {
      agent: 'claude',
      base: 'main',
      branch: null,
      continue: null,
      delivery: 'pr',
      isolated: false,
      model: null,
      prompt: 'What runs?',
      query: true,
      repo: 'git@example.com:o/r.git',
    },
  });
  for (const job of [beside, query])
    await f.until(() =>
      current.received.some(
        (message) =>
          message.type === 'job.dispatch' && message.jobId === job.id,
      ),
    );
  assert.notEqual(f.store.getJob(beside.id)?.stateReason?.code, 'updating');
  started(beside.id, 1);
  await f.until(() => f.store.getJob(beside.id)?.status === 'running');
  // Once the update runs, the runner holds new jobs as updating and starts
  // them when it is back on the new revision.
  const during = f.startJob();
  await f.until(() =>
    current.received.some(
      (message) =>
        message.type === 'job.dispatch' && message.jobId === during.id,
    ),
  );
  current.send({ type: 'job.accepted', jobId: during.id, seq: 1 });
  current.send({
    type: 'job.queued',
    jobId: during.id,
    seq: 2,
    reason: { code: 'updating', detail: 'sha-2' },
  });
  await f.until(
    () => f.store.getJob(during.id)?.stateReason?.code === 'updating',
  );
  current.socket.terminate();
  await f.until(() => !f.hub.connected('box'));
  const updated = await f.connect(token, {
    sha: 'sha-2',
    jobs: [{ jobId: during.id, state: 'queued', seq: 2 }],
  });
  assert.equal(updated.welcome.update, undefined);
  assert.deepEqual(updated.welcome.reconcile.keep, [during.id]);
  updated.send({
    type: 'job.started',
    jobId: during.id,
    seq: 3,
    branch: 'tsugimori/x',
    baseSha: 'base',
    sessionId: 'session-during',
  });
  await f.until(() => f.store.getJob(during.id)?.status === 'running');
});

test('a new git identity reaches the runner and the stored capabilities', async (t) => {
  const f = await hubFixture(t);
  const token = await f.register();
  const runner = await f.connect(token);
  const identity = { name: 'Example Bot', email: 'bot@example.com' };
  const changed = f.hub.setGitIdentity('box', identity);
  const message = await runner.next('runner.git');
  assert.deepEqual(message.git, identity);
  runner.send({ type: 'done', requestId: message.requestId });
  await changed;
  assert.deepEqual(f.hub.capabilities('box')?.git, identity);
  assert.deepEqual(
    (f.store.getRunner('box')?.capabilities as { git?: unknown }).git,
    identity,
  );
  // A refusal from the runner reaches the caller.
  const refused = f.hub.setGitIdentity('box', { name: 'X', email: 'x@y' });
  const second = await runner.next(
    'runner.git',
    runner.received.indexOf(message) + 1,
  );
  runner.send({
    type: 'error',
    requestId: second.requestId,
    code: 'bad_git_identity',
    message: 'A git identity needs a name and an email',
  });
  await assert.rejects(refused, /needs a name and an email/u);
  assert.deepEqual(f.hub.capabilities('box')?.git, identity);
});

test('a runner without a Claude login is asked to log in once until it succeeds', async (t) => {
  const f = await hubFixture(t);
  const token = await f.register();
  const loggedOut = {
    ...capabilities,
    agents: [{ kind: 'claude' as const, login: 'missing' as const }],
  };
  const runner = await f.connect(token, { capabilities: loggedOut });
  const start = await runner.next('login.start');
  assert.equal(start.method, 'login');
  runner.send({ type: 'done', requestId: start.requestId });
  runner.send({
    type: 'capacity',
    free: 2,
    maxJobs: 2,
    resources: { cpus: 2, diskFreeBytes: 1e10, memAvailableBytes: 1e10 },
  });
  const job = f.startJob();
  await runner.next('job.dispatch');
  runner.send({
    type: 'job.queued',
    jobId: job.id,
    seq: 1,
    reason: { code: 'agent_login', detail: 'claude login missing' },
  });
  await f.until(
    () => f.store.getJob(job.id)?.stateReason?.code === 'agent_login',
  );
  // A failed login is reported and not retried on its own.
  runner.send({
    type: 'login.result',
    loginId: 'l1',
    ok: false,
    error: { code: 'login_timeout', message: 'No code arrived in time' },
  });
  await f.until(() => f.notices.some(({ kind }) => kind === 'loginResult'));
  const second = f.startJob();
  runner.send({
    type: 'job.queued',
    jobId: second.id,
    seq: 1,
    reason: { code: 'agent_login', detail: 'claude login missing' },
  });
  await f.until(
    () => f.store.getJob(second.id)?.stateReason?.code === 'agent_login',
  );
  assert.equal(
    runner.received.filter(({ type }) => type === 'login.start').length,
    1,
  );
  // A gateway-host runner shares the gateway login and is never asked.
  const local = await f.connect(await f.register('here', true), {
    capabilities: {
      ...loggedOut,
      agents: [{ kind: 'claude', login: 'expired' }],
    },
  });
  await f.until(() =>
    f.trace.recent.some(
      ({ name, attrs }) => name === 'runner.hello' && attrs.runnerId === 'here',
    ),
  );
  assert.equal(
    local.received.some(({ type }) => type === 'login.start'),
    false,
  );
});

test('dispatch waits for free slots and runner-side queue reasons; events are stored once and acknowledged', async (t) => {
  const f = await hubFixture(t);
  const offline = f.startJob();
  assert.equal(f.store.getJob(offline.id)?.stateReason?.code, 'runner_offline');
  const token = await f.register();
  const runner = await f.connect(token);
  runner.send({
    type: 'capacity',
    free: 1,
    maxJobs: 2,
    resources: { cpus: 2, diskFreeBytes: 1e10, memAvailableBytes: 1e10 },
  });
  const dispatch = await runner.next('job.dispatch');
  assert.equal(dispatch.jobId, offline.id);
  assert.equal(dispatch.prompt, 'Do it');
  assert.equal(dispatch.repo, 'git@example.com:o/r.git');
  assert.equal(dispatch.delivery, 'pr');
  // No project setting: the runner uses its default.
  assert.equal(dispatch.commitIdentity, null);
  // The only slot is taken: the next job waits as busy.
  const busy = f.startJob();
  assert.deepEqual(f.store.getJob(busy.id)?.stateReason, {
    code: 'runner_busy',
    detail: '2/2',
  });
  runner.send({ type: 'job.accepted', jobId: offline.id, seq: 1 });
  runner.send({
    type: 'job.queued',
    jobId: offline.id,
    seq: 2,
    reason: { code: 'resources', detail: 'disk 1.2 GiB free < 2 GiB' },
  });
  await f.until(
    () => f.store.getJob(offline.id)?.stateReason?.code === 'resources',
  );
  runner.send({
    type: 'job.started',
    jobId: offline.id,
    seq: 3,
    branch: 'tsugimori/x',
    baseSha: 'base',
    sessionId: 'session-1',
  });
  await f.until(() => f.store.getJob(offline.id)?.status === 'running');
  assert.equal(f.store.getJob(offline.id)?.sessionId, 'session-1');
  // Resent and out-of-order events are stored once.
  runner.send({
    type: 'job.progress',
    jobId: offline.id,
    seq: 5,
    text: 'b',
    at: 1,
  });
  runner.send({
    type: 'job.progress',
    jobId: offline.id,
    seq: 4,
    text: 'a hunter2',
    at: 1,
  });
  runner.send({
    type: 'job.progress',
    jobId: offline.id,
    seq: 4,
    text: 'a again',
    at: 1,
  });
  await f.until(
    () =>
      runner.received.filter(
        (message) => message.type === 'ack' && message.seq === 4,
      ).length === 2,
  );
  assert.deepEqual(
    f.store
      .jobEvents(offline.id, { kinds: ['progress'] })
      .map(({ text }) => text)
      .sort(),
    ['a [REDACTED]', 'b'],
  );
  assert.equal(f.store.getJob(offline.id)?.lastSeq, 5);
  // A job of another runner is refused.
  const other = await f.register('other');
  const intruder = await f.connect(other);
  intruder.send({
    type: 'job.progress',
    jobId: offline.id,
    seq: 9,
    text: 'x',
    at: 1,
  });
  await f.until(() =>
    f.trace.recent.some(({ name }) => name === 'runner.foreign_event'),
  );
  assert.equal(
    intruder.received.some((message) => message.type === 'ack'),
    false,
  );
});

test('questions wake the lead, replies reach the runner, and a result ends the job', async (t) => {
  const f = await hubFixture(t);
  const token = await f.register();
  const runner = await f.connect(token);
  runner.send({
    type: 'capacity',
    free: 2,
    maxJobs: 2,
    resources: { cpus: 2, diskFreeBytes: 1e10, memAvailableBytes: 1e10 },
  });
  const job = f.startJob();
  await runner.next('job.dispatch');
  runner.send({
    type: 'job.started',
    jobId: job.id,
    seq: 1,
    branch: 'tsugimori/x',
    baseSha: 'base',
    sessionId: 's',
  });
  runner.send({
    type: 'job.question',
    jobId: job.id,
    seq: 2,
    questionId: 'q1',
    text: 'Which API?',
    options: ['v1', 'v2'],
  });
  await f.until(() => f.woken.length === 1);
  assert.equal(f.woken[0]!.messageId, `job:${job.id}:2`);
  assert.equal(f.store.getJob(job.id)?.status, 'waiting_input');
  const reply = f.hub.reply(f.store.getJob(job.id)!, {
    by: 'lead',
    questionId: 'q1',
    text: 'v2',
  });
  const sent = await runner.next('job.reply');
  assert.equal(sent.text, 'v2');
  runner.send({ type: 'done', requestId: sent.requestId });
  await reply;
  runner.send({ type: 'job.resumed', jobId: job.id, seq: 3, cause: 'reply' });
  await f.until(() => f.store.getJob(job.id)?.status === 'running');
  runner.send({
    type: 'job.result',
    jobId: job.id,
    seq: 4,
    status: 'done',
    summary: 'All done',
    branch: 'tsugimori/x',
    baseSha: 'base',
    headSha: 'head',
    pushed: true,
    delivery: {
      mode: 'pr',
      ref: 'tsugimori/x',
      sha: 'head',
      url: 'https://github.com/o/r/pull/1',
      error: 'labels: token hunter2 lacks scope',
    },
    commits: [{ sha: 'head', subject: 'fix: it' }],
    diffstat: {
      files: 1,
      insertions: 2,
      deletions: 0,
      perFile: [{ path: 'a', insertions: 2, deletions: 0 }],
    },
    testTail: 'ok',
    notes: ['Committed without a co-author; token hunter2 is not set'],
  });
  await f.until(() => f.woken.length === 2);
  const done = f.store.getJob(job.id)!;
  assert.deepEqual(done.result?.notes, [
    'Committed without a co-author; token [REDACTED] is not set',
  ]);
  assert.equal(done.status, 'done');
  assert.equal(done.headSha, 'head');
  assert.deepEqual(done.result?.delivery, {
    mode: 'pr',
    ref: 'tsugimori/x',
    sha: 'head',
    url: 'https://github.com/o/r/pull/1',
    error: 'labels: token [REDACTED] lacks scope',
  });
  assert.match(f.woken[1]!.text, /^\[Runner job finished\]/);
  assert.match(f.woken[1]!.text, /Planned next step: Review, then merge\./);
});

test('reconnect reconciles keep, cancel and missing-on-runner; grace expiry interrupts and wakes', async (t) => {
  const f = await hubFixture(t, {
    limits: { reconnectGraceMs: 200, offlineNoticeMs: 50 },
  });
  const token = await f.register();
  const runner = await f.connect(token);
  runner.send({
    type: 'capacity',
    free: 2,
    maxJobs: 2,
    resources: { cpus: 2, diskFreeBytes: 1e10, memAvailableBytes: 1e10 },
  });
  const kept = f.startJob();
  const missing = f.startJob();
  for (const [index, job] of [kept, missing].entries())
    runner.send({
      type: 'job.started',
      jobId: job.id,
      seq: 1,
      branch: `b${index}`,
      baseSha: 'base',
      sessionId: 's',
    });
  await f.until(() => f.store.getJob(missing.id)?.status === 'running');
  const cancelledMeanwhile = f.startJob();
  await f.jobs.cancel(cancelledMeanwhile.id);
  runner.socket.terminate();
  await f.until(() => !f.hub.connected('box'));
  const again = await f.connect(token, {
    jobs: [
      { jobId: kept.id, state: 'running', seq: 1 },
      { jobId: cancelledMeanwhile.id, state: 'running', seq: 0 },
    ],
  });
  assert.deepEqual(again.welcome.reconcile.keep, [kept.id]);
  assert.deepEqual(
    again.welcome.reconcile.cancel.map(({ jobId }) => jobId),
    [cancelledMeanwhile.id],
  );
  assert.equal(f.store.getJob(missing.id)?.status, 'interrupted');
  assert.deepEqual(f.store.getJob(missing.id)?.stateReason, {
    code: 'missing_on_runner',
  });
  // A long disconnect interrupts the rest and wakes the chat.
  again.socket.terminate();
  await f.until(() => f.store.getJob(kept.id)?.status === 'interrupted');
  assert.ok(f.notices.some(({ kind }) => kind === 'offline'));
  assert.ok(
    f.woken.some(
      ({ job, text }) =>
        job.id === kept.id && /Reason: runner_offline/.test(text),
    ),
  );
  // Its late result is stored and wakes once more without changing the state.
  const late = await f.connect(token, {
    jobs: [{ jobId: kept.id, state: 'done', seq: 1 }],
  });
  assert.deepEqual(late.welcome.reconcile.keep, [kept.id]);
  const before = f.woken.length;
  late.send({
    type: 'job.result',
    jobId: kept.id,
    seq: 2,
    status: 'done',
    summary: 'Finished anyway',
    branch: 'b0',
    baseSha: 'base',
    headSha: 'late-head',
    pushed: true,
    delivery: { mode: 'branch', ref: 'b0', sha: 'late-head' },
    commits: [],
    diffstat: { files: 0, insertions: 0, deletions: 0, perFile: [] },
    testTail: '',
  });
  await f.until(() => f.woken.length === before + 1);
  const job = f.store.getJob(kept.id)!;
  assert.equal(job.status, 'interrupted');
  assert.equal(job.headSha, 'late-head');
  assert.equal(job.result?.late, true);
  assert.match(f.woken.at(-1)!.text, /arrived after interruption/);
});

test("a job's accepted event keeps the Claude login it runs with, without the key", async (t) => {
  const f = await hubFixture(t);
  const token = await f.register();
  const runner = await f.connect(token);
  runner.send({
    type: 'capacity',
    free: 1,
    maxJobs: 1,
    resources: { cpus: 2, diskFreeBytes: 1e10, memAvailableBytes: 1e10 },
  });
  const job = f.startJob();
  await runner.next('job.dispatch');
  runner.send({
    type: 'job.accepted',
    jobId: job.id,
    seq: 1,
    login: {
      source: 'gateway',
      type: 'api-key',
      prefix: 'sk-ant-api',
      workspaceId: 'wrkspc_abc01',
    },
  });
  await f.until(() =>
    f.store
      .jobEvents(job.id, { kinds: ['state'] })
      .some((event) => event.data?.login),
  );
  const [accepted] = f.store
    .jobEvents(job.id, { kinds: ['state'] })
    .filter((event) => event.data?.runner === 'job.accepted');
  assert.deepEqual(accepted?.data, {
    runner: 'job.accepted',
    login: {
      source: 'gateway',
      type: 'api-key',
      prefix: 'sk-ant-api',
      workspaceId: 'wrkspc_abc01',
    },
  });
});

test('a queued job the runner no longer lists on reconnect is dispatched again', async (t) => {
  const f = await hubFixture(t);
  const token = await f.register();
  const capacity = {
    type: 'capacity',
    free: 1,
    maxJobs: 1,
    resources: { cpus: 2, diskFreeBytes: 1e10, memAvailableBytes: 1e10 },
  } as const;
  const first = await f.connect(token);
  first.send(capacity);
  const job = f.startJob();
  await first.next('job.dispatch');
  first.send({ type: 'job.accepted', jobId: job.id, seq: 1 });
  first.send({
    type: 'job.queued',
    jobId: job.id,
    seq: 2,
    reason: { code: 'updating', detail: 'sha-2' },
  });
  await f.until(() => f.store.getJob(job.id)?.stateReason?.code === 'updating');
  first.socket.terminate();
  await f.until(() => !f.hub.connected('box'));
  // The runner lost the job, for example with its disk.
  const second = await f.connect(token, { jobs: [] });
  assert.deepEqual(second.welcome.reconcile.keep, []);
  assert.equal(f.store.getJob(job.id)?.status, 'queued');
  second.send(capacity);
  const dispatch = await second.next('job.dispatch');
  assert.equal(dispatch.jobId, job.id);
});

test('a job that starts after a runner restart and ends without progress is finished and wakes the chat', async (t) => {
  const f = await hubFixture(t);
  const token = await f.register();
  const dir = await mkdtemp(join(tmpdir(), 'tsugimori-outbox-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const capacity = {
    type: 'capacity',
    free: 1,
    maxJobs: 1,
    resources: { cpus: 2, diskFreeBytes: 1e10, memAvailableBytes: 1e10 },
  } as const;
  /** Stores an event in the outbox, sends it and drops it once acknowledged. */
  const relay = async (
    outbox: Outbox,
    runner: Awaited<ReturnType<typeof f.connect>>,
    event: Parameters<Outbox['append']>[0],
  ) => {
    const stored = await outbox.append(event);
    const after = runner.received.length;
    runner.send(stored);
    await f.until(() =>
      runner.received
        .slice(after)
        .some(
          (message) =>
            message.type === 'ack' &&
            message.jobId === stored.jobId &&
            message.seq === stored.seq,
        ),
    );
    await outbox.ack(stored.jobId, stored.seq);
  };
  // Before the restart: the runner takes the job and holds it for an update.
  const first = await f.connect(token);
  first.send(capacity);
  const job = f.startJob();
  await first.next('job.dispatch');
  const before = new Outbox(dir);
  await relay(before, first, { type: 'job.accepted', jobId: job.id });
  await relay(before, first, {
    type: 'job.queued',
    jobId: job.id,
    reason: { code: 'updating', detail: 'sha-2' },
  });
  assert.equal(f.store.getJob(job.id)?.stateReason?.code, 'updating');
  first.socket.terminate();
  await f.until(() => !f.hub.connected('box'));
  // A new runner process on the same outbox starts the job, which continues
  // an earlier session (no new session event) and ends without progress.
  const after = new Outbox(dir);
  await after.restore();
  const second = await f.connect(token, {
    sha: 'sha-2',
    jobs: [{ jobId: job.id, state: 'queued', seq: after.seq(job.id) }],
  });
  assert.deepEqual(second.welcome.reconcile.keep, [job.id]);
  await relay(after, second, {
    type: 'job.started',
    jobId: job.id,
    branch: 'tsugimori/x',
    baseSha: 'base',
    sessionId: 'session-earlier',
  });
  const started = f.store.getJob(job.id)!;
  await relay(after, second, {
    type: 'job.result',
    jobId: job.id,
    status: 'done',
    summary: 'Merged',
    branch: 'tsugimori/x',
    baseSha: 'base',
    headSha: 'head',
    pushed: true,
    // The platform deleted the branch after the merge.
    delivery: { mode: 'pr', ref: 'tsugimori/x', sha: 'head', merged: true },
    commits: [],
    diffstat: { files: 0, insertions: 0, deletions: 0, perFile: [] },
    testTail: '',
  });
  const done = f.store.getJob(job.id)!;
  assert.equal(done.status, 'done');
  assert.equal(done.result?.summary, 'Merged');
  assert.equal(done.result?.delivery?.merged, true);
  assert.equal(started.status, 'running');
  assert.equal(started.sessionId, 'session-earlier');
  await f.until(() => f.woken.some((wake) => wake.job.id === job.id));
  assert.match(
    f.woken.find((wake) => wake.job.id === job.id)!.text,
    /^\[Runner job finished\]/,
  );
});

test('active time pauses while waiting and the timeout counts only active time', async (t) => {
  const f = await hubFixture(t);
  const token = await f.register();
  const runner = await f.connect(token);
  runner.send({
    type: 'capacity',
    free: 2,
    maxJobs: 2,
    resources: { cpus: 2, diskFreeBytes: 1e10, memAvailableBytes: 1e10 },
  });
  const job = f.startJob({ timeoutMs: 60_000 });
  runner.send({
    type: 'job.started',
    jobId: job.id,
    seq: 1,
    branch: 'b',
    baseSha: 'base',
    sessionId: 's',
  });
  await f.until(() => f.store.getJob(job.id)?.status === 'running');
  await new Promise((resolve) => setTimeout(resolve, 30));
  runner.send({
    type: 'job.question',
    jobId: job.id,
    seq: 2,
    questionId: 'q',
    text: '?',
  });
  await f.until(() => f.store.getJob(job.id)?.status === 'waiting_input');
  const paused = f.store.getJob(job.id)!.activeMs;
  assert.ok(paused >= 25, `active ${paused}`);
  await new Promise((resolve) => setTimeout(resolve, 60));
  // No clock while waiting.
  assert.equal(f.hub.activeMs(f.store.getJob(job.id)!), paused);
});

function toolsFixture(
  f: Awaited<ReturnType<typeof hubFixture>>,
  locale: 'en' | 'zh-TW' = 'en',
  gh?: RunnerGh,
) {
  const escalated: {
    category: string;
    proposal: string;
    ticketQuestion?: number;
  }[] = [];
  const tools = runnerTools({
    ...(gh && { gh }),
    hub: f.hub,
    isOwner: ({ userId }) => userId === 'owner',
    jobs: f.jobs,
    locale: () => locale,
    redact: (text) => text.replaceAll('hunter2', '[REDACTED]'),
    relay: {
      escalate: async (
        _job,
        proposal,
        _target,
        { category, ticketQuestion },
      ) => {
        escalated.push({
          proposal,
          category,
          ...(ticketQuestion !== undefined && { ticketQuestion }),
        });
        return ['m1'];
      },
    } as Pick<RunnerRelay, 'escalate'> as RunnerRelay,
    store: f.store,
    target: () => ({
      adapter: {} as never,
      address: { chatId: chat.chatId },
    }),
    reviews: { blockingFindings: () => [], settleReviews: async () => {} },
    ticketAvailable: (ticket) => ticket.title !== 'hidden',
    trace: f.trace,
  });
  const context = (userId: string) => ({
    chat,
    principal: { adapterId: chat.adapterId, userId },
    signal: new AbortController().signal,
    taskId: 'task-1',
  });
  const call = (name: string, args: unknown, userId = 'owner') =>
    tools
      .find((tool) => tool.name === name)!
      .run(args, context(userId)) as Promise<Record<string, unknown>>;
  return { call, context, escalated, tools };
}

interface Started {
  branch?: string;
  error?: string;
  jobId?: string;
  status?: string;
}

test('runner job tools are owner-only and job.start validates each item of a batch', async (t) => {
  const f = await hubFixture(t);
  const { call, context } = toolsFixture(f);
  await assert.rejects(
    call(
      'job.start',
      { jobs: [{ label: 'x', prompt: 'y', query: true }] },
      'member',
    ),
    /only be started and managed by the owner/u,
  );
  const none = (await call('job.start', {
    jobs: [{ label: 'x', prompt: 'y', query: true }],
  })) as { jobs: Started[] };
  assert.match(none.jobs[0]!.error ?? '', /No runner is registered/u);
  await f.register();
  const result = (await call('job.start', {
    jobs: [
      { label: 'fix', prompt: 'Fix it', repo: 'git@example.com:o/r.git' },
      { label: 'no repo', prompt: 'Fix it' },
      { label: 'logs', prompt: 'Why did it fail at 10:00?', query: true },
      {
        label: 'bad',
        prompt: 'Fix it',
        repo: 'git@example.com:o/r.git',
        branch: 'main',
      },
    ],
  })) as { jobs: Started[] };
  const [fix, noRepo, logs, bad] = result.jobs;
  assert.equal(fix!.status, 'queued');
  assert.match(fix!.branch ?? '', /^tsugimori\/[0-9a-f]{8}$/u);
  assert.match(noRepo!.error ?? '', /repo is required/u);
  const query = f.store.getJob(logs!.jobId!)!;
  assert.equal(query.request?.query, true);
  assert.equal(query.request?.branch, null);
  assert.equal(query.request?.repo, null);
  assert.match(bad!.error ?? '', /not a usable job branch/u);
  // job.get of a runner job is the owner's only too.
  const get = f.jobs.tools().find((tool) => tool.name === 'job.get')!;
  await assert.rejects(
    async () => get.run({ jobId: fix!.jobId }, context('member')),
    /owner/u,
  );
  // A continue job needs the earlier one to have ended and keeps its branch.
  const early = (await call('job.start', {
    jobs: [{ label: 'more', prompt: 'More', continue: fix!.jobId }],
  })) as { jobs: Started[] };
  assert.match(early.jobs[0]!.error ?? '', /has not ended yet/u);
  await f.jobs.cancel(fix!.jobId!);
  const more = (await call('job.start', {
    jobs: [{ label: 'more', prompt: 'More', continue: fix!.jobId }],
  })) as { jobs: Started[] };
  const follow = f.store.getJob(more.jobs[0]!.jobId!)!;
  assert.equal(follow.request?.branch, fix!.branch);
  assert.equal(follow.request?.repo, 'git@example.com:o/r.git');
  assert.equal(follow.request?.continue?.jobId, fix!.jobId);
});

test('per-item errors of job.start and job.reply reach the model without setupCode() marks', async (t) => {
  const f = await hubFixture(t);
  const { call } = toolsFixture(f);
  await f.register();
  const missing = 'nojob-42';
  const started = (await call('job.start', {
    jobs: [{ label: 'more', prompt: 'More', continue: missing }],
  })) as { jobs: Started[] };
  const replied = (await call('job.reply', {
    replies: [{ jobId: missing, text: 'v2' }],
  })) as { replies: { error?: string }[] };
  for (const error of [started.jobs[0]!.error, replied.replies[0]!.error]) {
    assert.doesNotMatch(error ?? '', /[\uE000\uE001]/u);
    assert.equal(error, `No background job ${missing} in this chat.`);
  }
});

test('job.start refuses a ticket that does not exist or is not available here', async (t) => {
  const f = await hubFixture(t);
  await f.register();
  const ticket = (title: string) =>
    f.store.createTicket({
      kind: 'dev',
      title,
      status: 'todo',
      visibility: 'chat',
      originAdapterId: chat.adapterId,
      originChatId: chat.chatId,
      originMessageId: null,
      homeAdapterId: null,
      homeChatId: null,
      mixed: false,
      parentId: null,
      project: null,
      closedAt: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }).id;
  const hidden = ticket('hidden');
  const shown = ticket('shown');
  for (const locale of ['en', 'zh-TW'] as const) {
    const { call } = toolsFixture(f, locale);
    const { jobs } = (await call('job.start', {
      jobs: [
        { label: 'a', prompt: 'x', query: true, ticket: hidden },
        { label: 'b', prompt: 'x', query: true, ticket: 99 },
      ],
    })) as { jobs: Started[] };
    assert.deepEqual(
      jobs.map(({ error }) => error),
      locale === 'en'
        ? [
            `Ticket #${hidden} is not available in this chat.`,
            'There is no ticket #99.',
          ]
        : [`工單 #${hidden} 在這個聊天室無法使用。`, '沒有工單 #99。'],
    );
  }
  const { call } = toolsFixture(f);
  const { jobs } = (await call('job.start', {
    jobs: [{ label: 'c', prompt: 'x', query: true, ticket: shown }],
  })) as { jobs: Started[] };
  assert.equal(f.store.getJob(jobs[0]!.jobId!)!.ticketId, shown);
});

test('a ticket job started in its work chat or its origin chat is reachable from both, and from no other chat', async (t) => {
  const f = await hubFixture(t);
  await f.register();
  const { tools } = toolsFixture(f);
  const allTools = [...f.jobs.tools(), ...tools];
  const other = { adapterId: chat.adapterId, chatId: 'other' };
  const ticket = (origin: typeof chat) =>
    f.store.createTicket({
      kind: 'dev',
      title: 'shown',
      status: 'todo',
      visibility: 'chat',
      originAdapterId: origin.adapterId,
      originChatId: origin.chatId,
      originMessageId: null,
      homeAdapterId: null,
      homeChatId: null,
      mixed: false,
      parentId: null,
      project: null,
      closedAt: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }).id;
  const mine = ticket(chat);
  const theirs = ticket(other);
  const work = (id: number) => ({
    adapterId: workAdapterId,
    chatId: String(id),
  });
  const call = async (
    at: typeof chat,
    name: string,
    args: unknown,
    userId = 'owner',
  ) =>
    allTools
      .find((tool) => tool.name === name)!
      .run(args, {
        chat: at,
        principal: { adapterId: at.adapterId, userId },
        signal: new AbortController().signal,
        taskId: 'task-1',
      }) as Promise<Record<string, unknown>>;
  const start = async (at: typeof chat, ticketId?: number) => {
    const { jobs } = (await call(at, 'job.start', {
      jobs: [
        {
          label: 'q',
          prompt: 'Why?',
          query: true,
          ...(ticketId !== undefined && { ticket: ticketId }),
        },
      ],
    })) as { jobs: Started[] };
    return jobs[0]!.jobId!;
  };
  // A turn on the ticket's conversation, and a main chat turn naming the ticket.
  const inWork = await start(work(mine));
  const inMain = await start(chat, mine);
  const elsewhere = await start(other, theirs);
  const elsewhereWork = await start(work(theirs));
  assert.equal(f.store.getJob(inWork)!.adapterId, workAdapterId);
  assert.equal(f.store.getJob(inMain)!.chatId, chat.chatId);
  const listed = async (at: typeof chat, userId = 'owner') =>
    (
      (await call(at, 'job.list', {}, userId)) as { jobs: { jobId: string }[] }
    ).jobs
      .map(({ jobId }) => jobId)
      .sort();
  const notFound = /No background job/u;

  // The main chat reaches the job started in the ticket's conversation.
  assert.equal((await call(chat, 'job.get', { jobId: inWork })).jobId, inWork);
  assert.equal(
    (await call(chat, 'job.get', { jobId: shortJobId(inWork) })).jobId,
    inWork,
  );
  assert.deepEqual(await listed(chat), [inMain, inWork].sort());
  // The ticket's conversation reaches the job the main chat started.
  assert.equal(
    (await call(work(mine), 'job.get', { jobId: inMain })).jobId,
    inMain,
  );
  assert.deepEqual(await listed(work(mine)), [inMain, inWork].sort());

  // Other chats and their tickets' conversations reach neither.
  for (const at of [other, work(theirs)]) {
    for (const jobId of [inWork, inMain, shortJobId(inWork)])
      await assert.rejects(call(at, 'job.get', { jobId }), notFound);
    assert.deepEqual(await listed(at), [elsewhere, elsewhereWork].sort());
  }
  await assert.rejects(
    call(chat, 'job.get', { jobId: elsewhereWork }),
    notFound,
  );
  await assert.rejects(
    call(work(mine), 'job.get', { jobId: elsewhere }),
    notFound,
  );
  // Members reach only their chat's own jobs, and no runner job at all.
  await assert.rejects(
    call(chat, 'job.get', { jobId: inWork }, 'member'),
    notFound,
  );
  await assert.rejects(
    call(chat, 'job.get', { jobId: inMain }, 'member'),
    /owner/u,
  );
  assert.deepEqual(await listed(chat, 'member'), [inMain]);
  await assert.rejects(call(work(mine), 'job.list', {}, 'member'), /owner/u);

  // The runner job tools share the lookup: cancel and continue across sides.
  assert.equal(
    (await call(chat, 'job.cancel', { jobId: inWork })).cancelled,
    true,
  );
  const { jobs } = (await call(chat, 'job.start', {
    jobs: [{ label: 'more', prompt: 'More', continue: inWork }],
  })) as { jobs: Started[] };
  const follow = f.store.getJob(jobs[0]!.jobId!)!;
  assert.equal(follow.request?.continue?.jobId, inWork);
  assert.equal(follow.ticketId, mine);
  // A job keeps the chat that started it, which its wake-ups go to.
  assert.equal(f.store.getJob(inWork)!.adapterId, workAdapterId);
  await assert.rejects(
    call(other, 'job.start', {
      jobs: [{ label: 'more', prompt: 'More', continue: inMain }],
    }).then(({ jobs }) => {
      throw new Error((jobs as Started[])[0]!.error);
    }),
    notFound,
  );
});

test('job.start refuses a second unfinished change job on the same repo and branch', async (t) => {
  const f = await hubFixture(t);
  const { call } = toolsFixture(f);
  await f.register();
  const start = async (...items: Record<string, unknown>[]) =>
    (
      (await call('job.start', {
        jobs: items.map((item) => ({ label: 'x', prompt: 'y', ...item })),
      })) as { jobs: Started[] }
    ).jobs;
  // Jobs in one call are checked against each other; the remote matches
  // with or without `.git`.
  const [first, second, other, query] = await start(
    { label: 'first', repo: 'git@example.com:o/r.git', branch: 'feat/a' },
    { repo: 'git@example.com:o/r', branch: 'feat/a' },
    { repo: 'git@example.com:o/other.git', branch: 'feat/a' },
    { repo: 'git@example.com:o/r.git', query: true },
  );
  assert.equal(first!.status, 'queued');
  const busy = second!.error ?? '';
  assert.match(busy, new RegExp(shortJobId(first!.jobId!), 'u'));
  assert.match(busy, /\(first\)/u);
  assert.match(busy, /Wait for it to end, answer it or cancel it/u);
  assert.equal(other!.error, undefined);
  assert.equal(query!.error, undefined);
  // A continue job of an ended job on that branch is refused too while
  // another job holds the branch, and starts once that job has ended.
  await f.jobs.cancel(other!.jobId!);
  const [blocked] = await start({
    continue: other!.jobId,
    repo: 'git@example.com:o/r.git',
  });
  assert.match(blocked!.error ?? '', /still working on branch/u);
  await f.jobs.cancel(first!.jobId!);
  const [again] = await start({
    repo: 'git@example.com:o/r.git',
    branch: 'feat/a',
  });
  assert.equal(again!.error, undefined);
});

test('job.start resolves the delivery mode: override, continued job, project default, then pr', async (t) => {
  const f = await hubFixture(t);
  const { call, tools } = toolsFixture(f);
  await f.register();
  const project = (name: string, remoteUrl: string, delivery: DeliveryMode) =>
    f.store.addProject({
      name,
      remoteUrl,
      defaultBranch: 'main',
      delivery,
      commitIdentity: null,
      lastHead: null,
      createdAt: 0,
    });
  project('ops', 'git@example.com:o/ops.git', 'direct');
  project('web', 'https://example.com/o/web', 'branch');
  const start = async (item: Record<string, unknown>) => {
    const result = (await call('job.start', {
      jobs: [{ label: 'x', prompt: 'y', ...item }],
    })) as { jobs: (Started & { delivery?: string })[] };
    const started = result.jobs[0]!;
    assert.equal(started.error, undefined);
    const job = f.store.getJob(started.jobId!)!;
    assert.equal(started.delivery, job.request?.delivery ?? undefined);
    return job;
  };
  // The project's default, matched by its remote with or without `.git`.
  const ops = await start({ repo: 'git@example.com:o/ops.git' });
  assert.equal(ops.request?.delivery, 'direct');
  assert.equal(
    (await start({ repo: 'https://example.com/o/web.git/' })).request?.delivery,
    'branch',
  );
  // The same repository written as another kind of remote matches too, and
  // the runner gets the remote as the job named it.
  const sshWeb = await start({ repo: 'ssh://git@Example.com:22/o/web.git' });
  assert.equal(sshWeb.request?.delivery, 'branch');
  assert.equal(sshWeb.request?.repo, 'ssh://git@Example.com:22/o/web.git');
  assert.equal(
    (await start({ repo: 'https://example.com/o/ops' })).request?.delivery,
    'direct',
  );
  // A registered project's name is sent to the runner as its remote.
  const named = await start({ repo: 'ops', query: true });
  assert.equal(named.request?.repo, 'git@example.com:o/ops.git');
  assert.equal(
    (await start({ repo: ' web ' })).request?.repo,
    'https://example.com/o/web',
  );
  // A bare name that is no project fails before reaching the runner.
  const unknown = (await call('job.start', {
    jobs: [{ label: 'x', prompt: 'y', repo: 'nope', query: true }],
  })) as { jobs: Started[] };
  assert.match(
    unknown.jobs[0]!.error ?? '',
    /repo \W?nope\W? is neither a git URL nor a registered project\. Registered projects: ops, web\./u,
  );
  // No registered project: pr.
  assert.equal(
    (await start({ repo: 'git@example.com:o/other.git' })).request?.delivery,
    'pr',
  );
  // The owner named a mode for this requirement.
  assert.equal(
    (await start({ repo: 'git@example.com:o/ops.git', delivery: 'pr' })).request
      ?.delivery,
    'pr',
  );
  // A continue job keeps the earlier job's mode unless it names its own.
  await f.jobs.cancel(ops.id);
  const more = await start({ continue: ops.id });
  assert.equal(more.request?.delivery, 'direct');
  await f.jobs.cancel(more.id);
  assert.equal(
    (await start({ continue: more.id, delivery: 'branch' })).request?.delivery,
    'branch',
  );
  // A query delivers nothing.
  assert.equal(
    (await start({ repo: 'git@example.com:o/ops.git', query: true })).request
      ?.delivery,
    null,
  );
  const description = tools.find(
    ({ name }) => name === 'job.start',
  )!.description;
  assert.match(description, /Omit delivery to use the project’s default mode/u);
  assert.match(
    description,
    /repo is a git URL or the name of a registered project/u,
  );
  assert.match(
    description,
    /set it only when the owner named a mode for this requirement/u,
  );
});

test('job.start passes the project’s commit identity to change jobs only', async (t) => {
  const f = await hubFixture(t);
  const { call } = toolsFixture(f);
  const token = await f.register();
  f.store.addProject({
    name: 'app',
    remoteUrl: 'git@example.com:o/app.git',
    defaultBranch: 'main',
    delivery: 'pr',
    commitIdentity: 'host',
    lastHead: null,
    createdAt: 0,
  });
  const start = async (item: Record<string, unknown>) => {
    const result = (await call('job.start', {
      jobs: [{ label: 'x', prompt: 'y', ...item }],
    })) as { jobs: Started[] };
    assert.equal(result.jobs[0]!.error, undefined);
    return f.store.getJob(result.jobs[0]!.jobId!)!;
  };
  const app = await start({ repo: 'https://example.com/o/app' });
  assert.equal(app.request?.commitIdentity, 'host');
  // Unregistered repositories and queries carry none.
  const other = await start({ repo: 'git@example.com:o/other.git' });
  assert.equal(other.request?.commitIdentity, undefined);
  const query = await start({ repo: 'app', query: true });
  assert.equal(query.request?.commitIdentity, undefined);
  const runner = await f.connect(token);
  runner.send({
    type: 'capacity',
    free: 3,
    maxJobs: 3,
    resources: { cpus: 2, diskFreeBytes: 1e10, memAvailableBytes: 1e10 },
  });
  const sent = new Map<string, null | string>();
  let after = 0;
  for (let i = 0; i < 3; i++) {
    const dispatch = await runner.next('job.dispatch', after);
    after = runner.received.indexOf(dispatch) + 1;
    sent.set(dispatch.jobId, dispatch.commitIdentity);
  }
  assert.equal(sent.get(app.id), 'host');
  assert.equal(sent.get(other.id), null);
  assert.equal(sent.get(query.id), null);
});

test('job.start warns that a pr job stops at the push when the forge CLI is not logged in', async (t) => {
  const f = await hubFixture(t);
  const { call } = toolsFixture(f);
  const token = await f.register();
  await f.connect(token, {
    capabilities: {
      ...capabilities,
      tools: ['gh', 'glab'],
      loggedInTools: ['glab'],
    },
  });
  f.store.addProject({
    name: 'app',
    remoteUrl: 'git@github.com:o/app.git',
    defaultBranch: 'main',
    delivery: 'pr',
    commitIdentity: null,
    lastHead: null,
    createdAt: 0,
  });
  f.store.addProject({
    name: 'site',
    remoteUrl: 'git@github.com:o/site.git',
    defaultBranch: 'main',
    delivery: 'branch',
    commitIdentity: null,
    lastHead: null,
    createdAt: 0,
  });
  const start = async (...items: Record<string, unknown>[]) =>
    (
      (await call('job.start', {
        jobs: items.map((item) => ({ label: 'x', prompt: 'y', ...item })),
      })) as { jobs: (Started & { warning?: string })[] }
    ).jobs;
  // The model gets the reminder as plain text, without setupCode() marks.
  const warning =
    'gh is not logged in on runner box, so this job will stop after pushing its branch and will not open a pull request.';
  const [explicit, byDefault, fromProject, branch, query, gitlab, other] =
    await start(
      { repo: 'git@github.com:o/r.git', delivery: 'pr' },
      { repo: 'https://github.com/o/r2' },
      { repo: 'app' },
      { repo: 'site' },
      { repo: 'git@github.com:o/r.git', query: true },
      { repo: 'git@gitlab.com:o/r.git' },
      { repo: 'git@example.com:o/r.git' },
    );
  for (const started of [explicit, byDefault, fromProject]) {
    assert.equal(started!.error, undefined);
    assert.equal(started!.status, 'queued');
    assert.doesNotMatch(started!.warning ?? '', /[\uE000\uE001]/u);
    assert.equal(started!.warning, warning);
  }
  // Another mode, a query, a logged-in CLI or an unknown forge: no warning.
  for (const started of [branch, query, gitlab, other]) {
    assert.equal(started!.error, undefined);
    assert.equal(started!.warning, undefined);
  }
  // glab missing its login warns about the merge request, in zh-TW too.
  await f.connect(token, {
    capabilities: {
      ...capabilities,
      tools: ['gh', 'glab'],
      loggedInTools: ['gh'],
    },
  });
  const zh = toolsFixture(f, 'zh-TW');
  const [merge] = (
    (await zh.call('job.start', {
      jobs: [{ label: 'x', prompt: 'y', repo: 'git@gitlab.com:o/z.git' }],
    })) as { jobs: (Started & { warning?: string })[] }
  ).jobs;
  assert.equal(
    merge!.warning,
    '執行器 box 上的 glab 未登入，這個工作會停在推送分支，不會開 merge request。',
  );
  // A logged-in CLI: no warning.
  const [github] = await start({ repo: 'git@github.com:o/y.git' });
  assert.equal(github!.warning, undefined);
  // A CLI that is not installed: no warning, since the lead may still open
  // the pull request with a token.
  await f.connect(token, {
    capabilities: { ...capabilities, tools: ['glab'], loggedInTools: [] },
  });
  const [noCli] = await start({ repo: 'git@github.com:o/w.git' });
  assert.equal(noCli!.warning, undefined);
});

test('a runner hello without loggedInTools counts its tools as not logged in', async (t) => {
  const f = await hubFixture(t);
  const { call } = toolsFixture(f);
  const token = await f.register();
  // A runner that has not updated yet sends no loggedInTools.
  const old: Partial<RunnerCapabilities> = { ...capabilities, tools: ['gh'] };
  delete old.loggedInTools;
  await f.connect(token, { capabilities: old as RunnerCapabilities });
  assert.deepEqual(f.hub.capabilities('box')?.loggedInTools, []);
  assert.deepEqual(
    (f.store.getRunner('box')?.capabilities as RunnerCapabilities | null)
      ?.loggedInTools,
    [],
  );
  // A pr job starts and its result carries the warning instead of an error.
  const result = (await call('job.start', {
    jobs: [{ label: 'x', prompt: 'y', repo: 'git@github.com:o/r.git' }],
  })) as { jobs: (Started & { warning?: string })[] };
  const [started] = result.jobs;
  assert.equal(started!.error, undefined);
  assert.equal(started!.status, 'queued');
  assert.equal(
    started!.warning,
    'gh is not logged in on runner box, so this job will stop after pushing its branch and will not open a pull request.',
  );
});

test('the delivery mode falls back from the request to the project to pr', () => {
  assert.equal(resolveDelivery({}), 'pr');
  assert.equal(resolveDelivery({ project: { delivery: 'branch' } }), 'branch');
  assert.equal(
    resolveDelivery({ continued: 'direct', project: { delivery: 'branch' } }),
    'direct',
  );
  assert.equal(
    resolveDelivery({
      requested: 'pr',
      continued: 'direct',
      project: { delivery: 'branch' },
    }),
    'pr',
  );
  const projects = [
    {
      name: 'app',
      remoteUrl: 'https://example.com/o/app.git',
      defaultBranch: 'main',
      delivery: 'direct' as const,
      commitIdentity: null,
      lastHead: null,
      createdAt: 0,
    },
  ];
  assert.equal(
    projectForRemote(projects, 'https://example.com/o/app')?.name,
    'app',
  );
  assert.equal(
    projectForRemote(projects, 'https://example.com/o/app2'),
    undefined,
  );
  // Only the host and path count, whichever way the remote is written.
  for (const remote of [
    'https://example.com/o/app.git',
    'https://someone:token@EXAMPLE.com/o/app/',
    'ssh://git@example.com/o/app.git',
    'ssh://git@Example.COM:2222/o/app',
    'ssh://git:secret@example.com/o/app.git',
    'git@example.com:o/app.git',
    'deploy@example.com:o/app/',
  ])
    assert.equal(projectForRemote(projects, remote)?.name, 'app', remote);
  const ssh = [{ ...projects[0]!, remoteUrl: 'git@Example.com:o/app.git' }];
  assert.equal(projectForRemote(ssh, 'https://example.com/o/app')?.name, 'app');
  // Another host, another path, or a path in another case is another project.
  for (const remote of [
    'https://example.org/o/app',
    'git@example.org:o/app.git',
    'ssh://git@example.com/o/App',
    'git@example.com:other/app.git',
    'ssh://git@example.com/o/app/extra',
  ])
    assert.equal(projectForRemote(projects, remote), undefined, remote);
  // Local paths are compared as they are.
  const local = [{ ...projects[0]!, remoteUrl: '/srv/git/app.git' }];
  assert.equal(projectForRemote(local, '/srv/git/app/')?.name, 'app');
  assert.equal(projectForRemote(local, '/srv/git/App'), undefined);
  assert.equal(
    projectForRemote(local, 'https://example.com/srv/git/app'),
    undefined,
  );
});

test('job.reply carries requirements written since the lead got its version, once', async (t) => {
  const f = await hubFixture(t);
  const { call } = toolsFixture(f);
  const runner = await f.connect(await f.register());
  runner.send({
    type: 'capacity',
    free: 2,
    maxJobs: 2,
    resources: { cpus: 2, diskFreeBytes: 1e10, memAvailableBytes: 1e10 },
  });
  const ticket = f.store.createTicket({
    kind: 'dev',
    title: 'Export',
    status: 'todo',
    parentId: null,
    project: null,
    originAdapterId: null,
    originChatId: null,
    originMessageId: null,
    visibility: 'owner',
    mixed: false,
    homeAdapterId: null,
    homeChatId: null,
    createdAt: 0,
    updatedAt: 0,
    closedAt: null,
  });
  const requirements = (body: string) =>
    f.store.addTicketArtifact({
      ticketId: ticket.id,
      kind: 'requirements',
      title: 'Export',
      body,
      blobSha256: null,
      approvedAt: null,
      approvedBy: null,
      createdAt: 0,
    })!;
  requirements('First version.');
  const job = f.startJob({
    ticketId: ticket.id,
    request: {
      agent: 'claude',
      base: 'main',
      branch: 'tsugimori/x',
      continue: null,
      delivery: 'pr',
      isolated: false,
      model: null,
      prompt: `Do it\n\n# Ticket #${ticket.id}: Export\n\n## Requirements v1: Export\n\nFirst version.`,
      query: false,
      repo: 'git@example.com:o/r.git',
    },
  });
  await runner.next('job.dispatch');
  runner.send({
    type: 'job.started',
    jobId: job.id,
    seq: 1,
    branch: 'tsugimori/x',
    baseSha: 'base',
    sessionId: 's',
  });
  let seq = 1;
  const ask = async (questionId: string) => {
    runner.send({
      type: 'job.question',
      jobId: job.id,
      seq: ++seq,
      questionId,
      text: 'The cache exists already; drop item 2?',
    });
    await f.until(
      () => jobQuestion(f.store, job.id)?.questionId === questionId,
    );
  };
  const reply = async (text: string) => {
    const after = runner.received.length;
    const replying = call('job.reply', { replies: [{ jobId: job.id, text }] });
    const sent = await runner.next('job.reply', after);
    runner.send({ type: 'done', requestId: sent.requestId });
    await replying;
    return String(sent.text);
  };
  // Nothing newer: the answer goes as written.
  await ask('q1');
  assert.equal(await reply('Keep going.'), 'Keep going.');
  // A version written for the lead's findings goes with the answer, once.
  requirements('Second version without item 2.');
  await ask('q2');
  const answer = await reply('Item 2 is dropped; see v2.');
  assert.match(
    answer,
    /^Item 2 is dropped; see v2\.\n\nRequirements v2 of #\d+ replace v1, which you work from\. Decide what of your work so far to keep, change or undo, and list it in your report\.\n\nChanges from v1:\n```diff\n--- a\/requirements\.md\n\+\+\+ b\/requirements\.md\n@@ -1,1 \+1,1 @@\n-First version\.\n\+Second version without item 2\.\n```\n\n# Ticket #\d+: Export\n[\s\S]*## Requirements v2: Export\n\nSecond version without item 2\./u,
  );
  await ask('q3');
  assert.equal(await reply('Yes.'), 'Yes.');
});

test('job.escalate sends a question the agent decides back to the lead, logged on the job’s ticket', async (t) => {
  const f = await hubFixture(t);
  const { call, escalated } = toolsFixture(f);
  const runner = await f.connect(await f.register());
  runner.send({
    type: 'capacity',
    free: 2,
    maxJobs: 2,
    resources: { cpus: 2, diskFreeBytes: 1e10, memAvailableBytes: 1e10 },
  });
  const ticket = f.store.createTicket({
    kind: 'dev',
    title: 'Export',
    status: 'todo',
    parentId: null,
    project: null,
    originAdapterId: null,
    originChatId: null,
    originMessageId: null,
    visibility: 'owner',
    mixed: false,
    homeAdapterId: null,
    homeChatId: null,
    createdAt: 0,
    updatedAt: 0,
    closedAt: null,
  });
  const job = f.startJob({ ticketId: ticket.id });
  await runner.next('job.dispatch');
  runner.send({
    type: 'job.started',
    jobId: job.id,
    seq: 1,
    branch: 'tsugimori/x',
    baseSha: 'base',
    sessionId: 's',
  });
  await f.until(() => f.store.getJob(job.id)?.status === 'running');
  runner.send({
    type: 'job.question',
    jobId: job.id,
    seq: 2,
    questionId: 'q1',
    text: 'Which API?',
  });
  await f.until(() => f.store.getJob(job.id)?.status === 'waiting_input');
  const decide = new RegExp(
    `decide it yourself, without asking the owner, answer the lead with job\\.reply, and log the decision in the decision log of #${ticket.id} with ticket\\.decide with autonomous: true\\.`,
    'u',
  );
  for (const args of [{}, { category: 'naming' }, { category: 'missing_info' }])
    await assert.rejects(
      call('job.escalate', { jobId: job.id, proposal: 'v2', ...args }),
      decide,
    );
  assert.deepEqual(escalated, []);
});

test('job.reply answers an open question as before; job.escalate and job.diff reach the runner', async (t) => {
  const f = await hubFixture(t);
  const { call, escalated } = toolsFixture(f);
  const runner = await f.connect(await f.register());
  runner.send({
    type: 'capacity',
    free: 2,
    maxJobs: 2,
    resources: { cpus: 2, diskFreeBytes: 1e10, memAvailableBytes: 1e10 },
  });
  const job = f.startJob();
  await runner.next('job.dispatch');
  runner.send({
    type: 'job.started',
    jobId: job.id,
    seq: 1,
    branch: 'tsugimori/x',
    baseSha: 'base',
    sessionId: 's',
  });
  await f.until(() => f.store.getJob(job.id)?.status === 'running');
  runner.send({
    type: 'job.question',
    jobId: job.id,
    seq: 2,
    questionId: 'q1',
    text: 'Which API?',
  });
  await f.until(() => f.store.getJob(job.id)?.status === 'waiting_input');
  // A question outside the categories for the owner is the agent's own call;
  // this job belongs to no ticket, so there is no decision log to name.
  const noTicket =
    /decide it yourself, without asking the owner, and answer the lead with job\.reply; the job belongs to no ticket, so there is no decision log to record it in\./u;
  for (const [args, pattern] of [
    [{}, /needs category, one of /u],
    [{}, noTicket],
    [{ category: 'naming' }, /"naming" is not one of them/u],
    [{ category: 'naming' }, noTicket],
    [{ category: 'missing_info' }, /needs checked[\s\S]*answer the lead/u],
    [{ category: 'no_direction' }, /job\.reply[\s\S]*ticket\.ask/u],
  ] as const)
    await assert.rejects(
      call('job.escalate', { jobId: job.id, proposal: 'v2', ...args }),
      pattern,
    );
  assert.deepEqual(escalated, []);
  const escalation = await call('job.escalate', {
    jobId: job.id,
    proposal: 'v2',
    category: 'cost',
  });
  assert.equal(escalation.escalated, true);
  assert.deepEqual(escalated, [{ proposal: 'v2', category: 'cost' }]);
  const replying = call('job.reply', {
    replies: [{ jobId: job.id, text: 'v2' }],
  });
  const sent = await runner.next('job.reply');
  assert.equal(sent.by, 'lead');
  assert.equal(sent.questionId, 'q1');
  runner.send({ type: 'done', requestId: sent.requestId });
  assert.deepEqual(await replying, {
    replies: [{ jobId: job.id, replied: true }],
  });
  assert.equal(f.store.jobEvents(job.id, { kinds: ['reply'] })[0]?.text, 'v2');
  // An answer is no supplement.
  assert.ok(!runner.received.some(({ type }) => type === 'job.supplement'));
  const diffing = call('job.diff', { jobId: job.id, offset: 10 });
  const asked = await runner.next('job.diff');
  assert.equal(asked.offset, 10);
  runner.send({
    type: 'diff.chunk',
    requestId: asked.requestId,
    text: 'diff --git a b hunter2',
    nextOffset: 20,
  });
  assert.deepEqual(await diffing, {
    jobId: job.id,
    diff: 'diff --git a b [REDACTED]',
    nextOffset: 20,
  });
});

test('runner summaries for job.list carry the revision and tool logins', async (t) => {
  const f = await hubFixture(t);
  const token = await f.register();
  await f.connect(token, {
    capabilities: { ...capabilities, tools: ['gh', 'glab'] },
  });
  const [runner] = f.hub.summaries();
  assert.equal(runner?.revision, 'sha-1');
  assert.deepEqual(runner?.tools, ['gh logged in', 'glab not logged in']);
});

const minute = 60_000;

/** A hub on a clock the test moves, with one running job on runner `box`. */
async function stallFixture(t: TestContext) {
  const clock = { now: Date.parse('2026-01-05T10:00:00.000Z') };
  const f = await hubFixture(t, { now: () => clock.now });
  const token = await f.register();
  const runner = await f.connect(token);
  runner.send({
    type: 'capacity',
    free: 2,
    maxJobs: 2,
    resources: { cpus: 2, diskFreeBytes: 1e10, memAvailableBytes: 1e10 },
  });
  const job = f.startJob({ ticketId: 34 });
  await runner.next('job.dispatch');
  let seq = 0;
  const event = (message: Record<string, unknown> & { type: string }) => {
    seq += 1;
    runner.send({ jobId: job.id, seq, ...message } as RunnerMessage);
    return seq;
  };
  event({
    type: 'job.started',
    branch: 'tsugimori/x',
    baseSha: 'base',
    sessionId: 's',
  });
  await f.until(() => f.store.getJob(job.id)?.status === 'running');
  let markers = 0;
  /** Sends one activity report and waits until the hub handled it. */
  const report = async (
    activity: Omit<RunnerJobActivity, 'jobId'>,
    socket = runner,
  ) => {
    socket.send({ type: 'activity', jobs: [{ jobId: job.id, ...activity }] });
    // Frames are handled in order: a log after it is traced once it is done.
    markers += 1;
    const marker = `runner.marker-${markers}`;
    socket.send({ type: 'log', level: 'info', event: `marker-${markers}` });
    await f.until(() => f.trace.recent.some(({ name }) => name === marker));
    // Let a wake the report started settle.
    await new Promise((resolve) => setTimeout(resolve, 20));
  };
  const stallWakes = () =>
    f.woken.filter(({ messageId }) => messageId.includes(':stall:'));
  return { clock, event, f, job, report, runner, stallWakes };
}

test('a running job without new output wakes its chat once per stall with the facts and keeps running', async (t) => {
  const { clock, event, f, job, report, stallWakes } = await stallFixture(t);
  event({ type: 'job.progress', at: clock.now, text: 'Running the checks' });
  await f.until(() =>
    f.progress.some(({ text }) => text === 'Running the checks'),
  );
  // Under 15 minutes nothing wakes, and under 2 minutes nothing is traced.
  await report({ quietMs: minute, stallId: '5', turnEnded: false });
  assert.ok(!f.trace.recent.some(({ name }) => name === 'runner.activity'));
  await report({ quietMs: 14 * minute, stallId: '5', turnEnded: false });
  assert.equal(stallWakes().length, 0);
  assert.ok(f.trace.recent.some(({ name }) => name === 'runner.activity'));
  await report({
    quietMs: 15 * minute,
    stallId: '5',
    turnEnded: true,
    command: {
      text: 'corepack pnpm check --token hunter2',
      runningMs: 32 * minute,
    },
    wakeInMs: 9 * minute,
  });
  await f.until(() => stallWakes().length === 1);
  const [wake] = stallWakes();
  assert.equal(wake!.messageId, `job:${job.id}:stall:5`);
  const text = wake!.text;
  assert.match(
    text,
    /^\[Runner job without new output\] fix it \(job [0-9a-f]{8}, runner box, ticket #34\) status=running no new output for 15:00/u,
  );
  assert.match(
    text,
    /Running: the command between the JOB_ACTIVITY_\w+ lines, for 32:00\./u,
  );
  assert.match(text, /Command: corepack pnpm check --token \[REDACTED\]/u);
  assert.doesNotMatch(text, /hunter2/u);
  assert.match(text, /The lead has ended its turn/u);
  assert.match(
    text,
    /The lead scheduled its next round for 2026-01-05T10:09:00\.000Z \(in 9:00\)\./u,
  );
  assert.match(text, /Last progress line: Running the checks/u);
  assert.match(text, /Planned next step: Review, then merge\./u);
  assert.match(text, /job\.cancel/u);
  assert.match(text, new RegExp(`job\\.start continue: ${job.id}`, 'u'));
  assert.match(text, /leave it and wait/u);
  // The job keeps running and its own wake marker is untouched.
  const running = f.store.getJob(job.id)!;
  assert.equal(running.status, 'running');
  assert.equal(running.notifiedAt, null);
  const stalled = f.store.jobEvents(job.id, { kinds: ['stalled'] });
  assert.equal(stalled.length, 1);
  assert.equal(stalled[0]!.data?.stallId, '5');
  // The same stall does not wake again.
  clock.now += 5 * minute;
  await report({ quietMs: 20 * minute, stallId: '5', turnEnded: true });
  assert.equal(stallWakes().length, 1);
  // New output, then another 15 minutes without: a new stall wakes again.
  event({ type: 'job.progress', at: clock.now, text: 'Fixing a test' });
  await f.until(() => f.progress.some(({ text }) => text === 'Fixing a test'));
  assert.equal(f.jobs.activity(f.store.getJob(job.id)!), undefined);
  await report({ quietMs: 15 * minute, stallId: '9', turnEnded: false });
  await f.until(() => stallWakes().length === 2);
  assert.match(
    stallWakes()[1]!.text,
    /Running: no command, tool call or subagent\./u,
  );
  assert.match(stallWakes()[1]!.text, /The lead has not ended its turn\./u);
  assert.doesNotMatch(stallWakes()[1]!.text, /scheduled its next round/u);
  // The job's end wakes as before, once.
  event({
    type: 'job.result',
    status: 'done',
    summary: 'All done',
    branch: 'tsugimori/x',
    baseSha: 'base',
    headSha: 'head',
    pushed: true,
    delivery: {
      mode: 'pr',
      ref: 'tsugimori/x',
      sha: 'head',
      url: 'https://github.com/o/r/pull/1',
    },
    commits: [{ sha: 'head', subject: 'fix: it' }],
    diffstat: { files: 1, insertions: 1, deletions: 0, perFile: [] },
    testTail: 'ok',
  });
  await f.until(() => f.woken.length === 3);
  assert.match(f.woken[2]!.text, /^\[Runner job finished\]/u);
  assert.equal(f.store.getJob(job.id)?.status, 'done');
  // A finished job takes no activity.
  await report({ quietMs: 30 * minute, stallId: '11', turnEnded: true });
  assert.equal(f.woken.length, 3);
  assert.equal(f.jobs.activity(f.store.getJob(job.id)!), undefined);
});

test('a stall that already woke does not wake again after a gateway or runner restart', async (t) => {
  const { f, job, report, stallWakes } = await stallFixture(t);
  await report({ quietMs: 16 * minute, stallId: '3', turnEnded: true });
  await f.until(() => stallWakes().length === 1);
  // A new gateway process: the stall's event is in the store.
  const woken: string[] = [];
  const restarted = new Jobs({
    locale: () => 'en',
    log: () => {},
    redact: (text) => text,
    store: f.store,
    trace: f.trace,
    wake: async (_job, _text, messageId) => {
      woken.push(messageId);
      return 'dispatched';
    },
  });
  t.after(() => restarted.close());
  restarted.recordActivity({
    jobId: job.id,
    quietMs: 17 * minute,
    stallId: '3',
    turnEnded: true,
  });
  await restarted.wakeStalled(job.id);
  assert.deepEqual(woken, []);
  // A restarted runner reports the same stall, timed on from its record.
  const token = await f.register('box');
  const again = await f.connect(token, {
    jobs: [
      {
        jobId: job.id,
        state: 'running',
        seq: 1,
        branch: 'tsugimori/x',
        sessionId: 's',
      },
    ],
  });
  await report({ quietMs: 18 * minute, stallId: '3', turnEnded: true }, again);
  assert.equal(stallWakes().length, 1);
  assert.equal(f.store.jobEvents(job.id, { kinds: ['stalled'] }).length, 1);
  // A wake the gateway dispatched but did not record yet is not repeated:
  // the chat already holds its message, so it counts as woken.
  const duplicate = new Jobs({
    locale: () => 'en',
    log: () => {},
    redact: (text) => text,
    store: f.store,
    trace: f.trace,
    wake: async () => ({ skipped: 'duplicate' }),
  });
  t.after(() => duplicate.close());
  duplicate.recordActivity({
    jobId: job.id,
    quietMs: 15 * minute,
    stallId: '4',
    turnEnded: false,
  });
  await duplicate.wakeStalled(job.id);
  const events = f.store.jobEvents(job.id, { kinds: ['stalled'] });
  assert.deepEqual(
    events.map(({ data }) => [data?.stallId, data?.skipped]),
    [
      ['3', undefined],
      ['4', 'duplicate'],
    ],
  );
});

test('queued and waiting jobs ignore activity; an answered job that stalls again wakes', async (t) => {
  const { clock, event, f, job, report, runner, stallWakes } =
    await stallFixture(t);
  event({ type: 'job.question', questionId: 'q1', text: 'Which API?' });
  await f.until(() => f.woken.length === 1);
  assert.equal(f.store.getJob(job.id)?.status, 'waiting_input');
  await report({ quietMs: 20 * minute, stallId: '2', turnEnded: true });
  assert.equal(stallWakes().length, 0);
  assert.equal(f.jobs.activity(f.store.getJob(job.id)!), undefined);
  assert.equal('activity' in f.jobs.view(f.store.getJob(job.id)!, true), false);
  const reply = f.hub.reply(f.store.getJob(job.id)!, {
    by: 'lead',
    questionId: 'q1',
    text: 'v2',
  });
  const sent = await runner.next('job.reply');
  runner.send({ type: 'done', requestId: sent.requestId });
  await reply;
  event({ type: 'job.resumed', cause: 'reply' });
  await f.until(() => f.store.getJob(job.id)?.status === 'running');
  clock.now += minute;
  await report({ quietMs: 15 * minute, stallId: '3', turnEnded: false });
  await f.until(() => stallWakes().length === 1);
  assert.equal(f.store.getJob(job.id)?.status, 'running');
  // A queued job is not running: no activity, no wake.
  const queued = f.startJob({
    request: { ...f.store.getJob(job.id)!.request!, branch: 'tsugimori/y' },
  });
  runner.send({
    type: 'activity',
    jobs: [
      {
        jobId: queued.id,
        quietMs: 30 * minute,
        stallId: '1',
        turnEnded: false,
      },
    ],
  });
  await report({ quietMs: 15 * minute, stallId: '3', turnEnded: false });
  assert.equal(f.jobs.activity(f.store.getJob(queued.id)!), undefined);
  assert.equal(stallWakes().length, 1);
});

test('job.get and job.list carry the activity of a running job; none without a report', async (t) => {
  const { clock, f, job, report } = await stallFixture(t);
  const context = {
    chat,
    principal: { adapterId: chat.adapterId, userId: 'owner' },
  } as never;
  const tool = (name: string) =>
    f.jobs.tools().find((item) => item.name === name)!;
  const get = async () =>
    (await tool('job.get').run({ jobId: job.id }, context)) as {
      activity?: unknown;
    };
  const list = async () =>
    (
      (await tool('job.list').run({}, context)) as {
        jobs: { activity?: unknown; jobId: string }[];
      }
    ).jobs.find(({ jobId }) => jobId === job.id);
  // A runner that does not report yet: nothing.
  assert.equal((await get()).activity, undefined);
  assert.equal((await list())?.activity, undefined);
  await report({
    quietMs: 6 * minute,
    stallId: '4',
    turnEnded: true,
    command: { text: 'corepack pnpm check', runningMs: 7 * minute },
    wakeInMs: 20 * minute,
  });
  // Aged by the time since the report arrived.
  clock.now += minute;
  const expected = {
    noOutputFor: '7:00',
    stalled: false,
    running: 'corepack pnpm check',
    runningFor: '8:00',
    turnEnded: true,
    nextRoundAt: '2026-01-05T10:20:00.000Z',
  };
  assert.deepEqual((await get()).activity, expected);
  assert.deepEqual((await list())?.activity, expected);
  clock.now += 9 * minute;
  const late = (await get()).activity as typeof expected;
  assert.equal(late.noOutputFor, '16:00');
  assert.equal(late.stalled, true);
});

/** `job.get` and the job's `job.list` entry, as the owner calls them. */
function jobTools(f: Awaited<ReturnType<typeof stallFixture>>) {
  const context = {
    chat,
    principal: { adapterId: chat.adapterId, userId: 'owner' },
  } as never;
  const tool = (name: string) =>
    f.f.jobs.tools().find((item) => item.name === name)!;
  const get = async () =>
    (await tool('job.get').run({ jobId: f.job.id }, context)) as Record<
      string,
      unknown
    >;
  const list = async () =>
    (
      (await tool('job.list').run({}, context)) as {
        jobs: (Record<string, unknown> & { jobId: string })[];
      }
    ).jobs.find(({ jobId }) => jobId === f.job.id);
  return { get, list };
}

test('job.get lists the lead’s running subagents with their task, tool, latest output and idle time; ended ones and job.list leave them out', async (t) => {
  const fixture = await stallFixture(t);
  const { clock, f, report, stallWakes } = fixture;
  const { get, list } = jobTools(fixture);
  const progress = f.progress.length;
  await report({
    quietMs: 0,
    stallId: '4',
    turnEnded: false,
    command: { text: 'Agent', runningMs: 6 * minute },
    subagents: [
      {
        title: 'Review the chat page',
        tool: 'corepack pnpm test:related --token hunter2',
        output: 'ok 12 - renders on phones',
        quietMs: 10_000,
      },
      { title: 'Search the docs', quietMs: 2 * minute },
      // Malformed entries from a runner are dropped.
      { title: 7, quietMs: 1 } as never,
      { title: 'No time' } as never,
    ],
  });
  clock.now += minute;
  const got = await get();
  assert.deepEqual(got.subagents, [
    {
      task: 'Review the chat page',
      tool: 'corepack pnpm test:related --token [REDACTED]',
      output: 'ok 12 - renders on phones',
      noActivityFor: '1:10',
    },
    { task: 'Search the docs', noActivityFor: '3:00' },
  ]);
  // The lead's activity keeps its fields and gains none.
  assert.deepEqual(got.activity, {
    noOutputFor: '1:00',
    stalled: false,
    running: 'Agent',
    runningFor: '7:00',
    turnEnded: false,
  });
  // job.list stays short: no subagents.
  const listed = await list();
  assert.equal(listed?.subagents, undefined);
  assert.deepEqual(listed?.activity, got.activity);
  // Subagent activity is neither posted to the chat nor a wake.
  assert.equal(f.progress.length, progress);
  assert.equal(f.woken.length, 0);
  assert.equal(stallWakes().length, 0);
  // Once they end, the runner reports none and none are listed.
  await report({ quietMs: 0, stallId: '5', turnEnded: false });
  assert.equal((await get()).subagents, undefined);
});

test('job.list shows a running job’s last progress line clipped to 120 characters and its age in minutes; a finished job shows none', async (t) => {
  const fixture = await stallFixture(t);
  const { clock, event, f, job } = fixture;
  const { get, list } = jobTools(fixture);
  // Before any progress there is none.
  assert.equal((await list())?.lastProgress, undefined);
  event({ type: 'job.progress', at: clock.now, text: 'Reading the code' });
  await f.until(() =>
    f.progress.some(({ text }) => text === 'Reading the code'),
  );
  const long = `Running the checks\n${'x'.repeat(200)}`;
  event({ type: 'job.progress', at: clock.now, text: long });
  await f.until(() => f.progress.some(({ text }) => text === long));
  clock.now += 7 * minute + 30_000;
  const listed = (await list())?.lastProgress as {
    minutesAgo: number;
    text: string;
  };
  assert.equal(listed.minutesAgo, 7);
  assert.equal([...listed.text].length, 120);
  assert.match(listed.text, /^Running the checks x+…$/u);
  // job.get keeps its progress lines as before, and has the same last line.
  const got = await get();
  assert.deepEqual(
    (got.progress as { text: string }[]).map(({ text }) => text),
    ['Reading the code', long],
  );
  assert.deepEqual(got.lastProgress, listed);
  event({
    type: 'job.result',
    status: 'done',
    summary: 'Done',
    branch: 'tsugimori/x',
    baseSha: 'base',
    headSha: 'head',
    pushed: false,
    commits: [],
    diffstat: { files: 0, insertions: 0, deletions: 0, perFile: [] },
    testTail: '',
  });
  await f.until(() => f.store.getJob(job.id)?.status === 'done');
  assert.equal((await list())?.lastProgress, undefined);
});

test('with subagent activity, a question still wakes the chat, the waiting job shows none, and the answer and cancel work as before', async (t) => {
  const fixture = await stallFixture(t);
  const { event, f, job, report, runner } = fixture;
  const { get } = jobTools(fixture);
  await report({
    quietMs: 0,
    stallId: '2',
    turnEnded: false,
    subagents: [{ title: 'Run the tests', quietMs: 0 }],
  });
  assert.ok((await get()).subagents);
  event({ type: 'job.question', questionId: 'q1', text: 'Which API?' });
  await f.until(() => f.woken.length === 1);
  assert.equal(f.store.getJob(job.id)?.status, 'waiting_input');
  assert.equal((await get()).subagents, undefined);
  const reply = f.hub.reply(f.store.getJob(job.id)!, {
    by: 'lead',
    questionId: 'q1',
    text: 'v2',
  });
  const sent = await runner.next('job.reply');
  runner.send({ type: 'done', requestId: sent.requestId });
  await reply;
  event({ type: 'job.resumed', cause: 'reply' });
  await f.until(() => f.store.getJob(job.id)?.status === 'running');
  await report({
    quietMs: 0,
    stallId: '3',
    turnEnded: false,
    subagents: [{ title: 'Run the tests', quietMs: 0 }],
  });
  assert.equal(await f.jobs.cancel(job.id, { wake: false }), true);
  await runner.next('job.cancel');
  assert.equal(f.store.getJob(job.id)?.status, 'cancelled');
  assert.equal((await get()).subagents, undefined);
  // A job cancelled by the agent does not wake its chat, as before.
  assert.equal(f.woken.length, 1);
});

/** The progress requests (supplements with `cause: stall`) sent to the job. */
function progressRequests(
  f: Awaited<ReturnType<typeof stallFixture>>['f'],
  jobId: string,
) {
  return f.store
    .jobEvents(jobId, { kinds: ['supplement'] })
    .filter(({ data }) => data?.cause === 'stall');
}

/** Answers every `job.supplement` request the runner gets, as a runner does. */
function acceptSupplements(
  runner: Awaited<ReturnType<typeof stallFixture>>['runner'],
) {
  const accepted: { supplementId: string; text: string }[] = [];
  let stopped = false;
  void (async () => {
    let after = 0;
    while (!stopped) {
      const sent = await runner.next('job.supplement', after);
      after = runner.received.indexOf(sent) + 1;
      if (stopped) return;
      accepted.push({ supplementId: sent.supplementId, text: sent.text });
      runner.send({ type: 'done', requestId: sent.requestId });
    }
  })();
  return {
    accepted,
    stop: () => {
      stopped = true;
    },
  };
}

test('a lead quiet for 5 minutes is asked once per stall for a progress line, by a supplement; the chat is neither told nor woken', async (t) => {
  const fixture = await stallFixture(t);
  const { clock, event, f, job, report, runner, stallWakes } = fixture;
  const { get } = jobTools(fixture);
  const { accepted, stop } = acceptSupplements(runner);
  t.after(stop);
  const progress = f.progress.length;
  // The lead runs a long command without reporting.
  const quiet = (minutes: number, stallId: string) =>
    report({
      quietMs: minutes * minute,
      stallId,
      turnEnded: false,
      command: { text: 'sleep 600', runningMs: minutes * minute },
    });
  for (let minutes = 1; minutes <= 4; minutes += 1) await quiet(minutes, '7');
  assert.equal(progressRequests(f, job.id).length, 0);
  await quiet(5, '7');
  await f.until(() => progressRequests(f, job.id).length === 1);
  assert.equal(accepted.length, 1);
  assert.equal(accepted[0]!.text, jobProgressRequest);
  assert.match(accepted[0]!.text, /what you are doing now and what is left/u);
  assert.equal(progressRequests(f, job.id)[0]!.data?.stallId, '7');
  // The same stall is not asked again.
  await quiet(6, '7');
  await quiet(9, '7');
  assert.equal(progressRequests(f, job.id).length, 1);
  // The lead's answer is an ordinary progress line, and ends the stall.
  event({
    type: 'job.progress',
    at: clock.now,
    text: 'Running the long test; left: the report',
  });
  await f.until(() =>
    f.progress.some(({ text }) => text?.startsWith('Running the long test')),
  );
  assert.equal(
    ((await get()).lastProgress as { text: string }).text,
    'Running the long test; left: the report',
  );
  // A new stall is asked only after another 5 quiet minutes.
  await quiet(1, '9');
  await quiet(4, '9');
  assert.equal(progressRequests(f, job.id).length, 1);
  await quiet(5, '9');
  await f.until(() => progressRequests(f, job.id).length === 2);
  // Neither the request nor the answer adds a chat message or a wake.
  assert.equal(f.progress.length, progress + 1);
  assert.equal(f.woken.length, 0);
  assert.equal(stallWakes().length, 0);
  // A request the lead had not got when the job ended is not listed as the
  // owner's in the end notice.
  assert.deepEqual(undeliveredSupplements(f.store, job.id), []);
});

test('a lead waiting 6 minutes on a subagent that keeps working is not asked, and job.list shows the subagent’s step', async (t) => {
  const fixture = await stallFixture(t);
  const { f, job, report, runner } = fixture;
  const { list } = jobTools(fixture);
  const { accepted, stop } = acceptSupplements(runner);
  t.after(stop);
  // The subagent's lines count as output, so the runner reports the lead as
  // quiet for under a minute each time while its Agent call runs on.
  for (let minutes = 1; minutes <= 6; minutes += 1)
    await report({
      quietMs: 20_000,
      stallId: String(10 + minutes),
      turnEnded: false,
      command: { text: 'Agent', runningMs: minutes * minute },
      subagents: [
        { title: 'Run the tests', tool: 'corepack pnpm test', quietMs: 20_000 },
      ],
    });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(progressRequests(f, job.id).length, 0);
  assert.equal(accepted.length, 0);
  assert.deepEqual((await list())?.lastProgress, {
    text: 'Run the tests: corepack pnpm test',
    minutesAgo: 0,
    by: 'subagent',
  });
});

test('job.list shows the step of the subagent active last when it came after the lead’s progress line, else the lead’s line', async (t) => {
  const fixture = await stallFixture(t);
  const { clock, event, f, report } = fixture;
  const { get, list } = jobTools(fixture);
  event({
    type: 'job.progress',
    at: clock.now,
    text: 'Handing the review to subagents',
  });
  await f.until(() =>
    f.progress.some(({ text }) => text === 'Handing the review to subagents'),
  );
  clock.now += 10 * minute;
  // Of two subagents, the one with the newest line; its open tool first.
  await report({
    quietMs: 0,
    stallId: '2',
    turnEnded: true,
    subagents: [
      { title: 'Review the console', tool: 'Read', quietMs: 4 * minute },
      {
        title: 'Review the chat page',
        tool: `corepack pnpm test:related ${'z'.repeat(200)}`,
        output: 'ok 3',
        quietMs: 2 * minute,
      },
    ],
  });
  clock.now += minute;
  const step = (await list())?.lastProgress as {
    by?: string;
    minutesAgo: number;
    text: string;
  };
  assert.equal(step.by, 'subagent');
  assert.equal(step.minutesAgo, 3);
  assert.equal([...step.text].length, 120);
  assert.match(
    step.text,
    /^Review the chat page: corepack pnpm test:related z+…$/u,
  );
  // job.get carries the same line next to the lead's own progress lines.
  const got = await get();
  assert.deepEqual(got.lastProgress, step);
  assert.deepEqual(
    (got.progress as { text: string }[]).map(({ text }) => text),
    ['Handing the review to subagents'],
  );
  // Without an open tool its latest output shows, else its task alone.
  await report({
    quietMs: 0,
    stallId: '3',
    turnEnded: true,
    subagents: [{ title: 'Review the chat page', output: 'ok 3', quietMs: 0 }],
  });
  assert.equal(
    ((await list())?.lastProgress as { text: string }).text,
    'Review the chat page: ok 3',
  );
  await report({
    quietMs: 0,
    stallId: '4',
    turnEnded: true,
    subagents: [{ title: 'Review the chat page', quietMs: 0 }],
  });
  assert.equal(
    ((await list())?.lastProgress as { text: string }).text,
    'Review the chat page',
  );
  // A progress line of the lead after the subagent's last line is shown.
  clock.now += minute;
  event({ type: 'job.progress', at: clock.now, text: 'Merging the reviews' });
  await f.until(() =>
    f.progress.some(({ text }) => text === 'Merging the reviews'),
  );
  await report({
    quietMs: 0,
    stallId: '5',
    turnEnded: false,
    subagents: [{ title: 'Review the chat page', quietMs: 30_000 }],
  });
  assert.deepEqual((await list())?.lastProgress, {
    text: 'Merging the reviews',
    minutesAgo: 0,
  });
  // Once the subagents have ended, the lead's line shows as before.
  clock.now += 2 * minute;
  await report({ quietMs: 2 * minute, stallId: '5', turnEnded: false });
  assert.deepEqual((await list())?.lastProgress, {
    text: 'Merging the reviews',
    minutesAgo: 2,
  });
});

test('a job that reports progress regularly is never asked', async (t) => {
  const { clock, event, f, job, report, runner } = await stallFixture(t);
  const { accepted, stop } = acceptSupplements(runner);
  t.after(stop);
  for (let minutes = 1; minutes <= 12; minutes += 1) {
    clock.now += minute;
    event({ type: 'job.progress', at: clock.now, text: `Step ${minutes}` });
    await f.until(() =>
      f.progress.some(({ text }) => text === `Step ${minutes}`),
    );
    // A progress line is the lead's output: each report starts a new stall.
    await report({
      quietMs: 30_000,
      stallId: String(minutes),
      turnEnded: false,
    });
  }
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(progressRequests(f, job.id).length, 0);
  assert.equal(accepted.length, 0);
});

test('a job waiting for an answer, or cancelled, is not asked; the answer, cancel and continue work as before', async (t) => {
  const { event, f, job, report, runner } = await stallFixture(t);
  const { accepted, stop } = acceptSupplements(runner);
  t.after(stop);
  event({ type: 'job.question', questionId: 'q1', text: 'Which API?' });
  await f.until(() => f.woken.length === 1);
  await report({ quietMs: 20 * minute, stallId: '2', turnEnded: true });
  assert.equal(progressRequests(f, job.id).length, 0);
  const reply = f.hub.reply(f.store.getJob(job.id)!, {
    by: 'lead',
    questionId: 'q1',
    text: 'v2',
  });
  const sent = await runner.next('job.reply');
  runner.send({ type: 'done', requestId: sent.requestId });
  await reply;
  // The answer goes as an answer, not a supplement.
  assert.equal(accepted.length, 0);
  event({ type: 'job.resumed', cause: 'reply' });
  await f.until(() => f.store.getJob(job.id)?.status === 'running');
  assert.equal(await f.jobs.cancel(job.id, { wake: false }), true);
  await runner.next('job.cancel');
  await report({ quietMs: 20 * minute, stallId: '3', turnEnded: false });
  assert.equal(progressRequests(f, job.id).length, 0);
  assert.equal(accepted.length, 0);
  // The cancelled job can be continued as before.
  const { call } = toolsFixture(f);
  const more = (await call('job.start', {
    jobs: [{ label: 'more', prompt: 'More', continue: job.id }],
  })) as { jobs: { error?: string; jobId?: string }[] };
  assert.equal(more.jobs[0]?.error, undefined);
  assert.equal(
    f.store.getJob(more.jobs[0]!.jobId!)?.request?.continue?.jobId,
    job.id,
  );
});

const otherChat = { adapterId: 'fake-main', chatId: 'other-room' };

/**
 * A connected runner with one running job (`blocker`, in `chat` unless
 * `blockerChat` says otherwise) and helpers that queue more jobs on it with a
 * runner-side reason, as when the runner holds them for an update.
 */
async function queueFixture(
  t: TestContext,
  { blockerChat = chat }: { blockerChat?: typeof chat } = {},
) {
  const clock = { now: Date.parse('2026-01-05T10:00:00.000Z') };
  const f = await hubFixture(t, { now: () => clock.now });
  const token = await f.register();
  const runner = await f.connect(token);
  runner.send({
    type: 'capacity',
    free: 4,
    maxJobs: 4,
    resources: { cpus: 2, diskFreeBytes: 1e10, memAvailableBytes: 1e10 },
  });
  const seqs = new Map<string, number>();
  const event = (
    jobId: string,
    message: Record<string, unknown> & { type: string },
  ) => {
    const seq = (seqs.get(jobId) ?? 0) + 1;
    seqs.set(jobId, seq);
    runner.send({ jobId, seq, ...message } as RunnerMessage);
    return seq;
  };
  /**
   * Waits for the gateway's ack of a job event: it acks once it applied the
   * event, so the ack is the last message that event causes.
   */
  const acked = (jobId: string, seq: number) =>
    f.until(() =>
      runner.received.some(
        (message) =>
          message.type === 'ack' &&
          message.jobId === jobId &&
          message.seq === seq,
      ),
    );
  let branches = 0;
  /** Starts a job that the runner takes and either runs or queues. */
  const dispatched = async (
    label: string,
    owner = chat,
    reason: null | { code: string; detail?: string } = {
      code: 'updating',
      detail: 'abcdef1234567890',
    },
  ) => {
    const after = runner.received.length;
    branches += 1;
    const job = f.startJob(
      {
        label,
        request: {
          agent: 'claude',
          base: 'main',
          branch: `tsugimori/q${branches}`,
          continue: null,
          delivery: 'pr',
          isolated: false,
          model: null,
          prompt: 'Do it',
          query: false,
          repo: 'git@example.com:o/r.git',
        },
      },
      owner,
    );
    const dispatch = await runner.next('job.dispatch', after);
    assert.equal(dispatch.jobId, job.id);
    // The hub handles frames concurrently: wait for each event's own ack.
    const sent = [event(job.id, { type: 'job.accepted' })];
    if (reason) sent.push(event(job.id, { type: 'job.queued', reason }));
    for (const seq of sent) await acked(job.id, seq);
    if (reason)
      assert.equal(f.store.getJob(job.id)?.stateReason?.code, reason.code);
    return job;
  };
  const start = async (jobId: string) => {
    await acked(
      jobId,
      event(jobId, {
        type: 'job.started',
        branch: 'tsugimori/x',
        baseSha: 'base',
        sessionId: `s-${jobId}`,
      }),
    );
    assert.equal(f.store.getJob(jobId)?.status, 'running');
  };
  const blocker = await dispatched('long running job', blockerChat, null);
  await start(blocker.id);
  // The hub starts queue wakes without awaiting them; keep each one so a
  // check can wait for exactly the wakes it started.
  const wakes: Promise<void>[] = [];
  const wakeQueued = f.jobs.wakeQueued.bind(f.jobs);
  f.jobs.wakeQueued = (group) => {
    const wake = wakeQueued(group);
    wakes.push(wake);
    return wake;
  };
  /** Runs the hub's queue check and waits for the wakes it started. */
  const check = async () => {
    f.hub.wakeQueued();
    await Promise.all(wakes.splice(0));
  };
  const queueWakes = () =>
    f.woken.filter(({ messageId }) => messageId.endsWith(':queued'));
  return {
    blocker,
    check,
    clock,
    dispatched,
    event,
    f,
    queueWakes,
    runner,
    start,
  };
}

test('jobs held by a runner update wake their chat once, listing every job queued for that cause', async (t) => {
  const { blocker, check, clock, dispatched, f, queueWakes } =
    await queueFixture(t);
  // As in the incident: one job holds the runner's update, two jobs queue
  // behind it minutes apart.
  clock.now += 65 * minute;
  const first = await dispatched('first queued');
  clock.now += 5 * minute;
  const second = await dispatched('second queued');
  clock.now += 9 * minute;
  await check();
  assert.equal(queueWakes().length, 0);
  // The first job has waited 15 minutes: one wake lists both.
  clock.now += minute;
  await check();
  assert.equal(queueWakes().length, 1);
  const [wake] = queueWakes();
  assert.equal(wake!.job.id, first.id);
  assert.equal(wake!.messageId, `job:${first.id}:queued`);
  const text = wake!.text;
  assert.match(
    text,
    /^\[Runner jobs queued\] 2 jobs of this chat queued on runner box, the longest for 15:00/u,
  );
  assert.match(
    text,
    /Cause: runner box has an update to abcdef1 waiting and starts no new job until the jobs that hold it, listed below, have ended\./u,
  );
  assert.ok(
    text.includes(
      `- first queued (job ${shortJobId(first.id)}, runner box) queued for 15:00`,
    ),
  );
  assert.ok(
    text.includes(
      `- second queued (job ${shortJobId(second.id)}, runner box) queued for 10:00`,
    ),
  );
  // The holding job is of this chat: its ID and active time.
  assert.ok(
    text.includes(
      `- long running job (job ${shortJobId(blocker.id)}, runner box) status=running running for 1:20:00`,
    ),
  );
  assert.doesNotMatch(text, /another chat/u);
  assert.deepEqual(
    [first, second].map(
      ({ id }) => f.store.jobEvents(id, { kinds: ['queue_wake'] }).length,
    ),
    [1, 1],
  );
  assert.ok(
    f.trace.recent.some(
      ({ attrs, name }) =>
        name === 'job.wake' &&
        attrs.cause === 'queued' &&
        attrs.reason === 'updating' &&
        attrs.outcome === 'dispatched',
    ),
  );
  // Waiting on does not wake again, the second job's 15 minutes included.
  clock.now += 25 * minute;
  await check();
  assert.equal(queueWakes().length, 1);
  // A job queued after the wake wakes once it has waited 15 minutes, alone.
  const third = await dispatched('third queued');
  clock.now += 14 * minute;
  await check();
  assert.equal(queueWakes().length, 1);
  clock.now += minute;
  await check();
  assert.equal(queueWakes().length, 2);
  const later = queueWakes()[1]!;
  assert.equal(later.messageId, `job:${third.id}:queued`);
  assert.match(later.text, /^\[Runner jobs queued\] 1 job of this chat/u);
  assert.ok(later.text.includes(shortJobId(third.id)));
  assert.ok(!later.text.includes(shortJobId(first.id)));
  assert.ok(!later.text.includes(shortJobId(second.id)));
});

test('a queue wake does not repeat after a gateway restart and retries when deferred', async (t) => {
  const { check, clock, dispatched, f, queueWakes } = await queueFixture(t);
  const job = await dispatched('queued job');
  clock.now += 15 * minute;
  // Deferred, such as while the gateway is updating: nothing is recorded.
  const deferred = new Jobs({
    locale: () => 'en',
    log: () => {},
    now: () => clock.now,
    redact: (text) => text,
    store: f.store,
    trace: f.trace,
    wake: async () => 'deferred',
  });
  t.after(() => deferred.close());
  const group = {
    holders: [],
    queued: [{ job: f.store.getJob(job.id)!, waitedMs: 15 * minute }],
    reason: f.store.getJob(job.id)!.stateReason,
    runnerId: 'box',
  };
  await deferred.wakeQueued(group);
  assert.equal(f.store.jobEvents(job.id, { kinds: ['queue_wake'] }).length, 0);
  await check();
  assert.equal(queueWakes().length, 1);
  // A new gateway process sees the recorded wake.
  const woken: string[] = [];
  const restarted = new Jobs({
    locale: () => 'en',
    log: () => {},
    redact: (text) => text,
    store: f.store,
    trace: f.trace,
    wake: async (_job, _text, messageId) => {
      woken.push(messageId);
      return 'dispatched';
    },
  });
  t.after(() => restarted.close());
  assert.equal(restarted.queueWoken(job.id), true);
  await restarted.wakeQueued(group);
  assert.deepEqual(woken, []);
});

test('each chat is woken alone about its queued jobs; another chat’s job shows no ID or content', async (t) => {
  const { blocker, check, clock, dispatched, queueWakes } = await queueFixture(
    t,
    { blockerChat: otherChat },
  );
  clock.now += 30 * minute;
  const mine = await dispatched('my secret label');
  const theirs = await dispatched('their secret label', otherChat);
  clock.now += 15 * minute;
  await check();
  assert.equal(queueWakes().length, 2);
  const wakeOf = (job: JobRecord) =>
    queueWakes().find((wake) => wake.job.id === job.id)!;
  const room = wakeOf(mine);
  assert.equal(room.job.chatId, chat.chatId);
  assert.match(room.text, /^\[Runner jobs queued\] 1 job of this chat/u);
  assert.ok(
    room.text.includes(
      '- a job of another chat, status=running running for 45:00',
    ),
  );
  for (const hidden of [
    blocker.id,
    shortJobId(blocker.id),
    'long running job',
    theirs.id,
    shortJobId(theirs.id),
    'their secret label',
  ])
    assert.ok(!room.text.includes(hidden), hidden);
  const other = wakeOf(theirs);
  assert.equal(other.job.chatId, otherChat.chatId);
  assert.ok(
    other.text.includes(
      `- long running job (job ${shortJobId(blocker.id)}, runner box) status=running running for 45:00`,
    ),
  );
  for (const hidden of [mine.id, shortJobId(mine.id), 'my secret label'])
    assert.ok(!other.text.includes(hidden), hidden);
});

test('a job that starts within 15 minutes of queueing does not wake', async (t) => {
  const { check, clock, dispatched, f, queueWakes, start } =
    await queueFixture(t);
  const job = await dispatched('soon started');
  clock.now += 14 * minute;
  await start(job.id);
  clock.now += 30 * minute;
  await check();
  assert.equal(queueWakes().length, 0);
  assert.equal(f.store.jobEvents(job.id, { kinds: ['queue_wake'] }).length, 0);
});

test('a cancelled queued job does not wake; one still queued on an offline runner does, with the cause', async (t) => {
  const clock = { now: Date.parse('2026-01-05T10:00:00.000Z') };
  const f = await hubFixture(t, { now: () => clock.now });
  await f.register();
  const cancelled = f.startJob({ label: 'cancelled job' });
  clock.now += 10 * minute;
  await f.hub.cancel(f.store.getJob(cancelled.id)!, { wake: false });
  clock.now += 20 * minute;
  f.hub.wakeQueued();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(f.woken.length, 0);
  // A job left queued on the offline runner wakes, without the cancelled one.
  const waiting = f.startJob({
    label: 'waiting job',
    request: {
      ...f.store.getJob(cancelled.id)!.request!,
      branch: 'tsugimori/w',
    },
  });
  clock.now += 15 * minute;
  f.hub.wakeQueued();
  await f.until(() => f.woken.length === 1);
  const [wake] = f.woken;
  assert.equal(wake!.job.id, waiting.id);
  assert.match(
    wake!.text,
    /Cause: runner box is not connected to the gateway\./u,
  );
  assert.doesNotMatch(wake!.text, /Holding the runner/u);
  assert.ok(!wake!.text.includes(shortJobId(cancelled.id)));
  assert.ok(!wake!.text.includes('cancelled job'));
});

test('a queue wake leaves status messages, job.get and job.list as they were', async (t) => {
  const { check, clock, dispatched, f, queueWakes } = await queueFixture(t);
  const job = await dispatched('queued job');
  clock.now += 15 * minute;
  const context = {
    chat,
    principal: { adapterId: chat.adapterId, userId: 'owner' },
  } as never;
  const tool = (name: string) =>
    f.jobs.tools().find((item) => item.name === name)!;
  const shown = async () => ({
    get: await tool('job.get').run({ jobId: job.id }, context),
    list: await tool('job.list').run({}, context),
  });
  const before = await shown();
  const progress = f.progress.length;
  await check();
  assert.equal(queueWakes().length, 1);
  assert.deepEqual(await shown(), before);
  assert.equal(f.progress.length, progress);
  const stored = f.store.getJob(job.id)!;
  assert.equal(stored.status, 'queued');
  assert.equal(stored.notifiedAt, null);
});

test('a queue wake changes nothing on the runner: the holding job runs on and the queued jobs keep their reason', async (t) => {
  const { blocker, check, clock, dispatched, f, queueWakes, runner } =
    await queueFixture(t);
  const job = await dispatched('queued job');
  const sent = runner.received.length;
  clock.now += 20 * minute;
  await check();
  assert.equal(queueWakes().length, 1);
  assert.deepEqual(runner.received.slice(sent), []);
  assert.equal(f.store.getJob(blocker.id)?.status, 'running');
  assert.deepEqual(f.store.getJob(job.id)?.stateReason, {
    code: 'updating',
    detail: 'abcdef1234567890',
  });
  assert.equal(f.store.getJob(job.id)?.status, 'queued');
});

test('stall, question and end wakes stay as they were next to queue wakes', async (t) => {
  const {
    blocker,
    check,
    clock,
    dispatched,
    event,
    f,
    queueWakes,
    runner,
    start,
  } = await queueFixture(t);
  const job = await dispatched('queued job');
  clock.now += 15 * minute;
  await check();
  assert.equal(queueWakes().length, 1);
  // The holding job stalls: its stall wake is as before.
  runner.send({
    type: 'activity',
    jobs: [
      {
        jobId: blocker.id,
        quietMs: 15 * minute,
        stallId: '1',
        turnEnded: false,
      },
    ],
  });
  await f.until(() =>
    f.woken.some(({ messageId }) => messageId === `job:${blocker.id}:stall:1`),
  );
  // It ends: its end wakes as before.
  event(blocker.id, {
    type: 'job.result',
    status: 'done',
    summary: 'All done',
    branch: 'tsugimori/x',
    baseSha: 'base',
    headSha: 'head',
    pushed: true,
    delivery: { mode: 'pr', ref: 'tsugimori/x', sha: 'head' },
    commits: [{ sha: 'head', subject: 'fix: it' }],
    diffstat: { files: 1, insertions: 1, deletions: 0, perFile: [] },
    testTail: 'ok',
  });
  await f.until(() =>
    f.woken.some(
      ({ job: woken, text }) =>
        woken.id === blocker.id && text.startsWith('[Runner job finished]'),
    ),
  );
  // The queued job starts and asks: its question wakes as before.
  await start(job.id);
  event(job.id, { type: 'job.question', questionId: 'q1', text: 'Which?' });
  await f.until(() =>
    f.woken.some(
      ({ job: woken, text }) =>
        woken.id === job.id && text.startsWith('[Runner job question]'),
    ),
  );
  assert.deepEqual(
    f.woken.map(({ job: woken, messageId }) => [
      woken.id === blocker.id ? 'blocker' : 'queued',
      messageId.replace(/^job:[^:]+:/u, ''),
    ]),
    [
      ['queued', 'queued'],
      ['blocker', 'stall:1'],
      [
        'blocker',
        String(f.store.jobEvents(blocker.id, { kinds: ['state'] }).at(-1)!.seq),
      ],
      [
        'queued',
        String(f.store.jobEvents(job.id, { kinds: ['question'] }).at(-1)!.seq),
      ],
    ],
  );
  // A started job is no longer queued: no further queue wake.
  clock.now += 30 * minute;
  await check();
  assert.equal(queueWakes().length, 1);
});

const execResult = (
  requestId: string,
  overrides: Partial<Extract<RunnerMessage, { type: 'exec.result' }>> = {},
): RunnerMessage => ({
  type: 'exec.result',
  requestId,
  exitCode: 0,
  timedOut: false,
  stdout: '',
  stdoutBytes: 0,
  stdoutTruncated: false,
  stderr: '',
  stderrBytes: 0,
  stderrTruncated: false,
  ...overrides,
});

test('runner.exec in a group returns the redacted output with the cut noted, while the lead slots are full', async (t) => {
  const f = await hubFixture(t);
  const { call } = toolsFixture(f);
  f.store.ensureChat({ ...chat, kind: 'group', title: 'Team' }, true);
  const token = await f.register();
  const runner = await f.connect(token);
  // Every lead slot is taken and a job waits: direct runs do not use them.
  runner.send({
    type: 'capacity',
    free: 0,
    maxJobs: 2,
    resources: { cpus: 2, diskFreeBytes: 1e10, memAvailableBytes: 1e10 },
  });
  const waiting = f.startJob();
  assert.equal(f.store.getJob(waiting.id)?.stateReason?.code, 'runner_busy');
  const pending = call('runner.exec', {
    host: 'openclaw@10.0.0.3:2222',
    command: 'uptime && cat ~/.ssh/id',
  });
  const request = await runner.next('runner.exec');
  assert.equal(request.destination, 'openclaw@10.0.0.3');
  assert.equal(request.port, 2222);
  assert.equal(request.command, 'uptime && cat ~/.ssh/id');
  assert.equal(request.timeoutMs, 60_000);
  runner.send(
    execResult(request.requestId, {
      exitCode: 3,
      stdout:
        ' 10:00 up 3 days\nhunter2\n-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk',
      stdoutBytes: 70_000,
      stdoutTruncated: true,
      stderr: 'warning',
      stderrBytes: 7,
    }),
  );
  const result = await pending;
  assert.deepEqual(result, {
    runner: 'box',
    exitCode: 3,
    timedOut: false,
    stdout:
      ' 10:00 up 3 days\n[REDACTED]\n[REDACTED]\n[cut: first 65536 of 70000 bytes]',
    stderr: 'warning',
    stdoutBytes: 70_000,
    stderrBytes: 7,
    stdoutTruncated: true,
  });
  // Nothing about the call started a runner job.
  assert.equal(f.store.activeRunnerJobs('box').length, 1);
});

test('runner.exec refuses unsafe hosts and fails at once when the runner is busy, offline or too old', async (t) => {
  const f = await hubFixture(t);
  const { call } = toolsFixture(f);
  const m = systemMessages('en').jobs;
  const token = await f.register();
  for (const host of [
    '-oProxyCommand=touch /tmp/x',
    'openclaw@10.0.0.3 -oProxyCommand=x',
    'openclaw@10.0.0.3\tx',
  ])
    await assert.rejects(call('runner.exec', { host, command: 'uptime' }), {
      message: m.execBadHost(true),
    });
  await assert.rejects(
    call('runner.exec', { host: '10.0.0.3', command: 'uptime' }),
    { message: m.execBadHost(false) },
  );
  // Offline: an error at once, not a wait.
  await assert.rejects(
    call('runner.exec', { host: 'openclaw@10.0.0.3', command: 'uptime' }),
    { message: m.runnerOffline('box') },
  );
  const runner = await f.connect(token);
  const before = runner.received.length;
  const pending = call('runner.exec', {
    host: 'openclaw@10.0.0.3',
    command: 'uptime',
    timeoutMs: 5_000,
  });
  const request = await runner.next('runner.exec', before);
  assert.equal(request.timeoutMs, 5_000);
  runner.send({
    type: 'error',
    requestId: request.requestId,
    code: 'exec_busy',
    message: '2 direct runs are already running on this runner',
  });
  await assert.rejects(pending, { message: m.execBusy('box', 2) });
  // The unsafe hosts never reached the runner.
  assert.equal(
    runner.received.filter(({ type }) => type === 'runner.exec').length,
    1,
  );
  // A runner from before runner.exec is told to update first.
  f.store.saveRunner({ ...f.store.getRunner('box')!, protocol: 1 });
  await assert.rejects(
    call('runner.exec', { host: 'openclaw@10.0.0.3', command: 'uptime' }),
    { message: m.execNeedsUpdate('box') },
  );
});

test('an owner answer from the admin console reaches the job like a reply in the chat', async (t) => {
  const f = await hubFixture(t);
  const runner = await f.connect(await f.register());
  runner.send({
    type: 'capacity',
    free: 2,
    maxJobs: 2,
    resources: { cpus: 2, diskFreeBytes: 1e10, memAvailableBytes: 1e10 },
  });
  const job = f.startJob();
  await runner.next('job.dispatch');
  runner.send({
    type: 'job.started',
    jobId: job.id,
    seq: 1,
    branch: 'tsugimori/x',
    baseSha: 'base',
    sessionId: 's',
  });
  runner.send({
    type: 'job.question',
    jobId: job.id,
    seq: 2,
    questionId: 'q1',
    text: 'Which API?',
    options: ['v1', 'v2'],
  });
  await f.until(() => f.store.getJob(job.id)?.status === 'waiting_input');
  const relay = new RunnerRelay({
    hub: f.hub,
    jobs: f.jobs,
    locale: () => 'en',
    log: () => {},
    store: f.store,
    trace: f.trace,
  } as unknown as ConstructorParameters<typeof RunnerRelay>[0]);
  const answering = relay.answer(job.id, 'q1', 'v2', 'web');
  const sent = await runner.next('job.reply');
  assert.equal(sent.by, 'owner');
  assert.equal(sent.questionId, 'q1');
  assert.equal(sent.text, 'v2');
  runner.send({ type: 'done', requestId: sent.requestId });
  assert.equal(await answering, true);
  const [reply] = f.store.jobEvents(job.id, { kinds: ['reply'] });
  assert.equal(reply?.text, 'v2');
  assert.deepEqual(reply?.data, {
    questionId: 'q1',
    by: 'owner',
    source: 'web',
  });
});

test('an agents report updates the runner’s stored login state without asking a logged-in runner to log in', async (t) => {
  const f = await hubFixture(t);
  const token = await f.register();
  const runner = await f.connect(token, {
    capabilities: {
      ...capabilities,
      agents: [{ kind: 'claude', login: 'ok', loginExpiresAt: 1_000 }],
    },
  });
  const agents = [
    { kind: 'claude' as const, login: 'ok' as const, loginExpiresAt: 2_000 },
  ];
  runner.send({ type: 'agents', agents });
  await f.until(
    () => f.hub.capabilities('box')?.agents[0]?.loginExpiresAt === 2_000,
  );
  assert.deepEqual(
    (f.store.getRunner('box')?.capabilities as { agents?: unknown }).agents,
    agents,
  );
  assert.equal(
    runner.received.some(({ type }) => type === 'login.start'),
    false,
  );
});

test('a changed gateway login asks only the connected gateway-host runner to report again, and its new login is what /runner show reads', async (t) => {
  const f = await hubFixture(t);
  // Not connected: asking is skipped without an error.
  await f.register('host', true);
  assert.equal(f.hub.checkLocalAgents(), 0);
  const host = await f.connect(await f.register('host', true), {
    capabilities: {
      ...capabilities,
      agents: [
        {
          kind: 'claude',
          login: 'shared',
          auth: { source: 'gateway', type: 'api-key', prefix: 'sk-ant-api' },
        },
      ],
    },
  });
  const far = await f.connect(await f.register('far'));
  assert.equal(f.hub.checkLocalAgents(), 1);
  await host.next('agents.check');
  const agents = [
    {
      kind: 'claude' as const,
      login: 'shared' as const,
      auth: { source: 'gateway' as const, type: 'subscription' as const },
    },
  ];
  host.send({ type: 'agents', agents });
  await f.until(
    () => f.hub.capabilities('host')?.agents[0]?.auth?.type === 'subscription',
  );
  assert.deepEqual(
    (f.store.getRunner('host')?.capabilities as { agents?: unknown }).agents,
    agents,
  );
  // A runner on another machine keeps its own login and is not asked.
  assert.equal(
    far.received.some(({ type }) => type === 'agents.check'),
    false,
  );
  assert.ok(
    f.trace.recent.some(
      ({ attrs, name }) => name === 'runner.agents_check' && attrs.asked === 1,
    ),
  );
});

test('a job session records the CLI credential source in the job trace and log, never a key', async (t) => {
  const f = await hubFixture(t);
  const token = await f.register();
  const runner = await f.connect(token);
  runner.send({
    type: 'capacity',
    free: 2,
    maxJobs: 2,
    resources: { cpus: 2, diskFreeBytes: 1e10, memAvailableBytes: 1e10 },
  });
  const job = f.startJob();
  await runner.next('job.dispatch');
  runner.send({
    type: 'job.started',
    jobId: job.id,
    seq: 1,
    branch: 'tsugimori/x',
    baseSha: 'base',
    sessionId: null,
  });
  for (const [seq, apiKeySource] of [
    [2, 'ANTHROPIC_API_KEY'],
    [3, 'none'],
    [4, 'unknown'],
  ] as const)
    runner.send({
      type: 'job.session',
      jobId: job.id,
      seq,
      sessionId: 's',
      apiKeySource,
    });
  await f.until(
    () => f.trace.recent.filter(({ name }) => name === 'job.auth').length === 3,
  );
  assert.deepEqual(
    f.trace.recent
      .filter(({ name }) => name === 'job.auth')
      .map(({ attrs }) => [attrs.jobId, attrs.runnerId, attrs.apiKeySource]),
    [
      [job.id, 'box', 'ANTHROPIC_API_KEY'],
      [job.id, 'box', 'none'],
      [job.id, 'box', 'unknown'],
    ],
  );
  assert.deepEqual(
    f.logs
      .filter((entry) => entry.event === 'job.auth')
      .map((entry) => (entry.attrs as { apiKeySource: string }).apiKeySource),
    ['ANTHROPIC_API_KEY', 'none', 'unknown'],
  );
});

test('a paused job waits for an answer with its pause reason as the question and resumes with a reply', async (t) => {
  const f = await hubFixture(t);
  const token = await f.register();
  const runner = await f.connect(token);
  runner.send({
    type: 'capacity',
    free: 2,
    maxJobs: 2,
    resources: { cpus: 2, diskFreeBytes: 1e10, memAvailableBytes: 1e10 },
  });
  const job = f.startJob();
  // A job that is not running yet cannot be paused.
  assert.equal(
    await f.hub.pause(f.store.getJob(job.id)!, 'Stop'),
    'not_running',
  );
  await runner.next('job.dispatch');
  runner.send({
    type: 'job.started',
    jobId: job.id,
    seq: 1,
    branch: 'tsugimori/x',
    baseSha: 'base',
    sessionId: 's',
  });
  await f.until(() => f.store.getJob(job.id)?.status === 'running');
  const before = runner.received.length;
  const paused = f.hub.pause(f.store.getJob(job.id)!, 'Fix covers one case');
  const sent = await runner.next('job.pause', before);
  assert.equal(sent.jobId, job.id);
  assert.equal(sent.reason, 'Fix covers one case');
  runner.send({ type: 'done', requestId: sent.requestId });
  assert.equal(await paused, 'paused');
  // The runner reports the pause as a question; the job waits, nothing ends.
  runner.send({
    type: 'job.question',
    jobId: job.id,
    seq: 2,
    questionId: 'pause-1',
    text: 'Fix covers one case',
  });
  await f.until(() => f.store.getJob(job.id)?.status === 'waiting_input');
  const reply = f.hub.reply(f.store.getJob(job.id)!, {
    by: 'lead',
    questionId: 'pause-1',
    text: 'Go on with v2',
  });
  const answer = await runner.next('job.reply');
  runner.send({ type: 'done', requestId: answer.requestId });
  await reply;
  // A runner from before job.pause is not asked.
  f.store.saveRunner({ ...f.store.getRunner('box')!, protocol: 2 });
  runner.send({ type: 'job.resumed', jobId: job.id, seq: 3, cause: 'reply' });
  await f.until(() => f.store.getJob(job.id)?.status === 'running');
  assert.equal(
    await f.hub.pause(f.store.getJob(job.id)!, 'Again'),
    'needs_update',
  );
});

/** A finished job's result, as a runner reports it. */
const doneResult = {
  status: 'done' as const,
  summary: 'All done',
  branch: 'tsugimori/x',
  baseSha: 'base',
  headSha: 'head',
  pushed: false,
  delivery: null,
  commits: [],
  diffstat: { files: 0, insertions: 0, deletions: 0, perFile: [] },
  testTail: '',
};

/** A hub with tools and one job running on a connected runner. */
async function runningJob(t: TestContext, hello: { protocol?: number } = {}) {
  const f = await hubFixture(t);
  const tools = toolsFixture(f);
  const runner = await f.connect(await f.register(), hello);
  runner.send({
    type: 'capacity',
    free: 2,
    maxJobs: 2,
    resources: { cpus: 2, diskFreeBytes: 1e10, memAvailableBytes: 1e10 },
  });
  const job = f.startJob();
  await runner.next('job.dispatch');
  runner.send({
    type: 'job.started',
    jobId: job.id,
    seq: 1,
    branch: 'tsugimori/x',
    baseSha: 'base',
    sessionId: 's',
  });
  await f.until(() => f.store.getJob(job.id)?.status === 'running');
  return { ...tools, f, job, runner };
}

test('job.reply hands a running job a supplement without stopping it, and records when the lead got it', async (t) => {
  const { call, f, job, runner } = await runningJob(t);
  const replying = call('job.reply', {
    replies: [{ jobId: job.id, text: 'The owner answered: use blue.' }],
  });
  const sent = await runner.next('job.supplement');
  assert.equal(sent.jobId, job.id);
  assert.equal(sent.text, 'The owner answered: use blue.');
  runner.send({ type: 'done', requestId: sent.requestId });
  assert.deepEqual(await replying, {
    replies: [{ jobId: job.id, supplemented: true }],
  });
  const [recorded] = f.store.jobEvents(job.id, { kinds: ['supplement'] });
  assert.equal(recorded?.text, 'The owner answered: use blue.');
  assert.equal(recorded?.data?.supplementId, sent.supplementId);
  assert.equal(recorded?.data?.via, 'sent');
  // Nothing stops, cancels or answers the job.
  assert.equal(f.store.getJob(job.id)?.status, 'running');
  assert.ok(
    !runner.received.some(({ type }) =>
      ['job.cancel', 'job.pause', 'job.reply'].includes(type),
    ),
  );
  runner.send({
    type: 'job.supplement',
    jobId: job.id,
    seq: 2,
    supplementId: sent.supplementId,
    delayMs: 4200,
  });
  await f.until(
    () =>
      f.store.jobEvents(job.id, { kinds: ['supplement_delivered'] }).length ===
      1,
  );
  assert.deepEqual(
    f.store.jobEvents(job.id, { kinds: ['supplement_delivered'] })[0]?.data,
    { supplementId: sent.supplementId, delayMs: 4200 },
  );
  assert.deepEqual(undeliveredSupplements(f.store, job.id), []);
  assert.equal(f.store.getJob(job.id)?.status, 'running');
});

test('a supplement for a job that has just ended gets a clear answer instead of being dropped', async (t) => {
  for (const locale of ['en', 'zh-TW'] as const) {
    const { f, job, runner } = await runningJob(t);
    const { call } = toolsFixture(f, locale);
    // The runner finished the job while the gateway had not heard yet.
    const replying = call('job.reply', {
      replies: [{ jobId: job.id, text: 'Late news.' }],
    });
    const sent = await runner.next('job.supplement');
    runner.send({
      type: 'error',
      requestId: sent.requestId,
      code: 'job_finished',
      message: 'The job has ended',
    });
    const raced = (await replying) as { replies: { error?: string }[] };
    assert.match(
      raced.replies[0]!.error ?? '',
      locale === 'en'
        ? /has ended \(status running\), so the supplement was not delivered\. Start a job with continue/u
        : /已結束（狀態 running），補充沒有送到。請用 continue/u,
    );
    // Once the gateway knows the job ended, nothing goes to the runner.
    runner.send({
      type: 'job.result',
      jobId: job.id,
      seq: 2,
      ...doneResult,
    });
    await f.until(() => f.store.getJob(job.id)?.status === 'done');
    const before = runner.received.length;
    const ended = (await call('job.reply', {
      replies: [{ jobId: job.id, text: 'Later news.' }],
    })) as { replies: { error?: string }[] };
    assert.match(
      ended.replies[0]!.error ?? '',
      locale === 'en' ? /has ended \(status done\)/u : /已結束（狀態 done）/u,
    );
    assert.equal(runner.received.length, before);
    assert.deepEqual(f.store.jobEvents(job.id, { kinds: ['supplement'] }), []);
  }
});

test('a runner on an older protocol is told to update instead of getting a supplement', async (t) => {
  const { call, f, job, runner } = await runningJob(t, {
    protocol: runnerSupplementProtocol - 1,
  });
  const before = runner.received.length;
  const result = (await call('job.reply', {
    replies: [{ jobId: job.id, text: 'Use blue.' }],
  })) as { replies: { error?: string }[] };
  assert.match(
    result.replies[0]!.error ?? '',
    /runs an older version that cannot take a supplement for a running job/u,
  );
  assert.equal(runner.received.length, before);
  assert.equal(f.store.getJob(job.id)?.status, 'running');
});

test('a supplement for a job queued on the gateway goes out with its dispatch; an offline runner is reported', async (t) => {
  const f = await hubFixture(t);
  const { call } = toolsFixture(f);
  const token = await f.register();
  // The runner is not connected: the job waits on the gateway.
  const job = f.startJob();
  await f.until(() => f.store.getJob(job.id)?.status === 'queued');
  const queued = (await call('job.reply', {
    replies: [{ jobId: job.id, text: 'Use blue.' }],
  })) as { replies: unknown[] };
  assert.deepEqual(queued.replies, [{ jobId: job.id, supplemented: true }]);
  const runner = await f.connect(token);
  runner.send({
    type: 'capacity',
    free: 2,
    maxJobs: 2,
    resources: { cpus: 2, diskFreeBytes: 1e10, memAvailableBytes: 1e10 },
  });
  const dispatched = await runner.next('job.dispatch');
  assert.equal(dispatched.prompt, 'Do it\n\n## Supplement\n\nUse blue.');
  runner.send({
    type: 'job.started',
    jobId: job.id,
    seq: 1,
    branch: 'tsugimori/x',
    baseSha: 'base',
    sessionId: 's',
  });
  await f.until(() => f.store.getJob(job.id)?.status === 'running');
  // The runner goes away while the job runs: the supplement is not lost
  // silently, the agent is told.
  runner.socket.close();
  await runner.closed;
  await f.until(() => !f.hub.connected('box'));
  const offline = (await call('job.reply', {
    replies: [{ jobId: job.id, text: 'Use green.' }],
  })) as { replies: { error?: string }[] };
  assert.match(offline.replies[0]!.error ?? '', /is not connected/u);
});

test('a job that ends before its lead got a supplement lists it in its end notice', async (t) => {
  const { call, f, job, runner } = await runningJob(t);
  const replying = call('job.reply', {
    replies: [{ jobId: job.id, text: 'Rename the flag to --fast.' }],
  });
  const sent = await runner.next('job.supplement');
  runner.send({ type: 'done', requestId: sent.requestId });
  await replying;
  runner.send({
    type: 'job.result',
    jobId: job.id,
    seq: 2,
    ...doneResult,
    status: 'failed',
    error: { code: 'agent_lost', message: 'The agent process ended' },
  });
  await f.until(() => f.store.getJob(job.id)?.status === 'failed');
  assert.deepEqual(undeliveredSupplements(f.store, job.id), [
    'Rename the flag to --fast.',
  ]);
  const wake = jobWakeText(f.store.getJob(job.id)!, {
    undelivered: undeliveredSupplements(f.store, job.id),
  });
  assert.match(
    wake.text,
    /Supplements the lead did not get before the job ended \(1\):\n- Rename the flag to --fast\./u,
  );
  assert.match(wake.instructions, /start a job with continue/u);
});

test('cancelling a job that has a supplement still takes effect at once, and continue keeps its runner, branch and session', async (t) => {
  const { call, f, job, runner } = await runningJob(t);
  const replying = call('job.reply', {
    replies: [{ jobId: job.id, text: 'This changes everything.' }],
  });
  const sent = await runner.next('job.supplement');
  runner.send({ type: 'done', requestId: sent.requestId });
  await replying;
  const before = runner.received.length;
  assert.equal(await f.jobs.cancel(job.id), true);
  assert.equal(f.store.getJob(job.id)?.status, 'cancelled');
  const cancelled = await runner.next('job.cancel', before);
  assert.equal(cancelled.jobId, job.id);
  assert.equal(cancelled.reason, 'user');
  const more = (await call('job.start', {
    jobs: [{ label: 'again', prompt: 'Start over', continue: job.id }],
  })) as { jobs: { jobId?: string }[] };
  const dispatched = await runner.next('job.dispatch', before);
  assert.equal(dispatched.jobId, more.jobs[0]!.jobId);
  assert.deepEqual(dispatched.continue, {
    branch: 'tsugimori/x',
    sessionId: 's',
  });
  assert.equal(f.store.getJob(dispatched.jobId)?.runnerId, 'box');
});

test('job.get shows the active time with the current run, stopped subagents and what the lead has not got yet; job.list shows the stopped subagents', async (t) => {
  const fixture = await stallFixture(t);
  const { clock, event, f, job, runner } = fixture;
  const { get, list } = jobTools(fixture);
  const { accepted, stop } = acceptSupplements(runner);
  t.after(stop);
  // The run so far counts, not only the time stored at the last pause.
  clock.now += 7 * minute;
  assert.equal(f.store.getJob(job.id)?.activeMs, 0);
  assert.equal((await get()).active, '7:00');
  assert.equal((await list())?.active, '7:00');
  const reason =
    'Background tasks still running 10m after the last turn (subagent "Segment 1"); stopping them.';
  event({ type: 'job.subagent_stopped', task: 'Segment 1', reason });
  await f.until(
    () =>
      f.store.jobEvents(job.id, { kinds: ['subagent_stopped'] }).length === 1,
  );
  const stopped = [
    { task: 'Segment 1', at: new Date(clock.now).toISOString(), reason },
  ];
  assert.deepEqual((await get()).stoppedSubagents, stopped);
  assert.deepEqual((await list())?.stoppedSubagents, stopped);
  // Sent to the runner, not yet in the lead's session.
  assert.equal(await f.jobs.supplement(job.id, 'Use blue.'), 'sent');
  const sentAt = clock.now;
  clock.now += 2 * minute;
  assert.equal(
    await f.jobs.supplement(job.id, 'Report your progress.', {
      cause: 'stall',
      stallId: '9',
    }),
    'sent',
  );
  clock.now += minute;
  assert.deepEqual((await get()).undelivered, [
    {
      kind: 'supplement',
      sentAt: new Date(sentAt).toISOString(),
      waitingFor: '3:00',
      text: 'Use blue.',
    },
    {
      kind: 'progress request',
      sentAt: new Date(sentAt + 2 * minute).toISOString(),
      waitingFor: '1:00',
      text: 'Report your progress.',
    },
  ]);
  assert.equal((await list())?.undelivered, undefined);
  const first = accepted[0]!;
  event({
    type: 'job.supplement',
    supplementId: first.supplementId,
    delayMs: 1000,
  });
  await f.until(
    () =>
      f.store.jobEvents(job.id, { kinds: ['supplement_delivered'] }).length ===
      1,
  );
  assert.deepEqual(
    ((await get()).undelivered as { kind: string }[]).map(({ kind }) => kind),
    ['progress request'],
  );
});

test('a job whose subagents were stopped before they finished says so in its end notice', async (t) => {
  const { f, job, runner } = await runningJob(t);
  runner.send({
    type: 'job.subagent_stopped',
    jobId: job.id,
    seq: 2,
    task: 'Segment 4',
    reason: 'killed',
  });
  runner.send({
    type: 'job.result',
    jobId: job.id,
    seq: 3,
    ...doneResult,
  });
  await f.until(() => f.store.getJob(job.id)?.status === 'done');
  const stopped = stoppedSubagents(f.store, job.id);
  assert.deepEqual(
    stopped.map(({ reason, task }) => ({ reason, task })),
    [{ reason: 'killed', task: 'Segment 4' }],
  );
  const wake = jobWakeText(f.store.getJob(job.id)!, { stopped });
  assert.match(
    wake.text,
    /Subagents stopped before they finished \(1\):\n- Segment 4 at \S+: killed/u,
  );
  assert.match(wake.instructions, /their part of the work may be missing/u);
  // The chat's end notice has it too.
  await f.until(() => f.woken.length > 0);
  assert.match(f.woken.at(-1)!.text, /Subagents stopped before they finished/u);
});

// gh credentials of pr jobs (#137) ------------------------------------------

const hostToken = 'gho_hostsecret0123456789';

async function ghFixture(
  t: TestContext,
  {
    share = false,
    token = hostToken,
  }: { share?: boolean; token?: null | string } = {},
) {
  let gh: RunnerGh;
  const hostCalls: string[] = [];
  const dms: { buttons?: OwnerButton[]; text: string }[] = [];
  const f = await hubFixture(t, {
    deliveryNote: (job, result) => gh.deliveryNote(job, result),
    ghToken: (runnerId, request) => gh.jobToken(runnerId, request),
    notices: {
      loginPrompt: (runner, prompt) =>
        void (prompt.tool === 'gh' && gh.prompt(runner, prompt)),
      loginResult: (runner, result) =>
        void (result.tool === 'gh' && gh.result(runner, result)),
      toolsChanged: (runner, before, after) =>
        void gh.toolsChanged(runner, before, after),
    },
  });
  const config = {
    locale: 'en',
    ...(share && { runners: { box: { shareHostGh: true } } }),
  } as unknown as Config;
  const make = (startedAt = Date.now()) =>
    new RunnerGh({
      config: () => config,
      hostToken: async () => {
        hostCalls.push('gh auth token');
        if (!token) throw new Error('no oauth token found for github.com');
        return token;
      },
      hub: f.hub,
      log: () => {},
      notify: async (text, _target, buttons) => {
        dms.push({ text: plainSetupText(text), ...(buttons && { buttons }) });
      },
      redact: (text) => text,
      startedAt,
      store: f.store,
      trace: f.trace,
    });
  gh = make();
  const { call } = toolsFixture(f, 'en', {
    prepareJob: (runnerId: string, repo: null | string) =>
      gh.prepareJob(runnerId, repo),
  } as RunnerGh);
  const start = async (...items: Record<string, unknown>[]) =>
    (
      (await call('job.start', {
        jobs: items.map((item) => ({
          label: 'x',
          prompt: 'y',
          repo: 'git@github.com:o/r.git',
          ...item,
        })),
      })) as { jobs: (Started & { warning?: string })[] }
    ).jobs;
  const online = async (loggedInTools: ('gh' | 'glab')[] = []) => {
    const runner = await f.connect(await f.register(), {
      capabilities: { ...capabilities, loggedInTools },
    });
    runner.send({
      type: 'capacity',
      free: 2,
      maxJobs: 2,
      resources: { cpus: 2, diskFreeBytes: 1e10, memAvailableBytes: 1e10 },
    });
    return runner;
  };
  type Runner = Awaited<ReturnType<typeof online>>;
  /** Answers the next `login.start` with `done`, or with the error code. */
  const answerLogin = async (runner: Runner, after: number, error?: string) => {
    const message = await runner.next('login.start', after);
    runner.send(
      error
        ? {
            type: 'error',
            requestId: message.requestId,
            code: error,
            message: 'A gh auth login already waits for authorization',
          }
        : { type: 'done', requestId: message.requestId },
    );
    return message;
  };
  /** Ends a job after pushing its branch without a pull request. */
  const pushedWithoutPr = async (runner: Runner, jobId: string) => {
    runner.send({
      type: 'job.started',
      jobId,
      seq: 1,
      branch: f.store.getJob(jobId)!.request!.branch,
      baseSha: 'base',
      sessionId: `session-${jobId}`,
    });
    const branch = f.store.getJob(jobId)!.request!.branch!;
    runner.send({
      type: 'job.result',
      jobId,
      seq: 2,
      status: 'done',
      summary: 'Pushed; gh is not logged in',
      branch,
      baseSha: 'base',
      headSha: 'head',
      pushed: true,
      delivery: {
        mode: 'pr',
        ref: branch,
        sha: 'head',
        compareUrl: `https://github.com/o/r/compare/main...${branch}`,
      },
      commits: [{ sha: 'head', subject: 'fix: it' }],
      diffstat: { files: 1, insertions: 1, deletions: 0, perFile: [] },
      testTail: 'ok',
    });
    await f.until(() => f.store.getJob(jobId)?.status === 'done');
  };
  const loginPrompt = (runner: Runner) =>
    runner.send({
      type: 'login.prompt',
      tool: 'gh',
      loginId: 'gh-1',
      needsCode: false,
      url: 'https://github.com/login/device',
      userCode: 'ABCD-1234',
      expiresAt: Date.now() + 15 * 60_000,
    });
  const loginResult = (runner: Runner, code?: string) =>
    runner.send({
      type: 'login.result',
      tool: 'gh',
      loginId: 'gh-1',
      ok: code === undefined,
      ...(code && { error: { code, message: code } }),
    });
  const count = (runner: Runner, type: GatewayMessage['type']) =>
    runner.received.filter((message) => message.type === type).length;
  return {
    ...f,
    answerLogin,
    count,
    dms,
    gh: () => gh,
    hostCalls,
    loginPrompt,
    loginResult,
    online,
    pushedWithoutPr,
    restart: (startedAt: number) => {
      gh = make(startedAt);
    },
    start,
  };
}

test('with host gh shared, a pr job gets the host token as GH_TOKEN and no device flow, logged in or not', async (t) => {
  const f = await ghFixture(t, { share: true });
  const runner = await f.online([]);
  const [started] = await f.start({ delivery: 'pr' });
  assert.equal(started!.warning, undefined);
  const dispatch = await runner.next('job.dispatch');
  assert.equal(dispatch.ghToken, hostToken);
  assert.equal(f.count(runner, 'login.start'), 0);
  // The token stays out of the job record, its progress and the trace.
  for (const text of [
    JSON.stringify(f.store.getJob(dispatch.jobId)),
    JSON.stringify(f.progress),
    JSON.stringify(f.trace.recent),
  ])
    assert.doesNotMatch(text, new RegExp(hostToken, 'u'));
  assert.ok(
    f.trace.recent.some(
      ({ name, attrs }) => name === 'job.dispatch' && attrs.ghToken === true,
    ),
  );
  // A runner with its own login gets the host token too.
  const again = await f.connect(await f.register('box'), {
    capabilities: { ...capabilities, loggedInTools: ['gh'] },
  });
  again.send({
    type: 'capacity',
    free: 2,
    maxJobs: 2,
    resources: { cpus: 2, diskFreeBytes: 1e10, memAvailableBytes: 1e10 },
  });
  await f.start({ delivery: 'pr', branch: 'tsugimori/second' });
  const second = await again.next('job.dispatch');
  assert.equal(second.ghToken, hostToken);
  assert.equal(f.count(again, 'login.start'), 0);
});

test('a reconnecting runner gets the host token again for its kept pr jobs', async (t) => {
  const f = await ghFixture(t, { share: true });
  const runner = await f.online([]);
  await f.start({ delivery: 'pr' });
  const dispatch = await runner.next('job.dispatch');
  runner.send({
    type: 'job.started',
    jobId: dispatch.jobId,
    seq: 1,
    branch: dispatch.branch,
    baseSha: 'base',
    sessionId: 's',
  });
  await f.until(() => f.store.getJob(dispatch.jobId)?.status === 'running');
  const token = await f.register('box');
  const back = await f.connect(token, {
    capabilities: { ...capabilities, loggedInTools: [] },
    jobs: [{ jobId: dispatch.jobId, seq: 1, state: 'running' }],
  });
  assert.deepEqual(back.welcome.reconcile.keep, [dispatch.jobId]);
  assert.deepEqual(back.welcome.ghTokens, [
    { jobId: dispatch.jobId, ghToken: hostToken },
  ]);
});

test('host gh is off by default: a new runner gets no host token and uses its own login', async (t) => {
  const f = await ghFixture(t);
  const runner = await f.online(['gh']);
  assert.equal(f.gh().sharesHostGh('box'), false);
  const [started] = await f.start({ delivery: 'pr' });
  assert.equal(started!.warning, undefined);
  const dispatch = await runner.next('job.dispatch');
  assert.equal(dispatch.ghToken, undefined);
  // The host's gh is never asked, and the runner's login is left alone.
  assert.deepEqual(f.hostCalls, []);
  // `/setup login <runner> gh` never replaces the runner's own login.
  assert.equal(await f.gh().login('box', 'command'), 'logged_in');
  assert.equal(f.count(runner, 'login.start'), 0);
  assert.equal(f.count(runner, 'login.cancel'), 0);
});

test('a job that is not pr gets no host token even with host gh shared', async (t) => {
  const f = await ghFixture(t, { share: true });
  const runner = await f.online([]);
  await f.start({ delivery: 'branch' });
  await f.start({ query: true, repo: 'git@github.com:o/q.git' });
  const branch = await runner.next('job.dispatch');
  await f.until(() => f.count(runner, 'job.dispatch') === 2);
  for (const message of runner.received)
    if (message.type === 'job.dispatch')
      assert.equal(message.ghToken, undefined, message.jobId);
  assert.equal(branch.delivery, 'branch');
  assert.deepEqual(f.hostCalls, []);
  assert.equal(f.count(runner, 'login.start'), 0);
});

test('without a host token a logged-in runner gets no GH_TOKEN and no device flow', async (t) => {
  const f = await ghFixture(t, { share: true, token: null });
  const runner = await f.online(['gh']);
  const [started] = await f.start({ delivery: 'pr' });
  assert.equal(started!.warning, undefined);
  const dispatch = await runner.next('job.dispatch');
  assert.equal(dispatch.ghToken, undefined);
  assert.equal(f.count(runner, 'login.start'), 0);
  assert.equal(f.count(runner, 'login.cancel'), 0);
  // The failed lookup is recorded with its error.
  assert.ok(
    f.trace.recent.some(
      ({ name, attrs }) =>
        name === 'runner.host_gh_token' &&
        attrs.ok === false &&
        /no oauth token/u.test(String(attrs.error)),
    ),
  );
});

test('without any gh credential job.start starts one device flow; cancelling releases the lock', async (t) => {
  const f = await ghFixture(t);
  const runner = await f.online([]);
  const first = f.start({ delivery: 'pr' });
  const login = await f.answerLogin(runner, 0);
  assert.equal(login.tool, 'gh');
  assert.equal(login.method, 'login');
  const [a] = await first;
  assert.match(a!.warning!, /owner gets a gh login code/u);
  assert.doesNotMatch(a!.warning!, /[]/u);
  // A second job.start while the login waits starts none.
  const [b] = await f.start({ delivery: 'pr', branch: 'tsugimori/b' });
  assert.match(b!.warning!, /owner gets a gh login code/u);
  assert.equal(f.count(runner, 'login.start'), 1);
  // The DM lists the steps, the link and the code, with a cancel button.
  f.loginPrompt(runner);
  await f.until(() => f.dms.length === 1);
  const [prompt] = f.dms;
  assert.match(
    prompt!.text,
    /1\. Open https:\/\/github\.com\/login\/device\n2\. Enter the code ABCD-1234\n3\. Press Authorize/u,
  );
  assert.deepEqual(prompt!.buttons, [
    { label: 'Cancel', args: 'login box gh cancel' },
  ]);
  const cancelling = f.gh().cancel('box');
  const cancel = await runner.next('login.cancel');
  runner.send({ type: 'done', requestId: cancel.requestId });
  assert.equal(await cancelling, true);
  f.loginResult(runner, 'login_cancelled');
  await f.until(() => f.dms.some(({ text }) => /was cancelled/u.test(text)));
  // A job that ends after the cancel stops at its branch and is not recorded.
  await f.pushedWithoutPr(runner, a!.jobId!);
  // The lock is released: the next job starts a new login.
  const before = runner.received.length;
  const third = f.start({ delivery: 'pr', branch: 'tsugimori/c' });
  await f.answerLogin(runner, before);
  await third;
  assert.equal(f.count(runner, 'login.start'), 2);
  f.loginResult(runner);
  await f.until(() =>
    f.dms.some(({ text }) => /is logged in to gh/u.test(text)),
  );
  // The cancelled round's job is not continued.
  assert.equal(f.count(runner, 'pr.find'), 0);
});

test('a gh auth login the lead started blocks a new device flow; its success continues the round', async (t) => {
  const f = await ghFixture(t);
  const runner = await f.online([]);
  const first = f.start({ delivery: 'pr' });
  await f.answerLogin(runner, 0, 'login_running');
  const [job] = await first;
  assert.match(job!.warning!, /owner gets a gh login code/u);
  assert.equal(f.dms.length, 0);
  await f.pushedWithoutPr(runner, job!.jobId!);
  // The lead's login succeeded: the runner reports gh logged in.
  runner.send({ type: 'tools', loggedInTools: ['gh'] });
  const find = await runner.next('pr.find');
  assert.equal(find.repo, 'o/r');
  assert.equal(find.branch, f.store.getJob(job!.jobId!)!.request!.branch);
  runner.send({ type: 'pr.found', requestId: find.requestId, prs: [] });
  const dispatch = await f.until(() => f.count(runner, 'job.dispatch') === 2);
  void dispatch;
  assert.deepEqual(f.hub.capabilities('box')?.loggedInTools, ['gh']);
});

test('after authorization the gateway continues the jobs that stopped at their branch to open the pull request', async (t) => {
  const f = await ghFixture(t);
  const runner = await f.online([]);
  // A job that ended before this login round is not part of it.
  const earlier = (
    await f.start({ delivery: 'pr', branch: 'tsugimori/old' })
  )[0]!;
  // (The first job.start starts the round; end this job before it exists.)
  await f.answerLogin(runner, 0);
  f.loginPrompt(runner);
  f.loginResult(runner, 'login_cancelled');
  await f.until(() => f.dms.some(({ text }) => /was cancelled/u.test(text)));
  await f.pushedWithoutPr(runner, earlier.jobId!);
  // The round of this test.
  const before = runner.received.length;
  const pending = f.start({ delivery: 'pr', branch: 'tsugimori/new' });
  await f.answerLogin(runner, before);
  const [job] = await pending;
  await f.pushedWithoutPr(runner, job!.jobId!);
  // The report tells the chat that the gateway continues the job.
  assert.match(
    f.store.getJob(job!.jobId!)!.result!.notes!.join(' '),
    /the gateway continues this job to open the pull request/u,
  );
  assert.equal(f.store.getJob(earlier.jobId!)!.result!.notes, undefined);
  f.loginResult(runner);
  const find = await runner.next('pr.find');
  assert.equal(find.branch, 'tsugimori/new');
  runner.send({ type: 'pr.found', requestId: find.requestId, prs: [] });
  await f.until(() =>
    f.dms.some(({ text }) => /Continuing these jobs/u.test(text)),
  );
  // The DM goes out once the job is queued; its dispatch follows.
  await f.until(() =>
    runner.received.some(
      (message) => message.type === 'job.dispatch' && message.continue,
    ),
  );
  const continued = runner.received
    .filter((message) => message.type === 'job.dispatch')
    .at(-1) as RunnerDispatch;
  assert.equal(continued.branch, 'tsugimori/new');
  assert.deepEqual(continued.continue, {
    branch: 'tsugimori/new',
    sessionId: `session-${job!.jobId}`,
  });
  assert.match(
    continued.prompt,
    /open the pull request from `tsugimori\/new`/u,
  );
  assert.equal(continued.delivery, 'pr');
  assert.equal(f.count(runner, 'pr.find'), 1);
});

test('an expired code offers a new one; a later success continues only that round', async (t) => {
  const f = await ghFixture(t);
  const runner = await f.online([]);
  const pending = f.start({ delivery: 'pr' });
  await f.answerLogin(runner, 0);
  const [job] = await pending;
  f.loginPrompt(runner);
  f.loginResult(runner, 'login_expired');
  await f.until(() => f.dms.some(({ text }) => /expired/u.test(text)));
  const expired = f.dms.find(({ text }) => /expired/u.test(text))!;
  assert.deepEqual(expired.buttons, [
    { label: 'New code', args: 'login box gh' },
  ]);
  await f.pushedWithoutPr(runner, job!.jobId!);
  // The button runs `/setup login box gh`: a new device flow, same round.
  const before = runner.received.length;
  const again = f.gh().login('box', 'command');
  await f.answerLogin(runner, before);
  assert.equal(await again, 'started');
  f.loginResult(runner);
  const find = await runner.next('pr.find');
  runner.send({ type: 'pr.found', requestId: find.requestId, prs: [] });
  await f.until(() => f.count(runner, 'job.dispatch') === 2);
  const continued = runner.received
    .filter((message) => message.type === 'job.dispatch')
    .at(-1) as RunnerDispatch;
  assert.equal(continued.continue?.sessionId, `session-${job!.jobId}`);
});

test('a branch that already has a pull request is skipped with a DM', async (t) => {
  const f = await ghFixture(t);
  const runner = await f.online([]);
  const pending = f.start({ delivery: 'pr' });
  await f.answerLogin(runner, 0);
  const [job] = await pending;
  await f.pushedWithoutPr(runner, job!.jobId!);
  f.loginResult(runner);
  const find = await runner.next('pr.find');
  runner.send({
    type: 'pr.found',
    requestId: find.requestId,
    prs: [{ url: 'https://github.com/o/r/pull/7', state: 'MERGED' }],
  });
  await f.until(() =>
    f.dms.some(({ text }) => /was not continued/u.test(text)),
  );
  assert.match(
    f.dms.find(({ text }) => /was not continued/u.test(text))!.text,
    /already has a pull request \(merged\): https:\/\/github\.com\/o\/r\/pull\/7/u,
  );
  assert.equal(f.count(runner, 'job.dispatch'), 1);
});

test('after a gateway restart a success lists the jobs it can no longer continue', async (t) => {
  const f = await ghFixture(t);
  const runner = await f.online([]);
  const pending = f.start({ delivery: 'pr' });
  await f.answerLogin(runner, 0);
  const [job] = await pending;
  await f.pushedWithoutPr(runner, job!.jobId!);
  f.restart(Date.now() + 1000);
  f.loginResult(runner);
  await f.until(() => f.dms.some(({ text }) => /restarted/u.test(text)));
  assert.match(
    f.dms.find(({ text }) => /restarted/u.test(text))!.text,
    /https:\/\/github\.com\/o\/r\/compare\/main\.\.\./u,
  );
  assert.equal(f.count(runner, 'pr.find'), 0);
});

test('an older runner gets no gh token and no gh login', async (t) => {
  const f = await ghFixture(t, { share: true });
  const runner = await f.connect(await f.register(), {
    protocol: runnerGhProtocol - 1,
    capabilities: { ...capabilities, loggedInTools: [] },
  });
  runner.send({
    type: 'capacity',
    free: 2,
    maxJobs: 2,
    resources: { cpus: 2, diskFreeBytes: 1e10, memAvailableBytes: 1e10 },
  });
  await f.start({ delivery: 'pr' });
  const dispatch = await runner.next('job.dispatch');
  assert.equal(dispatch.ghToken, undefined);
  assert.equal(await f.gh().login('box', 'command'), 'needs_update');
  assert.equal(f.count(runner, 'login.start'), 0);
});

test('after pairing, a runner with gh not logged in gets the login question with log in and skip buttons', async (t) => {
  const f = await ghFixture(t);
  await f.online([]);
  assert.equal(await f.gh().offerLogin('box'), true);
  assert.deepEqual(f.dms, [
    {
      text: 'Runner box has gh but is not logged in to it. Log in now? Delivery pr needs it to open pull requests.',
      buttons: [
        { label: 'Log in', args: 'login box gh' },
        { label: 'Skip', args: 'login box gh skip' },
      ],
    },
  ]);
});

test('no login question for a runner whose gh is already logged in, such as by GH_TOKEN in runner.env', async (t) => {
  const f = await ghFixture(t);
  // `gh auth status` runs with the jobs' environment, so GH_TOKEN counts.
  await f.online(['gh']);
  assert.equal(await f.gh().offerLogin('box'), false);
  assert.deepEqual(f.dms, []);
});

test('no login question for a runner without gh, an older runner or one offline', async (t) => {
  const f = await ghFixture(t);
  assert.equal(await f.gh().offerLogin('box'), false);
  const token = await f.register();
  const runner = await f.connect(token, {
    capabilities: { ...capabilities, tools: [], loggedInTools: [] },
  });
  assert.equal(await f.gh().offerLogin('box'), false);
  runner.socket.close();
  await f.until(() => f.hub.protocol('box') === undefined);
  await f.connect(token, {
    protocol: runnerGhProtocol - 1,
    capabilities: { ...capabilities, loggedInTools: [] },
  });
  assert.equal(await f.gh().offerLogin('box'), false);
  assert.deepEqual(f.dms, []);
});

test('runners get the gateway Claude CLI version at welcome and when it changes', async (t) => {
  let version: string | undefined = '2.1.400';
  const f = await hubFixture(t, { claudeCli: () => version });
  const current = await f.connect(await f.register('box'));
  assert.equal(current.welcome.claudeCli, '2.1.400');
  // An older runner speaks a protocol without claude.cli.
  const older = await f.connect(await f.register('old'), {
    protocol: runnerClaudeCliProtocol - 1,
  });
  // Nothing new: nothing sent.
  f.hub.claudeCliChanged();
  version = '2.1.352';
  f.hub.claudeCliChanged();
  const pushed = await current.next('claude.cli');
  assert.deepEqual(pushed, { type: 'claude.cli', version: '2.1.352' });
  assert.equal(
    current.received.filter(({ type }) => type === 'claude.cli').length,
    1,
  );
  assert.equal(f.hub.claudeCliSent('box'), '2.1.352');
  assert.ok(!older.received.some(({ type }) => type === 'claude.cli'));
  // Without the Claude plugin the welcome names no version.
  version = undefined;
  const plain = await f.connect(await f.register('plain'));
  assert.equal(plain.welcome.claudeCli, undefined);
});
