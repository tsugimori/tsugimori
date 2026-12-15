import type { Config } from '@tsugimori/config';
import type { PrincipalRef, ToolDefinition } from '@tsugimori/plugin-sdk';
import type {
  ApprovalRecord,
  Store,
  WorkspaceEditReview,
} from '@tsugimori/storage';
import type { Tracer } from '@tsugimori/trace';
import type { DiffEntry } from 'node:util';

import { platformGuidesDirectory } from '@tsugimori/context';
import { withWorkspaceChanges } from '@tsugimori/plugin-sdk';
import { ToolFailure } from '@tsugimori/plugin-sdk';
import { isUtf8 } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs, { constants, lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { diff } from 'node:util';

import type { ChangeNoun, FileChange } from './change-card.ts';

import { changeCard } from './change-card.ts';
import {
  checkSkillFrontmatter,
  maxContentBytes,
  stageContent,
  withLinuxContentDirectories,
} from './content-write.ts';
import { recordWorkspaceEdit } from './workspace-files.ts';

export const workspaceEditAction = 'workspace.edit';
export const workspaceEditOwnerOnly =
  'Only the owner can change workspace guidelines';

type Change = { path: string } & (
  | { text: string }
  | { edits: { new: string; old: string }[] }
  | { delete: true }
);

interface EditArgs {
  changes: Change[];
  summary: string;
}

type EditSnapshot = Pick<WorkspaceEditReview, 'hashes' | 'root'>;

type DirectoryAccess = <T>(
  parent: string,
  create: boolean,
  operation: (anchor: string) => T,
  verify?: boolean,
) => T;

class StaleWorkspaceEdit extends Error {
  readonly path: string;

  constructor(path: string) {
    super('The workspace guidelines changed after the approval was requested');
    this.path = path;
  }
}

function checkedTargets(root: string, args: EditArgs) {
  if (
    !args.summary.trim() ||
    /[\r\n\u0085\u2028\u2029\0]/u.test(args.summary) ||
    !args.summary.isWellFormed()
  )
    throw new ToolFailure('Supply a one-line summary for the workspace edit');
  const paths = new Set<string>();
  return args.changes.map((change) => {
    const { path } = change;
    if (paths.has(path))
      throw new ToolFailure(`Duplicate workspace path ${JSON.stringify(path)}`);
    paths.add(path);
    const parts = path.split('/');
    const [first, second] = parts;
    const createParents =
      (first === 'skills' && parts.length >= 3) ||
      (first === 'references' && parts.length >= 2);
    if (
      isAbsolute(path) ||
      !path.isWellFormed() ||
      path.includes('\\') ||
      path.includes('\0') ||
      parts.some((part) => !part || part.startsWith('.')) ||
      (!createParents &&
        !(
          parts.length === 1 &&
          ['AGENTS.md', 'SOUL.md', 'WORDING.md'].includes(path)
        ) &&
        !(
          first === platformGuidesDirectory &&
          parts.length === 2 &&
          second!.endsWith('.md')
        ))
    )
      throw new ToolFailure(
        `Workspace guideline path is not allowed: ${JSON.stringify(path)}`,
      );
    return {
      change,
      createParents,
      parent: join(root, ...parts.slice(0, -1)),
      name: basename(path),
      skill:
        first === 'skills' && parts.length === 3 && parts[2] === 'SKILL.md'
          ? second
          : undefined,
    };
  });
}

type Target = ReturnType<typeof checkedTargets>[number];

function missing(error: unknown) {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

function readTarget(target: Target, within: DirectoryAccess) {
  try {
    return within(target.parent, false, (anchor) => {
      const file = join(anchor, target.name);
      const entry = lstatSync(file);
      if (!entry.isFile()) throw new Error('Expected a plain file');
      const fd = fs.openSync(
        file,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        const opened = fs.fstatSync(fd);
        if (
          !opened.isFile() ||
          entry.dev !== opened.dev ||
          entry.ino !== opened.ino
        )
          throw new Error('Expected a plain file');
        if (opened.size > maxContentBytes) throw new Error('File exceeds 1 MB');
        const buffer = Buffer.allocUnsafe(maxContentBytes + 1);
        let length = 0;
        while (length < buffer.length) {
          const count = fs.readSync(
            fd,
            buffer,
            length,
            buffer.length - length,
            null,
          );
          if (!count) break;
          length += count;
        }
        if (length > maxContentBytes) throw new Error('File exceeds 1 MB');
        const bytes = buffer.subarray(0, length);
        if (!isUtf8(bytes)) throw new Error('File is not UTF-8');
        return bytes.toString('utf8');
      } finally {
        fs.closeSync(fd);
      }
    });
  } catch (error) {
    if (!missing(error)) throw error;
  }
}

function hash(text: string | undefined) {
  return text === undefined
    ? null
    : createHash('sha256').update(text).digest('hex');
}

function newContent(target: Target, previous: string | undefined) {
  const { change, skill } = target;
  if ('delete' in change) return;
  const path = JSON.stringify(change.path);
  let text: string;
  if ('text' in change) text = change.text;
  else {
    if (previous === undefined)
      throw new ToolFailure(`${path}, edit 1: the file does not exist`);
    text = previous;
    for (const [index, { old, new: replacement }] of change.edits.entries()) {
      const fail = (reason: string) =>
        new ToolFailure(`${path}, edit ${index + 1}: ${reason}`);
      if (!old.isWellFormed() || !replacement.isWellFormed())
        throw fail('old and new must be valid UTF-8');
      const offset = text.indexOf(old);
      if (offset === -1) throw fail('old was not found');
      if (old ? text.indexOf(old, offset + 1) !== -1 : text.length !== 0)
        throw fail('old occurs more than once');
      text =
        text.slice(0, offset) + replacement + text.slice(offset + old.length);
    }
  }
  if (!text.isWellFormed() || Buffer.byteLength(text) > maxContentBytes)
    throw new ToolFailure(`Use at most 1 MB of UTF-8 text for ${path}`);
  if (skill) checkSkillFrontmatter(text, skill);
  return text;
}

function withDirectories<T>(
  root: string,
  current: () => boolean,
  visit: (within: DirectoryAccess) => T,
  subprocess = false,
) {
  const check = () => {
    if (!current()) throw new Error('Workspace edit is no longer authorized');
  };
  if (process.platform === 'linux')
    return withLinuxContentDirectories(root, current, (directory) =>
      visit((parent, create, operation, verify = true) => {
        const anchor = directory(parent, create);
        if (verify && realpathSync(anchor) !== parent)
          throw new Error('Workspace directory changed');
        return operation(anchor);
      }),
    );

  const created: string[] = [];
  const enter = (parent: string, create: boolean) => {
    if (subprocess) {
      process.chdir(root);
      if (realpathSync('.') !== root)
        throw new Error('Workspace directory changed');
    }
    let path = root;
    const child = relative(root, parent);
    for (const part of child ? child.split(sep) : []) {
      const next = join(path, part);
      const entry = subprocess ? part : next;
      if (create && !lstatSync(entry, { throwIfNoEntry: false })) {
        fs.mkdirSync(entry);
        created.push(next);
      }
      if (!lstatSync(entry).isDirectory())
        throw new Error('Expected a plain workspace directory');
      if (subprocess) {
        process.chdir(entry);
        if (realpathSync('.') !== next)
          throw new Error('Workspace directory changed');
      }
      path = next;
    }
    const anchor = subprocess ? '.' : parent;
    if (realpathSync(anchor) !== parent)
      throw new Error('Workspace directory changed');
    return anchor;
  };

  try {
    return visit((parent, create, operation, verify = true) => {
      if (verify) check();
      return operation(enter(parent, create));
    });
  } catch (error) {
    for (const path of created.reverse()) {
      try {
        enter(dirname(path), false);
        fs.rmdirSync(basename(path));
      } catch {
        // Leave directories that another writer has populated or moved.
      }
    }
    throw error;
  }
}

function lines(text: string | undefined) {
  return text?.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

export function unifiedDiff(
  path: string,
  previous: string | undefined,
  text: string | undefined,
) {
  if (previous === text) return `${JSON.stringify(path)} (unchanged)`;
  const before = lines(previous);
  const after = lines(text);
  let prefix = 0;
  while (prefix < before.length && before[prefix] === after[prefix]) prefix++;
  let suffix = 0;
  while (
    prefix + suffix < Math.min(before.length, after.length) &&
    before.at(-1 - suffix) === after.at(-1 - suffix)
  )
    suffix++;
  const removed = before.slice(prefix, before.length - suffix);
  const added = after.slice(prefix, after.length - suffix);
  const prefixStart = Math.max(0, prefix - 3);
  const leading = before.slice(prefixStart, prefix);
  const trailing = before.slice(
    before.length - suffix,
    before.length - suffix + 3,
  );
  const quote = (name: string) =>
    /[\s\p{Cc}"]/u.test(name) ? JSON.stringify(name) : name;
  const oldPath = quote('a/' + path);
  const newPath = quote('b/' + path);
  const output = [
    `--- ${previous === undefined ? '/dev/null' : oldPath}`,
    `+++ ${text === undefined ? '/dev/null' : newPath}`,
  ];
  const range = (line: number, count: number) =>
    `${count ? line + 1 : line},${count}`;
  const hunkHeader = (
    oldLine: number,
    oldCount: number,
    newLine: number,
    newCount: number,
  ) => `@@ -${range(oldLine, oldCount)} +${range(newLine, newCount)} @@`;
  const render = (lines: string[], mark: string) =>
    lines.length
      ? mark +
        lines.join(mark) +
        (lines.at(-1)!.endsWith('\n') ? '' : '\n\\ No newline at end of file\n')
      : '';
  if (!removed.length && !added.length) return output.join('\n');
  // Bound the work of Myers diff for files with many changed lines.
  if (
    !removed.length ||
    !added.length ||
    removed.length + added.length > 2000
  ) {
    const context = leading.length + trailing.length;
    output.push(
      hunkHeader(
        prefixStart,
        context + removed.length,
        prefixStart,
        context + added.length,
      ),
    );
    return (
      output.join('\n') +
      '\n' +
      render(leading, ' ') +
      render(removed, '-') +
      render(added, '+') +
      render(trailing, ' ')
    ).slice(0, -1);
  }

  const context = (line: string): DiffEntry => [0, line];
  const entries = [
    ...leading.map(context),
    ...diff(removed, added),
    ...trailing.map(context),
  ];
  const hunks: { end: number; start: number }[] = [];
  for (const [index, [operation]] of entries.entries()) {
    if (!operation) continue;
    const start = Math.max(0, index - 3);
    const end = Math.min(entries.length, index + 4);
    const last = hunks.at(-1);
    if (last && start <= last.end) last.end = end;
    else hunks.push({ start, end });
  }
  let offset = 0;
  let oldLine = prefixStart;
  let newLine = prefixStart;
  for (const { start, end } of hunks) {
    while (offset < start) {
      oldLine++;
      newLine++;
      offset++;
    }
    const hunk = entries.slice(start, end);
    const oldCount = hunk.filter(([operation]) => operation !== -1).length;
    const newCount = hunk.filter(([operation]) => operation !== 1).length;
    output.push(hunkHeader(oldLine, oldCount, newLine, newCount));
    for (const [operation, line] of hunk) {
      const prefix = operation === 1 ? '-' : operation === -1 ? '+' : ' ';
      output.push(prefix + line.replace(/\n$/u, ''));
      if (!line.endsWith('\n')) output.push('\\ No newline at end of file');
    }
    oldLine += oldCount;
    newLine += newCount;
    offset = end;
  }
  return output.join('\n');
}

export function prepareWorkspaceEdit(
  workspace: string,
  args: unknown,
): { files: FileChange[]; review: WorkspaceEditReview } {
  const edit = args as EditArgs;
  const root = realpathSync(workspace);
  const targets = checkedTargets(root, edit);
  return withDirectories(
    root,
    () => realpathSync(workspace) === root,
    (within) => {
      const originals: (string | undefined)[] = [];
      const diffs: string[] = [];
      const files: FileChange[] = [];
      for (const target of targets) {
        const { change, createParents, parent } = target;
        let previous;
        try {
          previous = readTarget(target, within);
          if (!createParents && !('delete' in change))
            within(parent, false, () => {});
        } catch {
          throw new ToolFailure(
            `Use a plain workspace file with no symlinks and at most 1 MB of UTF-8 text: ${JSON.stringify(change.path)}`,
          );
        }
        const text = newContent(target, previous);
        originals.push(previous);
        diffs.push(unifiedDiff(change.path, previous, text));
        files.push({ path: change.path, before: previous, after: text });
      }
      const writing = targets.filter(({ change }) => !('delete' in change));
      for (const { change } of writing) {
        if (
          targets.some(
            (target, index) =>
              target.change.path.startsWith(change.path + '/') &&
              (!('delete' in target.change) || originals[index] !== undefined),
          )
        )
          throw new ToolFailure(
            `Conflicting workspace path ${JSON.stringify(change.path)}`,
          );
      }
      return { review: { root, hashes: originals.map(hash), diffs }, files };
    },
  );
}

/**
 * The text of a workspace guideline file at a path `workspace.edit` may
 * change, for read-only use; undefined when the file does not exist. Throws a
 * ToolFailure for a path that is not allowed, and an error for a symlink, a
 * file over 1 MB or text that is not UTF-8.
 */
export function readWorkspaceGuideline(workspace: string, path: string) {
  const root = realpathSync(workspace);
  const [target] = checkedTargets(root, {
    summary: 'read',
    changes: [{ path, delete: true }],
  });
  return withDirectories(
    root,
    () => realpathSync(workspace) === root,
    (within) => readTarget(target!, within),
  );
}

/**
 * The approval card content: the summary, then each changed place as its
 * original and new text. The review keeps the diffs for the records.
 */
export function workspaceEditCard(
  args: unknown,
  files: readonly FileChange[],
  locale: Config['locale'],
) {
  const { summary } = args as EditArgs;
  const nouns = new Set(
    files.map(({ path }): ChangeNoun => {
      const [first] = path.split('/');
      if (first === 'skills') return 'skill';
      if (first === 'references') return 'reference';
      return 'guideline';
    }),
  );
  // Workspace edit cards go to the owner, so they show the context of each place.
  return changeCard({
    context: true,
    files,
    locale,
    noun: nouns.size === 1 ? [...nouns][0]! : 'files',
    summary,
  });
}

export function isWorkspaceEditApproval(
  approval: Pick<ApprovalRecord, 'action' | 'continuation' | 'resource'>,
) {
  return (
    approval.action === workspaceEditAction &&
    approval.resource.type === 'global' &&
    approval.continuation?.kind === 'tool' &&
    approval.continuation.name === workspaceEditAction &&
    approval.continuation.workspaceEdit !== undefined
  );
}

function applyWorkspaceEdit(
  review: EditSnapshot,
  args: EditArgs,
  requester: string,
  current: () => boolean,
  subprocess = false,
) {
  const { root } = review;
  const targets = checkedTargets(root, args);
  return withDirectories(
    root,
    current,
    (within) => {
      const read = (target: Target, expected: string | null) => {
        let previous;
        try {
          previous = readTarget(target, within);
        } catch {
          throw new StaleWorkspaceEdit(target.change.path);
        }
        if (hash(previous) !== expected)
          throw new StaleWorkspaceEdit(target.change.path);
        return previous;
      };
      const changes = targets.flatMap((target, index) => {
        const expected = review.hashes[index]!;
        const previous = read(target, expected);
        const text = newContent(target, previous);
        return previous === text ? [] : [{ target, text, expected }];
      });
      const staged: {
        expected: string | null;
        file: ReturnType<typeof stageContent>;
        target: Target;
      }[] = [];
      const paths = changes.map(({ target }) => target.change.path);
      const check = () => {
        if (!current())
          throw new Error('Workspace edit is no longer authorized');
      };
      try {
        for (const { target, text, expected } of changes) {
          check();
          const file = within(
            target.parent,
            target.createParents && text !== undefined,
            (anchor) => stageContent(join(anchor, target.name), text),
          );
          staged.push({ target, expected, file });
        }
        for (const { target, expected, file } of staged) {
          check();
          read(target, expected);
          within(target.parent, false, () => file.apply());
        }
        check();
        return {
          paths,
          commitSha: recordWorkspaceEdit(root, requester, args.summary, paths),
        };
      } catch (error) {
        const rollbackErrors: unknown[] = [];
        for (const { target, file } of staged.toReversed()) {
          try {
            within(target.parent, false, () => file.rollback(), false);
          } catch (rollbackError) {
            rollbackErrors.push(rollbackError);
          }
        }
        if (rollbackErrors.length) {
          // Leave backups available when a directory or target was moved externally.
          staged.length = 0;
          throw new AggregateError(
            rollbackErrors,
            'Could not restore all workspace edit files',
            { cause: error },
          );
        }
        throw error;
      } finally {
        for (const { target, file } of staged)
          within(target.parent, false, () => file.clean(), false);
      }
    },
    subprocess,
  );
}

// Keep path-relative operations anchored in the subprocess working directory.
export function workspaceEditFromCwd(
  review: EditSnapshot,
  args: EditArgs,
  requester: string,
) {
  try {
    return applyWorkspaceEdit(review, args, requester, () => true, true);
  } catch (error) {
    if (error instanceof StaleWorkspaceEdit) return { stale: error.path };
    throw error;
  }
}

const string = { type: 'string' };

export function workspaceEditTool(
  workspace: string,
  isOwner: (principal: PrincipalRef) => boolean,
  store: Store,
  trace: Tracer,
  isWorkspaceOperator: (principal: PrincipalRef) => boolean,
): ToolDefinition {
  const ensureOwner = (principal: PrincipalRef) => {
    if (!isOwner(principal)) throw new ToolFailure(workspaceEditOwnerOnly);
  };
  return {
    name: workspaceEditAction,
    deferred: {
      summary:
        'Owner only. Change workspace-wide guideline files such as AGENTS.md, SOUL.md, WORDING.md, or shared skills (e.g. "change how you talk everywhere", "update your personality").',
    },
    description:
      'Request owner approval to change 1–20 workspace guideline files in one batch. Owner only. Use a one-line summary and one text replacement, list of exact edits, or deletion per workspace-relative path. Allowed paths are AGENTS.md, SOUL.md, WORDING.md, skills/<name>/**, platform-guides/*.md and references/**. Changes apply on the next turn. Check each rule or skill first as rules.write describes.',
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['summary', 'changes'],
      properties: {
        summary: { ...string, minLength: 1 },
        changes: {
          type: 'array',
          minItems: 1,
          maxItems: 20,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['path'],
            properties: {
              path: { ...string, minLength: 1 },
              text: string,
              edits: {
                type: 'array',
                minItems: 1,
                maxItems: 20,
                items: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['old', 'new'],
                  properties: { old: string, new: string },
                },
              },
              delete: { type: 'boolean', const: true },
            },
            oneOf: [
              { required: ['text'] },
              { required: ['edits'] },
              { required: ['delete'] },
            ],
          },
        },
      },
    },
    permission: {
      action: workspaceEditAction,
      authorize: ({ principal }) => ensureOwner(principal),
      resource: () => ({ type: 'global' }),
    },
    run: async (args, task) => {
      ensureOwner(task.principal);
      const approval = task.approval?.id && store.getApproval(task.approval.id);
      // The card can be in the owner's DM on another platform than the
      // request: the requester is checked on the requesting chat's platform
      // and the approver on the card's platform.
      const decider = approval && {
        adapterId: approval.adapterId,
        userId: approval.decidedBy ?? '',
      };
      if (
        !approval ||
        !decider ||
        approval.status !== 'approved' ||
        !isWorkspaceEditApproval(approval) ||
        approval.continuation?.kind !== 'tool' ||
        approval.requester !== task.principal.userId ||
        store.getTask(approval.taskId)?.adapterId !==
          task.principal.adapterId ||
        !(isOwner(decider) || isWorkspaceOperator(decider)) ||
        !task.approvalCurrent
      )
        throw new ToolFailure(
          'Workspace guidelines require approval from the owner or a workspace operator',
        );
      const review = approval.continuation.workspaceEdit!;
      const edit = args as EditArgs;
      const attrs = {
        taskId: task.taskId,
        approvalId: approval.id,
        paths: JSON.stringify(edit.changes.map(({ path }) => path)),
        commitSha: null as string | null,
      };
      return trace.span(workspaceEditAction, attrs, async () =>
        withWorkspaceChanges(review.root, async () => {
          const current = () =>
            !task.signal.aborted &&
            task.approvalCurrent?.() === true &&
            realpathSync(workspace) === review.root;
          try {
            if (!current())
              throw new Error('Workspace edit is no longer authorized');
            let result;
            if (process.platform === 'linux')
              result = applyWorkspaceEdit(
                review,
                edit,
                approval.requester,
                current,
              );
            else {
              const child = spawnSync(
                process.execPath,
                [
                  '--input-type=module',
                  '--eval',
                  `
                  import { readFileSync } from 'node:fs';
                  const { workspaceEditFromCwd } = await import(process.argv[1]);
                  console.log(JSON.stringify(workspaceEditFromCwd(...JSON.parse(readFileSync(0, 'utf8')))));
                  `,
                  import.meta.url,
                ],
                {
                  cwd: review.root,
                  encoding: 'utf8',
                  input: JSON.stringify([
                    { root: review.root, hashes: review.hashes },
                    edit,
                    approval.requester,
                  ]),
                  stdio: ['pipe', 'pipe', 'ignore'],
                },
              );
              if (child.status !== 0) throw new Error('Workspace edit failed');
              result = JSON.parse(child.stdout) as ReturnType<
                typeof workspaceEditFromCwd
              >;
            }
            if ('stale' in result) throw new StaleWorkspaceEdit(result.stale);
            attrs.commitSha = result.commitSha ?? null;
            return result;
          } catch (error) {
            if (error instanceof StaleWorkspaceEdit)
              return { stale: error.path };
            // Git and filesystem errors can include file contents or private paths,
            // so only the task record gets the cause.
            throw new ToolFailure('The workspace edit could not be completed', {
              cause: error,
            });
          }
        }),
      );
    },
  };
}
