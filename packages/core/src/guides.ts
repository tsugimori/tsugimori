import type { ToolDefinition } from '@tsugimori/plugin-sdk';

import { chatSkillsDirectory, type ContextAssembler } from '@tsugimori/context';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';

import type { Logger } from './hooks.ts';

const maxBytes = 64 * 1024;

export function guideTools({
  context,
  log,
  workspace,
}: {
  context: Pick<ContextAssembler, 'skillDirectory'>;
  log: Logger;
  workspace: string;
}): ToolDefinition[] {
  return [
    {
      name: 'guide.read',
      readOnly: true,
      description:
        'Read a listed skill or a supporting file under skills/<name>/. If the current chat has that skill, read from the chat copy.',
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['path'],
        properties: { path: { type: 'string' } },
      },
      run: async (args, { chat, taskId }) => {
        const { path } = args as { path: string };
        const local = chatSkillsDirectory(chat);
        const chatOnly = path.startsWith(local + '/');
        const prefix = chatOnly ? local : 'skills';
        const [name, ...files] = path.slice(prefix.length + 1).split('/');
        if (
          !path.startsWith(prefix + '/') ||
          isAbsolute(path) ||
          path.includes('\\') ||
          path.includes('\0') ||
          !name ||
          name.startsWith('.') ||
          !files.length ||
          files.some((segment) => !segment || segment.startsWith('.'))
        )
          return { error: 'forbidden' };

        try {
          const base = await realpath(workspace);
          const root = await context.skillDirectory(base, chat, name, chatOnly);
          if (!root) return { error: 'not_found' };
          const segments = [...root.split('/'), name, ...files];
          let entry = base;
          for (const parent of segments.slice(0, -1)) {
            entry = join(entry, parent);
            if (!(await lstat(entry)).isDirectory())
              return { error: 'forbidden' };
          }
          entry = join(entry, segments.at(-1)!);
          const expected = await lstat(entry, { bigint: true });
          if (!expected.isFile() || (await realpath(entry)) !== entry)
            return { error: 'forbidden' };

          const file = await open(
            entry,
            constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
          );
          try {
            const opened = await file.stat({ bigint: true });
            if (
              !opened.isFile() ||
              opened.dev !== expected.dev ||
              opened.ino !== expected.ino ||
              (await realpath(entry)) !== entry
            )
              return { error: 'forbidden' };
            const data = Buffer.allocUnsafe(maxBytes + 1);
            let length = 0;
            while (length < data.length) {
              const { bytesRead } = await file.read(
                data,
                length,
                data.length - length,
                length,
              );
              if (!bytesRead) break;
              length += bytesRead;
            }
            if (length <= maxBytes)
              return { path, content: data.toString('utf8', 0, length) };
            const size = Math.max(length, (await file.stat()).size);
            const decoder = new StringDecoder('utf8');
            return {
              path,
              content:
                decoder.write(data.subarray(0, maxBytes)) +
                `\n[truncated: ${size} bytes total]`,
            };
          } finally {
            await file.close();
          }
        } catch (error) {
          const code =
            error instanceof Error && 'code' in error ? error.code : undefined;
          if (code === 'ENOENT' || code === 'ENOTDIR')
            return { error: 'not_found' };
          if (
            code !== 'ELOOP' &&
            code !== 'EACCES' &&
            code !== 'EPERM' &&
            code !== 'ENAMETOOLONG'
          )
            log({ level: 'error', event: 'guide.read_failed', taskId });
          return { error: 'forbidden' };
        }
      },
    },
  ];
}
