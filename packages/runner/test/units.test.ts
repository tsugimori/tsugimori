import {
  formatRunnerTools,
  parseRunnerTools,
} from '@tsugimori/core/runner-protocol';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  appendFile,
  mkdtemp,
  readFile,
  stat,
  writeFile,
} from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { connect as netConnect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { chooseBackend, imageTag, run } from '../src/backends.ts';
import {
  parseRunnerConfig,
  resolveRunnerEnv,
  runnerPaths,
} from '../src/config.ts';
import {
  ensureWorkKey,
  gitEnv,
  githubKnownHosts,
  mirrorPath,
  seedKnownHosts,
} from '../src/git.ts';
import { containerfile, toolReleases } from '../src/image.ts';
import {
  chooseTools,
  installedTools,
  pairUrl,
  runnerMain,
} from '../src/index.ts';
import { handleJobMcp } from '../src/job-mcp.ts';
import { backoffDelay, socketUrl } from '../src/loop.ts';
import { runnerMessages } from '../src/messages.ts';
import { Outbox } from '../src/outbox.ts';
import {
  bypassesProxy,
  connectTunnel,
  proxyAgent,
  proxyFor,
} from '../src/proxy.ts';
import { errorDetail, Redactor } from '../src/redact.ts';
import { forgeOf, leadRules } from '../src/rules.ts';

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
    ['progress', 'ask', 'delivery'],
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

test('the job MCP server records delivery reports and refuses incomplete ones', () => {
  const records: unknown[] = [];
  const call = (args: Record<string, unknown>) =>
    JSON.stringify(
      handleJobMcp(
        {
          id: 1,
          method: 'tools/call',
          params: { name: 'delivery', arguments: args },
        },
        (entry) => records.push(entry),
        () => 7,
      ),
    );
  const sha = 'b'.repeat(40);
  assert.match(call({ ref: 'main' }), /ref and sha together/);
  assert.match(call({ ref: 'main', sha: 'abc' }), /full commit hashes/);
  assert.match(call({}), /or error when nothing was pushed/);
  assert.match(
    call({
      ref: 'tsugimori/7-a',
      sha,
      base: 'c'.repeat(40),
      url: 'https://gitlab.com/o/a/-/merge_requests/3',
    }),
    /Recorded/,
  );
  assert.match(call({ error: 'remote: Permission denied (403)' }), /Recorded/);
  const compareUrl = 'https://github.com/o/a/compare/main...tsugimori/7-a';
  assert.match(
    call({
      ref: 'tsugimori/7-a',
      sha,
      url: 'https://github.com/o/a/pull/3',
      compareUrl,
    }),
    /not both/,
  );
  assert.match(
    call({
      ref: 'tsugimori/7-a',
      sha,
      compareUrl,
      error: 'pull request create failed: HTTP 403',
    }),
    /Recorded/,
  );
  assert.deepEqual(records, [
    {
      tool: 'delivery',
      at: 7,
      ref: 'tsugimori/7-a',
      sha,
      base: 'c'.repeat(40),
      url: 'https://gitlab.com/o/a/-/merge_requests/3',
    },
    { tool: 'delivery', at: 7, error: 'remote: Permission denied (403)' },
    {
      tool: 'delivery',
      at: 7,
      ref: 'tsugimori/7-a',
      sha,
      compareUrl,
      error: 'pull request create failed: HTTP 403',
    },
  ]);
});

test('the lead rules describe each delivery mode', () => {
  const rules = (
    delivery: 'branch' | 'direct' | 'pr',
    repo = 'git@github.com:o/app.git',
  ) => leadRules({ base: 'main', branch: 'tsugimori/7-a', delivery, repo });
  for (const delivery of ['branch', 'direct', 'pr'] as const) {
    const text = rules(delivery);
    // Every mode works on the feature branch and reports through `delivery`.
    assert.match(text, /git worktree on the feature branch `tsugimori\/7-a`/);
    assert.match(text, /call the `delivery` tool once/);
    assert.match(text, /do not switch to another delivery mode/);
    assert.match(text, new RegExp(`Delivery mode \`${delivery}\``));
  }
  const branch = rules('branch');
  assert.match(
    branch,
    /git push --force-with-lease origin HEAD:refs\/heads\/tsugimori\/7-a/,
  );
  assert.match(branch, /do not open a pull or merge request/);
  assert.doesNotMatch(branch, /HEAD:refs\/heads\/main/);
  const pr = rules('pr');
  assert.match(pr, /GitHub pull request .*gh pr create --base main/);
  assert.doesNotMatch(pr, /HEAD:refs\/heads\/main/);
  assert.match(
    rules('pr', 'https://gitlab.example.com/o/app.git'),
    /GitLab merge request .*glab mr create --target-branch main/,
  );
  assert.match(
    rules('pr', 'ssh://git@git.example.com/o/app.git'),
    /find out from the remote URL which host it is/,
  );
  const direct = rules('direct');
  assert.match(
    direct,
    /git push origin HEAD:refs\/heads\/main` \(never force\)/,
  );
  assert.match(
    direct,
    /rebase onto the new `origin\/main`, rerun the checks and push again/,
  );
  assert.match(direct, /report the conflicting files/);
  const query = leadRules({
    base: 'main',
    branch: null,
    delivery: null,
    repo: null,
  });
  assert.doesNotMatch(query, /delivery/i);
  assert.equal(forgeOf('git@github.com:o/a.git'), 'github');
  assert.equal(forgeOf('https://token@gitlab.com/o/a'), 'gitlab');
  assert.equal(forgeOf('file:///srv/a.git'), undefined);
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

test('gh and glab: the choice is parsed, asked on a terminal and stored', async () => {
  assert.deepEqual(parseRunnerTools('glab,gh'), ['gh', 'glab']);
  assert.deepEqual(parseRunnerTools('none'), []);
  assert.equal(parseRunnerTools('svn'), undefined);
  assert.equal(parseRunnerTools(''), undefined);
  assert.equal(formatRunnerTools([]), 'none');
  const base = {
    gateway: { url: 'wss://x', runnerId: 'runner', token: 't' },
    git: { name: 'n', email: 'e' },
  };
  assert.deepEqual(parseRunnerConfig(base).tools, []);
  assert.deepEqual(
    parseRunnerConfig({ ...base, tools: ['glab', 'gh'] }).tools,
    ['gh', 'glab'],
  );
  assert.throws(
    () => parseRunnerConfig({ ...base, tools: ['svn'] }),
    /tools lists gh or glab/,
  );
  const text = runnerMessages('en');
  const printed: string[] = [];
  const answers = ['svn', 'gh'];
  const terminal = {
    ask: async () => answers.shift()!,
    close: () => {},
    interactive: true,
  };
  assert.deepEqual(
    await chooseTools(undefined, terminal, text, (line) => printed.push(line)),
    { tools: ['gh'], asked: true },
  );
  assert.match(printed[0]!, /svn is not a tool choice/);
  // A flag wins; without a terminal nothing is installed.
  assert.deepEqual(await chooseTools(['glab'], terminal, text, () => {}), {
    tools: ['glab'],
    asked: true,
  });
  assert.deepEqual(
    await chooseTools(
      undefined,
      { ...terminal, interactive: false },
      text,
      () => {},
    ),
    { tools: [], asked: false },
  );
  assert.match(
    text.toolsLater('/r/runner.json'),
    /"tools": \["gh", "glab"\].*\/r\/runner\.json/,
  );
  assert.equal(
    await runnerMain(['connect', 'ws://x', 'code', '--tools', 'svn'], {
      print: () => {},
    }),
    2,
  );
  // Containers have the configured tools; the host has what is on its PATH.
  assert.deepEqual(await installedTools('podman', ['glab']), ['glab']);
  assert.deepEqual(
    await installedTools('host', ['glab'], async (tool) => tool === 'gh'),
    ['gh'],
  );
});

test('the image installs the chosen tools at pinned, checksum-verified versions', () => {
  assert.doesNotMatch(containerfile([]), /cli\/cli|glab/);
  const both = containerfile(['gh', 'glab']);
  for (const tool of ['gh', 'glab'] as const) {
    assert.ok(both.includes(`_${toolReleases[tool].version}_linux_`), tool);
    assert.ok(both.includes(`/usr/local/bin/${tool}`), tool);
  }
  assert.match(both, /sha256sum -c sum/);
  assert.match(both, /dpkg --print-architecture/);
  // A changed choice is a new image tag, so the container is recreated.
  assert.notEqual(imageTag([]), imageTag(['gh']));
  assert.notEqual(imageTag(['gh']), imageTag(['gh', 'glab']));
  assert.equal(imageTag(['gh']), imageTag(['gh']));
});

test('known hosts keep GitHub pinned and record other hosts on first use', async () => {
  const paths = runnerPaths(await mkdtemp(join(tmpdir(), 'tsugimori-hosts-')));
  const pinned = githubKnownHosts.join('\n') + '\n';
  await seedKnownHosts(paths);
  assert.equal(await readFile(paths.knownHosts, 'utf8'), pinned);
  assert.equal((await stat(paths.knownHosts)).mode & 0o777, 0o600);
  // ssh appended a host it reached first; seeding again keeps it.
  const recorded = 'gitlab.example.com ssh-ed25519 AAAArecorded';
  await appendFile(paths.knownHosts, recorded);
  await seedKnownHosts(paths);
  assert.equal(await readFile(paths.knownHosts, 'utf8'), pinned + recorded);
  // A file without the pinned keys gets them after its own entries.
  await writeFile(paths.knownHosts, recorded + '\n');
  await seedKnownHosts(paths);
  assert.equal(
    await readFile(paths.knownHosts, 'utf8'),
    recorded + '\n' + pinned,
  );
  const ssh = gitEnv(paths, {
    connectHelper: '/c.js',
    proxied: false,
  }).GIT_SSH_COMMAND!;
  assert.match(ssh, /StrictHostKeyChecking=accept-new/);
  assert.ok(ssh.includes(`UserKnownHostsFile='${paths.knownHosts}'`));
  assert.ok(paths.knownHosts.startsWith(paths.hosts + '/'));
});

test(
  'a new work key is named with a random id and kept afterwards',
  { skip: spawnSync('ssh-keygen', ['-?']).error ? 'no ssh-keygen' : false },
  async () => {
    const paths = runnerPaths(await mkdtemp(join(tmpdir(), 'tsugimori-key-')));
    const publicKey = await ensureWorkKey(paths);
    const [type, , comment] = publicKey.split(' ');
    assert.equal(type, 'ssh-ed25519');
    assert.match(comment ?? '', /^tsugimori-runner-[a-z2-7]{8}$/u);
    assert.equal(await ensureWorkKey(paths), publicKey);
    const other = runnerPaths(await mkdtemp(join(tmpdir(), 'tsugimori-key-')));
    assert.notEqual((await ensureWorkKey(other)).split(' ')[2], comment);
  },
);
