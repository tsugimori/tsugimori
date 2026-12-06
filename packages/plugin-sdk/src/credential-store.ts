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
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';

import { SetupError } from './setup.ts';
import { pathWithin } from './workspace.ts';

const defaultSizeLimit = 64_000;

function missing(error: unknown) {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

async function mkdirPrivate(directory: string) {
  try {
    await mkdir(directory, { mode: 0o700 });
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST'))
      throw error;
  }
}

function checkWorkspaceHome(workspace: string, home: string) {
  if (home === workspace || pathWithin(join(workspace, 'chats'), home))
    throw new SetupError(
      'Credential home must be separate from the workspace root and chats directory',
    );
}

export function credentialDirectory(workspace: string, home: string) {
  const root = resolve(workspace);
  const path = resolve(home);
  const inside = pathWithin(root, path);
  checkWorkspaceHome(root, path);
  if (!inside && !isAbsolute(home))
    throw new SetupError(
      'A credential home outside the workspace must be absolute',
    );

  return async (create: boolean) => {
    const realRoot = await realpath(root);
    if (!inside && !pathWithin(realRoot, path)) {
      const directory = join(await realpath(dirname(path)), basename(path));
      if (pathWithin(realRoot, directory))
        throw new SetupError(
          'Credential home outside the workspace resolves into the workspace',
        );
      if (create) await mkdirPrivate(directory);
      const stat = await lstat(directory);
      if (!stat.isDirectory()) throw new Error('Invalid credential directory');
      if (stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)
        throw new Error('Unsafe credential directory ownership or permissions');
      return directory;
    }

    const target = inside ? join(realRoot, relative(root, path)) : path;
    checkWorkspaceHome(realRoot, target);
    let directory = realRoot;
    for (const part of relative(realRoot, target).split(sep)) {
      directory = join(directory, part);
      if (create) await mkdirPrivate(directory);
      if (!(await lstat(directory)).isDirectory())
        throw new Error('Invalid credential directory');
    }
    if (create) await chmod(directory, 0o700);
    if ((await lstat(directory)).mode & 0o077)
      throw new Error('Unsafe credential directory permissions');
    return directory;
  };
}

export function credentialStore<T>(
  workspace: string,
  home: string,
  {
    filename,
    label = 'plugin credential file',
    maxBytes = defaultSizeLimit,
    validate,
  }: {
    filename: string;
    label?: string;
    maxBytes?: number;
    validate: (value: unknown) => T;
  },
) {
  const directory = credentialDirectory(workspace, home);
  if (
    !filename ||
    filename === '.' ||
    filename === '..' ||
    /[/\\:\0]/.test(filename)
  )
    throw new Error('Expected a credential filename');

  function decode(text: string) {
    try {
      return validate(JSON.parse(text));
    } catch {
      // Parse and validation messages can quote the credential; keep them out.
      throw new Error(`Invalid ${label}`);
    }
  }

  function encode(value: T) {
    try {
      const output = JSON.stringify(value);
      if (!output || Buffer.byteLength(output) > maxBytes) throw new Error();
      validate(JSON.parse(output));
      return output;
    } catch {
      throw new Error(`Invalid ${label}`);
    }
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
        join(await directory(false), filename),
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        const stat = await file.stat({ bigint: true });
        if (
          !stat.isFile() ||
          stat.mode & 0o077n ||
          stat.size > BigInt(maxBytes)
        )
          throw new Error(`Unsafe ${label}`);
        // Bound the read even if the file grows after stat.
        const buffer = Buffer.alloc(Number(stat.size) + 1);
        let length = 0;
        while (length < buffer.length) {
          const { bytesRead } = await file.read(
            buffer,
            length,
            buffer.length - length,
            length,
          );
          if (!bytesRead) break;
          length += bytesRead;
        }
        if (length !== Number(stat.size))
          throw new Error(`Could not read the ${label}`);
        return {
          value: decode(buffer.toString('utf8', 0, length)),
          version: version(stat),
        };
      } finally {
        await file.close();
      }
    } catch (error) {
      if (!missing(error))
        throw new Error(`Could not read the ${label}`, { cause: error });
    }
  }

  return {
    stage(value: T) {
      // Retain the candidate in memory until setup authorizes the save.
      let backup: string | undefined;
      let preserveBackup = false;
      return {
        async activate(authorize: () => Promise<void>) {
          await authorize();
          const folder = await directory(true);
          const path = join(folder, filename);
          const candidate = join(folder, `.${randomUUID()}.tmp`);
          const previous = candidate + '.previous';
          const file = await open(candidate, 'wx', 0o600);
          try {
            try {
              await file.writeFile(encode(value));
            } finally {
              await file.close();
            }
            await authorize();
            // Preserve the previous inode across startup, which may rotate
            // the replacement token before the receiver proves ready.
            let existed = true;
            try {
              const old = lstatSync(path, { bigint: true });
              if (
                !old.isFile() ||
                old.mode & 0o077n ||
                old.size > BigInt(maxBytes)
              )
                throw new Error(`Unsafe ${label}`);
              linkSync(path, previous);
              backup = previous;
            } catch (error) {
              if (!missing(error)) throw error;
              existed = false;
            }
            renameSync(candidate, path);
            preserveBackup = existed;
            return async () => {
              if (existed) await rename(previous, path);
              else await rm(path, { force: true });
              preserveBackup = false;
            };
          } finally {
            await rm(candidate, { force: true });
          }
        },
        async dispose(saved: boolean) {
          if (backup && (saved || !preserveBackup))
            await rm(backup, { force: true });
        },
      };
    },
    readVersion,
    async read(): Promise<T | undefined> {
      return (await readVersion())?.value;
    },
    async save(value: T, authorize?: () => Promise<void>, expected?: string) {
      try {
        const folder = await directory(true);
        const temporary = join(folder, `.${randomUUID()}.tmp`);
        try {
          await writeFile(temporary, encode(value), {
            mode: 0o600,
            flag: 'wx',
          });
          await authorize?.();
          const path = join(folder, filename);
          if (expected !== undefined && !unchanged(path, expected)) return;
          const savedVersion = version(lstatSync(temporary, { bigint: true }));
          renameSync(temporary, path);
          return savedVersion;
        } finally {
          await rm(temporary, { force: true });
        }
      } catch (error) {
        if (error instanceof SetupError) throw error;
        throw new Error(`Could not save the ${label}`, { cause: error });
      }
    },
    async clear(expected: string) {
      try {
        const path = join(await directory(false), filename);
        if (unchanged(path, expected)) unlinkSync(path);
      } catch (error) {
        if (!missing(error))
          throw new Error(`Could not clear the rejected ${label}`, {
            cause: error,
          });
      }
    },
  };
}
