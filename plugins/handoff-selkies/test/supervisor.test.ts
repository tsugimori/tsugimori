import type {
  CheckContext,
  Ingress,
  PluginLifecycleContext,
  PublicationStatus,
  WorkspaceServices,
} from '@tsugimori/plugin-sdk';
import type { TestContext } from 'node:test';

import { untilAborted } from '@tsugimori/plugin-sdk';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

import { withChild } from '../src/child.ts';
import handoffSelkies from '../src/index.ts';
import { installHandoff, selkiesExecutable } from '../src/install.ts';
import { defaultLeftoverGraceMs, ProcessRegistry } from '../src/processes.ts';
import { defaultRestartBackoff } from '../src/supervisor.ts';

interface ChildEvent {
  args: string[];
  display: string;
  env: string[];
  kind: 'xvfb' | 'control' | 'viewer' | 'helper';
  pid: number;
  staleLock: boolean;
  stopped?: true;
  time: number;
  viewerCredentialDistinct: boolean;
  viewerCredentialMatches: boolean;
}

const source = new URL('./fixtures/child.mjs.txt', import.meta.url);
const restartBackoff = { initialMs: 25, maxMs: 200 };

async function occupiedPort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return {
    port: address.port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function eventually<T>(
  read: () => T | Promise<T>,
  expected: (value: T) => boolean,
) {
  const deadline = performance.now() + 4_000;
  for (;;) {
    const value = await read();
    if (expected(value)) return value;
    if (performance.now() > deadline)
      assert.fail('Timed out waiting for the fixture');
    await delay(15);
  }
}

async function fixture(t: TestContext, expose = true) {
  const root = await mkdtemp(join(tmpdir(), "tsugimori-selkies-'fixture-"));
  const runtimeDir = join(root, 'runtime', 'handoff-selkies');
  const bin = join(runtimeDir, 'fixture-bin');
  const selkies = selkiesExecutable(runtimeDir);
  const script =
    '#!' + process.execPath + '\n' + (await readFile(source, 'utf8'));
  await Promise.all([
    mkdir(bin, { recursive: true }),
    mkdir(dirname(selkies), { recursive: true }),
  ]);
  await Promise.all([
    writeFile(join(bin, 'Xvfb'), script, { mode: 0o700 }),
    writeFile(selkies, script, { mode: 0o700 }),
  ]);
  const originalPath = process.env.PATH;
  process.env.PATH = bin + ':' + (originalPath ?? '');
  process.env.GATEWAY_FIXTURE_SECRET = 'fixture-only';
  const plugin = handoffSelkies({ restartBackoff });
  const hooks = plugin.hooks!;
  const warnings: { event: string; reason: string }[] = [];
  const errors: { error: unknown; event: string }[] = [];
  const workspace = join(root, 'ws');
  const controlUrl = 'https://control.example.test';
  const publications = new Map<string, PublicationStatus>();
  const ingress: Ingress = {
    onChange: () => () => {},
    status: () =>
      ['handoff.control', 'handoff.viewer'].map(
        (name) =>
          publications.get(name) ?? {
            name,
            state: 'ready',
            audience: 'restricted',
            allow: ['owner'],
          },
      ),
    async publish(request) {
      const { name, audience, signal } = request;
      assert.equal(audience, 'restricted');
      assert.deepEqual(request.defaultAllow, ['owner']);
      if (signal.aborted) return;
      const url =
        name === 'handoff.control' ? controlUrl : 'https://view.example.test';
      const closed = new AbortController();
      const close = async () => {
        closed.abort();
        publications.delete(name);
      };
      publications.set(name, {
        name,
        state: 'published',
        allow: ['owner'],
        url,
      });
      signal.addEventListener('abort', () => void close(), { once: true });
      return {
        url,
        audience,
        allow: ['owner'],
        close,
        closed: closed.signal,
        identity: () => undefined,
      };
    },
  };
  const services: Partial<WorkspaceServices> = expose ? { ingress } : {};
  const ctx: PluginLifecycleContext = {
    getService: (name) => services[name],
    options: {},
    runtimeDir,
    logError: (event, error) => errors.push({ event, error }),
    warn: (event, reason) => warnings.push({ event, reason }),
    workspace,
  };
  const signal = AbortSignal.timeout(10_000);
  const stop = () => hooks['gateway.stopping']!.run(ctx, signal);
  t.after(async () => {
    await stop();
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    delete process.env.GATEWAY_FIXTURE_SECRET;
    await rm(root, { recursive: true, force: true });
  });
  async function events() {
    return (await readFile(join(runtimeDir, 'events'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as ChildEvent);
  }
  async function checks() {
    const check: CheckContext = {
      arch: process.arch,
      credential: () => undefined,
      entry: { id: plugin.name, kind: plugin.name, options: ctx.options },
      fetch,
      platform: process.platform,
      runCommand: async () =>
        assert.fail('Check should inspect the executable and port'),
      runtimeDir,
      startup: true,
      workspace,
    };
    return plugin.checks!(check);
  }
  return {
    apply: (options: PluginLifecycleContext['options']) => {
      ctx.options = options;
      return hooks['config.applied']!.run(ctx, signal);
    },
    checks,
    events,
    file: (name: string) => join(runtimeDir, name),
    service: plugin.workspaceServices!['display.handoff']!()!,
    started: () => hooks['gateway.started']!.run(ctx, signal),
    stop,
    errors,
    warnings,
  };
}

test(
  'starts Xvfb, control and viewer, tracks the owner and restarts on option changes',
  { timeout: 10_000 },
  async (t) => {
    const f = await fixture(t);
    const reservation = await occupiedPort();
    const controlPort = reservation.port;
    const viewer = await occupiedPort();
    await Promise.all([reservation.close(), viewer.close()]);
    const lock = f.file('owner.lock');
    await mkdir(lock, { recursive: true });
    await writeFile(join(lock, 'client.test'), '');
    await f.apply({ controlPort, viewer: { port: viewer.port } });
    await f.started();
    await eventually(
      () => f.warnings,
      (warnings) =>
        warnings.some(({ reason }) => reason === 'Viewer is ready.'),
    );
    const [display, control, view] = await f.events();
    assert.deepEqual(
      (await f.events()).map(({ kind }) => kind),
      ['xvfb', 'control', 'viewer'],
    );
    assert.deepEqual(display!.args, [
      ':99',
      '-screen',
      '0',
      '1920x1080x24',
      '-nolisten',
      'tcp',
      '-displayfd',
      '3',
    ]);
    for (const child of [display!, control!])
      assert.deepEqual(child.env, ['DISPLAY', 'HOME', 'PATH']);
    assert.equal(control!.staleLock, false);
    assert.equal(view!.args.includes('--run-after-connect'), false);
    assert.deepEqual(
      view!.args.slice(view!.args.indexOf('--enable-basic-auth')),
      [
        '--enable-basic-auth',
        'true',
        '--basic-auth-user',
        'viewer',
        '--enable-clipboard',
        'false',
      ],
    );
    assert.deepEqual(view!.env, [
      'DISPLAY',
      'HOME',
      'PATH',
      'SELKIES_BASIC_AUTH_PASSWORD',
      'SELKIES_BASIC_AUTH_VIEWONLY_PASSWORD',
    ]);
    assert.ok(view!.viewerCredentialMatches && view!.viewerCredentialDistinct);
    assert.equal(f.service.display, ':99');
    assert.equal(f.service.controlUrl(), 'https://control.example.test');
    assert.equal(f.service.ownerActive(), false);

    const changes: boolean[] = [];
    const unsubscribe = f.service.onOwnerChange(() =>
      changes.push(f.service.ownerActive()),
    );
    const runHook = (name: string) =>
      promisify(execFile)('sh', [
        '-c',
        control!.args[control!.args.indexOf(name) + 1]!,
      ]);
    await runHook('--run-after-connect');
    await eventually(
      () => changes,
      (events) => events.length === 1,
    );
    assert.deepEqual(changes, [true]);
    await runHook('--run-after-connect');
    await runHook('--run-after-disconnect');
    await delay(300);
    assert.equal(f.service.ownerActive(), true);
    assert.deepEqual(changes, [true]);
    await runHook('--run-after-disconnect');
    await eventually(
      () => changes,
      (events) => events.length === 2,
    );
    assert.deepEqual(changes, [true, false]);
    unsubscribe();

    const path = f.file('viewer-secret');
    const password = await readFile(path, 'utf8');
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    await mkdir(lock, { recursive: true });
    await writeFile(join(lock, 'client.test'), '');
    assert.equal(f.service.ownerActive(), true);
    const check = await f.checks();
    assert.ok(check.every(({ startup, status }) => startup && status === 'ok'));
    await f.apply({
      controlPort,
      display: ':102.1',
      viewer: { port: viewer.port },
    });
    await eventually(
      () => f.warnings,
      (warnings) =>
        warnings.filter(({ reason }) => reason === 'Viewer is ready.')
          .length === 2,
    );
    const restarted = (await f.events())
      .filter(({ stopped }) => !stopped)
      .slice(3);
    assert.deepEqual(
      restarted.map(({ display, kind }) => [display, kind]),
      [
        [':102.1', 'xvfb'],
        [':102.1', 'control'],
        [':102.1', 'viewer'],
      ],
    );
    assert.deepEqual(restarted[0]!.args.slice(0, 4), [
      ':102',
      '-screen',
      '1',
      '1920x1080x24',
    ]);
    assert.equal(restarted[1]!.staleLock, false);
    const reused = (await readFile(path, 'utf8')) === password;
    assert.ok(reused);
    assert.equal(JSON.stringify(f.warnings).includes(password), false);

    await mkdir(lock, { recursive: true });
    await writeFile(join(lock, 'client.test'), '');
    await f.stop();
    assert.equal(f.service.ownerActive(), false);
    assert.equal(f.service.controlUrl(), undefined);
    await assert.rejects(stat(lock), { code: 'ENOENT' });
    for (const child of [display!, control!, view!, ...restarted])
      assert.throws(() => process.kill(child.pid, 0), { code: 'ESRCH' });
  },
);

test(
  'backs off after a crash, logs only state changes and terminates the process group',
  { timeout: 10_000 },
  async (t) => {
    const f = await fixture(t);
    await f.apply({ xvfb: false });
    const [first] = await f.events();
    await writeFile(f.file('crash-control'), '');
    process.kill(first!.pid, 'SIGKILL');
    const failed = await eventually(f.events, (events) => events.length >= 3);
    assert.deepEqual(
      failed.map(({ kind }) => kind),
      ['control', 'control', 'control'],
    );
    // The second restart waits twice the first backoff.
    assert.ok(
      failed[2]!.time - failed[1]!.time >= restartBackoff.initialMs * 2 - 5,
    );
    assert.equal(
      f.warnings.filter(({ event }) => event === 'selkies.unavailable').length,
      1,
    );
    assert.equal(f.service.controlUrl(), undefined);
    assert.equal(
      JSON.stringify(f.warnings).includes('fixture-only diagnostic'),
      false,
    );
    const failure = f.errors.find(
      ({ event }) => event === 'selkies.process_failed',
    )?.error;
    assert.ok(failure instanceof Error, 'the crash is logged with its error');
    assert.match(failure.message, /exited \((?:\d+|SIG[A-Z]+)\)/u);
    assert.equal(failure.message.includes('fixture-only diagnostic'), false);
    await writeFile(f.file('group-child'), '');
    await rm(f.file('crash-control'));
    const recovered = await eventually(f.events, (events) =>
      events.some(({ kind }) => kind === 'helper'),
    );
    const parent = recovered.findLast(({ kind }) => kind === 'control')!;
    const helper = recovered.findLast(({ kind }) => kind === 'helper')!;
    assert.equal(f.service.controlUrl(), 'https://control.example.test');
    await f.stop();
    const stopped = (await f.events()).filter(({ stopped }) => stopped);
    assert.ok(stopped.some(({ pid }) => pid === helper.pid));
    assert.throws(() => process.kill(parent.pid, 0), { code: 'ESRCH' });
  },
);

test(
  'starting stops the processes a gateway left behind before it spawns its own',
  { timeout: 10_000 },
  async (t) => {
    const f = await fixture(t);
    const runtimeDir = f.file('');
    await mkdir(runtimeDir, { recursive: true });
    // The earlier gateway was killed, so the helper's finally never ran.
    const running = Promise.withResolvers<void>();
    const leftover = withChild(
      [
        process.execPath,
        '-e',
        "process.stderr.write('ready\\n'); setInterval(() => {}, 1000);",
      ],
      { PATH: process.env.PATH },
      { fd: 2, text: 'ready\n', timeoutMs: 5_000 },
      new ProcessRegistry(runtimeDir, { logError() {}, warn() {} }),
      new AbortController().signal,
      (active) => {
        running.resolve();
        return untilAborted(active, () => new Promise<void>(() => {}));
      },
    ).catch(() => {});
    await running.promise;
    const [record] = JSON.parse(
      await readFile(f.file('processes.json'), 'utf8'),
    ) as { pid: number }[];
    await f.apply({ xvfb: false });
    await leftover;
    assert.throws(() => process.kill(-record!.pid, 0), { code: 'ESRCH' });
    const stopped = f.warnings.findIndex(
      ({ event, reason }) =>
        event === 'selkies.leftover_stopped' &&
        reason.includes(`pid ${record!.pid},`),
    );
    assert.ok(stopped >= 0, JSON.stringify(f.warnings));
    assert.ok(
      stopped < f.warnings.findIndex(({ event }) => event === 'selkies.ready'),
    );
    const [control] = await f.events();
    assert.deepEqual(
      (
        JSON.parse(await readFile(f.file('processes.json'), 'utf8')) as {
          pid: number;
        }[]
      ).map(({ pid }) => pid),
      [control!.pid],
    );
  },
);

test(
  'stopping cancels a child that has yet to open its listener',
  { timeout: 5_000 },
  async (t) => {
    const f = await fixture(t);
    await writeFile(f.file('delay-control'), '');
    const startup = f.apply({ xvfb: false });
    const [child] = await eventually(
      () => f.events().catch(() => []),
      (events) => events.length === 1,
    );
    await f.stop();
    await startup;
    assert.throws(() => process.kill(child!.pid, 0), { code: 'ESRCH' });
  },
);

test('phase-one checks report a missing executable and an occupied control port', async (t) => {
  const f = await fixture(t);
  const blocker = await occupiedPort();
  t.after(blocker.close);
  await rm(f.file('selkies/bin/selkies'));
  // Setting the port through config also exercises failed child startup.
  await f.apply({ controlPort: blocker.port, xvfb: false });
  const checks = await f.checks();
  assert.deepEqual(
    checks.map(({ id, status }) => [id, status]),
    [
      ['selkies', 'fail'],
      ['control-port', 'fail'],
    ],
  );
  assert.ok(
    checks.every(({ startup, fix }) => startup && fix?.command?.length),
  );
  assert.equal(f.service.controlUrl(), undefined);
});

test('setup plans system packages and a pinned Selkies installation through the installer', async () => {
  const commands: { command: string[]; sudo: boolean }[] = [];
  const runtimeDir = '/fixture/runtime/handoff-selkies';
  const venv = join(runtimeDir, 'selkies');
  const ctx: CheckContext = {
    arch: process.arch,
    credential: () => undefined,
    entry: { id: 'handoff-selkies', kind: 'handoff-selkies' },
    fetch,
    platform: 'linux',
    runCommand: async () => ({ exitCode: 1, stdout: '', stderr: '' }),
    runtimeDir,
    workspace: '/fixture/ws',
  };
  await installHandoff(ctx, {
    upgrade: false,
    async runSystemInstall(command, sudo) {
      commands.push({ command, sudo });
      return true;
    },
  });
  const sudo = process.getuid?.() !== 0;
  assert.deepEqual(commands, [
    {
      command: [
        ...(sudo ? ['sudo'] : []),
        'apt-get',
        'install',
        '-y',
        'xvfb',
        'python3-venv',
      ],
      sudo,
    },
    { command: ['python3', '-m', 'venv', venv], sudo: false },
    {
      command: [
        join(venv, 'bin', 'python'),
        '-m',
        'pip',
        'install',
        'selkies==2.2.1',
      ],
      sudo: false,
    },
  ]);
});

test('during-handoff publishes both streams and closes them on end or timeout', async (t) => {
  const f = await fixture(t);
  const available = await occupiedPort();
  await available.close();
  await f.apply({
    exposure: 'during-handoff',
    xvfb: false,
    viewer: { port: available.port },
  });
  assert.equal(f.service.available(), true);
  assert.equal(f.service.controlUrl(), undefined);
  const first = await f.service.begin(new AbortController().signal);
  assert.equal(first?.url, 'https://control.example.test');
  await eventually(
    f.service.viewerUrl,
    (url) => url === 'https://view.example.test',
  );
  assert.ok(first);
  await first.end();
  assert.equal(f.service.controlUrl(), undefined);
  assert.equal(f.service.viewerUrl(), undefined);
  const timeout = new AbortController();
  const second = await f.service.begin(timeout.signal);
  assert.ok(second);
  timeout.abort(new DOMException('Handoff timed out', 'TimeoutError'));
  assert.equal(f.service.controlUrl(), undefined);
});

test('the handoff service has no URL or tool availability without ingress', async (t) => {
  const f = await fixture(t, false);
  await f.apply({ xvfb: false });
  assert.equal(f.service.controlUrl(), undefined);
  assert.equal(f.service.available(), false);
  assert.equal(await f.service.begin(new AbortController().signal), undefined);
});

test('handoff keeps its production restart backoff and leftover grace', () => {
  assert.deepEqual(defaultRestartBackoff, { initialMs: 250, maxMs: 5_000 });
  assert.equal(defaultLeftoverGraceMs, 2_000);
});
