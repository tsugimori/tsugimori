import type { WorkspaceConfig } from '@tsugimori/config';
import type {
  ToolCallStatus,
  ToolContext,
  ToolMetadata,
} from '@tsugimori/plugin-sdk';
import type { Store, ToolCallRecord } from '@tsugimori/storage';

import { splitToolResult } from '@tsugimori/plugin-sdk';

import type { Logger } from './hooks.ts';

import { describeError } from './errors.ts';
import { workspaceEditAction } from './workspace-edit.ts';

const redacted = '[redacted]';
const sensitive = /token|secret|password|api[_-]?key|authorization/i;
const references = /env$/i;
const formatOmitted = new Intl.NumberFormat('en-US');

function envReferences(value: unknown, names: Set<string>) {
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    if (references.test(key) && typeof child === 'string') names.add(child);
    else envReferences(child, names);
  }
}

function redactText(text: string) {
  return text
    .replace(/\bbot\d+:[\w-]+/g, redacted)
    .replace(/\bBearer[ \t]+[a-z0-9._~+/=-]+/gi, 'Bearer ' + redacted)
    .replace(
      /\b(?:sk-[\w-]+|gh[pousr]_[\w-]+|github_pat_[\w-]+|xox[\w]*-[\w-]+)/gi,
      redacted,
    )
    .replace(/\beyJ[\w-]{5,}\.[\w-]{5,}\.[\w-]{5,}/g, redacted)
    .replace(
      /(\b(?:[\w-]*(?:token|secret|password|api[_-]?key)[\w-]*|authorization)["']?\s*[:=]\s*)(?:\[redacted\]|Bearer[ \t]+\[redacted\]|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,;}&]+)/gi,
      '$1' + redacted,
    )
    .replace(
      /(\bkey["']?\s*[:=]\s*)["']?[a-z0-9_+/=-]{32,}["']?/gi,
      '$1' + redacted,
    );
}

function redactSourceUrl(args: unknown) {
  if (!args || typeof args !== 'object') return args;
  const clean = { ...args } as Record<string, unknown>;
  for (const key of ['url', 'path']) {
    const value = clean[key];
    if (
      typeof value !== 'string' ||
      (key === 'path' && !/^https?:\/\//i.test(value))
    )
      continue;
    const url = URL.parse(value);
    clean[key] =
      url?.protocol === 'http:' || url?.protocol === 'https:'
        ? url.origin + url.pathname
        : redacted;
  }
  return clean;
}

function redactToolUrls(args: unknown) {
  const clean = redactSourceUrl(args) as Record<string, unknown> | undefined;
  if (clean && typeof clean === 'object')
    for (const key of ['images', 'items']) {
      const sources = clean[key];
      if (Array.isArray(sources)) clean[key] = sources.map(redactSourceUrl);
    }
  return clean;
}

function recordedResult(
  { details, webReader }: ToolMetadata,
  value: unknown,
  imagesOnly = false,
) {
  if (details?.result === 'omit') return;
  const { result, images } = splitToolResult(value);
  if (imagesOnly && !images.length) return;
  if (
    (details?.result === 'browserSnapshot' ||
      details?.result === 'browserScreenshot') &&
    result &&
    typeof result === 'object' &&
    'screenshot' in result &&
    typeof result.screenshot === 'string'
  )
    return { screenshot: result.screenshot };
  if (details?.result === 'browserScreenshot') return;
  const browseResult =
    details?.result === 'browserSnapshot' &&
    result &&
    typeof result === 'object' &&
    'controls' in result
      ? Object.fromEntries(
          Object.entries(result).filter(([key]) => key !== 'controls'),
        )
      : result;
  const normal =
    (webReader || details?.redactResultUrls) && !(result instanceof Error)
      ? redactToolUrls(browseResult)
      : browseResult;
  return images.length
    ? {
        imageCount: images.length,
        images: images.map(({ data, mime }) => ({
          mime,
          size: Buffer.byteLength(data, 'base64'),
        })),
        result: normal,
      }
    : normal;
}

export function capToolDetail(text: string, limit: number) {
  if (text.length <= limit) return text;
  const marker = (omitted: number) =>
    `…[omitted ${formatOmitted.format(omitted)} chars]…`;
  const available = limit - marker(text.length).length;
  const headLength = Math.ceil((available * 2) / 3);
  const head = text.slice(0, headLength).replace(/[\uD800-\uDBFF]$/u, '');
  const tail = text
    .slice(-(available - headLength))
    .replace(/^[\uDC00-\uDFFF]/u, '');
  return head + marker(text.length - head.length - tail.length) + tail;
}

function capBytes(text: string, limit: number) {
  const bytes = Buffer.from(text);
  if (bytes.length <= limit) return text;
  const marker = (omitted: number) => `…[truncated ${omitted} bytes]`;
  let length = limit - Buffer.byteLength(marker(bytes.length));
  while ((bytes[length]! & 0xc0) === 0x80) length--;
  return bytes.subarray(0, length).toString() + marker(bytes.length - length);
}

/** Redacts configured secrets and credential values from free text. */
export function secretRedactor(
  snapshot: WorkspaceConfig,
  secrets?: readonly string[],
) {
  return serializer(snapshot, secrets).redact;
}

function serializer(
  { config }: WorkspaceConfig,
  secrets: readonly string[] = [],
) {
  const names = new Set<string>();
  envReferences(config, names);
  const values = new Set(secrets);
  for (const name of names) {
    const value = process.env[name];
    if (value) values.add(value);
  }
  const ordered = [...values]
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  const pattern = ordered.length
    ? new RegExp(
        ordered
          .map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
          .join('|'),
        'g',
      )
    : undefined;
  const redact = (text: string) =>
    redactText(pattern ? text.replace(pattern, redacted) : text);
  const field = (value: unknown, limit = 64 * 1024) => {
    if (value === undefined) return null;
    if (typeof value === 'string') return capBytes(redact(value), limit);
    try {
      const objects = new WeakMap<object, object>();
      const text = JSON.stringify(
        value,
        (key, child: unknown) => {
          if (key && sensitive.test(key)) return redacted;
          if (typeof child === 'string' || typeof child === 'bigint')
            return redact(String(child));
          if (typeof child === 'number' || typeof child === 'boolean') {
            const cleaned = redact(String(child));
            return cleaned === String(child) ? child : cleaned;
          }
          // Keep the whole error: strings inside are redacted by this replacer.
          if (child instanceof Error) {
            const code = (child as { code?: unknown }).code;
            return {
              name: child.name,
              message: child.message,
              ...(code !== undefined && { code }),
              ...(child.stack && { stack: child.stack }),
              ...(child.cause !== undefined && { cause: child.cause }),
            };
          }
          if (child && typeof child === 'object' && !Array.isArray(child)) {
            const existing = objects.get(child);
            if (existing) return existing;
            const cleaned = Object.fromEntries(
              Object.entries(child).map(([name, val]) => [
                redact(name),
                sensitive.test(name) ? redacted : val,
              ]),
            );
            objects.set(child, cleaned);
            return cleaned;
          }
          return child;
        },
        2,
      );
      return text === undefined ? null : capBytes(text, limit);
    } catch {
      return '[unserializable tool data]';
    }
  };
  return { field, redact };
}

function recordedInput(
  format: ReturnType<typeof serializer>,
  { name, details, webReader }: { name: string } & ToolMetadata,
  args: unknown,
  redactBrowserText?: (text: string) => string,
) {
  if (name === workspaceEditAction) {
    const { summary, changes } = (args ?? {}) as {
      changes?: { path?: unknown }[];
      summary?: unknown;
    };
    return format.field({
      summary: typeof summary === 'string' ? summary : undefined,
      paths: Array.isArray(changes)
        ? changes.flatMap((change) =>
            typeof change?.path === 'string' ? [change.path] : [],
          )
        : undefined,
    });
  }
  if (details?.input === 'reason') {
    const reason = (args as { reason?: unknown } | null)?.reason;
    if (typeof reason !== 'string') return null;
    const text = reason.trim();
    return format.field({ reason: redactBrowserText?.(text) ?? text });
  }
  if (details?.input === 'browserAction') {
    if (!args || typeof args !== 'object') return null;
    const { action, humanize, ref, screenshot, value } = args as Record<
      string,
      unknown
    >;
    return format.field({
      ...(typeof ref === 'string' && { ref }),
      ...(typeof action === 'string' && { action }),
      ...(typeof humanize === 'boolean' && { humanize }),
      ...((typeof screenshot === 'boolean' ||
        (screenshot !== null && typeof screenshot === 'object')) && {
        screenshot,
      }),
      ...(typeof value === 'string' && {
        value:
          action === 'fill' ? redacted : (redactBrowserText?.(value) ?? value),
      }),
    });
  }
  return format.field(
    name === 'send.image' || name === 'send.audio' || webReader
      ? redactToolUrls(args)
      : args,
  );
}

const identifying =
  /^(?:id|ids|number|ticket|job|branch|label|title|name|status|path|error)$|Ids?$/i;

/** The fields of a tool result that say which thing the call made or changed. */
function identifyingFields(value: unknown, depth = 0): unknown {
  if (!value || typeof value !== 'object' || depth > 4) return;
  if (Array.isArray(value)) {
    const items = value
      .slice(0, 5)
      .map((item) => identifyingFields(item, depth + 1))
      .filter((item) => item !== undefined);
    return items.length ? items : undefined;
  }
  const fields = Object.entries(value).flatMap(([key, child]) => {
    if (child && typeof child === 'object') {
      const nested = identifyingFields(child, depth + 1);
      return nested === undefined ? [] : [[key, nested]];
    }
    return identifying.test(key) &&
      (typeof child === 'string' || typeof child === 'number')
      ? [[key, child]]
      : [];
  });
  return fields.length ? Object.fromEntries(fields) : undefined;
}

/** Redacted JSON on one line, with long strings shortened so every field shows. */
function compact(text: string | null, chars: number) {
  if (text === null) return '';
  try {
    return JSON.stringify(JSON.parse(text), (_key, child: unknown) =>
      typeof child === 'string' && child.length > chars
        ? child.slice(0, chars - 1) + '…'
        : child,
    );
  } catch {
    // Capped or plain text is not JSON.
    return text.replace(/\s+/g, ' ');
  }
}

export interface ToolDetail {
  deny(): void;
  finish(status: ToolCallStatus, result?: unknown): void;
  input(args: unknown): void;
  pending(approvalId: string): void;
  resume(): void;
  seq: number;
}

interface Dependencies {
  log: Logger;
  secrets?(): readonly string[];
  snapshot(): WorkspaceConfig;
  store: Store;
}

export class ToolDetails {
  readonly #deps: Dependencies;
  readonly #invocations = new WeakMap<ToolContext, ToolDetail>();

  constructor(deps: Dependencies) {
    this.#deps = deps;
  }

  associate(task: ToolContext, detail: ToolDetail) {
    const invocation = { ...task };
    this.#invocations.set(invocation, detail);
    return invocation;
  }

  invocation(task: ToolContext) {
    return this.#invocations.get(task);
  }

  redactor() {
    return secretRedactor(this.#deps.snapshot(), this.#deps.secrets?.());
  }

  /** The full redacted tool error, for traces. */
  traceError(value: unknown) {
    if (!(value instanceof Error)) return;
    return { error: describeError(value, this.redactor()) };
  }

  traceResult(tool: ToolMetadata, value: unknown) {
    const result = recordedResult(tool, value, true);
    if (result !== undefined)
      return serializer(this.#deps.snapshot(), this.#deps.secrets?.()).field(
        result,
      );
  }

  /**
   * One line saying what a completed tool call did, for the other tasks of
   * the chat: the name, the result's identifying fields and the arguments,
   * redacted like the recorded details. Memory tools show only their target.
   */
  summary(
    tool: { name: string } & ToolMetadata,
    args: unknown,
    result: unknown,
    redactBrowserText?: (text: string) => string,
  ) {
    const format = serializer(this.#deps.snapshot(), this.#deps.secrets?.());
    const name = format.redact(tool.name);
    if (tool.name.startsWith('memory.')) {
      const { scope, userId, chatId, adapterId } = (args ?? {}) as Record<
        string,
        unknown
      >;
      return [
        name,
        compact(format.field({ scope, userId, chatId, adapterId }), 60),
      ].join(' ');
    }
    const made = identifyingFields(recordedResult(tool, result));
    return [
      name,
      made === undefined ? '' : compact(format.field(made), 40),
      compact(recordedInput(format, tool, args, redactBrowserText), 60),
    ]
      .filter(Boolean)
      .join(' ');
  }

  begin(
    taskId: string,
    tool: { name: string } & ToolMetadata,
    args?: unknown,
    callId?: string,
    redactBrowserText?: (text: string) => string,
  ): ToolDetail | undefined {
    const { name } = tool;
    const { log, snapshot, store } = this.#deps;
    const current = snapshot();
    const options = current.config.web?.toolDetails;
    if (options?.enabled === false) return;
    const save = <T>(operation: () => T): T | undefined => {
      try {
        return operation();
      } catch (error) {
        log({
          level: 'error',
          event: 'tool.details_write_failed',
          taskId,
          error: describeError(error, this.redactor()),
        });
      }
    };
    const format = save(() => serializer(current, this.#deps.secrets?.()));
    if (!format) return;
    const input = (args: unknown) =>
      recordedInput(format, tool, args, redactBrowserText);
    const resultLimit = name === 'web_search' ? 4 * 1024 : undefined;
    const seq = save(() =>
      store.createToolCall({
        taskId,
        approvalId: null,
        name: capToolDetail(format.redact(name), 400),
        callId:
          callId === undefined
            ? null
            : capToolDetail(format.redact(callId), 400),
        startedAt: Date.now(),
        endedAt: null,
        status: null,
        args: input(args),
        result: null,
      }),
    );
    if (seq === undefined) return;
    const update = (
      patch: Partial<
        Pick<
          ToolCallRecord,
          'approvalId' | 'args' | 'endedAt' | 'result' | 'status'
        >
      >,
    ) => save(() => store.updateToolCall(seq, patch));
    let denied = false;
    return {
      deny: () => {
        denied = true;
      },
      resume: () => update({ status: null }),
      finish: (status, result) =>
        update({
          status: denied && status === 'error' ? 'denied' : status,
          endedAt: Date.now(),
          result: format.field(recordedResult(tool, result), resultLimit),
        }),
      input: (args) => update({ args: input(args) }),
      pending: (approvalId) =>
        update({ approvalId, status: 'pending-approval' }),
      seq,
    };
  }
}
