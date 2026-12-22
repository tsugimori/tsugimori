import {
  forgeOf,
  formatRunnerTools,
  parseRunnerTools,
} from '@tsugimori/core/runner-protocol';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  appendFile,
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { connect as netConnect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import type { GitRemote } from '../src/git.ts';

import {
  chooseBackend,
  createBackend,
  imageTag,
  run,
} from '../src/backends.ts';
import {
  parseRunnerConfig,
  resolveRunnerEnv,
  runnerPaths,
} from '../src/config.ts';
import {
  ensureWorkKey,
  fetchMirror,
  gitEnv,
  githubKnownHosts,
  mirrorPath,
  seedKnownHosts,
} from '../src/git.ts';
import {
  claudeCodeVersion,
  containerfile,
  toolReleases,
} from '../src/image.ts';
import {
  chooseTools,
  installedTools,
  loggedInTools,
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
import { leadRules } from '../src/rules.ts';
import { codeMount } from '../src/update.ts';
import { runnerFixture } from './helpers.ts';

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

test('the outbox continues the numbering after a restart once every event was acknowledged', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tsugimori-outbox-'));
  const outbox = new Outbox(dir);
  await outbox.append({ type: 'job.accepted', jobId: 'job-1' });
  const queued = await outbox.append({
    type: 'job.queued',
    jobId: 'job-1',
    reason: { code: 'updating', detail: 'def456' },
  });
  await outbox.ack('job-1', queued.seq);
  assert.deepEqual(await outbox.pending(), []);
  // A new process knows nothing in memory; the kept number is all it has.
  const restarted = new Outbox(dir);
  await restarted.restore();
  assert.equal(restarted.seq('job-1'), 2);
  const started = await restarted.append({
    type: 'job.started',
    jobId: 'job-1',
    branch: 'tsugimori/test-1',
    baseSha: 'abc123',
    sessionId: null,
  });
  assert.equal(started.seq, 3);
  // Unacknowledged events still count when they are higher.
  const again = new Outbox(dir);
  await again.restore();
  assert.equal(again.seq('job-1'), 3);
  // A removed job leaves nothing behind.
  await again.forget('job-1');
  const fresh = new Outbox(dir);
  await fresh.restore();
  assert.equal(fresh.seq('job-1'), 0);
  assert.deepEqual(await fresh.pending(), []);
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
  ) =>
    leadRules({
      artifacts: true,
      base: 'main',
      branch: 'tsugimori/7-a',
      delivery,
      repo,
    });
  for (const delivery of ['branch', 'direct', 'pr'] as const) {
    const text = rules(delivery);
    // Long work runs in the background, so supplements reach the lead.
    assert.match(
      text,
      /Dispatch your own subagents \(the Task tool\), in the background so supplements reach you,/,
    );
    // Every mode works on the feature branch and reports through `delivery`.
    assert.match(text, /git worktree on the feature branch `tsugimori\/7-a`/);
    assert.match(text, /call the `delivery` tool once/);
    assert.match(text, /do not switch to another delivery mode/);
    assert.match(text, new RegExp(`Delivery mode \`${delivery}\``));
    // The lead never starts a gh login itself; the owner gets the code.
    assert.match(
      text,
      /never run `gh auth login` yourself: say in your report that the runner needs a `gh` login, and Tsugimori starts one with `\/setup login <runner> gh`/,
    );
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
    artifacts: true,
    base: 'main',
    branch: null,
    delivery: null,
    repo: null,
  });
  assert.doesNotMatch(query, /delivery/i);
  // A change job's lead checks the requirements against the code first; a
  // query's lead does not.
  for (const delivery of ['branch', 'direct', 'pr'] as const)
    for (const rule of [
      'Before you change any file, check new or changed requirements yourself, in this job, against the code and their opening section',
      'what cannot be done; what is extra because it already exists or is not needed; which premise does not hold; which requirement does not trace back to the opening section; what the work needs beyond the list of what it adds',
      'when the requirements answer whether what exists can do it, whether something in the code already does; and which behavior of the flows you will change must not change but is not listed.',
      'stop before you change any file and ask once with all of them, each with your recommendation; for something beyond the list of what it adds, the answer is to drop it into what it does not do or to add it to the list.',
      'When only unlisted behavior that must not change is missing, do not stop: add it yourself. When you find nothing, go ahead and say in the report that you checked and found nothing.',
      'Work that only continues the same requirements, such as coming back to merge, does not check again.',
      'Write one test for each behavior that must not change, listed or added by you.',
      "Start it by going through the requirements' opening section: for each point of what the same situation shows after this ships, whether it is done and how you checked it, or, when you could not check it, what blocked the check and what checking it needs; then what you actually added, compared with the list of what it adds",
    ])
      assert.ok(rules(delivery).includes(rule), `${delivery}: ${rule}`);
  assert.doesNotMatch(query, /opening section/u);
  assert.equal(forgeOf('git@github.com:o/a.git'), 'github');
  assert.equal(forgeOf('https://token@gitlab.com/o/a'), 'gitlab');
  assert.equal(forgeOf('file:///srv/a.git'), undefined);
});

test('the lead rules publish a design artifact only when the request asks for one', () => {
  const change = (artifacts: boolean) =>
    leadRules({
      artifacts,
      base: 'main',
      branch: 'tsugimori/7-a',
      delivery: 'pr',
      repo: null,
    });
  const query = leadRules({
    artifacts: true,
    base: 'main',
    branch: null,
    delivery: null,
    repo: null,
  });
  for (const text of [change(true), query]) {
    // Jobs that do not ask for a design publish nothing.
    assert.match(
      text,
      /Publish a Claude Design artifact only when the request asks for a design/,
    );
    assert.match(
      text,
      /A request that does not ask for a design publishes nothing/,
    );
    assert.match(text, /use `\/design` \(the `Artifact` tool\)/);
    assert.match(
      text,
      /read the artifact's latest version and its comments with the `Artifact` and `ArtifactComments` tools/,
    );
    assert.match(text, /otherwise at `docs\/design\/<ticket>\.html`/);
    assert.match(text, /"Artifact cannot be published: <reason>"/);
  }
  assert.match(
    query,
    /a Claude Design artifact the request asks for is the only thing you publish/,
  );
  const token = change(false);
  assert.match(
    token,
    /"Artifact cannot be published: the runner is not logged in with a claude\.ai account"/,
  );
  assert.doesNotMatch(token, /\/design/);
});

test('the lead checks what it can before it asks or reports', () => {
  const count = (text: string, part: string) => text.split(part).length - 1;
  const checkFirst =
    "Do not ask about, assume or leave unchecked anything bearing on your result or the owner's next step that you can decide or find out with this job's access, without exceeding your permissions or touching production resources; state nothing about the owner's environment, such as accounts, versions or settings, without evidence.";
  const changeReport =
    'whether it is done and how you checked it, or, when you could not check it, what blocked the check and what checking it needs;';
  const queryAnswer =
    'then the evidence (files, commands, query output) it rests on, and for anything you could not check, what blocked it and what checking it needs.';
  for (const artifacts of [true, false]) {
    const query = leadRules({
      artifacts,
      base: 'main',
      branch: null,
      delivery: null,
      repo: null,
    });
    const changes = (['branch', 'direct', 'pr'] as const).map((delivery) =>
      leadRules({
        artifacts,
        base: 'main',
        branch: 'tsugimori/7-a',
        delivery,
        repo: 'git@github.com:o/app.git',
      }),
    );
    for (const text of [query, ...changes]) {
      // The rewritten rule replaces the old one, once, in every lead prompt.
      assert.equal(count(text, checkFirst), 1);
      assert.doesNotMatch(text, /not verified/u);
      assert.doesNotMatch(text, /Do not ask about anything you can decide/u);
    }
    for (const text of changes) {
      // What could not be checked is still reported, with what blocked it.
      assert.equal(count(text, changeReport), 1);
      // The fixed prompt stays about as long as before the rewrite, plus the
      // rule that background results wake the lead (#125) and the one that
      // leaves gh logins to the owner (#137).
      assert.ok(text.length < 6650, `${text.length}`);
    }
    assert.equal(count(query, queryAnswer), 1);
    // A query's lead still changes nothing.
    assert.equal(
      count(
        query,
        'Change nothing outside `$TMPDIR`: no commits, no pushes, no writes to mounted data',
      ),
      1,
    );
    // Plus the shared rule that background results wake the lead (#125).
    assert.ok(query.length < 2900, `${query.length}`);
  }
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

test('runner connect --local pairs again and writes runner.json and the unit when an earlier setup stopped after pairing', async (t) => {
  // The gateway already lists the local runner as paired but nothing is
  // connected with it; this host has neither runner.json nor the unit.
  const dir = await mkdtemp(join(tmpdir(), 'tsugimori-local-repair-'));
  const bin = join(dir, 'bin');
  await mkdir(bin);
  const log = join(dir, 'commands.log');
  // Rootless podman and a user systemd manager that accept every call.
  await writeFile(
    join(bin, 'podman'),
    `#!/bin/sh\necho "podman $*" >>'${log}'\ncase "$1" in\n  info) echo '{"host":{"security":{"rootless":true}}}' ;;\n  inspect) exit 1 ;;\nesac\n`,
  );
  await writeFile(
    join(bin, 'systemctl'),
    `#!/bin/sh\necho "systemctl $*" >>'${log}'\n`,
  );
  await chmod(join(bin, 'podman'), 0o755);
  await chmod(join(bin, 'systemctl'), 0o755);
  const saved = { ...process.env };
  t.after(() => {
    for (const name of Object.keys(process.env))
      if (!(name in saved)) delete process.env[name];
    Object.assign(process.env, saved);
  });
  process.env.PATH = `${bin}:${process.env.PATH}`;
  process.env.XDG_CONFIG_HOME = join(dir, 'config');
  for (const name of Object.keys(process.env))
    if (/^(https?_proxy|all_proxy|no_proxy)$/i.test(name))
      delete process.env[name];
  const exchanged: unknown[] = [];
  const gateway = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk));
    req.on('end', () => {
      exchanged.push({ path: req.url, body: JSON.parse(body) });
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          runnerId: 'runner',
          token: 'new-token',
          local: true,
        }),
      );
    });
  });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  t.after(() => gateway.close());
  const { port } = gateway.address() as { port: number };
  const url = `ws://127.0.0.1:${port}/runner`;
  const workspace = join(dir, 'ws');
  await mkdir(workspace);
  await writeFile(
    join(workspace, 'tsugimori.json'),
    JSON.stringify({ agents: [{ id: 'claude', kind: 'claude-sdk' }] }),
  );
  const root = join(dir, 'runner');
  const printed: string[] = [];
  const code = await runnerMain(
    [
      'connect',
      '--dir',
      root,
      '--local',
      workspace,
      '--tools',
      'none',
      '--git-name',
      'Runner Bot',
      '--git-email',
      'runner@example.com',
    ],
    {
      pairLocal: async () => ({ id: 'runner', url, code: 'fresh-code' }),
      print: (text) => printed.push(text),
      prompt: { ask: async () => '', close: () => {}, interactive: false },
    },
  );
  assert.equal(code, 0, printed.join('\n'));
  assert.deepEqual(exchanged.length, 1);
  assert.equal(
    (exchanged[0] as { body: { code: string } }).body.code,
    'fresh-code',
  );
  const config = JSON.parse(
    await readFile(join(root, 'runner.json'), 'utf8'),
  ) as {
    gateway: { runnerId: string; token: string; url: string };
    git: { email: string; name: string };
    local?: { workspace: string };
  };
  assert.deepEqual(config.gateway, {
    url,
    runnerId: 'runner',
    token: 'new-token',
  });
  assert.deepEqual(config.git, {
    name: 'Runner Bot',
    email: 'runner@example.com',
  });
  assert.equal(config.local?.workspace, workspace);
  const unit = await readFile(
    join(dir, 'config', 'systemd', 'user', 'tsugimori-runner.service'),
    'utf8',
  );
  assert.match(unit, /ExecStart=/u);
  assert.match(
    await readFile(log, 'utf8'),
    /systemctl --user restart tsugimori-runner/u,
  );
});

test('a missing git identity stops runner connect before the code is spent; the same command then pairs', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tsugimori-remote-pair-'));
  const bin = join(dir, 'bin');
  await mkdir(bin);
  await writeFile(
    join(bin, 'podman'),
    `#!/bin/sh\ncase "$1" in\n  info) echo '{"host":{"security":{"rootless":true}}}' ;;\n  inspect) exit 1 ;;\nesac\n`,
  );
  await writeFile(join(bin, 'systemctl'), '#!/bin/sh\n');
  await chmod(join(bin, 'podman'), 0o755);
  await chmod(join(bin, 'systemctl'), 0o755);
  // No global git identity on this machine.
  await writeFile(join(dir, 'gitconfig'), '');
  const saved = { ...process.env };
  t.after(() => {
    for (const name of Object.keys(process.env))
      if (!(name in saved)) delete process.env[name];
    Object.assign(process.env, saved);
  });
  process.env.PATH = `${bin}:${process.env.PATH}`;
  process.env.XDG_CONFIG_HOME = join(dir, 'config');
  process.env.GIT_CONFIG_GLOBAL = join(dir, 'gitconfig');
  process.env.LANG = 'C';
  delete process.env.LC_ALL;
  delete process.env.LC_MESSAGES;
  for (const name of Object.keys(process.env))
    if (/^(https?_proxy|all_proxy|no_proxy)$/i.test(name))
      delete process.env[name];
  // A gateway whose code works once, like the real one.
  const exchanged: string[] = [];
  const gateway = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk));
    req.on('end', () => {
      const { code } = JSON.parse(body) as { code: string };
      exchanged.push(code);
      if (code !== 'one-use-code' || exchanged.length > 1) {
        res
          .writeHead(401, { 'content-type': 'application/json' })
          .end(JSON.stringify({ error: 'invalid_code' }));
        return;
      }
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ runnerId: 'far', token: 'tok', local: false }));
    });
  });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  t.after(() => gateway.close());
  const { port } = gateway.address() as { port: number };
  const url = `ws://127.0.0.1:${port}/runner`;
  const root = join(dir, 'runner');
  const command = ['connect', url, 'one-use-code', '--dir', root];
  const quiet = { ask: async () => '', close: () => {}, interactive: false };
  const printed: string[] = [];
  const missing = await runnerMain([...command, '--tools', 'none'], {
    print: (text) => printed.push(text),
    prompt: quiet,
  });
  assert.equal(missing, 1);
  assert.equal(printed.at(-1), runnerMessages('en').gitMissing);
  // The code never left this machine.
  assert.deepEqual(exchanged, []);
  // The machine gets a global identity; the same command now pairs.
  await writeFile(
    join(dir, 'gitconfig'),
    '[user]\n\tname = Runner Bot\n\temail = runner@example.com\n',
  );
  const done = await runnerMain([...command, '--tools', 'none'], {
    print: (text) => printed.push(text),
    prompt: quiet,
  });
  assert.equal(done, 0, printed.join('\n'));
  assert.deepEqual(exchanged, ['one-use-code']);
  const config = JSON.parse(
    await readFile(join(root, 'runner.json'), 'utf8'),
  ) as { gateway: { runnerId: string }; git: { name: string } };
  assert.equal(config.gateway.runnerId, 'far');
  assert.equal(config.git.name, 'Runner Bot');
  // A spent code is refused with the next step, nothing else.
  const lines: string[] = [];
  const spent = await runnerMain(
    [
      'connect',
      url,
      'one-use-code',
      '--dir',
      join(dir, 'other'),
      '--tools',
      'none',
    ],
    { print: (text) => lines.push(text), prompt: quiet },
  );
  assert.equal(spent, 1);
  assert.equal(lines.at(-1), runnerMessages('en').codeRefused);
  assert.equal(exchanged.length, 2);
});

test('a refused pairing code names the next step in both locales', () => {
  assert.equal(
    runnerMessages('en').codeRefused,
    'The pairing code is invalid or has expired. Get a new one with `/setup add runner`, then run this command again with it.',
  );
  assert.equal(
    runnerMessages('zh-TW').codeRefused,
    '配對碼無效或已失效。請用 `/setup add runner` 取得新的配對碼，再用它重新執行這個指令。',
  );
  for (const locale of ['en', 'zh-TW'] as const)
    assert.match(
      runnerMessages(locale).steps(false),
      /1\. \S+.*2\. git .*3\. gh .*4\. .*(pairing code|配對碼)/u,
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

test('a tool counts as logged in by the exit code of its auth status, output discarded', async () => {
  const scripts: string[] = [];
  assert.deepEqual(
    await loggedInTools(['gh', 'glab'], async (script) => {
      scripts.push(script);
      if (script.startsWith('glab')) throw new Error('exec failed');
      return { code: 0 };
    }),
    ['gh'],
  );
  assert.deepEqual(scripts, [
    'gh auth status >/dev/null 2>&1',
    'glab auth status >/dev/null 2>&1',
  ]);
  assert.deepEqual(
    await loggedInTools(['gh', 'glab'], async (script) => ({
      code: script.startsWith('gh') ? 1 : 0,
    })),
    ['glab'],
  );
  assert.deepEqual(await loggedInTools([], async () => ({ code: 0 })), []);
});

test('the image installs the chosen tools at pinned, checksum-verified versions', () => {
  assert.doesNotMatch(containerfile([], claudeCodeVersion), /cli\/cli|glab/);
  const both = containerfile(['gh', 'glab'], claudeCodeVersion);
  for (const tool of ['gh', 'glab'] as const) {
    assert.ok(both.includes(`_${toolReleases[tool].version}_linux_`), tool);
    assert.ok(both.includes(`/usr/local/bin/${tool}`), tool);
  }
  assert.match(both, /sha256sum -c sum/);
  assert.match(both, /dpkg --print-architecture/);
  // A changed choice is a new image tag, so the container is recreated.
  assert.notEqual(
    imageTag([], claudeCodeVersion),
    imageTag(['gh'], claudeCodeVersion),
  );
  assert.notEqual(
    imageTag(['gh'], claudeCodeVersion),
    imageTag(['gh', 'glab'], claudeCodeVersion),
  );
  assert.equal(
    imageTag(['gh'], claudeCodeVersion),
    imageTag(['gh'], claudeCodeVersion),
  );
});

test('the container runs under an init that reaps orphaned processes', async (t) => {
  const image = containerfile([], claudeCodeVersion);
  assert.match(image, /--no-install-recommends[^]* tini /);
  assert.match(image, /^ENTRYPOINT \["\/usr\/bin\/tini", "--"\]$/m);
  // A fake podman: images exist, the container does not, `run` is recorded.
  const root = await mkdtemp(join(tmpdir(), 'tsugimori-engine-'));
  const bin = join(root, 'bin');
  await mkdir(bin);
  const log = join(root, 'run.args');
  await writeFile(
    join(bin, 'podman'),
    [
      '#!/bin/sh',
      'case "$1" in',
      '  image) exit 0 ;;',
      '  inspect) exit 1 ;;',
      `  run) printf '%s\\n' "$@" > '${log}' ;;`,
      'esac',
      '',
    ].join('\n'),
  );
  await chmod(join(bin, 'podman'), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path ?? ''}`;
  t.after(() => {
    process.env.PATH = path;
  });
  const config = parseRunnerConfig({
    gateway: { url: 'wss://x', runnerId: 'runner', token: 't' },
    git: { name: 'n', email: 'e' },
  });
  await createBackend('podman', {
    config,
    paths: runnerPaths(join(root, 'runner')),
    codeMount: join(root, 'app'),
  }).ensure();
  const args = (await readFile(log, 'utf8')).trimEnd().split('\n');
  // The image's entrypoint stays PID 1 and runs `sleep` as its child.
  assert.ok(
    !args.some((arg) => arg.startsWith('--entrypoint')),
    args.join(' '),
  );
  assert.deepEqual(args.slice(-3), [
    imageTag([], claudeCodeVersion),
    'sleep',
    'infinity',
  ]);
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
    remote: null,
  }).GIT_SSH_COMMAND!;
  assert.match(ssh, /StrictHostKeyChecking=accept-new/);
  assert.ok(ssh.includes(`UserKnownHostsFile='${paths.knownHosts}'`));
  assert.ok(paths.knownHosts.startsWith(paths.hosts + '/'));
});

const github = 'https://github.com/tsugimori/tsugimori.git';
const gitlab = 'https://gitlab.example.com/team/app';
const githubOverProxy = 'url.ssh://git@ssh.github.com:443/';

function gitConfigEnv(
  repo: null | string,
  fetchUrl: GitRemote['fetchUrl'],
  proxied: boolean,
) {
  const env = gitEnv(runnerPaths('/runner'), {
    connectHelper: '/c.js',
    proxied,
    remote: repo === null ? null : { fetchUrl, repo },
  });
  return Object.fromEntries(
    Object.entries(env).filter(([key]) => key.startsWith('GIT_CONFIG_')),
  );
}

test('an HTTPS remote fetched anonymously is pushed over SSH with the work key', () => {
  assert.deepEqual(gitConfigEnv(github, 'given', false), {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'url.git@github.com:.pushInsteadOf',
    GIT_CONFIG_VALUE_0: 'https://github.com/',
  });
  assert.deepEqual(gitConfigEnv(gitlab, 'given', false), {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'url.git@gitlab.example.com:.pushInsteadOf',
    GIT_CONFIG_VALUE_0: 'https://gitlab.example.com/',
  });
  // Behind a proxy git rewrites a URL once, so GitHub's HTTPS URLs go straight
  // to ssh.github.com:443 like its SSH URLs; other hosts keep port 22.
  assert.deepEqual(gitConfigEnv(github, 'given', true), {
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: `${githubOverProxy}.insteadOf`,
    GIT_CONFIG_VALUE_0: 'git@github.com:',
    GIT_CONFIG_KEY_1: `${githubOverProxy}.pushInsteadOf`,
    GIT_CONFIG_VALUE_1: 'https://github.com/',
  });
  assert.deepEqual(gitConfigEnv(gitlab, 'given', true), {
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: `${githubOverProxy}.insteadOf`,
    GIT_CONFIG_VALUE_0: 'git@github.com:',
    GIT_CONFIG_KEY_1: 'url.git@gitlab.example.com:.pushInsteadOf',
    GIT_CONFIG_VALUE_1: 'https://gitlab.example.com/',
  });
});

test('an HTTPS remote that needed SSH is fetched and pushed over SSH', () => {
  assert.deepEqual(gitConfigEnv(github, 'ssh', false), {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'url.git@github.com:.insteadOf',
    GIT_CONFIG_VALUE_0: 'https://github.com/',
  });
  assert.deepEqual(gitConfigEnv(gitlab, 'ssh', false), {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'url.git@gitlab.example.com:.insteadOf',
    GIT_CONFIG_VALUE_0: 'https://gitlab.example.com/',
  });
  assert.deepEqual(gitConfigEnv(github, 'ssh', true), {
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: `${githubOverProxy}.insteadOf`,
    GIT_CONFIG_VALUE_0: 'git@github.com:',
    GIT_CONFIG_KEY_1: `${githubOverProxy}.insteadOf`,
    GIT_CONFIG_VALUE_1: 'https://github.com/',
  });
  assert.deepEqual(gitConfigEnv(gitlab, 'ssh', true), {
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: `${githubOverProxy}.insteadOf`,
    GIT_CONFIG_VALUE_0: 'git@github.com:',
    GIT_CONFIG_KEY_1: 'url.git@gitlab.example.com:.insteadOf',
    GIT_CONFIG_VALUE_1: 'https://gitlab.example.com/',
  });
});

test('a job’s own git configuration follows the rewrite rules with consecutive indices', () => {
  const config = (repo: null | string, proxied: boolean) =>
    Object.fromEntries(
      Object.entries(
        gitEnv(runnerPaths('/runner'), {
          connectHelper: '/c.js',
          proxied,
          remote: repo === null ? null : { fetchUrl: 'given', repo },
          config: [
            ['core.hooksPath', '/jobs/job-1/hooks'],
            ['other.key', 'value'],
          ],
        }),
      ).filter(([key]) => key.startsWith('GIT_CONFIG_')),
    );
  assert.deepEqual(config(github, true), {
    GIT_CONFIG_COUNT: '4',
    GIT_CONFIG_KEY_0: `${githubOverProxy}.insteadOf`,
    GIT_CONFIG_VALUE_0: 'git@github.com:',
    GIT_CONFIG_KEY_1: `${githubOverProxy}.pushInsteadOf`,
    GIT_CONFIG_VALUE_1: 'https://github.com/',
    GIT_CONFIG_KEY_2: 'core.hooksPath',
    GIT_CONFIG_VALUE_2: '/jobs/job-1/hooks',
    GIT_CONFIG_KEY_3: 'other.key',
    GIT_CONFIG_VALUE_3: 'value',
  });
  assert.deepEqual(config(null, false), {
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: 'core.hooksPath',
    GIT_CONFIG_VALUE_0: '/jobs/job-1/hooks',
    GIT_CONFIG_KEY_1: 'other.key',
    GIT_CONFIG_VALUE_1: 'value',
  });
});

test('SSH remotes, no remote and HTTPS URLs with a port or user get no rewrite', () => {
  for (const fetchUrl of ['given', 'ssh'] as const) {
    for (const repo of [
      'git@github.com:tsugimori/tsugimori.git',
      'ssh://git@gitlab.example.com/team/app',
      'https://gitlab.example.com:8443/team/app',
      'https://user@gitlab.example.com/team/app',
      null,
    ]) {
      assert.deepEqual(gitConfigEnv(repo, fetchUrl, false), {}, String(repo));
      assert.deepEqual(gitConfigEnv(repo, fetchUrl, true), {
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: `${githubOverProxy}.insteadOf`,
        GIT_CONFIG_VALUE_0: 'git@github.com:',
      });
    }
  }
});

test(
  'git fetches and pushes an HTTPS remote over the URLs the rules give',
  { skip: spawnSync('git', ['--version']).error ? 'no git' : false },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tsugimori-rewrite-'));
    spawnSync('git', ['init', '-q', dir]);
    const urls = (
      repo: string,
      fetchUrl: GitRemote['fetchUrl'],
      proxied: boolean,
    ) => {
      const env = {
        ...process.env,
        ...gitEnv(runnerPaths('/runner'), {
          connectHelper: '/c.js',
          proxied,
          remote: { fetchUrl, repo },
        }),
      };
      spawnSync('git', ['remote', 'remove', 'origin'], { cwd: dir });
      spawnSync('git', ['remote', 'add', 'origin', repo], { cwd: dir });
      const get = (push: boolean) =>
        spawnSync(
          'git',
          ['remote', 'get-url', ...(push ? ['--push'] : []), 'origin'],
          { cwd: dir, encoding: 'utf8', env },
        ).stdout.trim();
      return { fetch: get(false), push: get(true) };
    };
    const ssh = 'git@github.com:tsugimori/tsugimori.git';
    const proxiedSsh = 'ssh://git@ssh.github.com:443/tsugimori/tsugimori.git';
    assert.deepEqual(urls(github, 'given', false), {
      fetch: github,
      push: ssh,
    });
    assert.deepEqual(urls(github, 'given', true), {
      fetch: github,
      push: proxiedSsh,
    });
    assert.deepEqual(urls(github, 'ssh', false), { fetch: ssh, push: ssh });
    assert.deepEqual(urls(github, 'ssh', true), {
      fetch: proxiedSsh,
      push: proxiedSsh,
    });
    assert.deepEqual(urls(gitlab, 'given', true), {
      fetch: gitlab,
      push: 'git@gitlab.example.com:team/app',
    });
    assert.deepEqual(urls(gitlab, 'ssh', true), {
      fetch: 'git@gitlab.example.com:team/app',
      push: 'git@gitlab.example.com:team/app',
    });
  },
);

test(
  'the runner fetches HTTPS anonymously first and over SSH when that fails',
  { skip: spawnSync('git', ['--version']).error ? 'no git' : false },
  async () => {
    const fixture = await runnerFixture();
    const repo = 'https://git.example.invalid/team/app.git';
    // Stand-ins for the network: the URL that should work reaches the local
    // origin, the other a missing path.
    const fetchWith = (works: Set<GitRemote['fetchUrl']>) =>
      fetchMirror(
        {
          paths: fixture.paths,
          env: (remote) => ({
            ...process.env,
            ...(remote && {
              GIT_CONFIG_COUNT: '1',
              GIT_CONFIG_KEY_0: `url.${works.has(remote.fetchUrl) ? `file://${fixture.origin}` : 'file:///nonexistent/repo.git'}.insteadOf`,
              GIT_CONFIG_VALUE_0: repo,
            }),
          }),
        },
        repo,
      );
    const { mirror, remote } = await fetchWith(new Set(['ssh']));
    assert.deepEqual(remote, { fetchUrl: 'ssh', repo });
    assert.match(
      spawnSync('git', ['rev-parse', 'refs/remotes/origin/main'], {
        cwd: mirror,
        encoding: 'utf8',
      }).stdout,
      /^[0-9a-f]{40}\n$/,
    );
    assert.equal(
      (await fetchWith(new Set(['given', 'ssh']))).remote.fetchUrl,
      'given',
    );
    await assert.rejects(fetchWith(new Set()), (error: Error) => {
      assert.match(error.message, /anonymously over HTTPS or over SSH/);
      assert.ok(error.cause instanceof AggregateError);
      assert.equal(error.cause.errors.length, 2);
      return true;
    });
  },
);

test(
  'a missing work key is created with a random id and an existing one is kept',
  { skip: spawnSync('ssh-keygen', ['-?']).error ? 'no ssh-keygen' : false },
  async () => {
    const paths = runnerPaths(await mkdtemp(join(tmpdir(), 'tsugimori-key-')));
    const { created, publicKey } = await ensureWorkKey(paths);
    assert.equal(created, true);
    const [type, , comment] = publicKey.split(' ');
    assert.equal(type, 'ssh-ed25519');
    assert.match(comment ?? '', /^tsugimori-runner-[a-z2-7]{8}$/u);
    assert.equal((await stat(paths.key)).mode & 0o777, 0o600);
    const privateKey = await readFile(paths.key, 'utf8');
    assert.deepEqual(await ensureWorkKey(paths), {
      created: false,
      publicKey,
    });
    assert.equal(await readFile(paths.key, 'utf8'), privateKey);
    const other = runnerPaths(await mkdtemp(join(tmpdir(), 'tsugimori-key-')));
    assert.notEqual(
      (await ensureWorkKey(other)).publicKey.split(' ')[2],
      comment,
    );
  },
);

/**
 * A fake podman whose images exist. `inspect` prints the `inspect` file when
 * present, else fails as for a missing container. Every call is logged, and
 * `run` and `start` record each absolute `-v` source missing at that moment.
 */
async function fakeEngine(t: { after: (fn: () => void) => void }) {
  const root = await mkdtemp(join(tmpdir(), 'tsugimori-mounts-'));
  const bin = join(root, 'bin');
  await mkdir(bin);
  await writeFile(
    join(bin, 'podman'),
    [
      '#!/bin/sh',
      `printf '%s\\n' "$*" >> '${root}/calls'`,
      'check() {',
      `  : > '${root}/missing'`,
      '  while [ $# -gt 0 ]; do',
      '    if [ "$1" = -v ]; then',
      '      src=${2%%:*}',
      `      case "$src" in /*) [ -e "$src" ] || echo "$src" >> '${root}/missing' ;; esac`,
      '    fi',
      '    shift',
      '  done',
      '}',
      'case "$1" in',
      '  image) exit 0 ;;',
      `  inspect) [ -f '${root}/inspect' ] && cat '${root}/inspect' && exit 0; exit 1 ;;`,
      `  run) printf '%s\\n' "$@" > '${root}/run.args'; check "$@" ;;`,
      '  start) check ;;',
      'esac',
      '',
    ].join('\n'),
  );
  await chmod(join(bin, 'podman'), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path ?? ''}`;
  t.after(() => {
    process.env.PATH = path;
  });
  return root;
}

function gatewayHostSetup(root: string) {
  const workspace = join(root, 'ws');
  const config = parseRunnerConfig({
    gateway: { url: 'wss://x', runnerId: 'runner', token: 't' },
    git: { name: 'n', email: 'e' },
    local: { workspace, claudeHome: join('agents', 'claude', 'home') },
  });
  const paths = runnerPaths(join(root, 'runner'));
  return {
    claudeHome: join(workspace, 'agents', 'claude', 'home'),
    data: join(workspace, 'data'),
    paths,
    setup: { config, paths, codeMount: join(root, 'app') },
  };
}

test('a container starts on a fresh machine: missing mount sources are created first', async (t) => {
  const root = await fakeEngine(t);
  await mkdir(join(root, 'app'));
  const { claudeHome, data, paths, setup } = gatewayHostSetup(root);
  await createBackend('podman', setup).ensure();
  assert.equal(await readFile(join(root, 'missing'), 'utf8'), '');
  for (const dir of [
    paths.jobs,
    paths.work,
    paths.repos,
    paths.trees,
    paths.ssh,
    paths.hosts,
    claudeHome,
    data,
  ])
    assert.ok((await stat(dir)).isDirectory(), dir);
  for (const dir of [paths.jobs, paths.ssh, paths.hosts, claudeHome])
    assert.equal((await stat(dir)).mode & 0o777, 0o700, dir);
  // The Claude home is left empty for the Claude agent to fill.
  assert.deepEqual(await readdir(claudeHome), []);
  // A remote runner gets the same runner directories and no workspace.
  const remote = await fakeEngine(t);
  await mkdir(join(remote, 'app'));
  const remotePaths = runnerPaths(join(remote, 'runner'));
  await createBackend('podman', {
    config: parseRunnerConfig({
      gateway: { url: 'wss://x', runnerId: 'runner', token: 't' },
      git: { name: 'n', email: 'e' },
    }),
    paths: remotePaths,
    codeMount: join(remote, 'app'),
  }).ensure();
  assert.equal(await readFile(join(remote, 'missing'), 'utf8'), '');
  assert.ok((await stat(remotePaths.jobs)).isDirectory());
  await assert.rejects(stat(join(remote, 'ws')), { code: 'ENOENT' });
});

/** The engine calls since the last `reset`, as their first words. */
async function engineCalls(root: string) {
  return (await readFile(join(root, 'calls'), 'utf8'))
    .trimEnd()
    .split('\n')
    .filter(Boolean)
    .map((line) => line.split(' ')[0]);
}

async function containerLabel(root: string) {
  return (await readFile(join(root, 'run.args'), 'utf8'))
    .split('\n')
    .find((arg) => arg.startsWith('tsugimori.image='))!
    .slice('tsugimori.image='.length);
}

test('an update that switches slots keeps the container: its mounts stay the same', async (t) => {
  const root = await fakeEngine(t);
  const app = join(root, 'app');
  await mkdir(join(app, 'repo.git'), { recursive: true });
  for (const slot of ['a', 'b'])
    await mkdir(join(app, 'slots', slot, 'packages', 'runner', 'src'), {
      recursive: true,
    });
  await symlink(join('slots', 'a'), join(app, 'current'));
  const code = (slot: string) =>
    join(app, 'slots', slot, 'packages', 'runner', 'src');
  const { setup } = gatewayHostSetup(root);
  // Both slots mount the directory that holds them, so either revision's
  // helpers are there.
  assert.equal(await codeMount(code('a')), join(await realpath(app), 'slots'));
  assert.equal(await codeMount(code('b')), await codeMount(code('a')));
  await createBackend('podman', {
    ...setup,
    codeMount: await codeMount(code('a')),
  }).ensure();
  const label = await containerLabel(root);
  await writeFile(join(root, 'inspect'), `${label} true\n`);
  await writeFile(join(root, 'calls'), '');
  // The runner restarted from slot b, with no turn running even.
  await createBackend('podman', {
    ...setup,
    codeMount: await codeMount(code('b')),
    turnRunning: () => false,
  }).ensure();
  assert.deepEqual(await engineCalls(root), ['inspect', 'image']);
  // A checkout that is no installation mounts its own code directory.
  assert.equal(await codeMount(root), root);
});

test('a new image waits to recreate the container until no turn runs in it', async (t) => {
  const root = await fakeEngine(t);
  await mkdir(join(root, 'app'));
  const { setup } = gatewayHostSetup(root);
  await createBackend('podman', setup).ensure();
  const label = await containerLabel(root);
  const mounts = label.split('@')[1];
  // The container runs an older image with the same mounts.
  await writeFile(
    join(root, 'inspect'),
    `tsugimori-runner:000000000000@${mounts} true\n`,
  );
  let turns = true;
  const backend = createBackend('podman', {
    ...setup,
    turnRunning: () => turns,
  });
  await writeFile(join(root, 'calls'), '');
  await backend.ensure();
  assert.deepEqual(await engineCalls(root), ['inspect', 'image']);
  // An isolated job's container asks its own job.
  await writeFile(join(root, 'calls'), '');
  await backend.isolate('job-1234-isolated', () => true);
  assert.deepEqual(await engineCalls(root), ['inspect', 'image']);
  // Once no turn runs, the next use recreates it on the new image.
  turns = false;
  await writeFile(join(root, 'calls'), '');
  await backend.ensure();
  assert.deepEqual(await engineCalls(root), ['inspect', 'image', 'rm', 'run']);
  assert.equal(await containerLabel(root), label);
  // New mounts recreate it at once, also while a turn runs.
  turns = true;
  await writeFile(
    join(root, 'inspect'),
    `${label.split('@')[0]}@000000000000 true\n`,
  );
  await writeFile(join(root, 'calls'), '');
  await backend.ensure();
  assert.deepEqual(await engineCalls(root), ['inspect', 'image', 'rm', 'run']);
});

test('existing mount sources keep their mode, owner and content', async (t) => {
  const root = await fakeEngine(t);
  await mkdir(join(root, 'app'));
  const { claudeHome, data, paths, setup } = gatewayHostSetup(root);
  const dirs = [
    paths.jobs,
    paths.trees,
    paths.ssh,
    paths.hosts,
    claudeHome,
    data,
  ];
  for (const dir of dirs) {
    await mkdir(dir, { recursive: true });
    await chmod(dir, 0o750);
    await writeFile(join(dir, 'kept'), dir);
  }
  const before = await Promise.all(dirs.map((dir) => stat(dir)));
  await createBackend('podman', setup).ensure();
  for (const [index, dir] of dirs.entries()) {
    const after = await stat(dir);
    assert.equal(after.mode, before[index]!.mode, dir);
    assert.equal(after.uid, before[index]!.uid, dir);
    assert.equal(after.gid, before[index]!.gid, dir);
    assert.deepEqual(await readdir(dir), ['kept'], dir);
    assert.equal(await readFile(join(dir, 'kept'), 'utf8'), dir);
  }
});

test('a running container with the same mounts is neither recreated nor restarted', async (t) => {
  const root = await fakeEngine(t);
  await mkdir(join(root, 'app'));
  const { setup } = gatewayHostSetup(root);
  await createBackend('podman', setup).ensure();
  const label = (await readFile(join(root, 'run.args'), 'utf8'))
    .split('\n')
    .find((arg) => arg.startsWith('tsugimori.image='))!
    .slice('tsugimori.image='.length);
  await writeFile(join(root, 'inspect'), `${label} true\n`);
  await writeFile(join(root, 'calls'), '');
  await createBackend('podman', setup).ensure();
  const calls = (await readFile(join(root, 'calls'), 'utf8'))
    .trimEnd()
    .split('\n')
    .map((line) => line.split(' ')[0]);
  assert.deepEqual(calls, ['inspect', 'image']);
  // A stopped one is started again once its sources exist.
  await writeFile(join(root, 'inspect'), `${label} false\n`);
  await writeFile(join(root, 'calls'), '');
  await rm(join(root, 'runner', 'jobs'), { recursive: true });
  await createBackend('podman', setup).ensure();
  const restarted = (await readFile(join(root, 'calls'), 'utf8'))
    .trimEnd()
    .split('\n')
    .map((line) => line.split(' ')[0]);
  assert.deepEqual(restarted, ['inspect', 'image', 'start']);
  assert.ok((await stat(join(root, 'runner', 'jobs'))).isDirectory());
  assert.equal(await readFile(join(root, 'missing'), 'utf8'), '');
});

test('a gh device-flow login lands in the home volume, which recreating the container keeps', async (t) => {
  // A fake podman: images exist, the container has an outdated spec, and
  // every call is recorded one argument per line.
  const root = await mkdtemp(join(tmpdir(), 'tsugimori-gh-home-'));
  const bin = join(root, 'bin');
  await mkdir(bin);
  const log = join(root, 'calls');
  await writeFile(
    join(bin, 'podman'),
    [
      '#!/bin/sh',
      `printf '%s\\n' "$@" '--' >> '${log}'`,
      'case "$1" in',
      '  image) exit 0 ;;',
      "  inspect) echo 'old@spec true' ;;",
      'esac',
      '',
    ].join('\n'),
  );
  await chmod(join(bin, 'podman'), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path ?? ''}`;
  t.after(() => {
    process.env.PATH = path;
  });
  const config = parseRunnerConfig({
    gateway: { url: 'wss://x', runnerId: 'runner', token: 't' },
    git: { name: 'n', email: 'e' },
    tools: ['gh'],
  });
  const backend = createBackend('podman', {
    config,
    paths: runnerPaths(join(root, 'runner')),
    codeMount: join(root, 'app'),
  });
  const child = await backend.interactive('gh auth login --web');
  await once(child, 'close');
  const calls = (await readFile(log, 'utf8'))
    .split('--\n')
    .map((call) => call.trimEnd().split('\n'));
  const run = calls.find(([command]) => command === 'run')!;
  // The container is recreated with the same home volume at /root, where gh
  // writes hosts.yml without a keyring; the volume is never removed.
  assert.ok(
    calls.some((call) => call.join(' ') === 'rm -f tsugimori-runner-runner'),
  );
  assert.ok(
    !calls.some(([command, sub]) => command === 'volume' && sub === 'rm'),
  );
  assert.ok(run.join(' ').includes('-v tsugimori-runner-runner-home:/root'));
  // The login runs in that container.
  const login = calls.find(([command]) => command === 'exec')!;
  assert.ok(login.includes('tsugimori-runner-runner'), login.join(' '));
  assert.equal(login.at(-1), 'gh auth login --web');
});

test('the image installs the Claude Code version the gateway Agent SDK bundles', async () => {
  const sdk = JSON.parse(
    await readFile(
      new URL(
        '../../../plugins/agent-claude-sdk/node_modules/@anthropic-ai/claude-agent-sdk/package.json',
        import.meta.url,
      ),
      'utf8',
    ),
  ) as { claudeCodeVersion: string };
  assert.equal(claudeCodeVersion, sdk.claudeCodeVersion);
  assert.match(
    containerfile([], claudeCodeVersion),
    new RegExp(
      `@anthropic-ai/claude-code@${claudeCodeVersion.replaceAll('.', '\\.')} `,
    ),
  );
});
