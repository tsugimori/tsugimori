import type { SandboxRun, SandboxSpec } from '@tsugimori/plugin-sdk';
import type { TestContext } from 'node:test';

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { ImageBuildFailure } from '../src/images.ts';
import plugin, { PodmanSandbox } from '../src/index.ts';

const signal = AbortSignal.timeout(120_000);
const empty = { apt: [], pip: [] };
const first = 'localhost/tsugimori-sandbox:' + 'a'.repeat(64);
const second = 'localhost/tsugimori-sandbox:' + 'b'.repeat(64);

async function scope(t: TestContext) {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), 'tsugimori-podman-test-')),
  );
  t.after(() => rm(root, { recursive: true, force: true }));
  const workdir = join(root, 'chat');
  const references = join(root, 'references');
  for (const directory of [
    references,
    workdir,
    ...['.git', '.codex', '.claude', 'memory'].map((name) =>
      join(workdir, name),
    ),
  ])
    await mkdir(directory);
  for (const name of [
    '.env',
    '.git/private',
    '.codex/private',
    '.claude/private',
    'memory/private',
    'deny.txt',
  ])
    await writeFile(join(workdir, name), 'private');
  await writeFile(join(references, 'shared.txt'), 'shared');
  await writeFile(join(references, 'deny.txt'), 'private');
  const spec: SandboxSpec = {
    workdir,
    references,
    writable: [workdir],
    denyRead: ['.git', '.env', '.codex', '.claude', 'memory', 'deny.txt']
      .map((name) => join(workdir, name))
      .concat(join(references, 'deny.txt')),
    idleMinutes: 0.001,
  };
  return { root, spec };
}

async function fakePodman(t: TestContext, root: string) {
  const log = join(root, 'calls');
  const images = join(root, 'images');
  const path = join(root, 'podman');
  await writeFile(log, '');
  await writeFile(images, '');
  await writeFile(
    path,
    `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const original = process.argv.slice(2);
const args = original.filter((arg) => !arg.startsWith('--remote=') && !arg.startsWith('--cgroup-manager='));
const [command, action, image] = args;
const recipe = command === 'build' && fs.readFileSync(path.join(args.at(-1), 'Containerfile'), 'utf8');
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({args, original, recipe}) + '\\n');
const saved = fs.readFileSync(${JSON.stringify(images)}, 'utf8').split('\\n').filter(Boolean);
if (command === 'image' && action === 'inspect') console.log('e'.repeat(64));
if (command === 'image' && action === 'exists' && !saved.includes(image)) process.exit(1);
if (command === 'build' && process.env.FAKE_PODMAN_BUILD_ERROR) { process.stdout.write('STEP 1/2: FROM debian\\n'); process.stderr.write(process.env.FAKE_PODMAN_BUILD_ERROR); process.exit(125); }
if (command === 'build') fs.appendFileSync(${JSON.stringify(images)}, args[args.indexOf('--tag') + 1] + '\\n');
if (command === 'images') console.log(saved.join('\\n'));
if (command === 'image' && action === 'rm') fs.writeFileSync(${JSON.stringify(images)}, saved.filter((tag) => !args.includes(tag)).join('\\n') + '\\n');
if (command === 'info') console.log('true');
`,
    { mode: 0o700 },
  );
  const previous = process.env.PATH;
  process.env.PATH = root + ':' + previous;
  t.after(() => {
    process.env.PATH = previous;
  });
  return async () =>
    (await readFile(log, 'utf8'))
      .trim()
      .split('\n')
      .filter(Boolean)
      .map(
        (line) =>
          JSON.parse(line) as {
            args: string[];
            original: string[];
            recipe: string | false;
          },
      );
}

test('rootless Podman separates warm and proxy commands and masks workspace paths', async (t) => {
  const { root, spec } = await scope(t);
  const calls = await fakePodman(t, root);
  const backend = new PodmanSandbox();
  const env = await backend.prepare(spec, signal);
  try {
    const command: SandboxRun = {
      argv: ['echo', 'ok'],
      image: first,
      network: { mode: 'none' },
    };
    await backend.run(env, command);
    const initial = await calls();
    const create = initial.find(({ args }) => args[0] === 'create')!;
    for (const flag of [
      '--network=none',
      '--read-only',
      '--cap-drop=all',
      '--security-opt=no-new-privileges',
      '--userns=keep-id',
      '--pids-limit=256',
      '--memory=1024m',
    ])
      assert.ok(create.args.includes(flag), flag);
    for (const path of [
      '/workspace/.git',
      '/workspace/.codex',
      '/workspace/.claude',
      '/workspace/memory',
    ])
      assert.ok(
        create.args.includes(path + ':ro,nosuid,nodev,noexec,notmpcopyup'),
      );
    for (const path of [
      '/workspace/.config',
      '/workspace/rules',
      '/workspace/skills',
      '/references',
      '/references/deny.txt',
      '/workspace/.env',
      '/workspace/deny.txt',
    ])
      assert.ok(
        create.args.some(
          (arg) =>
            arg.includes('destination=' + path + '"') &&
            arg.endsWith('ro=true'),
        ),
        path,
      );
    assert.ok(!create.args.some((arg) => arg.includes('destination=/usr"')));
    assert.ok(
      !create.args.some((arg) => arg.includes('tsugimori-egress.sock')),
    );
    const exec = initial.find(({ args }) => args[0] === 'exec')!;
    assert.deepEqual(exec.args.slice(-2), command.argv);

    await backend.run(env, {
      ...command,
      network: {
        mode: 'proxy',
        domains: ['example.com'],
        socketPath: join(root, 'proxy.sock'),
      },
    });
    await backend.run(env, { ...command, ephemeral: true });
    const runs = (await calls()).filter(({ args }) => args[0] === 'run');
    assert.deepEqual(
      runs.map(
        ({ args }) => args.includes('--rm') && args.includes('--network=none'),
      ),
      [true, true],
    );
    assert.ok(
      runs[0]!.args.some((arg) =>
        arg.includes('destination=/run/tsugimori-egress.sock'),
      ),
    );
    assert.ok(runs[0]!.args.includes('HTTPS_PROXY=http://127.0.0.1:3128'));
    assert.ok(
      !runs[1]!.args.some((arg) => arg.includes('tsugimori-egress.sock')),
    );

    for (
      let i = 0;
      i < 60 && !(await calls()).some(({ args }) => args[0] === 'stop');
      i++
    )
      await delay(20);
    assert.ok((await calls()).some(({ args }) => args[0] === 'stop'));
    await backend.run(env, command);
    let history = await calls();
    assert.equal(history.filter(({ args }) => args[0] === 'create').length, 1);
    assert.equal(history.filter(({ args }) => args[0] === 'start').length, 2);
    await backend.run(env, { ...command, image: second });
    history = await calls();
    assert.equal(history.filter(({ args }) => args[0] === 'create').length, 2);
    assert.ok(
      history.some(
        ({ args }) => args[0] === 'rm' && args.at(-1) === create.args[2],
      ),
    );
  } finally {
    await backend.discard(env);
  }
});

test('Podman builds isolated image layers, reuses manifest tags, and prunes unused images', async (t) => {
  const { root } = await scope(t);
  const calls = await fakePodman(t, root);
  const backend = new PodmanSandbox();
  const options = { signal, socketPath: join(root, 'mirrors.sock') };
  const base = { apt: ['git', 'curl'], pip: [] };
  const chat = { apt: [], pip: ['rich==14.2.0'] };
  const image = await backend.buildImage({ base, chat }, options);
  assert.equal(
    await backend.buildImage(
      { base: { apt: ['curl', 'git'], pip: [] }, chat },
      options,
    ),
    image,
  );
  const temp = await backend.buildImage(
    { base, chat, temporary: { apt: ['jq'], pip: [] } },
    options,
  );
  assert.notEqual(temp, image);
  await backend.pruneImages([{ base, chat }], []);
  const history = await calls();
  const builds = history.filter(({ args }) => args[0] === 'build');
  assert.equal(builds.length, 3);
  assert.ok(builds.every(({ args }) => args.includes('--network=none')));
  assert.ok(
    builds.every(({ args }) =>
      args.includes(options.socketPath + ':/run/tsugimori-egress.sock:ro'),
    ),
  );
  assert.match(
    String(builds[1]!.recipe),
    /\/opt\/venv\/bin\/pip.*rich==14\.2\.0/,
  );
  assert.ok(
    history.some(
      ({ args }) =>
        args[0] === 'image' &&
        args[1] === 'rm' &&
        args.includes(temp) &&
        !args.includes(image),
    ),
  );
});

test('Podman startup reports the failing prerequisite', async (t) => {
  await runtimeDirectory(t, true);
  const seen: string[][] = [];
  const available = async (args: readonly [string, ...string[]]) => {
    seen.push([...args]);
    return { exitCode: 0, stdout: 'true\n', stderr: 'no systemd user session' };
  };
  const context: Parameters<NonNullable<typeof plugin.checks>>[0] = {
    arch: process.arch,
    credential: () => undefined,
    entry: { id: 'podman', kind: 'podman' },
    fetch: globalThis.fetch,
    platform: 'linux',
    runCommand: available,
    runtimeDir: tmpdir(),
    workspace: tmpdir(),
    buildSandboxBase: async () => {
      throw new Error('Build failed');
    },
  };
  const result = await plugin.checks!(context);
  assert.deepEqual(
    result.map(({ id, status }) => [id, status]),
    [
      ['podman', 'ok'],
      ['podman-rootless', 'ok'],
      ['podman-base-image', 'fail'],
      ['uidmap', 'ok'],
      ['passt', 'ok'],
      ['subids', 'ok'],
      ['user-bus', 'ok'],
    ],
  );
  assert.deepEqual(result[2]?.capabilities, ['exec']);
  assert.ok(seen.some((args) => args.includes('info')));
});

test('a failed image build keeps all of what Podman printed', async (t) => {
  const { root } = await scope(t);
  await fakePodman(t, root);
  const filler = 'x'.repeat(100) + '\n';
  const stderr =
    filler.repeat(400) +
    'Error: crun: sd-bus call: Interactive authentication required: Permission denied\n';
  process.env.FAKE_PODMAN_BUILD_ERROR = stderr;
  t.after(() => {
    delete process.env.FAKE_PODMAN_BUILD_ERROR;
  });
  const failure = await new PodmanSandbox()
    .buildImage(
      { base: empty },
      { signal, socketPath: join(root, 'mirrors.sock') },
    )
    .then(
      () => assert.fail('The build must fail'),
      (error: unknown) => error,
    );
  assert.ok(failure instanceof ImageBuildFailure);
  assert.equal(
    failure.message,
    'Podman exited with code 125.\nSTEP 1/2: FROM debian\n' + stderr.trim(),
  );
  // Standard error longer than the 16 KiB output tail stays whole.
  assert.equal(failure.output, 'STEP 1/2: FROM debian\n' + stderr.trim());
});

function checkContext(
  buildSandboxBase: () => Promise<void>,
): Parameters<NonNullable<typeof plugin.checks>>[0] {
  return {
    arch: process.arch,
    credential: () => undefined,
    entry: { id: 'podman', kind: 'podman' },
    fetch: globalThis.fetch,
    platform: 'linux',
    runCommand: async () => ({ exitCode: 0, stdout: 'true\n', stderr: '' }),
    runtimeDir: tmpdir(),
    workspace: tmpdir(),
    buildSandboxBase,
  };
}

async function runtimeDirectory(t: TestContext, bus: boolean) {
  const directory = await mkdtemp(join(tmpdir(), 'tsugimori-runtime-'));
  if (bus) await writeFile(join(directory, 'bus'), '');
  const previous = process.env.XDG_RUNTIME_DIR;
  process.env.XDG_RUNTIME_DIR = directory;
  t.after(async () => {
    if (previous === undefined) delete process.env.XDG_RUNTIME_DIR;
    else process.env.XDG_RUNTIME_DIR = previous;
    await rm(directory, { recursive: true, force: true });
  });
}

test('the base image check reports the summary, the hint, and the last output lines', async (t) => {
  await runtimeDirectory(t, true);
  const lines = Array.from({ length: 30 }, (_, index) => `line ${index + 1}`);
  const failure = new ImageBuildFailure(
    'Podman exited with code 125.',
    lines.join('\n'),
  );
  const result = await plugin.checks!(
    checkContext(async () => {
      throw failure;
    }),
  );
  const { error, ...image } = result[2]!;
  assert.equal(error, failure);
  assert.deepEqual(image, {
    id: 'podman-base-image',
    title: 'Podman base image',
    status: 'fail',
    detail: 'Podman could not build the Debian sandbox base image.',
    fix: {
      hint: 'Check the base manifest, mirror access, and Podman storage.',
    },
    output: lines.slice(-10).join('\n'),
    localized: {
      'zh-TW': {
        title: 'Podman 基礎映像檔',
        hint: '請檢查基礎套件清單、鏡像站連線及 Podman 儲存空間。',
        detail: 'Podman 無法建置 Debian 沙箱基礎映像檔。',
      },
    },
    capabilities: ['exec'],
  });
});

test('the base image check points to dbus.socket when the user bus is missing', async (t) => {
  await runtimeDirectory(t, false);
  const result = await plugin.checks!(
    checkContext(async () => {
      throw new ImageBuildFailure(
        'Podman exited with code 125.',
        'Error: crun: sd-bus call: Interactive authentication required',
      );
    }),
  );
  assert.match(
    result[2]?.fix?.hint ?? '',
    /Run `systemctl --user start dbus\.socket`/u,
  );
  assert.match(
    result[2]?.localized?.['zh-TW']?.hint ?? '',
    /`systemctl --user start dbus\.socket`/u,
  );
});

test('a ready base image keeps its check output', async (t) => {
  await runtimeDirectory(t, false);
  const result = await plugin.checks!(checkContext(async () => {}));
  assert.deepEqual(result[2], {
    id: 'podman-base-image',
    title: 'Podman base image',
    status: 'ok',
    detail: 'The sandbox base image is ready.',
    localized: {
      'zh-TW': {
        title: 'Podman 基礎映像檔',
        hint: 'Podman 無法建置 Debian 沙箱基礎映像檔。請檢查基礎套件清單、鏡像站連線及 Podman 儲存空間。',
      },
    },
  });
});

const realPodman =
  process.platform === 'linux' &&
  process.getuid?.() !== 0 &&
  spawnSync(
    'podman',
    [
      '--cgroup-manager=cgroupfs',
      'info',
      '--format={{.Host.Security.Rootless}}',
    ],
    { encoding: 'utf8' },
  ).stdout?.trim() === 'true';

test(
  'real Podman isolates the filesystem and connects only by the Unix proxy',
  { skip: !realPodman, timeout: 120_000 },
  async (t) => {
    const { root, spec } = await scope(t);
    const socketPath = join(root, 'proxy.sock');
    const server = createServer((_request, response) =>
      response.end('from proxy'),
    );
    await new Promise<void>((ready) => server.listen(socketPath, ready));
    t.after(() => server.close());
    const backend = new PodmanSandbox();
    const image = await backend.buildImage(
      { base: empty },
      { signal, socketPath },
    );
    const env = await backend.prepare({ ...spec, idleMinutes: 10 }, signal);
    t.after(() => backend.discard(env));
    const result = await backend.run(env, {
      argv: [
        'sh',
        '-ec',
        'test ! -e .git/private; test ! -e .claude/private; test ! -e .codex/private; test ! -e memory/private; test ! -s .env; test ! -s deny.txt; test ! -s /references/deny.txt; cat /references/shared.txt; ! touch /etc/sandbox; ! touch rules/sandbox; ! touch .config/sandbox; touch /tmp/ok; echo owned > created',
      ],
      image,
      network: { mode: 'none' },
    });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.stdout, 'shared');
    assert.equal(
      (await stat(join(spec.workdir, 'created'))).uid,
      process.getuid!(),
    );
    const egress = await backend.run(env, {
      argv: [
        '/run/tsugimori-node',
        '-e',
        'require("node:http").get("http://127.0.0.1:3128/", res => res.pipe(process.stdout));',
      ],
      image,
      network: { mode: 'proxy', domains: ['example.com'], socketPath },
    });
    assert.equal(egress.exitCode, 0, egress.stderr);
    assert.equal(egress.stdout, 'from proxy');
  },
);

test('Podman checks report each missing install step with its fix', async (t) => {
  await runtimeDirectory(t, false);
  const { uid, username } = userInfo();
  const result = await plugin.checks!({
    ...checkContext(async () => {}),
    // Podman itself works; the other install steps left nothing behind.
    runCommand: async ([bin, ...args]) => ({
      exitCode:
        bin === 'podman' || (bin === 'systemctl' && args.includes('cat'))
          ? 0
          : 1,
      stdout: 'true\n',
      stderr: '',
    }),
  });
  const items = new Map(result.map((item) => [item.id, item]));
  assert.deepEqual(
    ['uidmap', 'passt', 'subids', 'user-bus'].map((id) => [
      id,
      items.get(id)?.status,
      items.get(id)?.capabilities,
    ]),
    [
      ['uidmap', 'fail', ['exec']],
      ['passt', 'warn', undefined],
      ['subids', 'fail', ['exec']],
      ['user-bus', 'fail', ['exec']],
    ],
  );
  assert.match(items.get('uidmap')!.fix!.hint!, /uidmap/u);
  assert.deepEqual(items.get('subids')!.fix!.command, [
    ...(uid === 0 ? [] : ['sudo']),
    'usermod',
    '--add-subuids',
    '100000-165535',
    '--add-subgids',
    '100000-165535',
    '--',
    username,
  ]);
  assert.deepEqual(items.get('user-bus')!.fix!.command, [
    'systemctl',
    '--user',
    'start',
    'dbus.socket',
  ]);
  for (const item of result)
    assert.ok(item.localized?.['zh-TW']?.title, item.id);
});

test('a missing passt warns without making the Podman sandbox unusable', async (t) => {
  await runtimeDirectory(t, true);
  const result = await plugin.checks!({
    ...checkContext(async () => {}),
    runCommand: async ([bin]) => ({
      exitCode: bin === 'passt' ? 127 : 0,
      stdout: 'true\n',
      stderr: '',
    }),
  });
  const passt = result.find(({ id }) => id === 'passt');
  assert.equal(passt?.status, 'warn');
  assert.equal(passt?.capabilities, undefined);
  assert.equal(passt?.fix?.hint, 'Install passt.');
  assert.ok(!result.some(({ status }) => status === 'fail'));
});
