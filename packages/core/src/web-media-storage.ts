import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';

const ownerMarker = '.task';
export const defaultMediaCleanupDelayMs = 30 * 60_000;

async function plainDirectory(path: string) {
  return (await lstat(path)).isDirectory() && (await realpath(path)) === path;
}

export async function createMediaDirectory(workdir: string, taskId: string) {
  const parent = join(workdir, 'media');
  await mkdir(parent, { recursive: true, mode: 0o700 });
  if (!(await plainDirectory(parent)))
    throw new Error('Invalid media directory');
  const directory = await mkdtemp(join(parent, 'm-'));
  try {
    await writeFile(join(directory, ownerMarker), taskId, {
      flag: 'wx',
      mode: 0o600,
    });
    return directory;
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

async function removeMediaDirectory(directory: string, taskId: string) {
  try {
    if (
      !(await plainDirectory(dirname(directory))) ||
      !(await plainDirectory(directory))
    )
      return;
    const marker = join(directory, ownerMarker);
    if (
      !(await lstat(marker)).isFile() ||
      (await readFile(marker, 'utf8')) !== taskId
    )
      return;
    await rm(directory, { recursive: true, force: true });
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT'))
      throw error;
  }
}

export async function finishMediaDirectories(
  directories: ReadonlySet<string>,
  taskId: string,
  delayMs: number,
  onError: (error: unknown) => void,
) {
  if (!directories.size) return;
  const cleanup = () =>
    Promise.all(
      [...directories].map((directory) =>
        removeMediaDirectory(directory, taskId).catch(onError),
      ),
    );
  if (!delayMs) {
    await cleanup();
    return;
  }
  const now = new Date();
  await Promise.all(
    [...directories].map(async (directory) => {
      try {
        if (await plainDirectory(directory)) await utimes(directory, now, now);
      } catch (error) {
        onError(error);
      }
    }),
  );
  setTimeout(() => {
    void cleanup();
  }, delayMs).unref();
}

async function childDirectories(parent: string) {
  try {
    if (await plainDirectory(parent))
      return (await readdir(parent, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory())
        .map((entry) => join(parent, entry.name));
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT'))
      throw error;
  }
  return [];
}

export async function cleanupStaleMedia(
  workspace: string,
  delayMs: number,
  running: (taskId: string) => boolean,
  onError: (error: unknown) => void,
  now = Date.now(),
) {
  const pending = new Map<
    string,
    { directories: string[]; remaining: number }
  >();
  const chats = join(await realpath(workspace), 'chats');
  for (const adapter of await childDirectories(chats)) {
    for (const chat of await childDirectories(adapter)) {
      for (const directory of await childDirectories(join(chat, 'media'))) {
        try {
          const marker = join(directory, ownerMarker);
          const info = await lstat(marker).catch(() => undefined);
          if (!info?.isFile() || info.size > 256) continue;
          const taskId = await readFile(marker, 'utf8');
          if (!taskId || running(taskId)) continue;
          const remaining = delayMs - (now - (await lstat(directory)).mtimeMs);
          if (remaining <= 0) await removeMediaDirectory(directory, taskId);
          else {
            const task = pending.get(taskId) ?? {
              directories: [],
              remaining: 0,
            };
            task.directories.push(directory);
            task.remaining = Math.max(
              task.remaining,
              Math.min(delayMs, Math.ceil(remaining)),
            );
            pending.set(taskId, task);
          }
        } catch (error) {
          onError(error);
        }
      }
    }
  }
  for (const [taskId, task] of pending) {
    setTimeout(() => {
      for (const directory of task.directories)
        void removeMediaDirectory(directory, taskId).catch(onError);
    }, task.remaining).unref();
  }
}
