/**
 * The job's MCP server (stdio), started by Claude Code inside the job
 * container. It has no imports beyond Node, because only this directory is
 * mounted. Tool calls are appended to `$TSUGIMORI_JOB_DIR/mcp.jsonl`, which
 * the runner reads.
 */
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

export const jobMcpTools = [
  {
    name: 'progress',
    description:
      'Report a milestone to the person who started this job, in one short line (max 300 characters). Use it for real progress, not for every step.',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string', maxLength: 300 } },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'ask',
    description:
      'Ask a question that blocks your work. After calling this tool, end your turn at once; the answer arrives as the next user message. Give options when the answer is a choice.',
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string', maxLength: 4000 },
        options: {
          type: 'array',
          items: { type: 'string', maxLength: 100 },
          maxItems: 10,
        },
      },
      required: ['question'],
      additionalProperties: false,
    },
  },
  {
    name: 'delivery',
    description:
      'Report how you delivered the work, once, right before your final message: the branch you pushed (ref), the commit it points to (sha), the base commit your commits sit on (base), and in url the pull request or merge request you opened or updated. When you pushed the branch but could not open the pull/merge request, leave url out and pass compareUrl, the page where the owner can open one (such as a GitHub compare page). When a push or the pull/merge request failed, pass error with the full command output, together with whatever did succeed.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string', maxLength: 200 },
        sha: { type: 'string', pattern: '^[0-9a-f]{40,64}$' },
        base: { type: 'string', pattern: '^[0-9a-f]{40,64}$' },
        url: { type: 'string', maxLength: 500 },
        compareUrl: { type: 'string', maxLength: 500 },
        error: { type: 'string', maxLength: 16000 },
      },
      additionalProperties: false,
    },
  },
];

export interface JobMcpDelivery {
  at: number;
  base?: string;
  compareUrl?: string;
  error?: string;
  ref?: string;
  sha?: string;
  tool: 'delivery';
  url?: string;
}

export type JobMcpRecord =
  | { at: number; options?: string[]; question: string; tool: 'ask' }
  | { at: number; text: string; tool: 'progress' }
  | JobMcpDelivery;

const shaPattern = /^[0-9a-f]{40,64}$/u;

interface Request {
  id?: number | string;
  method: string;
  params?: { arguments?: Record<string, unknown>; name?: string };
}

/** Handles one JSON-RPC request; returns the response or undefined for notifications. */
export function handleJobMcp(
  request: Request,
  record: (entry: JobMcpRecord) => void,
  now = Date.now,
) {
  const reply = (result: unknown) =>
    request.id === undefined
      ? undefined
      : { jsonrpc: '2.0', id: request.id, result };
  const fail = (code: number, message: string) =>
    request.id === undefined
      ? undefined
      : { jsonrpc: '2.0', id: request.id, error: { code, message } };
  const text = (value: string, isError = false) =>
    reply({
      content: [{ type: 'text', text: value }],
      ...(isError && { isError }),
    });
  switch (request.method) {
    case 'initialize':
      return reply({
        protocolVersion: '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'tsugimori-job', version: '1' },
      });
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({ tools: jobMcpTools });
    case 'tools/call': {
      const args = request.params?.arguments ?? {};
      if (request.params?.name === 'progress') {
        if (typeof args.text !== 'string' || !args.text.trim())
          return text('progress needs a text.', true);
        record({
          tool: 'progress',
          text: args.text.trim().slice(0, 300),
          at: now(),
        });
        return text('Sent.');
      }
      if (request.params?.name === 'ask') {
        if (typeof args.question !== 'string' || !args.question.trim())
          return text('ask needs a question.', true);
        const options = Array.isArray(args.options)
          ? args.options.filter(
              (option): option is string => typeof option === 'string',
            )
          : undefined;
        record({
          tool: 'ask',
          question: args.question.trim(),
          ...(options?.length && { options: options.slice(0, 10) }),
          at: now(),
        });
        return text(
          'Question recorded. End your turn now without further tool calls; the answer arrives as the next message.',
        );
      }
      if (request.params?.name === 'delivery') {
        const field = (name: string, max: number) =>
          typeof args[name] === 'string' && args[name].trim()
            ? args[name].trim().slice(0, max)
            : undefined;
        const entry: JobMcpDelivery = { tool: 'delivery', at: now() };
        const ref = field('ref', 200);
        const sha = field('sha', 64);
        const base = field('base', 64);
        const url = field('url', 500);
        const compareUrl = field('compareUrl', 500);
        const error = field('error', 16_000);
        if ((sha && !shaPattern.test(sha)) || (base && !shaPattern.test(base)))
          return text('sha and base are full commit hashes.', true);
        if (Boolean(ref) !== Boolean(sha))
          return text('Pass ref and sha together.', true);
        if (url && compareUrl)
          return text(
            'Pass url for a pull/merge request you opened, or compareUrl when you could not open one, not both.',
            true,
          );
        if (!ref && !error)
          return text(
            'Pass ref and sha, or error when nothing was pushed.',
            true,
          );
        Object.assign(entry, {
          ...(ref && { ref }),
          ...(sha && { sha }),
          ...(base && { base }),
          ...(url && { url }),
          ...(compareUrl && { compareUrl }),
          ...(error && { error }),
        });
        record(entry);
        return text('Recorded.');
      }
      return fail(-32602, `Unknown tool ${String(request.params?.name)}`);
    }
    default:
      return request.method.startsWith('notifications/')
        ? undefined
        : fail(-32601, `Unknown method ${request.method}`);
  }
}

export function runJobMcp(dir = process.env.TSUGIMORI_JOB_DIR) {
  if (!dir) {
    console.error('TSUGIMORI_JOB_DIR is not set');
    process.exit(2);
  }
  const file = join(dir, 'mcp.jsonl');
  const lines = createInterface({ input: process.stdin });
  lines.on('line', (line) => {
    if (!line.trim()) return;
    let request: Request;
    try {
      request = JSON.parse(line) as Request;
    } catch {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error' },
        }) + '\n',
      );
      return;
    }
    const response = handleJobMcp(request, (entry) =>
      appendFileSync(file, JSON.stringify(entry) + '\n'),
    );
    if (response) process.stdout.write(JSON.stringify(response) + '\n');
  });
}

if (import.meta.url === `file://${process.argv[1]}`) runJobMcp();
