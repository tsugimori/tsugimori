import { lstat, readdir, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { ToolFailure } from './index.ts';

export { createRelay } from './sandbox-relay.ts';

export const workerFile = fileURLToPath(
  new URL(
    import.meta.url.endsWith('.ts')
      ? './sandbox-worker.ts'
      : './sandbox-worker.js',
    import.meta.url,
  ),
);

export function inside(root: string, path: string) {
  const child = relative(root, path);
  return child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child);
}

export async function existing(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if (
      !(error instanceof Error) ||
      !('code' in error) ||
      !['ENOENT', 'ENOTDIR'].includes(String(error.code))
    )
      throw error;
  }
}

async function checkReferenceLinks(
  directory: string,
  workspace: string,
  denied: ReadonlySet<string>,
) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (denied.has(path)) continue;
    if (entry.isDirectory()) await checkReferenceLinks(path, workspace, denied);
    else if (entry.isSymbolicLink()) {
      const target = await realpath(path).catch(() => undefined);
      if (!target || !inside(workspace, target))
        throw new ToolFailure(
          'Shared reference links must stay inside the workspace',
        );
    }
  }
}

export async function referenceMount(source: string, denyRead: string[]) {
  const workspace = await realpath(dirname(source));
  const path = join(workspace, basename(source));
  if (denyRead.some((host) => inside(host, source) || inside(host, path)))
    return;
  const entry = await existing(path);
  if (!entry) return;
  if (!entry.isDirectory() || (await realpath(path)) !== path)
    throw new ToolFailure('The shared references directory must be local');

  const denied = denyRead.flatMap((host) => {
    if (inside(source, host)) return [join(path, relative(source, host))];
    return inside(path, host) ? [host] : [];
  });
  const masks = new Set(
    denied.filter(
      (host) =>
        !denied.some((parent) => parent !== host && inside(parent, host)),
    ),
  );
  await checkReferenceLinks(path, workspace, masks);
  return { path, masks };
}
