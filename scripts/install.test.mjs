import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const install = new URL('../install.sh', import.meta.url);
const git = (cwd, ...args) => {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
};

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'tsugimori-install-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  const bin = join(dir, 'bin');
  const log = join(dir, 'commands');
  const root = join(home, 'Tsugimori test');
  const unit = join(home, '.config/systemd/user/tsugimori.service');
  const project = join(dir, 'source');
  const bare = join(dir, 'origin.git');
  await mkdir(home);
  await mkdir(bin);
  await mkdir(join(project, 'packages/launcher'), { recursive: true });
  await writeFile(
    join(project, 'packages/launcher/bootloader.mjs'),
    '// test bootloader\n',
  );
  git(project, 'init', '-b', 'release');
  git(project, 'add', '.');
  git(
    project,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '-m',
    'fixture',
  );
  const sha = git(project, 'rev-parse', 'HEAD');
  git(dir, 'clone', '--bare', project, bare);
  const executable = async (name, source) => {
    await writeFile(join(bin, name), '#!/bin/sh\n' + source);
    await chmod(join(bin, name), 0o755);
  };
  await executable(
    'corepack',
    'printf "corepack %s\\n" "$*" >>"$INSTALL_LOG"\n',
  );
  await executable(
    'systemctl',
    `
    printf "systemctl %s\\n" "$*" >>"$INSTALL_LOG"
    if [ "$2" = is-active ]; then test -f "$INSTALL_ACTIVE"; exit $?; fi
    if [ "$2" = enable ]; then : >"$INSTALL_ACTIVE"; fi
  `,
  );
  await executable(
    'loginctl',
    'printf "loginctl %s\\n" "$*" >>"$INSTALL_LOG"; printf "Linger=no\\n"\n',
  );
  await symlink(process.execPath, join(bin, 'node'));
  await writeFile(log, '');
  const env = {
    ...process.env,
    HOME: home,
    USER: 'fixture',
    PATH: bin + ':' + process.env.PATH,
    INSTALL_LOG: log,
    INSTALL_ACTIVE: join(dir, 'active'),
  };
  const script = await readFile(install, 'utf8');
  return {
    bin,
    bare,
    home,
    root,
    sha,
    unit,
    calls: () => readFile(log, 'utf8'),
    run(extra = [], override = {}) {
      // Piped stdin exercises the documented curl ... | sh -s -- entry point.
      return spawnSync(
        'sh',
        [
          '-s',
          '--',
          '--dir',
          root,
          '--repo',
          bare,
          '--branch',
          'release',
          ...extra,
        ],
        {
          env: { ...env, ...override },
          cwd: dir,
          input: script,
          encoding: 'utf8',
        },
      );
    },
  };
}

test('installer uses a bare clone and two worktrees, installs the service, and reruns idempotently', async (t) => {
  const f = await fixture(t);
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  const app = join(f.root, 'app');
  for (const slot of ['a', 'b']) {
    assert.equal(git(join(app, 'slots', slot), 'rev-parse', 'HEAD'), f.sha);
    assert.equal((await stat(join(app, 'slots', slot, '.git'))).isFile(), true);
  }
  assert.equal(
    git(app, '--git-dir=repo.git', 'rev-parse', 'refs/remotes/origin/release'),
    f.sha,
  );
  assert.equal(await readlink(join(app, 'current')), 'slots/a');
  assert.equal(
    await readFile(join(f.root, 'bootloader.mjs'), 'utf8'),
    '// test bootloader\n',
  );
  assert.match(result.stdout, /setup .*Tsugimori test\/ws/);
  assert.match(result.stdout, /sudo loginctl enable-linger fixture/);
  assert.match(result.stdout, new RegExp('Slot: a\\nSHA: ' + f.sha));
  const unit = await readFile(f.unit, 'utf8');
  assert.ok(
    unit.includes(
      `ExecStart=${join(f.bin, 'node')} "${join(f.root, 'bootloader.mjs')}" --branch release`,
    ),
  );
  for (const line of [
    'Restart=on-failure',
    'RestartSec=5',
    'KillMode=mixed',
    'TimeoutStopSec=90',
    'WantedBy=default.target',
  ])
    assert.ok(unit.includes(line), line);

  await writeFile(
    join(app, 'slots/b/packages/launcher/bootloader.mjs'),
    '// refreshed\n',
  );
  await rm(join(app, 'current'));
  await symlink('slots/b', join(app, 'current'));
  await writeFile(join(f.root, 'ws/tsugimori.json'), '{}');
  const again = f.run();
  assert.equal(again.status, 0, again.stderr);
  assert.doesNotMatch(again.stdout, /To set up/);
  assert.match(again.stdout, /Slot: b/);
  assert.equal(
    await readFile(join(f.root, 'bootloader.mjs'), 'utf8'),
    '// refreshed\n',
  );
  assert.equal((await f.calls()).match(/^corepack .+/gm)?.length, 2);
  assert.match(
    await f.calls(),
    /systemctl --user enable --now tsugimori.service/,
  );
  assert.match(await f.calls(), /systemctl --user restart tsugimori.service/);
  assert.match(await f.calls(), /loginctl show-user fixture -p Linger/);
});

test('installer skips the service when requested and prints the manual branch command', async (t) => {
  const f = await fixture(t);
  const result = f.run(['--no-service']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /bootloader\.mjs' --branch release/);
  assert.match(result.stdout, /Service: skipped \(--no-service\)/);
  await assert.rejects(readFile(f.unit), { code: 'ENOENT' });
  assert.doesNotMatch(await f.calls(), /systemctl|loginctl/);
});

test('installer reports missing Node before creating the installation', async (t) => {
  const f = await fixture(t);
  const empty = join(f.home, 'empty');
  await mkdir(empty);
  const missing = spawnSync('/bin/sh', ['-s', '--', '--dir', f.root], {
    input: await readFile(install, 'utf8'),
    encoding: 'utf8',
    env: { HOME: f.home, PATH: empty },
  });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /Install Node\.js 24 or later/);
  await assert.rejects(stat(f.root), { code: 'ENOENT' });
});
