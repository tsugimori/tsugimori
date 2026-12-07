import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { connect as netConnect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { chooseBackend, run } from '../src/backends.ts';
import {
  parseRunnerConfig,
  resolveRunnerEnv,
  runnerPaths,
} from '../src/config.ts';
import { mirrorPath } from '../src/git.ts';
import { pairUrl, runnerMain } from '../src/index.ts';
import { handleJobMcp } from '../src/job-mcp.ts';
import { backoffDelay, socketUrl } from '../src/loop.ts';
import { Outbox } from '../src/outbox.ts';
import {
  bypassesProxy,
  connectTunnel,
  proxyAgent,
  proxyFor,
} from '../src/proxy.ts';
import { errorDetail, Redactor } from '../src/redact.ts';

const fix = { podman: 'fix podman', docker: 'fix docker', host: 'fix host' };

test('the first working backend is chosen and host only when listed', async () => {
  const probe = async (kind: string) => {
    if (kind === 'podman') throw new Error('podman: command not found');
  };
  const chosen = await chooseBackend(['podman', 'docker'], fix, probe);
  assert.equal(chosen.kind, 'docker');
  assert.deepEqual(chosen.failures, [
    {
      backend: 'podman',
      error: 'podman: command not found',
      fix: 'fix podman',
    },
  ]);
  const none = await chooseBackend(['podman', 'docker'], fix, async () => {
    throw new Error('broken');
  });
  assert.equal(none.kind, undefined);
  assert.deepEqual(
    none.failures.map((failure) => [failure.backend, failure.fix]),
    [
      ['podman', 'fix podman'],
      ['docker', 'fix docker'],
    ],
  );
  const probed: string[] = [];
  await chooseBackend(['podman', 'docker'], fix, async (kind) => {
    probed.push(kind);
    throw new Error('no');
  });
  assert.ok(!probed.includes('host'));
  assert.equal(
    (await chooseBackend(['podman', 'host'], fix, probe)).kind,
    'host',
  );
});

test('a missing engine binary is reported as not installed', async () => {
  const chosen = await chooseBackend(['podman'], fix, async () => {
    await run('tsugimori-no-such-binary', []);
  });
  assert.match(chosen.failures[0]!.error, /not installed/);
});

test('NO_PROXY matches suffixes, *, IPs, ports and always loopback', () => {
  assert.ok(bypassesProxy('127.0.0.1', 80, ''));
  assert.ok(bypassesProxy('localhost', 80, ''));
  assert.ok(bypassesProxy('api.example.com', 443, 'example.com'));
  assert.ok(bypassesProxy('api.example.com', 443, '.example.com'));
  assert.ok(!bypassesProxy('badexample.com', 443, 'example.com'));
  assert.ok(bypassesProxy('anything', 443, '*'));
  assert.ok(bypassesProxy('10.0.0.2', 443, '10.0.0.2'));
  assert.ok(!bypassesProxy('10.0.0.3', 443, '10.0.0.2'));
  assert.ok(bypassesProxy('gw.example.com', 8443, 'gw.example.com:8443'));
  assert.ok(!bypassesProxy('gw.example.com', 443, 'gw.example.com:8443'));
  const settings = { https: 'http://proxy:3128', http: 'http://plain:3128' };
  assert.equal(
    proxyFor(new URL('wss://gw.example.com/runner'), settings)?.host,
    'proxy:3128',
  );
  assert.equal(
    proxyFor(new URL('ws://gw.example.com/runner'), settings)?.host,
    'plain:3128',
  );
  assert.equal(
    proxyFor(new URL('ws://127.0.0.1:8789/runner'), settings),
    undefined,
  );
});

test('CONNECT tunnels send proxy credentials and carry HTTP traffic', async () => {
  const target = createServer((_req, res) => res.end('through'));
  target.listen(0, '127.0.0.1');
  await once(target, 'listening');
  const targetPort = (target.address() as { port: number }).port;
  const seen: string[] = [];
  const proxy = createServer();
  proxy.on('connect', (req, socket) => {
    seen.push(`${req.url} ${req.headers['proxy-authorization'] ?? ''}`);
    const [host, port] = req.url!.split(':');
    const upstream = netConnect(Number(port), host!, () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  const proxyUrl = new URL(
    `http://user:p%40ss@127.0.0.1:${(proxy.address() as { port: number }).port}`,
  );
  try {
    const socket = await connectTunnel(proxyUrl, '127.0.0.1', targetPort);
    socket.destroy();
    assert.equal(
      seen[0],
      `127.0.0.1:${targetPort} Basic ${Buffer.from('user:p@ss').toString('base64')}`,
    );
    // A non-loopback name goes through the proxy; the proxy reaches the local target.
    const agent = proxyAgent(new URL(`http://gateway.test:${targetPort}/`), {
      http: proxyUrl.href,
    });
    assert.ok(agent);
    const body = await new Promise<string>((resolve, reject) => {
      const req = request(
        {
          host: '127.0.0.1',
          port: targetPort,
          path: '/',
          agent,
          headers: { host: 'gateway.test' },
        },
        (res) => {
          let text = '';
          res.on('data', (chunk: Buffer) => (text += chunk.toString()));
          res.on('end', () => resolve(text));
        },
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(body, 'through');
    const refused = createServer();
    refused.on('connect', (_req, socket) =>
      socket.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n'),
    );
    refused.listen(0, '127.0.0.1');
    await once(refused, 'listening');
    const port = (refused.address() as { port: number }).port;
    const error = await connectTunnel(
      new URL(`http://user:secret@127.0.0.1:${port}`),
      'x.test',
      443,
    ).catch((failure: unknown) => failure as Error);
    assert.ok(error instanceof Error);
    assert.match(error.message, /407/);
    assert.doesNotMatch(error.message, /secret/);
    refused.closeAllConnections();
    refused.close();
  } finally {
    proxy.closeAllConnections();
    proxy.close();
    target.closeAllConnections();
    target.close();
  }
});

test('the redactor removes the token, env values, keys and proxy credentials', () => {
  const redactor = new Redactor();
  redactor.add('runner-token-value', 'env-secret-1234');
  const text = redactor.redact(
    'token runner-token-value env env-secret-1234 key sk-ant-abcdefghijklmnop proxy http://user:pass@proxy:3128 -----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----',
  );
  assert.doesNotMatch(
    text,
    /runner-token-value|env-secret-1234|sk-ant-abc|user:pass|abc\n/,
  );
  const detail = errorDetail(new Error('outer', { cause: new Error('inner') }));
  assert.match(detail, /outer[\s\S]*caused by: Error: inner/);
});

test('the outbox persists events, drops acknowledged ones and survives a restart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tsugimori-outbox-'));
  const outbox = new Outbox(dir);
  const first = await outbox.append({ type: 'job.accepted', jobId: 'job-1' });
  const second = await outbox.append({
    type: 'job.progress',
    jobId: 'job-1',
    text: 'a',
    at: 1,
  });
  assert.deepEqual([first.seq, second.seq], [1, 2]);
  const restarted = new Outbox(dir);
  assert.deepEqual(
    (await restarted.pending()).map((event) => event.seq),
    [1, 2],
  );
  await restarted.ack('job-1', 1);
  assert.deepEqual(
    (await restarted.pending()).map((event) => event.seq),
    [2],
  );
  // Numbering continues after a restart.
  assert.equal(
    (await restarted.append({ type: 'job.accepted', jobId: 'job-1' })).seq,
    3,
  );
  await restarted.ack('job-1', 3);
  assert.deepEqual(await restarted.pending(), []);
});

test('the job MCP server records progress and questions', () => {
  const records: unknown[] = [];
  const record = (entry: unknown) => records.push(entry);
  const list = handleJobMcp({ id: 1, method: 'tools/list' }, record);
  assert.deepEqual(
    (list as { result: { tools: { name: string }[] } }).result.tools.map(
      (tool) => tool.name,
    ),
    ['progress', 'ask'],
  );
  handleJobMcp(
    {
      id: 2,
      method: 'tools/call',
      params: { name: 'progress', arguments: { text: 'x'.repeat(400) } },
    },
    record,
    () => 5,
  );
  const ask = handleJobMcp(
    {
      id: 3,
      method: 'tools/call',
      params: {
        name: 'ask',
        arguments: { question: 'Which?', options: ['a', 1] },
      },
    },
    record,
    () => 6,
  );
  assert.match(JSON.stringify(ask), /End your turn now/);
  assert.deepEqual(records, [
    { tool: 'progress', text: 'x'.repeat(300), at: 5 },
    { tool: 'ask', question: 'Which?', options: ['a'], at: 6 },
  ]);
  assert.equal(
    handleJobMcp({ method: 'notifications/initialized' }, record),
    undefined,
  );
});

test('URLs, mirrors, backoff and config', () => {
  assert.equal(
    pairUrl('ws://127.0.0.1:8789/runner').href,
    'http://127.0.0.1:8789/runner/pair',
  );
  assert.equal(
    pairUrl('https://hooks.example.com').href,
    'https://hooks.example.com/runner/pair',
  );
  assert.equal(
    socketUrl('https://hooks.example.com').href,
    'wss://hooks.example.com/runner',
  );
  assert.equal(
    socketUrl('ws://127.0.0.1:8789/runner').href,
    'ws://127.0.0.1:8789/runner',
  );
  const paths = runnerPaths('/home/u/tsugimori-runner');
  assert.equal(
    mirrorPath(paths, 'git@github.com:owner/repo.git'),
    '/home/u/tsugimori-runner/work/repos/github.com/owner/repo.git',
  );
  assert.equal(
    mirrorPath(paths, 'https://github.com/owner/repo'),
    '/home/u/tsugimori-runner/work/repos/github.com/owner/repo.git',
  );
  assert.throws(
    () => mirrorPath(paths, 'git@github.com:owner/../repo.git'),
    /Not a git URL/,
  );
  assert.equal(
    backoffDelay(0, () => 0.5),
    1_000,
  );
  assert.equal(
    backoffDelay(10, () => 0.5),
    60_000,
  );
  assert.equal(
    backoffDelay(10, () => 1),
    72_000,
  );
  const config = parseRunnerConfig({
    gateway: { url: 'wss://x', runnerId: 'runner', token: 't' },
    git: { name: 'n', email: 'e' },
  });
  assert.deepEqual(config.isolation, ['podman', 'docker']);
  assert.equal(config.maxJobs, 10);
  assert.throws(
    () => parseRunnerConfig({ ...config, isolation: ['vm'] }),
    /isolation/,
  );
  assert.deepEqual(
    resolveRunnerEnv({ A: 'x', B: { fromEnv: 'HOST_B' } }, { HOST_B: 'y' }),
    { A: 'x', B: 'y' },
  );
  assert.throws(
    () => resolveRunnerEnv({ B: { fromEnv: 'MISSING' } }, {}),
    /MISSING/,
  );
});

test('runner connect --local without a code reports a gateway that cannot pair', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tsugimori-local-pair-'));
  const printed: string[] = [];
  const asked: string[] = [];
  const code = await runnerMain(
    ['connect', '--dir', join(dir, 'runner'), '--local', join(dir, 'ws')],
    {
      pairLocal: async (workspace) => {
        asked.push(workspace);
        throw new Error('The gateway in this workspace is not running');
      },
      print: (text) => printed.push(text),
    },
  );
  assert.equal(code, 1);
  assert.deepEqual(asked, [join(dir, 'ws')]);
  assert.match(
    printed.at(-1)!,
    /could not pair with the gateway on this host: The gateway in this workspace is not running/u,
  );
});
