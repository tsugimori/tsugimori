import { randomUUID } from 'node:crypto';
import { lstat, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import type { Config, PluginKinds } from './index.ts';

import { ConfigError, configFilename, parseConfig } from './index.ts';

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

function migrate(contents: string) {
  let value: Record<string, unknown>;
  try {
    value = JSON.parse(contents) as Record<string, unknown>;
  } catch {
    return;
  }
  if (!value || typeof value !== 'object' || !Object.hasOwn(value, 'browser'))
    return;
  const { browser, plugins, ...rest } = value;
  if (!browser || typeof browser !== 'object' || Array.isArray(browser)) return;
  if (
    plugins !== undefined &&
    (!plugins || typeof plugins !== 'object' || Array.isArray(plugins))
  )
    return;
  const entries = plugins as Record<string, unknown> | undefined;
  const name = 'browser-chromium';
  const existing = entries?.[name];
  if (
    existing !== undefined &&
    (!existing || typeof existing !== 'object' || Array.isArray(existing))
  )
    return;
  return (
    JSON.stringify(
      {
        ...rest,
        plugins: {
          ...entries,
          [name]: { ...browser, ...existing, enabled: true },
        },
      },
      null,
      2,
    ) + '\n'
  );
}

export async function readSettings(
  workspace: string,
  kinds: PluginKinds,
  warn?: (message: string) => void,
) {
  const path = resolve(workspace, configFilename);
  const contents = await readFile(path, 'utf8');
  if (!migrate(contents)) return parseConfig(contents, kinds, warn);
  return queueUpdate(path, async () => {
    const current = await readFile(path, 'utf8');
    const migrated = migrate(current);
    const config = parseConfig(migrated ?? current, kinds, warn);
    if (migrated) {
      await requireRegularFile(path);
      await replace(path, migrated);
    }
    return config;
  });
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
    const contents = await readFile(path, 'utf8');
    const migrated = migrate(contents);
    const config = parseConfig(migrated ?? contents, kinds);
    if (update(config) === false) {
      if (migrated) await replace(path, migrated);
      return;
    }
    const text = JSON.stringify(config, null, 2) + '\n';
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
