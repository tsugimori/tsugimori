import type { RunnerJobResultMessage } from '@tsugimori/core/runner-protocol';

import { randomInt } from 'node:crypto';
import {
  access,
  appendFile,
  mkdir,
  readFile,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import type { RunnerPaths } from './config.ts';

import { CommandError, run, runChecked, shellQuote } from './backends.ts';

/**
 * GitHub's published SSH host key (docs.github.com, "GitHub's SSH key
 * fingerprints"), pre-seeded so GitHub is never trusted on first use.
 */
export const githubKnownHosts = [
  'github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl',
  '[ssh.github.com]:443 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl',
];

/**
 * Adds GitHub's pinned keys to the runner's persistent `known_hosts` unless
 * present and keeps every key recorded since. Other hosts are recorded on
 * first use (`StrictHostKeyChecking=accept-new` in `gitEnv`).
 */
export async function seedKnownHosts(paths: RunnerPaths) {
  await mkdir(paths.hosts, { recursive: true, mode: 0o700 });
  let current = '';
  try {
    current = await readFile(paths.knownHosts, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    await writeFile(paths.knownHosts, '', { mode: 0o600 });
  }
  const lines = new Set(current.split('\n').map((line) => line.trim()));
  const missing = githubKnownHosts.filter((entry) => !lines.has(entry));
  if (!missing.length) return;
  const separator = current && !current.endsWith('\n') ? '\n' : '';
  await appendFile(
    paths.knownHosts,
    separator + missing.map((entry) => entry + '\n').join(''),
  );
}

const keyIdAlphabet = 'abcdefghijklmnopqrstuvwxyz234567';

/**
 * Creates the work key with `ssh-keygen` unless it exists; returns the public
 * key and whether it was created now. A new key's comment is
 * `tsugimori-runner-<random id>` (8 base32 characters), so keys from
 * different runners can be told apart.
 */
export async function ensureWorkKey(paths: RunnerPaths) {
  await mkdir(paths.ssh, { recursive: true, mode: 0o700 });
  let created = false;
  try {
    await access(paths.key);
  } catch {
    created = true;
    await runChecked('ssh-keygen', [
      '-q',
      '-t',
      'ed25519',
      '-N',
      '',
      '-C',
      `tsugimori-runner-${Array.from({ length: 8 }, () => keyIdAlphabet[randomInt(keyIdAlphabet.length)]).join('')}`,
      '-f',
      paths.key,
    ]);
  }
  const publicKey = (await readFile(`${paths.key}.pub`, 'utf8')).trim();
  return { created, publicKey };
}

/**
 * A job repository for `gitEnv`. `fetchUrl` is what its fetch works with: the
 * repository URL as given or, for an HTTPS URL the runner could not fetch
 * anonymously, its SSH form with the work key (`fetchMirror`).
 */
export interface GitRemote {
  fetchUrl: 'given' | 'ssh';
  repo: string;
}

/**
 * The host of an HTTPS URL that `gitEnv` can rewrite to `git@<host>:`; none
 * for other URLs and for HTTPS URLs with a user, password or port.
 */
function httpsHost(repo: string) {
  let url: URL;
  try {
    url = new URL(repo);
  } catch {
    // An scp-style SSH URL such as git@host:owner/repo is not a WHATWG URL.
    return undefined;
  }
  return url.protocol === 'https:' &&
    !url.username &&
    !url.password &&
    !url.port
    ? url.hostname
    : undefined;
}

/**
 * The `url.<base>.insteadOf` and `pushInsteadOf` rules of `gitEnv`, as key
 * and value pairs. An HTTPS remote is always pushed over SSH as `git@<host>:`
 * so the work key authenticates it, and also fetched that way when its
 * `fetchUrl` is `ssh`. Git applies only one rewrite per URL, so behind a proxy
 * GitHub's HTTPS URLs go straight to `ssh.github.com:443` as well.
 */
function sshRewrites(
  remote: GitRemote | null,
  proxied: boolean,
): [string, string][] {
  const githubOverProxy = 'url.ssh://git@ssh.github.com:443/';
  const rules: [string, string][] = proxied
    ? [[`${githubOverProxy}.insteadOf`, 'git@github.com:']]
    : [];
  const host = remote && httpsHost(remote.repo);
  if (!host) return rules;
  const base =
    proxied && host === 'github.com' ? githubOverProxy : `url.git@${host}:`;
  const rule = remote.fetchUrl === 'ssh' ? 'insteadOf' : 'pushInsteadOf';
  rules.push([`${base}.${rule}`, `https://${host}/`]);
  return rules;
}

/**
 * The git environment that uses the work key for `remote` (null when the
 * command does not reach a remote): the runner process's own git steps and the
 * lead agent, which fetches and pushes itself. An HTTPS remote is pushed over
 * SSH (`sshRewrites`). The first connection to a host records its key in the
 * runner's `known_hosts`, and a later different key fails with ssh's error.
 * Behind a proxy, SSH goes through a CONNECT tunnel, to `ssh.github.com:443`
 * for GitHub. `node` is the Node binary where git runs (inside a container it
 * is `node` on the PATH).
 */
export function gitEnv(
  paths: RunnerPaths,
  {
    connectHelper,
    node = process.execPath,
    proxied,
    remote,
    config = [],
  }: {
    /** More command-line configuration, such as a job's `core.hooksPath`. */
    config?: [string, string][];
    connectHelper: string;
    node?: string;
    proxied: boolean;
    remote: GitRemote | null;
  },
): Record<string, string> {
  const ssh = [
    'ssh',
    '-i',
    shellQuote(paths.key),
    '-o',
    'IdentitiesOnly=yes',
    '-o',
    `UserKnownHostsFile=${shellQuote(paths.knownHosts)}`,
    '-o',
    'StrictHostKeyChecking=accept-new',
    ...(proxied
      ? ['-o', shellQuote(`ProxyCommand=${node} ${connectHelper} %h %p`)]
      : []),
  ].join(' ');
  const rules = [...sshRewrites(remote, proxied), ...config];
  return {
    GIT_SSH_COMMAND: ssh,
    GIT_TERMINAL_PROMPT: '0',
    ...(rules.length > 0 && {
      GIT_CONFIG_COUNT: String(rules.length),
      ...Object.fromEntries(
        rules.flatMap(([key, value], index) => [
          [`GIT_CONFIG_KEY_${index}`, key],
          [`GIT_CONFIG_VALUE_${index}`, value],
        ]),
      ),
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
  /** The environment for a git command that reaches `remote` (null: none). */
  env(remote: GitRemote | null): NodeJS.ProcessEnv;
  paths: RunnerPaths;
}

const gitTimeoutMs = 15 * 60_000;

/**
 * The waits before each retry of a git command that found a `.lock` file of
 * the repository already there, about 6 seconds in all. Another process, such
 * as a lead's own git in a worktree of the mirror, holds such a lock only for
 * a moment. The runner never deletes a lock file.
 */
export const gitLockRetry = { delaysMs: [200, 400, 800, 1600, 3200] };

/** Git's errors for a lock file that another process holds. */
const lockHeld =
  /could not lock config file .*: File exists|Unable to create '[^']*\.lock': File exists/;

/**
 * Runs git and retries it while it fails on a lock held elsewhere
 * (`gitLockRetry`); after the last retry it throws git's own error.
 */
async function runGit(
  args: readonly string[],
  options: Parameters<typeof runChecked>[2],
) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await runChecked('git', args, options);
    } catch (error) {
      const delay = gitLockRetry.delaysMs[attempt];
      if (
        delay === undefined ||
        !(error instanceof CommandError) ||
        !lockHeld.test(error.stderr)
      )
        throw error;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

async function git(ctx: GitContext, cwd: string, args: string[]) {
  return runGit(args, {
    cwd,
    env: ctx.env(null),
    timeoutMs: gitTimeoutMs,
  });
}

/** The tail of each mirror's queue of `withMirror` calls. */
const mirrorQueues = new Map<string, Promise<unknown>>();

/**
 * Runs `work` after every earlier `withMirror` call for the same mirror has
 * settled, so jobs that start together do not change one mirror's
 * configuration or fetch it at once. Different mirrors do not wait for each
 * other. This holds only inside the runner process: a lead's git in a
 * worktree would not take a lock of ours, so its locks are met by retrying
 * (`gitLockRetry`) instead.
 */
async function withMirror<T>(mirror: string, work: () => Promise<T>) {
  const previous = mirrorQueues.get(mirror) ?? Promise.resolve();
  const current = previous.then(() => work());
  const tail = current.catch(() => {});
  mirrorQueues.set(mirror, tail);
  try {
    return await current;
  } finally {
    if (mirrorQueues.get(mirror) === tail) mirrorQueues.delete(mirror);
  }
}

/**
 * Clones or fetches the bare mirror; remote branches land in `origin/*`. An
 * HTTPS remote is fetched anonymously first and, when that fails, over SSH
 * with the work key; `remote.fetchUrl` tells which worked. Throws with both
 * full errors when neither does. Calls for one mirror run one at a time
 * (`withMirror`).
 */
export async function fetchMirror(
  ctx: GitContext,
  repo: string,
): Promise<{ mirror: string; remote: GitRemote }> {
  const mirror = mirrorPath(ctx.paths, repo);
  return withMirror(mirror, () => updateMirror(ctx, repo, mirror));
}

async function updateMirror(
  ctx: GitContext,
  repo: string,
  mirror: string,
): Promise<{ mirror: string; remote: GitRemote }> {
  try {
    await access(join(mirror, 'HEAD'));
  } catch {
    await mkdir(dirname(mirror), { recursive: true });
    await runGit(['init', '-q', '--bare', mirror], { env: ctx.env(null) });
    await git(ctx, mirror, ['remote', 'add', 'origin', repo]);
    await git(ctx, mirror, [
      'config',
      'remote.origin.fetch',
      '+refs/heads/*:refs/remotes/origin/*',
    ]);
  }
  await git(ctx, mirror, ['remote', 'set-url', 'origin', repo]);
  const fetch = async (remote: GitRemote, options: string[] = []) => {
    await runGit([...options, 'fetch', '-q', '--prune', 'origin'], {
      cwd: mirror,
      env: ctx.env(remote),
      timeoutMs: gitTimeoutMs,
    });
    return { mirror, remote };
  };
  if (!httpsHost(repo)) return fetch({ fetchUrl: 'given', repo });
  try {
    // Anonymous: no stored credentials; gitEnv turns terminal prompts off.
    return await fetch({ fetchUrl: 'given', repo }, [
      '-c',
      'credential.helper=',
    ]);
  } catch (https) {
    try {
      return await fetch({ fetchUrl: 'ssh', repo });
    } catch (ssh) {
      throw new Error(
        `Could not fetch ${repo} anonymously over HTTPS or over SSH with the work key`,
        { cause: new AggregateError([https, ssh], 'HTTPS and SSH fetch') },
      );
    }
  }
}

async function refExists(ctx: GitContext, cwd: string, ref: string) {
  const result = await run(
    'git',
    ['rev-parse', '-q', '--verify', `${ref}^{commit}`],
    {
      cwd,
      env: ctx.env(null),
    },
  );
  return result.code === 0 ? result.stdout.trim() : undefined;
}

/**
 * Where a job's own commits start: `from` (the base the lead reported) when
 * that commit exists, else `origin/<base>`.
 */
async function rangeStart(
  ctx: GitContext,
  tree: string,
  base: string,
  from: string | undefined,
) {
  const reported = from ? await refExists(ctx, tree, from) : undefined;
  return reported ?? `refs/remotes/origin/${base}`;
}

/**
 * Where the commits that the job added to its branch start, for its result:
 * `rangeStart`, moved up to where the branch leaves `origin/<base>` when the
 * reported base is an older commit of that line, as when the lead rebased
 * onto a newer base but reported the one it started from. A branch that
 * `origin/<base>` already contains, as after a `direct` push or a merge,
 * keeps the reported base, since there the fork point is the head itself.
 */
async function ownRangeStart(
  ctx: GitContext,
  tree: string,
  base: string,
  from: string | undefined,
) {
  const baseRef = `refs/remotes/origin/${base}`;
  const start = await rangeStart(ctx, tree, base, from);
  if (start === baseRef) return start;
  const env = ctx.env(null);
  const fork = await run('git', ['merge-base', 'HEAD', baseRef], {
    cwd: tree,
    env,
  });
  const forkSha = fork.stdout.trim();
  if (fork.code !== 0 || !forkSha || forkSha === start) return start;
  const head = await refExists(ctx, tree, 'HEAD');
  if (forkSha === head) return start;
  const older = await run(
    'git',
    ['merge-base', '--is-ancestor', start, forkSha],
    { cwd: tree, env },
  );
  return older.code === 0 ? forkSha : start;
}

export function salvageRef(jobId: string) {
  return `refs/tsugimori/salvage/${jobId}`;
}

/**
 * Adds the job's worktree on its branch. A new job branches from
 * `origin/<base>`; a `continue` job starts from the pushed branch, or from
 * the local branch when it was never pushed. A query job (no branch) gets a
 * detached worktree at `origin/<base>`.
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
    branch: null | string;
    continueBranch?: null | string;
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
      ...(branch === null ? ['--detach'] : ['-B', branch]),
      tree,
      start,
    ]);
    await git(ctx, tree, ['branch', '-q', '--unset-upstream']).catch(() => {});
  }
  return { baseSha, tree };
}

const maxCommits = 20;
const maxFiles = 200;

/**
 * Commits, diffstat and head of the job branch (§6.4), counted from `from`
 * (the base commit the lead rebased onto, which it reports) or else from
 * `origin/<base>`. After a `direct` push `origin/<base>` is the head itself,
 * so only the reported commit shows the job's own commits. A reported base
 * older than where the branch leaves `origin/<base>` counts from there
 * instead, so commits of the newer base are left out (`ownRangeStart`).
 */
export async function collectResult(
  ctx: GitContext,
  { base, from, tree }: { base: string; from?: string; tree: string },
): Promise<Pick<RunnerJobResultMessage, 'commits' | 'diffstat' | 'headSha'>> {
  const start = await ownRangeStart(ctx, tree, base, from);
  const range = `${start}..HEAD`;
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
    `${start}...HEAD`,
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

/**
 * The job's own commits from `from` (else `origin/<base>`) to `head` whose
 * `Co-authored-by` trailers do not name `email` (compared without case), and
 * whether each is already on `origin/<base>`, where rewriting it would need
 * a force push. A commit is the job's own when the job's identity committed
 * it (`committer`, compared without case) at or after `since` (Unix
 * seconds): every commit, amend, rebase or cherry-pick in the job sets both.
 * So commits that a stale `from` lets in from a newer base, such as a
 * platform's merge commit or someone else's push, are left out.
 */
export async function commitsWithoutCoAuthor(
  ctx: GitContext,
  {
    base,
    committer,
    email,
    from,
    head,
    since,
    tree,
  }: {
    base: string;
    committer: string;
    email: string;
    from?: string;
    head: string;
    since: number;
    tree: string;
  },
) {
  const start = await rangeStart(ctx, tree, base, from);
  const log = await git(ctx, tree, [
    'log',
    '--format=%H%x09%ce%x09%ct%x09%(trailers:key=Co-authored-by,valueonly,separator=%x20)%x09%s',
    head,
    '--not',
    start,
    '--',
  ]);
  const wanted = `<${email.trim().toLowerCase()}>`;
  const own = committer.trim().toLowerCase();
  const missing = log.stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [sha = '', by = '', time = '', trailers = '', ...subject] =
        line.split('\t');
      return { by, sha, subject: subject.join('\t'), time, trailers };
    })
    .filter(
      (commit) =>
        commit.by.toLowerCase() === own &&
        Number(commit.time) >= since &&
        !commit.trailers.toLowerCase().includes(wanted),
    );
  return Promise.all(
    missing.map(async ({ sha, subject }) => {
      const onBase = await run(
        'git',
        ['merge-base', '--is-ancestor', sha, `refs/remotes/origin/${base}`],
        { cwd: tree, env: ctx.env(null) },
      );
      return { sha, subject, onBase: onBase.code === 0 };
    }),
  );
}

/**
 * Where the remote has `sha`, after fetching the mirror: `ref` when the remote
 * branch `ref` contains it, else `base` when it is the job's own commit
 * (not on `startSha`, the base when the job started) already on the remote
 * `base`, as after a merged pull request whose branch the platform deleted;
 * else null. The lead pushes; this only checks what it reported. A later push
 * by someone else on top of `sha` still counts. Throws with git's full error
 * when the fetch fails.
 */
export async function remoteContains(
  ctx: GitContext,
  {
    base,
    ref,
    repo,
    sha,
    startSha,
  }: {
    base: string;
    ref: string;
    repo: string;
    sha: string;
    startSha: null | string;
  },
): Promise<'base' | 'ref' | null> {
  const { mirror } = await fetchMirror(ctx, repo);
  const isAncestor = async (tip: string) =>
    (
      await run('git', ['merge-base', '--is-ancestor', sha, tip], {
        cwd: mirror,
        env: ctx.env(null),
      })
    ).code === 0;
  const head = await refExists(ctx, mirror, `refs/remotes/origin/${ref}`);
  if (head && (head === sha || (await isAncestor(head)))) return 'ref';
  // Only now, so a branch that has the commit costs no further query.
  if (
    startSha &&
    !(await isAncestor(startSha)) &&
    (await isAncestor(`refs/remotes/origin/${base}`))
  )
    return 'base';
  return null;
}

/** Notes on trees that passed a project's full check (`pnpm check`). */
export const checksRef = 'refs/notes/checks';

/**
 * Pushes the mirror's record of full check passes (`refs/notes/checks`) to
 * `origin`, so a later check of the same tree elsewhere, such as the
 * launcher's build, can reuse it. When the remote has passes this mirror
 * lacks, they are fetched and merged, keeping the lines of both sides
 * (`cat_sort_uniq`), and the push is tried once more. Returns `none` when
 * the mirror has no record, as in a project that does not write one; throws
 * with git's full error when the push fails.
 */
export async function pushCheckNotes(
  ctx: GitContext,
  {
    identity,
    mirror,
    remote,
  }: {
    identity: { email: string; name: string };
    mirror: string;
    remote: GitRemote;
  },
): Promise<'none' | 'pushed'> {
  const exists = await run('git', ['rev-parse', '-q', '--verify', checksRef], {
    cwd: mirror,
    env: ctx.env(null),
  });
  if (exists.code !== 0) return 'none';
  const env = ctx.env(remote);
  const push = () =>
    run('git', ['push', '-q', 'origin', `${checksRef}:${checksRef}`], {
      cwd: mirror,
      env,
      timeoutMs: gitTimeoutMs,
    });
  const first = await push();
  if (first.code === 0) return 'pushed';
  // Its own ref, so parallel jobs on one mirror do not share it.
  const fetched = `${checksRef}-origin-${randomInt(2 ** 47)}`;
  try {
    await runGit(['fetch', '-q', 'origin', `+${checksRef}:${fetched}`], {
      cwd: mirror,
      env,
      timeoutMs: gitTimeoutMs,
    });
    await git(ctx, mirror, [
      '-c',
      `user.name=${identity.name}`,
      '-c',
      `user.email=${identity.email}`,
      'notes',
      `--ref=${checksRef}`,
      'merge',
      '-q',
      '-s',
      'cat_sort_uniq',
      fetched,
    ]);
  } catch (error) {
    throw new Error(`Pushing ${checksRef} failed:\n${first.stderr.trim()}`, {
      cause: error,
    });
  } finally {
    await run('git', ['update-ref', '-d', fetched], {
      cwd: mirror,
      env: ctx.env(null),
    });
  }
  const second = await push();
  if (second.code !== 0)
    throw new Error(`Pushing ${checksRef} failed:\n${second.stderr.trim()}`);
  return 'pushed';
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
    await run('git', ['add', '-A'], {
      cwd: tree,
      env: ctx.env(null),
    });
    const stash = await run('git', ['stash', 'create'], {
      cwd: tree,
      env: ctx.env(null),
    });
    const sha = stash.stdout.trim() || (await refExists(ctx, tree, 'HEAD'));
    if (sha) await git(ctx, tree, ['update-ref', salvageRef(jobId), sha]);
  }
  const common = (
    await git(ctx, tree, ['rev-parse', '--git-common-dir'])
  ).stdout.trim();
  await git(ctx, resolve(tree, common), [
    'worktree',
    'remove',
    '--force',
    tree,
  ]);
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
      { cwd: mirror, env: ctx.env(null) },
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
    { cwd: mirror, env: ctx.env(null), maxBytes: 64 * 1024 * 1024 },
  );
  if (result.code !== 0) throw new CommandError('git diff', result);
  return result.stdout;
}

export { CommandError };
