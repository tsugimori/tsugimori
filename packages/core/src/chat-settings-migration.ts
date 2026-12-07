import { chatConfigDirectory } from '@tsugimori/plugin-sdk';
import { lstat, readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';

import type { Logger } from './hooks.ts';

import {
  chatSettingsPath,
  recordWorkspace,
  writeProtectedWorkspaceFile,
} from './workspace-files.ts';

/** The data migration name recorded once every chat uses `.config/settings.json`. */
export const chatSettingsFileMigration = 'chat-settings-file';

/** The per-chat file of earlier releases, which held only agent defaults. */
const earlierPath = `${chatConfigDirectory}/agents.json`;

async function entries(path: string) {
  try {
    return await readdir(path, { withFileTypes: true });
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
      return [];
    throw error;
  }
}

async function present(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
      return;
    throw error;
  }
}

/** Rewrites `{ agentId, model, thinking, fast }` as `{ agent: { id, model, thinking, fast } }`. */
function nestedSettings(text: string) {
  let flat: unknown;
  try {
    flat = JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return;
    throw error;
  }
  if (!flat || typeof flat !== 'object' || Array.isArray(flat)) return;
  const values = flat as Record<string, unknown>;
  const agent = Object.fromEntries([
    ...(
      [
        ['agentId', 'id'],
        ['model', 'model'],
        ['thinking', 'thinking'],
      ] as const
    ).flatMap(([from, to]) =>
      typeof values[from] === 'string' ? [[to, values[from]]] : [],
    ),
    ...(typeof values.fast === 'boolean' ? [['fast', values.fast]] : []),
  ]);
  return JSON.stringify(Object.keys(agent).length ? { agent } : {}, null, 2);
}

/**
 * Moves each chat's `.config/agents.json` to `.config/settings.json` with the
 * agent defaults under `agent`, and commits the move in the chat's Git
 * history when the chat has one. A file that is not a JSON object moves
 * unchanged and is logged; the gateway reads chat settings from the database.
 * Each step can run again, so a failed run is retried on the next start.
 */
export async function migrateChatSettingsFiles(workspace: string, log: Logger) {
  const root = join(workspace, 'chats');
  for (const adapter of await entries(root)) {
    if (!adapter.isDirectory()) continue;
    for (const chat of await entries(join(root, adapter.name))) {
      if (!chat.isDirectory()) continue;
      const workdir = join(root, adapter.name, chat.name);
      const earlier = join(workdir, earlierPath);
      if (!(await present(earlier))?.isFile()) continue;
      const target = join(workdir, chatSettingsPath);
      if (!(await present(target))) {
        const text = await readFile(earlier, 'utf8');
        const converted = nestedSettings(text);
        if (converted === undefined)
          log({
            level: 'warn',
            event: 'workspace.chat_settings_unreadable',
            target: join(adapter.name, chat.name, earlierPath),
          });
        writeProtectedWorkspaceFile(
          target,
          converted === undefined ? text : converted + '\n',
        );
      }
      await rm(earlier);
      if ((await present(join(workdir, '.git')))?.isDirectory())
        await recordWorkspace(workdir, 'tsugimori', [
          earlierPath,
          chatSettingsPath,
        ]);
    }
  }
}
