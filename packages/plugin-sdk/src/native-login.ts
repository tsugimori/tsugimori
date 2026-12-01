import { copyFile, lstat, mkdtemp, readdir, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';

import { credentialDirectory, credentialStore } from './credential-store.ts';
import { SetupError } from './setup.ts';

const stagingDirectory = /^\.login-([1-9]\d*)-[A-Za-z0-9]+$/;

function running(pid: number) {
  if (pid > 0x7fffffff) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error instanceof Error && 'code' in error) {
      if (error.code === 'ESRCH') return false;
      if (error.code === 'EPERM') return true;
    }
    throw error;
  }
}

/** The CLI writes its native credential in isolation. Publish only the credential. */
export async function stageNativeLogin<T>(
  workspace: string,
  home: string,
  options: Parameters<typeof credentialStore<T>>[2],
  settings: readonly string[],
) {
  const store = credentialStore(workspace, home, options);
  const directory = await credentialDirectory(workspace, home)(true);
  const temporary = await mkdtemp(join(directory, `.login-${process.pid}-`));
  let staged: ReturnType<typeof store.stage> | undefined;
  try {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === basename(temporary)) continue;
      const match = stagingDirectory.exec(entry.name);
      if (!match) continue;
      if (running(Number(match[1])))
        throw new SetupError('A sign-in is already running for this home');
      await rm(join(directory, entry.name), { force: true, recursive: true });
    }
    for (const name of settings) {
      if (
        !name ||
        name === '.' ||
        name === '..' ||
        /[/\\:\0]/.test(name) ||
        name === options.filename
      )
        throw new Error('Expected a native login settings filename');
      const source = join(directory, name);
      const info = await lstat(source).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (info?.isFile()) await copyFile(source, join(temporary, name));
    }
  } catch (error) {
    await rm(temporary, { force: true, recursive: true });
    throw error;
  }
  return {
    home: temporary,
    async capture() {
      const candidate = await credentialStore(
        workspace,
        temporary,
        options,
      ).read();
      if (candidate === undefined)
        throw new SetupError(
          'The CLI did not create a file-backed login credential.',
        );
      staged = store.stage(candidate);
    },
    async activate(authorize: () => Promise<void>) {
      if (!staged) throw new SetupError('No native login credential to save');
      return staged.activate(authorize);
    },
    async dispose(saved: boolean) {
      try {
        await staged?.dispose(saved);
      } finally {
        await rm(temporary, { force: true, recursive: true });
      }
    },
  };
}
