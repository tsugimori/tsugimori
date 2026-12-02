import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export type PreviousStop = 'clean' | 'first' | 'unexpected';

function missing(error: unknown) {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

export async function readStartupState(workspace: string) {
  const directory = join(workspace, 'data', 'gateway');
  const first = (await mkdir(directory, { recursive: true })) !== undefined;
  const marker = join(directory, 'clean-shutdown');
  let previousStop: PreviousStop;
  try {
    await unlink(marker);
    previousStop = 'clean';
  } catch (error) {
    if (!missing(error)) throw error;
    previousStop = first ? 'first' : 'unexpected';
  }

  return {
    previousStop,
    markCleanShutdown: () => writeFile(marker, ''),
  };
}

export async function deployedRevision() {
  try {
    const sha = await readFile(
      new URL('../../../DEPLOYED_COMMIT', import.meta.url),
      'utf8',
    );
    return sha.trim().slice(0, 7);
  } catch (error) {
    if (!missing(error)) throw error;
    return '';
  }
}
