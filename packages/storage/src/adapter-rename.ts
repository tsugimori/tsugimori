/**
 * Rewrites platform instance IDs inside stored values. It changes three
 * shapes and leaves all other text alone:
 *
 * - a value stored under an adapter ID key, such as `adapterId` or
 *   `sourceAdapterId` in JSON, when it equals a renamed ID;
 * - references that start with the URI-encoded ID and `/` or `:`, such as
 *   ticket mirror IDs (`telegram%3Amain/42/7`) and permission keys
 *   (`telegram%3Amain:123`);
 * - chat keys, which are JSON arrays that start with the adapter ID, such as
 *   `["telegram:main","42"]`.
 *
 * JSON documents stored as text are rewritten recursively with the same rules.
 */
export function adapterIdRewriter(renames: ReadonlyMap<string, string>) {
  const prefixes = [...renames].flatMap(([from, to]) => {
    const encoded = encodeURIComponent(from);
    return [
      [encoded + '/', to + '/'],
      [encoded + ':', to + ':'],
    ] as const;
  });
  const needles = [
    ...renames.keys(),
    ...prefixes.map(([from]) => from),
    ...[...renames.keys()].map((from) => JSON.stringify(from)),
  ];

  const id = (value: string) => renames.get(value) ?? value;

  function text(value: string): string {
    if (!needles.some((needle) => value.includes(needle))) return value;
    for (const [from, to] of prefixes)
      if (value.startsWith(from)) return to + value.slice(from.length);
    if (!/^\s*[[{]/u.test(value)) return value;
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      return value;
    }
    const next = json(parsed);
    return next === parsed ? value : JSON.stringify(next);
  }

  function json(value: unknown, key = ''): unknown {
    if (typeof value === 'string')
      return /adapterId$/iu.test(key) ? text(id(value)) : text(value);
    if (Array.isArray(value)) {
      let changed = false;
      const items = value.map((item, index) => {
        // A chat key starts with its adapter ID.
        const next =
          index === 0 && typeof item === 'string' && value.length >= 2
            ? text(id(item))
            : json(item);
        changed ||= next !== item;
        return next;
      });
      return changed ? items : value;
    }
    if (value && typeof value === 'object') {
      let changed = false;
      const entries = Object.entries(value).map(([name, item]) => {
        const nextName = text(name);
        const next = json(item, name);
        changed ||= nextName !== name || next !== item;
        return [nextName, next] as const;
      });
      return changed ? Object.fromEntries(entries) : value;
    }
    return value;
  }

  return { id, json, needles, text };
}

/**
 * Rewrites agent IDs inside stored values: a value under a key that ends
 * with `agentId`, such as `agentId` in chat settings and trace attributes,
 * when it equals a renamed ID. JSON documents stored as text are rewritten
 * recursively with the same rule.
 */
export function agentIdRewriter(renames: ReadonlyMap<string, string>) {
  const quoted = [...renames.keys()].map((from) => JSON.stringify(from));
  // Bare IDs find agent ID columns; quoted IDs find JSON values.
  const needles = [...renames.keys(), ...quoted];

  const id = (value: string) => renames.get(value) ?? value;

  function text(value: string): string {
    if (
      !quoted.some((needle) => value.includes(needle)) ||
      !/^\s*[[{]/u.test(value)
    )
      return value;
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      return value;
    }
    const next = json(parsed);
    return next === parsed ? value : JSON.stringify(next);
  }

  function json(value: unknown, key = ''): unknown {
    if (typeof value === 'string')
      return /agentId$/iu.test(key) ? id(value) : text(value);
    if (Array.isArray(value)) {
      let changed = false;
      const items = value.map((item) => {
        const next = json(item);
        changed ||= next !== item;
        return next;
      });
      return changed ? items : value;
    }
    if (value && typeof value === 'object') {
      let changed = false;
      const entries = Object.entries(value).map(([name, item]) => {
        const next = json(item, name);
        changed ||= next !== item;
        return [name, next] as const;
      });
      return changed ? Object.fromEntries(entries) : value;
    }
    return value;
  }

  return { id, json, needles, text };
}
