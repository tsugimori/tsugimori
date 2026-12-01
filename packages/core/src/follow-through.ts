// Log-only checks for replies that promise later work and for schedules nobody asked for.
// A turn ends with its reply, so a promise without a schedule is never kept.

const promisePatterns = [
  /我(?:等等|等一下|待會|晚點|稍後|之後|改天|再)(?:再|會)?(?:幫你|去|來)?(?:查|看|確認|回報|回覆|告訴|通知|處理|追|整理|研究|提醒|補)/u,
  /(?:等等|等一下|待會|晚點|稍後|之後)(?:再|會)?(?:回報|回覆|跟你說|告訴你|通知你|給你)/u,
  /我會(?:持續|繼續|再)?(?:追蹤|留意|關注|盯著|注意|回報|通知你|告訴你|跟你說)/u,
  /有(?:新)?(?:消息|進展|更新|结果|結果)(?:我)?(?:再|会|會)(?:通知|告訴|告诉|跟你說|回報|回报)/u,
  /我(?:稍后|晚点|等下)(?:再)?(?:查|看|确认|回复|告诉|通知)/u,
  /\bI(?:'ll|’ll| will) (?:get back to you|follow up|keep (?:an eye|track|watching)|let you know|check (?:back|again|later)|update you|report back|monitor|circle back)\b/iu,
  /\bwill follow up\b/iu,
];

const consentPattern =
  /要不要|需要我|要我|想要我|可以幫你.*嗎|好嗎|\bwant me to\b|\bshould I\b|\bshall I\b|\bwould you like\b/iu;

const schedulingPattern =
  /提醒|叫我|通知我|鬧鐘|每天|每日|每週|每周|每月|每年|每小時|每隔|定時|定期|排程|幾點|\d+\s*點|明天|明早|後天|下週|下周|下個月|今晚|晚點|稍後|分鐘後|小時後|天後|之後再|到時|remind|schedul|\bevery\b|\bdaily\b|\bweekly\b|\btomorrow\b|\blater\b|\btonight\b|\bat \d|\bin \d+ ?(?:min|hour|day)|\bcron\b|\balarm\b/iu;

function withoutQuotes(text: string) {
  return text
    .replace(/```[\s\S]*?```/gu, ' ')
    .replace(/`[^`\n]*`/gu, ' ')
    .replace(/「[^」]*」|『[^』]*』|“[^”]*”|"[^"\n]*"/gu, ' ')
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('>'))
    .join('\n');
}

/** Returns the first phrase in a reply that commits to later work, if any. */
export function promisedFollowUp(text: string) {
  const sentences = withoutQuotes(text).match(/[^。！!？?\n]+[。！!？?]?/gu);
  for (const sentence of sentences ?? []) {
    const trimmed = sentence.trim();
    if (/[？?]$/u.test(trimmed) || consentPattern.test(trimmed)) continue;
    for (const pattern of promisePatterns) {
      const match = pattern.exec(trimmed);
      if (match) return match[0];
    }
  }
}

/** Whether a request mentions timing or reminders that a schedule could serve. */
export function asksForScheduling(...texts: (string | undefined)[]) {
  return texts.some(
    (text) => text !== undefined && schedulingPattern.test(text),
  );
}
