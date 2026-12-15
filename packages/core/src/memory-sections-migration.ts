import type { Config } from '@tsugimori/config';

import { writeWorkspaceFile } from '@tsugimori/plugin-sdk';
import { lstat, readFile } from 'node:fs/promises';
import { join, sep } from 'node:path';

import type { Logger } from './hooks.ts';

import { memoryFiles, sectionedMemory } from './memory.ts';
import { recordWorkspace } from './workspace-files.ts';

/** The data migration name recorded once every memory file has sections. */
export const memorySectionsMigration = 'memory-sections';

/**
 * Puts the bullets of each memory file without section headings, unchanged,
 * under the workspace locale's pending section (`To sort` or `待整理`), and
 * commits the change in the chat's Git history when the chat has one. No
 * agent runs; the next consolidation sorts the bullets. Each file can be
 * converted again, so a failed run is retried on the next start.
 */
export async function migrateMemorySections(
  workspace: string,
  locale: Config['locale'],
  log: Logger,
) {
  let converted = 0;
  for (const path of await memoryFiles(workspace)) {
    const content = await readFile(join(workspace, path), 'utf8');
    const next = sectionedMemory(content, locale);
    if (next === undefined) continue;
    await writeWorkspaceFile(join(workspace, path), next);
    converted++;
    const parts = path.split(sep);
    if (parts[0] !== 'chats') continue;
    const workdir = join(workspace, ...parts.slice(0, 3));
    const git = await lstat(join(workdir, '.git')).catch(() => undefined);
    if (!git?.isDirectory()) continue;
    const chat = {
      adapterId: decodeURIComponent(parts[1]!),
      chatId: decodeURIComponent(parts[2]!),
    };
    await recordWorkspace(workdir, 'tsugimori', parts.slice(3).join('/'), {
      chat,
      source: chat,
    });
  }
  log({
    level: 'info',
    event: 'workspace.memory_sections_migrated',
    reason: `${converted} files`,
  });
}
