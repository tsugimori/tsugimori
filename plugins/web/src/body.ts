import type { IncomingMessage } from 'node:http';

/** The largest write request body the console sends, with room to spare. */
const maxBytes = 64 * 1024;

type JsonBody =
  | { error: string; ok: false; status: number }
  | { ok: true; value: Record<string, unknown> };

/**
 * Reads a JSON object request body. Only `application/json` is accepted, so
 * a cross-site form post, which cannot send that type, never reaches a write.
 */
export async function readJson(request: IncomingMessage): Promise<JsonBody> {
  const type = request.headers['content-type'] ?? '';
  if (!/^application\/json\s*(?:;|$)/i.test(type))
    return { ok: false, status: 415, error: 'json' };
  const declared = Number(request.headers['content-length']);
  if (declared > maxBytes) return { ok: false, status: 413, error: 'tooLarge' };
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > maxBytes) return { ok: false, status: 413, error: 'tooLarge' };
    chunks.push(chunk);
  }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (value && typeof value === 'object' && !Array.isArray(value))
      return { ok: true, value: value as Record<string, unknown> };
  } catch {
    // Reported below as invalid JSON.
  }
  return { ok: false, status: 400, error: 'invalid' };
}
