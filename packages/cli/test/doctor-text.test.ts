import assert from 'node:assert/strict';
import { test } from 'node:test';

import { doctorText } from '../src/setup.ts';

test('doctor output never mixes an English fix hint into a translated check', () => {
  const report = {
    target: 'plugin/browser',
    id: 'chromium',
    title: 'Chromium',
    status: 'fail',
    detail: 'Chromium is missing.',
    fix: { hint: 'Install Chromium.' },
    localized: {
      'zh-TW': { title: 'Chromium 瀏覽器', detail: '缺少 Chromium。' },
    },
  } as const;
  assert.equal(
    doctorText([report], 'zh-TW'),
    '[FAIL] plugin/browser · Chromium 瀏覽器: 缺少 Chromium。',
  );
  assert.equal(
    doctorText([report], 'en'),
    '[FAIL] plugin/browser · Chromium: Chromium is missing.\n  Install Chromium.',
  );
  assert.equal(
    doctorText(
      [
        {
          ...report,
          localized: {
            'zh-TW': {
              ...report.localized['zh-TW'],
              hint: '請安裝 Chromium。',
            },
          },
        },
      ],
      'zh-TW',
    ),
    '[FAIL] plugin/browser · Chromium 瀏覽器: 缺少 Chromium。\n  請安裝 Chromium。',
  );
});
