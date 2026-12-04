import { randomBytes, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, open, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export function randomPassword() {
  return randomBytes(32).toString('hex');
}

async function readSecret(path: string) {
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size !== 64)
      throw new Error('Invalid Selkies viewer secret file');
    if ((info.mode & 0o777) !== 0o600) await file.chmod(0o600);
    const secret = await file.readFile('utf8');
    if (!/^[0-9a-f]{64}$/u.test(secret))
      throw new Error('Invalid Selkies viewer secret file');
    return secret;
  } finally {
    await file.close();
  }
}

export async function viewerSecret(runtimeDir: string) {
  const path = join(runtimeDir, 'viewer-secret');
  try {
    return await readSecret(path);
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT'))
      throw error;
  }
  const temporary = join(runtimeDir, 'viewer-secret.' + randomUUID());
  try {
    await writeFile(temporary, randomPassword(), { flag: 'wx', mode: 0o600 });
    await link(temporary, path).catch((error: unknown) => {
      if (!(
        error instanceof Error &&
        'code' in error &&
        error.code === 'EEXIST'
      ))
        throw error;
    });
  } finally {
    await rm(temporary, { force: true });
  }
  return readSecret(path);
}
