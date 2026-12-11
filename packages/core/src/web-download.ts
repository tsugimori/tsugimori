import type { Config } from '@tsugimori/config';
import type { PublicWebNetwork } from '@tsugimori/egress';
import type { DownloadResponse } from '@tsugimori/egress/web-download';
import type {
  ChatRef,
  ImageLimits,
  InboundAttachment,
  ToolDefinition,
} from '@tsugimori/plugin-sdk';

import { parsePublicWebUrl, readWebBody } from '@tsugimori/egress';
import {
  mediaExtensions,
  safeExtension,
  writeDownloadFile,
} from '@tsugimori/egress/download-file';
import {
  downloadMime,
  webDownloadKind as kind,
  maxDownloadBytes,
  requestWebDownload,
  webDownloadTimeoutMs,
} from '@tsugimori/egress/web-download';
import {
  HostProgramMissing,
  ToolFailure,
  toolResultWithImages,
  webDownloadToolName,
} from '@tsugimori/plugin-sdk';

import { visual } from './attachments.ts';
import { findFfmpeg, prepareImage } from './media.ts';
import { systemMessages } from './system-messages.ts';
import { urlFilename } from './web-image.ts';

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
  signal: AbortSignal;
  temporaryFiles: Set<string>;
}

export function webDownloadTool({
  imageLimits,
  locale = 'en',
  workdir,
  task,
  io,
  observe,
}: {
  imageLimits?: ImageLimits;
  io?: PublicWebNetwork;
  /** The workspace locale of the note about a missing host program. */
  locale?: Config['locale'];
  observe?: (data: {
    durationMs: number;
    /** Why the download or its image preview failed. */
    error?: unknown;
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
    async run(args, { chat, getService, signal: caller, taskId }) {
      if (!task)
        throw new ToolFailure(
          'Temporary downloads require an active chat task',
        );
      const deadline = AbortSignal.timeout(webDownloadTimeoutMs);
      const signal = AbortSignal.any([caller, task.signal, deadline]);
      const started = performance.now();
      const original = (args as { url: string }).url;
      let status: number | undefined;
      let mime: string | undefined;
      let size: number | undefined;
      let final: URL | undefined;
      let ok = false;
      let failure: unknown;
      try {
        const url = parsePublicWebUrl(original, kind);
        final = url;
        const page = await getService?.('browser.downloads')?.get(url, signal);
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
        // Finish creating the directory even when cancelled, so no write
        // outlives the tool call.
        const directory = await workdir(chat);
        signal.throwIfAborted();
        const path = await writeDownloadFile(
          directory,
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
          if (!command) {
            failure = new HostProgramMissing('ffmpeg');
            return {
              ...result,
              note: systemMessages(locale).hostPrograms.downloadedImage,
            };
          }
          const image = await prepareImage(
            response.bytes,
            attachment,
            imageLimits,
            signal,
            command,
          );
          return toolResultWithImages(result, [image]);
        } catch (error) {
          caller.throwIfAborted();
          task.signal.throwIfAborted();
          failure = error;
          return {
            ...result,
            note: 'The downloaded image could not be prepared for this model.',
          };
        }
      } catch (error) {
        failure = error;
        caller.throwIfAborted();
        task.signal.throwIfAborted();
        if (deadline.aborted)
          throw new ToolFailure('Web file download timed out');
        throw error;
      } finally {
        observe?.({
          durationMs: performance.now() - started,
          error: failure,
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
