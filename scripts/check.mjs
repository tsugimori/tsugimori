// Runs the full check: type check, lint, format check, tests and build.
// A clean worktree whose tree already passed (a note on the tree in
// `refs/notes/checks`) is not checked again; `--force` checks it anyway.
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const checksRef = 'refs/notes/checks';
export const checkSteps = [
  'typecheck',
  'lint',
  'format:check',
  'test',
  'build',
];
const noteAttempts = 3;
const fallbackIdentity = [
  '-c',
  'user.name=Tsugimori check',
  '-c',
  'user.email=check@tsugimori.invalid',
];

function git(cwd, env, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', env });
  return {
    ok: result.status === 0,
    stdout: (result.stdout ?? '').trim(),
    stderr: (result.stderr ?? result.error?.message ?? '').trim(),
  };
}

/**
 * The tree of `HEAD` when the worktree has no changes, including untracked
 * files, else undefined (also outside a Git checkout).
 */
export function cleanTree(cwd, env = process.env) {
  const status = git(cwd, env, [
    'status',
    '--porcelain',
    '--untracked-files=all',
  ]);
  if (!status.ok || status.stdout) return undefined;
  const tree = git(cwd, env, ['rev-parse', 'HEAD^{tree}']);
  return tree.ok ? tree.stdout : undefined;
}

/** The note that records a full check of `tree`, if any. */
export function passedNote(cwd, tree, env = process.env) {
  const note = git(cwd, env, ['notes', `--ref=${checksRef}`, 'show', tree]);
  return note.ok ? note.stdout : undefined;
}

/** Records a full pass of `tree`; returns git's error when it cannot. */
export function recordPass(cwd, tree, env = process.env, now = new Date()) {
  const commit = git(cwd, env, ['rev-parse', 'HEAD']).stdout;
  const message = `pnpm check passed ${now.toISOString()} at ${commit}`;
  // A host without a Git identity still records the pass.
  const identity = git(cwd, env, ['var', 'GIT_COMMITTER_IDENT']).ok
    ? []
    : fallbackIdentity;
  let error = '';
  // Parallel checks in worktrees of one repository update the same ref.
  for (let attempt = 0; attempt < noteAttempts; attempt++) {
    const result = git(cwd, env, [
      ...identity,
      'notes',
      `--ref=${checksRef}`,
      'add',
      '--force',
      '--message',
      message,
      tree,
    ]);
    if (result.ok) return undefined;
    error = result.stderr;
  }
  return error || 'git notes add failed';
}

function runScript(cwd, script) {
  return new Promise((resolve, reject) => {
    const child = spawn('corepack', ['pnpm', script], {
      cwd,
      stdio: 'inherit',
    });
    child.once('error', reject);
    child.once('close', (code) => resolve(code ?? 1));
  });
}

/**
 * Runs the check steps in order and stops at the first failure. Returns the
 * exit code. A pass is recorded only when the worktree was clean and still
 * has the same tree with no changes afterwards.
 */
export async function check({
  cwd = process.cwd(),
  env = process.env,
  force = false,
  log = console.log,
  warn = console.warn,
  run = runScript,
} = {}) {
  const tree = cleanTree(cwd, env);
  if (tree && !force) {
    const note = passedNote(cwd, tree, env);
    if (note !== undefined) {
      log(
        `This tree (${tree.slice(0, 12)}) already passed the full check: ${note}\n` +
          'Skipping. Run with --force to check it again.',
      );
      return 0;
    }
  }
  for (const step of checkSteps) {
    const code = await run(cwd, step);
    if (code !== 0) return code;
  }
  if (!tree) {
    log('Passed. Not recorded: the worktree has uncommitted changes.');
    return 0;
  }
  if (cleanTree(cwd, env) !== tree) {
    warn('Passed. Not recorded: the worktree changed during the check.');
    return 0;
  }
  const error = recordPass(cwd, tree, env);
  if (error)
    warn(`Passed. Could not record the pass in ${checksRef}:\n${error}`);
  else log(`Passed. Recorded tree ${tree.slice(0, 12)} in ${checksRef}.`);
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const args = process.argv.slice(2);
  const unknown = args.filter((arg) => arg !== '--force');
  if (unknown.length) {
    console.error(
      `Unknown argument: ${unknown.join(' ')}\nUsage: pnpm check [--force]`,
    );
    process.exit(2);
  }
  process.exitCode = await check({ force: args.includes('--force') });
}
