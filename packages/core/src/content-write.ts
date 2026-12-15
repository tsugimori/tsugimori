import type { Config } from '@tsugimori/config';
import type {
  ChatRef,
  ResourceRef,
  ToolDefinition,
} from '@tsugimori/plugin-sdk';
import type { ApprovalContinuation } from '@tsugimori/storage';

import { skillFrontmatter } from '@tsugimori/context';
import { pathId, withWorkspaceChanges } from '@tsugimori/plugin-sdk';
import { ToolFailure } from '@tsugimori/plugin-sdk';
import { isUtf8 } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs, { constants, lstatSync, realpathSync } from 'node:fs';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';

import type { ParallelWrites } from './parallel-writes.ts';

import { changeCard } from './change-card.ts';
import { permissionsFilename } from './operators.ts';
import { ruleWriteChecks } from './rule-checks.ts';
import { chatSettingsFilename, recordWorkspace } from './workspace-files.ts';

export const contentWriteAction = 'workspace.write';
export const rulesWriteAction = 'rules.write';

export function chatDirectory(workspace: string, chat: ChatRef) {
  return join(workspace, 'chats', pathId(chat.adapterId), pathId(chat.chatId));
}

const ruleDirectories = ['rules', 'skills'];
const protectedNames = [
  chatSettingsFilename,
  permissionsFilename,
  'agents.md',
  'memory.md',
  'tsugimori.json',
];

function pathKind(workdir: string, target: string) {
  const child = relative(workdir, target);
  const parts = child.split(sep);
  if (
    !child ||
    isAbsolute(child) ||
    parts.some(
      (part) =>
        part.startsWith('.') || protectedNames.includes(part.toLowerCase()),
    )
  )
    return;
  if (parts[0]?.toLowerCase() === 'memory') return;
  if (ruleDirectories.includes(parts[0]!) && parts.length > 1) return 'rules';
  if (!parts.some((part) => ruleDirectories.includes(part.toLowerCase())))
    return 'content';
}

// Ordinary content may use aliases to other ordinary files in this chat.
export function contentPath(workdir: string, path: string) {
  try {
    const spelling = path.startsWith(workdir + sep)
      ? path.slice(workdir.length + 1)
      : path;
    if (spelling.split(sep).some((part) => part.startsWith('.'))) return;
    const target = resolve(workdir, path);
    if (
      pathKind(workdir, target) !== 'content' ||
      realpathSync(workdir) !== workdir
    )
      return;
    const entry = lstatSync(target, { throwIfNoEntry: false });
    const canonical = entry
      ? realpathSync(target)
      : join(realpathSync(dirname(target)), basename(target));
    if (pathKind(workdir, canonical) !== 'content') return;
    if (entry && !lstatSync(canonical).isFile()) return;
    return canonical;
  } catch {
    return;
  }
}

/** The file a chat-relative rules/ or skills/ Markdown path names, without symlinks; undefined when not allowed. */
export function rulePath(workdir: string, path: string) {
  try {
    if (isAbsolute(path) || path.includes('\\')) return;
    const parts = path.split('/');
    if (parts.some((part) => !part || part.startsWith('.'))) return;
    const target = join(workdir, ...parts);
    if (
      !target.endsWith('.md') ||
      pathKind(workdir, target) !== 'rules' ||
      realpathSync(workdir) !== workdir
    )
      return;

    let entry = workdir;
    for (const part of parts) {
      entry = join(entry, part);
      const stat = lstatSync(entry, { throwIfNoEntry: false });
      if (!stat) break;
      if (entry === target ? !stat.isFile() : !stat.isDirectory()) return;
    }
    return target;
  } catch {
    return;
  }
}

export const maxContentBytes = 1_000_000;
type WriteAction = typeof contentWriteAction | typeof rulesWriteAction;
export type ContentWriteOutcome =
  | { error: string }
  | { path: string }
  | { commitSha?: string; paths: string[] }
  | { stale: string };

export function isContentWrite(action: string): action is WriteAction {
  return action === contentWriteAction || action === rulesWriteAction;
}

function writeTarget(
  workspace: string,
  chat: ChatRef,
  action: WriteAction,
  args: unknown,
) {
  if (!args || typeof args !== 'object') return;
  const {
    path,
    text,
    delete: removing,
  } = args as {
    delete?: unknown;
    path?: unknown;
    text?: unknown;
  };
  const rules = action === rulesWriteAction;
  if (
    typeof path !== 'string' ||
    !path ||
    path.length > 1024 ||
    (typeof text === 'string'
      ? removing !== undefined ||
        (rules && Buffer.byteLength(text) > maxContentBytes)
      : !rules || text !== undefined || removing !== true)
  )
    return;
  const workdir = chatDirectory(realpathSync(workspace), chat);
  const lookup = rules ? rulePath : contentPath;
  const target = lookup(workdir, path);
  if (!target) return;
  const parts = path.split('/');
  if (
    rules &&
    parts[0] === 'skills' &&
    parts.at(-1) === 'SKILL.md' &&
    typeof text === 'string'
  ) {
    if (parts.length !== 3) throw skillFrontmatterError();
    checkSkillFrontmatter(text, parts[1]!);
  }
  return { path, target, workdir, lookup, text: text as string | undefined };
}

/**
 * The checked target of a `rules.write` request with `{ path, text }` or
 * `{ path, delete: true }`; undefined when the path or arguments are not
 * allowed. Throws a ToolFailure for a skill without valid frontmatter.
 */
export function rulesWriteTarget(
  workspace: string,
  chat: ChatRef,
  args: unknown,
) {
  return writeTarget(workspace, chat, rulesWriteAction, args);
}

function skillFrontmatterError() {
  return new ToolFailure(
    'Use skills/<name>/SKILL.md with YAML frontmatter containing the lowercase-hyphenated folder name, a one-line description and optionally a tools line of comma-separated tool names',
  );
}

export function checkSkillFrontmatter(text: string, name: string) {
  if (!skillFrontmatter(text, name)) throw skillFrontmatterError();
}

/**
 * The approval card content for a content write: the file's original and new
 * text at each changed place, the content of a new file, or the path of a
 * deleted one.
 */
export function contentWriteCard(
  workspace: string,
  chat: ChatRef,
  action: string,
  args: unknown,
  locale: Config['locale'],
  redact: (text: string) => string,
) {
  if (!isContentWrite(action)) return;
  const write = writeTarget(workspace, chat, action, args);
  if (!write) return;
  const { target, text, workdir } = write;
  let before: null | string | undefined;
  try {
    const entry = lstatSync(target, { throwIfNoEntry: false });
    if (entry) {
      const bytes =
        entry.isFile() && entry.size <= maxContentBytes
          ? fs.readFileSync(target)
          : undefined;
      before = bytes && isUtf8(bytes) ? bytes.toString('utf8') : null;
    }
  } catch {
    before = null;
  }
  const path = relative(workdir, target).split(sep).join('/');
  // These cards stay in the requesting chat, so they hide secrets.
  return changeCard({
    context: true,
    files: [{ path, before, after: text }],
    locale,
    redact,
    noun:
      action === contentWriteAction
        ? 'file'
        : path.startsWith('skills/')
          ? 'skill'
          : 'rule',
  });
}

export function contentWriteApproval(
  workspace: string,
  chat: ChatRef,
  { action, resource }: { action: string; resource: ResourceRef },
  continuation: ApprovalContinuation | null | undefined,
) {
  if (
    !isContentWrite(action) ||
    continuation?.kind !== 'tool' ||
    continuation.name !== action ||
    resource.type !== 'path'
  )
    return false;
  try {
    const write = writeTarget(workspace, chat, action, continuation.args);
    return write !== undefined && write.target === resource.path;
  } catch {
    return false;
  }
}

function sameFile(a: fs.Stats | undefined, b: fs.Stats | undefined) {
  return a?.dev === b?.dev && a?.ino === b?.ino;
}

export function stageContent(path: string, text: string | undefined) {
  const original = lstatSync(path, { throwIfNoEntry: false });
  if (original && !original.isFile())
    throw new Error('Expected a plain content file');
  const temporary = join(dirname(path), `.tsugimori-${randomUUID()}`);
  const pending = `${temporary}.new`;
  const backup = `${temporary}.previous`;
  let replacement: fs.Stats | undefined;
  let backedUp = false;
  let applied = false;
  const clean = () => {
    if (replacement) fs.rmSync(pending, { force: true });
    if (backedUp) fs.rmSync(backup, { force: true });
  };
  try {
    if (text !== undefined) replacement = writeTemporaryContent(pending, text);
    if (original && replacement) {
      fs.linkSync(path, backup);
      backedUp = true;
      if (!sameFile(original, lstatSync(backup)))
        throw new Error('Content file changed during the write');
    }
  } catch (error) {
    clean();
    throw error;
  }
  return {
    apply() {
      if (!sameFile(original, lstatSync(path, { throwIfNoEntry: false })))
        throw new Error('Content file changed during the write');
      if (replacement) {
        const staged = lstatSync(pending);
        if (!sameFile(staged, replacement) || staged.nlink !== 1)
          throw new Error('Expected a plain content file');
        fs.renameSync(pending, path);
      } else if (original) {
        fs.renameSync(path, backup);
        backedUp = true;
      }
      applied = true;
    },
    rollback() {
      if (!applied) return;
      if (!sameFile(replacement, lstatSync(path, { throwIfNoEntry: false })))
        throw new Error('Content file changed during rollback');
      if (backedUp) fs.renameSync(backup, path);
      else if (replacement) fs.unlinkSync(path);
    },
    clean,
  };
}

function writeTemporaryContent(pending: string, text: string) {
  const fd = fs.openSync(
    pending,
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      constants.O_NOFOLLOW,
    0o600,
  );
  try {
    fs.writeFileSync(fd, text);
    return fs.fstatSync(fd);
  } catch (error) {
    fs.rmSync(pending, { force: true });
    throw error;
  } finally {
    fs.closeSync(fd);
  }
}

function changeFile(
  anchor: string,
  target: string,
  text: string | undefined,
  current: () => boolean,
) {
  const check = () => {
    if (!current()) throw new Error('Content write is no longer authorized');
  };
  check();
  const staged = stageContent(join(anchor, basename(target)), text);
  try {
    check();
    staged.apply();
    check();
  } catch (error) {
    staged.rollback();
    throw error;
  } finally {
    staged.clean();
  }
}

// The subprocess uses its working directory as the anchor on systems
// without directory descriptors addressable through /proc/self/fd.
export function writeContentFromCwd(
  workdir: string,
  path: string,
  target: string,
  text: string | null,
  rules: boolean,
) {
  const lookup = rules ? rulePath : contentPath;
  changeFile(
    '.',
    target,
    text ?? undefined,
    () =>
      lookup(workdir, path) === target && realpathSync('.') === dirname(target),
  );
}

export function withLinuxContentDirectories<T>(
  workdir: string,
  current: () => boolean,
  change: (anchor: (path: string, create?: boolean) => string) => T,
) {
  const directories = new Map<string, number>();
  const created: string[] = [];
  const anchorDirectory = (path: string, create = false): string => {
    const cached = directories.get(path);
    if (cached !== undefined) return `/proc/self/fd/${cached}`;
    const flags = constants.O_DIRECTORY | constants.O_NOFOLLOW;
    const parent = dirname(path);
    const anchor =
      path === workdir ? undefined : anchorDirectory(parent, create);
    const entry = anchor ? join(anchor, basename(path)) : path;
    if (!current() || (anchor && realpathSync(anchor) !== parent))
      throw new Error('Content write is no longer authorized');
    let directory;
    try {
      directory = fs.openSync(entry, flags);
    } catch (error) {
      if (
        !create ||
        !anchor ||
        !(error instanceof Error) ||
        !('code' in error) ||
        error.code !== 'ENOENT'
      )
        throw error;
      fs.mkdirSync(entry);
      created.push(entry);
      directory = fs.openSync(entry, flags);
    }
    directories.set(path, directory);
    return `/proc/self/fd/${directory}`;
  };

  try {
    return change(anchorDirectory);
  } catch (error) {
    for (const path of created.reverse()) {
      try {
        fs.rmdirSync(path);
      } catch {
        // A concurrent editor may have populated or removed the directory.
      }
    }
    throw error;
  } finally {
    for (const directory of directories.values()) fs.closeSync(directory);
  }
}

const pathSchema = { type: 'string', minLength: 1, maxLength: 1024 };
const textSchema = { type: 'string', maxLength: maxContentBytes };

function writeTool(
  workspace: string,
  action: WriteAction,
  record?: () => boolean,
  parallelWrites?: Pick<ParallelWrites, 'check' | 'saw'>,
): ToolDefinition {
  const rules = action === rulesWriteAction;
  const resolveTarget = (chat: ChatRef, args: unknown) => {
    const write = writeTarget(workspace, chat, action, args);
    if (!write)
      throw new Error(
        rules
          ? 'Use a chat-relative Markdown path under rules/ or skills/, with no symlinks and at most 1 MB of UTF-8 text'
          : 'Expected a plain content file in this chat',
      );
    return write;
  };
  return {
    name: action,
    deferred: {
      summary: rules
        ? 'Add, change, or delete this chat’s rules and skills (e.g. "always answer in English here", "remember to do it this way from now on", "make this a skill").'
        : 'Write a content file in this chat workspace with approval (e.g. "save this to the shared folder", "update the menu file").',
    },
    description: rules
      ? 'Create or replace a Markdown file in this chat’s rules/ or skills/ with a chat-relative path and at most 1 MB of UTF-8 text. In skills/<name>/SKILL.md, start text with YAML frontmatter (--- delimiters, name matching the lowercase-hyphenated folder, and a one-line description of when to use it), then write the procedure. Use path and delete: true to remove a file. Changes may require approval. New rules and skills apply on the next turn. ' +
        ruleWriteChecks
      : 'Request approval to write a UTF-8 content file in this chat workspace. Its parent directory must already exist. Use rules.write for chat rules and skills.',
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: pathSchema,
        text: textSchema,
        ...(rules && { delete: { const: true, type: 'boolean' } }),
      },
      required: rules ? ['path'] : ['path', 'text'],
      ...(rules && {
        oneOf: [{ required: ['text'] }, { required: ['delete'] }],
      }),
    },
    permission: {
      action,
      resource: (args, { chat }) => ({
        type: 'path',
        path: resolveTarget(chat, args).target,
      }),
    },
    run: async (args, task) => {
      const { path, target, text, workdir, lookup } = resolveTarget(
        task.chat,
        args,
      );
      const parent = dirname(target);
      const current = () =>
        !task.signal.aborted &&
        task.approvalCurrent?.() !== false &&
        lookup(workdir, path) === target;
      const write = async () => {
        if (!current())
          throw new Error('Content write is no longer authorized');
        if (text === undefined && !lstatSync(target, { throwIfNoEntry: false }))
          return;
        await parallelWrites?.check(task.taskId, target);
        const createParents = rules && text !== undefined;
        if (process.platform === 'linux') {
          withLinuxContentDirectories(workdir, current, (anchorDirectory) => {
            const anchor = anchorDirectory(parent, createParents);
            changeFile(
              anchor,
              target,
              text,
              () => current() && realpathSync(anchor) === parent,
            );
          });
        } else {
          if (createParents) fs.mkdirSync(parent, { recursive: true });
          const result = spawnSync(
            process.execPath,
            [
              '--input-type=module',
              '--eval',
              `
              import { readFileSync } from 'node:fs';
              const { writeContentFromCwd } = await import(process.argv[1]);
              writeContentFromCwd(...JSON.parse(readFileSync(0, 'utf8')));
              `,
              import.meta.url,
            ],
            {
              cwd: parent,
              input: JSON.stringify([
                workdir,
                path,
                target,
                text ?? null,
                rules,
              ]),
              stdio: ['pipe', 'ignore', 'ignore'],
            },
          );
          if (result.status !== 0)
            throw new Error('Content write is no longer authorized');
        }
        await parallelWrites?.saw(task.taskId, target);
        if (record?.())
          await recordWorkspace(
            workdir,
            task.principal.userId,
            relative(workdir, target),
          );
      };
      if (rules) await withWorkspaceChanges(workdir, write);
      else await write();
      return { path };
    },
  };
}

export function contentWriteTool(workspace: string) {
  return writeTool(workspace, contentWriteAction);
}

export function rulesWriteTool(
  workspace: string,
  record: () => boolean,
  parallelWrites?: Pick<ParallelWrites, 'check' | 'saw'>,
) {
  return writeTool(workspace, rulesWriteAction, record, parallelWrites);
}
