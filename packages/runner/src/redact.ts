/** Patterns of credentials that must never leave the runner. */
const tokenPatterns = [
  /sk-ant-[A-Za-z0-9_-]{10,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  // Credentials in proxy and other URLs.
  /(?<=\/\/)[^/\s:@]+:[^/\s@]+(?=@)/g,
];

/**
 * Removes the runner token, key material, `runner.env` values, proxy
 * credentials and known token patterns from text before it is logged or
 * sent to the gateway.
 */
export class Redactor {
  readonly #secrets = new Set<string>();

  add(...values: (string | undefined)[]) {
    for (const value of values)
      if (value && value.length >= 4) this.#secrets.add(value);
  }

  redact = (text: string) => {
    let result = text;
    for (const secret of [...this.#secrets].sort((a, b) => b.length - a.length))
      result = result.replaceAll(secret, '[REDACTED]');
    for (const pattern of tokenPatterns)
      result = result.replace(pattern, '[REDACTED]');
    return result;
  };
}

/** One JSON line on stderr (the journal): `{level, event, reason, detail}`. */
export function logLine(
  redact: (text: string) => string,
  level: 'error' | 'info' | 'warn',
  event: string,
  fields: Record<string, unknown> = {},
) {
  console.error(redact(JSON.stringify({ level, event, ...fields })));
}

/** Message, cause chain and stack of an error, for logs and the gateway. */
export function errorDetail(error: unknown): string {
  const seen = new Set<unknown>();
  const describe = (value: unknown, depth: number): string => {
    if (seen.has(value) || depth > 5) return '[more causes omitted]';
    seen.add(value);
    if (!(value instanceof Error)) return String(value);
    const code = (value as { code?: unknown }).code;
    const stderr = (value as { stderr?: unknown }).stderr;
    return [
      value.stack ?? `${value.name}: ${value.message}`,
      ...(code !== undefined ? [`code: ${String(code)}`] : []),
      ...(typeof stderr === 'string' && stderr ? [`stderr: ${stderr}`] : []),
      ...(value.cause !== undefined
        ? [`caused by: ${describe(value.cause, depth + 1)}`]
        : []),
    ].join('\n');
  };
  return describe(error, 0);
}
