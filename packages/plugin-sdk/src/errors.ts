const maxDepth = 8;

/**
 * Describes an error in full for logs and traces: the stack (or name and
 * message), plain-value properties such as `code`, every `cause`, and the
 * members of an `AggregateError`, passed
 * through `redact` so secrets do not reach the record. Chat text should use a
 * short summary instead.
 */
export function errorDetail(
  error: unknown,
  redact: (text: string) => string = (text) => text,
): string {
  const seen = new Set<unknown>();
  const lines: string[] = [];
  const describe = (value: unknown, prefix: string, depth: number) => {
    if (seen.has(value)) {
      lines.push(`${prefix}[circular]`);
      return;
    }
    if (depth > maxDepth) {
      lines.push(`${prefix}[more causes omitted]`);
      return;
    }
    if (typeof value === 'object' && value !== null) seen.add(value);
    if (!(value instanceof Error)) {
      lines.push(prefix + plainText(value));
      return;
    }
    const heading = `${value.name}: ${value.message}`;
    const stack = typeof value.stack === 'string' ? value.stack : '';
    // A stack starts with the heading unless the message changed after creation.
    const frames = stack.startsWith(heading)
      ? stack.slice(heading.length)
      : stack
        ? `\n${stack.split('\n').slice(1).join('\n')}`
        : '';
    lines.push(prefix + heading + facts(value) + frames);
    if (value instanceof AggregateError)
      value.errors.forEach((item: unknown, index) =>
        describe(item, `[${index}] `, depth + 1),
      );
    if (value.cause !== undefined)
      describe(value.cause, 'Caused by: ', depth + 1);
  };
  describe(error, '', 0);
  return redact(lines.join('\n').trimEnd());
}

const describedKeys = new Set(['cause', 'errors', 'message', 'name', 'stack']);

/**
 * Lists an error's own plain-value properties, such as a Node `code` or a
 * server's `responseText`, which often hold the actual reason.
 */
function facts(error: Error) {
  const items = Object.entries(error)
    .filter(
      ([key, value]) =>
        !describedKeys.has(key) &&
        value !== false &&
        value !== '' &&
        ['bigint', 'boolean', 'number', 'string'].includes(typeof value),
    )
    .map(([key, value]) => `${key} ${String(value)}`);
  return items.length ? ` [${items.join('; ')}]` : '';
}

function plainText(value: unknown) {
  if (typeof value === 'string') return value;
  if (typeof value !== 'object' || value === null) return String(value);
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    // Circular or BigInt values cannot be serialized; the tag still names the type.
    return Object.prototype.toString.call(value);
  }
}
