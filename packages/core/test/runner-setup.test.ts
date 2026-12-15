import type { PromptChoice } from '@tsugimori/plugin-sdk';
import type { RunnerRecord } from '@tsugimori/storage';

import { chatSetupText, plainSetupText } from '@tsugimori/plugin-sdk';
import { SqliteStore } from '@tsugimori/storage-sqlite';
import { Tracer } from '@tsugimori/trace';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import type { RunnerHub } from '../src/runners.ts';

import { redactPairingCodes } from '../src/inbound-message.ts';
import { newJobRecord } from '../src/jobs.ts';
import { RunnerSetup, suggestedRunnerId } from '../src/runner-setup.ts';
import { systemMessages } from '../src/system-messages.ts';

const chat = { adapterId: 'fake-main', chatId: 'room' };

function runner(id: string): RunnerRecord {
  return {
    id,
    tokenHash: 'hash',
    pairingDigest: null,
    pairingExpiresAt: null,
    local: false,
    createdByAdapterId: chat.adapterId,
    createdByUserId: 'owner',
    setupChat: chat,
    createdAt: 0,
    pairedAt: 0,
    lastConnectedAt: null,
    lastSeenAt: null,
    sha: null,
    protocol: null,
    capabilities: null,
  };
}

function setupFixture(
  t: TestContext,
  {
    connect = { code: 0, output: '' },
    ready = true,
    dm = true,
    listener = true,
    hostGit = { name: 'Host Person', email: 'host@example.com' },
  }: {
    connect?: { code: number; output: string };
    dm?: boolean;
    hostGit?: { email: string; name: string } | null;
    listener?: boolean;
    ready?: boolean;
  } = {},
) {
  const store = new SqliteStore(':memory:');
  const trace = new Tracer(store, { ringSize: 100 });
  t.after(async () => {
    await trace.flush();
    store.close();
  });
  const calls: { args: unknown[]; name: string }[] = [];
  /** The IDs of runners with an open connection. */
  const online = new Set<string>();
  const hub = {
    createPairing: (...args: unknown[]) => {
      calls.push({ name: 'createPairing', args });
      return 'abcdefghijklmnop';
    },
    syncRoutes: async () => {},
    capabilities: () => ({ backend: 'docker' }),
    connected: (id: string) => online.has(id),
    remove: async (id: string) => {
      calls.push({ name: 'remove', args: [id] });
      return { cancelled: 1, runner: undefined };
    },
    startLogin: async (id: string, method: string) => {
      calls.push({ name: 'startLogin', args: [id, method] });
      if (id === 'gone') throw new Error('Runner gone is not connected');
    },
  } as unknown as RunnerHub;
  const secrets: string[] = [];
  const replies: { choices?: PromptChoice[]; text: string }[] = [];
  const posts: string[] = [];
  const connects: string[][] = [];
  const setup = new RunnerSetup({
    forgetSettings: async (id) => {
      calls.push({ name: 'forgetSettings', args: [id] });
    },
    hostGitIdentity: async () => hostGit ?? undefined,
    hub,
    localUrl: () => (listener ? 'ws://127.0.0.1:8789' : undefined),
    locale: () => 'en',
    log: () => {},
    publicReady: () => ready,
    publicUrl: (path) => `https://hooks.example.com${path}`,
    runConnect: async (args) => {
      connects.push(args);
      return connect;
    },
    sendOwnerSecret: async (text) => {
      secrets.push(plainSetupText(text));
      return dm;
    },
    store,
    trace,
    workspace: '/srv/tsugimori/ws',
  });
  const context = {
    actor: { adapterId: chat.adapterId, userId: 'owner' },
    chat,
    post: async (text: string) => {
      posts.push(plainSetupText(text));
    },
    reply: async (text: string, choices?: PromptChoice[]) => {
      replies.push({ text: plainSetupText(text), ...(choices && { choices }) });
    },
  };
  return {
    calls,
    connects,
    context,
    online,
    posts,
    replies,
    secrets,
    setup,
    store,
  };
}

test('runner IDs are suggested in order', () => {
  assert.equal(suggestedRunnerId(new Set()), 'runner');
  assert.equal(suggestedRunnerId(new Set(['runner', 'runner-2'])), 'runner-3');
});

test('/setup add runner states the steps and offers both places', async (t) => {
  const f = setupFixture(t);
  f.store.saveRunner({ ...runner('runner'), lastConnectedAt: 5 });
  await f.setup.add('', f.context);
  const [first] = f.replies;
  assert.match(first!.text, /^Steps: 1\. name 2\. where it runs/u);
  // The gh login after pairing is stated before the tools are chosen.
  assert.match(
    first!.text,
    /7\. \(if gh is chosen\) once paired, log gh in or skip/u,
  );
  assert.match(first!.text, /Runner ID: runner-2/u);
  assert.deepEqual(
    first!.choices?.map(({ value }) => value),
    ['runner here --id runner-2', 'runner remote --id runner-2'],
  );
  await f.setup.add('elsewhere', f.context);
  assert.match(f.replies.at(-1)!.text, /^Usage:/u);
  await f.setup.add('remote --id bad/id', f.context);
  assert.match(f.replies.at(-1)!.text, /^Usage:/u);
  await f.setup.add('here --id box --tools svn', f.context);
  assert.match(f.replies.at(-1)!.text, /^Usage:/u);
  await f.setup.add('here --id box --tools none --git nobody', f.context);
  assert.match(f.replies.at(-1)!.text, /^Usage:/u);
});

/** A remote record that stopped mid-pairing, with any fields changed. */
function stuckRunner(
  id: string,
  overrides: Partial<RunnerRecord> = {},
): RunnerRecord {
  return { ...runner(id), createdAt: 1, ...overrides };
}

test('a remote runner without --id takes over the remote record that was paired but never connected', async (t) => {
  const f = setupFixture(t);
  f.store.saveRunner(stuckRunner('runner'));
  await f.setup.add('remote', f.context);
  const reply = f.replies.at(-1)!;
  assert.match(
    reply.text,
    /^This replaces runner, which did not finish pairing; its old token stops working\.\n/u,
  );
  assert.deepEqual(
    reply.choices?.map(({ value }) => value),
    [
      'runner remote --id runner --tools none',
      'runner remote --id runner --tools gh',
      'runner remote --id runner --tools glab',
      'runner remote --id runner --tools gh,glab',
    ],
  );
  // Typed in full, the code goes out for the same ID with the notice.
  await f.setup.add('remote --tools none --git machine', f.context);
  assert.equal(f.calls[0]!.args[0], 'runner');
  assert.match(f.replies.at(-1)!.text, /^This replaces runner/u);
  // The buttons carry the ID, so the next steps add no notice.
  await f.setup.add('remote --id runner --tools none', f.context);
  assert.doesNotMatch(f.replies.at(-1)!.text, /did not finish pairing/u);
});

test('a remote record whose code expired before it was used is reused without mentioning a token', async (t) => {
  const f = setupFixture(t);
  f.store.saveRunner(
    stuckRunner('far', {
      tokenHash: null,
      pairedAt: null,
      pairingDigest: 'digest',
      pairingExpiresAt: Date.now() - 1,
    }),
  );
  await f.setup.add('remote', f.context);
  const reply = f.replies.at(-1)!.text;
  assert.match(reply, /^This reuses far, which did not finish pairing\.\n/u);
  assert.doesNotMatch(reply, /token/u);
});

test('the suggested ID skips connected, pending, local and other-place records', async (t) => {
  const f = setupFixture(t);
  // Connected once, connected now, a code still valid, and local records
  // (unused with an expired code, or paired) are all off limits.
  f.store.saveRunner(stuckRunner('runner', { lastConnectedAt: 5 }));
  f.store.saveRunner(stuckRunner('runner-2'));
  f.online.add('runner-2');
  f.store.saveRunner(
    stuckRunner('runner-3', {
      tokenHash: null,
      pairedAt: null,
      pairingDigest: 'digest',
      pairingExpiresAt: Date.now() + 60_000,
    }),
  );
  f.store.saveRunner(
    stuckRunner('runner-4', {
      local: true,
      tokenHash: null,
      pairedAt: null,
      pairingDigest: 'digest',
      pairingExpiresAt: Date.now() - 1,
    }),
  );
  f.store.saveRunner(stuckRunner('runner-5', { local: true }));
  await f.setup.add('remote', f.context);
  const remote = f.replies.at(-1)!;
  assert.doesNotMatch(remote.text, /did not finish pairing/u);
  assert.equal(
    remote.choices?.[0]?.value,
    'runner remote --id runner-6 --tools none',
  );
  // This host never takes over a remote record.
  const g = setupFixture(t);
  g.store.saveRunner(stuckRunner('runner'));
  await g.setup.add('here', g.context);
  assert.doesNotMatch(g.replies.at(-1)!.text, /did not finish pairing/u);
  assert.equal(
    g.replies.at(-1)!.choices?.[0]?.value,
    'runner here --id runner-2 --tools none',
  );
  // Without a place the remote button leaves the ID to the next step.
  await g.setup.add('', g.context);
  assert.deepEqual(
    g.replies.at(-1)!.choices?.map(({ value }) => value),
    ['runner here --id runner-2', 'runner remote'],
  );
  // An explicit --id is taken as it is, even for a connected runner.
  f.online.add('runner');
  await f.setup.add('remote --id runner --tools none --git machine', f.context);
  assert.equal(f.calls.at(-1)!.args[0], 'runner');
  assert.doesNotMatch(f.replies.at(-1)!.text, /did not finish pairing/u);
});

test('the gh login step, question and skip answer exist in both locales', () => {
  const zh = systemMessages('zh-TW').runners;
  assert.match(zh.plan, /7\.（若選 gh）配對完成後可選擇登入 gh，可跳過/u);
  assert.match(plainSetupText(zh.tools), /\/setup login <runner> gh/u);
  assert.match(
    plainSetupText(zh.tools),
    /；glab 的登入資訊放在 runner\.share 或 runner\.env。$/u,
  );
  assert.match(
    plainSetupText(zh.connected('box', 'podman', 'claude ok', 2, 'key')),
    /執行器上登入 gh（\/setup login box gh）/u,
  );
  assert.equal(
    plainSetupText(zh.gh.offer('box')),
    '執行器 box 有 gh 但尚未登入，要現在登入嗎？交付模式 pr 需要它才能開 pull request。',
  );
  assert.deepEqual([zh.gh.loginButton, zh.gh.skipButton], ['登入', '跳過']);
  assert.equal(
    plainSetupText(zh.gh.offerSkipped('box')),
    '已跳過。之後可用 /setup login box gh 讓執行器 box 登入 gh。',
  );
  assert.match(
    plainSetupText(zh.gh.cancelled('box')),
    /^已依你的 \/setup login box gh cancel 取消執行器 box 的 gh 登入。/u,
  );
});

test('the takeover notices exist in both locales', () => {
  const en = systemMessages('en').runners;
  const zh = systemMessages('zh-TW').runners;
  assert.match(plainSetupText(en.replacesStuck('runner')), /old token/u);
  assert.equal(
    plainSetupText(zh.replacesStuck('runner')),
    '將取代尚未完成配對的 runner，它的舊 token 會失效。',
  );
  assert.equal(
    plainSetupText(zh.reusesStuck('runner')),
    '將沿用尚未完成配對的 runner。',
  );
});

test('/setup add runner asks for the runner’s git identity on both paths', async (t) => {
  const f = setupFixture(t);
  await f.setup.add('here --id box --tools gh', f.context);
  const here = f.replies.at(-1)!;
  assert.match(here.text, /Which git identity should the runner commit with/u);
  assert.match(
    here.text,
    /This host’s global git identity is Host Person <host@example\.com>/u,
  );
  assert.match(
    here.text,
    /\/setup add runner here --id box --tools gh --git <name> <email>/u,
  );
  assert.deepEqual(here.choices, [
    {
      value: 'runner here --id box --tools gh --git machine',
      label: 'Host Person <host@example.com>',
    },
  ]);
  await f.setup.add('remote --id far --tools none', f.context);
  const remote = f.replies.at(-1)!;
  assert.match(remote.text, /reads there/u);
  assert.deepEqual(remote.choices, [
    {
      value: 'runner remote --id far --tools none --git machine',
      label: 'the machine’s git identity',
    },
  ]);
  // Nothing is paired before the identity is chosen.
  assert.equal(f.calls.length, 0);
  // Without a global identity on this host, only a typed one works.
  const bare = setupFixture(t, { hostGit: null });
  await bare.setup.add('here --id box --tools gh', bare.context);
  assert.match(bare.replies[0]!.text, /no global git identity/u);
  assert.deepEqual(bare.replies[0]!.choices, []);
});

test('the chosen git identity reaches runner connect on both paths', async (t) => {
  const f = setupFixture(t);
  await f.setup.add(
    'here --id box --tools none --git Example Bot <bot@example.com>',
    f.context,
  );
  for (let i = 0; i < 50 && !f.connects.length; i++)
    await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(f.connects[0]!.slice(-4), [
    '--git-name',
    'Example Bot',
    '--git-email',
    'bot@example.com',
  ]);
  const remote = setupFixture(t);
  await remote.setup.add(
    "remote --id far --git O'Neil Bot <o@example.com> --tools gh",
    remote.context,
  );
  assert.match(
    remote.secrets[0]!,
    /--runner-tools gh --runner-git-name 'O'\\''Neil Bot' --runner-git-email 'o@example\.com'/u,
  );
  assert.match(
    remote.secrets[0]!,
    /--tools gh --git-name 'O'\\''Neil Bot' --git-email 'o@example\.com'/u,
  );
});

test('/setup add runner asks which of gh and glab the image gets', async (t) => {
  const f = setupFixture(t);
  await f.setup.add('here --id box', f.context);
  const [asked] = f.replies;
  assert.match(asked!.text, /GitHub CLI \(gh\) and GitLab CLI \(glab\)/u);
  // The gh login is the DM question after pairing, not runner.share.
  assert.match(
    plainSetupText(asked!.text),
    /whether to log gh in now; later it is \/setup login <runner> gh\. A glab login goes in runner\.share or runner\.env\./u,
  );
  assert.deepEqual(
    asked!.choices?.map(({ value }) => value),
    [
      'runner here --id box --tools none',
      'runner here --id box --tools gh',
      'runner here --id box --tools glab',
      'runner here --id box --tools gh,glab',
    ],
  );
  assert.equal(f.calls.length, 0);
});

test('a remote runner needs ingress and gets its code in the owner DM', async (t) => {
  const offline = setupFixture(t, { ready: false });
  await offline.setup.add('remote', offline.context);
  assert.match(offline.replies[0]!.text, /public webhook endpoint/u);
  assert.equal(offline.calls.length, 0);
  const f = setupFixture(t);
  await f.setup.add('remote --id box --tools glab,gh --git machine', f.context);
  assert.deepEqual(f.calls[0]!.args[1], {
    actor: f.context.actor,
    local: false,
    setupChat: chat,
  });
  assert.match(
    f.secrets[0]!,
    /install\.sh \| sh -s -- --runner https:\/\/hooks\.example\.com\/runner abcdefghijklmnop --runner-tools gh,glab/u,
  );
  assert.match(
    f.secrets[0]!,
    /tsugimori runner connect https:\/\/hooks\.example\.com\/runner abcdefghijklmnop --tools gh,glab$/u,
  );
  assert.match(
    f.replies[0]!.text,
    /pairing code for runner box is in your DM/u,
  );
  const blocked = setupFixture(t, { dm: false });
  await blocked.setup.add(
    'remote --id box --tools none --git machine',
    blocked.context,
  );
  assert.match(blocked.replies[0]!.text, /couldn’t deliver/u);
});

test('"this host" runs the connect step on the gateway host and reports a failure', async (t) => {
  const f = setupFixture(t, {
    connect: { code: 1, output: 'Git identity is missing' },
  });
  await f.setup.add('here --id local --tools none --git machine', f.context);
  assert.deepEqual(f.calls[0]!.args[1], {
    actor: f.context.actor,
    local: true,
    setupChat: chat,
  });
  assert.match(f.replies[0]!.text, /Setting up runner local on this host/u);
  for (let i = 0; i < 50 && !f.posts.length; i++)
    await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(f.connects[0], [
    'runner',
    'connect',
    'ws://127.0.0.1:8789/runner',
    'abcdefghijklmnop',
    '--local',
    '/srv/tsugimori/ws',
    '--tools',
    'none',
  ]);
  assert.match(
    f.posts[0]!,
    /could not be set up on this host:\nGit identity is missing/u,
  );
});

test('/setup login relays the method and reports a refusal', async (t) => {
  const f = setupFixture(t);
  const said: string[] = [];
  const reply = async (text: string) => {
    said.push(plainSetupText(text));
  };
  await f.setup.login('box', 'token', reply);
  assert.deepEqual(f.calls.at(-1), {
    name: 'startLogin',
    args: ['box', 'token'],
  });
  assert.match(said.at(-1)!, /Asked runner box to start a Claude login/u);
  await f.setup.login('box', 'password', reply);
  assert.match(said.at(-1)!, /^Usage:/u);
  await f.setup.login('gone', '', reply);
  assert.match(
    said.at(-1)!,
    /could not log in to Claude: Runner gone is not connected/u,
  );
});

test('/setup login takes a key or token on the gateway host, goes back to the gateway there, and keeps a remote runner as before', async (t) => {
  const f = setupFixture(t);
  f.store.saveRunner({ ...runner('here'), local: true });
  f.store.saveRunner(runner('box'));
  const said: string[] = [];
  const reply = async (text: string) => {
    said.push(plainSetupText(text));
  };
  // The gateway-host runner takes its own API key or setup token.
  await f.setup.login('here', 'api-key', reply);
  assert.deepEqual(f.calls.at(-1), {
    name: 'startLogin',
    args: ['here', 'api-key'],
  });
  await f.setup.login('here', 'token', reply);
  assert.deepEqual(f.calls.at(-1), {
    name: 'startLogin',
    args: ['here', 'token'],
  });
  // `gateway` drops its own login, so it follows the gateway again.
  await f.setup.login('here', 'gateway', reply);
  assert.deepEqual(f.calls.at(-1), {
    name: 'startLogin',
    args: ['here', 'gateway'],
  });
  assert.match(
    said.at(-1)!,
    /Runner here follows the gateway's Claude login again/u,
  );
  // A browser login there would replace the gateway's login file.
  const before = f.calls.length;
  await f.setup.login('here', '', reply);
  await f.setup.login('here', 'login', reply);
  assert.equal(f.calls.length, before);
  assert.match(said.at(-1)!, /takes no browser login of its own/u);
  // A remote runner logs in as before and has no gateway login to follow.
  await f.setup.login('box', '', reply);
  assert.deepEqual(f.calls.at(-1), {
    name: 'startLogin',
    args: ['box', 'login'],
  });
  await f.setup.login('box', 'gateway', reply);
  assert.deepEqual(f.calls.at(-1), {
    name: 'startLogin',
    args: ['box', 'login'],
  });
  assert.match(said.at(-1)!, /cannot follow the gateway's Claude login/u);
});

test('removal lists unfinished jobs, then revokes and prints the cleanup', async (t) => {
  const f = setupFixture(t);
  assert.throws(
    () => f.setup.removal('box', 'en'),
    (error: Error) =>
      /There is no runner box/u.test(plainSetupText(error.message)),
  );
  f.store.saveRunner(runner('box'));
  const job = newJobRecord({
    ...chat,
    label: 'fix it',
    provider: 'runner',
    runnerId: 'box',
    startedAt: 0,
    status: 'running',
    userId: 'owner',
  });
  f.store.createJob(job, { chat: 10, total: 10 });
  const plan = f.setup.removal('box', 'zh-TW');
  plan.text = plainSetupText(plan.text);
  assert.match(plan.text, /取消 1 個未完成的工作/u);
  assert.match(plan.text, new RegExp(job.id.slice(0, 8), 'u'));
  const raw = await plan.execute('owner', chat.adapterId);
  // Each cleanup command is its own copyable code span in chat.
  assert.match(
    chatSetupText(raw).text,
    /^`systemctl --user disable --now tsugimori-runner`$/mu,
  );
  const done = plainSetupText(raw);
  // A new runner with the same ID starts with the default settings, such as
  // not sharing the gateway host's gh.
  assert.deepEqual(f.calls.slice(-2), [
    { name: 'remove', args: ['box'] },
    { name: 'forgetSettings', args: ['box'] },
  ]);
  assert.match(done, /docker rm -f tsugimori-runner-box/u);
  assert.match(done, /systemctl --user disable --now tsugimori-runner/u);
});

test('pairing codes in runner connect lines are redacted', () => {
  assert.equal(
    redactPairingCodes(
      'run tsugimori runner connect wss://hooks.example.com/runner abcdefghijklmnop now',
    ),
    'run tsugimori runner connect wss://hooks.example.com/runner [redacted] now',
  );
  assert.equal(
    redactPairingCodes(
      'sh -s -- --runner https://hooks.example.com/runner abcdefghijklmnop',
    ),
    'sh -s -- --runner https://hooks.example.com/runner [redacted]',
  );
});

test('install.sh pairs the gateway-host runner without a chat', async (t) => {
  const f = setupFixture(t);
  const installer = { adapterId: 'cli', userId: 'installer' };
  assert.deepEqual(await f.setup.pairHere(installer), {
    id: 'runner',
    url: 'ws://127.0.0.1:8789/runner',
    code: 'abcdefghijklmnop',
  });
  assert.deepEqual(f.calls[0]!.args, [
    'runner',
    { actor: installer, local: true, setupChat: null },
  ]);
  f.store.saveRunner({ ...runner('here'), local: true, pairedAt: 1 });
  f.online.add('here');
  await assert.rejects(
    f.setup.pairHere(installer),
    /Runner here already runs on this host; it is kept\./u,
  );
  const off = setupFixture(t, { listener: false });
  await assert.rejects(
    off.setup.pairHere(installer),
    /webhook listener does not run on this host/u,
  );
});

test('a connected gateway-host runner is kept when runner connect --local runs again', async (t) => {
  const f = setupFixture(t);
  const installer = { adapterId: 'cli', userId: 'installer' };
  f.store.saveRunner({ ...runner('runner'), local: true, pairedAt: 1 });
  f.online.add('runner');
  await assert.rejects(
    f.setup.pairHere(installer),
    /Runner runner already runs on this host; it is kept\./u,
  );
  assert.deepEqual(f.calls, []);
  assert.equal(f.store.getRunner('runner')?.tokenHash, 'hash');
});

test('a gateway-host runner whose setup stopped after pairing is paired again under its ID', async (t) => {
  const f = setupFixture(t);
  const installer = { adapterId: 'cli', userId: 'installer' };
  // The code was spent, then setup stopped before runner.json was written:
  // the record is paired over loopback but nothing connects with its token.
  f.store.saveRunner({ ...runner('remote'), pairedAt: 1 });
  f.online.add('remote');
  f.store.saveRunner({ ...runner('runner-2'), local: true, pairedAt: 1 });
  assert.deepEqual(await f.setup.pairHere(installer), {
    id: 'runner-2',
    url: 'ws://127.0.0.1:8789/runner',
    code: 'abcdefghijklmnop',
  });
  assert.deepEqual(f.calls, [
    {
      name: 'createPairing',
      args: ['runner-2', { actor: installer, local: true, setupChat: null }],
    },
  ]);
  // A remote runner is neither removed nor paired again.
  assert.ok(f.store.getRunner('remote'));
});

test('an escalated job question leads with the proposal for the owner', () => {
  for (const locale of ['en', 'zh-TW'] as const) {
    const text = systemMessages(locale).jobs.question(
      'e8fb063f',
      '#12',
      'The lead asks: A or B?',
      'Pick A or B; I suggest A.',
    );
    assert.ok(
      text.indexOf('Pick A or B; I suggest A.') <
        text.indexOf('The lead asks: A or B?'),
    );
    assert.match(text, /#12/u);
  }
});

test('the runner login source messages exist in en and zh-TW', () => {
  for (const locale of ['en', 'zh-TW'] as const) {
    const m = systemMessages(locale).runners;
    assert.match(m.loginUsage, /\/setup login <runner> gateway/u);
    for (const text of [
      m.loginShared('here'),
      m.loginGatewayRemote('box'),
      m.loginFollowsGateway('here'),
      m.status.claudeAuth('gateway', m.status.claudeKeyType.subscription),
      m.status.claudeAuth('runner', '`sk-ant-api`', 'wrkspc_abc01'),
    ])
      assert.ok(text.length > 0);
  }
  const zh = systemMessages('zh-TW').runners;
  assert.match(
    zh.status.claudeAuth('gateway', zh.status.claudeKeyType.subscription),
    /跟著 gateway.*訂閱/u,
  );
  assert.match(
    zh.status.claudeAuth('runner', 'x', 'wrkspc_abc01'),
    /執行器自己的.*wrkspc_abc01/u,
  );
  assert.match(zh.loginFollowsGateway('here'), /改回跟著 gateway/u);
});
