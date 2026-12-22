import type {
  GatewayMessage,
  RunnerMessage,
} from '@tsugimori/core/runner-protocol';

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  appendFile,
  chmod,
  mkdir,
  readFile,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { WebSocket, WebSocketServer } from 'ws';

import type { Backend } from '../src/backends.ts';
import type { ClaudeCliFollower } from '../src/claude-version.ts';
import type { RunnerConfig } from '../src/config.ts';

import { createBackend } from '../src/backends.ts';
import { claudeStatus, writeClaudeSecrets } from '../src/claude-auth.ts';
import { readRunnerConfig, writeRunnerConfig } from '../src/config.ts';
import { ClaudeJob, driverLimits } from '../src/driver-claude.ts';
import { directRunMinTimeoutMs } from '../src/exec.ts';
import { GhLogin } from '../src/gh-login.ts';
import { type LoopDeps, loopLimits, RunnerLoop } from '../src/loop.ts';
import { Redactor } from '../src/redact.ts';
import {
  hostIdentity,
  identity,
  runnerFixture,
  uniqueJobId,
  until,
} from './helpers.ts';

/** The `uniqueJobId` of the job `name`, the same for every use in this file. */
const ids = new Map<string, string>();
const id = (name: string) => {
  if (!ids.has(name)) ids.set(name, uniqueJobId(name));
  return ids.get(name)!;
};

// A cancelled fake lead ends at once; check for that often instead of twice a
// second.
const { killCheckMs } = driverLimits;
before(() => {
  driverLimits.killCheckMs = 20;
});
after(() => {
  driverLimits.killCheckMs = killCheckMs;
});

async function gateway(onUpgrade?: 'reject') {
  const server = createServer();
  const wss = new WebSocketServer({ noServer: true });
  const sockets: WebSocket[] = [];
  const received: RunnerMessage[] = [];
  const headers: string[] = [];
  server.on('upgrade', (req, socket, head) => {
    headers.push(req.headers.authorization ?? '');
    if (onUpgrade === 'reject') {
      socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      sockets.push(ws);
      ws.on('message', (data) =>
        received.push(JSON.parse(data.toString()) as RunnerMessage),
      );
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  return {
    url: `ws://127.0.0.1:${port}/runner`,
    received,
    headers,
    sockets,
    send: (message: GatewayMessage) =>
      sockets.at(-1)!.send(JSON.stringify(message)),
    close: () => {
      for (const socket of sockets) socket.terminate();
      wss.close();
      server.close();
    },
  };
}

async function loopFixture(
  url: string,
  extra: Partial<LoopDeps> = {},
  existing?: Awaited<ReturnType<typeof runnerFixture>>,
) {
  const fixture = existing ?? (await runnerFixture());
  const config: RunnerConfig = {
    gateway: { url, runnerId: 'runner', token: 'runner-token-secret' },
    git: { name: 'Runner Test', email: 'runner@example.com' },
    isolation: ['host'],
    maxJobs: 2,
    resources: { minDiskMiB: 0, minMemoryMiB: 0 },
    share: [],
    env: { SECRET_VALUE: 'env-value-to-hide' },
    agent: { model: null },
    tools: [],
  };
  const redactor = new Redactor();
  redactor.add(config.gateway.token, 'env-value-to-hide');
  const loop = new RunnerLoop({
    backend: createBackend('host', {
      config,
      paths: fixture.paths,
      codeMount: '',
    }),
    backendErrors: [
      { backend: 'podman', error: 'not installed', fix: 'install podman' },
    ],
    agentStatus: async () => ({ login: 'ok', version: '9.9.9' }),
    jobEnv: async () => ({ ...identity, SECRET_VALUE: 'env-value-to-hide' }),
    hostIdentity: async () => hostIdentity,
    leadGitEnv: () => ({}),
    config,
    git: fixture.git,
    mcpHelper: '/nonexistent/job-mcp.ts',
    paths: fixture.paths,
    redactor,
    sha: 'abc123',
    sshPublicKey: 'ssh-ed25519 AAAA test',
    tools: ['gh', 'glab'],
    loggedInTools: async () => ['gh'],
    version: '0.0.0',
    ...extra,
    // Jobs are followed and the socket reconnects without the production
    // pauses of about a second.
    limits: { backoffStartMs: 50, pollMs: 50, ...extra.limits },
  });
  return { config, fixture, loop };
}

test('the runner says hello, takes a dispatch, streams events and drops acked ones', async () => {
  const gw = await gateway();
  const { fixture, loop } = await loopFixture(gw.url);
  const printed: string[] = [];
  const exit = loop.run((text) => printed.push(text), 'cleanup');
  try {
    await until(() => gw.received.some((message) => message.type === 'hello'));
    assert.equal(gw.headers[0], 'Bearer runner-token-secret');
    const hello = gw.received.find((message) => message.type === 'hello');
    assert.ok(hello?.type === 'hello');
    assert.equal(hello.sha, 'abc123');
    assert.equal(hello.capabilities.backend, 'host');
    assert.deepEqual(hello.capabilities.agents, [
      { kind: 'claude', login: 'ok', version: '9.9.9' },
    ]);
    assert.deepEqual(hello.capabilities.tools, ['gh', 'glab']);
    assert.deepEqual(hello.capabilities.loggedInTools, ['gh']);
    assert.deepEqual(hello.jobs, []);
    gw.send({
      type: 'welcome',
      protocol: 1,
      minProtocol: 1,
      gatewaySha: 'abc123',
      heartbeatSec: 30,
      locale: 'zh-TW',
      reconcile: { keep: [], cancel: [] },
    });
    await until(() =>
      gw.received.some((message) => message.type === 'capacity'),
    );
    gw.send({
      type: 'job.dispatch',
      requestId: 'request-1',
      jobId: id('job-1'),
      label: 'test',
      repo: fixture.repo,
      base: 'main',
      branch: 'tsugimori/test-1',
      prompt: 'Add the feature',
      agent: { kind: 'claude' },
      timeoutMs: 60_000,
      activeMs: 0,
      isolated: false,
      query: false,
      delivery: 'branch',
      commitIdentity: 'framework',
    });
    await until(() =>
      gw.received.some((message) => message.type === 'job.result'),
    );
    assert.ok(
      gw.received.some(
        (message) =>
          message.type === 'done' && message.requestId === 'request-1',
      ),
    );
    const events = gw.received.filter(
      (
        message,
      ): message is Extract<RunnerMessage, { jobId: string; seq: number }> =>
        'seq' in message && message.type.startsWith('job.'),
    );
    assert.deepEqual(
      events.map((event) => event.seq),
      events.map((_event, index) => index + 1),
    );
    assert.equal(events[0]?.type, 'job.accepted');
    // Nothing the runner sends contains the token or env values.
    assert.doesNotMatch(
      JSON.stringify(gw.received),
      /runner-token-secret|env-value-to-hide/,
    );
    assert.equal(loop.locale, 'zh-TW');
    // A duplicate dispatch is answered once.
    const before = gw.received.length;
    gw.send({
      type: 'job.dispatch',
      requestId: 'request-1',
      jobId: id('job-1'),
      label: 'test',
      repo: fixture.repo,
      base: 'main',
      branch: 'tsugimori/test-1',
      prompt: 'Add the feature',
      agent: { kind: 'claude' },
      timeoutMs: 60_000,
      activeMs: 0,
      isolated: false,
      query: false,
      delivery: 'branch',
      commitIdentity: 'framework',
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(
      gw.received.slice(before).filter((message) => message.type === 'done')
        .length,
      0,
    );
    // Unacknowledged events are resent after a reconnect, then dropped on ack.
    gw.sockets.at(-1)!.close(1001, 'restart');
    await until(
      () =>
        gw.sockets.length === 2 &&
        gw.received.filter((m) => m.type === 'hello').length === 2,
      async () => {},
      10_000,
    );
    const secondHello = gw.received
      .filter((message) => message.type === 'hello')
      .at(-1);
    assert.ok(secondHello?.type === 'hello');
    assert.deepEqual(
      secondHello.jobs.map((job) => [job.jobId, job.state]),
      [[id('job-1'), 'done']],
    );
    const count = gw.received.length;
    gw.send({
      type: 'welcome',
      protocol: 1,
      minProtocol: 1,
      gatewaySha: 'abc123',
      heartbeatSec: 30,
      locale: 'en',
      reconcile: { keep: [id('job-1')], cancel: [] },
    });
    await until(() =>
      gw.received.slice(count).some((message) => message.type === 'job.result'),
    );
    const last = events.at(-1)!;
    gw.send({ type: 'ack', jobId: id('job-1'), seq: last.seq });
    await until(async () => {
      const { Outbox } = await import('../src/outbox.ts');
      return (await new Outbox(fixture.paths.outbox).pending()).length === 0;
    });
  } finally {
    loop.stop();
    await exit;
    gw.close();
  }
});

test('a revoked runner exits 0 and prints the cleanup', async () => {
  const gw = await gateway('reject');
  const { loop } = await loopFixture(gw.url);
  const printed: string[] = [];
  try {
    assert.equal(
      await loop.run((text) => printed.push(text), 'rm -r ~/tsugimori-runner'),
      0,
    );
    assert.ok(
      printed.some((text) => text.includes('rm -r ~/tsugimori-runner')),
    );
  } finally {
    gw.close();
  }
});

test('close code 4401 also ends the runner', async () => {
  const gw = await gateway();
  const { loop } = await loopFixture(gw.url);
  const exit = loop.run(() => {}, 'cleanup');
  try {
    await until(() => gw.sockets.length === 1);
    gw.sockets[0]!.close(4401, 'removed');
    assert.equal(await exit, 0);
  } finally {
    loop.stop();
    gw.close();
  }
});

const welcome = (update?: {
  required: boolean;
  sha: string;
}): GatewayMessage => ({
  type: 'welcome',
  protocol: 1,
  minProtocol: 1,
  gatewaySha: 'def456',
  heartbeatSec: 30,
  locale: 'en',
  reconcile: { keep: [], cancel: [] },
  ...(update && { update }),
});

test('an update the runner cannot take is reported and releases the queue', async () => {
  const gw = await gateway();
  const updates: string[] = [];
  const { loop } = await loopFixture(gw.url, {
    onUpdate: async ({ sha }) => {
      updates.push(sha);
      return {
        exit: false,
        report: {
          type: 'runner.update',
          fromSha: 'abc123',
          toSha: sha,
          ok: false,
          error: 'pnpm check failed',
        },
      };
    },
    onWelcome: async () => ({
      type: 'runner.update',
      fromSha: 'old',
      toSha: 'abc123',
      ok: true,
    }),
  });
  const exit = loop.run(() => {}, 'cleanup');
  try {
    await until(() => gw.sockets.length === 1);
    gw.send(welcome({ required: false, sha: 'def456' }));
    await until(() =>
      gw.received.some(
        (message) => message.type === 'runner.update' && !message.ok,
      ),
    );
    assert.deepEqual(updates, ['def456']);
    // The switch that started this revision is reported first.
    const reports = gw.received.filter(
      (message) => message.type === 'runner.update',
    );
    assert.equal(reports[0]?.type === 'runner.update' && reports[0].ok, true);
  } finally {
    loop.stop();
    await exit;
    gw.close();
  }
});

test('a runner that takes an update exits with 75', async () => {
  const gw = await gateway();
  const { loop } = await loopFixture(gw.url, {
    onUpdate: async () => ({ exit: true }),
  });
  const exit = loop.run(() => {}, 'cleanup');
  try {
    await until(() => gw.sockets.length === 1);
    gw.send(welcome({ required: true, sha: 'def456' }));
    assert.equal(await exit, 75);
  } finally {
    loop.stop();
    gw.close();
  }
});

const dispatch = (
  repo: string,
  jobId: string,
  prompt: string,
): GatewayMessage => ({
  type: 'job.dispatch',
  requestId: `request-${jobId}`,
  jobId,
  label: jobId,
  repo,
  base: 'main',
  branch: `tsugimori/${jobId}`,
  prompt,
  agent: { kind: 'claude' },
  timeoutMs: 120_000,
  activeMs: 0,
  isolated: false,
  query: false,
  delivery: 'branch',
  commitIdentity: 'framework',
});

const jobEvent = (received: RunnerMessage[], jobId: string, type: string) =>
  received.some(
    (message) =>
      message.type === type && 'jobId' in message && message.jobId === jobId,
  );

const queuedUpdating = (received: RunnerMessage[], jobId: string) =>
  received.some(
    (message) =>
      message.type === 'job.queued' &&
      message.jobId === jobId &&
      message.reason.code === 'updating',
  );

/** An `onUpdate` that waits until the test releases it. */
function heldUpdate() {
  const calls: string[] = [];
  let release = () => {};
  const done = new Promise<void>((resolve) => (release = resolve));
  const onUpdate: LoopDeps['onUpdate'] = async ({ sha }) => {
    calls.push(sha);
    await done;
    return { exit: false };
  };
  return { calls, onUpdate, release: () => release() };
}

const lastCapacity = (received: RunnerMessage[]) =>
  received.findLast(
    (m): m is Extract<RunnerMessage, { type: 'capacity' }> =>
      m.type === 'capacity',
  );

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test('an update does not hold new jobs: they start while one runs and the update is built, and the runner restarts without waiting for it', async () => {
  const gw = await gateway();
  const held = heldUpdate();
  let exitAfterBuild = false;
  const { fixture, loop } = await loopFixture(gw.url, {
    onUpdate: async (update) => {
      await held.onUpdate!(update);
      return { exit: exitAfterBuild };
    },
  });
  const exit = loop.run(() => {}, 'cleanup');
  let stopped = false;
  void exit.then(() => (stopped = true));
  try {
    await until(() => gw.sockets.length === 1);
    gw.send(welcome());
    await until(() => gw.received.some((m) => m.type === 'capacity'));
    gw.send(dispatch(fixture.repo, id('long'), 'SLEEP'));
    await until(() => jobEvent(gw.received, id('long'), 'job.started'));
    gw.send(welcome({ required: false, sha: 'def456' }));
    // The update starts at once, beside the running job.
    await until(() => held.calls.length === 1);
    assert.deepEqual(held.calls, ['def456']);
    // While it is built a new job starts and ends.
    const started = Date.now();
    gw.send(dispatch(fixture.repo, id('quick'), 'Add the feature'));
    await until(() => jobEvent(gw.received, id('quick'), 'job.started'));
    assert.ok(Date.now() - started < 60_000);
    await until(() => jobEvent(gw.received, id('quick'), 'job.result'));
    assert.equal(queuedUpdating(gw.received, id('quick')), false);
    // maxJobs still counts the running job.
    await until(() => lastCapacity(gw.received)?.free === 1);
    assert.equal(lastCapacity(gw.received)?.maxJobs, 2);
    // The runner restarts while the long job runs; its agent keeps running.
    exitAfterBuild = true;
    held.release();
    assert.equal(await exit, 75);
    assert.ok(stopped);
    const pid = Number(
      await readFile(join(fixture.paths.jobs, id('long'), 'pid'), 'utf8'),
    );
    assert.ok(alive(pid), 'the long job outlives the runner');
    process.kill(-pid, 'SIGKILL');
  } finally {
    held.release();
    loop.stop();
    await exit;
    gw.close();
  }
});

test('a ready update waits only for a job being prepared, holding new jobs meanwhile', async () => {
  const gw = await gateway();
  let releasePrepare = () => {};
  const prepared = new Promise<void>((resolve) => (releasePrepare = resolve));
  let preparing = false;
  let ready = false;
  const { fixture, loop } = await loopFixture(gw.url, {
    onUpdate: async () => {
      ready = true;
      return { exit: true };
    },
    // A poll at the 50 ms pace of the restart check can hold the running job
    // busy at every check and delay the restart by many seconds.
    limits: { pollMs: 1_000 },
    hostIdentity: async () => {
      preparing = true;
      await prepared;
      return hostIdentity;
    },
  });
  const exit = loop.run(() => {}, 'cleanup');
  let code: number | undefined;
  void exit.then((value) => (code = value));
  try {
    await until(() => gw.sockets.length === 1);
    gw.send(welcome());
    await until(() => gw.received.some((m) => m.type === 'capacity'));
    gw.send(dispatch(fixture.repo, id('prep'), 'PROGRESSGATE'));
    await until(() => preparing);
    gw.send(welcome({ required: false, sha: 'def456' }));
    // A job dispatched before the update is ready may still start; this one
    // comes once it is.
    await until(() => ready);
    gw.send(dispatch(fixture.repo, id('after'), 'Add the feature'));
    await until(() => queuedUpdating(gw.received, id('after')));
    assert.equal(code, undefined, 'the runner waits for the preparation');
    // The job being prepared is already starting, so it is not reported as
    // held by the update.
    assert.equal(queuedUpdating(gw.received, id('prep')), false);
    releasePrepare();
    assert.equal(await exit, 75);
    // The prepared job's turn started before the restart; the later job
    // waits for the next runner.
    assert.ok(jobEvent(gw.received, id('prep'), 'job.started'));
    assert.equal(jobEvent(gw.received, id('after'), 'job.started'), false);
    await writeFile(join(fixture.paths.jobs, id('prep'), 'gate'), '');
  } finally {
    releasePrepare();
    loop.stop();
    await exit;
    gw.close();
  }
});

test('a job running when the runner restarts for an update finishes and is reported by the new runner', async () => {
  const gw = await gateway();
  const first = await loopFixture(gw.url, {
    onUpdate: async () => ({ exit: true }),
  });
  const { fixture } = first;
  const firstExit = first.loop.run(() => {}, 'cleanup');
  let second: RunnerLoop | undefined;
  let secondExit: Promise<number> | undefined;
  try {
    await until(() => gw.sockets.length === 1);
    gw.send(welcome());
    await until(() => gw.received.some((m) => m.type === 'capacity'));
    gw.send(dispatch(fixture.repo, id('gated'), 'PROGRESSGATE'));
    await until(() => jobEvent(gw.received, id('gated'), 'job.progress'));
    gw.send(welcome({ required: false, sha: 'def456' }));
    assert.equal(await firstExit, 75);
    assert.equal(jobEvent(gw.received, id('gated'), 'job.result'), false);
    // The lead goes on while no runner runs, then a new runner follows it.
    const dir = join(fixture.paths.jobs, id('gated'));
    await writeFile(join(dir, 'gate'), '');
    second = (await loopFixture(gw.url, {}, fixture)).loop;
    secondExit = second.run(() => {}, 'cleanup');
    const hellos = () => gw.received.filter((m) => m.type === 'hello');
    await until(() => gw.sockets.length === 2 && hellos().length === 2);
    gw.send({
      ...(welcome() as Extract<GatewayMessage, { type: 'welcome' }>),
      reconcile: { keep: [id('gated')], cancel: [] },
    });
    await until(() => jobEvent(gw.received, id('gated'), 'job.result'));
    const result = gw.received.find(
      (m) => m.type === 'job.result' && m.jobId === id('gated'),
    );
    assert.ok(result?.type === 'job.result');
    assert.equal(result.status, 'done');
    assert.match(result.summary, /Finished\./);
    // The progress the lead reported after the restart arrives too.
    assert.ok(
      gw.received.some(
        (m) =>
          m.type === 'job.progress' &&
          m.jobId === id('gated') &&
          JSON.stringify(m).includes('Half way'),
      ),
    );
  } finally {
    first.loop.stop();
    second?.stop();
    await firstExit;
    await secondExit;
    gw.close();
  }
});

test('a required update holds new jobs even while others run', async () => {
  const gw = await gateway();
  const held = heldUpdate();
  const { fixture, loop } = await loopFixture(gw.url, {
    onUpdate: held.onUpdate,
  });
  const exit = loop.run(() => {}, 'cleanup');
  try {
    await until(() => gw.sockets.length === 1);
    gw.send(welcome());
    await until(() => gw.received.some((m) => m.type === 'capacity'));
    gw.send(dispatch(fixture.repo, id('long'), 'SLEEP'));
    await until(() => jobEvent(gw.received, id('long'), 'job.started'));
    gw.send(welcome({ required: true, sha: 'def456' }));
    // A required update does not wait for the running job.
    await until(() => held.calls.length === 1);
    gw.send(dispatch(fixture.repo, id('next'), 'Add the feature'));
    await until(() => queuedUpdating(gw.received, id('next')));
    assert.equal(jobEvent(gw.received, id('next'), 'job.started'), false);
    gw.send({
      type: 'job.cancel',
      requestId: 'cancel-long',
      jobId: id('long'),
      reason: 'user',
    });
    await until(() => jobEvent(gw.received, id('long'), 'job.result'));
  } finally {
    held.release();
    loop.stop();
    await exit;
    gw.close();
  }
});

test('job.pause pauses the running job, answers done and is a no-op for an unknown job', async () => {
  const gw = await gateway();
  const { fixture, loop } = await loopFixture(gw.url);
  const exit = loop.run(() => {}, 'cleanup');
  const done = (requestId: string) =>
    gw.received.some((m) => m.type === 'done' && m.requestId === requestId);
  try {
    await until(() => gw.sockets.length === 1);
    gw.send(welcome());
    await until(() => gw.received.some((m) => m.type === 'capacity'));
    gw.send(dispatch(fixture.repo, id('paused'), 'PAUSE now'));
    await until(() => jobEvent(gw.received, id('paused'), 'job.started'));
    gw.send({
      type: 'job.pause',
      requestId: 'pause-1',
      jobId: id('paused'),
      reason: 'Fix the general case.',
    });
    await until(() => done('pause-1'));
    await until(() => jobEvent(gw.received, id('paused'), 'job.question'));
    const question = gw.received.find((m) => m.type === 'job.question');
    assert.equal(
      question?.type === 'job.question' && question.text,
      'Fix the general case.',
    );
    assert.equal(jobEvent(gw.received, id('paused'), 'job.result'), false);
    gw.send({
      type: 'job.pause',
      requestId: 'pause-unknown',
      jobId: 'no-such-job',
      reason: 'Fix the general case.',
    });
    await until(() => done('pause-unknown'));
    gw.send({
      type: 'job.cancel',
      requestId: 'cancel-paused',
      jobId: id('paused'),
      reason: 'user',
    });
    await until(() => jobEvent(gw.received, id('paused'), 'job.result'));
  } finally {
    loop.stop();
    await exit;
    gw.close();
  }
});

test('runner.git changes runner.json and the identity of the next job', async () => {
  const gw = await gateway();
  const { config, fixture, loop } = await loopFixture(gw.url);
  await writeRunnerConfig(fixture.paths, config);
  const exit = loop.run(() => {}, 'cleanup');
  try {
    await until(() => gw.sockets.length === 1);
    gw.send(welcome());
    await until(() => gw.received.some((m) => m.type === 'capacity'));
    gw.send({
      type: 'runner.git',
      requestId: 'git-1',
      git: { name: ' Renamed Runner ', email: 'renamed@example.com ' },
    });
    await until(() =>
      gw.received.some((m) => m.type === 'done' && m.requestId === 'git-1'),
    );
    const stored = await readRunnerConfig(fixture.paths);
    assert.deepEqual(stored.git, {
      name: 'Renamed Runner',
      email: 'renamed@example.com',
    });
    // The rest of runner.json is kept.
    assert.deepEqual({ ...stored, git: config.git }, config);
    for (const [requestId, git] of [
      ['git-2', { name: '', email: 'x@example.com' }],
      ['git-3', { name: 'Name', email: '  ' }],
      ['git-4', { name: 'Bad <Name>', email: 'x@example.com' }],
      ['git-5', { name: 'Name', email: 'x@example.com\nmore' }],
    ] as const) {
      gw.send({ type: 'runner.git', requestId, git });
      const answered = () =>
        gw.received.find((m) => 'requestId' in m && m.requestId === requestId);
      await until(() => answered() !== undefined);
      const answer = answered();
      assert.equal(
        answer?.type === 'error' && answer.code,
        'bad_git_identity',
        requestId,
      );
    }
    assert.equal(
      (await readRunnerConfig(fixture.paths)).git.name,
      'Renamed Runner',
    );
    gw.send(dispatch(fixture.repo, id('renamed'), 'Add the feature'));
    await until(() => jobEvent(gw.received, id('renamed'), 'job.result'));
    assert.equal(
      execFileSync(
        'git',
        [
          'log',
          '-1',
          '--format=%an <%ae>|%cn <%ce>',
          `refs/heads/tsugimori/${id('renamed')}`,
        ],
        { cwd: fixture.origin, encoding: 'utf8' },
      ).trim(),
      'Renamed Runner <renamed@example.com>|Renamed Runner <renamed@example.com>',
    );
  } finally {
    loop.stop();
    await exit;
    gw.close();
  }
});

test('jobs continue their event numbers after the runner restarts for an update', async () => {
  const gw = await gateway();
  const held = heldUpdate();
  const first = await loopFixture(gw.url, {
    onUpdate: async (update) => {
      await held.onUpdate!(update);
      return { exit: true };
    },
  });
  const { fixture } = first;
  const firstExit = first.loop.run(() => {}, 'cleanup');
  let second: RunnerLoop | undefined;
  let secondExit: Promise<number> | undefined;
  const events = () =>
    gw.received.filter(
      (
        message,
      ): message is Extract<RunnerMessage, { jobId: string; seq: number }> =>
        'seq' in message && message.type.startsWith('job.'),
    );
  const ackAll = () => {
    const last = new Map<string, number>();
    for (const event of events())
      last.set(event.jobId, Math.max(last.get(event.jobId) ?? 0, event.seq));
    for (const [jobId, seq] of last) gw.send({ type: 'ack', jobId, seq });
  };
  try {
    await until(() => gw.sockets.length === 1);
    gw.send(welcome());
    await until(() => gw.received.some((m) => m.type === 'capacity'));
    // One job runs and one waits for the update, as when a runner updates.
    gw.send(dispatch(fixture.repo, id('long'), 'SLEEP'));
    // The long job's last event before the restart is its first progress.
    await until(() => jobEvent(gw.received, id('long'), 'job.progress'));
    gw.send(welcome({ required: true, sha: 'def456' }));
    await until(() => held.calls.length === 1);
    gw.send(dispatch(fixture.repo, id('next'), 'Add the feature'));
    await until(() => queuedUpdating(gw.received, id('next')));
    // The gateway acknowledged everything before the restart, also what the
    // running job sends meanwhile.
    await until(
      async () => {
        const { Outbox } = await import('../src/outbox.ts');
        return (await new Outbox(fixture.paths.outbox).pending()).length === 0;
      },
      async () => ackAll(),
    );
    const before = events().length;
    held.release();
    assert.equal(await firstExit, 75);
    // A new runner process on the same directories.
    const hellos = () => gw.received.filter((m) => m.type === 'hello');
    const firstHellos = hellos().length;
    second = (await loopFixture(gw.url, {}, fixture)).loop;
    secondExit = second.run(() => {}, 'cleanup');
    // The socket opens before its hello arrives.
    await until(
      () => gw.sockets.length === 2 && hellos().length > firstHellos,
      async () => {},
      10_000,
    );
    const hello = hellos().at(-1);
    assert.ok(hello?.type === 'hello');
    gw.send({
      type: 'welcome',
      protocol: 1,
      minProtocol: 1,
      gatewaySha: 'def456',
      heartbeatSec: 30,
      locale: 'en',
      reconcile: { keep: [id('long'), id('next')], cancel: [] },
    });
    await until(() =>
      events()
        .slice(before)
        .some((e) => e.jobId === id('next') && e.type === 'job.result'),
    );
    gw.send({
      type: 'job.cancel',
      requestId: 'cancel-long',
      jobId: id('long'),
      reason: 'user',
    });
    await until(() =>
      events()
        .slice(before)
        .some((e) => e.jobId === id('long') && e.type === 'job.result'),
    );
    // Every job's events are numbered 1, 2, 3, … and no number names two
    // events, so none collides with one the gateway stored before the restart.
    // A resent event repeats its number with the same type.
    for (const jobId of [id('long'), id('next')]) {
      const types = new Map<number, string>();
      for (const event of events().filter((e) => e.jobId === jobId)) {
        assert.equal(
          types.get(event.seq) ?? event.type,
          event.type,
          `${jobId} seq ${event.seq}`,
        );
        types.set(event.seq, event.type);
      }
      const seqs = [...types.keys()].sort((a, b) => a - b);
      assert.deepEqual(
        seqs,
        seqs.map((_seq, index) => index + 1),
      );
    }
    assert.ok(
      events()
        .slice(before)
        .some((e) => e.jobId === id('next') && e.type === 'job.started'),
    );
    // The hello reports the numbers used before the restart: everything
    // received before it came from the first runner, which may have sent the
    // long job's progress after the acknowledgement.
    const fromFirst = gw.received
      .slice(0, gw.received.indexOf(hello))
      .filter(
        (
          message,
        ): message is Extract<RunnerMessage, { jobId: string; seq: number }> =>
          'seq' in message && message.type.startsWith('job.'),
      );
    assert.deepEqual(
      hello.jobs.map((job) => [job.jobId, job.seq]).sort(),
      [id('long'), id('next')]
        .map((jobId) => [
          jobId,
          Math.max(
            ...fromFirst
              .filter((event) => event.jobId === jobId)
              .map((event) => event.seq),
          ),
        ])
        .sort(),
    );
  } finally {
    held.release();
    first.loop.stop();
    second?.stop();
    await firstExit;
    await secondExit;
    gw.close();
  }
});

test('activity reports running jobs with the command redacted before it is clipped', async () => {
  const gw = await gateway();
  const { fixture, loop } = await loopFixture(gw.url);
  const exit = loop.run(() => {}, 'cleanup');
  try {
    await until(() => gw.sockets.length === 1);
    gw.send(welcome());
    await until(() => gw.received.some((m) => m.type === 'capacity'));
    gw.send(dispatch(fixture.repo, id('quiet'), 'SLEEP'));
    await until(() => jobEvent(gw.received, id('quiet'), 'job.started'));
    const job = loop.jobs.get(id('quiet'))!;
    // The fake lead opens its own Bash call `t` and then only sleeps. Wait
    // until the runner has read it, so `b1` below is the latest open call.
    await until(
      () => job.meta.activity?.calls.some(({ id }) => id === 't') === true,
    );
    // The secret sits across the point where the command is clipped.
    const command = `${'x'.repeat(190)} env-value-to-hide ${'y'.repeat(50)}`;
    await appendFile(
      join(job.dir, 'agent.jsonl'),
      JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            { type: 'tool_use', id: 'b1', name: 'Bash', input: { command } },
          ],
        },
      }) + '\n',
    );
    await until(
      () => job.meta.activity?.calls.some(({ id }) => id === 'b1') === true,
    );
    loop.reportActivity();
    await until(() => gw.received.some((m) => m.type === 'activity'));
    const sent = gw.received.find((m) => m.type === 'activity');
    assert.ok(sent?.type === 'activity');
    assert.equal(sent.jobs.length, 1);
    const [activity] = sent.jobs;
    assert.equal(activity?.jobId, id('quiet'));
    assert.equal(activity?.turnEnded, false);
    assert.equal(activity?.command?.text, `${'x'.repeat(190)} [REDACTE…`);
    assert.equal([...(activity?.command?.text ?? '')].length, 200);
    assert.doesNotMatch(JSON.stringify(sent), /env-value/);
    // A background task's command is clipped to 60 characters, also after
    // redaction, and the frame carries only the protocol's fields.
    const background = `cd /work && ${'z'.repeat(50)} env-value-to-hide ${'w'.repeat(20)}`;
    await appendFile(
      join(job.dir, 'agent.jsonl'),
      [
        {
          type: 'assistant',
          message: {
            content: [
              {
                type: 'tool_use',
                id: 'bg',
                name: 'Bash',
                input: {
                  command: background,
                  description: 'Hide it',
                  run_in_background: true,
                },
              },
            ],
          },
        },
        {
          type: 'system',
          subtype: 'background_tasks_changed',
          tasks: [{ task_id: 'b9', description: 'Hide it' }],
        },
        {
          type: 'system',
          subtype: 'task_started',
          task_id: 'b9',
          tool_use_id: 'bg',
          description: 'Hide it',
        },
        {
          type: 'user',
          message: {
            content: ['t', 'b1', 'bg'].map((id) => ({
              type: 'tool_result',
              tool_use_id: id,
              content: 'ok',
            })),
          },
        },
      ]
        .map((line) => JSON.stringify(line) + '\n')
        .join(''),
    );
    await until(() => job.meta.activity?.calls.length === 0);
    const before = gw.received.length;
    loop.reportActivity();
    await until(() => gw.received.length > before);
    const later = gw.received.at(-1);
    assert.ok(later?.type === 'activity');
    assert.deepEqual(Object.keys(later.jobs[0]?.command ?? {}).sort(), [
      'runningMs',
      'text',
    ]);
    assert.equal(later.jobs[0]?.command?.text, `${'z'.repeat(50)} [REDACTED…`);
    assert.doesNotMatch(JSON.stringify(later), /env-valu|Hide it/);
    // A subagent's task, tool and output are redacted before they are clipped.
    await appendFile(
      join(job.dir, 'agent.jsonl'),
      [
        {
          type: 'system',
          subtype: 'task_started',
          task_id: 'a1',
          tool_use_id: 'agent',
          description: 'Check env-value-to-hide',
          task_type: 'local_agent',
          is_backgrounded: true,
        },
        {
          type: 'assistant',
          parent_tool_use_id: 'agent',
          message: {
            content: [
              { type: 'text', text: 'Found env-value-to-hide' },
              {
                type: 'tool_use',
                id: 's1',
                name: 'Bash',
                input: { command },
              },
            ],
          },
        },
      ]
        .map((line) => JSON.stringify(line) + '\n')
        .join(''),
    );
    await until(() => job.meta.activity?.subagents?.[0]?.calls.length === 1);
    const beforeAgents = gw.received.length;
    loop.reportActivity();
    await until(() => gw.received.length > beforeAgents);
    const agents = gw.received.at(-1);
    assert.ok(agents?.type === 'activity');
    const [subagent] = agents.jobs[0]?.subagents ?? [];
    assert.equal(subagent?.title, 'Check [REDACTED]');
    assert.equal(subagent?.output, 'Found [REDACTED]');
    assert.equal(subagent?.tool, `${'x'.repeat(190)} [REDACTE…`);
    assert.doesNotMatch(JSON.stringify(agents), /env-value/);
    // Activity is not a job event: nothing waits for an acknowledgement.
    const { Outbox } = await import('../src/outbox.ts');
    assert.ok(
      (await new Outbox(fixture.paths.outbox).pending()).every(
        (event) => (event.type as string) !== 'activity',
      ),
    );
    gw.send({
      type: 'job.cancel',
      requestId: 'cancel-quiet',
      jobId: id('quiet'),
      reason: 'user',
    });
    await until(() => jobEvent(gw.received, id('quiet'), 'job.result'));
    // A finished job reports nothing.
    const count = gw.received.length;
    loop.reportActivity();
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.ok(gw.received.slice(count).every((m) => m.type !== 'activity'));
  } finally {
    loop.stop();
    await exit;
    gw.close();
  }
});

test('a direct run answers with exec.result, does not hold an update back and ends with an error when the runner stops for it', async () => {
  const gw = await gateway();
  const fixture = await runnerFixture();
  const ssh = join(fixture.root, 'fake-ssh');
  await writeFile(
    ssh,
    '#!/bin/sh\nfor last in "$@"; do :; done\n[ "$last" = sleep ] && exec sleep 30\necho "ran $last"\n',
  );
  await chmod(ssh, 0o755);
  const updates: string[] = [];
  const { loop } = await loopFixture(
    gw.url,
    {
      leadGitEnv: () => ({ GIT_SSH_COMMAND: ssh }),
      onUpdate: async ({ sha }) => {
        updates.push(sha);
        return { exit: true };
      },
    },
    fixture,
  );
  const exit = loop.run(() => {}, 'cleanup');
  const exec = (requestId: string, command: string): GatewayMessage => ({
    type: 'runner.exec',
    requestId,
    destination: 'me@example.com',
    command,
    timeoutMs: 60_000,
  });
  try {
    await until(() => gw.sockets.length === 1);
    gw.send(welcome());
    await until(() => gw.received.some((m) => m.type === 'capacity'));
    gw.send(exec('quick', 'hostname'));
    await until(() =>
      gw.received.some(
        (m) => m.type === 'exec.result' && m.requestId === 'quick',
      ),
    );
    const result = gw.received.find(
      (m) => m.type === 'exec.result' && m.requestId === 'quick',
    );
    assert.equal(
      result?.type === 'exec.result' && result.stdout,
      'ran hostname\n',
    );
    gw.send(exec('slow', 'sleep'));
    await new Promise((resolve) => setTimeout(resolve, 200));
    // An update that is not required does not wait for the direct run.
    gw.send(welcome({ required: false, sha: 'def456' }));
    assert.equal(await exit, 75);
    assert.deepEqual(updates, ['def456']);
    // The error goes out before the socket closes.
    await until(() =>
      gw.received.some((m) => m.type === 'error' && m.requestId === 'slow'),
    );
    const error = gw.received.find(
      (m) => m.type === 'error' && m.requestId === 'slow',
    );
    assert.equal(error?.type === 'error' && error.code, 'runner_stopping');
  } finally {
    loop.stop();
    gw.close();
  }
});

test('the runner keeps its production loop, kill-check and run limits', () => {
  assert.deepEqual(loopLimits, {
    backoffStartMs: 1_000,
    backoffMaxMs: 60_000,
    backoffResetAfterMs: 10 * 60_000,
    pollMs: 1_000,
    resourceCheckMs: 60_000,
    idleStopMs: 30 * 60_000,
    keepFinishedMs: 14 * 24 * 60 * 60_000,
  });
  assert.equal(killCheckMs, 500);
  assert.equal(directRunMinTimeoutMs, 1_000);
});

test('a relayed login that changes the agent status is reported once as agents', async () => {
  const gw = await gateway();
  let status: Awaited<ReturnType<LoopDeps['agentStatus']>> = {
    login: 'ok',
    loginExpiresAt: 1_000,
  };
  const { loop } = await loopFixture(gw.url, {
    agentStatus: async () => status,
    login: {
      answer: async () => {},
      clear: async () => {},
      start: async () => {
        status = { login: 'ok', loginExpiresAt: 2_000 };
      },
    },
  });
  const exit = loop.run(() => {}, 'cleanup');
  try {
    await until(() => gw.sockets.length === 1);
    gw.send(welcome());
    await until(() => gw.received.some((m) => m.type === 'capacity'));
    const hello = gw.received.find((m) => m.type === 'hello');
    assert.deepEqual(hello?.type === 'hello' && hello.capabilities.agents, [
      { kind: 'claude', login: 'ok', loginExpiresAt: 1_000 },
    ]);
    gw.send({
      type: 'login.start',
      requestId: 'login-1',
      method: 'login',
      tool: 'claude',
    });
    await until(() => gw.received.some((m) => m.type === 'agents'));
    assert.deepEqual(
      gw.received.filter((m) => m.type === 'agents'),
      [
        {
          type: 'agents',
          agents: [{ kind: 'claude', login: 'ok', loginExpiresAt: 2_000 }],
        },
      ],
    );
    // An unchanged status after another login is not sent again.
    gw.send({
      type: 'login.start',
      requestId: 'login-2',
      method: 'login',
      tool: 'claude',
    });
    await until(() =>
      gw.received.some((m) => m.type === 'done' && m.requestId === 'login-2'),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(gw.received.filter((m) => m.type === 'agents').length, 1);
  } finally {
    loop.stop();
    await exit;
    gw.close();
  }
});

test("agents.check reports the gateway's changed Claude login at once, keeps the runner's own login, and never sends the key", async () => {
  const gw = await gateway();
  const fixture = await runnerFixture();
  const workspace = join(fixture.root, 'workspace');
  const home = join(workspace, 'agents', 'claude', 'home');
  await mkdir(home, { recursive: true, mode: 0o700 });
  await chmod(join(workspace, 'agents'), 0o700);
  await chmod(join(workspace, 'agents', 'claude'), 0o700);
  const local = { workspace, claudeHome: home };
  // What `/setup login claude` writes: the agent's options and its credential.
  const setGateway = async (
    options: Record<string, unknown>,
    credentials: Record<string, string>,
  ) => {
    await writeFile(
      join(workspace, 'tsugimori.json'),
      JSON.stringify({
        agents: [{ id: 'claude', kind: 'claude-sdk', options }],
      }),
    );
    await writeFile(
      join(home, 'credentials.json'),
      JSON.stringify(credentials),
      { mode: 0o600 },
    );
  };
  const firstKey = 'sk-ant-api03-FIRSTKEYfirstkey0123456789';
  const secondKey = 'sk-ant-usr01-SECONDKEYsecondkey0123456789';
  const runnerKey = 'sk-ant-api03-RUNNERKEYrunnerkey0123456789';
  await setGateway({ apiKeyEnv: 'CLAUDE_KEY' }, { CLAUDE_KEY: firstKey });
  let worked = 0;
  const backend = createBackend('host', {
    config: {} as never,
    paths: fixture.paths,
    codeMount: '',
  });
  const { loop } = await loopFixture(
    gw.url,
    {
      // The gateway-host runner's real status, without the CLI version.
      agentStatus: async () => {
        const status = await claudeStatus(backend, fixture.paths, { local });
        delete status.version;
        worked += 1;
        return status;
      },
    },
    fixture,
  );
  const exit = loop.run(() => {}, 'cleanup');
  const reports = () =>
    gw.received.flatMap((m) => (m.type === 'agents' ? [m.agents] : []));
  const check = async () => {
    const before = reports().length;
    gw.send({ type: 'agents.check' });
    await until(() => reports().length > before);
    return reports().at(-1);
  };
  try {
    // The real status runs `claude --version` before the hello goes out.
    await until(() => gw.received.some((m) => m.type === 'hello'));
    gw.send(welcome());
    await until(() => gw.received.some((m) => m.type === 'capacity'));
    const hello = gw.received.find((m) => m.type === 'hello');
    assert.deepEqual(hello?.type === 'hello' && hello.capabilities.agents, [
      {
        kind: 'claude',
        login: 'shared',
        auth: { source: 'gateway', type: 'api-key', prefix: 'sk-ant-api' },
      },
    ]);

    // A new API key of another kind.
    await setGateway({ apiKeyEnv: 'CLAUDE_KEY' }, { CLAUDE_KEY: secondKey });
    assert.deepEqual(await check(), [
      {
        kind: 'claude',
        login: 'shared',
        auth: { source: 'gateway', type: 'api-key', prefix: 'sk-ant-usr' },
      },
    ]);

    // A workspace ID for an organization-wide key.
    await setGateway(
      { apiKeyEnv: 'CLAUDE_KEY', workspaceId: 'wrkspc_check01' },
      { CLAUDE_KEY: secondKey },
    );
    assert.deepEqual(await check(), [
      {
        kind: 'claude',
        login: 'shared',
        auth: {
          source: 'gateway',
          type: 'api-key',
          prefix: 'sk-ant-usr',
          workspaceId: 'wrkspc_check01',
        },
      },
    ]);

    // Back to the subscription: the key is cleared.
    await setGateway({ apiKeyEnv: null, tokenEnv: null }, {});
    assert.deepEqual(await check(), [
      {
        kind: 'claude',
        login: 'shared',
        auth: { source: 'gateway', type: 'subscription' },
      },
    ]);

    // The runner's own login overrides the gateway's ...
    await writeClaudeSecrets(fixture.paths, { apiKey: runnerKey });
    const own = [
      {
        kind: 'claude',
        login: 'ok',
        auth: { source: 'runner', type: 'api-key', prefix: 'sk-ant-api' },
      },
    ];
    assert.deepEqual(await check(), own);
    // ... so a changed gateway login reports nothing new.
    await setGateway({ apiKeyEnv: 'CLAUDE_KEY' }, { CLAUDE_KEY: firstKey });
    const count = reports().length;
    const checked = worked;
    gw.send({ type: 'agents.check' });
    await until(() => worked > checked);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(reports().length, count);
    assert.deepEqual(reports().at(-1), own);

    const sent = JSON.stringify(gw.received);
    for (const key of [firstKey, secondKey, runnerKey])
      assert.ok(!sent.includes(key.slice(10)), 'a key was sent');
  } finally {
    loop.stop();
    await exit;
    gw.close();
  }
});

test('the hourly check still reports a changed agent login without agents.check', async (t) => {
  const hourly: (() => void)[] = [];
  const original = globalThis.setInterval;
  t.mock.method(
    globalThis,
    'setInterval',
    (work: () => void, ms: number, ...rest: unknown[]) => {
      if (ms === 60 * 60_000) hourly.push(work);
      return original(work, ms, ...rest);
    },
  );
  const gw = await gateway();
  let status: Awaited<ReturnType<LoopDeps['agentStatus']>> = {
    login: 'shared',
    auth: { source: 'gateway', type: 'api-key', prefix: 'sk-ant-api' },
  };
  const { loop } = await loopFixture(gw.url, {
    agentStatus: async () => status,
  });
  const exit = loop.run(() => {}, 'cleanup');
  try {
    await until(() => gw.sockets.length === 1);
    gw.send(welcome());
    await until(() => gw.received.some((m) => m.type === 'capacity'));
    assert.equal(hourly.length, 1);
    status = {
      login: 'shared',
      auth: { source: 'gateway', type: 'subscription' },
    };
    hourly[0]!();
    await until(() => gw.received.some((m) => m.type === 'agents'));
    assert.deepEqual(
      gw.received.filter((m) => m.type === 'agents'),
      [{ type: 'agents', agents: [{ kind: 'claude', ...status }] }],
    );
  } finally {
    loop.stop();
    await exit;
    gw.close();
  }
});

test('each new job reads its login once and records the source and key kind in its accepted event, never the key', async () => {
  const gw = await gateway();
  const key = 'sk-ant-api03-JOBKEYjobkey0123456789';
  let reads = 0;
  const { fixture, loop } = await loopFixture(gw.url, {
    jobSetup: async () => {
      reads += 1;
      return {
        env: { ...identity, ANTHROPIC_API_KEY: key },
        login: { source: 'gateway', type: 'api-key', prefix: 'sk-ant-api' },
      };
    },
  });
  const exit = loop.run(() => {}, 'cleanup');
  try {
    await until(() => gw.sockets.length === 1);
    gw.send(welcome());
    await until(() => gw.received.some((m) => m.type === 'capacity'));
    gw.send({
      type: 'job.dispatch',
      requestId: 'login-job',
      jobId: id('login-job'),
      label: 'test',
      repo: fixture.repo,
      base: 'main',
      branch: 'tsugimori/login-job',
      prompt: 'Add the feature',
      agent: { kind: 'claude' },
      timeoutMs: 60_000,
      activeMs: 0,
      isolated: false,
      query: false,
      delivery: 'branch',
      commitIdentity: 'framework',
    });
    await until(() => gw.received.some((m) => m.type === 'job.accepted'));
    const accepted = gw.received.find((m) => m.type === 'job.accepted');
    assert.deepEqual(accepted?.type === 'job.accepted' && accepted.login, {
      source: 'gateway',
      type: 'api-key',
      prefix: 'sk-ant-api',
    });
    assert.equal(reads, 1);
    assert.doesNotMatch(JSON.stringify(gw.received), /JOBKEY/);
  } finally {
    loop.stop();
    await exit;
    gw.close();
  }
});

test('a gateway-host runner takes its own key or token, refuses a browser login and goes back to the gateway', async () => {
  const gw = await gateway();
  const methods: string[] = [];
  let cleared = 0;
  let status: Awaited<ReturnType<LoopDeps['agentStatus']>> = {
    login: 'ok',
    auth: { source: 'runner', type: 'api-key', prefix: 'sk-ant-api' },
  };
  const { config, loop } = await loopFixture(gw.url, {
    agentStatus: async () => status,
    login: {
      answer: async () => {},
      clear: async () => {
        cleared += 1;
        status = {
          login: 'shared',
          auth: { source: 'gateway', type: 'subscription' },
        };
      },
      start: async (method) => {
        methods.push(method);
      },
    },
  });
  config.local = {
    workspace: '/srv/gateway',
    claudeHome: 'agents/claude/home',
  };
  const exit = loop.run(() => {}, 'cleanup');
  const reply = (requestId: string) =>
    gw.received.find(
      (m) =>
        (m.type === 'error' || m.type === 'done') && m.requestId === requestId,
    );
  try {
    await until(() => gw.sockets.length === 1);
    gw.send(welcome());
    await until(() => gw.received.some((m) => m.type === 'capacity'));
    for (const method of ['api-key', 'token', 'login', 'gateway'] as const)
      gw.send({
        type: 'login.start',
        requestId: `local-${method}`,
        method,
        tool: 'claude',
      });
    await until(() =>
      ['api-key', 'token', 'login', 'gateway'].every((method) =>
        reply(`local-${method}`),
      ),
    );
    assert.equal(reply('local-api-key')?.type, 'done');
    assert.equal(reply('local-token')?.type, 'done');
    // A browser login would replace the gateway's own login file.
    const refused = reply('local-login');
    assert.equal(refused?.type === 'error' && refused.code, 'login_shared');
    assert.deepEqual(methods, ['api-key', 'token']);
    assert.equal(reply('local-gateway')?.type, 'done');
    assert.equal(cleared, 1);
    await until(() => gw.received.some((m) => m.type === 'agents'));
    assert.deepEqual(gw.received.filter((m) => m.type === 'agents').at(-1), {
      type: 'agents',
      agents: [
        {
          kind: 'claude',
          login: 'shared',
          auth: { source: 'gateway', type: 'subscription' },
        },
      ],
    });
    assert.ok(!gw.received.some((m) => m.type === 'login.prompt'));
  } finally {
    loop.stop();
    await exit;
    gw.close();
  }
});

test('a runner on another machine keeps its own login: going back to the gateway is refused', async () => {
  const gw = await gateway();
  let cleared = 0;
  const { loop } = await loopFixture(gw.url, {
    login: {
      answer: async () => {},
      clear: async () => {
        cleared += 1;
      },
      start: async () => {},
    },
  });
  const exit = loop.run(() => {}, 'cleanup');
  try {
    await until(() => gw.sockets.length === 1);
    gw.send(welcome());
    await until(() => gw.received.some((m) => m.type === 'capacity'));
    gw.send({
      type: 'login.start',
      requestId: 'remote-gateway',
      method: 'gateway',
      tool: 'claude',
    });
    await until(() =>
      gw.received.some(
        (m) => m.type === 'error' && m.requestId === 'remote-gateway',
      ),
    );
    const error = gw.received.find(
      (m) => m.type === 'error' && m.requestId === 'remote-gateway',
    );
    assert.equal(error?.type === 'error' && error.code, 'login_not_shared');
    assert.equal(cleared, 0);
  } finally {
    loop.stop();
    await exit;
    gw.close();
  }
});

test('a gh login relayed through the loop reports the new tools once', async () => {
  const gw = await gateway();
  let loggedIn: ('gh' | 'glab')[] = [];
  const backend = {
    exec: async () => ({ code: 1, stdout: '', stderr: '' }),
    interactive: async () =>
      spawn(
        'sh',
        [
          '-c',
          `printf '! First copy your one-time code: 42A2-C06A\\nOpen this URL to continue in your web browser: https://github.com/login/device\\n'
sleep 0.1
exit 0`,
        ],
        { stdio: ['pipe', 'pipe', 'pipe'] },
      ),
  } as unknown as Backend;
  const ghLogin = new GhLogin({
    backend,
    env: async () => ({}),
    log: () => {},
    loggedInTools: async () => {
      loggedIn = ['gh'];
      return loggedIn;
    },
  });
  const { loop } = await loopFixture(gw.url, {
    ghLogin,
    loggedInTools: async () => loggedIn,
  });
  const exit = loop.run(() => {}, 'cleanup');
  try {
    await until(() => gw.sockets.length === 1);
    gw.send(welcome());
    await until(() => gw.received.some((m) => m.type === 'capacity'));
    const hello = gw.received.find((m) => m.type === 'hello');
    assert.deepEqual(
      hello?.type === 'hello' && hello.capabilities.loggedInTools,
      [],
    );
    gw.send({
      type: 'login.start',
      requestId: 'gh-1',
      method: 'login',
      tool: 'gh',
    });
    await until(() => gw.received.some((m) => m.type === 'tools'));
    const kinds = gw.received
      .filter((m) => 'requestId' in m || m.type.startsWith('login.'))
      .map((m) => m.type);
    assert.deepEqual(kinds, ['done', 'login.prompt', 'login.result']);
    const result = gw.received.find((m) => m.type === 'login.result');
    assert.equal(result?.type === 'login.result' && result.ok, true);
    assert.deepEqual(
      gw.received.filter((m) => m.type === 'tools'),
      [{ type: 'tools', loggedInTools: ['gh'] }],
    );
    // Another login with the same outcome reports nothing new.
    gw.send({
      type: 'login.start',
      requestId: 'gh-2',
      method: 'login',
      tool: 'gh',
    });
    await until(
      () => gw.received.filter((m) => m.type === 'login.result').length === 2,
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(gw.received.filter((m) => m.type === 'tools').length, 1);
  } finally {
    loop.stop();
    await exit;
    gw.close();
  }
});

test('gh login requests that cannot run are answered with their reason', async () => {
  const gw = await gateway();
  const { loop } = await loopFixture(gw.url);
  const exit = loop.run(() => {}, 'cleanup');
  const error = (requestId: string) =>
    gw.received.find(
      (m): m is Extract<RunnerMessage, { type: 'error' }> =>
        m.type === 'error' && m.requestId === requestId,
    );
  try {
    await until(() => gw.sockets.length === 1);
    gw.send(welcome());
    await until(() => gw.received.some((m) => m.type === 'capacity'));
    gw.send({
      type: 'login.start',
      requestId: 'gh-token',
      method: 'token',
      tool: 'gh',
    });
    gw.send({
      type: 'login.start',
      requestId: 'gh-missing',
      method: 'login',
      tool: 'gh',
    });
    gw.send({ type: 'login.cancel', requestId: 'gh-cancel', tool: 'gh' });
    await until(() =>
      ['gh-token', 'gh-missing', 'gh-cancel'].every((request) =>
        error(request),
      ),
    );
    assert.equal(error('gh-token')?.code, 'bad_method');
    assert.equal(error('gh-missing')?.code, 'no_gh');
    assert.equal(error('gh-cancel')?.code, 'no_login');
  } finally {
    loop.stop();
    await exit;
    gw.close();
  }
});

test('a Claude login.start without a tool still starts the Claude login', async () => {
  const gw = await gateway();
  const methods: string[] = [];
  const { loop } = await loopFixture(gw.url, {
    login: {
      answer: async () => {},
      clear: async () => {},
      start: async (method) => {
        methods.push(method);
      },
    },
    ghLogin: {
      cancel: () => {},
      start: async () => assert.fail('the gh login must not start'),
    },
  });
  const exit = loop.run(() => {}, 'cleanup');
  try {
    await until(() => gw.sockets.length === 1);
    gw.send(welcome());
    await until(() => gw.received.some((m) => m.type === 'capacity'));
    gw.send({
      type: 'login.start',
      requestId: 'claude-1',
      method: 'token',
    } as unknown as GatewayMessage);
    gw.send({
      type: 'login.start',
      requestId: 'claude-2',
      method: 'login',
      tool: 'claude',
    });
    await until(() => methods.length === 2);
    assert.deepEqual(methods, ['token', 'login']);
  } finally {
    loop.stop();
    await exit;
    gw.close();
  }
});

test('pr.find lists the branch pull requests with gh', async () => {
  const gw = await gateway();
  const scripts: string[] = [];
  let reply: { code: number; stderr: string; stdout: string } = {
    code: 0,
    stdout: JSON.stringify([
      { url: 'https://github.com/o/app/pull/7', state: 'MERGED' },
      { url: 'https://github.com/o/app/pull/5', state: 'CLOSED' },
    ]),
    stderr: '',
  };
  const envs: Record<string, string>[] = [];
  const backend = {
    kind: 'host',
    exec: async (script: string, options: { env: Record<string, string> }) => {
      scripts.push(script);
      envs.push(options.env);
      return reply;
    },
  } as unknown as Backend;
  const { loop } = await loopFixture(gw.url, { backend });
  const exit = loop.run(() => {}, 'cleanup');
  try {
    await until(() => gw.sockets.length === 1);
    gw.send(welcome());
    await until(() => gw.received.some((m) => m.type === 'capacity'));
    gw.send({
      type: 'pr.find',
      requestId: 'pr-1',
      repo: 'o/app',
      branch: "tsugimori/7-it's",
    });
    await until(() => gw.received.some((m) => m.type === 'pr.found'));
    assert.deepEqual(
      gw.received.find((m) => m.type === 'pr.found'),
      {
        type: 'pr.found',
        requestId: 'pr-1',
        prs: [
          { url: 'https://github.com/o/app/pull/7', state: 'MERGED' },
          { url: 'https://github.com/o/app/pull/5', state: 'CLOSED' },
        ],
      },
    );
    assert.equal(
      scripts[0],
      `gh pr list --repo 'o/app' --head 'tsugimori/7-it'\\''s' --state all --json url,state --limit 10`,
    );
    assert.equal(envs[0]?.SECRET_VALUE, 'env-value-to-hide');
    reply = {
      code: 1,
      stdout: '',
      stderr: 'HTTP 401: Bad credentials, token env-value-to-hide',
    };
    gw.send({
      type: 'pr.find',
      requestId: 'pr-2',
      repo: 'o/app',
      branch: 'tsugimori/8',
    });
    await until(() =>
      gw.received.some((m) => m.type === 'error' && m.requestId === 'pr-2'),
    );
    const error = gw.received.find(
      (m) => m.type === 'error' && m.requestId === 'pr-2',
    );
    assert.ok(error?.type === 'error');
    assert.equal(error.code, 'pr_find_failed');
    assert.match(error.detail ?? '', /HTTP 401: Bad credentials/);
    assert.doesNotMatch(error.detail ?? '', /env-value-to-hide/);
  } finally {
    loop.stop();
    await exit;
    gw.close();
  }
});

test("a job's ghToken reaches its lead as GH_TOKEN but never disk or the gateway", async () => {
  const gw = await gateway();
  const token = 'gho_jobtoken0123456789abcdefghij';
  const redactor = new Redactor();
  const { fixture, loop } = await loopFixture(gw.url, {
    redactor,
    // The runner never starts a gh login by itself, also not for a job.
    ghLogin: {
      cancel: () => assert.fail('no gh login runs'),
      start: async () => assert.fail('the gh login must not start'),
    },
  });
  const exit = loop.run(() => {}, 'cleanup');
  const jobId = id('gh-token');
  try {
    await until(() => gw.sockets.length === 1);
    gw.send(welcome());
    await until(() => gw.received.some((m) => m.type === 'capacity'));
    gw.send({
      ...(dispatch(fixture.repo, jobId, 'Add the feature') as Extract<
        GatewayMessage,
        { type: 'job.dispatch' }
      >),
      ghToken: token,
    });
    await until(() => jobEvent(gw.received, jobId, 'job.result'));
    const job = loop.jobs.get(jobId)!;
    const meta = await readFile(join(job.dir, 'meta.json'), 'utf8');
    assert.doesNotMatch(meta, new RegExp(token));
    assert.equal('ghToken' in job.meta.dispatch, false);
    const call = JSON.parse(
      (await readFile(join(job.dir, 'calls.jsonl'), 'utf8')).split('\n')[0]!,
    ) as { ghToken?: string };
    assert.equal(call.ghToken, token);
    assert.equal(redactor.redact(`x ${token} y`), 'x [REDACTED] y');
    assert.doesNotMatch(JSON.stringify(gw.received), new RegExp(token));
  } finally {
    loop.stop();
    await exit;
    gw.close();
  }
});

test('welcome.ghTokens gives a kept job its ghToken again after a restart', async () => {
  const gw = await gateway();
  const token = 'gho_restoredtoken0123456789abcdef';
  const fixture = await runnerFixture();
  const jobId = id('gh-restore');
  // A job the runner held before it restarted, still queued.
  const job = new ClaudeJob(
    { jobsDir: fixture.paths.jobs } as never,
    ClaudeJob.newMeta(
      dispatch(fixture.repo, jobId, 'Add the feature') as Extract<
        GatewayMessage,
        { type: 'job.dispatch' }
      >,
      0,
    ),
  );
  await job.save();
  const redactor = new Redactor();
  const { loop } = await loopFixture(gw.url, { redactor }, fixture);
  const exit = loop.run(() => {}, 'cleanup');
  try {
    await until(() => gw.sockets.length === 1);
    gw.send({
      ...(welcome() as Extract<GatewayMessage, { type: 'welcome' }>),
      reconcile: { keep: [jobId], cancel: [] },
      ghTokens: [
        { jobId, ghToken: token },
        { jobId: 'unknown-job', ghToken: 'gho_unknownjob0123456789abcdef' },
      ],
    });
    await until(() => jobEvent(gw.received, jobId, 'job.result'));
    const call = JSON.parse(
      (await readFile(join(job.dir, 'calls.jsonl'), 'utf8')).split('\n')[0]!,
    ) as { ghToken?: string };
    assert.equal(call.ghToken, token);
    assert.equal(redactor.redact(token), '[REDACTED]');
  } finally {
    loop.stop();
    await exit;
    gw.close();
  }
});

test('a host runner ignores the gateway’s Claude CLI version: nothing is downloaded or stored and jobs run claude from the PATH', async () => {
  const gw = await gateway();
  const fixture = await runnerFixture();
  const { loop } = await loopFixture(gw.url, {}, fixture);
  const exit = loop.run(() => {}, 'cleanup');
  try {
    await until(() => gw.sockets.length === 1);
    gw.send({ ...welcome(), claudeCli: '9.9.10' } as GatewayMessage);
    await until(() => gw.received.some((m) => m.type === 'capacity'));
    gw.send({ type: 'claude.cli', version: '9.9.11' });
    gw.send(dispatch(fixture.repo, id('host-cli'), 'Add the feature'));
    await until(() => jobEvent(gw.received, id('host-cli'), 'job.result'));
    const calls = (
      await readFile(
        join(fixture.paths.jobs, id('host-cli'), 'calls.jsonl'),
        'utf8',
      )
    )
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { args: string[] });
    // The fake `claude` on the PATH ran the turn.
    assert.ok(calls.length > 0);
    await assert.rejects(readFile(fixture.paths.claudeCliVersion), {
      code: 'ENOENT',
    });
    await assert.rejects(readFile(join(fixture.paths.root, 'claude-cli')), {
      code: 'ENOENT',
    });
    assert.equal(gw.received.filter((m) => m.type === 'agents').length, 0);
    assert.ok(
      !gw.received.some(
        (m) => m.type === 'log' && m.event === 'unknown_message',
      ),
    );
  } finally {
    loop.stop();
    await exit;
    gw.close();
  }
});

test('a container runner follows welcome.claudeCli and claude.cli, settles at each poll and reports cliError', async () => {
  const gw = await gateway();
  const followed: string[] = [];
  let error: string | undefined;
  let settles = 0;
  let changed = () => {};
  const claudeCli: ClaudeCliFollower = {
    error: () => error,
    follow: async (version) => {
      followed.push(version);
    },
    onChange: (listener) => (changed = listener),
    settle: async () => {
      settles += 1;
    },
  };
  const { loop } = await loopFixture(gw.url, { claudeCli });
  const exit = loop.run(() => {}, 'cleanup');
  try {
    await until(() => gw.sockets.length === 1);
    gw.send({ ...welcome(), claudeCli: '9.9.10' } as GatewayMessage);
    await until(() => followed.length === 1);
    gw.send({ type: 'claude.cli', version: '9.9.11' });
    await until(() => followed.length === 2);
    assert.deepEqual(followed, ['9.9.10', '9.9.11']);
    await until(() => settles > 1);
    // A failed build is reported with the agent.
    error = 'The runner image with Claude CLI 9.9.11 failed to build: 404';
    changed();
    await until(() =>
      gw.received.some(
        (m) =>
          m.type === 'agents' &&
          m.agents.some((agent) => agent.cliError === error),
      ),
    );
  } finally {
    loop.stop();
    await exit;
    gw.close();
  }
});
