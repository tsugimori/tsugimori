import { randomUUID } from 'node:crypto';
import { lstat, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { Config, PluginKinds } from './index.ts';

import { ConfigError, configFilename, parseConfig } from './index.ts';

export async function updateSettings(
  workspace: string,
  kinds: PluginKinds,
  update: (config: Config) => void,
) {
  const path = join(workspace, configFilename);
  if (!(await lstat(path)).isFile())
    throw new ConfigError('Expected a regular workspace configuration file');
  const config = parseConfig(await readFile(path, 'utf8'), kinds);
  update(config);
  const text = JSON.stringify(config, null, 2) + '\n';
  parseConfig(text, kinds);
  await replace(path, text);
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
