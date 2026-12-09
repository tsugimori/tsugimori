// Reruns the tests a change adds or edits under CPU load, and lists the
// fixed waits it adds to test files. See CONTRIBUTING.md#stress-tests.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { basename, extname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

/** Defaults of the load: the method that reproduced the #55 failure. */
export const defaults = {
  burners: 4,
  copies: 4,
  rounds: 10,
  timeoutMs: 60_000,
  waitForOthersMs: 10 * 60_000,
};

/** The comment that exempts one line from the fixed-wait scan. */
export const exemptMarker = 'stress-tests-allow:';
const exemptPattern = /(?:\/\/|\/\*)\s*stress-tests-allow:\s*\S/;

const runnerNames = new Set(['describe', 'it', 'suite', 'test']);
const runnerModifiers = new Set(['only', 'skip', 'todo']);
const scriptExtensions = new Set([
  '.cjs',
  '.cts',
  '.js',
  '.mjs',
  '.mts',
  '.ts',
]);

/** Waits that stand in for the event a test should wait for. */
export const waitChecks = [
  {
    kind: 'fixed sleep',
    pattern:
      /\bsetTimeout\s*\((?:[^()]|\([^()]*\))*,\s*[\d_]+(?:\s*\*\s*[\d_]+)?\s*\)|\bsetTimeout\s*\(\s*[\d_]+\s*[,)]|\b(?:delay|sleep|wait)\s*\(\s*[\d_]+/,
  },
  {
    kind: 'Date.now deadline',
    pattern: /\bDate\.now\(\)\s*[-+<>]|[<>]=?\s*Date\.now\(\)/,
  },
  { kind: 'setImmediate spin', pattern: /\bsetImmediate\b/ },
];

const git = (cwd, args) => {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (result.status !== 0)
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr.trim()}`);
  return result.stdout;
};

/** Whether `path` holds tests or test support, by the node --test layout. */
export const isTestPath = (path) =>
  scriptExtensions.has(extname(path)) &&
  (/(^|\/)test\//.test(path) || /\.test\.[cm]?[jt]s$/.test(path));

/** Whether added lines of `path` are scanned for fixed waits. */
export const isScannedPath = (path) =>
  /(^|\/)test\/(.+\/)?[^/]+\.[cm]?ts$/.test(path);

/**
 * Parses `git diff --unified=0` output into, per file, the changed positions
 * on the new side and the added lines. A deletion between lines n and n+1 is
 * position n + 0.5, so it falls inside the code that enclosed it.
 */
export const parseDiff = (diff) => {
  const files = new Map();
  let current;
  let line = 0;
  for (const text of diff.split('\n')) {
    if (text.startsWith('+++ ')) {
      const path = text.slice(4);
      current = undefined;
      if (path === '/dev/null') continue;
      current = { added: [], positions: [] };
      files.set(path.replace(/^b\//, ''), current);
      continue;
    }
    if (!current) continue;
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(text);
    if (hunk) {
      line = Number(hunk[1]);
      if (hunk[2] === '0') current.positions.push(line + 0.5);
      continue;
    }
    if (text.startsWith('+')) {
      current.added.push({ line, text: text.slice(1) });
      current.positions.push(line);
      line += 1;
    }
  }
  return files;
};

/**
 * Collects the changes of the work tree, including uncommitted and untracked
 * files, against the merge base of `base` and HEAD.
 */
export const collectChanges = (cwd, base) => {
  const mergeBase = git(cwd, ['merge-base', base, 'HEAD']).trim();
  const files = parseDiff(
    git(cwd, [
      'diff',
      '--unified=0',
      '--no-color',
      '--no-ext-diff',
      '--find-renames',
      mergeBase,
      '--',
    ]),
  );
  const untracked = git(cwd, ['ls-files', '--others', '--exclude-standard'])
    .split('\n')
    .filter(Boolean);
  for (const path of untracked) {
    const lines = readFileSync(resolve(cwd, path), 'utf8').split('\n');
    files.set(path, {
      added: lines.map((text, index) => ({ line: index + 1, text })),
      positions: lines.map((_, index) => index + 1),
    });
  }
  return { files, mergeBase };
};

const escapeRegExp = (text) => text.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');

/**
 * Turns the name argument of a test call into an anchored
 * `--test-name-pattern`. Each `${}` of a template name matches anything, so
 * every test a template creates runs. Returns undefined for a computed name.
 */
export const namePattern = (node) => {
  if (!node) return undefined;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
    return `^${escapeRegExp(node.text)}$`;
  if (ts.isTemplateExpression(node))
    return `^${escapeRegExp(node.head.text)}${node.templateSpans
      .map((span) => `.*${escapeRegExp(span.literal.text)}`)
      .join('')}$`;
  return undefined;
};

const runnerName = (call) => {
  let callee = call.expression;
  if (
    ts.isPropertyAccessExpression(callee) &&
    runnerModifiers.has(callee.name.text)
  )
    callee = callee.expression;
  return ts.isIdentifier(callee) && runnerNames.has(callee.text)
    ? callee.text
    : undefined;
};

const identifiers = (node, skip = new Set()) => {
  const names = new Set();
  const visit = (child) => {
    if (skip.has(child)) return;
    if (ts.isIdentifier(child)) names.add(child.text);
    if (ts.isPropertyAccessExpression(child)) {
      visit(child.expression);
      return;
    }
    ts.forEachChild(child, visit);
  };
  visit(node);
  return names;
};

const bindingNames = (name, names) => {
  if (ts.isIdentifier(name)) names.add(name.text);
  else
    for (const element of name.elements)
      if (!ts.isOmittedExpression(element)) bindingNames(element.name, names);
};

const declaredNames = (statement) => {
  const names = new Set();
  if (ts.isVariableStatement(statement))
    for (const declaration of statement.declarationList.declarations)
      bindingNames(declaration.name, names);
  else if (ts.isImportDeclaration(statement)) {
    const clause = statement.importClause;
    if (clause?.name) names.add(clause.name.text);
    const bindings = clause?.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings))
      names.add(bindings.name.text);
    if (bindings && ts.isNamedImports(bindings))
      for (const element of bindings.elements) names.add(element.name.text);
  } else if (
    (ts.isFunctionDeclaration(statement) ||
      ts.isClassDeclaration(statement) ||
      ts.isInterfaceDeclaration(statement) ||
      ts.isTypeAliasDeclaration(statement) ||
      ts.isEnumDeclaration(statement)) &&
    statement.name
  )
    names.add(statement.name.text);
  return names;
};

/**
 * Finds the outermost test calls of a test file that the changed positions
 * touch: a change inside a test selects it; a change to a top-level helper,
 * constant or import selects every test that uses it, also through other
 * helpers; any other changed top-level statement, such as a hook, selects
 * every test of the file.
 */
export const changedTests = (path, source, positions) => {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const lineOf = (offset) =>
    file.getLineAndCharacterOfPosition(offset).line + 1;
  const span = (node) => ({
    end: lineOf(node.getEnd()),
    start: lineOf(node.getStart(file)),
  });
  const touched = (node) => {
    const { end, start } = span(node);
    return positions.some((position) => position >= start && position <= end);
  };
  const statements = file.statements.map((statement) => {
    const units = [];
    const visit = (node) => {
      if (ts.isCallExpression(node) && runnerName(node)) {
        units.push(node);
        return;
      }
      ts.forEachChild(node, visit);
    };
    visit(statement);
    const wrapper = identifiers(statement, new Set(units));
    return {
      declared: units.length ? new Set() : declaredNames(statement),
      refs: wrapper,
      statement,
      units: units.map((node) => ({
        node,
        refs: new Set([...identifiers(node), ...wrapper]),
      })),
    };
  });
  // An import that gains a name changes only that name: the tests using
  // the names it already had stay as they were.
  const changedNames = (statement, declared) => {
    const bindings = ts.isImportDeclaration(statement)
      ? [
          statement.importClause?.name,
          statement.importClause?.namedBindings &&
          ts.isNamespaceImport(statement.importClause.namedBindings)
            ? statement.importClause.namedBindings
            : undefined,
          ...(statement.importClause?.namedBindings &&
          ts.isNamedImports(statement.importClause.namedBindings)
            ? statement.importClause.namedBindings.elements
            : []),
        ].filter(Boolean)
      : [];
    const hit = bindings.filter((binding) => touched(binding));
    if (!hit.length || hit.length === bindings.length) return declared;
    return hit.map((binding) =>
      ts.isIdentifier(binding) ? binding.text : binding.name.text,
    );
  };
  const selected = new Set();
  const dirty = new Set();
  let wholeFile = false;
  for (const entry of statements) {
    if (!touched(entry.statement)) continue;
    if (entry.units.length) {
      const inside = entry.units.filter(({ node }) => touched(node));
      // A change outside every test of the statement, such as a loop header,
      // touches all of them.
      const hit = inside.length ? inside : entry.units;
      for (const unit of hit) selected.add(unit);
    } else if (entry.declared.size)
      for (const name of changedNames(entry.statement, entry.declared))
        dirty.add(name);
    else if (!ts.isEmptyStatement(entry.statement)) wholeFile = true;
  }
  for (let grew = true; grew;) {
    grew = false;
    for (const entry of statements)
      if (
        entry.declared.size &&
        ![...entry.declared].every((name) => dirty.has(name)) &&
        [...entry.refs].some(
          (name) => dirty.has(name) && !entry.declared.has(name),
        )
      ) {
        for (const name of entry.declared) dirty.add(name);
        grew = true;
      }
  }
  const tests = [];
  for (const entry of statements)
    for (const unit of entry.units)
      if (
        wholeFile ||
        selected.has(unit) ||
        [...unit.refs].some((name) => dirty.has(name))
      )
        tests.push({
          line: span(unit.node).start,
          name: unit.node.arguments[0]?.getText(file) ?? '(unnamed)',
          pattern: namePattern(unit.node.arguments[0]),
        });
  return { tests, wholeFile };
};

const isExempt = (lines, line) =>
  exemptPattern.test(lines[line - 1] ?? '') ||
  (/^\s*(?:\/\/|\/\*)/.test(lines[line - 2] ?? '') &&
    exemptPattern.test(lines[line - 2] ?? ''));

/**
 * Lists the added lines of test files that wait a fixed time, compute a
 * Date.now deadline or spin on setImmediate. A line is exempt when it or the
 * comment line above it carries `// stress-tests-allow: <reason>`.
 */
export const scanWaits = (cwd, files) => {
  const findings = [];
  for (const [path, { added }] of files) {
    if (!isScannedPath(path) || !added.length) continue;
    const full = resolve(cwd, path);
    const lines = existsSync(full)
      ? readFileSync(full, 'utf8').split('\n')
      : [];
    for (const { line, text } of added) {
      const check = waitChecks.find(({ pattern }) => pattern.test(text));
      if (check && !isExempt(lines, line))
        findings.push({ kind: check.kind, line, path, text: text.trim() });
    }
  }
  return findings;
};

/** Selects the tests to stress from the changed test files. */
export const selectTests = (cwd, files) => {
  const tests = [];
  const unmapped = [];
  for (const [path, { positions }] of files) {
    const full = resolve(cwd, path);
    if (!isTestPath(path) || !positions.length || !existsSync(full)) continue;
    const found = changedTests(path, readFileSync(full, 'utf8'), positions);
    if (!found.tests.length && !/\.test\.[cm]?[jt]s$/.test(path))
      unmapped.push(path);
    for (const test of found.tests) tests.push({ ...test, path });
  }
  return { tests, unmapped };
};

/** Lists the PIDs of running `node --test` processes other than this one. */
export const otherTestRuns = () => {
  const result = spawnSync('ps', ['-A', '-o', 'pid=,args='], {
    encoding: 'utf8',
  });
  if (result.status !== 0) return [];
  return result.stdout
    .split('\n')
    .map((row) => row.trim().split(/\s+/))
    .filter(
      ([pid, command, ...args]) =>
        Number(pid) !== process.pid &&
        command &&
        /^node(\d+)?$/.test(basename(command)) &&
        args.includes('--test'),
    )
    .map(([pid]) => Number(pid));
};

const parseCounts = (output) => {
  const counts = {};
  for (const [, key, value] of output.matchAll(
    /^# (tests|pass|fail|cancelled|skipped|todo) (\d+)$/gm,
  ))
    counts[key] = Number(value);
  return counts;
};

// A run started from inside another test run must not join it.
const testEnv = () => {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return env;
};

/** Runs one copy of a test and reports whether it failed and why. */
export const runOnce = ({ cwd, path, pattern, timeoutMs }, children) =>
  new Promise((done) => {
    const started = Date.now();
    const child = spawn(
      process.execPath,
      ['--test', '--test-reporter=tap', `--test-name-pattern=${pattern}`, path],
      {
        cwd,
        detached: true,
        env: testEnv(),
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    children.add(child.pid);
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));
    let timedOut = false;
    // Stops a hung run: the test's own process group, by its PID.
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child.pid);
    }, timeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      children.delete(child.pid);
      const counts = parseCounts(output);
      const ran =
        (counts.pass ?? 0) + (counts.skipped ?? 0) + (counts.todo ?? 0);
      const reason = timedOut
        ? `timed out after ${timeoutMs / 1000} s`
        : counts.fail
          ? `${counts.fail} failed`
          : counts.cancelled
            ? `${counts.cancelled} cancelled`
            : code !== 0
              ? `exited with code ${code}`
              : ran
                ? undefined
                : 'the name pattern matched no test';
      done({ ms: Date.now() - started, output, reason });
    });
  });

const killGroup = (pid) => {
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // Already gone.
  }
};

/** Runs `rounds` rounds of `copies` parallel copies of one test. */
export const stressTest = async (test, options, children) => {
  const started = Date.now();
  let runs = 0;
  let failure;
  let failed = 0;
  for (let round = 0; round < options.rounds; round += 1) {
    const results = await Promise.all(
      Array.from({ length: options.copies }, () =>
        runOnce({ ...options, ...test }, children),
      ),
    );
    for (const result of results) {
      runs += 1;
      if (!result.reason) continue;
      failed += 1;
      failure ??= result;
    }
  }
  return { failed, failure, ms: Date.now() - started, runs };
};

const startBurners = (count) =>
  Array.from(
    { length: count },
    () =>
      spawn(process.execPath, ['-e', 'for (;;) {}'], { stdio: 'ignore' }).pid,
  );

const stopPids = (pids) => {
  for (const pid of pids)
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Already gone.
    }
};

const waitForOtherRuns = async (limitMs, log) => {
  const started = Date.now();
  let others = otherTestRuns();
  if (!others.length) return;
  log(
    `Waiting for running node --test processes to end (PID ${others.join(', ')}), up to ${limitMs / 60_000} minutes.`,
  );
  while (others.length && Date.now() - started < limitMs) {
    await new Promise((resolveWait) => setTimeout(resolveWait, 5000));
    others = otherTestRuns();
  }
  if (others.length)
    log(
      `node --test is still running (PID ${others.join(', ')}); starting anyway.`,
    );
};

const seconds = (ms) => `${(ms / 1000).toFixed(1)}s`;

const tail = (text, lines) =>
  text.trimEnd().split('\n').slice(-lines).join('\n');

/** Runs the scan and the stress runs, prints the report, returns the exit code. */
export const main = async ({
  base = 'origin/main',
  cwd = process.cwd(),
  log = console.log,
  ...overrides
} = {}) => {
  const options = { ...defaults, ...overrides };
  const { files, mergeBase } = collectChanges(cwd, base);
  const findings = scanWaits(cwd, files);
  const { tests, unmapped } = selectTests(cwd, files);
  const runnable = tests.filter(({ pattern }) => pattern);
  const computed = tests.filter(({ pattern }) => !pattern);
  log(
    `Stress tests: changes since ${base} (merge base ${mergeBase.slice(0, 7)}), ${runnable.length} tests, ${options.rounds} rounds of ${options.copies} parallel copies with ${options.burners} CPU burners.`,
  );
  if (findings.length) {
    log('\nFixed waits added to test files:');
    for (const finding of findings)
      log(
        `  ${finding.path}:${finding.line}  ${finding.kind}  ${finding.text}`,
      );
    log(
      `Wait for the event your step causes instead. Mark a deliberate wait, such as a check that something does not happen, with \`// ${exemptMarker} <reason>\`.`,
    );
  }
  for (const path of unmapped)
    log(
      `\nNote: ${path} changed but holds no tests; stress the tests that use it by hand.`,
    );
  for (const test of computed)
    log(
      `\nNote: ${test.path}:${test.line} has a computed name (${test.name}) that cannot be selected; stress its file by hand.`,
    );
  if (!runnable.length) {
    log('\nNo new or changed tests to stress.');
    return findings.length ? 1 : 0;
  }
  await waitForOtherRuns(options.waitForOthersMs, log);
  const children = new Set();
  const burners = startBurners(options.burners);
  const stop = () => {
    stopPids(burners);
    for (const pid of children) killGroup(pid);
  };
  const onSignal = (signal) => {
    stop();
    process.kill(process.pid, signal);
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  const results = [];
  try {
    log('\n  runs  failed  time     test');
    for (const test of runnable) {
      const result = await stressTest(test, { ...options, cwd }, children);
      results.push({ ...result, test });
      log(
        `  ${String(result.runs).padEnd(4)}  ${String(result.failed).padEnd(6)}  ${seconds(result.ms).padEnd(7)}  ${test.path}:${test.line} ${test.name}`,
      );
    }
  } finally {
    stop();
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
  const failing = results.filter(({ failed }) => failed);
  const runs = results.reduce((sum, { runs }) => sum + runs, 0);
  const failed = results.reduce((sum, { failed }) => sum + failed, 0);
  log(`\nTotal: ${runs} runs, ${failed} failed, ${results.length} tests.`);
  for (const { failure, test } of failing)
    log(
      `\nFirst failure of ${test.path}:${test.line} ${test.name}: ${failure.reason}\n${tail(failure.output, 40)}`,
    );
  return failing.length || findings.length ? 1 : 0;
};

const usage = `Usage: pnpm stress-tests [--base <ref>]

Reruns every test that the work tree adds or changes since the merge base
with <ref> (default origin/main) under CPU load, and lists fixed waits added
to test files. Exits non-zero when a run fails or a wait is found.`;

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const args = process.argv.slice(2).filter((arg) => arg !== '--');
  if (args.includes('--help') || args.includes('-h')) {
    console.log(usage);
    process.exit(0);
  }
  const at = args.indexOf('--base');
  if ((at !== -1 && !args[at + 1]) || args.length !== (at === -1 ? 0 : 2)) {
    console.error(usage);
    process.exit(2);
  }
  process.exitCode = await main({
    base: at === -1 ? undefined : args[at + 1],
    cwd: git(process.cwd(), ['rev-parse', '--show-toplevel']).trim(),
  });
}
