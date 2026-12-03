import { sniffImageMime } from '@tsugimori/plugin-sdk';

import type { PublicWebNetwork } from './public-web.ts';

import { requestPublicWeb } from './public-web.ts';

export const maxDownloadBytes = 50 * 1024 * 1024;
export const webDownloadTimeoutMs = 60_000;
export const webDownloadKind = 'Web file';
const userAgent =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36';

export function downloadMime(bytes: Buffer, header?: string) {
  const type = header?.split(';', 1)[0]?.trim().toLowerCase();
  const image = sniffImageMime(bytes);
  if (image) return image;
  if (bytes.toString('latin1', 0, 5) === '%PDF-') return 'application/pdf';
  if (bytes.toString('latin1', 0, 4) === 'OggS')
    return type === 'video/ogg' ? type : 'audio/ogg';
  if (
    bytes.length >= 4 &&
    bytes.readUInt32BE(0) === 0x1a45dfa3 &&
    bytes.subarray(4, 128).includes('webm')
  )
    return type === 'audio/webm' ? type : 'video/webm';
  if (bytes.toString('latin1', 4, 8) === 'ftyp') {
    const brand = bytes.toString('latin1', 8, 12);
    if (/^avi[fs]$/.test(brand)) return 'image/avif';
    if (/^(?:heic|heix|hevc|hevx)$/.test(brand)) return 'image/heic';
    if (brand === 'M4A ' || type === 'audio/mp4') return 'audio/mp4';
    if (/^(?:iso[m2-9]|mp4[12]|avc1|M4V |dash|MSNV)$/.test(brand))
      return 'video/mp4';
  }
  if (
    bytes.toString('latin1', 0, 3) === 'ID3' ||
    (bytes.length >= 4 &&
      bytes[0] === 0xff &&
      (bytes[1]! & 0xe0) === 0xe0 &&
      (bytes[1]! & 0x18) !== 0x08 &&
      (bytes[1]! & 0x06) === 0x02 &&
      (bytes[2]! & 0xf0) !== 0xf0 &&
      (bytes[2]! & 0x0c) !== 0x0c)
  )
    return 'audio/mpeg';
  return type && /^[\w.+-]+\/[\w.+-]+$/.test(type)
    ? type
    : 'application/octet-stream';
}

export interface DownloadResponse {
  bytes: Buffer;
  contentType?: string;
  status: number;
  url: URL;
}

export type DownloadHeaders = (
  url: URL,
  signal: AbortSignal,
) => Promise<Readonly<Record<string, string>> | undefined>;

export function requestWebDownload<T>(
  url: URL,
  parentSignal: AbortSignal,
  consume: Parameters<typeof requestPublicWeb<T>>[1],
  options: {
    headers?: DownloadHeaders;
    io?: PublicWebNetwork;
    timeoutMs?: number;
  } = {},
) {
  return requestPublicWeb(
    {
      accept: '*/*',
      headers: async (target, signal) => ({
        'User-Agent': userAgent,
        'Accept-Language': 'zh-TW,zh;q=0.9,en;q=0.8',
        Referer: target.origin,
        ...(await options.headers?.(target, signal)),
      }),
      kind: webDownloadKind,
      parentSignal,
      source: url.href,
      timeoutMs: options.timeoutMs ?? webDownloadTimeoutMs,
      io: options.io,
    },
    consume,
  );
}
