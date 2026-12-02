import type {
  BrowserCredentialContext,
  ToolContext,
} from '@tsugimori/plugin-sdk';
import type { TestContext } from 'node:test';

import { namedCredentialStore } from '@tsugimori/plugin-sdk';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { managedBinary, runtimePath } from '../src/client.ts';
import bitwarden from '../src/index.ts';

const saved = {
  client_id: 'fixture-client',
  client_secret: 'fixture-api-secret',
  password: 'fixture-master-password',
};
const session = 'fixture-session-key';
const selected = {
  username: 'alice@example.com',
  password: 'fixture-vault-password',
};
const other = { username: 'bob@example.com', password: 'other-vault-password' };
const origin = 'https://example.com';

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'tsugimori-bitwarden-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const workspace = join(directory, 'ws');
  await mkdir(workspace);
  const binary = managedBinary(workspace);
  await mkdir(dirname(binary), { recursive: true, mode: 0o700 });
  await writeFile(
    binary,
    `#!/usr/bin/env node
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const [command] = args;
const data = process.env.BITWARDENCLI_APPDATA_DIR;
const at = (name) => path.join(data, name);
const lock = at('guard');
fs.closeSync(fs.openSync(lock, 'wx'));
fs.appendFileSync(at('commands'), JSON.stringify(args) + '\\n');
setTimeout(() => {
  try {
    assert.equal(args.at(-1), '--nointeraction');
    if (command === 'status') console.log(JSON.stringify({ status: 'unauthenticated' }));
    if (command === 'login') {
      assert.equal(args[1], '--apikey');
      assert.equal(process.env.BW_CLIENTID, ${JSON.stringify(saved.client_id)});
      assert.equal(process.env.BW_CLIENTSECRET, ${JSON.stringify(saved.client_secret)});
    }
    if (command === 'unlock') {
      assert.deepEqual(args.slice(1, -1), ['--passwordenv', 'BW_PASSWORD', '--raw']);
      assert.equal(process.env.BW_PASSWORD, ${JSON.stringify(saved.password)});
      console.log(${JSON.stringify(session)});
    }
    if (command === 'sync' || command === 'list') {
      assert.equal(process.env.BW_SESSION, ${JSON.stringify(session)});
    }
    if (command === 'list') {
      assert.deepEqual(args.slice(1, -1), ['items', '--url', ${JSON.stringify(origin)}]);
      if (fs.existsSync(at('fail'))) {
        console.error(${JSON.stringify([...Object.values(saved), session, selected.password].join(' '))});
        process.exitCode = 1;
      } else if (fs.existsSync(at('locked'))) {
        fs.unlinkSync(at('locked'));
        console.error('Vault is locked');
        process.exitCode = 1;
      } else {
        console.log(${JSON.stringify(JSON.stringify([{ login: selected }, { login: other }]))});
      }
    }
  } finally {
    fs.unlinkSync(lock);
  }
}, 15);
`,
    { mode: 0o700 },
  );
  const credentials = namedCredentialStore(workspace, 'plugin', 'bitwarden');
  const warnings: string[] = [];
  const data = join(runtimePath(workspace), 'data');
  return {
    credentials,
    warnings,
    async commands() {
      const input = (await readFile(join(data, 'commands'), 'utf8')).trim();
      return input.split('\n').map((line) => JSON.parse(line) as string[]);
    },
    async set(name: string) {
      await writeFile(join(data, name), '');
    },
    tools(browser = true) {
      return bitwarden.createTools!({
        browser,
        options: { server: 'https://vault.example.com' },
        warn: (step, reason) => warnings.push(step + ' ' + reason),
        workspace,
      });
    },
  };
}

test('web.login uses a single queued CLI session and fills only after account selection', async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await f.tools(), []);
  await f.credentials.save(saved);
  assert.deepEqual(await f.tools(false), []);
  const [tool] = await f.tools();
  assert.equal(tool?.name, 'web.login');

  const filled: unknown[] = [];
  const redacted = new Set<string>();
  const browser: BrowserCredentialContext = {
    current: async () => ({ origin, site: 'example.com' }),
    async fillCredentials(values, options) {
      filled.push({ values, origin: options.origin, submit: options.submit });
      return { filled: ['username', 'password'], submitted: true };
    },
    redact(values) {
      for (const value of values) redacted.add(value);
    },
  };
  const task = {
    browser,
    chat: { adapterId: 'test', chatId: 'chat' },
    principal: { adapterId: 'test', userId: 'owner' },
    signal: AbortSignal.timeout(10_000),
    taskId: 'task',
  } satisfies ToolContext;
  await assert.rejects(
    tool!.run(
      {},
      { ...task, browser: { ...browser, current: async () => undefined } },
    ),
    /configured HTTPS site/,
  );
  const candidates = { usernames: [selected.username, other.username] };
  assert.deepEqual(
    await Promise.all([tool!.run({}, task), tool!.run({}, task)]),
    [candidates, candidates],
  );
  assert.deepEqual(filled, []);
  assert.deepEqual(redacted, new Set([selected.password, other.password]));
  const result = await tool!.run({ username: selected.username }, task);
  assert.deepEqual(result, {
    filled: ['username', 'password'],
    submitted: true,
  });
  assert.deepEqual(filled, [{ values: selected, origin, submit: true }]);
  await assert.rejects(
    tool!.run({ username: 'missing' }, task),
    /No vault item for https:\/\/example.com/,
  );
  const commands = await f.commands();
  assert.deepEqual(
    commands.map(([command]) => command),
    [
      'status',
      'config',
      'login',
      'unlock',
      'sync',
      'list',
      'list',
      'list',
      'list',
    ],
  );
  assert.deepEqual(commands[1], [
    'config',
    'server',
    'https://vault.example.com',
    '--nointeraction',
  ]);

  await f.set('locked');
  assert.deepEqual(await tool!.run({}, task), candidates);
  assert.deepEqual(
    (await f.commands()).slice(-3).map(([command]) => command),
    ['list', 'unlock', 'list'],
  );
  await f.set('fail');
  await assert.rejects(tool!.run({}, task), {
    message: 'Bitwarden unavailable',
  });
  assert.deepEqual(f.warnings, ['list CLI command failed']);
  const publicOutput = JSON.stringify([
    await f.commands(),
    f.warnings,
    candidates,
    result,
  ]);
  for (const secret of [
    ...Object.values(saved),
    session,
    selected.password,
    other.password,
  ])
    assert.equal(publicOutput.includes(secret), false);
});

test('installer uses the managed runtime and skips an existing binary unless upgrading', async (t) => {
  const directory = await mkdtemp(
    join(tmpdir(), 'tsugimori-bitwarden-install-'),
  );
  t.after(() => rm(directory, { recursive: true, force: true }));
  const workspace = join(directory, 'ws');
  await mkdir(workspace);
  const commands: unknown[] = [];
  const install = (upgrade: boolean) =>
    bitwarden.install!(
      {
        arch: process.arch,
        credential: () => undefined,
        entry: { id: 'bitwarden', kind: 'bitwarden' },
        fetch,
        platform: process.platform,
        async runCommand(args) {
          commands.push(args);
          const binary = managedBinary(workspace);
          await mkdir(dirname(binary), { recursive: true });
          await writeFile(binary, '#!/bin/sh\n', { mode: 0o700 });
          return { exitCode: 0, stderr: '', stdout: '' };
        },
        workspace,
      },
      { upgrade },
    );
  await install(false);
  await install(false);
  await install(true);
  const expected = [
    'npm',
    'install',
    '--prefix',
    runtimePath(workspace),
    '--no-audit',
    '--no-fund',
    '--workspaces=false',
    '@bitwarden/cli',
  ];
  assert.deepEqual(commands, [expected, expected]);
});
