import type { RunnerJobResultMessage } from '@tsugimori/core/runner-protocol';

import { access, mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import type { RunnerPaths } from './config.ts';

import { CommandError, run, runChecked, shellQuote } from './backends.ts';

/**
 * GitHub's published SSH host key (docs.github.com, "GitHub's SSH key
 * fingerprints"); shipped so the first push does not trust on first use.
 */
export const githubKnownHosts = [
  'github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl',
  '[ssh.github.com]:443 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl',
].join('\n');

export async function writeKnownHosts(paths: RunnerPaths) {
  await mkdir(paths.ssh, { recursive: true, mode: 0o700 });
  await writeFile(paths.knownHosts, githubKnownHosts + '\n', { mode: 0o600 });
}

/** Creates the work key with `ssh-keygen` unless it exists; returns the public key. */
export async function ensureWorkKey(paths: RunnerPaths, runnerId: string) {
  await mkdir(paths.ssh, { recursive: true, mode: 0o700 });
  try {
    await access(paths.key);
  } catch {
    await runChecked('ssh-keygen', [
      '-q',
      '-t',
      'ed25519',
      '-N',
      '',
      '-C',
      `tsugimori-runner-${runnerId}`,
      '-f',
      paths.key,
    ]);
  }
  const { readFile } = await import('node:fs/promises');
  return (await readFile(`${paths.key}.pub`, 'utf8')).trim();
}

/**
 * The environment for git commands the runner process runs with the work
 * key. The key never enters the job container. Behind a proxy, SSH goes
 * through a CONNECT tunnel to `ssh.github.com:443`.
 */
export function gitEnv(
  paths: RunnerPaths,
  { connectHelper, proxied }: { connectHelper: string; proxied: boolean },
): NodeJS.ProcessEnv {
  const ssh = [
    'ssh',
    '-i',
    shellQuote(paths.key),
    '-o',
    'IdentitiesOnly=yes',
    '-o',
    `UserKnownHostsFile=${shellQuote(paths.knownHosts)}`,
    '-o',
    'StrictHostKeyChecking=yes',
    ...(proxied
      ? [
          '-o',
          shellQuote(`ProxyCommand=${process.execPath} ${connectHelper} %h %p`),
        ]
      : []),
  ].join(' ');
  return {
    ...process.env,
    GIT_SSH_COMMAND: ssh,
    GIT_TERMINAL_PROMPT: '0',
    ...(proxied && {
      // GitHub serves SSH on ssh.github.com:443 for networks that block 22.
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'url.ssh://git@ssh.github.com:443/.insteadOf',
      GIT_CONFIG_VALUE_0: 'git@github.com:',
    }),
  };
}

/** `work/repos/<host>/<owner>/<repo>.git` for an SSH or HTTPS git URL. */
export function mirrorPath(paths: RunnerPaths, repo: string) {
  const scp = /^[\w.-]+@([\w.-]+):(.+?)(?:\.git)?\/?$/.exec(repo);
  let host: string;
  let path: string;
  if (scp) {
    host = scp[1]!;
    path = scp[2]!;
  } else {
    let url: URL;
    try {
      url = new URL(repo);
    } catch (error) {
      throw new Error(`Not a git URL: ${repo}`, { cause: error });
    }
    host = url.hostname;
    path = url.pathname.replace(/^\/+|\.git$|\/+$/g, '');
  }
  const parts = path.split('/').filter(Boolean);
  if (
    !parts.length ||
    parts.some(
      (part) => part === '..' || part === '.' || !/^[\w.-]+$/.test(part),
    )
  )
    throw new Error(`Not a git URL: ${repo}`);
  return join(paths.repos, host, ...parts) + '.git';
}

export interface GitContext {
  env: NodeJS.ProcessEnv;
  paths: RunnerPaths;
}

async function git(ctx: GitContext, cwd: string, args: string[]) {
  return runChecked('git', args, { cwd, env: ctx.env, timeoutMs: 15 * 60_000 });
}

/** Clones or fetches the bare mirror; remote branches land in `origin/*`. */
export async function fetchMirror(ctx: GitContext, repo: string) {
  const mirror = mirrorPath(ctx.paths, repo);
  try {
    await access(join(mirror, 'HEAD'));
  } catch {
    await mkdir(dirname(mirror), { recursive: true });
    await runChecked('git', ['init', '-q', '--bare', mirror], { env: ctx.env });
    await git(ctx, mirror, ['remote', 'add', 'origin', repo]);
    await git(ctx, mirror, [
      'config',
      'remote.origin.fetch',
      '+refs/heads/*:refs/remotes/origin/*',
    ]);
  }
  await git(ctx, mirror, ['remote', 'set-url', 'origin', repo]);
  await git(ctx, mirror, ['fetch', '-q', '--prune', 'origin']);
  return mirror;
}

async function refExists(ctx: GitContext, cwd: string, ref: string) {
  const result = await run(
    'git',
    ['rev-parse', '-q', '--verify', `${ref}^{commit}`],
    {
      cwd,
      env: ctx.env,
    },
  );
  return result.code === 0 ? result.stdout.trim() : undefined;
}

export function salvageRef(jobId: string) {
  return `refs/tsugimori/salvage/${jobId}`;
}

/**
 * Adds the job's worktree on its branch. A new job branches from
 * `origin/<base>`; a `continue` job starts from the pushed branch, or from
 * the local branch when it was never pushed.
 */
export async function addWorktree(
  ctx: GitContext,
  {
    base,
    branch,
    continueBranch,
    jobId,
    mirror,
  }: {
    base: string;
    branch: string;
    continueBranch?: string;
    jobId: string;
    mirror: string;
  },
) {
  const tree = join(ctx.paths.trees, jobId);
  const baseSha = await refExists(ctx, mirror, `refs/remotes/origin/${base}`);
  if (!baseSha)
    throw new Error(`The base branch ${base} does not exist on origin`);
  let start = `refs/remotes/origin/${base}`;
  if (continueBranch) {
    const remote = await refExists(
      ctx,
      mirror,
      `refs/remotes/origin/${continueBranch}`,
    );
    const local = await refExists(ctx, mirror, `refs/heads/${continueBranch}`);
    if (!remote && !local)
      throw new Error(
        `The branch ${continueBranch} to continue does not exist`,
      );
    start = remote
      ? `refs/remotes/origin/${continueBranch}`
      : `refs/heads/${continueBranch}`;
  }
  try {
    await access(join(tree, '.git'));
  } catch {
    await mkdir(ctx.paths.trees, { recursive: true });
    await git(ctx, mirror, ['worktree', 'prune']);
    await git(ctx, mirror, [
      'worktree',
      'add',
      '-q',
      '-B',
      branch,
      tree,
      start,
    ]);
    await git(ctx, tree, ['branch', '-q', '--unset-upstream']).catch(() => {});
    await mkdir(join(tree, '.tmp'), { recursive: true });
    const exclude = (
      await git(ctx, tree, ['rev-parse', '--git-path', 'info/exclude'])
    ).stdout.trim();
    await mkdir(dirname(join(tree, exclude)), { recursive: true });
    await writeFile(join(tree, exclude), '.tmp/\n', { flag: 'a' });
  }
  return { baseSha, tree };
}

const maxCommits = 20;
const maxFiles = 200;

/** Commits, diffstat and head of the job branch (§6.4). */
export async function collectResult(
  ctx: GitContext,
  { base, tree }: { base: string; tree: string },
): Promise<Pick<RunnerJobResultMessage, 'commits' | 'diffstat' | 'headSha'>> {
  const range = `refs/remotes/origin/${base}..HEAD`;
  const head = (await git(ctx, tree, ['rev-parse', 'HEAD'])).stdout.trim();
  const log = await git(ctx, tree, [
    'log',
    `--max-count=${maxCommits}`,
    '--format=%H %s',
    range,
  ]);
  const commits = log.stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => ({ sha: line.slice(0, 40), subject: line.slice(41) }));
  const numstat = await git(ctx, tree, [
    'diff',
    '--numstat',
    `refs/remotes/origin/${base}...HEAD`,
  ]);
  const perFile = numstat.stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [insertions = '0', deletions = '0', ...path] = line.split('\t');
      return {
        path: path.join('\t'),
        insertions: Number(insertions) || 0,
        deletions: Number(deletions) || 0,
      };
    });
  return {
    headSha: head,
    commits,
    diffstat: {
      files: perFile.length,
      insertions: perFile.reduce((sum, file) => sum + file.insertions, 0),
      deletions: perFile.reduce((sum, file) => sum + file.deletions, 0),
      perFile: perFile.slice(0, maxFiles),
    },
  };
}

/** Pushes the job branch, never the base. Returns whether origin now has HEAD. */
export async function pushBranch(
  ctx: GitContext,
  { base, branch, tree }: { base: string; branch: string; tree: string },
) {
  if (branch === base || branch === 'main' || branch === 'master')
    throw new Error(`Refusing to push the protected branch ${branch}`);
  const head = (await git(ctx, tree, ['rev-parse', 'HEAD'])).stdout.trim();
  const remote = await refExists(ctx, tree, `refs/remotes/origin/${branch}`);
  if (remote === head) return true;
  await git(ctx, tree, [
    'push',
    '-q',
    '--force-with-lease',
    'origin',
    `HEAD:refs/heads/${branch}`,
  ]);
  await git(ctx, tree, ['update-ref', `refs/remotes/origin/${branch}`, head]);
  return true;
}

/** Commits uncommitted changes to the salvage ref, then removes the worktree. */
export async function removeWorktree(
  ctx: GitContext,
  { jobId, salvage, tree }: { jobId: string; salvage: boolean; tree: string },
) {
  try {
    await access(tree);
  } catch {
    return;
  }
  if (salvage) {
    await run('git', ['add', '-A', '--', '.', ':!.tmp'], {
      cwd: tree,
      env: ctx.env,
    });
    const stash = await run('git', ['stash', 'create'], {
      cwd: tree,
      env: ctx.env,
    });
    const sha = stash.stdout.trim() || (await refExists(ctx, tree, 'HEAD'));
    if (sha) await git(ctx, tree, ['update-ref', salvageRef(jobId), sha]);
  }
  const common = (
    await git(ctx, tree, ['rev-parse', '--git-common-dir'])
  ).stdout.trim();
  await git(ctx, join(tree, common), ['worktree', 'remove', '--force', tree]);
}

/** Deletes salvage refs older than `maxAgeMs` in every mirror. */
export async function pruneSalvage(
  ctx: GitContext,
  mirrors: string[],
  maxAgeMs: number,
  now = Date.now(),
) {
  for (const mirror of mirrors) {
    const refs = await run(
      'git',
      [
        'for-each-ref',
        '--format=%(refname) %(committerdate:unix)',
        'refs/tsugimori/salvage/',
      ],
      { cwd: mirror, env: ctx.env },
    );
    for (const line of refs.stdout.split('\n').filter(Boolean)) {
      const [ref, time] = line.split(' ');
      if (ref && now - Number(time) * 1000 > maxAgeMs)
        await git(ctx, mirror, ['update-ref', '-d', ref]);
    }
  }
}

/**
 * The diff of the job branch against its base, for `job.diff`. Reads the
 * mirror, so it still works after the worktree is gone.
 */
export async function branchDiff(
  ctx: GitContext,
  {
    base,
    branch,
    mirror,
    path,
  }: { base: string; branch: string; mirror: string; path?: string },
) {
  const result = await run(
    'git',
    [
      'diff',
      `refs/remotes/origin/${base}...refs/heads/${branch}`,
      ...(path ? ['--', path] : []),
    ],
    { cwd: mirror, env: ctx.env, maxBytes: 64 * 1024 * 1024 },
  );
  if (result.code !== 0) throw new CommandError('git diff', result);
  return result.stdout;
}

/**
 * Prepares the merge check of `job.merge`: a temporary worktree at `sha`
 * rebased onto the fetched `origin/<base>`. Returns undefined with the git
 * output when the rebase conflicts (`not_fast_forward`).
 */
export async function rebaseForMerge(
  ctx: GitContext,
  {
    base,
    jobId,
    mirror,
    sha,
  }: { base: string; jobId: string; mirror: string; sha: string },
) {
  const tree = join(ctx.paths.trees, `merge-${jobId}`);
  await run('git', ['worktree', 'remove', '--force', tree], {
    cwd: mirror,
    env: ctx.env,
  });
  await git(ctx, mirror, ['worktree', 'prune']);
  await git(ctx, mirror, ['worktree', 'add', '-q', '--detach', tree, sha]);
  const rebase = await run('git', ['rebase', `refs/remotes/origin/${base}`], {
    cwd: tree,
    env: ctx.env,
  });
  if (rebase.code !== 0) {
    await run('git', ['rebase', '--abort'], { cwd: tree, env: ctx.env });
    return { conflict: rebase.stdout + rebase.stderr, tree };
  }
  return { conflict: undefined, tree };
}

export async function dropWorktree(
  ctx: GitContext,
  mirror: string,
  tree: string,
) {
  await run('git', ['worktree', 'remove', '--force', tree], {
    cwd: mirror,
    env: ctx.env,
  });
}

export { CommandError };
