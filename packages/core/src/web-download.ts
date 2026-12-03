import type {
  ChatRef,
  ImageLimits,
  InboundAttachment,
  ToolDefinition,
} from '@tsugimori/plugin-sdk';

import {
  sniffImageMime,
  ToolFailure,
  toolResultWithImages,
  webDownloadToolName,
} from '@tsugimori/plugin-sdk';

import type { PublicWebNetwork } from './public-web.ts';

import { untilAborted } from './abort.ts';
import { visual } from './attachments.ts';
import { desktopIdentity } from './browser-profile.ts';
import {
  mediaExtensions,
  safeExtension,
  writeDownloadFile,
} from './download-file.ts';
import { findFfmpeg, prepareImage } from './media.ts';
import {
  parsePublicWebUrl,
  readWebBody,
  requestPublicWeb,
} from './public-web.ts';
import { urlFilename } from './web-image.ts';

export const maxDownloadBytes = 50 * 1024 * 1024;
const timeoutMs = 60_000;
const kind = 'Web file';
const userAgent = desktopIdentity().userAgent;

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
      kind,
      parentSignal,
      source: url.href,
      timeoutMs: options.timeoutMs ?? timeoutMs,
      io: options.io,
    },
    consume,
  );
}

function fetchWebDownload(
  url: URL,
  parentSignal: AbortSignal,
  io?: PublicWebNetwork,
  onStatus?: (url: URL, status: number) => void,
): Promise<DownloadResponse> {
  return requestWebDownload(
    url,
    parentSignal,
    async (response, final, status) => {
      onStatus?.(final, status);
      if (status < 200 || status >= 300)
        throw new ToolFailure(`${kind} request returned HTTP ${status}`);
      const tooLarge = () =>
        new ToolFailure('Web download exceeds the 50 MB limit');
      if (Number(response.headers['content-length']) > maxDownloadBytes)
        throw tooLarge();
      const { bytes, truncated } = await readWebBody(
        response,
        maxDownloadBytes,
      );
      if (truncated) throw tooLarge();
      return {
        bytes,
        contentType: response.headers['content-type'],
        status,
        url: final,
      };
    },
    { io },
  );
}

interface TaskDownloads {
  page?: (
    url: URL,
    signal: AbortSignal,
  ) => Promise<DownloadResponse | undefined>;
  signal: AbortSignal;
  temporaryFiles: Set<string>;
}

export function webDownloadTool({
  imageLimits,
  workdir,
  task,
  io,
  observe,
}: {
  imageLimits?: ImageLimits;
  io?: PublicWebNetwork;
  observe?: (data: {
    durationMs: number;
    mime?: string;
    ok: boolean;
    size?: number;
    status?: number;
    taskId: string;
    url: string;
  }) => void;
  task?: TaskDownloads;
  workdir(chat: ChatRef): Promise<string>;
}): ToolDefinition {
  return {
    name: webDownloadToolName,
    readOnly: true,
    webReader: true,
    returnsImages: true,
    description:
      'Download a public file linked from a page or listed in web.browse into the chat workdir for this task. Use web.media first for video or audio page URLs. Supported images appear directly in the tool result. Process audio, video, and other downloaded files with exec.run in the workdir. Use exec.request if a sandbox command needs network access.',
    schema: {
      type: 'object',
      properties: { url: { type: 'string', minLength: 1, maxLength: 8192 } },
      required: ['url'],
      additionalProperties: false,
    },
    async run(args, { chat, signal: caller, taskId }) {
      if (!task)
        throw new ToolFailure(
          'Temporary downloads require an active chat task',
        );
      const deadline = AbortSignal.timeout(timeoutMs);
      const signal = AbortSignal.any([caller, task.signal, deadline]);
      const started = performance.now();
      const original = (args as { url: string }).url;
      let status: number | undefined;
      let mime: string | undefined;
      let size: number | undefined;
      let final: URL | undefined;
      let ok = false;
      try {
        const url = parsePublicWebUrl(original, kind);
        final = url;
        const page = await task.page?.(url, signal);
        const response =
          page ??
          (await fetchWebDownload(url, signal, io, (url, code) => {
            final = url;
            status = code;
          }));
        final = response.url;
        status = response.status;
        mime = downloadMime(response.bytes, response.contentType);
        size = response.bytes.byteLength;
        const name = urlFilename(final);
        const extension = mediaExtensions.get(mime) || safeExtension(name);
        const path = await writeDownloadFile(
          await untilAborted(signal, () => workdir(chat)),
          'download-',
          extension,
          response.bytes,
          signal,
          task.temporaryFiles,
        );
        ok = true;
        const result = {
          path,
          mime,
          size,
          url: final.href,
          source: page ? 'page' : 'network',
        };
        const attachment: InboundAttachment = {
          index: 0,
          kind: mime.startsWith('image/') ? 'image' : 'file',
          mime,
          name,
        };
        if (!visual(attachment)) return result;
        if (!imageLimits)
          return {
            ...result,
            note: 'The image could not be shown to this model.',
          };
        try {
          if (size > (imageLimits.sourceMaxBytes ?? Infinity))
            return {
              ...result,
              note: 'The image exceeds the model’s source size limit.',
            };
          const command = await findFfmpeg();
          if (!command) throw new Error('ffmpeg is unavailable');
          const image = await prepareImage(
            response.bytes,
            attachment,
            imageLimits,
            signal,
            command,
          );
          return toolResultWithImages(result, [image]);
        } catch {
          caller.throwIfAborted();
          task.signal.throwIfAborted();
          return {
            ...result,
            note: 'The downloaded image could not be prepared for this model.',
          };
        }
      } catch (error) {
        caller.throwIfAborted();
        task.signal.throwIfAborted();
        if (deadline.aborted)
          throw new ToolFailure('Web file download timed out');
        throw error;
      } finally {
        observe?.({
          durationMs: performance.now() - started,
          mime,
          ok,
          size,
          status,
          taskId,
          url: final ? final.origin + final.pathname : '[redacted]',
        });
      }
    },
  };
}
