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
const plannerSource = new URL(
  '../packages/core/src/system-setup.ts',
  import.meta.url,
);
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
    chromiumMissing = false,
    dnf = false,
    badChecksum = false,
    arch = 'x64',
    gitMissing = false,
    bubblewrapMissing = false,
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
    'env',
    'flock',
    'gzip',
    'ln',
    'mkdir',
    'mktemp',
    'mv',
    'readlink',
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
import { appendFileSync } from 'node:fs';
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
  defaults.plugins.find(({ name }) => name === 'browser-chromium'),
]);
const log = (text) => appendFileSync(process.env.INSTALL_LOG, text + '\\n');
const ok = { exitCode: 0, stdout: '', stderr: '' };
try {
  process.exitCode = await main(process.argv.slice(2), registry, {
    platform: 'linux',
    fetch: async (url) => {
      if (!String(url).endsWith('/getMe')) throw new Error('Unexpected request');
      log('telegram getMe');
      return Response.json({ ok: true, result: { id: 12345, username: 'fixture_bot' } });
    },
    runCommand: async (command, options) => {
      const [, , subcommand] = command;
      if (subcommand === 'install-deps' && options?.interactive) log('chromium dependencies installed');
      if (command.includes('--only-shell') && options?.interactive) log('chromium shell installed');
      if (subcommand === 'install-deps' && command.includes('--dry-run'))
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
  const tagged = git(project, 'rev-parse', 'HEAD');
  git(project, 'tag', 'v1.0');
  git(
    project,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '--allow-empty',
    '-m',
    'release',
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
  {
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
  }
  await executable(
    'node',
    `printf 'PATH node used\\n' >>"$INSTALL_LOG";
` + node,
  );
  await executable(
    'corepack',
    `printf 'PATH corepack used\\n' >>"$INSTALL_LOG";
` + corepack,
  );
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
      https://raw.githubusercontent.com/tsugimori/tsugimori/main/packages/core/src/system-setup.ts)
        cp ${quote(decodeURIComponent(plannerSource.pathname))} "$4" ;;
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
  if (!bubblewrapMissing) await executable('bwrap', 'exit 0\n');
  const packageManager = dnf ? 'dnf' : 'apt-get';
  const installedBrowser = join(dir, 'browser-library-installed');
  await executable(
    packageManager,
    `
    case "$1" in
      --version) exit 0 ;;
      update) printf '${packageManager} update\\n' >>"$INSTALL_LOG"; exit 0 ;;
      install) ;;
      *) exit 1 ;;
    esac
    printf '${packageManager} %s (%s)\\n' "$*" "\${DEBIAN_FRONTEND:-}" >>"$INSTALL_LOG"
    for package in "$@"; do
      case "$package" in
        git) ln -s ${quote(commandPath('git'))} "$INSTALL_BIN/git" ;;
        bubblewrap)
          printf '#!/bin/sh\\nexit 0\\n' >"$INSTALL_BIN/bwrap"
          chmod +x "$INSTALL_BIN/bwrap" ;;
        libnss3|nss) : >${quote(installedBrowser)} ;;
      esac
    done
    : >"$INSTALL_FIXTURE/sudo-authenticated"
  `,
  );
  await executable(
    dnf ? 'rpm' : 'dpkg-query',
    `
    for arg in "$@"; do
      case "$arg" in
        libnss3|nss) if [ "${chromiumMissing ? 'yes' : 'no'}" = yes ] &&
          [ ! -f ${quote(installedBrowser)} ]; then exit 1; fi ;;
      esac
    done
    printf 'installed\\n'
  `,
  );
  await executable(
    'sudo',
    `
    printf "sudo %s\\n" "$*" >>"$INSTALL_LOG"
    if [ "$1" = -n ]; then
      test -f "$INSTALL_FIXTURE/sudo-authenticated" || exit 1
      shift
    fi
    if [ "$*" = 'loginctl enable-linger fixture' ]; then
      : >"$INSTALL_LINGER"
    else
      exec "$@"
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
    if [ "$*" = 'enable-linger fixture' ]; then : >"$INSTALL_LINGER"; exit 0; fi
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
    '--version',
    'release',
  ];
  const scriptPath = join(dir, 'installer.sh');
  await writeFile(scriptPath, script);
  const run = (extra = [], override = {}, base = args) =>
    spawnSync('/bin/sh', [...base, ...extra], {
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
    tagged,
    unit,
    calls: () => readFile(log, 'utf8'),
    run,
    async terminal(answers, override = {}, extra = []) {
      const command =
        [commandPath('cat'), scriptPath].map(quote).join(' ') +
        ' | ' +
        ['/bin/sh', ...args, ...extra].map(quote).join(' ');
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
  assert.doesNotMatch(
    await f.calls(),
    /PATH (node|corepack) used|telegram getMe/,
  );
  assert.match(result.stdout, /sudo loginctl enable-linger fixture/);
  assert.match(result.stdout, new RegExp('Slot: a\\n  SHA: ' + f.sha));
  const unit = await readFile(f.unit, 'utf8');
  assert.ok(
    unit.includes(
      `ExecStart="${join(f.root, 'runtime/bin/node')}" "${join(f.root, 'bootloader.mjs')}" --branch release`,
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

test('installer verifies, reuses, and repairs the private runtime', async (t) => {
  const f = await fixture(t, { arch: 'arm64' });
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
  assert.equal(
    (await f.calls()).match(/^curl https:\/\/nodejs.org/gm)?.length,
    2,
  );
});

test('installer aborts on a checksum mismatch before extracting Node', async (t) => {
  const f = await fixture(t, { badChecksum: true });
  const result = f.run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /archive checksum verification failed/);
  assert.doesNotMatch(
    await f.calls(),
    /^tar |^corepack |^systemctl --user (daemon-reload|enable)/m,
  );
  await assert.rejects(stat(join(f.root, 'runtime')), { code: 'ENOENT' });
});

test('unattended installer batches missing Git, bubblewrap, and the selected Chromium libraries', async (t) => {
  const f = await fixture(t, {
    gitMissing: true,
    bubblewrapMissing: true,
    chromiumMissing: true,
  });
  const result = f.run(['--browser', '--no-onboard']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(
    result.stdout,
    /System packages: git, bubblewrap, Chromium libraries/,
  );
  assert.match(
    result.stdout,
    /System packages installed: git, bubblewrap, libnss3/,
  );
  assert.match(result.stdout, /setup platform telegram --dir/);
  assert.match(result.stdout, /User unit: .*tsugimori.service/);
  const calls = await f.calls();
  assert.deepEqual(calls.match(/^apt-get install .*$/gm), [
    'apt-get install -y git bubblewrap libnss3 (noninteractive)',
  ]);
  assert.match(calls, /chromium shell installed/);
  assert.doesNotMatch(calls, /chromium dependencies installed|telegram getMe/);
  const config = JSON.parse(
    await readFile(join(f.root, 'ws/tsugimori.json'), 'utf8'),
  );
  assert.deepEqual(config.plugins['browser-chromium'], {});
  const again = f.run(['--browser', '--no-onboard']);
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /System packages installed: none/);
  assert.equal((await f.calls()).match(/^apt-get install /gm)?.length, 1);
});

test('installer uses dnf for the same batch on an RPM system', async (t) => {
  const f = await fixture(t, {
    dnf: true,
    gitMissing: true,
    bubblewrapMissing: true,
    chromiumMissing: true,
  });
  const result = f.run(['-y', '--no-service']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(
    result.stdout,
    /System packages installed: git, bubblewrap, nss/,
  );
  assert.deepEqual((await f.calls()).match(/^dnf install .*$/gm), [
    'dnf install -y git bubblewrap nss ()',
  ]);
});

test('installer validates flags and prints the dry-run plan without changing anything', async (t) => {
  const f = await fixture(t, { gitMissing: true, bubblewrapMissing: true });
  for (const option of ['--dir', '--repo', '--version']) {
    const result = f.run([option, '--dry-run']);
    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      new RegExp('A value is required for ' + option),
    );
  }
  const unknown = f.run(['--branch', 'release']);
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /Unknown option: --branch/);
  const result = f.run(
    ['--no-browser'],
    {
      TSUGIMORI_DIR: f.root,
      TSUGIMORI_REPO: 'fixture-source',
      TSUGIMORI_VERSION: 'refs/tags/v1.0',
      TSUGIMORI_DRY_RUN: 'yes',
      TSUGIMORI_YES: 'true',
      TSUGIMORI_NO_ONBOARD: '1',
      TSUGIMORI_BROWSER: 'yes',
      TSUGIMORI_NO_SERVICE: 'yes',
    },
    ['-s', '--'],
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Install plan\n/);
  assert.match(result.stdout, /System packages: git, bubblewrap\n/);
  assert.match(result.stdout, /Chromium browser: no/);
  assert.match(result.stdout, /refs\/tags\/v1\.0 from fixture-source/);
  assert.match(result.stdout, /User service: skipped/);
  assert.doesNotMatch(result.stdout, /Install summary/);
  assert.equal(await f.calls(), '');
  await assert.rejects(stat(f.root), { code: 'ENOENT' });
  await assert.rejects(stat(f.unit), { code: 'ENOENT' });
});

test('installer can select a tag or commit and change revisions without changing workspace data', async (t) => {
  const f = await fixture(t);
  const first = f.run(['--version', 'v1.0', '--no-service']);
  assert.equal(first.status, 0, first.stderr);
  assert.ok(first.stdout.includes('SHA: ' + f.tagged));
  assert.doesNotMatch(first.stdout, /bootloader\.mjs' --branch/);
  const dataFile = join(f.root, 'ws', 'data', 'keep');
  await writeFile(dataFile, 'preserved');
  const next = f.run(['--version', f.sha, '--no-service']);
  assert.equal(next.status, 0, next.stderr);
  assert.ok(next.stdout.includes('SHA: ' + f.sha));
  assert.equal(await readFile(dataFile, 'utf8'), 'preserved');
  assert.equal(await readlink(join(f.root, 'app/current')), 'slots/b');
});

test(
  'installer runs the selected wizards only after the plan is accepted',
  {
    skip: process.platform !== 'linux',
  },
  async (t) => {
    const f = await fixture(t, {
      bubblewrapMissing: true,
      chromiumMissing: true,
    });
    const result = await f.terminal([
      ['Set up the Chromium browser? [Y/n]', 'no'],
      ['Proceed with installation? [y/N]', 'yes'],
      ['Set up Telegram? [y/N]', 'yes'],
      ['Choices: default', 'telegram-test'],
      ['Enter the Telegram bot token.', fakeToken],
      ['Enter the Telegram owner’s numeric user ID.', '123456789'],
      ['Choose an agent (1. codex, 2. claude-sdk)', '1'],
      ['Choices: default', 'codex-test'],
    ]);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(!result.stdout.includes(fakeToken));
    assert.match(result.stdout, /Verify the fixture agent/);
    assert.match(result.stdout, /Installation complete/);
    const calls = await f.calls();
    assert.match(calls, /apt-get install -y bubblewrap \(noninteractive\)/);
    assert.ok(
      calls.indexOf('apt-get install') < calls.indexOf('telegram getMe'),
    );
    assert.doesNotMatch(calls, /chromium .* installed|libnss3/);
    assert.match(calls, /loginctl enable-linger fixture/);
    const config = JSON.parse(
      await readFile(join(f.root, 'ws/tsugimori.json'), 'utf8'),
    );
    assert.equal(config.agents[0].kind, 'codex');
    assert.equal(config.platforms[0].kind, 'telegram');
    assert.equal(config.owner[config.platforms[0].id], '123456789');
    assert.equal(config.exec.kind, 'local-sandbox');
    assert.equal(config.plugins, undefined);
  },
);

test(
  'installer offers Chromium by default and declining the plan leaves the host alone',
  {
    skip: process.platform !== 'linux',
  },
  async (t) => {
    const f = await fixture(t);
    const result = await f.terminal([
      ['Set up the Chromium browser? [Y/n]', ''],
      ['Proceed with installation? [y/N]', 'no'],
    ]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Chromium browser: yes/);
    assert.match(result.stdout, /Installation cancelled/);
    assert.doesNotMatch(await f.calls(), /^curl|^sudo|^corepack|^node setup/m);
    await assert.rejects(stat(f.root), { code: 'ENOENT' });
  },
);

test(
  'installer accepts defaults and skips terminal wizards when asked',
  {
    skip: process.platform !== 'linux',
  },
  async (t) => {
    const f = await fixture(t, { bubblewrapMissing: true });
    const result = await f.terminal([], {}, ['--yes', '--no-browser']);
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(
      result.stdout,
      /Proceed with installation|Set up Telegram\?|Set up the Chromium browser\?/,
    );
    assert.match(result.stdout, /System packages installed: bubblewrap/);
    assert.match(result.stdout, /setup platform telegram --dir/);
  },
);

test(
  'installer skips terminal onboarding while still installing packages and the service',
  {
    skip: process.platform !== 'linux',
  },
  async (t) => {
    const f = await fixture(t, { bubblewrapMissing: true });
    const result = await f.terminal(
      [['Proceed with installation? [y/N]', 'yes']],
      { TSUGIMORI_NO_ONBOARD: 'yes' },
      ['--no-browser'],
    );
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout, /Set up Telegram\?|Choose an agent/);
    assert.match(result.stdout, /Setup wizards: skipped/);
    assert.match(result.stdout, /System packages installed: bubblewrap/);
    await stat(f.unit);
  },
);
