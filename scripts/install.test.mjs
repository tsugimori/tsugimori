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
import { after, before, test } from 'node:test';

const install = new URL('../install.sh', import.meta.url);
const cliSource = new URL('../packages/cli/src/index.ts', import.meta.url);
const plannerSource = new URL(
  '../packages/core/src/system-setup.ts',
  import.meta.url,
);
const coreSource = new URL('../packages/core/src/index.ts', import.meta.url);
// The planner logs which copy ran, so a test can tell the versions apart.
const plannerText = async (label) =>
  (await readFile(plannerSource, 'utf8')) +
  `\nimport { appendFileSync as logPlanner } from 'node:fs';\n` +
  `logPlanner(process.env.INSTALL_LOG, 'planner ${label}\\n');\n`;
const plannerPath = 'packages/core/src/system-setup.ts';
const fakeToken = '12345:fake-telegram-token';
const quote = (arg) => "'" + arg.replaceAll("'", "'\\''") + "'";
const commandPaths = new Map();
const commandPath = (name) => {
  if (!commandPaths.has(name)) {
    const result = spawnSync('/bin/sh', ['-c', 'command -v "$1"', 'sh', name], {
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, name);
    commandPaths.set(name, result.stdout.trim());
  }
  return commandPaths.get(name);
};
const git = (cwd, ...args) => {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
};
const corepack = `
    if [ "$1" = --version ]; then exit 0; fi
    printf "corepack %s (%s)\\n" "$*" "$(command -v node)" >>"$INSTALL_LOG"
    if [ "$*" = 'pnpm -s build' ]; then
      mkdir -p packages/cli/dist
      cp "$INSTALL_CLI" packages/cli/dist/index.js
    fi
  `;
const node = `
    if [ "\${1:-}" = --conditions=production ]; then
      printf 'node setup %s\\n' "$*" >>"$INSTALL_LOG"
      case "$*" in
        *'runner connect --local'*)
          echo 'podman: not installed. Fix: install podman' >&2
          exit 1 ;;
      esac
      shift
    fi
    exec ${quote(process.execPath)} "$@"
  `;

// Built once per file and only read by the tests: the source repository with
// its bare clone, the fake Node release archives, and the Node compile cache
// that keeps each installer run from compiling the CLI sources again.
const shared = {};
before(async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tsugimori-install-shared-'));
  const project = join(dir, 'source');
  const bare = join(dir, 'origin.git');
  Object.assign(shared, {
    dir,
    bare,
    compileCache: join(dir, 'compile-cache'),
  });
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
  defaults.forFeature('exec', 'podman'),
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
  // Loading the CLI sources costs about a second of CPU per run, which a
  // loaded host stretches past the terminal timeout. A test that only checks
  // the installer around setup builds this empty CLI; the node stub still
  // records the setup call.
  await writeFile(join(project, 'cli-skipped.mjs'), '');
  await mkdir(join(project, 'packages/core/src'), { recursive: true });
  await writeFile(join(project, plannerPath), await plannerText('v1.0'));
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
  shared.tagged = git(project, 'rev-parse', 'HEAD');
  git(project, 'tag', 'v1.0');
  await writeFile(join(project, plannerPath), await plannerText('release'));
  git(
    project,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '-am',
    'release',
  );
  shared.sha = git(project, 'rev-parse', 'HEAD');
  git(dir, 'clone', '--bare', project, bare);
  shared.checksums = {};
  for (const arch of ['x64', 'arm64']) {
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
    shared.checksums[arch] = createHash('sha256').update(bytes).digest('hex');
  }
});
after(() => rm(shared.dir, { recursive: true, force: true }));

async function fixture(
  t,
  {
    chromiumMissing = false,
    dnf = false,
    badChecksum = false,
    arch = 'x64',
    gitMissing = false,
    ffmpegMissing = false,
    bubblewrapMissing = false,
    podmanMissing = false,
    subidsMissing = [],
    platform = 'Linux',
    cli = true,
  } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), 'tsugimori-install-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  const bin = join(dir, 'bin');
  const log = join(dir, 'commands');
  const root = join(home, 'Tsugimori test');
  const unit = join(home, '.config/systemd/user/tsugimori.service');
  const { bare, sha, tagged } = shared;
  await mkdir(home);
  await mkdir(bin);
  // GitHub raw files, served by the curl stub below.
  const raw = async (slug, ref, label) => {
    const path = join(dir, 'raw', slug, ref, plannerPath);
    await mkdir(join(path, '..'), { recursive: true });
    await writeFile(path, await plannerText(label));
  };
  await raw('tsugimori/tsugimori', 'main', 'main');
  for (const tool of [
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
  const executable = async (name, source) => {
    await writeFile(join(bin, name), '#!/bin/sh\n' + source);
    await chmod(join(bin, name), 0o755);
  };
  for (const [name, owner] of [
    ['subuid', 'fixture'],
    ['subgid', '1234'],
  ])
    await writeFile(
      join(dir, name),
      subidsMissing.includes(name) ? '' : `${owner}:165536:65536\n`,
    );
  await executable(
    'awk',
    `
    case "\${7:-}" in
      /etc/subuid|/etc/subgid)
        set -- "$1" "$2" "$3" "$4" "$5" "$6" "$INSTALL_FIXTURE/\${7##*/}" ;;
    esac
    exec ${quote(commandPath('awk'))} "$@"
  `,
  );
  {
    const version = 'node-v24.99.0-linux-' + arch;
    const checksum = badChecksum ? '0'.repeat(64) : shared.checksums[arch];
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
    case "$1" in -s) printf '%s\\n' "${platform}";; -m) printf '%s\\n' "${arch === 'x64' ? 'x86_64' : 'aarch64'}";; esac
  `,
  );
  await executable(
    'curl',
    `
    printf 'curl %s\\n' "$2" >>"$INSTALL_LOG"
    case "$2" in
      https://raw.githubusercontent.com/*)
        cp "$INSTALL_FIXTURE/raw/\${2#https://raw.githubusercontent.com/}" "$4" 2>/dev/null || exit 22 ;;
      https://nodejs.org/dist/latest-v24.x/SHASUMS256.txt)
        cp "$INSTALL_FIXTURE/SHASUMS256.txt" "$4" ;;
      https://nodejs.org/dist/v24.99.0/node-v24.99.0-linux-${arch}.tar.gz)
        cp ${quote(shared.dir)}/\${2##*/} "$4" ;;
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
  await executable(
    'id',
    'case "$1" in -un) printf "fixture\\n";; -u) printf "1234\\n";; esac\n',
  );
  if (!ffmpegMissing) await executable('ffmpeg', 'exit 0\n');
  if (!bubblewrapMissing) await executable('bwrap', 'exit 0\n');
  if (!podmanMissing)
    for (const name of ['podman', 'newuidmap', 'passt'])
      await executable(name, 'exit 0\n');
  await executable(
    'usermod',
    `
    printf 'usermod %s\\n' "$*" >>"$INSTALL_LOG"
    while [ "$1" != -- ]; do
      case "$1" in
        --add-subuids) name=subuid ;;
        --add-subgids) name=subgid ;;
        *) exit 1 ;;
      esac
      [ "$2" = 100000-165535 ] && [ ! -s "$INSTALL_FIXTURE/$name" ] || exit 1
      printf 'fixture:100000:65536\\n' >>"$INSTALL_FIXTURE/$name"
      shift 2
    done
    [ "$2" = fixture ] && : >"$INSTALL_FIXTURE/sudo-authenticated"
  `,
  );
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
        ffmpeg)
          printf '#!/bin/sh\\nexit 0\\n' >"$INSTALL_BIN/ffmpeg"
          chmod +x "$INSTALL_BIN/ffmpeg" ;;
        bubblewrap)
          printf '#!/bin/sh\\nexit 0\\n' >"$INSTALL_BIN/bwrap"
          chmod +x "$INSTALL_BIN/bwrap" ;;
        podman|uidmap|shadow-utils|passt)
          case "$package" in uidmap|shadow-utils) tool=newuidmap ;; *) tool=$package ;; esac
          printf '#!/bin/sh\\nexit 0\\n' >"$INSTALL_BIN/$tool"
          chmod +x "$INSTALL_BIN/$tool" ;;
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
    INSTALL_CLI: cli ? 'cli.mjs' : 'cli-skipped.mjs',
    NODE_COMPILE_CACHE: shared.compileCache,
    TSUGIMORI_NO_RUNNER: 'yes',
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
    bare,
    dir,
    raw,
    root,
    sha,
    tagged,
    unit,
    calls: () => readFile(log, 'utf8'),
    config: async () =>
      JSON.parse(await readFile(join(root, 'ws/tsugimori.json'), 'utf8')),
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
  assert.deepEqual((await f.config()).exec.kind, ['podman']);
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
    platforms: [
      { id: 'telegram-my-bot', kind: 'telegram', tokenEnv: 'TEST_TOKEN' },
    ],
    agents: [{ id: 'my-agent', kind: 'codex', web: { fetch: false } }],
    exec: { kind: ['local-sandbox'], network: { mode: 'strict' } },
  };
  const configPath = join(f.root, 'ws/tsugimori.json');
  await writeFile(configPath, JSON.stringify(configured));
  const again = f.run([], { TSUGIMORI_SANDBOX: 'podman' });
  assert.equal(again.status, 0, again.stderr);
  assert.doesNotMatch(again.stdout, /setup (platform|agent)/);
  assert.deepEqual(JSON.parse(await readFile(configPath, 'utf8')), configured);
  assert.match(again.stdout, /Sandbox backend: bubblewrap/);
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

  const switched = f.run(['--sandbox', 'podman', '--no-service']);
  assert.equal(switched.status, 0, switched.stderr);
  const { exec } = await f.config();
  assert.deepEqual(exec.kind, ['podman']);
  assert.equal(exec.network.mode, 'strict');
});

test('installer skips the service when requested and prints the manual branch command', async (t) => {
  const f = await fixture(t);
  const result = f.run(['--no-service']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /bootloader\.mjs' --branch release/);
  assert.match(result.stdout, /Service: skipped \(--no-service\)/);
  await assert.rejects(readFile(f.unit), { code: 'ENOENT' });
  assert.doesNotMatch(
    await f.calls(),
    /loginctl|systemctl --user (daemon-reload|enable|restart)/,
  );
});

test('a rerun switches app/repo.git to a different --repo and keeps the origin without one', async (t) => {
  const f = await fixture(t);
  const first = join(f.dir, 'first.git');
  const second = join(f.dir, 'second.git');
  git(f.dir, 'clone', '-q', '--bare', f.bare, first);
  git(f.dir, 'clone', '-q', '--bare', f.bare, second);
  git(first, 'branch', 'old-only', 'release');
  git(first, 'tag', 'old-tag', 'release');
  git(second, 'branch', 'moved', 'release');
  await f.raw('tsugimori/tsugimori', 'release', 'github branch');
  const app = join(f.root, 'app');
  const origin = () =>
    git(app, '--git-dir=repo.git', 'remote', 'get-url', 'origin');
  const refs = () =>
    git(app, '--git-dir=repo.git', 'for-each-ref', '--format=%(refname)');
  const base = ['-s', '--', '--dir', f.root, '--no-service', '--version'];

  const installed = f.run([], {}, [...base, 'release', '--repo', first]);
  assert.equal(installed.status, 0, installed.stderr);
  assert.equal(origin(), first);

  // Without --repo the existing origin stays.
  const kept = f.run([], {}, [...base, 'release']);
  assert.equal(kept.status, 0, kept.stderr);
  assert.equal(origin(), first);
  assert.doesNotMatch(kept.stdout, /Changing the Tsugimori repository/);
  assert.match(refs(), /refs\/remotes\/origin\/old-only/);

  // A --repo that cannot be fetched keeps the old origin.
  const missing = join(f.dir, 'missing.git');
  const failed = f.run([], {}, [...base, 'release', '--repo', missing]);
  assert.notEqual(failed.status, 0, failed.stdout);
  assert.match(
    failed.stderr,
    /Could not fetch .*missing\.git; the repository stays .*first\.git\./,
  );
  assert.equal(origin(), first);

  // A different --repo becomes the origin, and its branches replace the old ones.
  const switched = f.run([], {}, [...base, 'moved', '--repo', second]);
  assert.equal(switched.status, 0, switched.stderr);
  assert.ok(
    switched.stdout.includes(
      `Changing the Tsugimori repository: ${first} -> ${second}\n`,
    ),
    switched.stdout,
  );
  assert.equal(origin(), second);
  assert.match(refs(), /refs\/remotes\/origin\/moved/);
  assert.doesNotMatch(
    refs(),
    /refs\/remotes\/origin\/old-only|refs\/tags\/old-tag/,
  );
  assert.match(switched.stdout, new RegExp('SHA: ' + f.sha));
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

test('without Git, the installer installs Git alone, then batches the rest with the selected version planner', async (t) => {
  const f = await fixture(t, {
    gitMissing: true,
    bubblewrapMissing: true,
    chromiumMissing: true,
  });
  const result = f.run([
    '--browser',
    '--no-onboard',
    '--sandbox',
    'bubblewrap',
  ]);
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
  // Git first, so the planner of the selected sha can be read from the local
  // --repo; that planner then batches every other package.
  assert.deepEqual(calls.match(/^apt-get install .*$|^planner .*$/gm), [
    'apt-get install -y git (noninteractive)',
    'planner release',
    'apt-get install -y bubblewrap libnss3 (noninteractive)',
  ]);
  assert.doesNotMatch(calls, /^curl https:\/\/raw/m);
  assert.match(calls, /chromium shell installed/);
  assert.doesNotMatch(calls, /chromium dependencies installed|telegram getMe/);
  const config = JSON.parse(
    await readFile(join(f.root, 'ws/tsugimori.json'), 'utf8'),
  );
  assert.deepEqual(config.plugins['browser-chromium'], {});
  assert.deepEqual(config.exec.kind, ['local-sandbox']);
  const again = f.run(['--browser', '--no-onboard']);
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /System packages installed: none/);
  assert.equal((await f.calls()).match(/^apt-get install /gm)?.length, 2);
});

test('without ffmpeg, the installer lists it in the plan, installs it with the other packages, and reruns without it', async (t) => {
  const f = await fixture(t, { ffmpegMissing: true, bubblewrapMissing: true });
  const result = f.run([
    '--no-browser',
    '--no-onboard',
    '--sandbox',
    'bubblewrap',
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /System packages: ffmpeg, bubblewrap\n/);
  assert.match(result.stdout, /System packages installed: ffmpeg, bubblewrap/);
  assert.deepEqual((await f.calls()).match(/^apt-get install .*$/gm), [
    'apt-get install -y ffmpeg bubblewrap (noninteractive)',
  ]);
  assert.equal(
    spawnSync('ffmpeg', ['-version'], { env: { PATH: f.bin } }).status,
    0,
  );
  const again = f.run(['--no-browser', '--no-onboard']);
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /System packages: none missing/);
  assert.match(again.stdout, /System packages installed: none/);
  assert.equal((await f.calls()).match(/^apt-get install /gm)?.length, 1);
});

test('installer batches Podman and Chromium packages with dnf on an RPM system', async (t) => {
  const f = await fixture(t, {
    dnf: true,
    gitMissing: true,
    bubblewrapMissing: true,
    podmanMissing: true,
    chromiumMissing: true,
  });
  const result = f.run(['-y', '--no-service']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(
    result.stdout,
    /System packages installed: git, podman, shadow-utils, passt, nss/,
  );
  assert.match(result.stdout, /Subordinate IDs: already present for fixture/);
  assert.match(result.stdout, /Subordinate IDs added: none/);
  assert.deepEqual((await f.calls()).match(/^dnf install .*$/gm), [
    'dnf install -y git ()',
    'dnf install -y podman shadow-utils passt nss ()',
  ]);
  assert.doesNotMatch(await f.calls(), /^usermod /m);
  assert.deepEqual((await f.config()).exec.kind, ['podman']);
});

test('installer validates flags and prints the dry-run plan without changing anything', async (t) => {
  const f = await fixture(t, { gitMissing: true, bubblewrapMissing: true });
  for (const option of ['--dir', '--repo', '--version', '--sandbox']) {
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
  for (const result of [
    f.run(['--sandbox', 'invalid', '--dry-run']),
    f.run(['--dry-run'], { TSUGIMORI_SANDBOX: 'invalid' }),
  ]) {
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Sandbox must be podman or bubblewrap/);
  }
  const result = f.run(
    ['--no-browser', '--sandbox', 'bubblewrap'],
    {
      TSUGIMORI_DIR: f.root,
      TSUGIMORI_REPO: 'fixture-source',
      TSUGIMORI_VERSION: 'refs/tags/v1.0',
      TSUGIMORI_DRY_RUN: 'yes',
      TSUGIMORI_YES: 'true',
      TSUGIMORI_NO_ONBOARD: '1',
      TSUGIMORI_BROWSER: 'yes',
      TSUGIMORI_SANDBOX: 'podman',
      TSUGIMORI_NO_SERVICE: 'yes',
    },
    ['-s', '--'],
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Install plan\n/);
  assert.match(result.stdout, /System packages: git, bubblewrap\n/);
  assert.match(result.stdout, /Sandbox backend: bubblewrap/);
  assert.match(result.stdout, /Subordinate IDs: skipped/);
  assert.match(result.stdout, /Chromium browser: no/);
  assert.match(result.stdout, /refs\/tags\/v1\.0 from fixture-source/);
  assert.match(result.stdout, /User service: skipped/);
  assert.doesNotMatch(result.stdout, /Install summary/);
  assert.equal(await f.calls(), '');
  await assert.rejects(stat(f.root), { code: 'ENOENT' });
  await assert.rejects(stat(f.unit), { code: 'ENOENT' });
});

test('Podman is the unattended Linux default and batches packages and missing subordinate IDs', async (t) => {
  const f = await fixture(t, {
    gitMissing: true,
    podmanMissing: true,
    bubblewrapMissing: true,
    subidsMissing: ['subuid', 'subgid'],
  });
  const args = ['--no-service'];
  const plan = f.run([...args, '--dry-run']);
  assert.equal(plan.status, 0, plan.stderr);
  assert.match(plan.stdout, /System packages: git, podman, uidmap, passt\n/);
  assert.match(plan.stdout, /Sandbox backend: podman/);
  assert.match(
    plan.stdout,
    /Subordinate IDs: missing for fixture, will add: subuid, subgid/,
  );
  assert.match(
    plan.stdout,
    /usermod --add-subuids 100000-165535 --add-subgids 100000-165535 -- fixture/,
  );
  assert.equal(await f.calls(), '');
  await assert.rejects(stat(f.root), { code: 'ENOENT' });

  const result = f.run(args);
  assert.equal(result.status, 0, result.stderr);
  assert.match(
    result.stdout,
    /System packages installed: git, podman, uidmap, passt/,
  );
  assert.match(result.stdout, /Subordinate IDs added: subuid, subgid/);
  const calls = await f.calls();
  assert.deepEqual(calls.match(/^apt-get install .*$/gm), [
    'apt-get install -y git (noninteractive)',
    'apt-get install -y podman uidmap passt (noninteractive)',
  ]);
  assert.deepEqual(calls.match(/^usermod .*$/gm), [
    'usermod --add-subuids 100000-165535 --add-subgids 100000-165535 -- fixture',
  ]);
  // Git comes first, alone, to read the planner of --version from --repo; the
  // planner then batches the other packages and the subordinate IDs. Each
  // step asks for sudo once when the user is not root.
  const sudo = calls.match(/^sudo .*$/gm) ?? [];
  if (process.getuid() === 0) assert.deepEqual(sudo, []);
  else {
    assert.equal(sudo.length, 2, calls);
    assert.match(sudo[0], /apt-get install -y git\b/);
  }
  assert.deepEqual((await f.config()).exec.kind, ['podman']);

  const again = f.run(args);
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /System packages: none missing/);
  assert.match(again.stdout, /System packages installed: none/);
  assert.match(again.stdout, /Subordinate IDs: already present for fixture/);
  assert.match(again.stdout, /Subordinate IDs added: none/);
  assert.doesNotMatch(again.stdout, /Subordinate ID command/);
  assert.equal((await f.calls()).match(/^usermod /gm)?.length, 1);
});

test('the installer can fix one missing subordinate ID without installing packages', async (t) => {
  const f = await fixture(t, { subidsMissing: ['subgid'] });
  const result = f.run(['--no-service']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(
    result.stdout,
    /Subordinate IDs: missing for fixture, will add: subgid/,
  );
  assert.match(result.stdout, /Subordinate IDs added: subgid/);
  const calls = await f.calls();
  assert.doesNotMatch(calls, /^apt-get (update|install)/m);
  assert.deepEqual(calls.match(/^usermod .*$/gm), [
    'usermod --add-subgids 100000-165535 -- fixture',
  ]);
  assert.equal(
    calls.match(/^sudo /gm)?.length ?? 0,
    process.getuid() === 0 ? 0 : 1,
  );
});

test('the non-Linux dry run skips sandbox packages and subordinate IDs', async (t) => {
  const f = await fixture(t, {
    platform: 'Darwin',
    bubblewrapMissing: true,
    podmanMissing: true,
    subidsMissing: ['subuid', 'subgid'],
  });
  const result = f.run(['--dry-run', '--no-service', '--sandbox', 'podman']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /System packages: none missing/);
  assert.match(result.stdout, /Sandbox backend: none/);
  assert.match(result.stdout, /Subordinate IDs: skipped/);
  assert.equal(await f.calls(), '');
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
  // Each run's package planner comes from the selected version of the local
  // --repo, including a commit that was never pushed to GitHub.
  const calls = await f.calls();
  assert.deepEqual(calls.match(/^planner .*$/gm), [
    'planner v1.0',
    'planner release',
  ]);
  assert.doesNotMatch(calls, /^curl https:\/\/raw/m);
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
      ['Sandbox backend [podman/bubblewrap, default podman]', 'bubblewrap'],
      ['Proceed with installation? [y/N]', 'yes'],
      ['Set up Telegram? [y/N]', 'yes'],
      ['Choices: default', 'test'],
      ['Enter the Telegram bot token.', fakeToken],
      ['Enter the Telegram owner’s numeric user ID.', '123456789'],
      ['Choose an agent (1. codex, 2. claude-sdk)', '1'],
      ['Choices: default', 'codex-test'],
    ]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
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
    assert.equal(config.platforms[0].id, 'telegram-test');
    assert.equal(config.owner['telegram-test'], '123456789');
    assert.deepEqual(config.exec.kind, ['local-sandbox']);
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
      ['Sandbox backend [podman/bubblewrap, default podman]', ''],
      ['Proceed with installation? [y/N]', 'no'],
    ]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /Chromium browser: yes/);
    assert.match(result.stdout, /Sandbox backend: podman/);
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
    const f = await fixture(t, { podmanMissing: true });
    const result = await f.terminal([], {}, ['--yes', '--no-browser']);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.doesNotMatch(
      result.stdout,
      /Proceed with installation|Set up Telegram\?|Set up the Chromium browser\?|Sandbox backend \[/,
    );
    assert.match(
      result.stdout,
      /System packages installed: podman, uidmap, passt/,
    );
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
      { TSUGIMORI_NO_ONBOARD: 'yes', TSUGIMORI_SANDBOX: 'bubblewrap' },
      ['--no-browser'],
    );
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.doesNotMatch(result.stdout, /Set up Telegram\?|Choose an agent/);
    assert.match(result.stdout, /Setup wizards: skipped/);
    assert.match(result.stdout, /System packages installed: bubblewrap/);
    await stat(f.unit);
  },
);

test('a runner install builds the app slots and pairs without a workspace or gateway', async (t) => {
  const f = await fixture(t);
  const missing = f.run(['--runner', 'https://hooks.example.com/runner']);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /gateway URL and a pairing code are required/);
  const wrong = f.run(['--runner', 'u', 'c', '--sandbox', 'bubblewrap']);
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, /--sandbox must be podman/);
  const plan = f.run([
    '--runner',
    'https://hooks.example.com/runner',
    'abcdefghijklmnop',
    '--dry-run',
  ]);
  assert.equal(plan.status, 0, plan.stderr);
  assert.match(plan.stdout, /Sandbox backend: podman/);
  assert.match(
    plan.stdout,
    /Runner: https:\/\/hooks\.example\.com\/runner \(data in .*Tsugimori test\/runner\)/,
  );
  assert.doesNotMatch(plan.stdout, /Workspace:|Chromium browser: yes/);
  // The unreachable gateway makes the pairing step fail after the build.
  assert.match(
    f.run(['--dry-run', '--runner-tools', 'svn']).stderr,
    /--runner-tools must be none, gh, glab or gh,glab/,
  );
  const result = f.run([
    '--runner',
    'http://127.0.0.1:9/runner',
    'abcdefghijklmnop',
    '--runner-tools',
    'gh,glab',
  ]);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  const app = join(f.root, 'app');
  assert.equal(await readlink(join(app, 'current')), 'slots/a');
  assert.equal(git(join(app, 'slots', 'a'), 'rev-parse', 'HEAD'), f.sha);
  assert.match(
    await f.calls(),
    /node setup --conditions=production .*app\/current\/packages\/cli\/dist\/index\.js runner connect http:\/\/127\.0\.0\.1:9\/runner abcdefghijklmnop --dir .*Tsugimori test\/runner --tools gh,glab\n/,
  );
  assert.match(
    result.stdout,
    /Remaining steps\n {2}Ask the owner for a new code/,
  );
  assert.doesNotMatch(result.stdout, /abcdefghijklmnop/);
  await assert.rejects(stat(join(f.root, 'ws')), { code: 'ENOENT' });
  await assert.rejects(stat(join(f.root, 'bootloader.mjs')), {
    code: 'ENOENT',
  });
  await assert.rejects(stat(f.unit), { code: 'ENOENT' });
});

test('the installer pairs the gateway-host runner by default and keeps a paired one', async (t) => {
  const f = await fixture(t);
  const plan = f.run(['--dry-run'], { TSUGIMORI_NO_RUNNER: 'no' });
  assert.match(
    plan.stdout,
    /Gateway-host runner: pair with the gateway once its service runs/,
  );
  assert.match(
    f.run(['--dry-run', '--no-runner']).stdout,
    /runner: skipped \(--no-runner\)/,
  );
  const result = f.run([], { TSUGIMORI_NO_RUNNER: 'no' });
  // A runner that cannot start does not fail the gateway install.
  assert.equal(result.status, 0, result.stderr);
  assert.match(
    await f.calls(),
    /node setup --conditions=production .*app\/current\/packages\/cli\/dist\/index\.js runner connect --local .*Tsugimori test\/ws\n/,
  );
  assert.match(result.stderr, /podman: not installed\. Fix: install podman/);
  assert.match(
    result.stdout,
    /Gateway-host runner: not set up \(see the error above\)/,
  );
  assert.match(result.stdout, /add the runner with \/setup add runner/);
  const home = join(f.root, '..');
  await mkdir(join(home, 'tsugimori-runner'), { recursive: true });
  await writeFile(join(home, 'tsugimori-runner', 'runner.json'), '{}');
  // Paired without its unit: the earlier setup stopped, so connect finishes it.
  const unfinished = f.run([], { TSUGIMORI_NO_RUNNER: 'no' });
  assert.equal(unfinished.status, 0, unfinished.stderr);
  assert.doesNotMatch(unfinished.stdout, /Gateway-host runner: kept/);
  const units = join(home, '.config', 'systemd', 'user');
  await mkdir(units, { recursive: true });
  await writeFile(join(units, 'tsugimori-runner.service'), '');
  const again = f.run([], { TSUGIMORI_NO_RUNNER: 'no' });
  assert.equal(again.status, 0, again.stderr);
  assert.match(
    again.stdout,
    /Gateway-host runner: kept \(.*tsugimori-runner\)/,
  );
  assert.equal((await f.calls()).match(/runner connect --local/g)?.length, 2);
});

test('the gateway-host runner receives the runner git identity flags', async (t) => {
  const f = await fixture(t);
  const result = f.run(
    [
      '--runner-git-name',
      'Example Bot',
      '--runner-git-email',
      'bot@example.com',
    ],
    { TSUGIMORI_NO_RUNNER: 'no' },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(
    await f.calls(),
    /node setup --conditions=production .*app\/current\/packages\/cli\/dist\/index\.js runner connect --local .*Tsugimori test\/ws --git-name Example Bot --git-email bot@example\.com\n/,
  );
  const env = await fixture(t);
  const fromEnv = env.run([], {
    TSUGIMORI_NO_RUNNER: 'no',
    TSUGIMORI_RUNNER_GIT_NAME: 'Env Bot',
    TSUGIMORI_RUNNER_GIT_EMAIL: 'env@example.com',
  });
  assert.equal(fromEnv.status, 0, fromEnv.stderr);
  assert.match(
    await env.calls(),
    /runner connect --local .*Tsugimori test\/ws --git-name Env Bot --git-email env@example\.com\n/,
  );
});

// Stops the run at the clone of the official repository, after the planner.
const offline = { GIT_ALLOW_PROTOCOL: 'file' };

test('without --repo the planner comes from GitHub at the selected version, or main without --version', async (t) => {
  const f = await fixture(t, { bubblewrapMissing: true });
  const base = [
    '-s',
    '--',
    '--dir',
    f.root,
    '--no-service',
    '--sandbox',
    'bubblewrap',
  ];
  const rawUrl = (ref) =>
    `curl https://raw.githubusercontent.com/tsugimori/tsugimori/${ref}/packages/core/src/system-setup.ts`;
  await f.raw('tsugimori/tsugimori', 'v1.0', 'github tag');
  await f.raw('tsugimori/tsugimori', 'refs/tags/v1.0', 'github full tag');
  await f.raw('tsugimori/tsugimori', f.sha, 'github sha');
  await f.raw('tsugimori/tsugimori', 'release', 'github branch');
  for (const [ref, label] of [
    ['v1.0', 'github tag'],
    ['refs/tags/v1.0', 'github full tag'],
    [f.sha, 'github sha'],
    ['release', 'github branch'],
  ]) {
    const result = f.run(['--version', ref], offline, base);
    assert.notEqual(result.status, 0, result.stdout);
    assert.match(result.stderr, /transport 'https' not allowed/);
    const calls = await f.calls();
    assert.ok(calls.includes(rawUrl(ref) + '\n'), calls);
    assert.match(calls, new RegExp(`^planner ${label}$`, 'm'));
  }
  const unknown = f.run(['--version', 'missing'], offline, base);
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /planner for version missing/);
  const invalid = f.run(['--version', '../../evil/repo/main'], offline, base);
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /Invalid Git version ref/);

  // Without --version the piped install keeps using the official main.
  await writeFile(join(f.dir, 'commands'), '');
  const latest = f.run([], offline, base);
  assert.notEqual(latest.status, 0, latest.stdout);
  const calls = await f.calls();
  assert.ok(calls.includes(rawUrl('main') + '\n'), calls);
  assert.deepEqual(calls.match(/^planner .*$/gm), ['planner main']);
});

test('an installer run from a checkout uses the checkout planner, even with --version', async (t) => {
  const f = await fixture(t);
  const checkout = join(f.dir, 'checkout');
  await mkdir(join(checkout, 'packages/core/src'), { recursive: true });
  await cp(decodeURIComponent(install.pathname), join(checkout, 'install.sh'));
  await writeFile(join(checkout, plannerPath), await plannerText('checkout'));
  for (const base of [
    [
      join(checkout, 'install.sh'),
      '--dir',
      f.root,
      '--repo',
      f.bare,
      '--version',
      'release',
    ],
    [join(checkout, 'install.sh'), '--dir', f.root, '--repo', f.bare],
  ]) {
    const result = f.run(['--no-service'], {}, base);
    assert.equal(result.status, 0, result.stderr);
  }
  const calls = await f.calls();
  assert.deepEqual(calls.match(/^planner .*$/gm), [
    'planner checkout',
    'planner checkout',
  ]);
  assert.doesNotMatch(calls, /^curl https:\/\/raw/m);
});

test('without Git a GitHub --repo serves the selected version planner directly', async (t) => {
  const f = await fixture(t, { gitMissing: true, bubblewrapMissing: true });
  await f.raw('someone/fork', 'feature/x', 'fork');
  const result = f.run(['--no-service', '--sandbox', 'bubblewrap'], offline, [
    '-s',
    '--',
    '--dir',
    f.root,
    '--repo',
    'https://github.com/someone/fork.git',
    '--version',
    'feature/x',
  ]);
  assert.notEqual(result.status, 0, result.stdout);
  assert.match(result.stderr, /transport 'https' not allowed/);
  const calls = await f.calls();
  assert.ok(
    calls.includes(
      'curl https://raw.githubusercontent.com/someone/fork/feature/x/packages/core/src/system-setup.ts\n',
    ),
    calls,
  );
  // No separate Git install: the fork's planner batches Git with the rest.
  assert.deepEqual(calls.match(/^apt-get install .*$|^planner .*$/gm), [
    'planner fork',
    'apt-get install -y git bubblewrap (noninteractive)',
  ]);
});

test('without Git or a supported package manager a local --repo version fails with the fix', async (t) => {
  const f = await fixture(t, { gitMissing: true });
  await rm(join(f.bin, 'apt-get'));
  const result = f.run(['--no-service']);
  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /Install git first, then use --repo to select a version: reading release from .*origin\.git needs Git\./,
  );
  assert.doesNotMatch(await f.calls(), /^planner /m);
});

test(
  'the Git-only install waits for the accepted plan, which lists Git',
  {
    skip: process.platform !== 'linux',
  },
  async (t) => {
    const f = await fixture(t, {
      gitMissing: true,
      bubblewrapMissing: true,
      cli: false,
    });
    const extra = ['--no-browser', '--sandbox', 'bubblewrap', '--no-service'];
    const declined = await f.terminal(
      [['Proceed with installation? [y/N]', 'no']],
      {},
      extra,
    );
    assert.equal(declined.status, 0, declined.stdout + declined.stderr);
    assert.match(declined.stdout, /System packages: git, bubblewrap/);
    assert.match(declined.stdout, /Installation cancelled/);
    assert.doesNotMatch(await f.calls(), /^apt-get|^sudo/m);

    const accepted = await f.terminal(
      [['Proceed with installation? [y/N]', 'yes']],
      { TSUGIMORI_NO_ONBOARD: 'yes' },
      extra,
    );
    assert.equal(accepted.status, 0, accepted.stdout + accepted.stderr);
    // The empty CLI ran the setup step after the packages.
    assert.deepEqual(
      (await f.calls())
        .match(/^apt-get install .*$|^planner .*$|^node setup .*$/gm)
        .map((line) => line.replace(/ --remaining-file .*$/, '')),
      [
        'apt-get install -y git (noninteractive)',
        'planner release',
        'apt-get install -y bubblewrap (noninteractive)',
        `node setup --conditions=production ${f.root}/app/current/packages/cli/dist/index.js setup ${f.root}/ws --guided --yes`,
      ],
    );
  },
);
