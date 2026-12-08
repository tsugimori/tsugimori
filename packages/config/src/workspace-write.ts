import { randomUUID } from 'node:crypto';
import { lstat, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import type { Config, PluginKinds } from './index.ts';

import {
  ConfigError,
  configFilename,
  parseConfig,
  serializeConfig,
} from './index.ts';

const updates = new Map<string, Promise<unknown>>();

async function queueUpdate<T>(path: string, update: () => Promise<T>) {
  const pending = (updates.get(path) ?? Promise.resolve()).then(update);
  const tail = pending.catch(() => {});
  updates.set(path, tail);
  try {
    return await pending;
  } finally {
    if (updates.get(path) === tail) updates.delete(path);
  }
}

export async function readSettings(workspace: string, kinds: PluginKinds) {
  return parseConfig(
    await readFile(resolve(workspace, configFilename), 'utf8'),
    kinds,
  );
}

async function requireRegularFile(path: string) {
  if (!(await lstat(path)).isFile())
    throw new ConfigError('Expected a regular workspace configuration file');
}

export async function updateSettings(
  workspace: string,
  kinds: PluginKinds,
  update: (config: Config) => void | false,
) {
  const path = resolve(workspace, configFilename);
  await queueUpdate(path, async () => {
    await requireRegularFile(path);
    const config = parseConfig(await readFile(path, 'utf8'), kinds);
    if (update(config) === false) return;
    const text = serializeConfig(config);
    parseConfig(text, kinds);
    await replace(path, text);
  });
}

async function replace(path: string, text: string) {
  const temporary = path + '.' + randomUUID();
  try {
    await writeFile(temporary, text, { flag: 'wx', mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}
