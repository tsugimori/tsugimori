export type DiffLine = { kind: 'same' | 'add' | 'del'; text: string };

/** A line diff by longest common subsequence. */
export function lineDiff(before: readonly string[], after: readonly string[]) {
  const rows = before.length;
  const cols = after.length;
  const table: number[][] = Array.from({ length: rows + 1 }, () =>
    new Array<number>(cols + 1).fill(0),
  );
  for (let i = rows - 1; i >= 0; i--)
    for (let j = cols - 1; j >= 0; j--)
      table[i]![j] =
        before[i] === after[j]
          ? table[i + 1]![j + 1]! + 1
          : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
  const lines: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < rows && j < cols) {
    if (before[i] === after[j]) {
      lines.push({ kind: 'same', text: before[i]! });
      i++;
      j++;
    } else if (table[i + 1]![j]! >= table[i]![j + 1]!)
      lines.push({ kind: 'del', text: before[i++]! });
    else lines.push({ kind: 'add', text: after[j++]! });
  }
  while (i < rows) lines.push({ kind: 'del', text: before[i++]! });
  while (j < cols) lines.push({ kind: 'add', text: after[j++]! });
  return lines;
}

/** Groups changed lines into hunks: runs of additions and deletions. */
export function hunks(lines: readonly DiffLine[]) {
  const groups: DiffLine[][] = [];
  let current: DiffLine[] | undefined;
  for (const line of lines) {
    if (line.kind === 'same') {
      current = undefined;
      continue;
    }
    if (!current) groups.push((current = []));
    current.push(line);
  }
  return groups;
}
