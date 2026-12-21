/**
 * Who a job's commits are from: the project's commit identity, resolved on
 * the runner when the job starts, and the git hooks that add the
 * `Co-authored-by` trailer and check it before a push.
 */
import type {
  CommitIdentity,
  GitIdentity,
} from '@tsugimori/core/runner-protocol';

import { defaultCommitIdentity } from '@tsugimori/core/runner-protocol';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { run } from './backends.ts';

/** What a job commits as: the author and committer, and an optional co-author. */
export interface JobIdentity {
  author: GitIdentity;
  coAuthor?: GitIdentity;
  /** Why the job does not use the default, for the job result. */
  note?: string;
}

export class CommitIdentityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CommitIdentityError';
  }
}

/**
 * The global `user.name` and `user.email` of the machine the runner runs on,
 * read by the runner process (jobs in a container cannot see them). Empty
 * strings for a value that is not set.
 */
export async function readHostIdentity(
  read = async (key: string) => {
    const result = await run('git', ['config', '--global', key]).catch(
      () => undefined,
    );
    return result?.code === 0 ? result.stdout.trim() : '';
  },
): Promise<GitIdentity> {
  const [name, email] = await Promise.all([
    read('user.name'),
    read('user.email'),
  ]);
  return { name, email };
}

const sameEmail = (a: GitIdentity, b: GitIdentity) =>
  a.email.trim().toLowerCase() === b.email.trim().toLowerCase();

/**
 * Resolves a project's commit identity. A project that sets none uses
 * `defaultCommitIdentity`, or only the framework identity (with a note) when
 * the machine has no global identity; a project that names `host` explicitly
 * fails then. No co-author is added when both identities share an email.
 */
export function resolveJobIdentity({
  framework,
  host,
  option,
}: {
  framework: GitIdentity;
  host: GitIdentity;
  option: CommitIdentity | null;
}): JobIdentity {
  const value = option ?? defaultCommitIdentity;
  if (value !== 'framework' && (!host.name || !host.email)) {
    const missing = [!host.name && 'user.name', !host.email && 'user.email']
      .filter(Boolean)
      .join(' and ');
    const fix = `git config --global user.name "Your Name" && git config --global user.email you@example.com`;
    if (option)
      throw new CommitIdentityError(
        `The project's commit identity is ${value}, but the runner's machine has no global git ${missing}. Set it on that machine as the user that runs the runner: ${fix}`,
      );
    return {
      author: framework,
      note: `Committed as the runner's own git identity (${framework.name} <${framework.email}>) without a Co-authored-by trailer, because the runner's machine has no global git ${missing}. To add the machine's identity, set it there: ${fix}`,
    };
  }
  const [author, coAuthor] =
    value === 'framework'
      ? [framework]
      : value === 'host'
        ? [host]
        : value === 'framework+host'
          ? [framework, host]
          : [host, framework];
  return {
    author: author!,
    ...(coAuthor && !sameEmail(author!, coAuthor) && { coAuthor }),
  };
}

/**
 * Hook names git runs from `core.hooksPath`. The job's hooks directory
 * replaces the repository's, so each one runs the repository's own hook.
 */
export const gitHookNames = [
  'applypatch-msg',
  'pre-applypatch',
  'post-applypatch',
  'pre-commit',
  'pre-merge-commit',
  'prepare-commit-msg',
  'commit-msg',
  'post-commit',
  'pre-rebase',
  'post-checkout',
  'post-merge',
  'pre-push',
  'pre-receive',
  'update',
  'proc-receive',
  'post-receive',
  'post-update',
  'reference-transaction',
  'push-to-checkout',
  'pre-auto-gc',
  'post-rewrite',
  'sendemail-validate',
  'post-index-change',
] as const;

/**
 * The script behind every hook name. It finds the repository's own hooks
 * directory as git would without the job's `core.hooksPath`: the last
 * `core.hooksPath` outside the command line (`GIT_CONFIG_COUNT`), else
 * `<common dir>/hooks`, and runs the hook of the same name there.
 *
 * - `prepare-commit-msg` (which `--no-verify` does not skip) removes
 *   `Co-authored-by` lines with the co-author's email and adds the trailer
 *   once at the end, so amend, rebase, cherry-pick and squash keep exactly
 *   one; other co-authors stay.
 * - `pre-push` refuses a push whose new commits lack the trailer, and names
 *   them: those the remote has on no branch (its tracking refs, the base
 *   and the updated ref's old commit), so commits others pushed before are
 *   not checked. Notes refs (`refs/notes/*`) are not checked.
 *
 * Both act only while `TSUGIMORI_CO_AUTHOR` is set.
 */
export const hookScript = String.raw`#!/bin/sh
# Written by the Tsugimori runner for one job.
name=${'$'}{0##*/}
co_author=${'$'}{TSUGIMORI_CO_AUTHOR:-}
email=$(printf '%s' "$co_author" | sed -n 's/.*<\(.*\)>.*/\1/p')

own_hook() {
  dir=$(git config --type=path --show-scope --get-all core.hooksPath 2>/dev/null |
    awk -F '\t' '$1 != "command" { value = substr($0, length($1) + 2) } END { print value }')
  [ -n "$dir" ] || dir="$(git rev-parse --git-common-dir)/hooks"
  hook="$dir/$name"
  [ -f "$hook" ] && [ -x "$hook" ]
}

case $name in
prepare-commit-msg)
  if [ -n "$email" ]; then
    awk -v email="<$email>" 'BEGIN { email = tolower(email) }
      { line = tolower($0) }
      line ~ /^co-authored-by:/ && index(line, email) { next }
      { print }' "$1" > "$1.tsugimori" && cat "$1.tsugimori" > "$1" && rm -f "$1.tsugimori" || exit 1
    git interpret-trailers --in-place --if-exists addIfDifferent \
      --trailer "Co-authored-by: $co_author" "$1" || exit 1
  fi
  ;;
pre-push)
  input=$(cat)
  if [ -n "$email" ] && [ -n "${'$'}{TSUGIMORI_BASE_REF:-}" ]; then
    missing=
    remote=$1
    while read -r local_ref local_sha remote_ref remote_sha; do
      case $local_sha in '' | *[!0]*) ;; *) continue ;; esac
      # Notes, such as the record of passed checks, are not the job's commits.
      case $remote_ref in refs/notes/*) continue ;; esac
      [ -n "$local_sha" ] || continue
      # Only commits the push adds: none the remote has on any branch, as
      # its tracking refs and the ref being updated tell.
      known=
      case $remote_sha in *[!0]*)
        git cat-file -e "$remote_sha^{commit}" 2>/dev/null && known=$remote_sha ;;
      esac
      found=$(git log --format='%H%x09%(trailers:key=Co-authored-by,valueonly,separator=%x20)%x09%s' \
        "$local_sha" --not "$TSUGIMORI_BASE_REF" --remotes="$remote" $known -- |
        awk -F '\t' -v email="<$email>" 'NF && index(tolower($2), tolower(email)) == 0 { print "  " substr($1, 1, 12) " " $3 }') || exit 1
      [ -z "$found" ] || missing="$missing$found
"
    done <<EOF
$input
EOF
    if [ -n "$missing" ]; then
      printf '%s\n' \
        "Push stopped: these commits lack the Co-authored-by trailer the runner adds:" \
        "$missing" \
        "Rewrite them to add it, for example: git rebase --exec 'git commit --amend --no-edit' $TSUGIMORI_BASE_REF" >&2
      exit 1
    fi
  fi
  if own_hook; then
    if [ -n "$input" ]; then
      printf '%s\n' "$input" | "$hook" "$@"
    else
      "$hook" "$@" < /dev/null
    fi
    exit $?
  fi
  exit 0
  ;;
esac
if own_hook; then exec "$hook" "$@"; fi
exit 0
`;

/** Writes the job's hooks directory: one executable per hook name. */
export async function writeJobHooks(dir: string) {
  await mkdir(dir, { recursive: true });
  await Promise.all(
    gitHookNames.map(async (name) => {
      const file = join(dir, name);
      await writeFile(file, hookScript);
      await chmod(file, 0o755);
    }),
  );
}
