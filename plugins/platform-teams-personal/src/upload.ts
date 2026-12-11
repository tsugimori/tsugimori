import type { MediaFile } from '@tsugimori/plugin-sdk';

import type { ImageDimensions } from '@tsugimori/plugin-sdk';

import { imageDimensions, ToolFailure } from '@tsugimori/plugin-sdk';

import type { teamsPersonalSession } from './auth.ts';

import {
  asmId,
  asmObjects,
  asmRequest,
  fileMaxBytes,
  imageMaxBytes,
  imageSchema,
} from './attachments.ts';
import { escapeHtml } from './text.ts';
import { chatKind, readJson } from './wire.ts';

export function validateUpload(file: MediaFile, image: boolean) {
  const max = image ? imageMaxBytes : fileMaxBytes;
  if (!file.bytes.byteLength || file.bytes.byteLength > max)
    throw new ToolFailure(
      `Teams uploads require 1 byte to ${max / 1024 ** 2} MiB`,
    );
  if (
    !file.name.trim() ||
    file.name.length > 200 ||
    /[\p{Cc}/\\]/u.test(file.name)
  )
    throw new ToolFailure('Invalid Teams attachment filename');
}

export function prepareImage(file: MediaFile) {
  validateUpload(file, true);
  const { buffer, byteOffset, byteLength } = file.bytes;
  const size = imageDimensions(Buffer.from(buffer, byteOffset, byteLength));
  if (
    !size ||
    !size.width ||
    !size.height ||
    size.width * size.height > 25_000_000
  )
    throw new ToolFailure(
      'Teams requires a JPEG, PNG, GIF, or WebP of up to 25 million pixels',
    );
  return size;
}

export interface Uploaded {
  html: string;
  id: string;
}

export async function uploadMedia(
  fetch: typeof globalThis.fetch,
  auth: ReturnType<typeof teamsPersonalSession>,
  chat: string,
  file: MediaFile,
  signal: AbortSignal,
  image?: ImageDimensions,
): Promise<Uploaded> {
  if (!chatKind(chat)) throw new ToolFailure('Invalid Teams conversation ID');
  const { bytes, name } = file;
  const created = await readJson(
    await asmRequest(
      fetch,
      auth,
      '',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: image ? 'pish/image' : 'sharing/file',
          ...(image && { sharingMode: 'Inline' }),
          filename: name,
          permissions: { [chat]: ['read'] },
        }),
      },
      signal,
    ),
  );
  const id = asmId(created.id);
  if (!id) throw new Error('Teams returned an invalid attachment object ID');
  const uploaded = await asmRequest(
    fetch,
    auth,
    `${id}/content/${image ? 'imgpsh' : 'original'}`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: new Uint8Array(bytes),
    },
    signal,
  );
  await uploaded.body?.cancel();
  const base = asmObjects + id;
  const escaped = escapeHtml(name);
  if (!image)
    return {
      id,
      html: `<URIObject type="File.1" uri="${base}"><Title>${escaped}</Title><Description></Description><OriginalName v="${escaped}"/><FileSize v="${bytes.byteLength}"/></URIObject>`,
    };
  const scale = Math.min(1, 400 / image.width, 250 / image.height);
  return {
    id,
    html: `<p><img src="${base}/views/imgo" itemtype="${imageSchema}" itemscope="${image.subtype}" width="${image.width * scale}" height="${image.height * scale}" alt="${escaped}" id="x_${id}" itemid="${id}"></p>`,
  };
}
