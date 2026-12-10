import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import { ClaudeAgent } from '../src/index.ts';
import { loginExpiryCheck } from '../src/login-expiry.ts';

const day = 86_400_000;
const now = Date.UTC(2026, 11, 10, 5, 0);

async function claudeHome(t: TestContext) {
  const workspace = await mkdtemp(join(tmpdir(), 'tsugimori-claude-expiry-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const home = join(workspace, 'agents', 'claude-sdk', 'home');
  await mkdir(home, { recursive: true, mode: 0o700 });
  const write = async (oauth: Record<string, unknown>, mode = 0o600) => {
    const file = join(home, '.credentials.json');
    await writeFile(
      file,
      JSON.stringify({
        claudeAiOauth: {
          accessToken: 'sk-ant-oat-secret-access',
          refreshToken: 'sk-ant-ort-secret-refresh',
          ...oauth,
        },
      }),
      { mode },
    );
    await chmod(file, mode);
  };
  const check = (auth: { apiKey?: string; token?: string } = {}) =>
    loginExpiryCheck(
      {
        entryId: 'claude-sdk',
        home,
        now,
        timezone: 'Asia/Taipei',
        workspace,
      },
      auth,
    );
  return { check, home, workspace, write };
}

test('doctor shows the login expiry: ok beyond 7 days, warn within, fail once ended', async (t) => {
  const f = await claudeHome(t);
  await f.write({ refreshTokenExpiresAt: now + 8 * day });
  const ok = await f.check();
  assert.equal(ok?.id, 'claude-login-expiry');
  assert.equal(ok?.status, 'ok');
  // The time is shown in the workspace time zone.
  assert.equal(
    ok?.detail,
    'The Claude login lasts until 2026-12-18 13:00 (Asia/Taipei), 8 days from now.',
  );
  assert.equal(ok?.fix, undefined);
  // An ending login must not stop the agent from starting.
  assert.deepEqual(ok?.capabilities, []);

  await f.write({ refreshTokenExpiresAt: now + 7 * day });
  const week = await f.check();
  assert.equal(week?.status, 'warn');
  assert.match(
    week?.detail ?? '',
    /2026-12-17 13:00 \(Asia\/Taipei\), 7 days/u,
  );
  assert.match(week?.fix?.hint ?? '', /\/setup login claude-sdk/u);
  assert.equal(
    week?.localized?.['zh-TW']?.detail,
    'Claude 登入到 2026-12-17 13:00 (Asia/Taipei) 到期，還有 7 天。',
  );

  await f.write({ refreshTokenExpiresAt: now + day });
  assert.equal((await f.check())?.status, 'warn');

  await f.write({ refreshTokenExpiresAt: now - 60_000 });
  const ended = await f.check();
  assert.equal(ended?.status, 'fail');
  assert.equal(
    ended?.detail,
    'The Claude login expired at 2026-12-10 12:59 (Asia/Taipei).',
  );
  assert.equal(ended?.localized?.['zh-TW']?.title, 'Claude 登入到期時間');
  // No token value reaches the report.
  assert.doesNotMatch(JSON.stringify([ok, week, ended]), /secret/u);
});

test('doctor warns with the reason when the expiry cannot be read, and an API key gets no item', async (t) => {
  const f = await claudeHome(t);
  const missing = await f.check();
  assert.equal(missing?.status, 'warn');
  assert.match(
    missing?.detail ?? '',
    /^Cannot confirm when the Claude login expires\. .*keychain/u,
  );
  assert.match(
    missing?.localized?.['zh-TW']?.detail ?? '',
    /^無法確認 Claude 登入到期時間。/u,
  );

  await f.write({});
  const noField = await f.check();
  assert.equal(noField?.status, 'warn');
  assert.match(noField?.detail ?? '', /no refreshTokenExpiresAt field/u);

  const token = await f.check({ token: 'sk-ant-oat-token' });
  assert.equal(token?.status, 'warn');
  assert.match(token?.detail ?? '', /setup token/u);

  // An unsafe file is reported with the error, without its content.
  await f.write({ refreshTokenExpiresAt: now + 30 * day }, 0o644);
  const unsafe = await f.check();
  assert.equal(unsafe?.status, 'warn');
  assert.match(unsafe?.detail ?? '', /could not be read/u);
  assert.ok(unsafe?.error);

  assert.equal(await f.check({ apiKey: 'sk-ant-api-key' }), undefined);
});

test('the agent reports its login expiry from the credentials file', async (t) => {
  const f = await claudeHome(t);
  const agent = (options: { apiKey?: string; token?: string } = {}) =>
    new ClaudeAgent({}, 'claude-sdk', options.apiKey ?? null, {
      home: f.home,
      token: options.token,
      workspace: f.workspace,
    });
  assert.deepEqual(await agent().loginExpiry(), {
    state: 'unknown',
    reason: 'The Claude home has no .credentials.json.',
  });
  await f.write({ refreshTokenExpiresAt: now + 3 * day });
  assert.deepEqual(await agent().loginExpiry(), {
    state: 'known',
    expiresAt: now + 3 * day,
  });
  assert.deepEqual(await agent({ apiKey: 'sk-ant-api-key' }).loginExpiry(), {
    state: 'none',
  });
  assert.equal(
    (await agent({ token: 'sk-ant-oat' }).loginExpiry()).state,
    'unknown',
  );
});
