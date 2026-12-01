import { randomUUID } from 'node:crypto';
import { open, rm } from 'node:fs/promises';
import { extname, join } from 'node:path';

export const mediaExtensions = new Map([
  ['application/gzip', '.gz'],
  ['application/json', '.json'],
  ['application/pdf', '.pdf'],
  ['application/x-tgsticker', '.tgs'],
  ['application/xml', '.xml'],
  ['application/zip', '.zip'],
  ['audio/mp4', '.m4a'],
  ['audio/mpeg', '.mp3'],
  ['audio/ogg', '.ogg'],
  ['audio/wav', '.wav'],
  ['audio/webm', '.webm'],
  ['image/avif', '.avif'],
  ['image/bmp', '.bmp'],
  ['image/gif', '.gif'],
  ['image/heic', '.heic'],
  ['image/jpeg', '.jpg'],
  ['image/png', '.png'],
  ['image/svg+xml', '.svg'],
  ['image/tiff', '.tiff'],
  ['image/webp', '.webp'],
  ['text/csv', '.csv'],
  ['text/html', '.html'],
  ['text/plain', '.txt'],
  ['video/mp4', '.mp4'],
  ['video/ogg', '.ogv'],
  ['video/webm', '.webm'],
]);

export function safeExtension(name: string) {
  const extension = extname(name).toLowerCase();
  return /^\.[a-z0-9]{1,10}$/.test(extension) ? extension : '';
}

export async function writeDownloadFile(
  directory: string,
  prefix: string,
  extension: string,
  bytes: Uint8Array,
  signal: AbortSignal,
  temporaryFiles?: Set<string>,
) {
  signal.throwIfAborted();
  const path = join(directory, prefix + randomUUID() + extension);
  const file = await open(path, 'wx', 0o600);
  try {
    try {
      await file.writeFile(bytes, { signal });
    } finally {
      await file.close();
    }
    signal.throwIfAborted();
    temporaryFiles?.add(path);
    return path;
  } catch (error) {
    await rm(path, { force: true });
    throw error;
  }
}

export async function removeTemporaryFiles(
  files: Set<string>,
  onError: (error: unknown) => void,
) {
  for (const path of files) {
    try {
      await rm(path, { force: true });
      files.delete(path);
    } catch (error) {
      onError(error);
    }
  }
}
