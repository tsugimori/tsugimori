// Checks a change during development: the full type check, lint and format
// check of the changed files, and only the tests that the change can reach
// through the reverse import graph. Run the full `pnpm check` once before
// opening a pull request.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, posix, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const codeFile = /\.(?:[cm]?js|[cm]?ts)$/;
const testFile = /\.test\.(?:[cm]?js|[cm]?ts)$/;
const lintable = /\.(?:[cm]?js|[cm]?ts)$/;
/** Files that no test reads: they never select a test. */
const documentation = /^(?:docs\/.*|[^/]+\.md|LICENSE)$/;
/** Files whose change runs the full suite. */
const fullSuite = [
  /^(?:package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|tsconfig[^/]*\.json|eslint\.config\.js|\.prettierrc[^/]*|\.prettierignore|\.npmrc)$/,
  /^patches\//,
  /^schema\//,
  /^packages\/storage-sqlite\/drizzle\//,
  /^packages\/storage-sqlite\/src\/schema\.ts$/,
];
const groupRoots = /^(?:packages|plugins)\/[^/]+\//;
const ignoredDirs = /(?:^|\/)(?:node_modules|dist|\.nuxt|\.output)\//;

function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (result.status !== 0)
    throw new Error(`git ${args.join(' ')} failed:\n${result.stderr}`);
  return result.stdout;
}

/** Splits `-z` output; paths stay unquoted. */
const entries = (text) => text.split('\0').filter(Boolean);

/**
 * The package or plugin a path belongs to (`packages/core`), `scripts`, or
 * undefined for other paths.
 */
export function groupOf(path) {
  const match = groupRoots.exec(path);
  if (match) return match[0].slice(0, -1);
  if (path.startsWith('scripts/')) return 'scripts';
  return undefined;
}

/** `@tsugimori/core/runner-protocol` → the source file it resolves to. */
function workspacePackages(root, files) {
  const packages = new Map();
  for (const file of files) {
    if (!/^(?:packages|plugins)\/[^/]+\/package\.json$/.test(file)) continue;
    const manifest = JSON.parse(readFileSync(join(root, file), 'utf8'));
    if (manifest.name)
      packages.set(manifest.name, { dir: dirname(file), manifest });
  }
  return packages;
}

function exportTarget(entry) {
  if (typeof entry === 'string') return entry;
  if (entry && typeof entry === 'object')
    return exportTarget(entry.default ?? entry.import ?? entry.node);
  return undefined;
}

const specifierPatterns = [
  /\b(?:import|export)\s[^'"]*?\bfrom\s*['"]([^'"]+)['"]/g,
  /\bimport\s*['"]([^'"]+)['"]/g,
  /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  /\bimport\.meta\.resolve\(\s*['"]([^'"]+)['"]\s*\)/g,
  /\bnew URL\(\s*['"]([^'"]+)['"]\s*,\s*import\.meta\.url\s*\)/g,
];
const dirnameJoin =
  /\b(?:join|resolve)\(\s*import\.meta\.dirname\s*((?:,\s*['"][^'"]*['"]\s*)+)\)/g;

/** The paths a file refers to: imports, `new URL(…, import.meta.url)` and the like. */
export function references(text) {
  const found = [];
  for (const pattern of specifierPatterns)
    for (const match of text.matchAll(pattern)) found.push(match[1]);
  for (const match of text.matchAll(dirnameJoin)) {
    const parts = [...match[1].matchAll(/['"]([^'"]*)['"]/g)].map((m) => m[1]);
    found.push('./' + posix.join(...parts));
  }
  return found;
}

/**
 * The reverse dependency graph of the repository's code files: for each
 * file, the files that refer to it. A reference to a directory, such as the
 * migrations folder, counts for every file in it.
 */
export function reverseGraph(root, files) {
  const known = new Set(files);
  const packages = workspacePackages(root, files);
  const dependents = new Map();
  const directoryDependents = [];
  const add = (target, from) => {
    if (!dependents.has(target)) dependents.set(target, new Set());
    dependents.get(target).add(from);
  };
  const resolvePath = (from, path) => {
    if (known.has(path)) return add(path, from);
    if (path.endsWith('.js') && known.has(path.slice(0, -3) + '.ts'))
      return add(path.slice(0, -3) + '.ts', from);
    const prefix = path.replace(/\/?$/, '/');
    if (files.some((file) => file.startsWith(prefix)))
      directoryDependents.push({ from, prefix });
  };
  for (const file of files) {
    if (!codeFile.test(file)) continue;
    let text;
    try {
      text = readFileSync(join(root, file), 'utf8');
    } catch {
      continue;
    }
    for (const specifier of references(text)) {
      if (specifier.startsWith('.')) {
        resolvePath(
          file,
          posix.normalize(posix.join(posix.dirname(file), specifier)),
        );
        continue;
      }
      const match = /^(@[^/]+\/[^/]+|[^@/][^/]*)(\/.*)?$/.exec(specifier);
      const workspace = match && packages.get(match[1]);
      if (!workspace) continue;
      const target = exportTarget(
        workspace.manifest.exports?.['.' + (match[2] ?? '')],
      );
      if (target) resolvePath(file, posix.join(workspace.dir, target));
    }
  }
  return { dependents, directoryDependents };
}

/**
 * The tests a change needs. `full` when a change needs the whole suite;
 * otherwise `tests` lists the selected test files. `reasons` explains each
 * changed file's choice.
 */
export function selectTests(root, files, changed) {
  const allTests = files.filter((file) => testFile.test(file));
  const reasons = [];
  const selected = new Set();
  const full = (reason) => {
    reasons.push(reason);
    return { full: true, reasons, tests: allTests };
  };
  const addGroup = (group) => {
    for (const file of allTests)
      if (groupOf(file) === group) selected.add(file);
  };
  const graph = reverseGraph(root, files);
  const known = new Set(files);
  for (const path of changed) {
    if (documentation.test(path)) continue;
    if (fullSuite.some((pattern) => pattern.test(path)))
      return full(`${path}: runs the full suite`);
    const group = groupOf(path);
    if (!known.has(path)) {
      if (group === undefined)
        return full(
          `${path}: deleted outside the packages, runs the full suite`,
        );
      reasons.push(`${path}: deleted, runs all tests of ${group}`);
      addGroup(group);
      continue;
    }
    const tests = dependentTests(graph, path);
    for (const test of tests) selected.add(test);
    if (group !== undefined && !codeFile.test(path)) {
      reasons.push(`${path}: not a code file, runs all tests of ${group}`);
      addGroup(group);
    } else if (tests.length > 0) {
      reasons.push(`${path}: ${tests.length} test file(s) reach it`);
    } else if (group !== undefined) {
      // A file that no test imports may still run in one, for example as a
      // spawned script, so its package's tests cover it.
      reasons.push(`${path}: no test imports it, runs all tests of ${group}`);
      addGroup(group);
    } else {
      return full(
        `${path}: outside the packages and no test reads it, runs the full suite`,
      );
    }
  }
  return { full: false, reasons, tests: [...selected].sort() };
}

function dependentTests(graph, path) {
  const seen = new Set([path]);
  const queue = [path];
  for (const { from, prefix } of graph.directoryDependents)
    if (path.startsWith(prefix) && !seen.has(from)) {
      seen.add(from);
      queue.push(from);
    }
  while (queue.length) {
    const next = queue.shift();
    for (const from of graph.dependents.get(next) ?? [])
      if (!seen.has(from)) {
        seen.add(from);
        queue.push(from);
      }
  }
  return [...seen].filter((file) => testFile.test(file)).sort();
}

/** The repository's files: tracked and untracked, without ignored ones. */
function repositoryFiles(root) {
  return entries(
    git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']),
  ).filter((file) => !ignoredDirs.test(file) && existsSync(join(root, file)));
}

/**
 * The files that differ from where `HEAD` leaves `base`, including staged,
 * unstaged and untracked changes.
 */
export function changedFiles(root, base) {
  const start = git(root, ['merge-base', 'HEAD', base]).trim();
  return [
    ...new Set([
      ...entries(
        git(root, ['diff', '-z', '--name-only', '--no-renames', start]),
      ),
      ...entries(
        git(root, ['ls-files', '-z', '--others', '--exclude-standard']),
      ),
    ]),
  ].filter((file) => !ignoredDirs.test(file));
}

function defaultBase(root) {
  for (const ref of ['origin/main', 'main']) {
    const result = spawnSync('git', ['rev-parse', '--verify', '-q', ref], {
      cwd: root,
    });
    if (result.status === 0) return ref;
  }
  throw new Error('No origin/main or main to compare with; pass --base <ref>.');
}

function testConcurrency(root) {
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  return /--test-concurrency=(\d+)/.exec(manifest.scripts?.test ?? '')?.[1];
}

function run(root, program, args) {
  console.log(`\n$ ${[program, ...args].join(' ')}`);
  return new Promise((done) => {
    const child = spawn(program, args, { cwd: root, stdio: 'inherit' });
    child.once('error', (error) => {
      console.error(error);
      done(1);
    });
    child.once('close', (code) => done(code ?? 1));
  });
}

function parseArgs(args) {
  const options = { base: undefined, list: false };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--list') options.list = true;
    else if (args[i] === '--base' && args[i + 1]) options.base = args[++i];
    else
      throw new Error(
        `Unknown argument: ${args[i]}\nUsage: pnpm test:related [--base <ref>] [--list]`,
      );
  }
  return options;
}

async function main() {
  const root = resolve(
    git(process.cwd(), ['rev-parse', '--show-toplevel']).trim(),
  );
  const options = parseArgs(process.argv.slice(2));
  const changed = changedFiles(root, options.base ?? defaultBase(root));
  const files = repositoryFiles(root);
  const selection = selectTests(root, files, changed);
  console.log(
    `Changed files: ${changed.length}\n` +
      selection.reasons.map((line) => `  ${line}`).join('\n') +
      `\nTests: ${selection.full ? 'full suite' : selection.tests.length + ' file(s)'}`,
  );
  if (options.list) {
    for (const test of selection.tests) console.log(test);
    return 0;
  }
  const existing = changed.filter(
    (file) =>
      existsSync(join(root, file)) && statSync(join(root, file)).isFile(),
  );
  const failed = [];
  const step = async (name, program, args) => {
    if ((await run(root, program, args)) !== 0) failed.push(name);
  };
  await step('typecheck', 'corepack', ['pnpm', 'typecheck']);
  const lint = existing.filter((file) => lintable.test(file));
  if (lint.length)
    await step('lint', 'corepack', [
      'pnpm',
      'exec',
      'eslint',
      '--max-warnings=0',
      '--no-warn-ignored',
      '--',
      ...lint,
    ]);
  if (existing.length)
    await step('format', 'corepack', [
      'pnpm',
      'exec',
      'prettier',
      '--check',
      '--ignore-unknown',
      '--',
      ...existing,
    ]);
  if (selection.full) await step('test', 'corepack', ['pnpm', 'test']);
  else if (selection.tests.length) {
    const concurrency = testConcurrency(root);
    await step('test', process.execPath, [
      '--test',
      ...(concurrency ? [`--test-concurrency=${concurrency}`] : []),
      ...selection.tests.map((file) => file.split('/').join(sep)),
    ]);
  }
  console.log(
    failed.length
      ? `\nFailed: ${failed.join(', ')}`
      : '\nPassed. Run the full `corepack pnpm check` once before opening a pull request.',
  );
  return failed.length ? 1 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    process.exitCode = await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 2;
  }
}
