export interface MediaRange {
  end: number;
  start: number;
}

export interface MediaExtractionRequest {
  download: boolean;
  maxBytes: number;
  maxHeight: number;
  range?: MediaRange;
  subtitles?: readonly string[];
  url: URL;
}

export interface MediaExtractionContext {
  cookieFile?: string;
  ffmpeg?: string;
  outputDirectory: string;
  proxyUrl: string;
  signal: AbortSignal;
  taskId?: string;
}

export interface MediaSubtitleTrack {
  kind: 'manual' | 'auto';
  language: string;
  /** Filename relative to the extraction output directory. */
  path?: string;
}

export interface MediaExtractionResult {
  author?: string;
  description?: string;
  duration?: number;
  file?: {
    duration?: number;
    mime: string;
    /** Filename relative to the extraction output directory. */
    path: string;
  };
  issue?: 'size' | 'download' | 'ffmpeg';
  language?: string;
  subtitles?: readonly MediaSubtitleTrack[];
  title?: string;
  uploadDate?: string;
  uploader?: string;
  viewCount?: number;
  webpageUrl?: string;
}

export type MediaExtractionFailure =
  'unavailable' | 'no-media' | 'login' | 'failed';

export class MediaExtractionError extends Error {
  readonly reason: MediaExtractionFailure;

  /** `options.cause` keeps the extractor's own error for the task trace. */
  constructor(reason: MediaExtractionFailure, options?: ErrorOptions) {
    super(reason, options);
    this.reason = reason;
  }
}

export interface MediaExtractor {
  extract(
    request: MediaExtractionRequest,
    context: MediaExtractionContext,
  ): Promise<MediaExtractionResult>;
  /** The extractor handles profile selection itself. */
  handlesBrowserProfile?: true;
  name: string;
  supports(url: URL): boolean;
}

export function mediaSubtitleOrder(
  languages: readonly string[] | undefined,
  language?: string,
) {
  return languages?.length
    ? [...languages]
    : [
        ...new Set([
          ...(language ? [language] : []),
          'zh-Hant',
          'zh',
          'en',
          'ja',
        ]),
      ];
}

/** Language preference is applied within manual and automatic tracks. */
export function chooseMediaSubtitle(
  tracks: readonly MediaSubtitleTrack[],
  languages: readonly string[],
  fallback = false,
) {
  for (const kind of ['manual', 'auto'] as const) {
    const eligible = tracks.filter((track) => track.kind === kind);
    for (const language of languages) {
      const tag = language.toLowerCase();
      const track =
        eligible.find((track) => track.language.toLowerCase() === tag) ??
        eligible.find((track) =>
          track.language.toLowerCase().startsWith(tag + '-'),
        );
      if (track) return track;
    }
  }
  if (fallback)
    return tracks.find((track) => track.kind === 'manual') ?? tracks[0];
}
