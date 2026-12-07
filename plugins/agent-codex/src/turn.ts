import type {
  AgentCompaction,
  AgentEvent,
  ApprovalRequest,
  ContextBlock,
  SupplementGate,
  ToolMetadata,
} from '@tsugimori/plugin-sdk';

import {
  finalAgentText,
  renderTurnContext,
  webSearchTraceName,
} from '@tsugimori/plugin-sdk';
import { createHash } from 'node:crypto';
import { isAbsolute, resolve } from 'node:path';

import type { AppServer, ServerFrame } from './app-server.ts';

import { asRecord } from './app-server.ts';
import { contextWindow } from './compaction.ts';
import {
  webSearchArgs,
  webSearchResult,
  webSearchTimestamp,
} from './web-search.ts';

export const approvalsReviewer = 'user';

const approvalMethods = new Set([
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/permissions/requestApproval',
]);

const nativeTools: Readonly<Record<string, { name: string } & ToolMetadata>> = {
  commandExecution: { name: 'command' },
  fileChange: { name: 'file_change' },
  webSearch: { name: webSearchTraceName, readOnly: true },
  imageView: { name: 'image_view', readOnly: true },
  imageGeneration: { name: 'image_generation' },
};

const toolItems = new Set([
  'commandExecution',
  'collabAgentToolCall',
  'collabToolCall',
  'dynamicToolCall',
  'fileChange',
  'imageView',
  'mcpToolCall',
  'sleep',
]);

export function observeSupplementFrame(
  gate: SupplementGate,
  turnId: string,
  frame: ServerFrame,
) {
  const { method, params } = frame;
  if (method === 'turn/completed') {
    const turn = asRecord(params.turn);
    if (turn.id === turnId && turn.status === 'completed') gate.finish();
    return;
  }
  if (params.turnId !== turnId) return;
  if (method === 'item/tool/call' && frame.id !== undefined) {
    gate.startTool(`rpc:${frame.id}`);
    return;
  }
  if (method !== 'item/started' && method !== 'item/completed') return;
  const { type, id, phase, delivery, action } = asRecord(params.item);
  if (type === 'agentMessage' && delivery !== 'async') {
    if (phase === 'final_answer') gate.finish();
    else if (phase == null) gate.pause();
  } else if (
    typeof type === 'string' &&
    typeof id === 'string' &&
    (toolItems.has(type) || type === 'webSearch')
  ) {
    if (method === 'item/completed') gate.finishTool(`item:${id}`);
    // Standalone search starts without an action. Hosted search runs within the request.
    else if (type !== 'webSearch' || action === null)
      gate.startTool(`item:${id}`);
  }
}

/**
 * Files a starting shell command reads, from the read actions Codex parses
 * out of the command, such as `cat` or `sed -n`. Paths are relative to the
 * command's working directory. Commands Codex cannot parse report none.
 */
export function commandReads(
  { method, params }: ServerFrame,
  workdir: string,
): string[] {
  if (method !== 'item/started') return [];
  const item = asRecord(params.item);
  if (item.type !== 'commandExecution' || !Array.isArray(item.commandActions))
    return [];
  const cwd = typeof item.cwd === 'string' ? item.cwd : workdir;
  return item.commandActions.flatMap((action) => {
    const { type, path } = asRecord(action);
    return type === 'read' && typeof path === 'string' && path
      ? [resolve(cwd, path)]
      : [];
  });
}

export function renderContext(blocks: ContextBlock[], resumed: boolean) {
  return renderTurnContext(
    blocks,
    (block) => !resumed || block.source === 'message',
  );
}

export class TurnFrames {
  readonly #frames: ServerFrame[] = [];
  #ready = Promise.withResolvers<void>();

  push = (frame: ServerFrame) => {
    this.#frames.push(frame);
    this.#ready.resolve();
  };

  async next(signal: AbortSignal): Promise<ServerFrame> {
    while (!this.#frames.length) {
      signal.throwIfAborted();
      const abort = () => this.#ready.resolve();
      signal.addEventListener('abort', abort, { once: true });
      try {
        await this.#ready.promise;
      } finally {
        signal.removeEventListener('abort', abort);
        this.#ready = Promise.withResolvers<void>();
      }
    }
    signal.throwIfAborted();
    return this.#frames.shift()!;
  }
}

export function lastUsage(params: ServerFrame['params']) {
  return asRecord(asRecord(params.tokenUsage).last);
}

function isCompactionUsage({
  inputTokens,
  outputTokens,
}: Record<string, unknown>) {
  // Codex publishes a replacement context estimate with zero billable input/output.
  return inputTokens === 0 && outputTokens === 0;
}

export class TurnCompactions {
  readonly #items = new Map<
    string,
    { startedAt: number; tokensAfter?: number; tokensBefore?: number }
  >();
  #latest?: number;
  #replacement?: Pick<AgentCompaction, 'tokensAfter' | 'tokensBefore'>;

  constructor(tokensBefore?: number) {
    this.#latest = tokensBefore;
  }

  observe({ method, params }: ServerFrame) {
    if (method === 'thread/tokenUsage/updated') {
      const usage = lastUsage(params);
      const { totalTokens } = usage;
      if (typeof totalTokens === 'number') {
        this.#replacement = isCompactionUsage(usage)
          ? { tokensBefore: this.#latest, tokensAfter: totalTokens }
          : undefined;
        if (this.#items.size === 1 && this.#replacement)
          this.#items.values().next().value!.tokensAfter = totalTokens;
        this.#latest = totalTokens;
      }
      return;
    }
    const { item, startedAtMs, completedAtMs } = params;
    const { type, id } = asRecord(item);
    if (type !== 'contextCompaction' || typeof id !== 'string') return;
    if (method === 'item/started') {
      this.#items.set(id, {
        startedAt: typeof startedAtMs === 'number' ? startedAtMs : Date.now(),
        tokensBefore: this.#latest,
      });
      return;
    }
    if (method !== 'item/completed') return;
    const start = this.#items.get(id);
    this.#items.delete(id);
    const endedAt =
      typeof completedAtMs === 'number' ? completedAtMs : Date.now();
    const details = {
      durationMs: start && Math.max(0, endedAt - start.startedAt),
      tokensBefore: start?.tokensBefore ?? this.#replacement?.tokensBefore,
      tokensAfter: start?.tokensAfter ?? this.#replacement?.tokensAfter,
    };
    this.#replacement = undefined;
    return details;
  }
}

function toolData(item: Record<string, unknown>) {
  switch (item.type) {
    case 'commandExecution':
      return {
        args:
          typeof item.command === 'string'
            ? { command: item.command, cwd: item.cwd }
            : undefined,
        result:
          item.aggregatedOutput ?? item.output ?? item.error ?? item.exitCode,
      };
    case 'fileChange':
      return { args: item.changes, result: item.output ?? item.error };
    case 'imageView':
      return { args: item.path, result: item.result };
    default:
      return {
        args: item.arguments ?? item.prompt,
        result: item.error ?? item.result ?? item.contentItems,
      };
  }
}

export class TurnOutput {
  readonly #items = new Map<string, Record<string, unknown>>();
  readonly #summaries = new Map<string, Set<number>>();
  readonly #streamedText = new Set<string>();
  readonly #completed = new Set<string>();
  #final: string | undefined;

  readonly #frameworkTools: ReadonlySet<string>;
  readonly #verbatimFinal: boolean;

  constructor(
    frameworkTools: ReadonlySet<string> = new Set(),
    verbatimFinal = false,
  ) {
    this.#frameworkTools = frameworkTools;
    this.#verbatimFinal = verbatimFinal;
  }

  get hasFinalMessage() {
    return this.#final !== undefined;
  }

  nativeTool(item: Record<string, unknown>) {
    if (typeof item.type !== 'string') return;
    const native = Object.hasOwn(nativeTools, item.type)
      ? nativeTools[item.type]
      : undefined;
    const name =
      native?.name ??
      (typeof item.tool === 'string' ? item.tool : undefined) ??
      (toolItems.has(item.type) ? item.type : undefined);
    if (
      name &&
      (item.type !== 'dynamicToolCall' || !this.#frameworkTools.has(name))
    )
      return native ?? { name };
  }

  events({ method, params }: ServerFrame, knownWindow?: number): AgentEvent[] {
    if (
      method === 'item/agentMessage/delta' &&
      typeof params.delta === 'string'
    ) {
      if (typeof params.itemId === 'string')
        this.#streamedText.add(params.itemId);
      return [{ type: 'text.delta', text: params.delta }];
    }
    if (
      method === 'item/reasoning/summaryTextDelta' &&
      typeof params.itemId === 'string' &&
      typeof params.summaryIndex === 'number' &&
      typeof params.delta === 'string'
    ) {
      const parts = this.#summaries.get(params.itemId) ?? new Set<number>();
      const separator =
        parts.size > 0 && !parts.has(params.summaryIndex) ? '\n\n' : '';
      parts.add(params.summaryIndex);
      this.#summaries.set(params.itemId, parts);
      return [{ type: 'reasoning', text: separator + params.delta }];
    }
    if (method === 'thread/tokenUsage/updated') {
      const usage = lastUsage(params);
      const { costUsd, totalTokens } = usage;
      const window =
        contextWindow(asRecord(params.tokenUsage).modelContextWindow) ??
        knownWindow;
      const context = {
        ...(window !== undefined && { contextWindow: window }),
        contextTokens: typeof totalTokens === 'number' ? totalTokens : null,
      };
      if (isCompactionUsage(usage)) return [{ type: 'usage', ...context }];
      return [
        {
          type: 'usage',
          ...(typeof costUsd === 'number' && { costUsd }),
          ...context,
          ...(typeof usage.cachedInputTokens === 'number' && {
            cachedInputTokens: usage.cachedInputTokens,
          }),
          inputTokens:
            typeof usage.inputTokens === 'number'
              ? usage.inputTokens
              : undefined,
          outputTokens:
            typeof usage.outputTokens === 'number'
              ? usage.outputTokens
              : undefined,
        },
      ];
    }
    if (method !== 'item/started' && method !== 'item/completed') return [];
    const item = asRecord(params.item);
    if (typeof item.type !== 'string' || typeof item.id !== 'string') return [];
    const callId = item.id;
    const tool = this.nativeTool(item);
    const webSearch = item.type === 'webSearch';
    const started = this.#items.get(callId);
    const data = toolData(item);
    const args = webSearch ? webSearchArgs(item, started) : data.args;
    if (method === 'item/started') {
      this.#items.set(
        callId,
        webSearch
          ? {
              ...item,
              startedAtMs:
                webSearchTimestamp(params.startedAtMs, item.startedAtMs) ??
                Date.now(),
            }
          : item,
      );
      return tool
        ? [
            {
              type: 'tool.started',
              callId,
              ...tool,
              ...(args === undefined ? {} : { args }),
            },
          ]
        : [];
    }
    this.#items.delete(callId);
    this.#complete(item);
    if (item.type === 'reasoning') {
      const streamed = this.#summaries.get(callId);
      this.#summaries.delete(callId);
      const summary = Array.isArray(item.summary)
        ? item.summary
            .filter(
              (text, index) =>
                typeof text === 'string' && !streamed?.has(index),
            )
            .join('\n\n')
        : '';
      return summary
        ? [
            {
              type: 'reasoning',
              text: (streamed?.size ? '\n\n' : '') + summary,
            },
          ]
        : [];
    }
    if (
      item.type === 'agentMessage' &&
      item.phase === 'commentary' &&
      !this.#streamedText.delete(callId) &&
      typeof item.text === 'string'
    )
      return [{ type: 'text.delta', text: item.text }];
    this.#streamedText.delete(callId);
    if (!tool) return [];
    const failed =
      item.status === 'failed' ||
      item.status === 'cancelled' ||
      item.success === false ||
      (item.type === 'commandExecution' &&
        typeof item.exitCode === 'number' &&
        item.exitCode !== 0);
    const status =
      item.status === 'declined' ? 'denied' : failed ? 'error' : 'ok';
    const result = webSearch
      ? webSearchResult(item, started, params, status)
      : data.result;
    return [
      {
        type: 'tool.finished',
        callId,
        ...tool,
        status,
        ...(args === undefined ? {} : { args }),
        ...(result === undefined ? {} : { result }),
      },
    ];
  }

  final(turn: Record<string, unknown>) {
    if (Array.isArray(turn.items))
      for (const item of turn.items) this.#complete(asRecord(item));
    return this.#final ?? '';
  }

  toolResult() {
    this.#final = undefined;
  }

  #complete({ type, id, phase, text, delivery }: Record<string, unknown>) {
    if (
      typeof type !== 'string' ||
      typeof id !== 'string' ||
      this.#completed.has(id)
    )
      return;
    this.#completed.add(id);
    if (
      toolItems.has(type) ||
      Object.hasOwn(nativeTools, type) ||
      type === 'functionCallOutput'
    )
      this.toolResult();
    else if (
      type === 'agentMessage' &&
      delivery !== 'async' &&
      (phase === 'final_answer' || phase == null) &&
      typeof text === 'string'
    ) {
      if (this.#verbatimFinal)
        this.#final =
          this.#final === undefined ? text : this.#final + '\n' + text;
      else this.#final = finalAgentText(text, this.#final);
    }
  }

  approval(
    { method, id, params }: ServerFrame,
    workdir: string,
  ): ApprovalRequest | undefined {
    if (!approvalMethods.has(method) || id === undefined) return;
    const cwd = typeof params.cwd === 'string' ? params.cwd : workdir;
    const item =
      typeof params.itemId === 'string'
        ? this.#items.get(params.itemId)
        : undefined;
    let details: unknown;
    let action: string;
    switch (method) {
      case 'item/commandExecution/requestApproval':
        action = 'codex.command';
        details = {
          command: params.command ?? item?.command,
          itemId:
            typeof (params.command ?? item?.command) === 'string' &&
            params.kind !== 'writeStdin'
              ? undefined
              : params.itemId,
          kind: params.kind,
          approvalId:
            params.kind === 'writeStdin' ? params.approvalId : undefined,
          network: params.networkApprovalContext,
        };
        break;
      case 'item/fileChange/requestApproval':
        action = 'codex.file_change';
        details = {
          grantRoot: params.grantRoot,
          changes: item?.changes,
          itemId: item?.changes ? undefined : params.itemId,
        };
        break;
      default:
        action = 'codex.permissions';
        details = params.permissions;
    }
    const scope = JSON.stringify({ cwd, details });
    return {
      action,
      resource: {
        type: 'project',
        id: createHash('sha256').update(scope).digest('hex'),
      },
      description: (displayPath) => {
        const base = resolve(workdir, cwd);
        const showPath = (value: unknown) =>
          typeof value === 'string' ? displayPath(resolve(base, value)) : value;
        const text = JSON.stringify(
          { cwd: displayPath(base), details },
          (key, value: unknown) => {
            if (key === 'path' || key === 'move_path' || key === 'grantRoot')
              return showPath(value);
            if (action === 'codex.permissions') {
              if ((key === 'read' || key === 'write') && Array.isArray(value))
                return value.map(showPath);
              if (
                key === 'pattern' &&
                typeof value === 'string' &&
                isAbsolute(value)
              )
                return showPath(value);
            }
            return value;
          },
        );
        return text.length > 3_500 ? text.slice(0, 3_500) + '…' : text;
      },
    };
  }
}

export async function declineApproval(server: AppServer, frame: ServerFrame) {
  if (frame.id === undefined) return;
  if (frame.method === 'item/permissions/requestApproval') {
    await server.answer(frame.id, { permissions: {}, scope: 'turn' });
  } else {
    await server.answer(frame.id, { decision: 'decline' });
  }
}
