import type { ChatRef, ToolDefinition } from '@tsugimori/plugin-sdk';

import { pathId } from '@tsugimori/context';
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

export const contentWriteAction = 'workspace.write';

export function chatDirectory(workspace: string, chat: ChatRef) {
  return join(workspace, 'chats', pathId(chat.adapterId), pathId(chat.chatId));
}

// Operator approvals cover regular content in the current chat only. Check
// both spellings so symlinks cannot alias protected files or directories.
export function contentPath(workdir: string, path: string): string | undefined {
  const protectedPath = (target: string) => {
    const child = relative(workdir, target);
    return (
      !child ||
      isAbsolute(child) ||
      child
        .split(sep)
        .some(
          (part) =>
            part.startsWith('.') ||
            [
              'rules',
              'skills',
              'agents.json',
              permissionsFilename,
              'agents.md',
              'memory.md',
              'tsugimori.json',
            ].includes(part.toLowerCase()),
        )
    );
  };
  try {
    const spelling = path.startsWith(workdir + sep)
      ? path.slice(workdir.length + 1)
      : path;
    if (spelling.split(sep).some((part) => part.startsWith('.'))) return;
    const target = resolve(workdir, path);
    if (realpathSync(workdir) !== workdir || protectedPath(target)) return;
    const parent = realpathSync(dirname(target));
    const entry = lstatSync(target, { throwIfNoEntry: false });
    const canonical = entry
      ? realpathSync(target)
      : join(parent, basename(target));
    if (protectedPath(canonical)) return;
    if (entry && !lstatSync(canonical).isFile()) return;
    return canonical;
  } catch {
    return;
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
      verified = current();
      if (!verified) throw unauthorized();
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

// The subprocess uses its working directory as the anchor when directory
// descriptors aren't addressable through /proc/self/fd.
export function writeContentFromCwd(
  workdir: string,
  path: string,
  target: string,
  text: string,
) {
  replaceContent(
    '.',
    target,
    text,
    () =>
      contentPath(workdir, path) === target &&
      realpathSync('.') === dirname(target),
  );
}

export function contentWriteTool(workspace: string): ToolDefinition {
  return {
    name: contentWriteAction,
    description:
      'Request approval to write a UTF-8 content file in this chat workspace. Its parent directory must already exist.',
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string', minLength: 1, maxLength: 1024 },
        text: { type: 'string', maxLength: 1_000_000 },
      },
      required: ['path', 'text'],
    },
    permission: {
      action: contentWriteAction,
      resource: (args, { chat }) => {
        const workdir = chatDirectory(realpathSync(workspace), chat);
        const { path } = args as { path: string };
        const target = contentPath(workdir, path);
        if (!target)
          throw new Error('Expected a plain content file in this chat');
        return { type: 'path', path: target };
      },
    },
    run: async (args, task) => {
      const { path, text } = args as { path: string; text: string };
      const workdir = chatDirectory(realpathSync(workspace), task.chat);
      const target = contentPath(workdir, path);
      if (!target)
        throw new Error('Expected a plain content file in this chat');
      const parent = dirname(target);
      const authorized = () =>
        !task.signal.aborted && task.approvalCurrent?.() !== false;
      if (process.platform !== 'linux') {
        if (!authorized())
          throw new Error('Content write is no longer authorized');
        const result = spawnSync(
          process.execPath,
          [
            '--input-type=module',
            '--eval',
            `
              import { readFileSync } from 'node:fs';
              const { writeContentFromCwd } = await import(process.argv[1]);
              await writeContentFromCwd(...JSON.parse(readFileSync(0, 'utf8')));
            `,
            import.meta.url,
          ],
          {
            cwd: parent,
            input: JSON.stringify([workdir, path, target, text]),
            stdio: ['pipe', 'ignore', 'ignore'],
          },
        );
        if (result.status !== 0)
          throw new Error('Content write is no longer authorized');
        return { path };
      }
      const directory = await open(
        parent,
        constants.O_DIRECTORY | constants.O_NOFOLLOW,
      );
      // Keep a handle to the actual directory so rollback can still reach
      // the installed entry if a rename moves the directory out of bounds.
      const anchor = `/proc/self/fd/${directory.fd}`;
      try {
        replaceContent(
          anchor,
          target,
          text,
          () =>
            authorized() &&
            contentPath(workdir, path) === target &&
            realpathSync(anchor) === parent,
        );
      } finally {
        await directory.close();
      }
      return { path };
    },
  };
}
