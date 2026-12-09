import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { changedTests, main, parseDiff, scanWaits } from './stress-tests.mjs';

// The temporary repositories must not see the git setup of the environment
// that runs the tests, such as a runner job's GIT_CONFIG_* and hooks.
for (const key of Object.keys(process.env))
  if (key.startsWith('GIT_')) delete process.env[key];
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_CONFIG_GLOBAL = '/dev/null';

// A node --test started by a test must not join the run of the test.
const standalone = { ...process.env };
delete standalone.NODE_TEST_CONTEXT;

const git = (cwd, ...args) => {
  const result = spawnSync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args],
    { cwd, encoding: 'utf8' },
  );
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
};

const repo = async (t, files) => {
  const dir = await mkdtemp(join(tmpdir(), 'stress-tests-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  git(dir, 'init', '-q', '-b', 'main');
  await write(dir, files);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'base');
  return dir;
};

const write = async (dir, files) => {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(dir, path, '..'), { recursive: true });
    await writeFile(join(dir, path), content);
  }
};

const lines = (...rows) => rows.join('\n') + '\n';

test('a template name selects exactly the tests it creates, by an anchored pattern', async (t) => {
  const source = lines(
    "import { test } from 'node:test';",
    "for (const k of ['a', 'b'])",
    '  test(`card ${k} (x) [y]`, () => {});',
    "test('card a (x) [y] too', () => {});",
    "test('other', () => {});",
  );
  const dir = await repo(t, { 'a.test.mjs': source });
  const [selected] = changedTests('a.test.mjs', source, [3]).tests;
  assert.equal(selected.pattern, '^card .* \\(x\\) \\[y\\]$');
  const run = spawnSync(
    process.execPath,
    [
      '--test',
      '--test-reporter=tap',
      `--test-name-pattern=${selected.pattern}`,
      'a.test.mjs',
    ],
    { cwd: dir, encoding: 'utf8', env: standalone },
  );
  const ran = [...run.stdout.matchAll(/^ok \d+ - (.*)$/gm)].map(([, n]) => n);
  assert.deepEqual(ran, ['card a (x) [y]', 'card b (x) [y]']);
});

test('changed lines select their test, helpers select the tests that use them, and hooks select the file', () => {
  const source = lines(
    "import { test, beforeEach } from 'node:test';", // 1
    'const base = () => 1;', // 2
    'const fixture = () => base() + 1;', // 3
    "test('uses fixture', () => {", // 4
    '  fixture();', // 5
    '});', // 6
    "test('plain', () => {", // 7
    '  const x = 1;', // 8
    '});', // 9
    "test('last', () => {});", // 10
    'beforeEach(() => {});', // 11
  );
  const names = (positions) =>
    changedTests('x.test.ts', source, positions).tests.map(({ name }) => name);
  assert.deepEqual(names([8]), ["'plain'"]);
  // A deletion after line 8 lies inside `plain`; one after line 9 in none.
  assert.deepEqual(names([8.5]), ["'plain'"]);
  assert.deepEqual(names([9.5]), []);
  assert.deepEqual(names([2]), ["'uses fixture'"]);
  assert.deepEqual(names([11]), ["'uses fixture'", "'plain'", "'last'"]);
});

test('a name added to an import selects only the tests that use that name', () => {
  const source = lines(
    'import {', // 1
    '  old,', // 2
    '  added,', // 3
    "} from './x.ts';", // 4
    "test('uses old', () => old());", // 5
    "test('uses added', () => added());", // 6
  );
  const names = (positions) =>
    changedTests('x.test.ts', source, positions).tests.map(({ name }) => name);
  assert.deepEqual(names([3, 6]), ["'uses added'"]);
  assert.deepEqual(names([4]), ["'uses old'", "'uses added'"]);
});

test('parseDiff places added lines and deletions on the new side', () => {
  const files = parseDiff(
    lines(
      'diff --git a/p/test/a.ts b/p/test/a.ts',
      '--- a/p/test/a.ts',
      '+++ b/p/test/a.ts',
      '@@ -3,0 +4,2 @@ x',
      '+one',
      '+two',
      '@@ -9 +10,0 @@ y',
      '-gone',
    ),
  );
  const file = files.get('p/test/a.ts');
  assert.deepEqual(file.positions, [4, 5, 10.5]);
  assert.deepEqual(file.added, [
    { line: 4, text: 'one' },
    { line: 5, text: 'two' },
  ]);
});

test('the scan lists fixed sleeps, Date.now deadlines and setImmediate spins unless marked with a reason', async (t) => {
  const content = lines(
    'await new Promise((r) => setTimeout(r, 20));', // 1
    'await sleep(50);', // 2
    'const deadline = Date.now() + 1000;', // 3
    'await new Promise(setImmediate);', // 4
    'await new Promise((r) => setTimeout(r, 20)); // stress-tests-allow: checks that nothing arrives', // 5
    '// stress-tests-allow: checks that nothing arrives', // 6
    'await new Promise((r) => setTimeout(r, 20));', // 7
    'await new Promise((r) => setTimeout(r, 20)); // stress-tests-allow:', // 8
    'await until(() => done);', // 9
  );
  const dir = await repo(t, {});
  await write(dir, { 'p/test/a.test.ts': content, 'p/src/a.ts': content });
  const added = content
    .split('\n')
    .map((text, index) => ({ line: index + 1, text }));
  const files = new Map([
    ['p/test/a.test.ts', { added, positions: [] }],
    ['p/src/a.ts', { added, positions: [] }],
  ]);
  assert.deepEqual(
    scanWaits(dir, files).map(({ kind, line }) => `${line} ${kind}`),
    [
      '1 fixed sleep',
      '2 fixed sleep',
      '3 Date.now deadline',
      '4 setImmediate spin',
      '8 fixed sleep',
    ],
  );
});

test('stress-tests reruns only new and changed tests, counts failures and timeouts, and skips waits that were already there', async (t) => {
  const dir = await repo(t, {
    'p/test/a.test.ts': lines(
      "import { test } from 'node:test';",
      "test('old', async () => {",
      '  await new Promise((r) => setTimeout(r, 1));',
      '});',
    ),
  });
  git(dir, 'checkout', '-q', '-b', 'feature');
  await write(dir, {
    'p/test/a.test.ts': lines(
      "import assert from 'node:assert/strict';",
      "import { test } from 'node:test';",
      "test('old', async () => {",
      '  await new Promise((r) => setTimeout(r, 1));',
      '});',
      "test('passes', () => {});",
      "test('fails', () => assert.fail('no'));",
      "test('hangs', () => new Promise(() => setInterval(() => {}, 1000)));",
    ),
  });
  const output = [];
  const code = await main({
    base: 'main',
    burners: 0,
    copies: 2,
    cwd: dir,
    log: (line) => output.push(line),
    rounds: 1,
    timeoutMs: 1500,
    waitForOthersMs: 0,
  });
  const text = output.join('\n');
  assert.equal(code, 1);
  assert.match(text, /2 +0 +\S+ +p\/test\/a\.test\.ts:6 'passes'/);
  assert.match(text, /2 +2 +\S+ +p\/test\/a\.test\.ts:7 'fails'/);
  assert.match(text, /2 +2 +\S+ +p\/test\/a\.test\.ts:8 'hangs'/);
  assert.match(text, /timed out after 1\.5 s/);
  assert.doesNotMatch(text, /'old'/);
  assert.doesNotMatch(text, /Fixed waits/);
  assert.match(text, /Total: 6 runs, 4 failed, 3 tests\./);
});

test('pnpm check keeps its steps and does not run stress-tests', async () => {
  const { scripts } = JSON.parse(
    await readFile(new URL('../package.json', import.meta.url), 'utf8'),
  );
  assert.equal(
    scripts.check,
    'corepack pnpm typecheck && corepack pnpm lint && corepack pnpm format:check && corepack pnpm test && corepack pnpm build',
  );
  assert.equal(scripts.test, 'node --test --test-concurrency=2');
  assert.equal(scripts['stress-tests'], 'node scripts/stress-tests.mjs');
});

test('the launcher deploy build keeps install, build and check, without stress-tests', async () => {
  const releases = await readFile(
    new URL('../packages/launcher/src/releases.ts', import.meta.url),
    'utf8',
  );
  assert.match(
    releases,
    /\['install', \['pnpm', 'install', '--frozen-lockfile'\]\],\s*\['build', \['pnpm', '-s', 'build'\]\],\s*\['check', \['pnpm', '-s', 'check'\]\],/,
  );
  assert.doesNotMatch(releases, /stress/);
});
