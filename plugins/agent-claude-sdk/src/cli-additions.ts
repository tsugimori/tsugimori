import type {
  AgentCliAddition,
  AgentCliAdditionsRequest,
} from '@tsugimori/plugin-sdk';

import { renderStableInstructions } from '@tsugimori/plugin-sdk';
import { readdir, readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';

/*
 * The Claude CLI records every API request of a session in its session file
 * under `<home>/projects/<project>/<session>.jsonl`:
 *
 * - `api-request-shape`: the system prompt and tools, keyed by `shapeHash`;
 * - `api-request-blob`: one message of the request, keyed by its `hash`;
 * - `api-request`: a request, as the first `keep` messages of its `base`
 *   request followed by the `tail` message blobs.
 */

interface Block {
  text?: unknown;
  type?: unknown;
}

interface Message {
  content?: unknown;
  role?: unknown;
}

interface Request {
  base?: string;
  keep: number;
  shapeHash?: string;
  tail: string[];
  timestamp: number;
}

const reminder = '<system-reminder>';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function textBlocks(content: unknown): string[] {
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  return content.flatMap((block: Block) =>
    block?.type === 'text' && typeof block.text === 'string'
      ? [block.text]
      : [],
  );
}

async function sessionFile(home: string, workdir: string, sessionId: string) {
  const name = `${sessionId}.jsonl`;
  const projects = join(home, 'projects');
  // The CLI names a project after its working directory, shortening long ones.
  const project = (await realpath(workdir).catch(() => workdir)).replace(
    /[^a-zA-Z0-9]/g,
    '-',
  );
  const candidates = [
    project,
    ...(await readdir(projects).catch(() => [] as string[])).filter(
      (entry) => entry !== project,
    ),
  ];
  for (const directory of candidates) {
    const path = join(projects, directory, name);
    const text = await readFile(path, 'utf8').catch((error: unknown) => {
      if (isRecord(error) && error.code === 'ENOENT') return;
      throw error;
    });
    if (text !== undefined) return text;
  }
  throw new Error(
    `The Claude session file ${name} was not found under ${projects}`,
  );
}

/** Read the segments the Claude CLI added to the requests of one turn. */
export async function readClaudeAdditions(
  home: string,
  {
    endedAt,
    instructions,
    sessionId,
    startedAt,
    workdir,
  }: AgentCliAdditionsRequest,
): Promise<AgentCliAddition[]> {
  const text = await sessionFile(home, workdir, sessionId);
  const systems = new Map<string, string[]>();
  const blobs = new Map<string, Message>();
  const requests = new Map<string, Request>();
  for (const line of text.split('\n')) {
    if (!line.includes('"api-request')) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      // A line the CLI is still writing.
      continue;
    }
    if (!isRecord(entry)) continue;
    if (
      entry.type === 'api-request-shape' &&
      typeof entry.shapeHash === 'string' &&
      isRecord(entry.shape)
    )
      systems.set(entry.shapeHash, textBlocks(entry.shape.system));
    else if (
      entry.type === 'api-request-blob' &&
      typeof entry.hash === 'string' &&
      isRecord(entry.message)
    )
      blobs.set(entry.hash, entry.message);
    else if (entry.type === 'api-request' && typeof entry.id === 'string')
      requests.set(entry.id, {
        base: typeof entry.base === 'string' ? entry.base : undefined,
        keep: typeof entry.keep === 'number' ? entry.keep : 0,
        shapeHash:
          typeof entry.shapeHash === 'string' ? entry.shapeHash : undefined,
        tail: Array.isArray(entry.tail)
          ? entry.tail.filter((hash) => typeof hash === 'string')
          : [],
        timestamp:
          typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) : 0,
      });
  }
  if (!requests.size)
    throw new Error(
      'The Claude session file records no API requests; this CLI version may not record them',
    );

  const messages = new Map<string, (Message | undefined)[]>();
  const messagesOf = (id: string, depth = 0): (Message | undefined)[] => {
    const cached = messages.get(id);
    if (cached) return cached;
    const request = requests.get(id);
    if (!request) return [];
    // A request whose base is missing, such as one in the session a fork
    // copied, still contributes its own messages.
    const base =
      request.base && depth < requests.size
        ? messagesOf(request.base, depth + 1)
        : [];
    const list = [
      ...base.slice(0, request.keep),
      ...Array.from<undefined>({
        length: Math.max(0, request.keep - base.length),
      }),
      ...request.tail.map((hash) => blobs.get(hash)),
    ];
    messages.set(id, list);
    return list;
  };

  const sent = renderStableInstructions(instructions).trim();
  const additions: AgentCliAddition[] = [];
  const seen = new Set<string>();
  const add = (segment: AgentCliAddition) => {
    const text = segment.text.trim();
    if (!text || seen.has(text)) return;
    seen.add(text);
    additions.push({ ...segment, text });
  };
  let turnRequests = 0;
  for (const [id, request] of requests) {
    if (request.timestamp < startedAt || request.timestamp > endedAt) continue;
    turnRequests++;
    for (let text of systems.get(request.shapeHash ?? '') ?? []) {
      // The gateway's instructions are the system prompt the plugin passes.
      if (sent && sent.includes(text.trim())) continue;
      if (sent) text = text.replace(sent, '');
      add({ location: { kind: 'system-prompt' }, text });
    }
    for (const [index, message] of messagesOf(id).entries()) {
      if (!message) continue;
      const location = {
        kind: 'message' as const,
        index: index + 1,
        role: String(message.role),
      };
      for (const text of textBlocks(message.content))
        if (
          message.role === 'system' ||
          (message.role === 'user' && text.trimStart().startsWith(reminder))
        )
          add({ location, text });
    }
  }
  if (!turnRequests)
    throw new Error('The Claude session file has no API request in this turn');
  return additions;
}
