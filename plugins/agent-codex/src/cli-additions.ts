import type {
  AgentCliAddition,
  AgentCliAdditionsRequest,
} from '@tsugimori/plugin-sdk';

import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

/*
 * Codex records a thread in `<home>/sessions/YYYY/MM/DD/rollout-<time>-<thread>.jsonl`,
 * one `{ timestamp, type, payload }` line each:
 *
 * - `session_meta`: `base_instructions.text`, sent ahead of every request;
 * - `response_item`: one item of the model input, including the developer and
 *   context messages Codex adds itself;
 * - `compacted`: `replacement_history` replaces the items before it.
 */

const turnInstructions = '<trusted_turn_instructions>';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

async function rolloutFile(home: string, threadId: string) {
  const sessions = join(home, 'sessions');
  const matches: string[] = [];
  const visit = async (directory: string, depth: number): Promise<void> => {
    const entries = await readdir(directory, { withFileTypes: true }).catch(
      (error: unknown) => {
        if (isRecord(error) && error.code === 'ENOENT') return [];
        throw error;
      },
    );
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isDirectory() && depth < 3) await visit(path, depth + 1);
      else if (
        entry.isFile() &&
        entry.name.startsWith('rollout-') &&
        (entry.name.includes(`-${threadId}.`) ||
          entry.name.includes(`-${threadId}_`))
      )
        matches.push(path);
    }
  };
  await visit(sessions, 0);
  const path = matches.sort().at(-1);
  if (!path)
    throw new Error(
      `The Codex rollout of thread ${threadId} was not found under ${sessions}`,
    );
  if (!path.endsWith('.jsonl'))
    throw new Error(`The Codex rollout ${path} is compressed`);
  return readFile(path, 'utf8');
}

function textParts(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  return content.flatMap((part: unknown) =>
    isRecord(part) &&
    (part.type === 'input_text' || part.type === 'text') &&
    typeof part.text === 'string'
      ? [part.text]
      : [],
  );
}

/** Text the gateway sends starts with a JSON context line or its turn instructions. */
function isCodexContext(text: string) {
  const start = text.trimStart();
  return (
    (start.startsWith('<') && !start.startsWith(turnInstructions)) ||
    start.startsWith('# AGENTS.md instructions')
  );
}

/** Read the segments Codex added to the model input of one turn. */
export async function readCodexAdditions(
  home: string,
  { endedAt, sessionId, startedAt }: AgentCliAdditionsRequest,
): Promise<AgentCliAddition[]> {
  const text = await rolloutFile(home, sessionId);
  let base: string | undefined;
  let history: unknown[] = [];
  let turnItems = 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      // A line Codex is still writing.
      continue;
    }
    if (!isRecord(entry) || !isRecord(entry.payload)) continue;
    const at =
      typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) : NaN;
    if (at > endedAt) break;
    const { payload } = entry;
    if (entry.type === 'session_meta') {
      const instructions = payload.base_instructions;
      const value = isRecord(instructions) ? instructions.text : instructions;
      if (typeof value === 'string') base = value;
    } else if (
      entry.type === 'compacted' &&
      Array.isArray(payload.replacement_history)
    )
      history = [...payload.replacement_history];
    else if (entry.type === 'response_item') {
      history.push(payload);
      if (at >= startedAt) turnItems++;
    }
  }
  if (!turnItems)
    throw new Error('The Codex rollout has no model input in this turn');

  const additions: AgentCliAddition[] = [];
  const seen = new Set<string>();
  const add = (segment: AgentCliAddition) => {
    const value = segment.text.trim();
    if (!value || seen.has(value)) return;
    seen.add(value);
    additions.push({ ...segment, text: value });
  };
  if (base) add({ location: { kind: 'system-prompt' }, text: base });
  let index = 0;
  for (const item of history) {
    if (!isRecord(item) || item.type !== 'message') continue;
    index++;
    const role = String(item.role);
    for (const part of textParts(item.content))
      if (role === 'developer' || role === 'system')
        add({ location: { kind: 'message', index, role }, text: part });
      else if (role === 'user' && isCodexContext(part))
        add({ location: { kind: 'message', index, role }, text: part });
  }
  return additions;
}
