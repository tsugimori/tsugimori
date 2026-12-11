import type { UpdateProposal } from '@tsugimori/launcher/protocol';
import type { OutboundMessage } from '@tsugimori/plugin-sdk';

import { renderCodeMarks } from '@tsugimori/plugin-sdk';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { messageParts as lineParts } from '../../../plugins/platform-line/src/message-text.ts';
import { renderText as teamsText } from '../../../plugins/platform-teams-personal/src/text.ts';
import { telegramMessageParts } from '../../../plugins/platform-telegram/src/message-text.ts';
import { updatePrompt, updateReportText } from '../src/system-messages.ts';

const from = 'a'.repeat(40);
const to = 'b'.repeat(40);
const compareUrl = `https://github.com/example/framework/compare/${from}...${to}`;
const proposal: UpdateProposal = {
  commitCount: 1,
  commits: [{ sha: to, subject: 'fix: a' }],
  compareUrl,
  from,
  to,
  migrations: false,
};

/** The update notices as Outbound hands them to an adapter. */
function notices(locale: 'en' | 'zh-TW') {
  return [
    renderCodeMarks<OutboundMessage>({
      chatId: 'c',
      text: updateReportText(locale, { kind: 'updated', sha: to }, proposal),
    }),
    renderCodeMarks<OutboundMessage>({
      chatId: 'c',
      approval: true,
      text: updatePrompt(locale, proposal, false),
    }),
  ];
}

const compareLines = {
  en: `Compare on GitHub: ${compareUrl}`,
  'zh-TW': `在 GitHub 上比較版本：${compareUrl}`,
};

for (const locale of ['en', 'zh-TW'] as const) {
  test(`Telegram links exactly the update notice's compare URL (${locale})`, () => {
    for (const message of notices(locale)) {
      const [part] = telegramMessageParts(message);
      assert.ok(part!.text.split('\n').includes(compareLines[locale]));
      assert.deepEqual(
        part!.entities?.filter(({ type }) => type === 'text_link'),
        [
          {
            type: 'text_link',
            offset: part!.text.indexOf(compareUrl),
            length: compareUrl.length,
            url: compareUrl,
          },
        ],
      );
    }
  });

  test(`LINE shows the update notice's compare URL without angle brackets (${locale})`, () => {
    for (const message of notices(locale)) {
      const text = lineParts(message).join('');
      assert.ok(text.split('\n').includes(compareLines[locale]), text);
      assert.ok(!/[<>\\]/u.test(text), text);
    }
  });

  test(`Teams links the update notice's compare URL without angle brackets (${locale})`, () => {
    for (const message of notices(locale)) {
      const { content } = teamsText(message);
      assert.ok(
        content.includes(`<a href="${compareUrl}">${compareUrl}</a>`),
        content,
      );
      assert.ok(!content.includes('&lt;') && !content.includes('\\'), content);
    }
  });
}
