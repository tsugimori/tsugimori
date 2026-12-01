import { SetupError } from '@tsugimori/plugin-sdk';
import { randomUUID } from 'node:crypto';
import {
  constants,
  linkSync,
  lstatSync,
  renameSync,
  unlinkSync,
} from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  open,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

import { json, mri, string } from './wire.ts';

export interface SavedLogin {
  account: string;
  displayName: string;
  refreshToken: string;
}

export const credentialName = 'refresh-token.json';

function missing(error: unknown) {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

export function credentialStore(workspace: string, home: string) {
  async function directory(create: boolean) {
    let directory = await realpath(workspace);
    for (const part of relative(workspace, home).split(sep)) {
      directory = join(directory, part);
      if (create) {
        await mkdir(directory, { mode: 0o700 }).catch((error: unknown) => {
          if (!(
            error instanceof Error &&
            'code' in error &&
            error.code === 'EEXIST'
          ))
            throw error;
        });
      }
      if (!(await lstat(directory)).isDirectory())
        throw new Error('Invalid Teams Personal credential directory');
    }
    if (create) await chmod(directory, 0o700);
    if ((await lstat(directory)).mode & 0o077)
      throw new Error('Unsafe Teams Personal credential directory permissions');
    return directory;
  }

  const version = (stat: { dev: bigint; ino: bigint; mtimeNs: bigint }) =>
    `${stat.dev}:${stat.ino}:${stat.mtimeNs}`;

  function unchanged(path: string, expected: string) {
    const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    return stat !== undefined && version(stat) === expected;
  }

  async function readVersion() {
    try {
      const file = await open(
        join(await directory(false), credentialName),
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        const stat = await file.stat({ bigint: true });
        if (!stat.isFile() || stat.mode & 0o077n || stat.size > 64_000n)
          throw new Error('Unsafe Teams Personal credential file');
        const data = json(await file.readFile('utf8'));
        const account = mri(data.account);
        const displayName = string(data.displayName);
        const refreshToken = string(data.refreshToken);
        if (!account || !displayName || !refreshToken)
          throw new Error('Invalid Teams Personal credential file');
        return {
          login: { account, displayName, refreshToken },
          version: version(stat),
        };
      } finally {
        await file.close();
      }
    } catch (error) {
      if (!missing(error))
        throw new Error('Could not read the Teams Personal login file');
    }
  }

  return {
    async stage(login: SavedLogin) {
      const folder = await directory(true);
      const path = join(folder, credentialName);
      const candidate = join(folder, `.${randomUUID()}.tmp`);
      const backup = candidate + '.previous';
      try {
        await writeFile(candidate, JSON.stringify(login), {
          mode: 0o600,
          flag: 'wx',
        });
      } catch (error) {
        if (!(
          error instanceof Error &&
          'code' in error &&
          error.code === 'EEXIST'
        ))
          await rm(candidate, { force: true });
        throw new SetupError('Could not stage the Teams Personal login', {
          cause: error,
        });
      }
      let preserveBackup = false;
      return {
        async activate(authorize: () => Promise<void>) {
          await authorize();
          // Keep the previous inode across receiver startup. It may be the only
          // usable token if startup rotates or rejects the replacement token.
          let existed = true;
          try {
            linkSync(path, backup);
          } catch (error) {
            if (!missing(error)) throw error;
            existed = false;
          }
          renameSync(candidate, path);
          preserveBackup = existed;
          return async () => {
            if (existed) await rename(backup, path);
            else await rm(path, { force: true });
            preserveBackup = false;
          };
        },
        async dispose(saved: boolean) {
          await rm(candidate, { force: true });
          if (saved || !preserveBackup) await rm(backup, { force: true });
        },
      };
    },
    readVersion,
    async read(): Promise<SavedLogin | undefined> {
      return (await readVersion())?.login;
    },
    async save(
      login: SavedLogin,
      authorize?: () => Promise<void>,
      expected?: string,
    ) {
      try {
        const folder = await directory(true);
        const temporary = join(folder, `.${randomUUID()}.tmp`);
        try {
          await writeFile(temporary, JSON.stringify(login), {
            mode: 0o600,
            flag: 'wx',
          });
          await authorize?.();
          const path = join(folder, credentialName);
          if (expected !== undefined && !unchanged(path, expected)) return;
          const savedVersion = version(lstatSync(temporary, { bigint: true }));
          renameSync(temporary, path);
          return savedVersion;
        } finally {
          await rm(temporary, { force: true });
        }
      } catch (error) {
        if (error instanceof SetupError) throw error;
        throw new Error('Could not save the Teams Personal login file');
      }
    },
    async clear(expected: string) {
      try {
        const path = join(await directory(false), credentialName);
        if (unchanged(path, expected)) unlinkSync(path);
      } catch (error) {
        if (!missing(error))
          throw new Error(
            'Could not clear the rejected Teams Personal login file',
          );
      }
    },
  };
}
