import type {
  ChatRef,
  ResourceRef,
  ToolDefinition,
} from '@tsugimori/plugin-sdk';
import type { ApprovalContinuation } from '@tsugimori/storage';

import { pathId, skillDescription } from '@tsugimori/context';
import { ToolFailure } from '@tsugimori/plugin-sdk';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs, { constants, lstatSync, realpathSync } from 'node:fs';
import { open } from 'node:fs/promises';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';

import { permissionsFilename } from './operators.ts';
import { recordWorkspace, withWorkspaceChanges } from './workspace-files.ts';

export const contentWriteAction = 'workspace.write';
export const rulesWriteAction = 'rules.write';

export function chatDirectory(workspace: string, chat: ChatRef) {
  return join(workspace, 'chats', pathId(chat.adapterId), pathId(chat.chatId));
}

const ruleDirectories = ['rules', 'skills'];
const protectedNames = [
  'agents.json',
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

function rulePath(workdir: string, path: string) {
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

const maxBytes = 1_000_000;
type WriteAction = typeof contentWriteAction | typeof rulesWriteAction;
type WriteArgs =
  { path: string; text: string } | { delete: true; path: string };
export type ContentWriteOutcome = { error: string } | { path: string };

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
      ? removing !== undefined || (rules && Buffer.byteLength(text) > maxBytes)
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
    typeof text === 'string' &&
    (parts.length !== 3 || !skillDescription(text, parts[1]!))
  )
    throw new ToolFailure(
      'Use skills/<name>/SKILL.md with YAML frontmatter containing the lowercase-hyphenated folder name and a one-line description',
    );
  return { path, target, workdir, lookup, text: text as string | undefined };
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

function replaceContent(
  anchor: string,
  target: string,
  text: string,
  current: () => boolean,
) {
  const unauthorized = () => new Error('Content write is no longer authorized');
  if (!current()) throw unauthorized();
  const suffix = randomUUID();
  const pending = join(anchor, `.tsugimori-${suffix}.new`);
  const backup = join(anchor, `.tsugimori-${suffix}.previous`);
  const destination = join(anchor, basename(target));
  const fd = fs.openSync(
    pending,
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      constants.O_NOFOLLOW,
    0o600,
  );
  let backedUp = false;
  try {
    if (!current()) throw unauthorized();
    fs.writeFileSync(fd, text);
    if (!current()) throw unauthorized();
    const previous = lstatSync(destination, { throwIfNoEntry: false });
    if (previous) {
      if (!previous.isFile())
        throw new Error('Expected a plain content file in this chat');
      fs.linkSync(destination, backup);
      backedUp = true;
    }
    if (!current()) throw unauthorized();
    const staged = fs.fstatSync(fd);
    const replacement = lstatSync(pending);
    if (
      replacement.dev !== staged.dev ||
      replacement.ino !== staged.ino ||
      replacement.nlink !== 1
    )
      throw new Error('Expected a plain content file in this chat');
    fs.renameSync(pending, destination);
    let verified = false;
    try {
      if (!current()) throw unauthorized();
      verified = true;
    } finally {
      if (!verified) {
        const installed = lstatSync(destination, { throwIfNoEntry: false });
        if (
          installed?.dev === replacement.dev &&
          installed.ino === replacement.ino
        ) {
          if (backedUp) fs.renameSync(backup, destination);
          else fs.unlinkSync(destination);
        }
      }
    }
  } finally {
    fs.closeSync(fd);
    fs.rmSync(pending, { force: true });
    if (backedUp) fs.rmSync(backup, { force: true });
  }
}

function deleteContent(anchor: string, target: string, current: () => boolean) {
  if (!current()) throw new Error('Content write is no longer authorized');
  const destination = join(anchor, basename(target));
  const previous = lstatSync(destination, { throwIfNoEntry: false });
  if (!previous) return;
  if (!previous.isFile())
    throw new Error('Expected a Markdown file in this chat');
  const backup = join(anchor, `.tsugimori-${randomUUID()}.previous`);
  fs.renameSync(destination, backup);
  try {
    if (!current()) throw new Error('Content write is no longer authorized');
    fs.unlinkSync(backup);
  } catch (error) {
    if (!lstatSync(destination, { throwIfNoEntry: false }))
      fs.renameSync(backup, destination);
    throw error;
  }
}

function changeFile(
  anchor: string,
  target: string,
  text: string | undefined,
  current: () => boolean,
) {
  if (text === undefined) deleteContent(anchor, target, current);
  else replaceContent(anchor, target, text, current);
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

async function applyLinuxChange(
  parent: string,
  target: string,
  text: string | undefined,
  createParents: boolean,
  current: () => boolean,
) {
  const directories: Awaited<ReturnType<typeof open>>[] = [];
  const created: string[] = [];
  const anchorDirectory = async (path: string): Promise<string> => {
    const flags = constants.O_DIRECTORY | constants.O_NOFOLLOW;
    let directory;
    try {
      directory = await open(path, flags);
    } catch (error) {
      if (
        !createParents ||
        !(error instanceof Error) ||
        !('code' in error) ||
        error.code !== 'ENOENT'
      )
        throw error;
      const parent = dirname(path);
      if (parent === path || !current())
        throw new Error('Content write is no longer authorized');
      const anchor = await anchorDirectory(parent);
      if (!current() || realpathSync(anchor) !== parent)
        throw new Error('Content write is no longer authorized');
      const entry = join(anchor, basename(path));
      fs.mkdirSync(entry);
      created.push(entry);
      directory = await open(entry, flags);
    }
    directories.push(directory);
    return `/proc/self/fd/${directory.fd}`;
  };

  try {
    const anchor = await anchorDirectory(parent);
    changeFile(
      anchor,
      target,
      text,
      () => current() && realpathSync(anchor) === parent,
    );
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
    await Promise.all(directories.map((directory) => directory.close()));
  }
}

const pathSchema = { type: 'string', minLength: 1, maxLength: 1024 };
const textSchema = { type: 'string', maxLength: maxBytes };

function writeTool(
  workspace: string,
  action: WriteAction,
  record?: () => boolean,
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
    description: rules
      ? 'Create or replace a Markdown file in this chat’s rules/ or skills/ with a chat-relative path and at most 1 MB of UTF-8 text. In skills/<name>/SKILL.md, start text with YAML frontmatter (--- delimiters, name matching the lowercase-hyphenated folder, and a one-line description of when to use it), then write the procedure. Use path and delete: true to remove a file. Changes may require approval. New rules and skills apply on the next turn.'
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
      ...(rules && {
        describe: (args: unknown) => {
          const change = args as WriteArgs;
          if ('delete' in change) return 'Delete this file.';
          const text = change.text;
          return text.length > 3500 ? text.slice(0, 3500) + '…' : text;
        },
      }),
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
        const createParents = rules && text !== undefined;
        if (process.platform === 'linux') {
          await applyLinuxChange(parent, target, text, createParents, current);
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

export function rulesWriteTool(workspace: string, record: () => boolean) {
  return writeTool(workspace, rulesWriteAction, record);
}
