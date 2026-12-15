import type { RunnerRecord } from '@tsugimori/storage';

import { plainSetupText } from '@tsugimori/plugin-sdk';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { claudeSecretQuestions } from '../src/runner-protocol.ts';
import { runnerLoginFailure, RunnerRelay } from '../src/runner-relay.ts';
import { systemMessages } from '../src/system-messages.ts';

function relay(locale: 'en' | 'zh-TW') {
  const sent: string[] = [];
  const instance = new RunnerRelay({
    locale: () => locale,
    log: () => {},
    sendOwnerSecret: async (text: string) => {
      sent.push(plainSetupText(text));
      return [{ adapterId: 'chat', chatId: 'owner', messageId: 'm1' }];
    },
    trace: { record() {} },
  } as unknown as ConstructorParameters<typeof RunnerRelay>[0]);
  return { instance, sent };
}

const prompt = (userCode: string) => ({
  type: 'login.prompt' as const,
  tool: 'claude' as const,
  loginId: 'login-1',
  needsCode: true,
  url: '',
  userCode,
  expiresAt: Date.now() + 60_000,
});

test('runner API key prompts state the workspace step and word the workspace questions', async () => {
  for (const [locale, expected] of [
    [
      'en',
      [
        /sk-ant-.*If the key covers the whole organization.*wrkspc_….*cancel at any time/,
        /covers the whole organization.*wrkspc_.*cancel/,
        /cannot access that workspace.*cancel/,
        /needs a Claude token/,
      ],
    ],
    [
      'zh-TW',
      [
        /sk-ant-.*若 key 是整個組織範圍.*wrkspc_….*可隨時取消/,
        /整個組織範圍.*wrkspc_.*cancel/,
        /無法存取該 workspace.*cancel/,
        /需要 Claude token/,
      ],
    ],
  ] as const) {
    const f = relay(locale);
    const runner = { id: 'box' } as RunnerRecord;
    for (const question of [
      claudeSecretQuestions['api-key'],
      claudeSecretQuestions.workspace,
      claudeSecretQuestions.workspaceNotFound,
      claudeSecretQuestions.token,
    ])
      await f.instance.loginPrompt(runner, prompt(question), async () => {});
    assert.equal(f.sent.length, expected.length);
    for (const [index, pattern] of expected.entries())
      assert.match(f.sent[index] ?? '', pattern, `${locale} ${index}`);
  }
});

test('a failed runner API key login is worded per error code in both locales', () => {
  const cases = [
    ['key_invalid', undefined, /sk-ant-/, /sk-ant- 開頭/],
    [
      'key_rejected',
      undefined,
      /did not accept the API key/,
      /拒絕了 API 金鑰/,
    ],
    [
      'key_forbidden',
      'Role cannot call.',
      /no permission to call Claude.*role or scope[\s\S]*Role cannot call\./,
      /沒有呼叫 Claude 的權限，請確認角色或範圍[\s\S]*Role cannot call\./,
    ],
    [
      'key_unverified',
      '429',
      /could not verify the API key right now.*status: 429[\s\S]*API error: raw/,
      /暫時無法驗證 key，請稍後再試.*狀態：429[\s\S]*API 錯誤：raw/,
    ],
    ['login_cancelled', undefined, /was cancelled/, /已取消/],
    [
      'model_not_found',
      'claude-sonnet-fake-1',
      /does not know the model ID claude-sonnet-fake-1.*agent\.model.*not the problem/,
      /不認得模型 ID claude-sonnet-fake-1.*agent\.model.*問題不在 key 或 workspace/,
    ],
    [
      'login_timeout',
      'No code arrived',
      /could not log in.*No code arrived/,
      /無法登入.*No code arrived/,
    ],
  ] as const;
  for (const [code, detail, en, zh] of cases) {
    const error = { code, message: 'raw', ...(detail && { detail }) };
    assert.match(
      plainSetupText(
        runnerLoginFailure(systemMessages('en').runners, 'box', error),
      ),
      en,
      code,
    );
    assert.match(
      plainSetupText(
        runnerLoginFailure(systemMessages('zh-TW').runners, 'box', error),
      ),
      zh,
      code,
    );
  }
});

test('a runner login result records each key check and the message the owner sees', () => {
  const traced: { attrs: Record<string, unknown>; name: string }[] = [];
  const logs: Record<string, unknown>[] = [];
  const instance = new RunnerRelay({
    locale: () => 'en',
    log: (entry: Record<string, unknown>) => logs.push(entry),
    redact: (text: string) =>
      text.replaceAll('configured-secret', '[redacted]'),
    trace: {
      record(name: string, attrs: Record<string, unknown>) {
        traced.push({ name, attrs });
      },
    },
  } as unknown as ConstructorParameters<typeof RunnerRelay>[0]);
  const check = {
    result: 'forbidden',
    status: 403,
    errorType: 'permission_error',
    errorMessage: 'no configured-secret access',
    model: 'claude-opus-5-5',
    workspaceHeader: false,
  };
  instance.recordLoginResult(
    { id: 'box' } as RunnerRecord,
    {
      type: 'login.result',
      loginId: 'l1',
      ok: false,
      checks: [check],
      error: { code: 'key_forbidden', message: 'm', detail: 'd' },
    },
    'Runner box could not log in to Claude: no permission.',
  );
  assert.deepEqual(traced, [
    {
      name: 'runner.key_check',
      attrs: {
        runnerId: 'box',
        ...check,
        errorMessage: 'no [redacted] access',
      },
    },
    {
      name: 'runner.login_result',
      attrs: {
        runnerId: 'box',
        outcome: 'failed',
        code: 'key_forbidden',
        message: 'Runner box could not log in to Claude: no permission.',
      },
    },
  ]);
  assert.deepEqual(
    logs.map(({ event }) => event),
    ['runner.key_check', 'runner.login_result'],
  );
});
