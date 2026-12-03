const timestamp = /^(?:(\d+):)?(\d{2}):(\d{2})[.,]\d+\s+-->\s+/u;

function cleanCaption(text: string) {
  return text
    .replace(/<[^>]*>/gu, '')
    .replace(
      /&(?:amp|lt|gt|nbsp|lrm|rlm|quot|apos|#39);/gu,
      (entity) =>
        ({
          '&amp;': '&',
          '&lt;': '<',
          '&gt;': '>',
          '&nbsp;': ' ',
          '&lrm;': '',
          '&rlm;': '',
          '&quot;': '"',
          '&apos;': "'",
          '&#39;': "'",
        })[entity] ?? entity,
    )
    .replace(/\s+/gu, ' ')
    .trim();
}

export function mediaTimestamp(seconds: number) {
  const minutes = Math.floor(seconds / 60)
    .toString()
    .padStart(2, '0');
  const remainder = Math.floor(seconds % 60)
    .toString()
    .padStart(2, '0');
  return `${minutes}:${remainder}`;
}

export function mediaSubtitleText(
  source: string,
  automatic: boolean,
  maxChars = 12_000,
) {
  const output: string[] = [];
  let previous: string[] = [];
  let length = 0;
  for (const block of source
    .replace(/^\uFEFF/u, '')
    .split(/\r?\n[\t ]*\r?\n/u)) {
    const lines = block.split(/\r?\n/u);
    const index = lines.findIndex((line) => timestamp.test(line));
    if (index < 0 || /^\s*(?:NOTE|STYLE|REGION)(?:\s|$)/u.test(lines[0] ?? ''))
      continue;
    const match = timestamp.exec(lines[index]!)!;
    const time = mediaTimestamp(
      Number(match[1] ?? 0) * 3600 + Number(match[2]) * 60 + Number(match[3]),
    );
    const captions = lines
      .slice(index + 1)
      .map(cleanCaption)
      .filter(Boolean);
    const words = captions.join(' ').split(' ').filter(Boolean);
    let overlap = 0;
    if (automatic) {
      overlap = Math.min(previous.length, words.length);
      while (
        overlap &&
        previous.slice(-overlap).join(' ') !== words.slice(0, overlap).join(' ')
      )
        overlap--;
      previous = words;
    }
    const caption = words.slice(overlap).join(' ');
    if (!caption) continue;
    const line = `[${time}] ${caption}`;
    const remaining = maxChars - length - (output.length ? 1 : 0);
    if (line.length > remaining) {
      if (remaining > 0) output.push(line.slice(0, remaining).trimEnd());
      return { text: output.join('\n'), truncated: true };
    }
    output.push(line);
    length += line.length + (output.length > 1 ? 1 : 0);
  }
  return { text: output.join('\n'), truncated: false };
}
