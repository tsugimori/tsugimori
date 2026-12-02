import { randomUUID } from 'node:crypto';
import { lstat, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import type { Config, PluginKinds } from './index.ts';

import { ConfigError, configFilename, parseConfig } from './index.ts';

const updates = new Map<string, Promise<void>>();

export async function updateSettings(
  workspace: string,
  kinds: PluginKinds,
  update: (config: Config) => void | false,
) {
  const path = resolve(workspace, configFilename);
  const pending = (updates.get(path) ?? Promise.resolve()).then(async () => {
    if (!(await lstat(path)).isFile())
      throw new ConfigError('Expected a regular workspace configuration file');
    const config = parseConfig(await readFile(path, 'utf8'), kinds);
    if (update(config) === false) return;
    const text = JSON.stringify(config, null, 2) + '\n';
    parseConfig(text, kinds);
    await replace(path, text);
  });
  const tail = pending.catch(() => {});
  updates.set(path, tail);
  try {
    await pending;
  } finally {
    if (updates.get(path) === tail) updates.delete(path);
  }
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
