import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { namedCredentialStore } from '../packages/plugin-sdk/src/index.ts';

const script = fileURLToPath(
  new URL('./migrate-credentials.mjs', import.meta.url),
);

function migrate(workspace) {
  return spawnSync(process.execPath, [script, workspace], { encoding: 'utf8' });
}

async function fixture(t, config) {
  const root = await mkdtemp(join(tmpdir(), 'tsugimori-credentials-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const workspace = join(root, 'workspace');
  await mkdir(workspace);
  await writeFile(
    join(workspace, 'tsugimori.json'),
    JSON.stringify(typeof config === 'function' ? config(workspace) : config),
  );
  return workspace;
}

test('migration transfers each configured plugin credential and retains unrelated assignments', async (t) => {
  const workspace = await fixture(t, {
    agents: [
      { id: 'key', kind: 'claude-sdk' },
      {
        id: 'token',
        kind: 'claude-sdk',
        options: { tokenEnv: 'CLAUDE_TOKEN' },
      },
    ],
    platforms: [
      { id: 'bot', kind: 'telegram', tokenEnv: 'BOT_TOKEN' },
      {
        id: 'line',
        kind: 'line',
        secretEnv: 'LINE_SECRET',
        tokenEnv: 'LINE_TOKEN',
      },
    ],
    webhooks: {
      provider: 'cloudflare',
      cloudflare: { tokenEnv: 'TUNNEL_TOKEN' },
    },
    preview: {
      named: {
        tunnelId: '12345678-1234-1234-1234-123456789012',
        zoneId: '0'.repeat(32),
        domain: 'example.test',
        accessAud: 'aud',
        accessTeam: 'example',
      },
    },
  });
  const owned = new Map([
    ['BOT_TOKEN', 'fixture-telegram'],
    ['LINE_SECRET', 'fixture-secret'],
    ['LINE_TOKEN', 'fixture-line'],
    ['ANTHROPIC_API_KEY', 'fixture-api-key'],
    ['CLAUDE_TOKEN', 'fixture-claude'],
    ['TUNNEL_TOKEN', 'fixture-tunnel'],
    ['CLOUDFLARE_API_TOKEN', 'fixture-preview'],
  ]);
  const env = join(workspace, '.env');
  const untouched =
    '# Keep these lines\r\nTELEGRAM_BOT_TOKEN_UNUSED=untouched\r\nOTHER=untouched\r\n';
  await writeFile(
    env,
    untouched +
      'BOT_TOKEN=old\r\n' +
      [...owned]
        .map(([key, value]) => `export ${key}="${value}" # comment\r\n`)
        .join(''),
  );

  const first = migrate(workspace);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stdout, '');
  assert.equal(first.stderr, '');
  assert.ok((await readFile(env, 'utf8')) === untouched);
  assert.equal((await stat(env)).mode & 0o777, 0o600);
  const version = [];
  const locations = [
    ['platform', 'bot', 'data/platforms/bot/home', ['BOT_TOKEN']],
    [
      'platform',
      'line',
      'data/platforms/line/home',
      ['LINE_SECRET', 'LINE_TOKEN'],
    ],
    ['agent', 'key', 'agents/key/home', ['ANTHROPIC_API_KEY']],
    ['agent', 'token', 'agents/token/home', ['CLAUDE_TOKEN']],
    [
      'webhook',
      'cloudflare',
      'data/webhooks/cloudflare/home',
      ['TUNNEL_TOKEN'],
    ],
    [
      'preview',
      'cloudflare',
      'data/previews/cloudflare/home',
      ['CLOUDFLARE_API_TOKEN'],
    ],
  ];
  for (const [category, id, home, keys] of locations) {
    const entry = await namedCredentialStore(
      workspace,
      category,
      id,
    ).readVersion();
    assert.ok(entry);
    assert.ok(keys.every((key) => entry.value[key] === owned.get(key)));
    assert.equal(Object.keys(entry.value).length, keys.length);
    assert.equal((await stat(join(workspace, home))).mode & 0o777, 0o700);
    assert.equal(
      (await stat(join(workspace, home, 'credentials.json'))).mode & 0o777,
      0o600,
    );
    version.push(entry.version);
  }
  assert.equal(migrate(workspace).status, 0);
  for (const [i, [category, id]] of locations.entries())
    assert.equal(
      (await namedCredentialStore(workspace, category, id).readVersion())
        .version,
      version[i],
    );
});

test('migration promotes selected native credentials and CLI state, ignoring abandoned candidates', async (t) => {
  const workspace = await fixture(t, (workspace) => ({
    agents: [
      { id: 'code', kind: 'codex', options: { codexHome: 'local/codex' } },
      {
        id: 'external',
        kind: 'codex',
        options: { codexHome: join(dirname(workspace), 'codex-home') },
      },
      { id: 'claude', kind: 'claude-sdk' },
    ],
  }));
  const fixtures = [
    ['local/codex', 'auth.json', { tokens: { access_token: 'fixture-codex' } }],
    [
      join(dirname(workspace), 'codex-home'),
      'auth.json',
      { tokens: { access_token: 'fixture-external' } },
    ],
    [
      'agents/claude/home',
      '.credentials.json',
      { claudeAiOauth: { accessToken: 'fixture-claude' } },
    ],
  ];
  for (const [path, filename, data] of fixtures) {
    const home = resolve(workspace, path);
    const profile = join(home, '.login-profile-active');
    await mkdir(join(profile, 'sessions'), { recursive: true, mode: 0o700 });
    await mkdir(join(home, '.login-profile-123-pending'));
    await writeFile(join(home, '.login-active'), '.login-profile-active\n');
    await writeFile(join(profile, filename), JSON.stringify(data), {
      mode: 0o644,
    });
    await writeFile(
      join(profile, 'sessions', 'session.jsonl'),
      'session state',
    );
    await writeFile(join(home, 'unrelated'), 'keep');
  }
  assert.equal(migrate(workspace).status, 0);
  assert.equal(migrate(workspace).status, 0);
  for (const [path, filename, data] of fixtures) {
    const home = resolve(workspace, path);
    assert.deepEqual(
      (await readdir(home)).sort(),
      [filename, 'sessions', 'unrelated'].sort(),
    );
    assert.ok(
      (await readFile(join(home, filename), 'utf8')) === JSON.stringify(data),
    );
    assert.equal((await stat(home)).mode & 0o777, 0o700);
    assert.equal((await stat(join(home, filename))).mode & 0o777, 0o600);
    assert.equal(
      await readFile(join(home, 'sessions', 'session.jsonl'), 'utf8'),
      'session state',
    );
  }
});

test('migration tightens fixed Codex auth in a sibling home and preserves its state', async (t) => {
  const workspace = await fixture(t, (workspace) => ({
    agents: [
      {
        id: 'codex',
        kind: 'codex',
        options: { codexHome: join(dirname(workspace), 'codex-home') },
      },
    ],
  }));
  const home = join(dirname(workspace), 'codex-home');
  await mkdir(join(home, 'sessions'), { recursive: true, mode: 0o700 });
  const auth = join(home, 'auth.json');
  const contents = '{ "tokens": { "access_token": "fixture-codex" } }\n';
  await writeFile(auth, contents);
  await chmod(auth, 0o644);
  const before = await stat(auth);
  await writeFile(join(home, 'state_5.sqlite'), 'state');
  await writeFile(join(home, 'sessions', 'session.jsonl'), 'session');

  for (let run = 0; run < 2; run++) {
    const result = migrate(workspace);
    assert.equal(result.status, 0, result.stderr);
  }
  const after = await stat(auth);
  assert.equal(after.ino, before.ino);
  assert.equal(after.mode & 0o777, 0o600);
  assert.equal(await readFile(auth, 'utf8'), contents);
  assert.equal(await readFile(join(home, 'state_5.sqlite'), 'utf8'), 'state');
  assert.equal(
    await readFile(join(home, 'sessions', 'session.jsonl'), 'utf8'),
    'session',
  );
});

test('migration rejects unsafe configured homes before touching auth files', async (t) => {
  const workspace = await fixture(t, (workspace) => ({
    agents: [
      ['chat', 'chats/bot/chat/home'],
      ['aliased', join(dirname(workspace), 'alias', 'inside')],
      ['relative', '../outside'],
      ['exposed', join(dirname(workspace), 'exposed')],
    ].map(([id, codexHome]) => ({ id, kind: 'codex', options: { codexHome } })),
  }));
  const root = dirname(workspace);
  await symlink(workspace, join(root, 'alias'));
  const homes = [
    join(workspace, 'chats/bot/chat/home'),
    join(workspace, 'inside'),
    join(root, 'outside'),
    join(root, 'exposed'),
  ];
  const contents = '{"OPENAI_API_KEY":"fixture-codex"}';
  for (const home of homes) {
    await mkdir(home, { recursive: true, mode: 0o700 });
    await writeFile(join(home, 'auth.json'), contents);
    await chmod(join(home, 'auth.json'), 0o644);
  }
  await chmod(join(root, 'exposed'), 0o750);

  const result = migrate(workspace);
  assert.equal(result.status, 1);
  for (const id of ['chat', 'aliased', 'relative', 'exposed'])
    assert.match(
      result.stderr,
      new RegExp(`Could not migrate the login for ${id}\\.`),
    );
  for (const home of homes) {
    assert.equal((await stat(join(home, 'auth.json'))).mode & 0o777, 0o644);
    assert.equal(await readFile(join(home, 'auth.json'), 'utf8'), contents);
  }
  assert.equal((await stat(join(root, 'exposed'))).mode & 0o777, 0o750);
});

test('a keychain-only or symlinked login remains in place and reports no credential data', async (t) => {
  const workspace = await fixture(t, {
    agents: [
      { id: 'claude', kind: 'claude-sdk' },
      { id: 'codex', kind: 'codex' },
    ],
  });
  const home = (id) => join(workspace, 'agents', id, 'home');
  for (const id of ['claude', 'codex']) {
    const profile = join(home(id), '.login-profile-active');
    await mkdir(profile, { recursive: true });
    await writeFile(join(home(id), '.login-active'), '.login-profile-active\n');
  }
  const path = join(workspace, 'untouched');
  await writeFile(path, 'private-test-fixture');
  await chmod(path, 0o644);
  await symlink(
    path,
    join(home('codex'), '.login-profile-active', 'auth.json'),
  );
  const result = migrate(workspace);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /claude.*no file-backed sign-in/);
  assert.match(result.stderr, /Could not migrate the login for codex/);
  assert.ok(!(result.stdout + result.stderr).includes('private-test-fixture'));
  for (const id of ['claude', 'codex'])
    assert.equal(
      await readFile(join(home(id), '.login-active'), 'utf8'),
      '.login-profile-active\n',
    );
  assert.equal((await stat(path)).mode & 0o777, 0o644);
  assert.ok((await readFile(path, 'utf8')) === 'private-test-fixture');
});

test('migration copies a shared webhook token to an independent named preview store', async (t) => {
  const workspace = await fixture(t, {
    webhooks: { provider: 'cloudflare', cloudflare: { tokenEnv: 'SHARED' } },
    preview: {
      named: {
        tunnelId: '12345678-1234-1234-1234-123456789012',
        zoneId: '0'.repeat(32),
        domain: 'example.test',
        accessAud: 'aud',
        accessTeam: 'example',
        ownerEmail: 'owner@example.test',
        tokenEnv: 'SHARED',
      },
    },
  });
  const env = join(workspace, '.env');
  await writeFile(env, '# Legacy configuration\nSHARED=fixture-shared\n\n');
  assert.equal(migrate(workspace).status, 0);
  const credentials = namedCredentialStore(workspace, 'webhook', 'cloudflare');
  const first = await credentials.readVersion();
  assert.ok(first?.value.SHARED === 'fixture-shared');
  assert.equal(migrate(workspace).status, 0);
  assert.equal((await credentials.readVersion())?.version, first?.version);
  assert.ok(
    (await namedCredentialStore(workspace, 'preview', 'cloudflare').read())
      ?.SHARED === 'fixture-shared',
  );
  await assert.rejects(stat(env), { code: 'ENOENT' });
});
