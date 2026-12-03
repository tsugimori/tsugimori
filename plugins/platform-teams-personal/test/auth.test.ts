import type { SetupContext, StagedLogin } from '@tsugimori/plugin-sdk';
import type { TestContext } from 'node:test';

import {
  chatSetupText,
  plainSetupText,
  platformHome,
  SetupError,
} from '@tsugimori/plugin-sdk';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  LoginRequired,
  microsoftAuth,
  teamsPersonalSession,
} from '../src/auth.ts';
import { credentialName, credentialStore } from '../src/credentials.ts';
import { checks, teamsPersonalLogin } from '../src/setup.ts';

const account = '8:live:.cid.fixture';
function skypeTokenFor(account: string) {
  const token = `header.${Buffer.from(JSON.stringify({ skypeid: account.slice(2) })).toString('base64url')}.signature`;
  return {
    region: 'us',
    tokens: { skypeToken: { skypetoken: token, expiresIn: 3600 } },
    profile: { displayName: 'Teams Fixture' },
  };
}
const skypeToken = skypeTokenFor(account);
const token = skypeToken.tokens.skypeToken.skypetoken;

async function fixture(t: TestContext) {
  const workspace = await mkdtemp(join(tmpdir(), 'teams-personal-auth-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const home = platformHome(workspace, 'teams-personal-home');
  return { workspace, home, credentials: credentialStore(workspace, home) };
}

test('setup shows only the verification URL and user code and saves a confirmed account', async (t) => {
  const { workspace, home, credentials } = await fixture(t);
  const shown: string[] = [];
  const prompted: string[] = [];
  const identities: Parameters<SetupContext['reportAccount']>[0][] = [];
  let staged: StagedLogin | undefined;
  let polls = 0;
  let answer = 'no';
  let signedIn = account;
  let refreshToken = 'rotated-refresh';
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    const form = init?.body as URLSearchParams;
    if (url.host === 'login.microsoftonline.com') {
      assert.equal(
        form.get('client_id'),
        '8ec6bc83-69c8-4392-8f08-b3c986009232',
      );
      if (url.pathname === '/common/oauth2/devicecode') {
        assert.equal(form.get('resource'), 'https://api.spaces.skype.com');
        polls = 0;
        return Response.json({
          device_code: 'private-device',
          user_code: 'FIXTURE',
          // Shape Microsoft returned on 2026-11-28: string timings, login.microsoft.com.
          verification_url: 'https://login.microsoft.com/device',
          expires_in: '900',
          interval: '5',
        });
      }
      if (url.pathname === '/common/oauth2/token') {
        assert.equal(form.get('code'), 'private-device');
        assert.equal(
          form.get('grant_type'),
          'urn:ietf:params:oauth:grant-type:device_code',
        );
        if (++polls === 1)
          return Response.json(
            { error: 'authorization_pending' },
            { status: 400 },
          );
        if (polls === 2)
          return Response.json({ error: 'slow_down' }, { status: 400 });
        return Response.json({ refresh_token: 'first-refresh' });
      }
      assert.equal(url.pathname, '/consumers/oauth2/v2.0/token');
      assert.equal(
        form.get('scope'),
        'service::api.fl.spaces.skype.com::MBI_SSL openid profile offline_access',
      );
      assert.equal(form.get('refresh_token'), 'first-refresh');
      if (!new Headers(init?.headers).has('Origin'))
        return Response.json(
          { error_description: 'AADSTS9002327 (redact this)' },
          { status: 400 },
        );
      assert.equal(
        new Headers(init?.headers).get('Origin'),
        'https://teams.live.com',
      );
      return Response.json({
        access_token: 'private-access',
        refresh_token: refreshToken,
      });
    }
    assert.equal(
      url.href,
      'https://teams.live.com/api/auth/v1.0/authz/consumer',
    );
    assert.equal(
      new Headers(init?.headers).get('Authorization'),
      'Bearer private-access',
    );
    return Response.json(skypeTokenFor(signedIn));
  };
  let config = {
    id: 'teams-personal-home',
    kind: 'teams-personal',
    options: { accountMri: '8:old', custom: true },
  };
  const context = {
    entry: config,
    workspace,
    runtimeDir: join(workspace, 'runtime', 'platform-teams-personal'),
    fetch,
    arch: 'x64',
    platform: 'linux',
    credential: () => undefined,
    install: async () => assert.fail('unexpected install'),
    runCommand: async () => assert.fail('unexpected command'),
    runCheck: async () => assert.fail('unexpected check'),
    testTurn: async () => assert.fail('unexpected test turn'),
    writeCredential: () => assert.fail('unexpected environment write'),
    signal: AbortSignal.timeout(2000),
    show: async (text: string, options?: { code?: string }) => {
      shown.push(`${text} [${options?.code}]`);
    },
    prompt: async ({ text, choices }) => {
      assert.deepEqual(
        choices?.map(({ value }) => value),
        ['yes', 'no'],
      );
      prompted.push(text);
      return answer;
    },
    writeConfig: ({ entry }) => {
      config = { ...config, ...entry } as typeof config;
    },
    recordCredential: () => assert.fail('unexpected credential write'),
    reportAccount: (identity) => identities.push(identity),
    stageLogin: (login) => {
      assert.equal(staged, undefined);
      staged = login;
    },
  } satisfies SetupContext;
  const waits: number[] = [];
  const step = teamsPersonalLogin(async (ms) => {
    waits.push(ms);
  });
  await assert.rejects(step.run(context), /account was declined/);
  assert.equal(await credentials.read(), undefined);
  assert.equal(config.options.accountMri, '8:old');
  assert.equal(staged, undefined);
  answer = 'yes';
  const finish = async (authorize = async () => {}) => {
    assert.ok(staged?.activate);
    let saved = false;
    try {
      await staged.activate(authorize);
      saved = true;
    } finally {
      await staged.dispose?.(saved, context.runCommand);
      staged = undefined;
    }
  };
  await step.run(context);
  assert.equal(await credentials.read(), undefined);
  await finish();
  assert.deepEqual(config.options, { accountMri: account, custom: true });
  assert.match(
    plainSetupText(prompted[0]!),
    /Teams Fixture \(8:live:\.cid\.fixture\).*from 8:old/,
  );
  const chat = chatSetupText(prompted[0]!);
  assert.equal(chat.format, 'markdown');
  assert.ok(chat.text.includes('`8:live:.cid.fixture`'));
  assert.ok(chat.text.includes('`8:old`'));
  assert.deepEqual(shown, [
    'Open https://login.microsoft.com/device and enter this code: [FIXTURE]',
    'Open https://login.microsoft.com/device and enter this code: [FIXTURE]',
  ]);
  assert.deepEqual(waits, [5000, 5000, 10000, 5000, 5000, 10000]);
  assert.equal((await stat(home)).mode & 0o777, 0o700);
  assert.equal((await stat(join(home, credentialName))).mode & 0o777, 0o600);
  assert.equal((await credentials.read())?.refreshToken, 'rotated-refresh');
  const [check] = await checks({
    ...context,
    entry: config,
    startup: true,
    fetch: async () => assert.fail('network during startup check'),
  });
  assert.equal(check?.login, 'signed-in');

  const delegated = {
    ...context,
    entry: config,
    delegated: true,
    prompt: async () => assert.fail('the gateway asks the owner to approve'),
  };
  signedIn = '8:live:.cid.other';
  refreshToken = 'different-account';
  await step.run(delegated);
  assert.equal(prompted.length, 2);
  assert.deepEqual(identities.at(-1), {
    current: account,
    signedIn: 'Teams Fixture (8:live:.cid.other)',
  });
  assert.equal((await credentials.read())?.refreshToken, 'rotated-refresh');
  await assert.rejects(
    finish(async () => {
      throw new SetupError('Grant was revoked');
    }),
    /Grant was revoked/,
  );
  assert.equal((await credentials.read())?.refreshToken, 'rotated-refresh');
  await step.run(delegated);
  await finish();
  assert.equal(config.options.accountMri, signedIn);
  assert.equal((await credentials.read())?.refreshToken, 'different-account');
});

test('login rollback restores the previous Teams credentials after receiver startup rejects the replacement', async (t) => {
  const { home, credentials } = await fixture(t);
  await credentials.save({
    account,
    displayName: 'Old',
    refreshToken: 'fake-previous',
  });
  const path = join(home, credentialName);
  const previous = await readFile(path);
  const candidate = await credentials.stage({
    account: '8:live:.cid.other',
    displayName: 'New',
    refreshToken: 'fake-replacement',
  });
  assert.deepEqual(await readFile(path), previous);
  const restore = await candidate.activate(async () => {});
  const published = await credentials.readVersion();
  assert.ok(published);
  assert.equal(published.login.refreshToken, 'fake-replacement');
  await credentials.clear(published.version);
  await restore();
  await candidate.dispose(false);
  assert.deepEqual(await readFile(path), previous);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
});

test('refresh coalesces, atomically rotates the stored grant, and stops after rejection', async (t) => {
  const { credentials } = await fixture(t);
  const signal = AbortSignal.timeout(2000);
  await credentials.save({
    account,
    refreshToken: 'initial',
    displayName: 'Fixture',
  });
  let now = Date.now();
  let grants = 0;
  let authorizations = 0;
  const pending = Promise.withResolvers<void>();
  const fetch: typeof globalThis.fetch = async (input, init) => {
    if (String(input).includes('/authz/consumer')) {
      authorizations++;
      return Response.json(skypeToken);
    }
    const form = init?.body as URLSearchParams;
    grants++;
    if (grants === 1) {
      assert.equal(form.get('refresh_token'), 'initial');
      await pending.promise;
      return Response.json({
        access_token: 'access',
        refresh_token: 'rotated',
      });
    }
    assert.equal(form.get('refresh_token'), 'rotated');
    return Response.json(
      {
        error: 'invalid_grant',
        error_description: 'never include the service body',
      },
      { status: 400 },
    );
  };
  const session = teamsPersonalSession(
    microsoftAuth(fetch, () => now),
    credentials,
    account,
    signal,
    () => now,
  );
  const first = session.get();
  const concurrent = session.get();
  assert.equal(first, concurrent);
  pending.resolve();
  assert.equal((await first).region, 'us');
  assert.equal((await session.get()).account, account);
  assert.equal(grants, 1);
  assert.equal(authorizations, 1);
  assert.equal((await credentials.read())?.refreshToken, 'rotated');
  now += 3500 * 1000;
  await assert.rejects(session.get(), LoginRequired);
  assert.equal(session.required, true);
  assert.equal(await credentials.read(), undefined);
  await assert.rejects(session.get(), LoginRequired);
  assert.equal(grants, 2);
});

test('Graph and chat token grants share rotation while Graph consent failures keep chat signed in', async (t) => {
  const { credentials } = await fixture(t);
  const signal = AbortSignal.timeout(3000);
  await credentials.save({
    account,
    refreshToken: 'first',
    displayName: 'Fixture',
  });
  const received: string[] = [];
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const fetch: typeof globalThis.fetch = async (input, init) => {
    if (String(input).includes('/authz/consumer')) {
      assert.equal(
        new Headers(init?.headers).get('Authorization'),
        'Bearer chat-access',
      );
      return Response.json(skypeToken);
    }
    const form = init?.body as URLSearchParams;
    const graph =
      form.get('scope') === 'https://graph.microsoft.com/Files.ReadWrite';
    received.push(`${graph ? 'graph' : 'chat'}:${form.get('refresh_token')}`);
    if (received.length === 1) {
      started.resolve();
      await release.promise;
      return Response.json({
        access_token: 'graph-access',
        refresh_token: 'second',
      });
    }
    if (!graph)
      return Response.json({
        access_token: 'chat-access',
        refresh_token: 'third',
      });
    return Response.json({ error: 'consent_required' }, { status: 400 });
  };
  const session = teamsPersonalSession(
    microsoftAuth(fetch),
    credentials,
    account,
    signal,
  );
  const graph = session.getGraph();
  assert.equal(session.getGraph(), graph);
  await started.promise;
  const chat = session.get();
  assert.deepEqual(received, ['graph:first']);
  release.resolve();
  assert.equal((await graph).token, 'graph-access');
  assert.equal((await chat).token, token);
  assert.deepEqual(received, ['graph:first', 'chat:second']);
  assert.equal((await credentials.read())?.refreshToken, 'third');
  session.invalidateGraph('graph-access');
  await assert.rejects(session.getGraph(), /Graph file access was denied/);
  assert.deepEqual(received, ['graph:first', 'chat:second', 'graph:third']);
  assert.equal(session.required, false);
  assert.equal((await session.get()).token, token);
  assert.equal((await credentials.read())?.refreshToken, 'third');
});
