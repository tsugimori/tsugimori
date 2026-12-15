import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { createBackend } from '../src/backends.ts';
import {
  apiKeyPrefix,
  claudeAiLogin,
  claudeSecretEnv,
  claudeStatus,
  clearClaudeSecrets,
  jobClaudeLogin,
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
      sharedHome === undefined
        ? {}
        : { local: { workspace: root, claudeHome: sharedHome } },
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
  const subscription = { source: 'gateway', type: 'subscription' } as const;
  assert.deepEqual(await status(shared), {
    login: 'shared',
    auth: subscription,
  });
  await writeFile(
    join(shared, '.credentials.json'),
    login({ refreshTokenExpiresAt: 7_000 }),
  );
  assert.deepEqual(await status(shared), {
    login: 'shared',
    auth: subscription,
    loginExpiresAt: 7_000,
  });
  await writeFile(
    join(root, '.claude.json'),
    JSON.stringify({ oauthAccount: { emailAddress: 'shared@example.com' } }),
  );
  assert.deepEqual(await status(shared), {
    login: 'shared',
    auth: subscription,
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

/** A gateway workspace with one `claude-sdk` agent and its credential store. */
async function gatewayWorkspace(t: { after(fn: () => unknown): void }) {
  const root = await mkdtemp(join(tmpdir(), 'tsugimori-runner-gateway-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'workspace');
  const home = join(workspace, 'agents', 'claude', 'home');
  await mkdir(home, { recursive: true, mode: 0o700 });
  await chmod(join(workspace, 'agents'), 0o700);
  await chmod(join(workspace, 'agents', 'claude'), 0o700);
  const setGateway = async (
    options: Record<string, unknown>,
    credentials: Record<string, string>,
  ) => {
    await writeFile(
      join(workspace, 'tsugimori.json'),
      JSON.stringify({
        agents: [
          { id: 'codex', kind: 'codex', options: { apiKeyEnv: 'OTHER' } },
          { id: 'claude', kind: 'claude-sdk', options },
        ],
      }),
    );
    await writeFile(
      join(home, 'credentials.json'),
      JSON.stringify(credentials),
      { mode: 0o600 },
    );
  };
  return {
    paths: runnerPaths(join(root, 'runner')),
    local: { workspace, claudeHome: home },
    setGateway,
  };
}

const gatewayKey = 'sk-ant-api03-GATEWAYKEYgatewaykey0123456789';
const runnerKey = 'sk-ant-api03-RUNNERKEYrunnerkey0123456789';

test('a gateway-host job carries the gateway agent login: API key with or without workspace, setup token, or the shared login file', async (t) => {
  const { paths, local, setGateway } = await gatewayWorkspace(t);
  const env = async () => {
    const login = await jobClaudeLogin(paths, local);
    return { env: claudeSecretEnv(login.secrets), auth: login.auth };
  };
  await setGateway(
    { apiKeyEnv: 'CLAUDE_KEY', tokenEnv: null, workspaceId: 'wrkspc_abc01' },
    { CLAUDE_KEY: gatewayKey },
  );
  assert.deepEqual(await env(), {
    env: {
      ANTHROPIC_API_KEY: gatewayKey,
      ANTHROPIC_CUSTOM_HEADERS: 'anthropic-workspace-id: wrkspc_abc01',
    },
    auth: {
      source: 'gateway',
      type: 'api-key',
      prefix: 'sk-ant-api',
      workspaceId: 'wrkspc_abc01',
    },
  });
  // Claude Design needs a claude.ai login, which an API key replaces.
  assert.equal(claudeAiLogin((await env()).env), false);

  await setGateway(
    { apiKeyEnv: 'CLAUDE_KEY', tokenEnv: null },
    { CLAUDE_KEY: gatewayKey },
  );
  assert.deepEqual(await env(), {
    env: { ANTHROPIC_API_KEY: gatewayKey },
    auth: { source: 'gateway', type: 'api-key', prefix: 'sk-ant-api' },
  });

  await setGateway(
    { apiKeyEnv: null, tokenEnv: 'CLAUDE_TOKEN' },
    { CLAUDE_TOKEN: 'sk-ant-oat01-gatewaytoken0123456789' },
  );
  assert.deepEqual(await env(), {
    env: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-gatewaytoken0123456789' },
    auth: { source: 'gateway', type: 'token' },
  });

  // A browser login on the gateway keeps the shared login file, as before.
  await setGateway(
    { apiKeyEnv: null, tokenEnv: null },
    { ANTHROPIC_API_KEY: 'sk-ant-api03-leftoverkey0123456789' },
  );
  assert.deepEqual(await env(), {
    env: {},
    auth: { source: 'gateway', type: 'subscription' },
  });
  assert.equal(claudeAiLogin((await env()).env), true);
});

test("the runner's own login overrides the gateway's, and clearing it follows the gateway again, with each job reading the gateway anew", async (t) => {
  const { paths, local, setGateway } = await gatewayWorkspace(t);
  await setGateway({ apiKeyEnv: 'CLAUDE_KEY' }, { CLAUDE_KEY: gatewayKey });
  const key = async () =>
    claudeSecretEnv((await jobClaudeLogin(paths, local)).secrets)
      .ANTHROPIC_API_KEY;
  assert.equal(await key(), gatewayKey);

  await writeClaudeSecrets(paths, { apiKey: runnerKey });
  assert.equal(await key(), runnerKey);
  assert.deepEqual((await jobClaudeLogin(paths, local)).auth, {
    source: 'runner',
    type: 'api-key',
    prefix: 'sk-ant-api',
  });
  // A changed gateway key does not touch the override.
  await setGateway(
    { apiKeyEnv: 'CLAUDE_KEY' },
    { CLAUDE_KEY: 'sk-ant-api03-NEWGATEWAYKEY0123456789' },
  );
  assert.equal(await key(), runnerKey);

  await clearClaudeSecrets(paths);
  // The next job reads the gateway's current key.
  assert.equal(await key(), 'sk-ant-api03-NEWGATEWAYKEY0123456789');
  // Clearing twice is harmless.
  await clearClaudeSecrets(paths);
  assert.equal(await key(), 'sk-ant-api03-NEWGATEWAYKEY0123456789');
});

test('a runner on another machine never reads a gateway login', async (t) => {
  const { paths, setGateway } = await gatewayWorkspace(t);
  await setGateway({ apiKeyEnv: 'CLAUDE_KEY' }, { CLAUDE_KEY: gatewayKey });
  assert.deepEqual(await jobClaudeLogin(paths, undefined), { secrets: {} });
  await writeClaudeSecrets(paths, { token: 'sk-ant-oat01-own0123456789' });
  assert.deepEqual(await jobClaudeLogin(paths, undefined), {
    secrets: { token: 'sk-ant-oat01-own0123456789' },
  });
});

test('the gateway-host status names the login source and key kind, never the key', async (t) => {
  const { paths, local, setGateway } = await gatewayWorkspace(t);
  const backend = createBackend('host', {
    config: {} as never,
    paths,
    codeMount: '',
  });
  // An API key replaces the shared login file, so its end is not reported.
  await writeFile(
    join(local.claudeHome, '.credentials.json'),
    login({ refreshTokenExpiresAt: 7_000 }),
  );
  await setGateway({ apiKeyEnv: 'CLAUDE_KEY' }, { CLAUDE_KEY: gatewayKey });
  const status = async () => {
    const result = await claudeStatus(backend, paths, { local });
    delete result.version;
    return result;
  };
  assert.deepEqual(await status(), {
    login: 'shared',
    auth: { source: 'gateway', type: 'api-key', prefix: 'sk-ant-api' },
  });
  await writeClaudeSecrets(paths, {
    apiKey: runnerKey,
    workspaceId: 'wrkspc_own01',
  });
  const own = await status();
  assert.deepEqual(own, {
    login: 'ok',
    auth: {
      source: 'runner',
      type: 'api-key',
      prefix: 'sk-ant-api',
      workspaceId: 'wrkspc_own01',
    },
  });
  assert.ok(!JSON.stringify(own).includes('RUNNERKEY'));
});

test('the key prefix keeps only the sk-ant-xxx part', () => {
  assert.equal(apiKeyPrefix(gatewayKey), 'sk-ant-api');
  assert.equal(apiKeyPrefix('sk-ant-usr01-abcdefghij0123456789'), 'sk-ant-usr');
  assert.equal(
    apiKeyPrefix('sk-ant-admin01-abcdefghij0123456789'),
    'sk-ant-admin',
  );
  // Letters run on into the secret: nothing past sk-ant- is shown.
  assert.equal(apiKeyPrefix('sk-ant-abcdefghijklmnopqrstuvwxyz'), 'sk-ant');
  assert.equal(apiKeyPrefix('sk-ant-Api03-abcdefghij0123456789'), 'sk-ant');
});
