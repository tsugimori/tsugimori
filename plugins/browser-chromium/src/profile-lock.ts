import { readlink, rm } from 'node:fs/promises';
import { hostname as currentHostname } from 'node:os';
import { join } from 'node:path';

/** The files Chromium uses to hold a profile for one process on one host. */
const singletonFiles = ['SingletonLock', 'SingletonCookie', 'SingletonSocket'];

export interface ProfileLock {
  host: string;
  pid: number;
}

export type ProfileLockState =
  | { lock: ProfileLock; state: 'held' }
  | { lock: ProfileLock; state: 'released' }
  | { state: 'free' };

function processAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to another user.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Releases a profile lock that no running Chromium holds. Chromium's
 * `SingletonLock` is a symlink to `<hostname>-<pid>`. A lock from another
 * host, such as one copied with a migrated or restored profile, or from a
 * process on this host that no longer runs, such as after a crash, keeps
 * Chromium from starting, so its singleton files are removed. A lock held by
 * a running process on this host is kept. Other profile files, such as
 * cookies and login state, are never touched.
 */
export async function releaseStaleProfileLock(
  profile: string,
  {
    alive = processAlive,
    hostname = currentHostname(),
  }: { alive?: (pid: number) => boolean; hostname?: string } = {},
): Promise<ProfileLockState> {
  let target: string;
  try {
    target = await readlink(join(profile, 'SingletonLock'));
  } catch (error) {
    // EINVAL: not a symlink, so not a lock Chromium wrote on Linux.
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT' || code === 'EINVAL') return { state: 'free' };
    throw error;
  }
  const match = /^(.+)-(\d+)$/u.exec(target);
  // Leave a lock in another format to Chromium, which reports its cause.
  if (!match) return { state: 'free' };
  const lock = { host: match[1]!, pid: Number(match[2]) };
  if (lock.host === hostname && alive(lock.pid)) return { lock, state: 'held' };
  // Remove the lock last so a failure leaves it in place.
  for (const name of singletonFiles.toReversed())
    await rm(join(profile, name), { force: true });
  return { lock, state: 'released' };
}

/** A short cause from Chromium's own error lines in a Playwright launch error. */
export function chromiumLaunchCause(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  const logged = /\[err\] \[[^\]]*ERROR:[^\]]*\] ([^\n]+)/u.exec(message)?.[1];
  const cause = (logged ?? message.split('\n')[0] ?? '').trim();
  return cause.length > 300 ? cause.slice(0, 299) + '…' : cause;
}
