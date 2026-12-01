import { lstat, mkdir, readdir, realpath, rename } from 'node:fs/promises';
import { join } from 'node:path';

async function statIfPresent(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
}

async function migrate(workspace) {
  const root = join(await realpath(workspace), 'chats');
  const chatRoot = await statIfPresent(root);
  if (!chatRoot) return;
  if (!chatRoot.isDirectory())
    throw new Error(`Expected a directory at ${root}`);

  for (const adapter of await readdir(root, { withFileTypes: true })) {
    if (!adapter.isDirectory()) continue;
    const adapterDir = join(root, adapter.name);
    for (const chat of await readdir(adapterDir, { withFileTypes: true })) {
      if (!chat.isDirectory()) continue;
      const workdir = join(adapterDir, chat.name);
      const config = join(workdir, '.config');
      const moves = [];
      for (const name of ['agents.json', 'permissions.json']) {
        const source = join(workdir, name);
        const file = await statIfPresent(source);
        if (!file) continue;
        if (!file.isFile() || file.nlink !== 1)
          throw new Error(`Expected a private regular file at ${source}`);
        moves.push([source, join(config, name)]);
      }
      if (!moves.length) continue;
      await mkdir(config, { recursive: true, mode: 0o700 });
      if (
        !(await lstat(config)).isDirectory() ||
        (await realpath(config)) !== config
      )
        throw new Error(`Expected a local directory at ${config}`);
      for (const [, target] of moves) {
        if (await statIfPresent(target))
          throw new Error(`File already exists at ${target}`);
      }
      for (const [source, target] of moves) {
        await rename(source, target);
        console.log(`Moved ${source} to ${target}`);
      }
    }
  }
}

try {
  const [, , workspace, ...extra] = process.argv;
  if (!workspace || extra.length)
    throw new Error('Usage: node scripts/migrate-chat-config.mjs <workspace>');
  await migrate(workspace);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
