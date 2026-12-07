import type { TraceSpan } from '@tsugimori/storage';
import type { Tracer } from '@tsugimori/trace';

import { ToolFailure } from '@tsugimori/plugin-sdk';

import { describeError, describeErrorForModel } from './errors.ts';

/** Shared limit for tools that take several items in one call. */
export const maxBatchItems = 20;

class ItemFailure {
  readonly cause: unknown;
  readonly error: string;

  constructor(cause: unknown, error: string) {
    this.cause = cause;
    this.error = error;
  }
}

export function failed<T extends object>(
  result: ItemFailure | T,
): result is ItemFailure {
  return result instanceof ItemFailure;
}

/**
 * Runs one item and turns its failure into a per-item error. A `ToolFailure`
 * keeps its message; any other error gets the fallback text, and
 * `itemResults` adds the error's own message and causes after it. An aborted
 * task still fails the whole call.
 */
export async function runItem<T extends object>(
  signal: AbortSignal,
  fallback: string | ((cause: unknown) => string),
  run: () => Promise<T>,
): Promise<ItemFailure | T> {
  try {
    return await run();
  } catch (cause) {
    signal.throwIfAborted();
    return new ItemFailure(
      cause,
      cause instanceof ToolFailure
        ? cause.message
        : typeof fallback === 'string'
          ? fallback
          : fallback(cause),
    );
  }
}

/**
 * Maps items with at most `limit` running at once and keeps the input order,
 * so a batch stays fast without holding every item in memory together.
 */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  run: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await run(items[index]!, index);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker),
  );
  return results;
}

/**
 * Records each failed item as a `tool.item_failed` trace span on the task, so
 * the admin console shows the real cause behind a short per-item error.
 */
export function itemFailureTrace(
  trace: Pick<Tracer, 'record'>,
  redact: (text: string) => string,
  attrs: TraceSpan['attrs'],
) {
  return (index: number, cause: unknown) =>
    trace.record(
      'tool.item_failed',
      {
        ...attrs,
        item: index,
        error: describeError(cause, (text) =>
          redact(text).replace(
            /(https?:\/\/[^\s?#"'<>]*)[?#][^\s"'<>]*/giu,
            '$1',
          ),
        ),
      },
      0,
      'error',
    );
}

/**
 * Returns per-item results in input order and reports every failed item's cause.
 * The call fails only when every item failed, so one bad item never hides the others.
 */
export function itemResults<T extends object>(
  results: readonly (ItemFailure | T)[],
  label: (index: number) => string,
  report: (index: number, cause: unknown) => void,
  redact: (text: string) => string,
): ({ error: string } | T)[] {
  for (const [index, result] of results.entries())
    if (failed(result)) report(index, result.cause);
  // Every per-item error carries its cause chain for the model: a
  // ToolFailure's message and causes, or the fallback text followed by any
  // other error's own message and causes. The stack stays in the trace.
  const error = ({ cause, error }: ItemFailure) =>
    cause instanceof ToolFailure
      ? describeErrorForModel(cause, redact)
      : `${error} — caused by: ${describeErrorForModel(
          cause instanceof Error ? cause : new Error(String(cause)),
          redact,
        )}`;
  if (results.every(failed)) {
    if (results.length === 1) throw results[0]!.cause;
    throw new ToolFailure(
      results
        .map((result, index) => `${label(index)}: ${error(result)}`)
        .join('\n'),
    );
  }
  return results.map((result) =>
    failed(result) ? { error: error(result) } : result,
  );
}
