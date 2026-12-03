import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import localSandboxPlugin, { LocalSandbox } from '../src/index.ts';

const namespaceArgs = ['--unshare-all', '--unshare-user', '--disable-userns'];

test('runs share the same mounts and environment across network modes', async (t) => {
  const workdir = await realpath(
    await mkdtemp(join(tmpdir(), 'tsugimori-exec-network-')),
  );
  t.after(() => rm(workdir, { recursive: true, force: true }));
  const denied = join(workdir, 'private');
  await writeFile(denied, 'secret');
  const launches: (readonly string[])[] = [];
  const sandbox = new LocalSandbox({
    platform: 'linux',
    spawn(_command, args) {
      launches.push(args);
      return spawn(
        process.execPath,
        ['-e', 'process.stdin.pipe(process.stdout)'],
        {
          stdio: 'pipe',
        },
      );
    },
  });
  assert.deepEqual(sandbox.capabilities(), {
    packages: false,
    persistent: false,
    fork: false,
    network: 'per-run',
    remote: false,
  });
  const env = await sandbox.prepare(
    {
      workdir,
      writable: [workdir],
      denyRead: [denied, '/etc/hosts'],
      manifest: { packages: ['ignored'] },
    },
    t.signal,
  );
  t.after(() => sandbox.discard(env));
  const run = { argv: ['cat'], cwd: 'subdir', stdin: 'input' };
  for (const network of ['none', 'egress', 'none'] as const) {
    assert.deepEqual(await sandbox.run(env, { ...run, network }), {
      exitCode: 0,
      stdout: 'input',
      stderr: '',
    });
  }
  const [offline, egress, offlineAgain] = launches;
  assert.ok(offline && egress);
  assert.deepEqual(offline, offlineAgain);
  assert.ok(egress.includes('--share-net'));
  assert.deepEqual(
    egress.filter((arg) => arg !== '--share-net'),
    offline,
  );
  assert.ok(!egress.includes('/etc/hosts'));
  const mask = egress.indexOf('/workspace/private');
  assert.deepEqual(egress.slice(mask - 2, mask + 1), [
    '--ro-bind',
    '/dev/null',
    '/workspace/private',
  ]);
  assert.equal(egress[egress.indexOf('--chdir') + 1], '/workspace/subdir');
  await sandbox.stop(env);
  assert.equal(
    (await sandbox.run(env, { ...run, network: 'none' })).exitCode,
    0,
  );
  await sandbox.discard(env);
  await assert.rejects(sandbox.run(env, { ...run, network: 'none' }), {
    name: 'AbortError',
  });
});

test('sandbox binds the config directory read-only before files exist and across atomic replacements', async (t) => {
  const workdir = await realpath(
    await mkdtemp(join(tmpdir(), 'tsugimori-exec-config-')),
  );
  t.after(() => rm(workdir, { force: true, recursive: true }));
  const config = join(workdir, '.config');
  const launches: (readonly string[])[] = [];
  const sandbox = new LocalSandbox({
    platform: 'linux',
    spawn(_command, args) {
      launches.push(args);
      return spawn(process.execPath, ['-e', ''], { stdio: 'pipe' });
    },
  });
  const env = await sandbox.prepare(
    {
      workdir,
      writable: [workdir],
      denyRead: [],
    },
    t.signal,
  );
  t.after(() => sandbox.discard(env));
  await assert.rejects(stat(config), { code: 'ENOENT' });
  assert.equal(
    (await sandbox.run(env, { argv: ['true'], network: 'none' })).exitCode,
    0,
  );
  const dir = await stat(config);
  const file = join(config, 'permissions.json');
  await writeFile(file, 'original');
  const original = await stat(file);
  await writeFile(join(config, 'staged'), 'updated');
  await rename(join(config, 'staged'), file);
  assert.notEqual((await stat(file)).ino, original.ino);
  assert.equal((await stat(config)).ino, dir.ino);
  assert.equal(
    (await sandbox.run(env, { argv: ['true'], network: 'none' })).exitCode,
    0,
  );
  for (const args of launches) {
    const mount = args.indexOf('/workspace');
    assert.ok(mount >= 2);
    assert.deepEqual(args.slice(mount - 2, mount + 4), [
      '--bind',
      workdir,
      '/workspace',
      '--ro-bind',
      config,
      '/workspace/.config',
    ]);
    assert.ok(
      !args.some(
        (arg) =>
          arg.endsWith('/permissions.json') || arg.endsWith('/agents.json'),
      ),
    );
    for (const name of ['rules', 'skills']) {
      const target = args.indexOf(`/workspace/${name}`);
      assert.ok(target >= 2);
      assert.deepEqual(args.slice(target - 2, target), [
        '--ro-bind',
        join(workdir, name),
      ]);
    }
  }
  for (const path of [
    '.config/permissions.json',
    'notes/../.config/new.json',
    file,
  ]) {
    await assert.rejects(
      env.writeFile(path, Buffer.from('changed')),
      /configuration is read-only/,
    );
  }
  assert.equal(launches.length, 2);
  assert.equal(await readFile(file, 'utf8'), 'updated');
});

test(
  'a running bubblewrap sandbox sees config replaced by the owner and still cannot write it',
  { timeout: 15_000 },
  async (t) => {
    const probe = spawnSync('bwrap', [
      ...namespaceArgs,
      '--ro-bind',
      '/',
      '/',
      '--',
      '/bin/true',
    ]);
    if (probe.status !== 0) {
      t.skip('bubblewrap with user namespaces is unavailable');
      return;
    }
    const workdir = await realpath(
      await mkdtemp(join(tmpdir(), 'tsugimori-live-config-')),
    );
    t.after(() => rm(workdir, { force: true, recursive: true }));
    const config = join(workdir, '.config');
    await mkdir(config);
    const path = join(config, 'agents.json');
    await writeFile(path, 'original');
    const sandbox = new LocalSandbox();
    const env = await sandbox.prepare(
      {
        workdir,
        writable: [workdir],
        denyRead: [],
      },
      t.signal,
    );
    t.after(() => sandbox.discard(env));
    const running = sandbox.run(env, {
      argv: [
        '/bin/sh',
        '-c',
        `
    set -eu
    file=.config/agents.json
    test "$(cat "$file")" = original
    touch ready
    while [ "$(cat "$file")" = original ]; do sleep 0.05; done
    test "$(cat "$file")" = updated
    if (printf changed > "$file"); then exit 1; fi
    printf changed > staged
    if mv -f staged "$file"; then exit 1; fi
  `,
      ],
      network: 'none',
      signal: t.signal,
      timeoutMs: 10_000,
    });
    const ready = (async () => {
      while (!existsSync(join(workdir, 'ready')))
        await delay(25, undefined, { signal: t.signal });
    })();
    await Promise.race([
      ready,
      running.then((result) => assert.fail(result.stderr)),
    ]);
    await writeFile(join(config, 'staged'), 'updated');
    await rename(join(config, 'staged'), path);
    const result = await running;
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(await readFile(path, 'utf8'), 'updated');
  },
);

test('the bubblewrap probe and command both explicitly unshare the user namespace before disabling it', async (t) => {
  const workdir = await realpath(
    await mkdtemp(join(tmpdir(), 'tsugimori-exec-test-')),
  );
  t.after(() => rm(workdir, { recursive: true, force: true }));
  const probes: (readonly string[])[] = [];
  await localSandboxPlugin.checks?.({
    arch: process.arch,
    credential: () => undefined,
    entry: { id: 'local-sandbox', kind: 'local-sandbox' },
    fetch,
    platform: 'linux',
    runCommand: async (args) => {
      probes.push(args);
      return { exitCode: 0, stdout: '', stderr: '' };
    },
    workspace: workdir,
  });
  assert.deepEqual(probes[1]?.slice(0, 4), ['bwrap', ...namespaceArgs]);

  const sandbox = new LocalSandbox({
    platform: 'linux',
    spawn(command, args) {
      assert.equal(command, 'bwrap');
      assert.deepEqual(args?.slice(0, 3), namespaceArgs);
      return spawn(process.execPath, ['-e', ''], { stdio: 'pipe' });
    },
  });
  const env = await sandbox.prepare(
    {
      workdir,
      writable: [workdir],
      denyRead: [],
    },
    t.signal,
  );
  t.after(() => sandbox.discard(env));
  assert.equal(
    (await sandbox.run(env, { argv: ['true'], network: 'none' })).exitCode,
    0,
  );
});

test('reference mounts use only the canonical workspace directory and refuse escaping symlinks', async (t) => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), 'tsugimori-references-test-')),
  );
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'workspace');
  const alias = join(root, 'alias');
  const workdir = join(workspace, 'chats', 'adapter', 'chat');
  const references = join(workspace, 'references');
  const outside = join(root, 'outside');
  await mkdir(workdir, { recursive: true });
  await mkdir(outside);
  await symlink(workspace, alias);

  const launches: (readonly string[])[] = [];
  const sandbox = new LocalSandbox({
    platform: 'linux',
    spawn(_command, args) {
      launches.push(args);
      return spawn(process.execPath, ['-e', ''], { stdio: 'pipe' });
    },
  });
  const env = await sandbox.prepare(
    {
      workdir,
      writable: [workdir],
      denyRead: [],
      references: join(alias, 'references'),
    },
    t.signal,
  );
  t.after(() => sandbox.discard(env));

  await sandbox.run(env, { argv: ['true'], network: 'none' });
  assert.ok(!launches[0]?.includes('/references'));

  await symlink(outside, references);
  await assert.rejects(
    sandbox.run(env, { argv: ['true'], network: 'none' }),
    /references directory must be local/,
  );
  await rm(references);
  await mkdir(references);

  await sandbox.run(env, { argv: ['true'], network: 'none' });
  const args = launches[1]!;
  const target = args.indexOf('/references');
  assert.ok(target >= 2);
  assert.deepEqual(args.slice(target - 2, target + 1), [
    '--ro-bind',
    references,
    '/references',
  ]);
  assert.ok(!args.includes(workspace));

  await mkdir(join(references, 'nested'));
  await symlink(outside, join(references, 'nested', 'escape'));
  await assert.rejects(
    sandbox.run(env, { argv: ['true'], network: 'none' }),
    /reference links must stay inside/,
  );
  assert.equal(launches.length, 2);
});

test('bubblewrap shares read-only references between chats and masks denied files', async (t) => {
  const probe = spawnSync('bwrap', [
    ...namespaceArgs,
    '--ro-bind',
    '/',
    '/',
    '--',
    '/bin/true',
  ]);
  if (probe.status !== 0) {
    t.skip('bubblewrap with user namespaces is unavailable');
    return;
  }

  const workspace = await realpath(
    await mkdtemp(join(tmpdir(), 'tsugimori-references-test-')),
  );
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const references = join(workspace, 'references');
  const privateDir = join(references, 'private');
  const privateFile = join(references, 'hidden.tsv');
  const data = join(workspace, 'data');
  const rootFile = join(workspace, 'AGENTS.md');
  const captions = '1\tSpongeBob waves\n';
  await mkdir(privateDir, { recursive: true });
  await mkdir(data);
  await writeFile(rootFile, 'Workspace rules');
  await writeFile(join(data, 'internal'), 'Workspace data');
  await writeFile(join(references, 'captions.tsv'), captions);
  await writeFile(join(privateDir, 'internal'), 'Private directory');
  await writeFile(privateFile, 'Private file');
  await symlink('captions.tsv', join(references, 'index.tsv'));
  await symlink('hidden.tsv', join(references, 'hidden-link.tsv'));

  const sandbox = new LocalSandbox();
  for (const chat of ['first', 'second']) {
    const workdir = join(workspace, 'chats', 'adapter', chat);
    await mkdir(workdir, { recursive: true });
    const env = await sandbox.prepare(
      {
        workdir,
        writable: [workdir],
        denyRead: [privateDir, privateFile],
        references,
      },
      t.signal,
    );
    t.after(() => sandbox.discard(env));

    const contents = await sandbox.run(env, {
      argv: ['/bin/cat', '/references/index.tsv'],
      network: 'none',
    });
    assert.equal(contents.exitCode, 0);
    assert.equal(contents.stdout, captions);
    const write = await sandbox.run(env, {
      argv: ['/bin/sh', '-c', 'printf changed > /references/captions.tsv'],
      network: 'none',
    });
    assert.notEqual(write.exitCode, 0);
    const masked = await sandbox.run(env, {
      argv: [
        '/bin/cat',
        '/references/hidden.tsv',
        '/references/hidden-link.tsv',
      ],
      network: 'none',
    });
    assert.equal(masked.stdout, '');
    const inaccessible = await sandbox.run(env, {
      argv: [
        '/bin/sh',
        '-c',
        'for path do [ ! -e "$path" ] || exit 1; done',
        'sh',
        '/references/private/internal',
        '/references/AGENTS.md',
        '/workspace/AGENTS.md',
        '/data/internal',
        '/references/data/internal',
        rootFile,
      ],
      network: 'none',
    });
    assert.equal(inaccessible.exitCode, 0);
  }
  assert.equal(
    await readFile(join(references, 'captions.tsv'), 'utf8'),
    captions,
  );
});

test('execution fails closed when bubblewrap is unavailable and cannot expose an arbitrary port', async (t) => {
  const workdir = await realpath(
    await mkdtemp(join(tmpdir(), 'tsugimori-exec-test-')),
  );
  t.after(() => rm(workdir, { recursive: true, force: true }));
  const sandbox = new LocalSandbox({
    platform: 'linux',
    command: join(workdir, 'missing-bubblewrap'),
  });
  const env = await sandbox.prepare(
    {
      workdir,
      writable: [workdir],
      denyRead: [],
    },
    t.signal,
  );
  t.after(() => sandbox.discard(env));
  await assert.rejects(env.exposePort(8787), /no running service/);
  await assert.rejects(env.readFile('../other-chat'), /outside/);
  await assert.rejects(
    sandbox.run(env, { argv: ['true'], network: 'none' }),
    /bubblewrap.*required/,
  );
});

test(
  'stopping a task closes its background service and leaves earlier services running',
  { timeout: 5000 },
  async (t) => {
    const workdir = await realpath(
      await mkdtemp(join(tmpdir(), 'tsugimori-exec-test-')),
    );
    t.after(() => rm(workdir, { recursive: true, force: true }));
    const sandbox = new LocalSandbox({
      platform: 'linux',
      spawn() {
        return spawn(
          process.execPath,
          ['-e', 'console.log("ready"); setInterval(() => {}, 1000)'],
          {
            stdio: 'pipe',
          },
        );
      },
    });
    const env = await sandbox.prepare(
      { workdir, writable: [workdir], denyRead: [] },
      t.signal,
    );
    t.after(() => sandbox.discard(env));
    await sandbox.run(env, {
      argv: ['serve'],
      network: 'none',
      backgroundPort: 8000,
      taskId: 'previous',
    });
    await sandbox.run(env, {
      argv: ['serve'],
      network: 'none',
      backgroundPort: 8001,
      taskId: 'active',
    });
    const previous = await env.exposePort(8000);
    const active = await env.exposePort(8001);

    await env.stopTask('active');
    assert.equal(active.closed?.aborted, true);
    assert.equal(previous.closed?.aborted, false);
    await assert.rejects(env.exposePort(8001), /no running service/);
  },
);

test('a missing command is reported as not found instead of a sandbox failure', async (t) => {
  const probe = spawnSync('bwrap', [
    ...namespaceArgs,
    '--ro-bind',
    '/',
    '/',
    '--',
    '/bin/true',
  ]);
  if (probe.status !== 0) {
    t.skip('bubblewrap with user namespaces is unavailable');
    return;
  }
  const workdir = await realpath(
    await mkdtemp(join(tmpdir(), 'tsugimori-missing-command-test-')),
  );
  t.after(() => rm(workdir, { recursive: true, force: true }));
  const sandbox = new LocalSandbox();
  const env = await sandbox.prepare(
    {
      workdir,
      writable: [workdir],
      denyRead: [],
    },
    t.signal,
  );
  t.after(() => sandbox.discard(env));
  await assert.rejects(
    sandbox.run(env, { argv: ['tsugimori-no-such-command'], network: 'none' }),
    /Command not found in the chat sandbox: tsugimori-no-such-command/,
  );
});
