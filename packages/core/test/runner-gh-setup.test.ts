import type { TestContext } from 'node:test';

import assert from 'node:assert/strict';
import { type AddressInfo, createServer } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { WebSocket } from 'ws';

import type { GatewayMessage, RunnerTool } from '../src/runner-protocol.ts';

import { runnerProtocol } from '../src/runner-protocol.ts';
import { hashRunnerSecret } from '../src/runners.ts';
import { chat, fixture, inbound, until } from './fixtures/gateway.ts';

const userCode = 'WXYZ-9876';

async function freePort() {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/**
 * A gateway with runner `box` registered by `/setup add runner` in `chat`
 * and never connected, and a fake runner that connects to it.
 */
async function setupFixture(t: TestContext, connectedBefore = false) {
  const port = await freePort();
  const f = await fixture(
    t,
    async function* () {
      yield { type: 'text.final', text: 'Done' };
    },
    true,
    {
      durable: true,
      ingress: { webhookListen: `127.0.0.1:${port}` },
      beforeStart(store) {
        store.saveRunner({
          id: 'box',
          tokenHash: hashRunnerSecret('token-box'),
          pairingDigest: null,
          pairingExpiresAt: null,
          local: false,
          createdByAdapterId: chat.adapterId,
          createdByUserId: 'owner',
          setupChat: chat,
          createdAt: Date.now(),
          pairedAt: Date.now(),
          lastConnectedAt: connectedBefore ? Date.now() - 60_000 : null,
          lastSeenAt: null,
          sha: null,
          protocol: null,
          capabilities: null,
        });
      },
    },
  );
  // The owner's DM, where the gateway sends private messages.
  await f.platform.emit(
    inbound('dm', 'hello', { chatId: 'owner', chatKind: 'dm' }),
  );
  await f.gateway.idle();
  const sockets: WebSocket[] = [];
  t.after(() => {
    for (const socket of sockets) socket.terminate();
  });
  const received: GatewayMessage[] = [];
  let socket: WebSocket | undefined;
  /** Connects runner `box` for the first time with these tools. */
  const connect = async (tools: RunnerTool[], loggedInTools: RunnerTool[]) => {
    // The gateway registers the runner routes shortly after it starts.
    for (let attempt = 0; ; attempt++) {
      const candidate = new WebSocket(`ws://127.0.0.1:${port}/runner`, {
        headers: { authorization: 'Bearer token-box' },
      });
      const opened = await new Promise<boolean>((resolve) => {
        candidate.once('open', () => resolve(true));
        candidate.once('error', () => resolve(false));
        candidate.once('unexpected-response', () => resolve(false));
      });
      if (opened) {
        socket = candidate;
        break;
      }
      candidate.terminate();
      assert.ok(attempt < 200, 'runner box could not connect');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    sockets.push(socket);
    socket.on('message', (data) =>
      received.push(JSON.parse(String(data)) as GatewayMessage),
    );
    socket.send(
      JSON.stringify({
        type: 'hello',
        protocol: runnerProtocol,
        sha: 'sha-1',
        version: '0.0.0',
        capabilities: {
          agents: [{ kind: 'claude', login: 'ok' }],
          arch: 'x64',
          backend: 'podman',
          backendErrors: [],
          git: { email: 'bot@example.com', name: 'Bot' },
          hostname: 'box',
          maxJobs: 2,
          os: 'linux',
          proxy: { https: false },
          sshPublicKey: 'ssh-ed25519 AAAA tsugimori-runner-box',
          tools,
          loggedInTools,
        },
        jobs: [],
      }),
    );
    await until(t, () => received.some(({ type }) => type === 'welcome'));
  };
  const send = (message: object) => socket!.send(JSON.stringify(message));
  const plain = (text?: string) => (text ?? '').replace(/\\(.)/gu, '$1');
  const sentIndex = (pattern: RegExp) =>
    f.platform.sent.findIndex(({ text }) => pattern.test(plain(text)));
  /** A button's answer, which replaces the buttons of its message. */
  const answered = (pattern: RegExp) =>
    f.platform.feedback.some(({ decisionText }) =>
      pattern.test(decisionText ?? ''),
    );
  const press = async (index: number, label: string) => {
    const message = f.platform.sent[index]!;
    const button = message.buttons!.find((entry) => entry.label === label)!;
    await f.platform.emit({
      type: 'callback',
      chatId: message.chatId,
      userId: 'owner',
      callbackId: button.id,
      messageId: message.messageId,
      queryId: `press-${label}`,
    });
  };
  return { ...f, answered, connect, plain, press, received, send, sentIndex };
}

const connectedText = /^Runner `box` connected: podman/u;
const offerText =
  /^Runner `box` has `gh` but is not logged in to it\. Log in now\?/u;

test('after the first pairing the owner is asked in the DM to log gh in; log in runs the device flow and keeps the code out of every record', async (t) => {
  const f = await setupFixture(t);
  await f.connect(['gh'], []);
  await until(t, () => f.sentIndex(offerText) >= 0);
  const connected = f.sentIndex(connectedText);
  const offer = f.sentIndex(offerText);
  // The question follows the connected notice of the setup chat, in the DM.
  assert.ok(connected >= 0 && connected < offer);
  assert.equal(f.platform.sent[connected]!.chatId, chat.chatId);
  assert.notEqual(f.platform.sent[offer]!.chatId, chat.chatId);
  assert.deepEqual(
    f.platform.sent[offer]!.buttons?.map(({ label }) => label),
    ['Log in', 'Skip'],
  );
  // The connected notice points at the gh login instead of runner.share.
  assert.match(
    f.plain(f.platform.sent[connected]!.text),
    /needs `gh` logged in on the runner \(`\/setup login box gh`\)/u,
  );

  // The press waits for the runner's answer to login.start.
  const pressed = f.press(offer, 'Log in');
  await until(t, () =>
    f.received.some(
      (message) => message.type === 'login.start' && message.tool === 'gh',
    ),
  );
  const start = f.received.find(
    (message) => message.type === 'login.start',
  ) as Extract<GatewayMessage, { type: 'login.start' }>;
  assert.equal(start.method, 'login');
  f.send({ type: 'done', requestId: start.requestId });
  await pressed;
  assert.ok(f.answered(/^Asked runner box to start a gh login\./u));
  f.send({
    type: 'login.prompt',
    tool: 'gh',
    loginId: 'gh-1',
    needsCode: false,
    url: 'https://github.com/login/device',
    userCode,
    expiresAt: Date.now() + 15 * 60_000,
  });
  await until(t, () => f.sentIndex(/Enter the code/u) >= 0);
  const prompt = f.platform.sent[f.sentIndex(/Enter the code/u)]!;
  assert.match(
    f.plain(prompt.text),
    new RegExp(
      String.raw`Open https://github\.com/login/device\n2\. Enter the code .${userCode}.`,
      'u',
    ),
  );
  f.send({ type: 'login.result', tool: 'gh', loginId: 'gh-1', ok: true });
  f.send({ type: 'tools', loggedInTools: ['gh'] });
  await until(
    t,
    () => f.sentIndex(/^Runner `box` is logged in to `gh`\.$/u) >= 0,
  );
  await f.gateway.idle();
  await f.trace.flush();

  // The one-time code reaches no stored row: messages, notices, traces, jobs.
  const db = new DatabaseSync(f.dbPath, { readOnly: true });
  t.after(() => db.close());
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all() as { name: string }[];
  assert.ok(tables.some(({ name }) => name === 'messages'));
  assert.ok(tables.some(({ name }) => name === 'trace_spans'));
  // Traces are stored: the question after pairing left one.
  assert.match(
    JSON.stringify(db.prepare('SELECT name FROM trace_spans').all()),
    /runner\.gh_login_offer/u,
  );
  for (const { name } of tables) {
    const rows = db.prepare(`SELECT * FROM "${name}"`).all();
    assert.doesNotMatch(
      JSON.stringify(rows, (_key, value: unknown) =>
        value instanceof Uint8Array
          ? Buffer.from(value).toString('utf8')
          : value,
      ),
      new RegExp(userCode, 'u'),
      `table ${name}`,
    );
  }
  assert.doesNotMatch(JSON.stringify(f.logs), new RegExp(userCode, 'u'));
});

test('skip answers with the later command and starts no login; the command still works after it', async (t) => {
  const f = await setupFixture(t);
  await f.connect(['gh'], []);
  await until(t, () => f.sentIndex(offerText) >= 0);
  await f.press(f.sentIndex(offerText), 'Skip');
  await until(t, () => f.answered(/^Skipped\./u));
  assert.ok(
    f.answered(
      /^Skipped\. Log runner box in to gh later with \/setup login box gh\.$/u,
    ),
  );
  assert.ok(!f.received.some(({ type }) => type === 'login.start'));
  void f.platform.emit(inbound('later', '/setup login box gh'));
  await until(t, () =>
    f.received.some(
      (message) => message.type === 'login.start' && message.tool === 'gh',
    ),
  );
  const start = f.received.find(({ type }) => type === 'login.start') as {
    requestId: string;
  };
  f.send({ type: 'done', requestId: start.requestId });
  await until(
    t,
    () => f.sentIndex(/^Asked runner `box` to start a `gh` login\./u) >= 0,
  );
});

for (const [name, tools, loggedInTools, connectedBefore] of [
  ['without gh', [], [], false],
  ['with gh logged in by GH_TOKEN in runner.env', ['gh'], ['gh'], false],
  ['that connected before, with gh not logged in', ['gh'], [], true],
] as const)
  test(`no gh login question for a runner ${name}`, async (t) => {
    const f = await setupFixture(t, connectedBefore);
    await f.connect([...tools], [...loggedInTools]);
    if (!connectedBefore) await until(t, () => f.sentIndex(connectedText) >= 0);
    await f.gateway.idle();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(f.sentIndex(offerText), -1);
    assert.ok(!f.received.some(({ type }) => type === 'login.start'));
  });
