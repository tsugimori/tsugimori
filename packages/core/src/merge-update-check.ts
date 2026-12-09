import type { UpdateSource } from '@tsugimori/launcher/protocol';
import type { JobRecord } from '@tsugimori/plugin-sdk';

/** A commit that reached a branch of a repository. */
export interface BranchMerge {
  branch: string;
  repo: string;
  sha: string;
}

/**
 * A git remote as `host/path`, lowercased and without scheme, user, port or
 * `.git`, so the SSH and HTTPS forms of one repository compare equal. A local
 * path stays as it is, without a trailing slash or `.git`.
 */
export function repoIdentity(remote: string) {
  const text = remote.trim();
  const scp = /^(?:[^@/:]+@)?([^/:]+):(?!\/\/)(.+)$/u.exec(text);
  const url = scp ? undefined : URL.parse(text);
  const parts = scp
    ? { host: scp[1]!, path: scp[2]! }
    : url?.hostname
      ? { host: url.hostname, path: url.pathname }
      : undefined;
  const bare = (path: string) =>
    path.replace(/\/+$/u, '').replace(/\.git$/iu, '');
  if (!parts) return bare(text);
  return `${parts.host}/${bare(parts.path.replace(/^\/+/u, ''))}`.toLowerCase();
}

/** Whether `merge` landed on the branch the launcher takes updates from. */
export function mergesIntoUpdateSource(
  merge: Pick<BranchMerge, 'branch' | 'repo'>,
  source: UpdateSource,
) {
  return (
    merge.branch === source.branch &&
    repoIdentity(merge.repo) === repoIdentity(source.url)
  );
}

/**
 * The merge a job's delivery made: the runner found the delivered commit on
 * the job's base, after a merged pull request (`merged`) or a `direct` push.
 */
export function jobMerge(job: JobRecord): BranchMerge | undefined {
  const delivery = job.result?.delivery;
  const repo = job.request?.repo;
  const base = job.request?.base;
  if (!job.result?.pushed || !delivery?.sha || !repo || !base) return;
  if (delivery.merged || (delivery.mode === 'direct' && delivery.ref === base))
    return { repo, branch: base, sha: delivery.sha };
}
