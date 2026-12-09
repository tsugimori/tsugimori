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

test('doctor prints a failure summary, then its hint, then the command output', () => {
  const report = {
    target: 'exec/podman',
    id: 'podman-base-image',
    title: 'Podman base image',
    status: 'fail',
    detail: 'Podman could not build the Debian sandbox base image.',
    fix: {
      hint: 'Check the base manifest, mirror access, and Podman storage.',
    },
    output:
      'STEP 1/2: FROM debian\nError: crun: sd-bus call: Interactive authentication required',
    localized: {
      'zh-TW': {
        title: 'Podman 基礎映像檔',
        detail: 'Podman 無法建置 Debian 沙箱基礎映像檔。',
        hint: '請檢查基礎套件清單、鏡像站連線及 Podman 儲存空間。',
      },
    },
  } as const;
  assert.equal(
    doctorText([report], 'en'),
    [
      '[FAIL] exec/podman · Podman base image: Podman could not build the Debian sandbox base image.',
      '  Check the base manifest, mirror access, and Podman storage.',
      '    STEP 1/2: FROM debian',
      '    Error: crun: sd-bus call: Interactive authentication required',
    ].join('\n'),
  );
  assert.equal(
    doctorText([report], 'zh-TW'),
    [
      '[FAIL] exec/podman · Podman 基礎映像檔: Podman 無法建置 Debian 沙箱基礎映像檔。',
      '  請檢查基礎套件清單、鏡像站連線及 Podman 儲存空間。',
      '    STEP 1/2: FROM debian',
      '    Error: crun: sd-bus call: Interactive authentication required',
    ].join('\n'),
  );
  // A passing check prints its single line as before.
  assert.equal(
    doctorText([
      {
        target: 'exec/podman',
        id: 'podman-base-image',
        title: 'Podman base image',
        status: 'ok',
        detail: 'The sandbox base image is ready.',
      },
    ]),
    '[OK] exec/podman · Podman base image: The sandbox base image is ready.',
  );
});
