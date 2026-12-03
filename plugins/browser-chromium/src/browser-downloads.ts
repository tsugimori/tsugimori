import type { DownloadResponse } from '@tsugimori/egress/web-download';
import type { CDPSession } from 'playwright-core';

import { writeDownloadFile } from '@tsugimori/egress/download-file';
import { maxDownloadBytes } from '@tsugimori/egress/web-download';
import { untilAborted } from '@tsugimori/plugin-sdk';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

interface Recording extends Omit<DownloadResponse, 'bytes'> {
  key: string;
  size: number;
}

type RecordedFile = Omit<DownloadResponse, 'bytes'> & { path: string };

function cacheKey(source: string) {
  const url = URL.parse(source);
  if (
    (url?.protocol !== 'http:' && url?.protocol !== 'https:') ||
    url.username ||
    url.password
  )
    return;
  url.hash = '';
  return url.href;
}

export class BrowserDownloads {
  readonly #signal: AbortSignal;
  readonly #files = new Map<string, Promise<RecordedFile | undefined>>();
  readonly #writes = new Set<Promise<RecordedFile | undefined>>();
  readonly #maxFileBytes: number;
  readonly #registerTemporaryFile?: (path: string) => void;
  readonly #maxTaskBytes: number;
  #used = 0;
  #directory?: Promise<string>;

  constructor(
    signal: AbortSignal,
    maxFileBytes = maxDownloadBytes,
    maxTaskBytes = 100 * 1024 * 1024,
    registerTemporaryFile?: (path: string) => void,
  ) {
    this.#signal = signal;
    this.#maxFileBytes = maxFileBytes;
    this.#maxTaskBytes = maxTaskBytes;
    this.#registerTemporaryFile = registerTemporaryFile;
  }

  async get(
    url: URL,
    signal: AbortSignal,
  ): Promise<DownloadResponse | undefined> {
    const key = cacheKey(url.href);
    if (!key) return;
    const file = await untilAborted(signal, async () => this.#files.get(key));
    if (!file) return;
    const { path, ...response } = file;
    try {
      return { ...response, bytes: await readFile(path, { signal }) };
    } catch {
      signal.throwIfAborted();
    }
  }

  async close() {
    await Promise.all(this.#writes);
    if (this.#directory) {
      const directory = await this.#directory.catch(() => undefined);
      if (directory) await rm(directory, { recursive: true, force: true });
    }
    this.#files.clear();
  }

  #save(
    { key, size, ...response }: Recording,
    aliases: string[],
    session: CDPSession,
    requestId: string,
  ) {
    if (
      this.#signal.aborted ||
      !size ||
      size > this.#maxTaskBytes - this.#used ||
      this.#files.has(key)
    )
      return;
    this.#used += size;
    const write = (async () => {
      // The inspector returns the body already loaded by Chromium.
      // Playwright's Response.body() can refetch some resource types.
      const { body, base64Encoded } = await session.send(
        'Network.getResponseBody',
        { requestId },
      );
      const bytes = Buffer.from(body, base64Encoded ? 'base64' : 'utf8');
      // Chromium may evict the body or transcode text. Use the guarded
      // download path if the inspector cannot provide the original size.
      if (bytes.byteLength !== size) return;
      this.#signal.throwIfAborted();
      const directory = await (this.#directory ??= mkdtemp(
        join(tmpdir(), 'tsugimori-web-'),
      ));
      const path = await writeDownloadFile(
        directory,
        'response-',
        '',
        bytes,
        this.#signal,
      );
      this.#registerTemporaryFile?.(path);
      return { ...response, path };
    })().catch(() => undefined);

    const keys = [key, ...aliases];
    this.#writes.add(write);
    for (const alias of keys)
      if (!this.#files.has(alias)) this.#files.set(alias, write);
    void write.then((file) => {
      this.#writes.delete(write);
      if (file) return;
      this.#used -= size;
      for (const alias of keys)
        if (this.#files.get(alias) === write) this.#files.delete(alias);
    });
  }

  async record(session: CDPSession, signal: AbortSignal) {
    const pending = new Map<string, Recording>();
    const redirects = new Map<string, string[]>();
    const stop = () => {
      pending.clear();
      redirects.clear();
      signal.removeEventListener('abort', stop);
    };
    signal.throwIfAborted();
    signal.addEventListener('abort', stop, { once: true });
    session.once('close', stop);
    session.on(
      'Network.requestWillBeSent',
      ({ requestId, redirectResponse }) => {
        if (!redirectResponse || signal.aborted) return;
        const key = cacheKey(redirectResponse.url);
        if (!key) return;
        const chain = redirects.get(requestId);
        if (!chain) redirects.set(requestId, [key]);
        else if (chain.length < 20) chain.push(key);
      },
    );
    session.on('Network.responseReceived', ({ requestId, response, type }) => {
      const key = cacheKey(response.url);
      const mime = response.mimeType;
      if (
        !key ||
        signal.aborted ||
        this.#files.has(key) ||
        this.#used >= this.#maxTaskBytes ||
        response.status < 200 ||
        response.status >= 300 ||
        response.status === 206 ||
        /^(?:text\/html|application\/xhtml\+xml)$/i.test(mime) ||
        (type === 'Document' && !mime)
      )
        return;
      const headers = Object.entries(response.headers);
      const length = headers.find(
        ([name]) => name.toLowerCase() === 'content-length',
      )?.[1];
      if (
        Number(length) >
        Math.min(this.#maxFileBytes, this.#maxTaskBytes - this.#used)
      )
        return;
      const contentType = headers.find(
        ([name]) => name.toLowerCase() === 'content-type',
      )?.[1];
      pending.set(requestId, {
        key,
        url: new URL(response.url),
        contentType:
          typeof contentType === 'string' ? contentType : mime || undefined,
        status: response.status,
        size: 0,
      });
    });
    session.on('Network.dataReceived', ({ requestId, dataLength }) => {
      const recording = pending.get(requestId);
      if (!recording) return;
      recording.size += dataLength;
      if (recording.size > this.#maxFileBytes) pending.delete(requestId);
    });
    session.on('Network.loadingFailed', ({ requestId }) => {
      pending.delete(requestId);
      redirects.delete(requestId);
    });
    session.on('Network.loadingFinished', ({ requestId }) => {
      const recording = pending.get(requestId);
      const from = redirects.get(requestId) ?? [];
      pending.delete(requestId);
      redirects.delete(requestId);
      if (recording) this.#save(recording, from, session, requestId);
    });
    // The inspector needs space for both the original data and its base64
    // representation during conversion. The disk limits count original bytes.
    const inspectorBytes = Math.ceil(this.#maxFileBytes / 3) * 4;
    await session.send('Network.enable', {
      maxResourceBufferSize: inspectorBytes,
      maxTotalBufferSize: this.#maxFileBytes + inspectorBytes,
    });
  }
}
