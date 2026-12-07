import type { CanUseTool, HookCallback } from '@anthropic-ai/claude-agent-sdk';
import type { AgentIO } from '@tsugimori/plugin-sdk';

import {
  chatConfigDirectory,
  chatMemoryDirectory,
} from '@tsugimori/plugin-sdk';
import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';

export const protectedDirectories = [
  '.ssh',
  '.cloudflared',
  '.codex',
  '.claude',
  '.aws',
].map((name) => join(homedir(), name));

const writeTools = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const searchTools = new Set(['Glob', 'Grep']);

function contains(root: string, path: string) {
  const child = relative(root, path);
  return (
    child === '' ||
    (child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child))
  );
}

function isProtected(path: string) {
  return (
    protectedDirectories.some((directory) => contains(directory, path)) ||
    path
      .split(sep)
      .some(
        (part) =>
          part === 'permissions.json' ||
          part === '.env' ||
          part.startsWith('.env.'),
      )
  );
}

async function canonical(path: string): Promise<string | undefined> {
  try {
    return await realpath(path);
  } catch (error) {
    if (
      error instanceof Error &&
      'code' in error &&
      (error.code === 'ENOENT' ||
        error.code === 'ENOTDIR' ||
        error.code === 'ELOOP' ||
        error.code === 'EACCES')
    )
      return;
    throw error;
  }
}

async function missingWritePath(path: string): Promise<string | undefined> {
  const missing = await lstat(path).then(
    () => false,
    (error: NodeJS.ErrnoException) => error.code === 'ENOENT',
  );
  const parent = dirname(path);
  if (!missing || parent === path) return;
  const resolved =
    (await canonical(parent)) ?? (await missingWritePath(parent));
  return resolved && join(resolved, basename(path));
}

function stable(value: unknown) {
  return JSON.stringify(value, (_key, entry: unknown) => {
    if (entry && typeof entry === 'object' && !Array.isArray(entry))
      return Object.fromEntries(
        Object.entries(entry).sort(([left], [right]) =>
          left.localeCompare(right),
        ),
      );
    return entry;
  });
}

export const askThroughHost: HookCallback = async (input) => {
  if (input.hook_event_name !== 'PreToolUse') return {};
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'ask',
    },
  };
};

export function toolPermission(
  workdir: string,
  io: AgentIO,
  runSignal: AbortSignal,
  gatewayTools: ReadonlySet<string> = new Set(),
  denyRead?: readonly string[],
  web?: { fetch: boolean; search: 'allow' | 'ask' | 'deny' },
): CanUseTool {
  const config = join(workdir, chatConfigDirectory);
  const memory = join(workdir, chatMemoryDirectory);
  const history = join(workdir, '.git');
  return async (toolName, input, { blockedPath, signal, toolUseID }) => {
    const active = AbortSignal.any([runSignal, signal]);
    const deny = (message = 'Permission denied.') => {
      if (toolUseID) io.reportToolDenial?.(toolUseID);
      return { behavior: 'deny', message } as const;
    };
    if (active.aborted) return deny();
    if (gatewayTools.has(toolName))
      return { behavior: 'allow', updatedInput: input };
    if (toolName === 'WebSearch') {
      if (web?.search === 'deny') return deny();
      if (web?.search === 'allow')
        return { behavior: 'allow', updatedInput: input };
    }
    if (web && toolName === 'WebFetch' && !web.fetch) return deny();
    const writing = writeTools.has(toolName);
    const searching = searchTools.has(toolName);
    const pathKey =
      toolName === 'NotebookEdit'
        ? 'notebook_path'
        : writing || toolName === 'Read'
          ? 'file_path'
          : searching
            ? 'path'
            : undefined;
    const path = searching
      ? (input.path ?? workdir)
      : pathKey
        ? input[pathKey]
        : blockedPath;
    const target =
      typeof path === 'string' ? resolve(workdir, path) : undefined;
    const resolved = target ? await canonical(target) : undefined;
    const writeTarget =
      writing && target
        ? (resolved ?? (await missingWritePath(target)))
        : undefined;
    if (
      writing &&
      [target, writeTarget].some(
        (path) =>
          path &&
          ['rules', 'skills'].some((name) =>
            contains(join(workdir, name), path),
          ),
      )
    )
      return deny('Use rules.write to change chat rules or skills.');
    if (
      (target && isProtected(target)) ||
      (resolved && isProtected(resolved)) ||
      [target, resolved, writeTarget].some(
        (path) =>
          path &&
          (contains(config, path) ||
            contains(memory, path) ||
            contains(history, path)),
      ) ||
      (searching &&
        resolved &&
        (contains(resolved, memory) || contains(resolved, history)) &&
        (await lstat(memory).then(
          () => true,
          (error: NodeJS.ErrnoException) => error.code !== 'ENOENT',
        ))) ||
      (writing &&
        (!writeTarget ||
          contains(config, writeTarget) ||
          isProtected(writeTarget))) ||
      denyRead?.some(
        (path) =>
          (target && contains(path, target)) ||
          (resolved && contains(path, resolved)),
      ) ||
      active.aborted
    )
      return deny();
    const patternKey = toolName === 'Glob' ? 'pattern' : 'glob';
    const pattern = input[patternKey];
    const localPattern =
      pattern === undefined ||
      (typeof pattern === 'string' &&
        !isAbsolute(pattern) &&
        !pattern.split(/[/\\]/u).includes('..'));
    if (
      target &&
      resolved &&
      contains(workdir, target) &&
      contains(workdir, resolved) &&
      (toolName === 'Read' || (searching && localPattern))
    ) {
      // The SDK waits for this callback, so the read runs after the report.
      if (toolName === 'Read') await io.reportFileRead?.(resolved);
      return { behavior: 'allow', updatedInput: input };
    }

    if (denyRead) return deny();

    const scope = stable({ workdir, target, resolved, blockedPath, input });
    const interrupted = Promise.withResolvers<false>();
    const abort = () => interrupted.resolve(false);
    active.addEventListener('abort', abort, { once: true });
    try {
      const allowed = await Promise.race([
        io.requestApproval(
          {
            action: `claude.${toolName}`,
            resource: {
              type: 'project',
              id: createHash('sha256').update(scope).digest('hex'),
            },
            description: (displayPath) => {
              const showPath = (path: unknown) =>
                typeof path === 'string'
                  ? displayPath(resolve(workdir, path))
                  : path;
              const text = stable({
                workdir: displayPath(workdir),
                target: showPath(target),
                resolved: showPath(resolved),
                blockedPath: showPath(blockedPath),
                input: {
                  ...input,
                  ...(pathKey && { [pathKey]: showPath(input[pathKey]) }),
                  ...(searching &&
                    typeof pattern === 'string' &&
                    isAbsolute(pattern) && { [patternKey]: showPath(pattern) }),
                },
              });
              return text.length > 3_500 ? text.slice(0, 3_500) + '…' : text;
            },
          },
          toolUseID,
        ),
        interrupted.promise,
      ]);
      if (active.aborted) return deny();
      if (typeof allowed === 'object') return deny(allowed.reason);
      return allowed ? { behavior: 'allow', updatedInput: input } : deny();
    } finally {
      active.removeEventListener('abort', abort);
    }
  };
}
