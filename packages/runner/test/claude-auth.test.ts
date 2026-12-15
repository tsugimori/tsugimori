import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { createBackend } from '../src/backends.ts';
import {
  claudeSecretEnv,
  claudeStatus,
  loginExpiresAt,
  writeClaudeSecrets,
} from '../src/claude-auth.ts';
import { runnerPaths } from '../src/config.ts';

const login = (oauth: Record<string, unknown>, pretty = false) =>
  JSON.stringify(
    {
      claudeAiOauth: {
        accessToken: 'sk-ant-oat-secret',
        refreshToken: 'sk-ant-ort-secret',
        ...oauth,
      },
    },
    null,
    pretty ? 2 : undefined,
  );

test('only the refresh token end is read from a login file', () => {
  assert.equal(
    loginExpiresAt(login({ refreshTokenExpiresAt: 1_798_031_136_273 })),
    1_798_031_136_273,
  );
  assert.equal(loginExpiresAt(login({ refreshTokenExpiresAt: 42 }, true)), 42);
  assert.equal(loginExpiresAt('"refreshTokenExpiresAt": 42'), 42);
  assert.equal(loginExpiresAt(login({ expiresAt: 42 })), undefined);
  assert.equal(loginExpiresAt(''), undefined);
});

test('the runner reports when its own or the shared Claude login ends; a token has no end', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'tsugimori-runner-claude-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const paths = runnerPaths(join(root, 'runner'));
  const backend = createBackend('host', {
    config: {} as never,
    paths,
    codeMount: '',
  });
  const own = join(root, 'claude');
  await mkdir(own, { recursive: true });
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = own;
  t.after(() => {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previous;
  });

  const status = async (sharedHome?: string) => {
    const result = await claudeStatus(
      backend,
      paths,
      sharedHome === undefined ? {} : { sharedHome },
    );
    delete result.version;
    return result;
  };
  // A missing login stays missing, as before.
  assert.deepEqual(await status(), { login: 'missing' });
  await writeFile(join(own, '.credentials.json'), login({}, true));
  assert.deepEqual(await status(), { login: 'ok' });
  await writeFile(
    join(own, '.credentials.json'),
    login({ refreshTokenExpiresAt: 5_000 }, true),
  );
  assert.deepEqual(await status(), { login: 'ok', loginExpiresAt: 5_000 });
  // The account comes from Claude Code's `.claude.json`, nothing else of it.
  await writeFile(
    join(own, '.claude.json'),
    JSON.stringify({
      userID: 'secret-id',
      oauthAccount: { emailAddress: 'owner@example.com', accountUuid: 'x' },
    }),
  );
  assert.deepEqual(await status(), {
    login: 'ok',
    loginExpiresAt: 5_000,
    account: 'owner@example.com',
  });

  // The gateway-host runner reads the shared login on the host.
  const shared = join(root, 'gateway-home');
  await mkdir(shared);
  assert.deepEqual(await status(shared), { login: 'shared' });
  await writeFile(
    join(shared, '.credentials.json'),
    login({ refreshTokenExpiresAt: 7_000 }),
  );
  assert.deepEqual(await status(shared), {
    login: 'shared',
    loginExpiresAt: 7_000,
  });
  await writeFile(
    join(root, '.claude.json'),
    JSON.stringify({ oauthAccount: { emailAddress: 'shared@example.com' } }),
  );
  assert.deepEqual(await status(shared), {
    login: 'shared',
    loginExpiresAt: 7_000,
    account: 'shared@example.com',
  });

  // A stored token replaces the login file and has no known end.
  await writeClaudeSecrets(paths, { token: 'sk-ant-oat-token' });
  assert.deepEqual(await status(), { login: 'ok' });
});

test('jobs send the workspace header only with a stored API key and workspace', () => {
  assert.deepEqual(
    claudeSecretEnv({ apiKey: 'fake-key', workspaceId: 'wrkspc_fake01' }),
    {
      ANTHROPIC_API_KEY: 'fake-key',
      ANTHROPIC_CUSTOM_HEADERS: 'anthropic-workspace-id: wrkspc_fake01',
    },
  );
  assert.deepEqual(claudeSecretEnv({ apiKey: 'fake-key' }), {
    ANTHROPIC_API_KEY: 'fake-key',
  });
  // A setup token or a browser login keeps its environment unchanged.
  assert.deepEqual(claudeSecretEnv({ token: 'fake-token' }), {
    CLAUDE_CODE_OAUTH_TOKEN: 'fake-token',
  });
  assert.deepEqual(claudeSecretEnv({}), {});
});
