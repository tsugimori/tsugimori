import { lstatSync, readFileSync } from 'node:fs';
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { basename, join } from 'node:path';

const pointer = '.login-active';
const prefix = '.login-profile-';
const finished = '.login-setup-finished';
const profileName = /^\.login-profile-(?:([1-9]\d*)-)?[A-Za-z0-9]+$/;

function readSelection(home: string) {
  const path = join(home, pointer);
  try {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return;
    if (!stat.isFile() || stat.size > 100)
      throw new Error('Invalid agent login profile');
    const profile = readFileSync(path, 'utf8').trim();
    if (!profileName.test(profile))
      throw new Error('Invalid agent login profile');
    return profile;
  } catch (error) {
    if (
      error instanceof Error &&
      'code' in error &&
      (error.code === 'ENOENT' || error.code === 'ENOTDIR')
    )
      return;
    throw error;
  }
}

function activeProfile(home: string) {
  let profile = readSelection(home);
  while (profile) {
    if (
      lstatSync(join(home, profile), { throwIfNoEntry: false })?.isDirectory()
    )
      return profile;
    // The selected directory may have been retired while we read the pointer.
    const current = readSelection(home);
    if (current === profile) throw new Error('Invalid agent login profile');
    profile = current;
  }
}

function setupRunning(base: string, name: string) {
  const pid = Number(profileName.exec(name)?.[1]);
  if (!(pid > 0 && pid <= 0x7fffffff)) return false;
  if (lstatSync(join(base, name, finished), { throwIfNoEntry: false }))
    return false;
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

export function isLoginProfile(home: string) {
  return profileName.test(basename(home));
}

export function activeAgentHome(home: string) {
  const profile = activeProfile(home);
  return profile ? join(home, profile) : home;
}

export async function stageAgentHome(
  base: string,
  {
    credentialFiles,
    exclude = [],
  }: { credentialFiles: readonly string[]; exclude?: readonly string[] },
) {
  if (
    credentialFiles.some(
      (name) =>
        !name ||
        name === '.' ||
        name === '..' ||
        /[/\\:]/.test(name) ||
        name === pointer ||
        name === finished ||
        name.startsWith(prefix),
    )
  )
    throw new Error('Expected agent credential filenames');
  await mkdir(base, { recursive: true, mode: 0o700 });
  // Include the owner in the name so even a newly created directory is reserved.
  const home = await mkdtemp(join(base, `${prefix}${process.pid}-`));
  const candidate = basename(home);
  const selection = join(base, pointer);
  const next = join(home, pointer + '.tmp');
  let previous: string | undefined;
  try {
    const profiles = (await readdir(base, { withFileTypes: true }))
      .filter(
        (entry) =>
          entry.name !== candidate &&
          entry.name.startsWith(prefix) &&
          entry.isDirectory(),
      )
      .map(({ name }) => name);
    // A live setup may still need its previous profile to roll back.
    if (profiles.some((name) => setupRunning(base, name)))
      throw new Error('An agent login setup is already running for this home');
    previous = activeProfile(base);
    for (const profile of profiles)
      if (profile !== previous)
        await rm(join(base, profile), { recursive: true, force: true });

    const live = previous ? join(base, previous) : base;
    await chmod(home, 0o700);
    for (const name of await readdir(live)) {
      if (
        name === pointer ||
        name === finished ||
        name.startsWith(prefix) ||
        credentialFiles.includes(name) ||
        exclude.includes(name)
      )
        continue;
      // A staged command must never follow a link back into the live home.
      await cp(join(live, name), join(home, name), {
        dereference: true,
        recursive: true,
        preserveTimestamps: true,
      });
    }
    await writeFile(next, candidate + '\n', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    await rm(home, { recursive: true, force: true });
    throw error;
  }
  return {
    home,
    async activate(authorize: () => Promise<void>) {
      await authorize();
      if (activeProfile(base) !== previous)
        throw new Error('The active agent login changed during setup');
      await rename(next, selection);
      return async () => {
        if (!previous) await rm(selection, { force: true });
        else {
          await writeFile(next, previous + '\n', { flag: 'wx', mode: 0o600 });
          await rename(next, selection);
        }
      };
    },
    async dispose(saved: boolean) {
      if (activeProfile(base) !== candidate) {
        await rm(home, { recursive: true, force: true });
        return;
      }
      try {
        if (!saved) return;
        if (previous)
          await rm(join(base, previous), { recursive: true, force: true });
        else
          for (const name of credentialFiles)
            await rm(join(base, name), { force: true });
      } finally {
        await writeFile(join(home, finished), '', { mode: 0o600 });
      }
    },
  };
}
