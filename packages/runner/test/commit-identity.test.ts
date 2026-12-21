import type {
  CommitIdentity,
  RunnerDispatch,
} from '@tsugimori/core/runner-protocol';

import { coAuthorMissing } from '@tsugimori/core/runner-protocol';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import {
  access,
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import type { DriverDeps } from '../src/driver-claude.ts';

import {
  CommitIdentityError,
  resolveJobIdentity,
  writeJobHooks,
} from '../src/commit-identity.ts';
import { ClaudeJob } from '../src/driver-claude.ts';
import {
  addWorktree,
  commitsWithoutCoAuthor,
  fetchMirror,
} from '../src/git.ts';
import {
  driverDeps,
  frameworkIdentity as framework,
  hostIdentity as host,
  identity,
  runnerFixture,
  uniqueJobId,
  until,
} from './helpers.ts';

type Event = Parameters<DriverDeps['emit']>[0];

const noHost = { name: '', email: '' };
const hostTrailer = 'Co-authored-by: Host Person <host@example.com>';
const frameworkTrailer = 'Co-authored-by: Runner Test <runner@example.com>';

// resolveJobIdentity

test('each commit identity value picks the author and the co-author', () => {
  const resolve = (option: CommitIdentity | null) =>
    resolveJobIdentity({ framework, host, option });
  assert.deepEqual(resolve('framework'), { author: framework });
  assert.deepEqual(resolve('host'), { author: host });
  assert.deepEqual(resolve('framework+host'), {
    author: framework,
    coAuthor: host,
  });
  assert.deepEqual(resolve('host+framework'), {
    author: host,
    coAuthor: framework,
  });
  // A project that sets none uses framework+host.
  assert.deepEqual(resolve(null), { author: framework, coAuthor: host });
});

test('no co-author is added when both identities share an email, whatever its case', () => {
  const same = { name: 'Someone Else', email: ' RUNNER@Example.com ' };
  for (const option of ['framework+host', 'host+framework', null] as const) {
    const identity = resolveJobIdentity({ framework, host: same, option });
    assert.equal(identity.coAuthor, undefined, String(option));
    assert.equal(identity.note, undefined);
  }
  assert.deepEqual(
    resolveJobIdentity({ framework, host: same, option: 'host+framework' })
      .author,
    same,
  );
});

test('an explicit option that needs the host identity fails without one', () => {
  for (const option of ['host', 'framework+host', 'host+framework'] as const) {
    assert.throws(
      () => resolveJobIdentity({ framework, host: noHost, option }),
      (error: Error) => {
        assert.ok(error instanceof CommitIdentityError);
        assert.equal(error.name, 'CommitIdentityError');
        assert.ok(error.message.includes(`commit identity is ${option}`));
        assert.match(error.message, /no global git user\.name and user\.email/);
        assert.match(error.message, /git config --global user\.name/);
        assert.match(error.message, /git config --global user\.email/);
        return true;
      },
    );
  }
  // Only the missing key is named.
  assert.throws(
    () =>
      resolveJobIdentity({
        framework,
        host: { name: 'Host Person', email: '' },
        option: 'host',
      }),
    (error: Error) =>
      /no global git user\.email\./.test(error.message) &&
      !/user\.name and/.test(error.message),
  );
  assert.throws(
    () =>
      resolveJobIdentity({
        framework,
        host: { name: '', email: 'host@example.com' },
        option: 'host',
      }),
    /no global git user\.name\./,
  );
  // framework never needs the host identity.
  assert.deepEqual(
    resolveJobIdentity({ framework, host: noHost, option: 'framework' }),
    { author: framework },
  );
});

test('the default falls back to the framework identity with a note when the host has none', () => {
  const identity = resolveJobIdentity({
    framework,
    host: noHost,
    option: null,
  });
  assert.deepEqual(identity.author, framework);
  assert.equal(identity.coAuthor, undefined);
  assert.match(identity.note ?? '', /Runner Test <runner@example\.com>/);
  assert.match(identity.note ?? '', /without a Co-authored-by trailer/);
  assert.match(identity.note ?? '', /no global git user\.name and user\.email/);
  assert.match(identity.note ?? '', /git config --global user\.name/);
});

// The hooks, in a plain repository with its own hooks.

/** Runs git and returns its trimmed output; fails the test on an error. */
function gitIn(cwd: string, args: string[], env: NodeJS.ProcessEnv) {
  const result = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
  if (result.error) throw result.error;
  assert.equal(
    result.status,
    0,
    `git ${args.join(' ')}: ${result.stderr}${result.stdout}`,
  );
  return result.stdout.trim();
}

const plainEnv: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: framework.name,
  GIT_AUTHOR_EMAIL: framework.email,
  GIT_COMMITTER_NAME: framework.name,
  GIT_COMMITTER_EMAIL: framework.email,
  GIT_EDITOR: 'true',
};

let hookTemplate: Promise<string> | undefined;

/**
 * `origin.git` and `repo` with one pushed commit and the repository's own
 * hooks, built once and copied by each `hookRepo`. git runs the hooks in the
 * repository, so they write to `..`: the directory of each copy.
 */
function hookTemplateDir() {
  hookTemplate ??= (async () => {
    const root = await mkdtemp(join(tmpdir(), 'tsugimori-hooks-template-'));
    process.once('exit', () => rmSync(root, { recursive: true, force: true }));
    const origin = join(root, 'origin.git');
    const repo = join(root, 'repo');
    const git = (args: string[], cwd = repo) => gitIn(cwd, args, plainEnv);
    git(['init', '-q', '--bare', '-b', 'main', origin], root);
    git(['init', '-q', '-b', 'main', repo], root);
    // The repository's own hooks, tracked in .githooks: they log what they get.
    await mkdir(join(repo, '.githooks'));
    await writeFile(
      join(repo, '.githooks', 'commit-msg'),
      `#!/bin/sh\necho ran >> ../commit-msg.log\n[ ! -f ../reject ]\n`,
    );
    await writeFile(
      join(repo, '.githooks', 'pre-push'),
      `#!/bin/sh\necho "$@" > ../pre-push.args\ncat > ../pre-push.stdin\n[ ! -f ../reject-push ]\n`,
    );
    await chmod(join(repo, '.githooks', 'commit-msg'), 0o755);
    await chmod(join(repo, '.githooks', 'pre-push'), 0o755);
    await writeFile(join(repo, 'README.md'), '# test\n');
    git(['add', '.']);
    git(['commit', '-q', '-m', 'chore: start']);
    git(['remote', 'add', 'origin', origin]);
    git(['push', '-q', 'origin', 'main']);
    git(['fetch', '-q', 'origin']);
    git(['config', 'core.hooksPath', '.githooks']);
    return root;
  })();
  return hookTemplate;
}

/** git with the job's environment as the driver sets it, else without it. */
async function hookRepo() {
  const root = await mkdtemp(join(tmpdir(), 'tsugimori-hooks-'));
  const hooks = join(root, 'job-hooks');
  await writeJobHooks(hooks);
  const origin = join(root, 'origin.git');
  const repo = join(root, 'repo');
  const template = await hookTemplateDir();
  await cp(join(template, 'origin.git'), origin, { recursive: true });
  await cp(join(template, 'repo'), repo, { recursive: true });
  gitIn(repo, ['remote', 'set-url', 'origin', origin], plainEnv);
  const jobEnv: NodeJS.ProcessEnv = {
    ...plainEnv,
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'core.hooksPath',
    GIT_CONFIG_VALUE_0: hooks,
    TSUGIMORI_CO_AUTHOR: 'Host Person <host@example.com>',
    TSUGIMORI_BASE_REF: 'refs/remotes/origin/main',
  };
  const run = (
    args: string[],
    {
      env = jobEnv,
      cwd = repo,
    }: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
  ) => {
    const result = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
    if (result.error) throw result.error;
    return result;
  };
  const git = (args: string[], options?: Parameters<typeof run>[1]) =>
    gitIn(options?.cwd ?? repo, args, options?.env ?? jobEnv);
  let files = 0;
  /** Commits a new file with `message`. */
  const commit = async (
    message: string,
    options?: Parameters<typeof run>[1],
  ) => {
    files += 1;
    await writeFile(join(repo, `file-${files}.txt`), `${files}\n`);
    git(['add', `file-${files}.txt`], options);
    git(['commit', '-q', '-m', message], options);
    return git(['rev-parse', 'HEAD']);
  };
  const message = (rev = 'HEAD') => git(['log', '-1', '--format=%B', rev]);
  const hookRuns = () =>
    readFile(join(root, 'commit-msg.log'), 'utf8').then(
      (text) => text.split('\n').filter(Boolean).length,
      () => 0,
    );
  return {
    commit,
    git,
    hookRuns,
    hooks,
    jobEnv,
    message,
    origin,
    plainEnv,
    repo,
    root,
    run,
  };
}

const count = (text: string, line: string) =>
  text.split('\n').filter((each) => each === line).length;

/** Exactly one trailer for the host, as the last line. */
function assertOneTrailer(message: string) {
  assert.equal(count(message, hostTrailer), 1, message);
  assert.equal(
    message
      .split('\n')
      .filter((line) => /^co-authored-by:.*<host@example\.com>/i.test(line))
      .length,
    1,
    message,
  );
  assert.equal(message.split('\n').at(-1), hostTrailer, message);
}

test('the hooks add the trailer once and run the repository’s own hook', async () => {
  const repo = await hookRepo();
  assert.equal(await repo.hookRuns(), 0);
  await repo.commit('feat: one');
  assertOneTrailer(repo.message());
  assert.equal(repo.message().split('\n')[0], 'feat: one');
  assert.equal(await repo.hookRuns(), 1);
  // The repository's hook still decides: a refused commit is not made.
  const head = repo.git(['rev-parse', 'HEAD']);
  await writeFile(join(repo.root, 'reject'), '');
  await writeFile(join(repo.repo, 'refused.txt'), 'no\n');
  repo.git(['add', 'refused.txt']);
  const refused = repo.run(['commit', '-q', '-m', 'feat: refused']);
  assert.notEqual(refused.status, 0);
  assert.equal(repo.git(['rev-parse', 'HEAD']), head);
  assert.equal(await repo.hookRuns(), 2);
});

test('without TSUGIMORI_CO_AUTHOR the hooks only run the repository’s own', async () => {
  const repo = await hookRepo();
  const env = { ...repo.jobEnv, TSUGIMORI_CO_AUTHOR: undefined };
  await repo.commit('feat: plain', { env });
  assert.equal(repo.message(), 'feat: plain');
  assert.equal(await repo.hookRuns(), 1);
});

test('without its own core.hooksPath the repository’s .git/hooks run', async () => {
  const repo = await hookRepo();
  repo.git(['config', '--unset', 'core.hooksPath'], { env: repo.plainEnv });
  const marker = join(repo.root, 'git-dir-hook');
  const hook = join(repo.repo, '.git', 'hooks', 'commit-msg');
  await writeFile(hook, `#!/bin/sh\ntouch '${marker}'\n`);
  await chmod(hook, 0o755);
  await repo.commit('feat: default hooks');
  assertOneTrailer(repo.message());
  await access(marker);
  assert.equal(await repo.hookRuns(), 0);
});

test('other co-authors stay and the co-author’s own lines become one trailer', async () => {
  const repo = await hookRepo();
  await repo.commit(
    [
      'feat: pair work',
      '',
      'Co-authored-by: Other Person <other@example.com>',
      'Co-authored-by: host person <HOST@Example.com>',
      'Co-authored-by: Host Person <host@example.com>',
    ].join('\n'),
  );
  const message = repo.message();
  assertOneTrailer(message);
  assert.equal(
    count(message, 'Co-authored-by: Other Person <other@example.com>'),
    1,
  );
});

test('amend, squash rebase, cherry-pick and merge --squash keep exactly one trailer', async () => {
  const repo = await hookRepo();
  await repo.commit('feat: one');
  // Amend, keeping the message and with a new one that names the co-author.
  repo.git(['commit', '-q', '--amend', '--no-edit']);
  assertOneTrailer(repo.message());
  repo.git([
    'commit',
    '-q',
    '--amend',
    '-m',
    `feat: one again\n\n${hostTrailer}`,
  ]);
  assertOneTrailer(repo.message());
  // An interactive rebase that squashes two commits with a trailer each.
  await repo.commit('feat: two');
  repo.git(['rebase', '-q', '-i', 'HEAD~2'], {
    env: {
      ...repo.jobEnv,
      GIT_SEQUENCE_EDITOR: "sed -i -e '2s/^pick/squash/'",
    },
  });
  assert.equal(
    repo.git(['rev-list', '--count', 'refs/remotes/origin/main..HEAD']),
    '1',
  );
  const squashed = repo.message();
  assertOneTrailer(squashed);
  assert.match(squashed, /feat: one again/);
  assert.match(squashed, /feat: two/);
  // Cherry-picks, of a commit with the trailer and of one without.
  repo.git(['switch', '-q', '-c', 'side', 'refs/remotes/origin/main']);
  const withTrailer = await repo.commit('feat: side one');
  const without = await repo.commit('feat: side two', {
    env: repo.plainEnv,
  });
  assert.equal(repo.message(without), 'feat: side two');
  repo.git(['switch', '-q', 'main']);
  repo.git(['cherry-pick', withTrailer]);
  assertOneTrailer(repo.message());
  repo.git(['cherry-pick', without]);
  assertOneTrailer(repo.message());
  // merge --squash then commit: the squashed messages carry two trailers.
  repo.git(['switch', '-q', '-c', 'squashed', 'refs/remotes/origin/main']);
  repo.git(['merge', '-q', '--squash', 'side']);
  repo.git(['commit', '-q', '--no-edit']);
  const merged = repo.message();
  assertOneTrailer(merged);
  assert.match(merged, /feat: side one/);
});

test('pre-push refuses commits without the trailer and names them', async () => {
  const repo = await hookRepo();
  repo.git(['switch', '-q', '-c', 'feature']);
  const bypass = { ...repo.jobEnv, TSUGIMORI_CO_AUTHOR: undefined };
  const lacking = await repo.commit('feat: no trailer', { env: bypass });
  const good = await repo.commit('feat: with trailer');
  const pushed = repo.run(['push', 'origin', 'feature']);
  assert.notEqual(pushed.status, 0);
  assert.match(
    pushed.stderr,
    /Push stopped: these commits lack the Co-authored-by trailer the runner adds/,
  );
  // The co-author's name and email stay out of the message.
  assert.doesNotMatch(pushed.stderr, /Host Person|host@example\.com/);
  assert.ok(
    pushed.stderr.includes(`${lacking.slice(0, 12)} feat: no trailer`),
    pushed.stderr,
  );
  assert.ok(!pushed.stderr.includes(good.slice(0, 12)), pushed.stderr);
  assert.match(pushed.stderr, /git rebase --exec/);
  assert.equal(repo.git(['ls-remote', repo.origin, 'refs/heads/feature']), '');
  // The repository's own pre-push did not get to run.
  await assert.rejects(access(join(repo.root, 'pre-push.stdin')));
  // The fix the error suggests works, and the repository's hook gets stdin.
  repo.git([
    'rebase',
    '-q',
    '--exec',
    'git commit --amend --no-edit',
    'refs/remotes/origin/main',
  ]);
  const head = repo.git(['rev-parse', 'HEAD']);
  repo.git(['push', '-q', 'origin', 'feature']);
  assert.equal(
    repo.git(['ls-remote', repo.origin, 'refs/heads/feature']).split('\t')[0],
    head,
  );
  assert.equal(
    (await readFile(join(repo.root, 'pre-push.args'), 'utf8')).trim(),
    `origin ${repo.origin}`,
  );
  assert.match(
    await readFile(join(repo.root, 'pre-push.stdin'), 'utf8'),
    new RegExp(`^refs/heads/feature ${head} refs/heads/feature 0{40}\\n$`),
  );
  // Deleting a branch has no commits to check.
  repo.git(['push', '-q', 'origin', ':feature']);
  assert.equal(repo.git(['ls-remote', repo.origin, 'refs/heads/feature']), '');
});

test('pre-push passes commits with the trailer and the repository’s hook can still refuse', async () => {
  const repo = await hookRepo();
  repo.git(['switch', '-q', '-c', 'feature']);
  await repo.commit('feat: one');
  await repo.commit('feat: two');
  await writeFile(join(repo.root, 'reject-push'), '');
  const refused = repo.run(['push', 'origin', 'feature']);
  assert.notEqual(refused.status, 0);
  assert.doesNotMatch(refused.stderr, /Push stopped/);
  assert.match(
    await readFile(join(repo.root, 'pre-push.stdin'), 'utf8'),
    /^refs\/heads\/feature /,
  );
  assert.equal(repo.git(['ls-remote', repo.origin, 'refs/heads/feature']), '');
  // Commits already on the base are not checked: main's start has no trailer.
  repo.git(['switch', '-q', '-c', 'plain', 'refs/remotes/origin/main']);
  await rm(join(repo.root, 'reject-push'));
  repo.git(['push', '-q', 'origin', 'plain']);
});

test('pre-push does not check notes refs, such as recorded check passes', async () => {
  const repo = await hookRepo();
  const tree = repo.git(['rev-parse', 'HEAD^{tree}']);
  repo.git(['notes', '--ref=refs/notes/checks', 'add', '-m', 'passed', tree]);
  repo.git(['push', '-q', 'origin', 'refs/notes/checks:refs/notes/checks']);
  assert.notEqual(
    repo.git(['ls-remote', repo.origin, 'refs/notes/checks']),
    '',
  );
});

/**
 * Someone else's clone of `repo.origin`: commits without the trailer, as a
 * person or CI makes them, pushed straight to the remote.
 */
async function otherClone(repo: Awaited<ReturnType<typeof hookRepo>>) {
  const dir = join(repo.root, 'other');
  gitIn(repo.root, ['clone', '-q', repo.origin, dir], plainEnv);
  let files = 0;
  return {
    git: (args: string[]) => gitIn(dir, args, plainEnv),
    commit: async (message: string) => {
      files += 1;
      await writeFile(join(dir, `other-${files}.txt`), `${files}\n`);
      gitIn(dir, ['add', '.'], plainEnv);
      gitIn(dir, ['commit', '-q', '-m', message], plainEnv);
      return gitIn(dir, ['rev-parse', 'HEAD'], plainEnv);
    },
  };
}

test('pre-push passes a branch whose commits without the trailer are already on the remote', async () => {
  const repo = await hookRepo();
  const other = await otherClone(repo);
  // A release branch with a person's commit and a CI release commit, and a
  // main with another person's commit: none has the trailer.
  other.git(['switch', '-q', '-c', 'release']);
  await other.commit('chore(release): 1.0.0');
  other.git(['push', '-q', 'origin', 'release']);
  other.git(['switch', '-q', 'main']);
  await other.commit('fix: by hand');
  other.git(['push', '-q', 'origin', 'main']);
  other.git(['switch', '-q', 'release']);
  const released = await other.commit('chore(release): 1.0.1');
  other.git(['push', '-q', 'origin', 'release']);

  repo.git(['fetch', '-q', 'origin']);
  repo.git(['switch', '-q', '-c', 'release', 'refs/remotes/origin/release']);
  repo.git(['merge', '-q', '--no-edit', 'refs/remotes/origin/main']);
  await repo.commit('feat: with trailer');
  const pushed = repo.run(['push', 'origin', 'release']);
  assert.equal(pushed.status, 0, pushed.stderr);
  assert.doesNotMatch(pushed.stderr, /Push stopped/);
  assert.equal(
    repo.git(['ls-remote', repo.origin, 'refs/heads/release']).split('\t')[0],
    repo.git(['rev-parse', 'HEAD']),
  );
  // The merge and the new commit were checked; the released commit was not.
  assert.equal(repo.git(['merge-base', '--is-ancestor', released, 'HEAD']), '');
});

test('pre-push still refuses a new commit without the trailer on top of commits the remote has', async () => {
  const repo = await hookRepo();
  const other = await otherClone(repo);
  other.git(['switch', '-q', '-c', 'release']);
  const old = await other.commit('chore(release): 1.0.0');
  other.git(['push', '-q', 'origin', 'release']);

  repo.git(['fetch', '-q', 'origin']);
  repo.git(['switch', '-q', '-c', 'release', 'refs/remotes/origin/release']);
  const bypass = { ...repo.jobEnv, TSUGIMORI_CO_AUTHOR: undefined };
  const lacking = await repo.commit('feat: no trailer', { env: bypass });
  const pushed = repo.run(['push', 'origin', 'release']);
  assert.notEqual(pushed.status, 0);
  assert.match(
    pushed.stderr,
    /Push stopped: these commits lack the Co-authored-by trailer the runner adds:/,
  );
  assert.match(
    pushed.stderr,
    /git rebase --exec 'git commit --amend --no-edit' refs\/remotes\/origin\/main/,
  );
  assert.ok(
    pushed.stderr.includes(`${lacking.slice(0, 12)} feat: no trailer`),
    pushed.stderr,
  );
  assert.ok(!pushed.stderr.includes(old.slice(0, 12)), pushed.stderr);
  assert.equal(
    repo.git(['ls-remote', repo.origin, 'refs/heads/release']).split('\t')[0],
    old,
  );
});

test('pre-push on a branch’s first push checks only commits no remote ref has', async () => {
  const repo = await hookRepo();
  const other = await otherClone(repo);
  other.git(['switch', '-q', '-c', 'develop']);
  const old = await other.commit('feat: on develop');
  other.git(['push', '-q', 'origin', 'develop']);

  repo.git(['fetch', '-q', 'origin']);
  repo.git(['switch', '-q', '-c', 'fresh', 'refs/remotes/origin/develop']);
  await repo.commit('feat: with trailer');
  const passed = repo.run(['push', 'origin', 'fresh']);
  assert.equal(passed.status, 0, passed.stderr);

  repo.git(['switch', '-q', '-c', 'fresher', 'refs/remotes/origin/develop']);
  const bypass = { ...repo.jobEnv, TSUGIMORI_CO_AUTHOR: undefined };
  const lacking = await repo.commit('feat: no trailer', { env: bypass });
  const refused = repo.run(['push', 'origin', 'fresher']);
  assert.notEqual(refused.status, 0);
  assert.ok(
    refused.stderr.includes(`${lacking.slice(0, 12)} feat: no trailer`),
    refused.stderr,
  );
  assert.ok(!refused.stderr.includes(old.slice(0, 12)), refused.stderr);
  assert.equal(repo.git(['ls-remote', repo.origin, 'refs/heads/fresher']), '');
});

test('pre-push passes continuing a remote feature branch with others’ commits', async () => {
  const repo = await hookRepo();
  const other = await otherClone(repo);
  other.git(['switch', '-q', '-c', 'feature']);
  await other.commit('feat: started by someone else');
  await other.commit('feat: more from them');
  other.git(['push', '-q', 'origin', 'feature']);

  repo.git(['fetch', '-q', 'origin']);
  repo.git(['switch', '-q', '-c', 'feature', 'refs/remotes/origin/feature']);
  await repo.commit('feat: continued');
  const pushed = repo.run(['push', 'origin', 'feature']);
  assert.equal(pushed.status, 0, pushed.stderr);
  assert.equal(
    repo.git(['ls-remote', repo.origin, 'refs/heads/feature']).split('\t')[0],
    repo.git(['rev-parse', 'HEAD']),
  );
});

// Through the driver: the fake lead commits and pushes.

function dispatch(
  repo: string,
  jobId: string,
  prompt: string,
  commitIdentity: CommitIdentity | null,
  delivery: RunnerDispatch['delivery'] = 'branch',
): RunnerDispatch {
  return {
    type: 'job.dispatch',
    requestId: `request-${jobId}`,
    jobId,
    label: 'test',
    repo,
    base: 'main',
    branch: `tsugimori/test-${jobId}`,
    prompt,
    agent: { kind: 'claude' },
    timeoutMs: 60_000,
    activeMs: 0,
    isolated: false,
    query: false,
    delivery,
    commitIdentity,
  };
}

/**
 * Runs one job through the driver with the fake lead, under a `uniqueJobId`.
 */
async function runJob(
  name: string,
  prompt: string,
  commitIdentity: CommitIdentity | null,
  {
    delivery = 'branch',
    deps = {},
    query = false,
  }: {
    delivery?: RunnerDispatch['delivery'];
    deps?: Partial<DriverDeps>;
    query?: boolean;
  } = {},
) {
  const jobId = uniqueJobId(name);
  const fixture = await runnerFixture();
  const events: Event[] = [];
  const base = dispatch(fixture.repo, jobId, prompt, commitIdentity, delivery);
  const job = new ClaudeJob(
    driverDeps(fixture, events, deps),
    ClaudeJob.newMeta(
      query ? { ...base, branch: null, query: true, delivery: null } : base,
      0,
    ),
  );
  await job.save();
  await job.start();
  await until(
    () => events.at(-1)?.type === 'job.result',
    () => job.poll(),
  );
  const result = events.at(-1);
  assert.ok(result?.type === 'job.result');
  const hooks = await access(join(job.dir, 'hooks')).then(
    () => true,
    () => false,
  );
  /** Author, committer and Co-authored-by lines of the pushed head. */
  const pushed = () => {
    const [author, committer, ...body] = execFileSync(
      'git',
      [
        'log',
        '-1',
        '--format=%an <%ae>%n%cn <%ce>%n%B',
        `refs/heads/${job.meta.dispatch.branch}`,
      ],
      { cwd: fixture.origin, encoding: 'utf8' },
    )
      .trim()
      .split('\n');
    return {
      author,
      committer,
      trailers: body.filter((line) => /^co-authored-by:/i.test(line)),
    };
  };
  return { events, fixture, hooks, job, pushed, result };
}

const runner = 'Runner Test <runner@example.com>';
const hostLine = 'Host Person <host@example.com>';

test('a job commits as each commit identity value says', async () => {
  const cases: [CommitIdentity, string, string[], boolean][] = [
    ['framework', runner, [], false],
    ['host', hostLine, [], false],
    ['framework+host', runner, [hostTrailer], true],
    ['host+framework', hostLine, [frameworkTrailer], true],
  ];
  for (const [option, author, trailers, hooks] of cases) {
    const job = await runJob(
      `job-identity-${option.replace('+', '-')}`,
      'Add the feature',
      option,
    );
    assert.equal(job.result.status, 'done', option);
    assert.equal(job.result.pushed, true, option);
    assert.equal(job.result.delivery?.error, undefined, option);
    assert.equal(job.result.notes, undefined, option);
    assert.deepEqual(
      job.pushed(),
      { author, committer: author, trailers },
      option,
    );
    assert.equal(job.hooks, hooks, option);
  }
});

test('a job without a project option commits as framework+host', async () => {
  const job = await runJob('job-identity-default', 'Add the feature', null);
  assert.equal(job.result.pushed, true);
  assert.equal(job.result.notes, undefined);
  assert.deepEqual(job.pushed(), {
    author: runner,
    committer: runner,
    trailers: [hostTrailer],
  });
});

test('a host identity with the framework’s email adds no co-author and no hooks', async () => {
  const job = await runJob(
    'job-identity-same',
    'Add the feature',
    'framework+host',
    {
      deps: {
        hostIdentity: async () => ({
          name: 'Other Name',
          email: 'Runner@Example.com',
        }),
      },
    },
  );
  assert.equal(job.result.pushed, true);
  assert.deepEqual(job.pushed(), {
    author: runner,
    committer: runner,
    trailers: [],
  });
  assert.equal(job.hooks, false);
});

test('a push the pre-push hook refuses is reported with the commit lacking the trailer', async () => {
  const job = await runJob(
    'job-identity-bypass',
    'Add the feature BYPASS',
    'framework+host',
  );
  assert.equal(job.result.status, 'done');
  assert.equal(job.result.pushed, false);
  const head = job.result.headSha!;
  const error = job.result.delivery?.error ?? '';
  // The lead's report carries git's error, the runner adds its own check.
  assert.match(error, /Push stopped: these commits lack the Co-authored-by/);
  assert.ok(error.includes(`${head.slice(0, 12)} feat: add the feature`));
  assert.ok(
    error.includes(
      `${coAuthorMissing.branch}: rewrite them with git rebase --exec 'git commit --amend --no-edit' origin/main and push the job branch again.\n- ${head} feat: add the feature`,
    ),
    error,
  );
  assert.ok(!error.includes(coAuthorMissing.base), error);
  assert.doesNotMatch(error, /Host Person|host@example\.com/);
  assert.equal(
    execFileSync(
      'git',
      [
        'ls-remote',
        job.fixture.origin,
        `refs/heads/${job.job.meta.dispatch.branch}`,
      ],
      { encoding: 'utf8' },
    ),
    '',
  );
});

test('a push with --no-verify is noted as lacking the trailer though pushed', async () => {
  const job = await runJob(
    'job-identity-noverify',
    'Add the feature NOVERIFY',
    'framework+host',
  );
  assert.equal(job.result.pushed, true);
  assert.deepEqual(job.pushed().trailers, []);
  const head = job.result.headSha!;
  // Pushed to the job branch only: the lead can still rewrite it.
  assert.equal(
    job.result.delivery?.error,
    `${coAuthorMissing.branch}: rewrite them with git rebase --exec 'git commit --amend --no-edit' origin/main and push the job branch again.\n- ${head} feat: add the feature`,
  );
});

test('a commit without the trailer pushed to the base is reported as on the base', async () => {
  const job = await runJob(
    'job-identity-noverify-direct',
    'Add the feature NOVERIFY',
    'framework+host',
    { delivery: 'direct' },
  );
  assert.equal(job.result.pushed, true);
  const head = job.result.headSha!;
  assert.equal(
    job.result.delivery?.error,
    `${coAuthorMissing.base} main: rewriting them would need a force push of main.\n- ${head} feat: add the feature`,
  );
});

test('a job whose explicit option needs a missing host identity fails at start', async () => {
  const job = await runJob('job-identity-missing', 'Add the feature', 'host', {
    deps: { hostIdentity: async () => noHost },
  });
  assert.deepEqual(
    job.events.map((event) => event.type),
    ['job.result'],
  );
  assert.equal(job.result.status, 'failed');
  assert.equal(job.result.error?.code, 'commit_identity');
  assert.match(job.result.error?.message ?? '', /no global git user\.name/);
  assert.match(job.result.error?.message ?? '', /git config --global/);
  assert.equal(job.result.pushed, false);
});

test('a job without an option and without a host identity commits as the framework with a note', async () => {
  const job = await runJob('job-identity-note', 'Add the feature', null, {
    deps: { hostIdentity: async () => noHost },
  });
  assert.equal(job.result.status, 'done');
  assert.equal(job.result.pushed, true);
  assert.equal(job.result.notes?.length, 1);
  assert.match(job.result.notes![0]!, /without a Co-authored-by trailer/);
  assert.deepEqual(job.pushed(), {
    author: runner,
    committer: runner,
    trailers: [],
  });
  assert.equal(job.hooks, false);
});

test('a query job ignores the commit identity', async () => {
  let asked = 0;
  const job = await runJob('job-identity-query', 'PROGRESS read', 'host', {
    query: true,
    deps: {
      hostIdentity: async () => {
        asked += 1;
        return noHost;
      },
    },
  });
  assert.equal(job.result.status, 'done');
  assert.equal(job.result.notes, undefined);
  assert.equal(job.hooks, false);
  assert.equal(asked, 0);
});

test('the trailer check starts at the reported base when it exists, else at origin/<base>', async () => {
  const fixture = await runnerFixture();
  const { mirror } = await fetchMirror(fixture.git, fixture.repo);
  const { tree } = await addWorktree(fixture.git, {
    base: 'main',
    branch: 'tsugimori/range',
    jobId: 'job-range',
    mirror,
  });
  const commit = (subject: string) => {
    execFileSync('git', ['commit', '-q', '--allow-empty', '-m', subject], {
      cwd: tree,
      env: { ...process.env, ...identity },
    });
    return execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: tree,
      encoding: 'utf8',
    }).trim();
  };
  const first = commit('feat: first');
  const second = commit('feat: second');
  const check = (from?: string) =>
    commitsWithoutCoAuthor(fixture.git, {
      base: 'main',
      committer: identity.GIT_COMMITTER_EMAIL,
      since: 0,
      email: 'host@example.com',
      head: 'HEAD',
      tree,
      ...(from !== undefined && { from }),
    });
  // A reported base that exists: only the commits after it.
  assert.deepEqual(await check(first), [
    { sha: second, subject: 'feat: second', onBase: false },
  ]);
  // One that does not exist (or none): everything not on origin/main.
  const all = [
    { sha: second, subject: 'feat: second', onBase: false },
    { sha: first, subject: 'feat: first', onBase: false },
  ];
  assert.deepEqual(await check('f'.repeat(40)), all);
  assert.deepEqual(await check(), all);
});

test('a stale reported base does not pull in other people’s commits from the new base', async () => {
  const fixture = await runnerFixture();
  const { mirror } = await fetchMirror(fixture.git, fixture.repo);
  const { baseSha: oldBase, tree } = await addWorktree(fixture.git, {
    base: 'main',
    branch: 'tsugimori/stale',
    jobId: 'job-stale',
    mirror,
  });
  // Meanwhile someone pushes a commit to main, and a pull request is merged
  // there with a merge commit; neither has the trailer.
  const other = join(fixture.root, 'other');
  const someone = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Someone Else',
    GIT_AUTHOR_EMAIL: 'someone@example.com',
    GIT_COMMITTER_NAME: 'Someone Else',
    GIT_COMMITTER_EMAIL: 'someone@example.com',
  };
  const inOther = (...args: string[]) =>
    execFileSync('git', args, { cwd: other, env: someone, encoding: 'utf8' });
  execFileSync('git', ['clone', '-q', fixture.origin, other]);
  inOther(
    'commit',
    '-q',
    '--allow-empty',
    '-m',
    'fix: pushed straight to main',
  );
  // An older commit by the same identity as the job, from before it started.
  execFileSync(
    'git',
    ['commit', '-q', '--allow-empty', '-m', 'chore: earlier work'],
    {
      cwd: other,
      env: {
        ...process.env,
        ...identity,
        GIT_COMMITTER_DATE: '2001-01-01T00:00:00Z',
      },
    },
  );
  inOther('checkout', '-q', '-b', 'feature');
  inOther('commit', '-q', '--allow-empty', '-m', 'feat: from a pull request');
  inOther('checkout', '-q', 'main');
  execFileSync(
    'git',
    ['merge', '-q', '--no-ff', '-m', 'Merge pull request #1', 'feature'],
    {
      cwd: other,
      env: {
        ...someone,
        GIT_COMMITTER_NAME: 'GitHub',
        GIT_COMMITTER_EMAIL: 'noreply@example.com',
      },
    },
  );
  inOther('push', '-q', 'origin', 'main');
  // The job commits with the trailer, rebases onto the new main and reports
  // the base it started from.
  await fetchMirror(fixture.git, fixture.repo);
  const job = { ...process.env, ...identity };
  execFileSync(
    'git',
    ['commit', '-q', '--allow-empty', '-m', `feat: own\n\n${hostTrailer}`],
    { cwd: tree, env: job },
  );
  // One of its own commits went around the hook.
  execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'feat: bare'], {
    cwd: tree,
    env: job,
  });
  execFileSync('git', ['rebase', '-q', 'origin/main'], { cwd: tree, env: job });
  const bare = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: tree,
    encoding: 'utf8',
  }).trim();
  // Only the job's own commit without the trailer is listed.
  assert.deepEqual(
    await commitsWithoutCoAuthor(fixture.git, {
      base: 'main',
      committer: identity.GIT_COMMITTER_EMAIL.toUpperCase(),
      email: 'host@example.com',
      from: oldBase,
      head: 'HEAD',
      since: Math.floor(Date.now() / 1000) - 3_600,
      tree,
    }),
    [{ sha: bare, subject: 'feat: bare', onBase: false }],
  );
});
