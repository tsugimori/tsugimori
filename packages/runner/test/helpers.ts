import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import { chmod, cp, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import type { DriverDeps } from '../src/driver-claude.ts';

import { createBackend } from '../src/backends.ts';
import { runnerPaths } from '../src/config.ts';
import { gitEnv } from '../src/git.ts';

const fixture = resolve(import.meta.dirname, '..', 'fixtures', 'claude.mjs');

/**
 * Keeps the git environment the tests run in out of the repositories they
 * create. A runner job, for example, sets `GIT_CONFIG_COUNT` with a
 * `core.hooksPath` whose hooks add a Co-authored-by trailer, and the identity
 * and `TSUGIMORI_CO_AUTHOR` those hooks read. The tests and the runner code
 * they drive start git from `process.env`, so it is cleaned once here: every
 * `GIT_*` variable and the hooks' inputs go, and the global and system
 * configuration are not read.
 */
function isolateGit(env: NodeJS.ProcessEnv) {
  for (const name of Object.keys(env)) {
    if (
      name.startsWith('GIT_') ||
      name === 'TSUGIMORI_CO_AUTHOR' ||
      name === 'TSUGIMORI_BASE_REF'
    )
      delete env[name];
  }
  env.GIT_CONFIG_GLOBAL = '/dev/null';
  env.GIT_CONFIG_NOSYSTEM = '1';
}

isolateGit(process.env);

export const identity = {
  GIT_AUTHOR_NAME: 'Runner Test',
  GIT_AUTHOR_EMAIL: 'runner@example.com',
  GIT_COMMITTER_NAME: 'Runner Test',
  GIT_COMMITTER_EMAIL: 'runner@example.com',
};

/** The runner's own git identity in tests (`runner.json` `git`). */
export const frameworkIdentity = {
  name: 'Runner Test',
  email: 'runner@example.com',
};

/** A fictional global git identity of the runner's machine. */
export const hostIdentity = { name: 'Host Person', email: 'host@example.com' };

let originTemplate: Promise<string> | undefined;

/**
 * A bare `origin` with one commit on `main`, built once per test process and
 * copied for each fixture, so every fixture starts from the same commit
 * without running git again. Nothing writes to the template itself.
 */
function originTemplateDir() {
  originTemplate ??= (async () => {
    const root = await mkdtemp(join(tmpdir(), 'tsugimori-runner-template-'));
    process.once('exit', () => rmSync(root, { recursive: true, force: true }));
    const origin = join(root, 'origin.git');
    const seed = join(root, 'seed');
    const env = { ...process.env, ...identity };
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin], {
      env,
    });
    execFileSync('git', ['init', '-q', '-b', 'main', seed], { env });
    await writeFile(join(seed, 'README.md'), '# test\n');
    execFileSync('git', ['add', '.'], { cwd: seed, env });
    execFileSync('git', ['commit', '-q', '-m', 'chore: start'], {
      cwd: seed,
      env,
    });
    execFileSync('git', ['push', '-q', origin, 'main'], { cwd: seed, env });
    return origin;
  })();
  return originTemplate;
}

/**
 * A job ID for a test job that runs a lead: `name` after a random part. The
 * lead's `TMPDIR` is `/tmp/tsugimori-` plus the first 8 characters of the ID,
 * so with the name alone a job would share that directory with the same test
 * in any other process on the host, such as another full suite, and that
 * job's cleanup would delete it while this job's lead writes there.
 */
export const uniqueJobId = (name: string) =>
  `${randomBytes(4).toString('hex')}-${name}`;

/** A bare `origin` with one commit on `main`, a fake `claude` on PATH and runner paths. */
export async function runnerFixture() {
  const root = await mkdtemp(join(tmpdir(), 'tsugimori-runner-test-'));
  const origin = join(root, 'origin.git');
  await cp(await originTemplateDir(), origin, { recursive: true });
  const bin = join(root, 'bin');
  await mkdir(bin);
  await writeFile(
    join(bin, 'claude'),
    `#!/bin/sh\nexec ${process.execPath} ${fixture} "$@"\n`,
  );
  await chmod(join(bin, 'claude'), 0o755);
  if (!process.env.PATH?.startsWith(bin))
    process.env.PATH = `${bin}:${process.env.PATH}`;
  const paths = runnerPaths(join(root, 'runner'));
  await mkdir(paths.jobs, { recursive: true });
  const git = { paths, env: () => ({ ...process.env, ...identity }) };
  return { root, origin, paths, git, repo: `file://${origin}` };
}

export function driverDeps(
  fixture: Awaited<ReturnType<typeof runnerFixture>>,
  events: Parameters<DriverDeps['emit']>[0][],
  extra: Partial<DriverDeps> = {},
): DriverDeps {
  return {
    backend: createBackend('host', {
      config: {} as never,
      paths: fixture.paths,
      codeMount: '',
    }),
    env: identity,
    frameworkIdentity: () => frameworkIdentity,
    git: fixture.git,
    hostIdentity: async () => hostIdentity,
    jobSecrets: () => ({}),
    jobsDir: fixture.paths.jobs,
    // The real environment: a file:// remote gets no URL rewrites, so only
    // the job's own configuration (core.hooksPath) is set.
    leadGitEnv: (remote, config) =>
      gitEnv(fixture.paths, {
        connectHelper: '/nonexistent/connect.js',
        proxied: false,
        remote,
        ...(config && { config }),
      }),
    mcpHelper: '/nonexistent/job-mcp.ts',
    model: null,
    log: () => {},
    emit: async (event) => {
      events.push(event);
    },
    onFinal: () => {},
    ...extra,
  };
}

export async function until(
  check: () => Promise<boolean> | boolean,
  step: () => Promise<void> = async () => {},
  timeoutMs = 20_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await step();
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('Timed out waiting for the condition');
}
