import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmod,
  cp,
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
const cliSource = new URL('../packages/cli/src/index.ts', import.meta.url);
const coreSource = new URL('../packages/core/src/index.ts', import.meta.url);
const fakeToken = '12345:fake-telegram-token';
const quote = (arg) => "'" + arg.replaceAll("'", "'\\''") + "'";
const commandPath = (name) => {
  const result = spawnSync('/bin/sh', ['-c', 'command -v "$1"', 'sh', name], {
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, name);
  return result.stdout.trim();
};
const git = (cwd, ...args) => {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
};

async function fixture(
  t,
  {
    managed = false,
    badChecksum = false,
    arch = 'x64',
    gitMissing = false,
  } = {},
) {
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
  for (const tool of [
    'awk',
    'cat',
    'chmod',
    'cp',
    'dirname',
    'flock',
    'gzip',
    'ln',
    'mkdir',
    'mktemp',
    'mv',
    'rm',
    'sed',
    'sh',
    'sha256sum',
    ...(!gitMissing ? ['git'] : []),
  ])
    await symlink(commandPath(tool), join(bin, tool));
  await mkdir(join(project, 'packages/launcher'), { recursive: true });
  await writeFile(
    join(project, 'packages/launcher/bootloader.mjs'),
    '// test bootloader\n',
  );
  await writeFile(
    join(project, 'cli.mjs'),
    `
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { defaultRegistry, main, reportError } from ${JSON.stringify(cliSource.href)};
import { PluginRegistry } from ${JSON.stringify(coreSource.href)};

const defaults = defaultRegistry();
const registry = new PluginRegistry([
  defaults.forInstance('platform', 'telegram'),
  {
    name: 'fixture-agents',
    agents: { 'claude-sdk': () => {}, codex: () => {} },
    setupSteps: [{
      id: 'fixture',
      title: 'Verify the fixture agent',
      asks: [],
      run(ctx) { ctx.writeConfig({ entry: { web: { fetch: true } } }); },
    }],
  },
  defaults.forFeature('exec', 'local-sandbox'),
]);
const log = (text) => appendFileSync(process.env.INSTALL_LOG, text + '\\n');
const ok = { exitCode: 0, stdout: '', stderr: '' };
const require = createRequire(new URL(${JSON.stringify(coreSource.href)}));
try {
  process.exitCode = await main(process.argv.slice(2), registry, {
    platform: 'linux',
    fetch: async (url) => {
      if (!String(url).endsWith('/getMe')) throw new Error('Unexpected request');
      log('telegram getMe');
      return Response.json({ ok: true, result: { id: 12345, username: 'fixture_bot' } });
    },
    runCommand: async (command, options) => {
      const [bin, , subcommand] = command;
      if (subcommand === 'install-deps' && options?.interactive) log('chromium dependencies installed');
      if (command.includes('--only-shell') && options?.interactive) {
        const { registry } = require('playwright-core/lib/coreBundle').registry;
        const shell = registry.findExecutable('chromium-headless-shell').executablePath();
        mkdirSync(dirname(shell), { recursive: true });
        writeFileSync(shell, '#!/bin/sh\\nexit 0\\n', { mode: 0o755 });
        log('chromium shell installed');
      }
      if (bin === 'sudo' && options?.interactive) log(command.join(' '));
      if (bin === 'apt-get' && options?.interactive) log(command.join(' '));
      if (process.env.INSTALL_MISSING_PACKAGES &&
        (subcommand === 'install-deps' && command.includes('--dry-run') || bin === 'bwrap'))
        return { ...ok, exitCode: 1 };
      return ok;
    },
  });
} catch (error) {
  reportError(error);
  process.exitCode = 1;
}
`,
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
  const corepack = `
    if [ "$1" = --version ]; then exit 0; fi
    printf "corepack %s (%s)\\n" "$*" "$(command -v node)" >>"$INSTALL_LOG"
    if [ "$*" = 'pnpm -s build' ]; then
      mkdir -p packages/cli/dist
      cp cli.mjs packages/cli/dist/index.js
    fi
  `;
  const node = `
    if [ "\${1:-}" = --conditions=production ]; then
      printf 'node setup %s\\n' "$*" >>"$INSTALL_LOG"
      shift
    fi
    exec ${quote(process.execPath)} "$@"
  `;
  if (managed) {
    await executable(
      'node',
      `if [ "\${1:-}" = -p ]; then printf '20\\n'; else exit 1; fi\n`,
    );
    const version = 'node-v24.99.0-linux-' + arch;
    const release = join(dir, version);
    await mkdir(join(release, 'bin'), { recursive: true });
    await mkdir(join(release, 'lib'));
    for (const [name, source] of [
      ['bin/node', node],
      ['lib/corepack', corepack],
    ]) {
      await writeFile(join(release, name), '#!/bin/sh\n' + source, {
        mode: 0o755,
      });
    }
    await symlink('../lib/corepack', join(release, 'bin/corepack'));
    const result = spawnSync('tar', ['-czf', version + '.tar.gz', version], {
      cwd: dir,
    });
    assert.equal(result.status, 0, result.stderr?.toString());
    const bytes = await readFile(join(dir, version + '.tar.gz'));
    const checksum = badChecksum
      ? '0'.repeat(64)
      : createHash('sha256').update(bytes).digest('hex');
    await writeFile(
      join(dir, 'SHASUMS256.txt'),
      `${'f'.repeat(64)}  node-v24.99.0-unsupported.tar.gz\n${checksum}  ${version}.tar.gz\n`,
    );
  } else {
    await executable('node', node);
  }
  await executable('corepack', corepack);
  await executable(
    'uname',
    `
    case "$1" in -s) printf 'Linux\\n';; -m) printf '%s\\n' "${arch === 'x64' ? 'x86_64' : 'aarch64'}";; esac
  `,
  );
  await executable(
    'curl',
    `
    printf 'curl %s\\n' "$2" >>"$INSTALL_LOG"
    case "$2" in
      https://nodejs.org/dist/latest-v24.x/SHASUMS256.txt|https://nodejs.org/dist/v24.99.0/node-v24.99.0-linux-${arch}.tar.gz)
        cp "$INSTALL_FIXTURE/\${2##*/}" "$4" ;;
      *) exit 1 ;;
    esac
  `,
  );
  await executable(
    'tar',
    `
    printf 'tar %s\\n' "$1" >>"$INSTALL_LOG"
    exec ${quote(commandPath('tar'))} "$@"
  `,
  );
  await executable('id', 'printf "fixture\\n"\n');
  await executable('apt-get', 'exit 1\n');
  await executable(
    'sudo',
    `
    printf "sudo %s\\n" "$*" >>"$INSTALL_LOG"
    if [ "$*" = 'loginctl enable-linger fixture' ]; then
      : >"$INSTALL_LINGER"
    elif [ "$*" = 'apt-get install -y git' ]; then
      ln -s ${quote(commandPath('git'))} "$INSTALL_BIN/git"
    elif [ "$*" != 'apt-get update' ]; then
      exit 1
    fi
  `,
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
    `
    printf "loginctl %s\\n" "$*" >>"$INSTALL_LOG"
    if [ -f "$INSTALL_LINGER" ]; then printf 'Linger=yes\\n'; else printf 'Linger=no\\n'; fi
  `,
  );
  await writeFile(log, '');
  const env = {
    ...process.env,
    HOME: home,
    USER: 'fixture',
    PATH: bin,
    PLAYWRIGHT_BROWSERS_PATH: join(dir, 'browsers'),
    INSTALL_BIN: bin,
    INSTALL_FIXTURE: dir,
    INSTALL_LINGER: join(dir, 'linger'),
    INSTALL_LOG: log,
    INSTALL_ACTIVE: join(dir, 'active'),
  };
  const script = await readFile(install, 'utf8');
  const args = [
    '-s',
    '--',
    '--dir',
    root,
    '--repo',
    bare,
    '--branch',
    'release',
  ];
  const scriptPath = join(dir, 'installer.sh');
  await writeFile(scriptPath, script);
  const run = (extra = [], override = {}) =>
    spawnSync('/bin/sh', [...args, ...extra], {
      env: { ...env, ...override },
      cwd: dir,
      input: script,
      encoding: 'utf8',
      detached: true,
    });
  return {
    bin,
    root,
    sha,
    unit,
    calls: () => readFile(log, 'utf8'),
    run,
    async terminal(answers, override = {}) {
      const command =
        [commandPath('cat'), scriptPath].map(quote).join(' ') +
        ' | ' +
        ['/bin/sh', ...args].map(quote).join(' ');
      const child = spawn(
        commandPath('script'),
        ['-qec', command, '/dev/null'],
        {
          env: { ...env, ...override },
          cwd: dir,
          signal: AbortSignal.timeout(15_000),
        },
      );
      let stdout = '';
      let offset = 0;
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        stdout += chunk;
        const next = answers[0];
        if (!next) return;
        const index = stdout.indexOf(next[0], offset);
        if (index < 0) return;
        offset = index + next[0].length;
        answers.shift();
        child.stdin.write(next[1] + '\n');
      });
      let stderr = '';
      child.stderr.on('data', (chunk) => (stderr += chunk));
      const status = await new Promise((resolve, reject) => {
        child.once('error', (error) =>
          reject(
            new Error((stdout + stderr).replaceAll(fakeToken, '[hidden]'), {
              cause: error,
            }),
          ),
        );
        child.once('close', resolve);
      });
      assert.deepEqual(answers, [], stdout + stderr);
      return { status, stderr, stdout };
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
  assert.match(
    result.stdout,
    /setup platform telegram --dir '.*Tsugimori test\/ws'/,
  );
  assert.match(result.stdout, /setup agent codex --dir '.*Tsugimori test\/ws'/);
  assert.match(
    result.stdout,
    /setup agent claude-sdk --dir '.*Tsugimori test\/ws'/,
  );
  assert.match(result.stdout, /setup '.*Tsugimori test\/ws' --yes/);
  assert.match(result.stdout, /Remaining steps/);
  assert.doesNotMatch(await f.calls(), /^curl|telegram getMe/m);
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
  await mkdir(join(app, 'slots/b/packages/cli/dist'), { recursive: true });
  await cp(
    join(app, 'slots/a/packages/cli/dist/index.js'),
    join(app, 'slots/b/packages/cli/dist/index.js'),
  );
  const configured = {
    platforms: [{ id: 'my-bot', kind: 'telegram', tokenEnv: 'TEST_TOKEN' }],
    agents: [{ id: 'my-agent', kind: 'codex', web: { fetch: false } }],
  };
  const configPath = join(f.root, 'ws/tsugimori.json');
  await writeFile(configPath, JSON.stringify(configured));
  const again = f.run();
  assert.equal(again.status, 0, again.stderr);
  assert.doesNotMatch(again.stdout, /setup (platform|agent)/);
  assert.deepEqual(JSON.parse(await readFile(configPath, 'utf8')), configured);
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

test('installer verifies a downloaded Node runtime and reuses it on the next run', async (t) => {
  const f = await fixture(t, { managed: true, arch: 'arm64' });
  const first = f.run();
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /node-v24.99.0-linux-arm64.tar.gz: OK/);
  const node = join(f.root, 'runtime/bin/node');
  assert.ok((await readFile(f.unit, 'utf8')).includes(`ExecStart="${node}"`));
  assert.ok(
    (await readFile(f.unit, 'utf8')).includes(
      `Environment="PATH=${join(f.root, 'runtime/bin')}:`,
    ),
  );
  assert.ok((await f.calls()).includes(`corepack pnpm -s build (${node})`));
  const second = f.run();
  assert.equal(second.status, 0, second.stderr);
  assert.equal((await f.calls()).match(/^curl /gm)?.length, 2);
});

test('installer aborts on a checksum mismatch before extracting Node', async (t) => {
  const f = await fixture(t, { managed: true, badChecksum: true });
  const result = f.run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /archive checksum verification failed/);
  assert.doesNotMatch(await f.calls(), /^tar |^corepack |^systemctl /m);
  await assert.rejects(stat(join(f.root, 'runtime')), { code: 'ENOENT' });
});

test('installer explains and installs Git through sudo when absent', async (t) => {
  const f = await fixture(t, { gitMissing: true });
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(
    result.stdout,
    /sudo apt-get update && sudo apt-get install -y git/,
  );
  assert.match(
    await f.calls(),
    /sudo apt-get update\nsudo apt-get install -y git/,
  );
});

test(
  'installer runs the Telegram and selected agent wizards on the terminal and enables linger on yes',
  {
    skip: process.platform !== 'linux',
  },
  async (t) => {
    const f = await fixture(t);
    const result = await f.terminal(
      [
        ['Set up Telegram? [y/N]', 'yes'],
        ['Choices: default', 'telegram-test'],
        ['Enter the Telegram bot token.', fakeToken],
        ['Enter the Telegram owner’s numeric user ID.', '123456789'],
        ['Choose an agent (1. codex, 2. claude-sdk)', '1'],
        ['Choices: default', 'codex-test'],
        ...(process.getuid?.() === 0
          ? []
          : [
              ['Allow this command to use sudo?', 'yes'],
              ['Allow this command to use sudo?', 'yes'],
            ]),
        ['Keep the service running after logout', 'yes'],
      ],
      { INSTALL_MISSING_PACKAGES: '1' },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.ok(!result.stdout.includes(fakeToken));
    assert.match(result.stdout, /Verify the fixture agent/);
    assert.match(result.stdout, /Installation complete/);
    assert.match(await f.calls(), /telegram getMe/);
    assert.match(await f.calls(), /apt-get install -y bubblewrap/);
    assert.match(await f.calls(), /chromium dependencies installed/);
    assert.match(await f.calls(), /chromium shell installed/);
    assert.match(await f.calls(), /sudo loginctl enable-linger fixture/);
    const configPath = join(f.root, 'ws/tsugimori.json');
    const config = JSON.parse(await readFile(configPath, 'utf8'));
    assert.equal(config.agents[0].kind, 'codex');
    assert.equal(config.platforms[0].kind, 'telegram');
    assert.equal(config.owner[config.platforms[0].id], '123456789');
    assert.equal(config.exec.kind, 'local-sandbox');
    const telegramChecks = (await f.calls()).match(/telegram getMe/g)?.length;
    const again = await f.terminal([]);
    assert.equal(again.status, 0, again.stderr);
    assert.match(again.stdout, /Installation complete/);
    assert.equal(
      (await f.calls()).match(/telegram getMe/g)?.length,
      telegramChecks,
    );
    assert.equal(
      (await f.calls()).match(/sudo loginctl enable-linger/g)?.length,
      1,
    );
    assert.equal(
      (await f.calls()).match(/chromium shell installed/g)?.length,
      1,
    );
  },
);

test(
  'installer lists skipped terminal steps and honors no at the linger prompt',
  {
    skip: process.platform !== 'linux',
  },
  async (t) => {
    const f = await fixture(t);
    const result = await f.terminal([
      ['Set up Telegram? [y/N]', 'no'],
      ['Choose an agent (1. codex, 2. claude-sdk)', ''],
      ['Keep the service running after logout', 'no'],
    ]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Remaining steps/);
    assert.match(result.stdout, /setup platform telegram --dir/);
    assert.match(result.stdout, /setup agent codex --dir/);
    assert.match(result.stdout, /sudo loginctl enable-linger fixture/);
    assert.doesNotMatch(
      await f.calls(),
      /telegram getMe|sudo loginctl enable-linger/,
    );
  },
);
