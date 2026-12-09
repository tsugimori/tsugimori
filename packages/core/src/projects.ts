import type {
  CommitIdentity,
  DeliveryMode,
  ToolContext,
  ToolDefinition,
} from '@tsugimori/plugin-sdk';
import type { ProjectRecord, Store } from '@tsugimori/storage';
import type { Tracer } from '@tsugimori/trace';

import {
  commitIdentities,
  deliveryModes,
  ToolFailure,
} from '@tsugimori/plugin-sdk';
import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, mkdir, rm, stat } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Logger } from './hooks.ts';

import { describeError } from './errors.ts';
import { defaultCommitIdentity } from './runner-protocol.ts';

/** Runs git with arguments and returns its standard output. */
export type GitRunner = (
  args: readonly string[],
  options?: { cwd?: string; timeoutMs?: number },
) => Promise<string>;

const githubHttps = /^https:\/\/github\.com\//iu;
const maxOutput = 64 * 1024 * 1024;

/** Whether an executable is on the PATH. */
async function onPath(command: string) {
  for (const directory of (process.env.PATH ?? '').split(delimiter))
    if (
      directory &&
      (await access(join(directory, command), constants.X_OK).then(
        () => true,
        () => false,
      ))
    )
      return true;
  return false;
}

/**
 * The environment for git. A missing credential or an unknown host key fails
 * instead of waiting for a prompt; an SSH command set by the host is kept.
 */
export function gitEnvironment(env: NodeJS.ProcessEnv = process.env) {
  return {
    ...env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_SSH_COMMAND: `${env.GIT_SSH_COMMAND?.trim() || 'ssh'} -o BatchMode=yes`,
  };
}

/** The git options that make HTTPS GitHub remotes use the gh login. */
export const ghCredentialOptions = [
  '-c',
  'credential.https://github.com.helper=',
  '-c',
  'credential.https://github.com.helper=!gh auth git-credential',
];

/**
 * Runs git in its own process group, so a timeout also stops the helpers it
 * started, such as ssh or a credential helper. HTTPS GitHub remotes use the
 * gh login when gh is installed.
 */
export const runGit: GitRunner = async (
  args,
  { cwd, timeoutMs = 120_000 } = {},
) => {
  const command = args.find((arg) => !arg.startsWith('-')) ?? '';
  const github = args.some((arg) => githubHttps.test(arg));
  const gh = github && (await onPath('gh'));
  return new Promise((resolve, reject) => {
    const child = spawn('git', [...(gh ? ghCredentialOptions : []), ...args], {
      cwd,
      detached: true,
      env: gitEnvironment(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let size = 0;
    let stopped: string | undefined;
    const stop = (reason: string) => {
      stopped ??= reason;
      try {
        if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
      } catch {
        // The group has already exited.
      }
    };
    const timer = setTimeout(() => {
      stop(`timed out after ${String(timeoutMs / 1000)}s`);
    }, timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxOutput) stop('output exceeded 64 MiB');
      else stdout.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(
        new Error(`git ${command} failed: ${error.message}`, { cause: error }),
      );
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (code === 0 && !stopped) {
        resolve(Buffer.concat(stdout).toString('utf8'));
        return;
      }
      const detail =
        Buffer.concat(stderr).toString('utf8').trim() ||
        `exit ${String(code ?? signal)}`;
      const hint =
        github && !gh
          ? '\nIf the repository is private: gh is not installed on the gateway host, so its GitHub login cannot be used. Install gh and run `gh auth login`.'
          : '';
      reject(
        new Error(`git ${command} ${stopped ?? 'failed'}: ${detail}${hint}`, {
          cause: { code, signal },
        }),
      );
    });
  });
};

/**
 * A remote URL without credentials: userinfo is removed from HTTP(S) URLs and
 * a password from other URLs. SSH user names stay, because SSH needs them.
 */
export function withoutCredentials(remote: string) {
  if (!/^[a-z][a-z0-9+.-]*:\/\//iu.test(remote)) return remote;
  let url: URL;
  try {
    url = new URL(remote);
  } catch {
    return remote;
  }
  if (!url.username && !url.password) return remote;
  if (url.protocol === 'https:' || url.protocol === 'http:') url.username = '';
  url.password = '';
  return url.toString();
}

const namePattern = /^[a-z0-9][a-z0-9._-]{0,62}$/u;
const branchPattern = /^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]{1,200}$/u;
// HTTPS without inline credentials (private repositories use the host's git
// login), SSH, scp-like SSH, and local repositories.
const remotePatterns = [
  /^https:\/\/[^\s/@]+(?::\d+)?\/\S+$/u,
  /^ssh:\/\/\S+$/u,
  /^[\w.-]+@[\w.-]+:[^\s-]\S*$/u,
  /^file:\/\/\/\S+$/u,
  /^\/\S+$/u,
];
const shaPattern = /^[0-9a-f]{40,64}$/u;
const trailerPattern = /^Ticket:[ \t]*(.+)$/gimu;

export const ticketProjectsMigration = 'ticket-projects';

/** The ticket numbers named by `Ticket: #N` trailers in a commit message. */
export function ticketTrailers(message: string) {
  const ids = new Set<number>();
  for (const [, value] of message.matchAll(trailerPattern))
    for (const [, id] of value!.matchAll(/#([1-9]\d*)/gu)) ids.add(Number(id));
  return [...ids];
}

/** The repository name of a remote URL, such as `tsugimori` for `git@github.com:a/tsugimori.git`. */
export function repositoryName(remote: string) {
  const name = /([^/:\\]+?)(?:\.git)?\/?$/u.exec(remote.trim())?.[1];
  return name?.toLowerCase();
}

/**
 * A remote URL as compared between projects and jobs: only the host and path
 * count, so `https://host/path`, `ssh://user@host:port/path` and
 * `user@host:path` name the same repository. Credentials, a trailing `/` or
 * `.git` are ignored, the host is compared case-insensitively, and local paths
 * are compared as they are.
 */
function remoteKey(remote: string) {
  const value = withoutCredentials(remote.trim())
    .replace(/\/+$/u, '')
    .replace(/\.git$/u, '');
  const address =
    /^(?:https|ssh):\/\/(?:[^@/]*@)?([^/:@]+)(?::\d+)?\/(.+)$/iu.exec(value) ??
    /^[\w.-]+@([\w.-]+):(?!\/)(.+)$/u.exec(value);
  return address ? `${address[1]!.toLowerCase()}/${address[2]!}` : value;
}

/** Whether two remote URLs name the same repository. */
export function sameRemote(a: string, b: string) {
  return remoteKey(a) === remoteKey(b);
}

/** The registered project whose remote is `repo`, if any. */
export function projectForRemote(
  projects: readonly ProjectRecord[],
  repo: string,
) {
  const key = remoteKey(repo);
  return projects.find((project) => remoteKey(project.remoteUrl) === key);
}

/** The delivery mode used when neither the job nor its project names one. */
export const defaultDelivery: DeliveryMode = 'pr';

/**
 * A change job's delivery mode: the mode named for this requirement, else
 * the mode of the job it continues, else the project's default, else `pr`.
 */
export function resolveDelivery({
  continued,
  project,
  requested,
}: {
  continued?: DeliveryMode | null;
  project?: Pick<ProjectRecord, 'delivery'>;
  requested?: DeliveryMode;
}): DeliveryMode {
  return requested ?? continued ?? project?.delivery ?? defaultDelivery;
}

/** The agent guidance files of a project repository, in the order they are read. */
export const agentGuidanceFiles = ['AGENTS.md', 'CLAUDE.md'] as const;

export interface ProjectDependencies {
  /** Directory for fetched copies of project repositories. */
  cacheDirectory: string;
  git: GitRunner;
  log: Logger;
  now(): number;
  /** A directory inside the gateway's own source checkout. */
  sourceDirectory?: string;
  store: Store;
  trace: Tracer;
}

/** A commit on a project's branch that names tickets in `Ticket: #N` trailers. */
export interface TicketCommit {
  /** Commit time in milliseconds. */
  at: number;
  sha: string;
  tickets: number[];
}

/**
 * The project registry and the lazy check that finds merged ticket commits.
 * A check runs only when tickets are listed or a ticket is opened: it asks the
 * remote for the branch head, and fetches and reads only the new commits when
 * the head moved.
 */
export class Projects {
  readonly #deps: ProjectDependencies;
  /** Checks in progress, shared by callers that view the same project. */
  readonly #checks = new Map<string, Promise<TicketCommit[]>>();

  constructor(deps: ProjectDependencies) {
    this.#deps = deps;
  }

  list() {
    return this.#deps.store.listProjects();
  }

  get(name: string) {
    return this.#deps.store.getProject(name);
  }

  /** Returns the registered project, or fails with the registered names. */
  require(name: string) {
    const project = this.get(name.trim());
    if (project) return project;
    const names = this.list().map((entry) => entry.name);
    throw new ToolFailure(
      `Project "${name}" is not registered. ${
        names.length
          ? `Registered projects: ${names.join(', ')}.`
          : 'No project is registered yet.'
      } The owner registers one with project.add.`,
    );
  }

  async #head(remote: string, branch: string) {
    const output = await this.#deps.git(
      ['ls-remote', '--', remote, `refs/heads/${branch}`],
      { timeoutMs: 30_000 },
    );
    const sha = output.split('\t', 1)[0]?.trim();
    return sha && shaPattern.test(sha) ? sha : undefined;
  }

  async #defaultBranch(remote: string) {
    const output = await this.#deps.git(
      ['ls-remote', '--symref', '--', remote, 'HEAD'],
      { timeoutMs: 30_000 },
    );
    return /^ref: refs\/heads\/(\S+)\tHEAD$/mu.exec(output)?.[1];
  }

  /** Registers a project after checking that the remote branch exists. */
  async add(input: {
    branch?: string;
    commitIdentity?: CommitIdentity;
    delivery?: DeliveryMode;
    name: string;
    remote: string;
  }) {
    const name = input.name.trim().toLowerCase();
    const remote = input.remote.trim();
    if (!namePattern.test(name))
      throw new ToolFailure(
        'A project name uses lowercase letters, digits, ".", "_" and "-", starts with a letter or digit, and has at most 63 characters.',
      );
    if (!remotePatterns.some((pattern) => pattern.test(remote)))
      throw new ToolFailure(
        'The remote must be an https:// URL without credentials, an ssh:// or user@host:path SSH address, or a local repository path. Private repositories use the host’s git login.',
      );
    if (this.get(name))
      throw new ToolFailure(
        `Project "${name}" is already registered; remove it first to change it.`,
      );
    let branch = input.branch?.trim();
    try {
      branch ??= await this.#defaultBranch(remote);
    } catch (error) {
      throw new ToolFailure(
        `The remote ${remote} could not be read: ${(error as Error).message}`,
        { cause: error },
      );
    }
    if (!branch)
      throw new ToolFailure(
        `The default branch of ${remote} could not be found; pass branch.`,
      );
    if (!branchPattern.test(branch))
      throw new ToolFailure(`"${branch}" is not a valid branch name.`);
    let head: string | undefined;
    try {
      head = await this.#head(remote, branch);
    } catch (error) {
      throw new ToolFailure(
        `The remote ${remote} could not be read: ${(error as Error).message}`,
        { cause: error },
      );
    }
    if (!head)
      throw new ToolFailure(`The remote ${remote} has no branch "${branch}".`);
    const project: ProjectRecord = {
      name,
      remoteUrl: remote,
      defaultBranch: branch,
      delivery: input.delivery ?? defaultDelivery,
      commitIdentity: input.commitIdentity ?? null,
      lastHead: null,
      createdAt: this.#deps.now(),
    };
    if (!this.#deps.store.addProject(project))
      throw new ToolFailure(`Project "${name}" is already registered.`);
    this.#deps.trace.record('project.added', { project: name });
    return project;
  }

  /**
   * Changes a project's default delivery mode or commit identity (null: back
   * to the default).
   */
  update(
    name: string,
    changes: Partial<Pick<ProjectRecord, 'commitIdentity' | 'delivery'>>,
  ) {
    const project = this.require(name);
    if (!Object.keys(changes).length)
      throw new ToolFailure('Name delivery or commitIdentity to change.');
    this.#deps.store.updateProject(project.name, changes);
    this.#deps.trace.record('project.updated', {
      project: project.name,
      ...changes,
    });
    return { ...project, ...changes };
  }

  /** Removes a project that no ticket references, with its fetched copy. */
  async remove(name: string) {
    const project = this.require(name);
    const tickets = this.#deps.store.listTickets({ project: project.name });
    if (tickets.length)
      throw new ToolFailure(
        `Project "${project.name}" is used by ${tickets.map(({ id }) => `#${id}`).join(', ')}; it stays registered.`,
      );
    this.#deps.store.removeProject(project.name);
    await rm(this.#cache(project.name), { recursive: true, force: true });
    this.#deps.trace.record('project.removed', { project: project.name });
    return project;
  }

  #cache(name: string) {
    return join(this.#deps.cacheDirectory, `${name}.git`);
  }

  /**
   * Finds commits on the project's branch with `Ticket: #N` trailers when the
   * remote head moved since the last check. The head is recorded only after
   * `record` ran, so a failed check runs again the next time.
   */
  check(name: string, record: (commits: TicketCommit[]) => void) {
    const running = this.#checks.get(name);
    if (running) return running;
    const check = this.#check(name, record).finally(() =>
      this.#checks.delete(name),
    );
    this.#checks.set(name, check);
    return check;
  }

  async #check(
    name: string,
    record: (commits: TicketCommit[]) => void,
  ): Promise<TicketCommit[]> {
    const { git, store, trace } = this.#deps;
    const project = store.getProject(name);
    if (!project) return [];
    const head = await this.#head(project.remoteUrl, project.defaultBranch);
    if (!head)
      throw new Error(
        `The remote ${project.remoteUrl} has no branch "${project.defaultBranch}"`,
      );
    if (head === project.lastHead) return [];
    const directory = this.#cache(project.name);
    await this.#fetch(project);
    // After a head move only the new commits are read. Without the previous
    // head in the copy, such as after a force push into a fresh copy, the
    // whole branch is read; a commit is still recorded once.
    const previous =
      project.lastHead &&
      (await git([
        `--git-dir=${directory}`,
        'cat-file',
        '-e',
        `${project.lastHead}^{commit}`,
      ]).then(
        () => project.lastHead,
        () => undefined,
      ));
    const log = await git([
      `--git-dir=${directory}`,
      'log',
      '-E',
      '-i',
      '--grep=^Ticket:[[:space:]]*#[0-9]',
      '--format=%H%x1f%ct%x1f%B%x1e',
      previous ? `${previous}..${head}` : head,
    ]);
    const commits = log
      .split('\x1e')
      .map((entry) => entry.trim())
      .filter(Boolean)
      .flatMap((entry) => {
        const [sha = '', time = '', message = ''] = entry.split('\x1f');
        const tickets = ticketTrailers(message);
        const at = Number(time) * 1000;
        return shaPattern.test(sha) && tickets.length && Number.isFinite(at)
          ? [{ sha, at, tickets }]
          : [];
      });
    record(commits);
    store.setProjectHead(project.name, head);
    trace.record('project.checked', {
      project: project.name,
      head,
      commits: commits.length,
    });
    return commits;
  }

  /**
   * The project's agent guidance files on its default branch, such as
   * AGENTS.md, read from the local copy as the last `check` left it, without
   * asking the remote. Only when there is no copy of the branch yet is it
   * fetched once. Missing files are left out; a copy that cannot be read
   * fails.
   */
  async agentGuidance(name: string) {
    const project = this.get(name);
    if (!project) throw new Error(`Project "${name}" is not registered`);
    const directory = `--git-dir=${this.#cache(project.name)}`;
    const ref = `refs/heads/${project.defaultBranch}`;
    const copied = await this.#deps
      .git([directory, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`])
      .then(
        () => true,
        () => false,
      );
    if (!copied) await this.#fetch(project);
    const present = new Set(
      (
        await this.#deps.git([
          directory,
          'ls-tree',
          '--name-only',
          ref,
          '--',
          ...agentGuidanceFiles,
        ])
      )
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean),
    );
    const files: { path: string; text: string }[] = [];
    for (const path of agentGuidanceFiles)
      if (present.has(path))
        files.push({
          path,
          text: await this.#deps.git([directory, 'show', `${ref}:${path}`]),
        });
    return files;
  }

  /**
   * Fetches the project's default branch into its local copy, creating the
   * copy when there is none.
   */
  async #fetch(project: ProjectRecord) {
    const { git } = this.#deps;
    const directory = this.#cache(project.name);
    const exists = await stat(directory).then(
      () => true,
      () => false,
    );
    if (!exists) {
      await mkdir(this.#deps.cacheDirectory, { recursive: true });
      await git(['init', '--bare', '--quiet', directory]);
    }
    await git(
      [
        `--git-dir=${directory}`,
        'fetch',
        '--no-tags',
        '--quiet',
        '--',
        project.remoteUrl,
        `+refs/heads/${project.defaultBranch}:refs/heads/${project.defaultBranch}`,
      ],
      { timeoutMs: 300_000 },
    );
  }

  /** The gateway's own repository, named after its `origin` remote. */
  async #ownRepository() {
    const directory =
      this.#deps.sourceDirectory ?? dirname(fileURLToPath(import.meta.url));
    let remote: string;
    try {
      // Credentials in the origin URL are never stored or logged.
      remote = withoutCredentials(
        (
          await this.#deps.git(['-C', directory, 'remote', 'get-url', 'origin'])
        ).trim(),
      );
    } catch (error) {
      // Not a git checkout, or no origin: there is no known repository.
      this.#deps.log({
        level: 'info',
        event: 'project.own_repository_unknown',
        error: describeError(error),
      });
      return;
    }
    const name = repositoryName(remote);
    if (!remote || !name || !namePattern.test(name)) return;
    // A failure here is transient; the caller retries on the next start.
    const branch = await this.#defaultBranch(remote);
    if (!branch) throw new Error(`No default branch found for ${remote}`);
    return { name, remoteUrl: remote, defaultBranch: branch };
  }

  /**
   * Converts free-text ticket projects once: a value that names the gateway's
   * own repository becomes a registered project, and other values are cleared
   * and logged in full. A failed lookup leaves the conversion for the next start.
   */
  async migrateTicketProjects() {
    const { store, log, now } = this.#deps;
    if (store.dataMigrationApplied(ticketProjectsMigration)) return;
    const unregistered = store.unregisteredTicketProjects();
    const own = unregistered.length ? await this.#ownRepository() : undefined;
    for (const { project, ids } of unregistered) {
      const value = project.trim().toLowerCase();
      if (own && value === own.name) {
        if (!store.getProject(own.name))
          store.addProject({
            ...own,
            delivery: defaultDelivery,
            commitIdentity: null,
            lastHead: null,
            createdAt: now(),
          });
        for (const id of ids) {
          const ticket = store.getTicket(id);
          if (ticket && ticket.project !== own.name)
            store.updateTicket(id, {
              project: own.name,
              updatedAt: ticket.updatedAt,
            });
        }
        log({
          level: 'info',
          event: 'ticket.project_registered',
          target: own.name,
          reason: `"${project}" on ${ids.map((id) => `#${id}`).join(', ')} -> ${own.remoteUrl} (${own.defaultBranch})`,
        });
        continue;
      }
      for (const id of ids) {
        const ticket = store.getTicket(id);
        if (ticket)
          store.updateTicket(id, {
            project: null,
            updatedAt: ticket.updatedAt,
          });
      }
      log({
        level: 'warn',
        event: 'ticket.project_cleared',
        target: project,
        reason: `"${project}" names no known repository; cleared on ${ids.map((id) => `#${id}`).join(', ')}`,
      });
    }
    store.recordDataMigration(ticketProjectsMigration, now());
  }

  /**
   * project.add, project.list, project.update and project.remove; only the
   * owner uses them.
   */
  tools(ownerOnly: (ctx: ToolContext) => void): ToolDefinition[] {
    const summary = (project: ProjectRecord) => ({
      name: project.name,
      remote: project.remoteUrl,
      branch: project.defaultBranch,
      delivery: project.delivery,
      commitIdentity:
        project.commitIdentity ?? `${defaultCommitIdentity} (default)`,
    });
    const items = <T>(args: unknown) => {
      const value = args as { items?: T[] } & T;
      return Array.isArray(value.items) ? value.items : [value];
    };
    const projectFields = {
      name: {
        type: 'string',
        minLength: 1,
        maxLength: 63,
        description: 'Project name, such as tsugimori.',
      },
      remote: {
        type: 'string',
        minLength: 1,
        maxLength: 500,
        description:
          'Repository remote: https:// URL, ssh:// or user@host:path, or a local path.',
      },
      branch: {
        type: 'string',
        minLength: 1,
        maxLength: 200,
        description: 'Default branch; the remote’s HEAD branch when omitted.',
      },
      delivery: {
        type: 'string',
        enum: deliveryModes,
        description:
          'How runner jobs deliver work in this project unless a job names its own mode: pr (the default), branch or direct, as job.start describes.',
      },
      commitIdentity: {
        type: 'string',
        enum: commitIdentities,
        description:
          'Whose git identity runner jobs commit with in this project, set only when the owner asks: framework (the runner’s own identity), host (the global git identity of the runner’s machine), framework+host (the default: the runner’s identity, with the machine’s added as a Co-authored-by trailer) or host+framework (the reverse). No trailer is added when both share an email.',
      },
    };
    const fieldRefs = Object.fromEntries(
      Object.keys(projectFields).map((name) => [
        name,
        { $ref: `#/$defs/${name}` },
      ]),
    );
    return [
      {
        name: 'project.add',
        deferred: {
          summary:
            'Owner only. Register a code repository as a project for tickets and jobs (e.g. "add this repo", "start tracking github.com/org/app").',
        },
        description:
          'Register a project (owner only). A ticket’s project must be a registered project. The remote branch is checked before it is saved. Batch form: items.',
        schema: {
          type: 'object',
          additionalProperties: false,
          // Each field is defined once; the top level and items point at it.
          $defs: projectFields,
          properties: {
            ...fieldRefs,
            items: {
              type: 'array',
              minItems: 1,
              maxItems: 20,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: fieldRefs,
                required: ['name', 'remote'],
              },
            },
          },
          anyOf: [{ required: ['items'] }, { required: ['name', 'remote'] }],
        },
        run: async (args, ctx) => {
          ownerOnly(ctx);
          const list = items<{
            branch?: string;
            commitIdentity?: CommitIdentity;
            delivery?: DeliveryMode;
            name: string;
            remote: string;
          }>(args);
          const results = [];
          for (const item of list) results.push(summary(await this.add(item)));
          return 'items' in (args as object) ? { results } : results[0];
        },
      },
      {
        name: 'project.list',
        description: 'List the registered projects (owner only).',
        schema: { type: 'object', additionalProperties: false, properties: {} },
        run: (_args, ctx) => {
          ownerOnly(ctx);
          return Promise.resolve({ projects: this.list().map(summary) });
        },
      },
      {
        name: 'project.update',
        deferred: {
          summary:
            'Owner only. Change a project’s default delivery mode or commit identity (e.g. "deliver straight to main from now on", "commit as me").',
        },
        description:
          'Change a registered project’s default delivery mode or commit identity (owner only), when the owner asks for it for the project as a whole.',
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            name: projectFields.name,
            delivery: projectFields.delivery,
            commitIdentity: {
              type: 'string',
              enum: [...commitIdentities, 'default'],
              description: `${projectFields.commitIdentity.description} default removes the project’s own setting.`,
            },
          },
          required: ['name'],
          anyOf: [{ required: ['delivery'] }, { required: ['commitIdentity'] }],
        },
        run: (args, ctx) => {
          ownerOnly(ctx);
          const { commitIdentity, delivery, name } = args as {
            commitIdentity?: 'default' | CommitIdentity;
            delivery?: DeliveryMode;
            name: string;
          };
          return Promise.resolve({
            updated: summary(
              this.update(name, {
                ...(delivery && { delivery }),
                ...(commitIdentity && {
                  commitIdentity:
                    commitIdentity === 'default' ? null : commitIdentity,
                }),
              }),
            ),
          });
        },
      },
      {
        name: 'project.remove',
        deferred: {
          summary:
            'Owner only. Remove a project no ticket uses (e.g. "drop that repo", "we do not need that project anymore").',
        },
        description:
          'Remove a registered project that no ticket uses (owner only).',
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { name: projectFields.name },
          required: ['name'],
        },
        run: async (args, ctx) => {
          ownerOnly(ctx);
          const { name } = args as { name: string };
          return { removed: summary(await this.remove(name)) };
        },
      },
    ];
  }
}
