import { randomUUID } from 'node:crypto';
import { open, rename, rm } from 'node:fs/promises';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import { dirname } from 'node:path';
import { isAbsolute, join, relative, sep } from 'node:path';

export const chatMemoryDirectory = 'memory';
export const chatConfigDirectory = '.config';

export function pathWithin(parent: string, path: string) {
  const parts = relative(parent, path);
  return parts !== '..' && !parts.startsWith('..' + sep) && !isAbsolute(parts);
}

export async function ensureChatConfigDirectory(workdir: string) {
  const directory = join(workdir, chatConfigDirectory);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (
    !(await lstat(directory)).isDirectory() ||
    (await realpath(directory)) !== directory
  )
    throw new Error('Chat configuration directory must be local');
  return directory;
}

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
