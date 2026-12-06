import type { Store } from '@tsugimori/storage';

import { mkdir, readdir, rename } from 'node:fs/promises';
import { join } from 'node:path';

import type { Logger } from './hooks.ts';

import { describeError } from './errors.ts';

const tokenPattern = /^[A-Za-z0-9_-]{32}$/;
const migration = 'hosted-media-directory';

async function files(directory: string, directories = false) {
  try {
    return (await readdir(directory, { withFileTypes: true }))
      .filter((entry) => (directories ? entry.isDirectory() : entry.isFile()))
      .map(({ name }) => name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

function adapterId(instance: string) {
  const encoded = instance.slice('adapter-'.length);
  try {
    return decodeURIComponent(encoded);
  } catch {
    return encoded;
  }
}

/**
 * Converts legacy data once per workspace: earlier releases kept the LINE
 * platform's hosted media beside its postback state in
 * `data/platform-line/adapter-<id>`. Every platform now uses
 * `data/hosted-media/adapter-<id>`. Only hosted-media files (a token and its
 * `.json` metadata) move; other files stay. The store records the run, so
 * later starts skip it. A failed run is logged and retried on the next start.
 */
export async function moveLegacyHostedMedia(
  workspace: string,
  store: Pick<Store, 'dataMigrationApplied' | 'recordDataMigration'>,
  log: Logger,
) {
  if (store.dataMigrationApplied(migration)) return;
  try {
    const legacy = join(workspace, 'data', 'platform-line');
    for (const instance of await files(legacy, true)) {
      if (!instance.startsWith('adapter-')) continue;
      const media = (await files(join(legacy, instance))).filter(
        (name) =>
          tokenPattern.test(name) ||
          (name.endsWith('.json') && tokenPattern.test(name.slice(0, -5))),
      );
      if (!media.length) continue;
      const target = join(workspace, 'data', 'hosted-media', instance);
      await mkdir(target, { recursive: true, mode: 0o700 });
      for (const name of media)
        await rename(join(legacy, instance, name), join(target, name));
      log({
        level: 'info',
        event: 'hosted_media.migrated',
        adapterId: adapterId(instance),
        reason: `Moved ${media.length} legacy hosted media files`,
      });
    }
    store.recordDataMigration(migration, Date.now());
  } catch (error) {
    log({
      level: 'warn',
      event: 'hosted_media.migration_failed',
      error: describeError(error),
    });
  }
}
