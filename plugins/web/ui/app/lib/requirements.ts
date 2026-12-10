/**
 * Requirements open with labeled lines such as `**痛點**：…` or
 * `**Pain point**: …`. Splits them from the body so the page can show them
 * as a definition list.
 */
export function requirementsOpening(body: string) {
  const lines = body.split('\n');
  const opening: { label: string; text: string }[] = [];
  let index = 0;
  while (index < lines.length && !lines[index]!.trim()) index++;
  for (; index < lines.length; index++) {
    const match = /^\*\*([^*]+?)\*\*\s*[:：]\s*(.*)$/u.exec(
      lines[index]!.trim(),
    );
    if (!match) break;
    opening.push({ label: match[1]!.trim(), text: match[2]!.trim() });
  }
  return { opening, body: lines.slice(index).join('\n').trim() };
}
