import { lstat, mkdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';

export const chatConfigDirectory = '.config';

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
