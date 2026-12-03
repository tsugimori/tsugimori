import {
  chatConfigDirectory,
  type ChatRef,
  ensureChatConfigDirectory,
} from '@tsugimori/plugin-sdk';
import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  lstatSync,
  openSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { lstat, mkdir, open, rename, rm } from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';
import { promisify } from 'node:util';

const git = promisify(execFile);
export const chatAgentSettingsPath = `${chatConfigDirectory}/agents.json`;
const workspaceChanges = new Map<string, Promise<unknown>>();

export async function withWorkspaceChanges<T>(
  workdir: string,
  change: () => Promise<T>,
) {
  const pending = (workspaceChanges.get(workdir) ?? Promise.resolve())
    .catch(() => undefined)
    .then(change);
  workspaceChanges.set(workdir, pending);
  try {
    return await pending;
  } finally {
    if (workspaceChanges.get(workdir) === pending)
      workspaceChanges.delete(workdir);
  }
}

const environment = {
  PATH: process.env.PATH,
  LANG: 'C.UTF-8',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_TERMINAL_PROMPT: '0',
};

const gitOptions = [
  '--literal-pathspecs',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'commit.gpgsign=false',
];

function gitAuthor(userId: string) {
  const name = encodeURIComponent(userId);
  return {
    ...environment,
    GIT_AUTHOR_NAME: name,
    GIT_AUTHOR_EMAIL: `native+${name}@tsugimori.invalid`,
    GIT_COMMITTER_NAME: 'Tsugimori',
    GIT_COMMITTER_EMAIL: 'workspace@tsugimori.invalid',
  };
}

async function repository(workdir: string) {
  const gitdir = join(workdir, '.git');
  try {
    if (!(await lstat(gitdir)).isDirectory())
      throw new Error('Expected a private chat Git directory');
    if (!(await lstat(join(gitdir, 'config'))).isFile())
      throw new Error('Expected a private chat Git configuration');
  } catch (error) {
    if (
      !(error instanceof Error) ||
      !('code' in error) ||
      error.code !== 'ENOENT'
    )
      throw error;
    try {
      await git('git', ['init', '--quiet', '--template=', workdir], {
        env: { ...environment, GIT_CEILING_DIRECTORIES: dirname(workdir) },
      });
    } catch (initError) {
      if (isMissingGit(initError)) return;
      throw initError;
    }
  }
  return gitdir;
}

function isMissingGit(error: unknown) {
  return (
    error instanceof Error &&
    'code' in error &&
    error.code === 'ENOENT' &&
    'path' in error &&
    error.path === 'git'
  );
}

export async function prepareWorkspace(workdir: string, record: boolean) {
  if (record) await withWorkspaceChanges(workdir, () => repository(workdir));
  for (const name of ['rules', 'skills'])
    await mkdir(join(workdir, name), { recursive: true });
}

export async function recordWorkspace(
  workdir: string,
  userId: string,
  file: string,
  memory?: { chat: ChatRef; messageId: string; source: ChatRef },
) {
  const gitdir = await repository(workdir);
  if (!gitdir) return;
  const settings = file === chatAgentSettingsPath;
  const run = (...args: string[]) =>
    git(
      'git',
      [...gitOptions, '--git-dir', gitdir, '--work-tree', workdir, ...args],
      {
        cwd: workdir,
        env: gitAuthor(userId),
      },
    );
  const pending = await run(
    'status',
    '--porcelain=v1',
    '--untracked-files=all',
    ...(settings ? [] : ['--ignored=matching']),
    '--',
    file,
  );
  if (!pending.stdout) return;
  await run('add', '--all', ...(settings ? [] : ['--force']), '--', file);
  const staged = await run('diff', '--cached', '--name-only', '-z', '--', file);
  if (staged.stdout)
    await run(
      'commit',
      '--quiet',
      '--only',
      '-m',
      memory
        ? 'Update chat memory'
        : settings
          ? 'Update chat agent settings'
          : 'Update chat rules and skills',
      ...(memory
        ? [
            '-m',
            [
              `Chat: ${JSON.stringify(memory.chat.chatId)}`,
              `Adapter: ${JSON.stringify(memory.chat.adapterId)}`,
              `Sender: ${JSON.stringify(userId)}`,
              `Message: ${JSON.stringify(memory.messageId)}`,
              ...(memory.chat.adapterId === memory.source.adapterId &&
              memory.chat.chatId === memory.source.chatId
                ? []
                : [`Source: ${JSON.stringify(memory.source)}`]),
            ].join('\n'),
          ]
        : []),
      '--',
      file,
    );
}

export function recordWorkspaceEdit(
  workdir: string,
  userId: string,
  summary: string,
  paths: readonly string[],
) {
  if (
    !paths.length ||
    !lstatSync(join(workdir, '.git'), { throwIfNoEntry: false })
  )
    return;
  const execute = (args: string[], input?: string) =>
    execFileSync('git', [...gitOptions, ...args], {
      cwd: workdir,
      env: gitAuthor(userId),
      encoding: 'utf8',
      input,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  const run = (...args: string[]) => execute(args);
  try {
    if (
      realpathSync(
        run('rev-parse', '--show-toplevel').replace(/\r?\n$/u, ''),
      ) !== workdir
    )
      return;
  } catch (error) {
    if (isMissingGit(error)) return;
    throw error;
  }
  const head =
    run('rev-parse', '--revs-only', 'HEAD').trim() ||
    run(
      'hash-object',
      '-t',
      'tree',
      process.platform === 'win32' ? 'NUL' : '/dev/null',
    ).trim();
  const scope = new Set(paths);
  const parents = new Set<string>();
  for (const file of paths)
    for (
      let parent = posix.dirname(file);
      parent !== '.';
      parent = posix.dirname(parent)
    )
      parents.add(parent);
  const selectors = [...scope, ...parents];
  const tracked = new Set(
    run('ls-files', '-z', '--', ...selectors).split('\0'),
  );
  const headFiles = run(
    'ls-tree',
    '-r',
    '--name-only',
    '-z',
    head,
    '--',
    ...selectors,
  ).split('\0');
  // Git pathspecs can match directory entries. Protect the rest of the index
  // and tree before adding a file or committing its path.
  for (const file of [...tracked, ...headFiles]) {
    if (
      !scope.has(file) &&
      (parents.has(file) || paths.some((path) => file.startsWith(path + '/')))
    )
      throw new Error('The workspace edit overlaps other Git paths');
  }
  const untracked = paths.filter(
    (path) =>
      !tracked.has(path) &&
      lstatSync(join(workdir, path), { throwIfNoEntry: false })?.isFile(),
  );
  try {
    if (untracked.length)
      run('add', '--intent-to-add', '--force', '--', ...untracked);
    const changed = run(
      'diff',
      '--no-renames',
      '--name-only',
      '-z',
      head,
      '--',
      ...paths,
    )
      .split('\0')
      .filter(Boolean);
    if (!changed.length) return;
    if (changed.some((path) => !scope.has(path)))
      throw new Error('The workspace edit overlaps other Git paths');
    execute(
      [
        'commit',
        '--quiet',
        '--only',
        '--cleanup=verbatim',
        '--file=-',
        '--',
        ...changed,
      ],
      `docs(workspace): ${summary}\n`,
    );
  } catch (error) {
    if (untracked.length)
      run('update-index', '--force-remove', '--', ...untracked);
    throw error;
  }
  return run('rev-parse', 'HEAD').trim();
}

export async function writeWorkspaceSettings(
  workdir: string,
  contents: string,
  userId: string,
  record: boolean,
) {
  await ensureChatConfigDirectory(workdir);
  writeProtectedWorkspaceFile(join(workdir, chatAgentSettingsPath), contents);
  if (record)
    await withWorkspaceChanges(workdir, () =>
      recordWorkspace(workdir, userId, chatAgentSettingsPath),
    );
}

export async function writeWorkspaceFile(
  path: string,
  contents: Buffer | string,
  mode = 0o600,
  beforeRename?: () => void,
) {
  const temporary = join(dirname(path), `.tsugimori-${randomUUID()}`);
  const file = await open(temporary, 'wx', mode);
  try {
    try {
      await file.writeFile(contents);
    } finally {
      await file.close();
    }
    beforeRename?.();
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

export function writeProtectedWorkspaceFile(
  path: string,
  contents: string,
  authorize?: () => boolean,
) {
  const previous = lstatSync(path, { throwIfNoEntry: false });
  if (previous && (!previous.isFile() || previous.nlink !== 1))
    throw new Error('Expected a private workspace settings file');
  const temporary = join(dirname(path), `.tsugimori-${randomUUID()}`);
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, contents);
    } finally {
      closeSync(fd);
    }
    if (authorize?.() === false)
      throw new Error('Workspace write is no longer authorized');
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}
