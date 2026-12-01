import { lstat, mkdir, realpath } from 'node:fs/promises';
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
