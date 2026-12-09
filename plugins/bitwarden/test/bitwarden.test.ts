import type {
  BrowserCredentialContext,
  ServiceLookup,
  ToolContext,
} from '@tsugimori/plugin-sdk';
import type { TestContext } from 'node:test';

import { namedCredentialStore, ToolFailure } from '@tsugimori/plugin-sdk';
import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';

import { Bitwarden } from '../src/client.ts';
import bitwarden from '../src/index.ts';
import { managedBinary, runtimePath } from '../src/install.ts';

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
const itemId = 'selected-item';
const totp = 'otpauth://totp/fixture?secret=FIXTURETOTPSECRET&period=60';
const code = 'A2BC3';
const nextCode = '123456';
const origin = 'https://example.com';
const version = '2026.11.0';
const newPassword = 'Fixture-Generated-Pw9!+_';
const newUsername = 'new@example.com';

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'tsugimori-bitwarden-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const workspace = join(directory, 'ws');
  await mkdir(workspace);
  const runtimeDir = runtimePath(workspace);
  const binary = managedBinary(runtimeDir, version);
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
const recorded = command === 'create' ? [command, args[1], '[encoded]', args[3]] : args;
fs.appendFileSync(at('commands'), JSON.stringify(recorded) + '\\n');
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
    if (['sync', 'list', 'get', 'generate', 'encode', 'create'].includes(command)) {
      assert.equal(process.env.BW_SESSION, ${JSON.stringify(session)});
    }
    if (command === 'sync' && fs.existsSync(at('sync-fail'))) {
      console.error('Sync failed');
      process.exitCode = 1;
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
        const items = ${JSON.stringify([
          { id: itemId, login: { ...selected, totp } },
          { id: 'other-item', login: other },
        ])};
        if (fs.existsSync(at('secret-username'))) {
          items[1].login.username = items[0].login.totp;
        }
        if (fs.existsSync(at('created'))) items.push(JSON.parse(fs.readFileSync(at('created'), 'utf8')));
        console.log(JSON.stringify(items));
      }
    }
    if (command === 'get') {
      assert.deepEqual(args.slice(1, -1), ['totp', ${JSON.stringify(itemId)}]);
      if (fs.existsSync(at('totp-fail'))) {
        console.log(${JSON.stringify(code)});
        console.error(${JSON.stringify(totp)});
        process.exitCode = 1;
      } else if (fs.existsSync(at('totp-invalid'))) {
        console.log(${JSON.stringify(totp)});
      } else {
        console.log(fs.existsSync(at('totp-read')) ? ${JSON.stringify(nextCode)} : '  ' + ${JSON.stringify(code)} + '  ');
        fs.writeFileSync(at('totp-read'), '');
      }
    }
    if (command === 'generate') {
      assert.deepEqual(args.slice(1, -1), ['-ulns', '--length', '24']);
      console.log(${JSON.stringify(newPassword)});
    }
    if (command === 'encode') {
      assert.equal(args.length, 2);
      const input = fs.readFileSync(0, 'utf8');
      assert.equal(JSON.parse(input).login.password, ${JSON.stringify(newPassword)});
      console.log(Buffer.from(input).toString('base64'));
    }
    if (command === 'create') {
      assert.equal(args.length, 4);
      assert.equal(args[1], 'item');
      const input = Buffer.from(args[2], 'base64').toString('utf8');
      if (fs.existsSync(at('create-fail'))) {
        console.error(args[2]);
        console.log(input);
        process.exitCode = 1;
      } else {
        fs.writeFileSync(at('created'), input, { flag: 'wx' });
        console.log(input);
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
  const data = join(runtimeDir, 'data');
  const options = { server: 'https://vault.example.com', version };
  const warn = (step: string, reason: string) =>
    warnings.push(step + ' ' + reason);
  const errors: { error: unknown; step: string }[] = [];
  const logError = (step: string, error: unknown) =>
    errors.push({ step, error });
  return {
    credentials,
    errors,
    options: { ...options, logError, runtimeDir, warn },
    warnings,
    workspace,
    async moveBinaryToPath() {
      const path = join(directory, 'bin');
      await mkdir(path);
      await rename(binary, join(path, 'bw'));
      return path;
    },
    async commands() {
      const input = (await readFile(join(data, 'commands'), 'utf8')).trim();
      return input.split('\n').map((line) => JSON.parse(line) as string[]);
    },
    async created() {
      return JSON.parse(
        await readFile(join(data, 'created'), 'utf8'),
      ) as unknown;
    },
    async set(name: string) {
      await writeFile(join(data, name), '');
    },
    tools(
      webAllowed = true,
      provider = true,
      isOwner: (principal: ToolContext['principal']) => boolean = () => true,
    ) {
      return bitwarden.createTools!({
        hasService: (name) => provider && name === 'browser.credentials',
        isOwner,
        logError,
        options,
        runtimeDir,
        warn,
        webAllowed,
        workspace,
      });
    },
  };
}

function browserService(browser: BrowserCredentialContext): ServiceLookup {
  return <T>(name: string) =>
    (name === 'browser.credentials' ? browser : undefined) as T | undefined;
}

test('Bitwarden reports why its tools are unavailable without a browser service', async (t) => {
  const f = await fixture(t);
  await f.credentials.save(saved);
  assert.deepEqual(await f.tools(true, false), []);
  assert.match(f.warnings[0]!, /requires? the browser\.credentials service/u);
  assert.deepEqual(
    (await f.tools()).map(({ name }) => name),
    ['web.login', 'web.signup'],
  );
});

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
    checkNewPassword: async () => assert.fail('Unexpected signup check'),
    current: async () => ({ origin, site: 'example.com' }),
    async fillCredentials(values, options) {
      filled.push({ values, origin: options.origin, submit: options.submit });
      return { filled: ['username', 'password'], submitted: true, url: origin };
    },
    redact(values) {
      for (const value of values) redacted.add(value);
    },
  };
  const task = {
    getService: browserService(browser),
    chat: { adapterId: 'test', chatId: 'chat' },
    principal: { adapterId: 'test', userId: 'owner' },
    signal: AbortSignal.timeout(10_000),
    taskId: 'task',
  } satisfies ToolContext;
  await assert.rejects(
    tool!.run(
      {},
      {
        ...task,
        getService: browserService({
          ...browser,
          current: async () => undefined,
        }),
      },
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
    url: origin,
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
    totp,
  ])
    assert.equal(publicOutput.includes(secret), false);
});

test('web.login fills the selected item’s TOTP and sanitizes failures', async (t) => {
  t.mock.method(Date, 'now', () => 0);
  const f = await fixture(t);
  await f.credentials.save(saved);
  const [tool] = await f.tools();
  const filled: string[] = [];
  const task = {
    getService: browserService({
      checkNewPassword: async () => assert.fail('Unexpected signup check'),
      current: async () => ({ origin, site: 'example.com' }),
      async fillCredentials(values, { getTotp, signal, submit }) {
        assert.deepEqual(
          values,
          values.username === selected.username ? selected : other,
        );
        assert.ok(signal && getTotp);
        filled.push(await getTotp(signal));
        return { filled: ['totp'], submitted: submit, url: origin };
      },
      redact(values) {
        assert.deepEqual(values, [selected.password, other.password]);
      },
    }),
    chat: { adapterId: 'test', chatId: 'chat' },
    principal: { adapterId: 'test', userId: 'owner' },
    signal: AbortSignal.timeout(10_000),
    taskId: 'task',
  } satisfies ToolContext;
  assert.ok(tool);
  const result = await tool.run({ username: selected.username }, task);
  assert.deepEqual(result, { filled: ['totp'], submitted: true, url: origin });
  assert.deepEqual(filled, [code]);
  assert.deepEqual((await f.commands()).at(-1), [
    'get',
    'totp',
    itemId,
    '--nointeraction',
  ]);
  await assert.rejects(tool.run({ username: other.username }, task), {
    message: 'The vault item has no TOTP secret',
  });
  assert.equal((await f.commands()).at(-1)?.[0], 'list');

  await f.set('totp-invalid');
  await assert.rejects(tool.run({ username: selected.username }, task), {
    message: 'Bitwarden did not return a valid TOTP code',
  });
  await f.set('totp-fail');
  await assert.rejects(tool.run({ username: selected.username }, task), {
    message: 'Bitwarden could not provide a TOTP code',
  });
  await f.set('secret-username');
  const candidates = await tool.run({}, task);
  assert.deepEqual(candidates, { usernames: [selected.username] });
  assert.deepEqual(filled, [code]);
  assert.deepEqual(f.warnings, ['get CLI command failed']);
  const publicOutput = JSON.stringify([
    await f.commands(),
    f.warnings,
    result,
    candidates,
  ]);
  for (const secret of [totp, code, nextCode])
    assert.equal(publicOutput.includes(secret), false);
});

async function signupFixture(
  t: TestContext,
  overrides: Partial<BrowserCredentialContext> = {},
) {
  const f = await fixture(t);
  await f.credentials.save(saved);
  const tool = (await f.tools()).find(({ name }) => name === 'web.signup');
  assert.ok(tool);
  const task: ToolContext = {
    getService: browserService({
      checkNewPassword: async () => {},
      current: async () => ({ origin, site: 'example.com' }),
      fillCredentials: async () => assert.fail('Unexpected fill'),
      redact: () => {},
      ...overrides,
    }),
    chat: { adapterId: 'test', chatId: 'chat' },
    principal: { adapterId: 'test', userId: 'owner' },
    signal: AbortSignal.timeout(10_000),
    taskId: 'task',
  };
  return {
    ...f,
    run: (username = newUsername) => tool.run({ username }, task),
  };
}

test('web.signup redacts the generated password and creates and syncs the item before filling', async (t) => {
  const redactions: string[] = [];
  const f = await signupFixture(t, {
    async checkNewPassword(expected) {
      assert.equal(expected, origin);
      assert.equal((await f.commands()).at(-1)?.[0], 'list');
    },
    async fillCredentials(values, options) {
      assert.deepEqual(values, { newPassword, username: newUsername });
      assert.equal(options.origin, origin);
      assert.equal(options.submit, false);
      assert.deepEqual(redactions, [newPassword]);
      assert.deepEqual(await f.created(), {
        type: 1,
        name: 'example.com',
        login: {
          username: newUsername,
          password: newPassword,
          uris: [{ uri: origin }],
        },
      });
      assert.deepEqual(
        (await f.commands()).slice(-5).map(([command]) => command),
        ['list', 'generate', 'encode', 'create', 'sync'],
      );
      return {
        filled: ['username', 'newPassword'],
        submitted: false,
        url: origin,
      };
    },
    redact(values) {
      redactions.push(...values);
    },
  });
  const result = await f.run();
  assert.deepEqual(result, {
    filled: ['username', 'newPassword'],
    saved: true,
  });
  assert.deepEqual(f.warnings, []);
  assert.equal(
    JSON.stringify([result, f.warnings, await f.commands()]).includes(
      newPassword,
    ),
    false,
  );
  await assert.rejects(f.run(), {
    message:
      'A vault item for https://example.com and this username already exists. Use web.login.',
  });
  assert.equal((await f.commands()).at(-1)?.[0], 'list');
});

test('web.signup logs a failed sync after saving the item and still fills', async (t) => {
  const f = await signupFixture(t, {
    async checkNewPassword() {
      await f.set('sync-fail');
    },
    fillCredentials: async () => ({
      filled: ['username', 'newPassword'],
      submitted: false,
      url: origin,
    }),
  });
  assert.deepEqual(await f.run(), {
    filled: ['username', 'newPassword'],
    saved: true,
  });
  assert.deepEqual(
    f.errors.map(({ step, error }) => [
      step,
      error instanceof Error ? error.message : error,
    ]),
    [['vault.sync_failed', 'Bitwarden unavailable']],
  );
});

test('web.signup stops before generation for an existing item or missing new-password field', async (t) => {
  for (const [username, message, expectedChecks] of [
    [
      selected.username,
      'A vault item for https://example.com and this username already exists. Use web.login.',
      0,
    ],
    [newUsername, 'No new-password field on this page', 1],
  ] as const) {
    let checks = 0;
    const f = await signupFixture(t, {
      async checkNewPassword() {
        checks++;
        throw new ToolFailure('No new-password field on this page');
      },
    });
    await assert.rejects(f.run(username), { message });
    assert.equal(checks, expectedChecks);
    assert.deepEqual(
      (await f.commands()).map(([command]) => command),
      ['status', 'config', 'login', 'unlock', 'sync', 'list'],
    );
  }
});

test('web.signup hides CLI output on create failure and skips the fill', async (t) => {
  const f = await signupFixture(t);
  // Initialize the fixture's CLI data directory before injecting the failure.
  await f.run(selected.username).then(
    () => assert.fail('Duplicate signup succeeded'),
    (error) => assert.match(error.message, /already exists/),
  );
  await f.set('create-fail');
  await assert.rejects(f.run(), {
    message: 'Could not save the new password in the vault',
  });
  assert.deepEqual(f.warnings, ['create CLI command failed']);
  assert.deepEqual(
    (await f.commands()).slice(-4).map(([command]) => command),
    ['list', 'generate', 'encode', 'create'],
  );
});

test('web.signup reports the saved item when the owner takes over during the fill', async (t) => {
  const message =
    'The owner took over the browser during sign-in. Check the page and call again.';
  let fills = 0;
  const f = await signupFixture(t, {
    async fillCredentials() {
      fills++;
      throw new ToolFailure(message);
    },
  });
  await assert.rejects(f.run(), {
    message: `${message} The vault item is saved (saved: true). Use web.login next time.`,
  });
  assert.equal(fills, 1);
  await assert.rejects(f.run(), /already exists/);
});

test('Bitwarden waits for the next TOTP period and honors cancellation', async (t) => {
  for (const [name, secret, started, cancel] of [
    ['custom period', totp, 58_000, false],
    ['default period', 'steam://fixture', 28_000, false],
    ['cancelled wait', totp, 58_000, true],
  ] as const) {
    await t.test(name, async (t) => {
      const f = await fixture(t);
      await f.credentials.save(saved);
      const controller = new AbortController();
      const { signal } = controller;
      let now = started;
      const waits: number[] = [];
      const client = new Bitwarden(f.workspace, {
        now: () => now,
        async wait(ms, active) {
          assert.equal(active, signal);
          waits.push(ms);
          assert.equal(
            (await f.commands()).filter(([command]) => command === 'get')
              .length,
            1,
          );
          if (cancel) controller.abort();
          now += ms;
        },
      });
      const [login] = await client.list(origin, f.options, signal);
      assert.ok(login);
      const result = client.getTotp(
        { ...login, totp: secret },
        f.options,
        signal,
      );
      if (cancel) await assert.rejects(result, { name: 'AbortError' });
      else assert.equal(await result, nextCode);
      assert.deepEqual(waits, [2_000]);
      const gets = (await f.commands()).filter(
        ([command]) => command === 'get',
      );
      assert.deepEqual(
        gets,
        Array.from({ length: cancel ? 1 : 2 }, () => [
          'get',
          'totp',
          itemId,
          '--nointeraction',
        ]),
      );
    });
  }
});

test('web.login falls back to bw on PATH when the pinned binary is missing', async (t) => {
  const f = await fixture(t);
  await f.credentials.save(saved);
  const priorPath = process.env.PATH;
  const bin = await f.moveBinaryToPath();
  t.after(() => {
    if (priorPath === undefined) delete process.env.PATH;
    else process.env.PATH = priorPath;
  });
  process.env.PATH = priorPath ? `${bin}${delimiter}${priorPath}` : bin;
  const [tool] = await f.tools();
  assert.deepEqual(
    await tool!.run(
      {},
      {
        getService: browserService({
          checkNewPassword: async () => assert.fail('Unexpected signup check'),
          current: async () => ({ origin, site: 'example.com' }),
          fillCredentials: async () => assert.fail('Unexpected fill'),
          redact() {},
        }),
        chat: { adapterId: 'test', chatId: 'chat' },
        principal: { adapterId: 'test', userId: 'owner' },
        signal: AbortSignal.timeout(10_000),
        taskId: 'task',
      },
    ),
    { usernames: [selected.username, other.username] },
  );
});

async function memberTurn(t: TestContext) {
  const f = await fixture(t);
  await f.credentials.save(saved);
  const owners = new Set(['owner']);
  const tools = await f.tools(true, true, ({ adapterId, userId }) => {
    assert.equal(adapterId, 'test');
    return owners.has(userId);
  });
  // A working browser on a configured site, so only the refusal keeps the
  // tools away from the vault and the page.
  const browserCalls: string[] = [];
  const browser: BrowserCredentialContext = {
    async checkNewPassword() {
      browserCalls.push('checkNewPassword');
    },
    async current() {
      browserCalls.push('current');
      return { origin, site: 'example.com' };
    },
    async fillCredentials() {
      browserCalls.push('fillCredentials');
      return { filled: ['password'], submitted: true, url: origin };
    },
    redact() {
      browserCalls.push('redact');
    },
  };
  const task: ToolContext = {
    getService: browserService(browser),
    chat: { adapterId: 'test', chatId: 'group' },
    principal: { adapterId: 'test', userId: 'member' },
    signal: AbortSignal.timeout(10_000),
    taskId: 'task',
  };
  const tool = (name: string) => {
    const found = tools.find((tool) => tool.name === name);
    assert.ok(found);
    return found;
  };
  // Nothing ran the CLI: it records every command it receives.
  const untouched = async () => {
    assert.deepEqual(browserCalls, []);
    await assert.rejects(f.commands(), { code: 'ENOENT' });
  };
  return { ...f, task, tool, untouched };
}

const ownerTurnRefusal =
  /owner’s turn\. Tell the user that this site is not signed in yet and that the owner needs to sign in\. Do not fill a username or password with web\.act instead\./u;

test('web.login refuses a turn that is not the owner’s before reading the vault or the page', async (t) => {
  const f = await memberTurn(t);
  await assert.rejects(f.tool('web.login').run({}, f.task), (error) => {
    assert.ok(error instanceof ToolFailure);
    assert.match(error.message, ownerTurnRefusal);
    return true;
  });
  await assert.rejects(
    f.tool('web.login').run({ username: selected.username }, f.task),
    ownerTurnRefusal,
  );
  await f.untouched();
});

test('web.signup refuses a turn that is not the owner’s without creating a vault item', async (t) => {
  const f = await memberTurn(t);
  await assert.rejects(
    f.tool('web.signup').run({ username: newUsername }, f.task),
    (error) => {
      assert.ok(error instanceof ToolFailure);
      assert.match(error.message, ownerTurnRefusal);
      return true;
    },
  );
  await f.untouched();
  await assert.rejects(f.created(), { code: 'ENOENT' });
});

test('web.login and web.signup refuse an operator’s turn even with the browser grant', async (t) => {
  // The browser grant lets an operator's turn use the signed-in browser, but
  // signing in or up stays with the owner: the tools check only the owner.
  const f = await memberTurn(t);
  const operator = {
    ...f.task,
    principal: { adapterId: 'test', userId: 'browser-operator' },
  };
  await assert.rejects(f.tool('web.login').run({}, operator), ownerTurnRefusal);
  await assert.rejects(
    f.tool('web.signup').run({ username: newUsername }, operator),
    ownerTurnRefusal,
  );
  await f.untouched();
  await assert.rejects(f.created(), { code: 'ENOENT' });
});

test('web.login and web.signup tell the model they only work in the owner’s turn', async (t) => {
  const f = await fixture(t);
  await f.credentials.save(saved);
  for (const tool of await f.tools())
    assert.match(tool.description, /^Only works in the owner’s turn;/u);
});

test('Bitwarden offers the same tool list whoever the owner is', async (t) => {
  const f = await fixture(t);
  await f.credentials.save(saved);
  const list = async (isOwner: () => boolean) =>
    (await f.tools(true, true, isOwner)).map(
      ({ description, name, schema }) => ({ description, name, schema }),
    );
  assert.deepEqual(await list(() => false), await list(() => true));
});
