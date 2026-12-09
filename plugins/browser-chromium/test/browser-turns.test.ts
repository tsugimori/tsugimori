import type { AgentConnector } from '@tsugimori/plugin-sdk';
import type { TestContext } from 'node:test';

import { splitToolResult, ToolFailure } from '@tsugimori/plugin-sdk';
import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import {
  adapterId,
  fixture,
  inbound,
} from '../../../packages/core/test/fixtures/gateway.ts';
import { TaskBrowserSession } from '../src/browser-session.ts';
import browserChromium from '../src/index.ts';
import { PersistentBrowser } from '../src/persistent-browser.ts';

const url = 'https://example.test/messages';
const anonymous = 'The anonymous browser was used';
const refused = /^Only the owner or an operator with the browser grant/u;

/** A signed-in tab that counts the pages it opens and navigates. */
function fakeProfile(t: TestContext) {
  const lookup = t.mock.method(dns, 'lookup', async () => [
    { address: '1.1.1.1', family: 4 },
  ]);
  syncBuiltinESMExports();
  t.after(() => {
    lookup.mock.restore();
    syncBuiltinESMExports();
  });
  const counts = { navigations: 0, opens: 0 };
  let address = '';
  const bodyText = 'Signed-in inbox '.repeat(20).trimEnd();
  const session = Object.assign(new EventEmitter(), {
    send: async () => ({ frameTree: { frame: { id: 'main' } } }),
  });
  const page = Object.assign(new EventEmitter(), {
    ariaSnapshotJSON: async () => [],
    close: async () => {
      page.emit('close');
    },
    context: () => ({ newCDPSession: async () => session }),
    content: async () => '<p>Inbox</p>',
    evaluate: async (_fn: unknown, arg?: unknown) =>
      arg === undefined
        ? bodyText.length
        : { content: bodyText, scripts: [], title: '', truncated: false },
    frames: () => [],
    goto: async (target: string) => {
      counts.navigations++;
      address = target;
      return {
        status: () => 200,
        text: async () => '<p>Inbox</p>',
        url: () => target,
      };
    },
    isClosed: () => false,
    routeWebSocket: async () => {},
    url: () => address,
    waitForLoadState: async () => {},
  });
  t.mock.method(PersistentBrowser.prototype, 'start', async () => ({
    context: {
      newPage: async () => {
        counts.opens++;
        return page;
      },
    },
    errors: { TimeoutError: class extends Error {} },
  }));
  return counts;
}

/**
 * Record which turn touched the signed-in browser, and stop every anonymous
 * read with a recognizable failure instead of launching Chromium.
 */
function watchBrowsers(t: TestContext, turn: () => string) {
  const signedIn: string[] = [];
  const anonymousReads: string[] = [];
  for (const method of ['registerTask', 'use', 'useCurrent'] as const) {
    const original = PersistentBrowser.prototype[method];
    t.mock.method(
      PersistentBrowser.prototype,
      method,
      function (this: PersistentBrowser, ...args: unknown[]) {
        signedIn.push(`${turn()}:${method}`);
        return (original as (...args: unknown[]) => unknown).apply(this, args);
      },
    );
  }
  t.mock.method(TaskBrowserSession.prototype, 'use', async () => {
    anonymousReads.push(turn());
    throw new ToolFailure(anonymous);
  });
  return { anonymousReads, signedIn };
}

async function turnsFixture(t: TestContext, run: AgentConnector['run']) {
  const f = await fixture(t, run, true, {
    isolatedRuntime: true,
    plugins: [{ ...browserChromium(), checks: () => [] }],
    pluginOptions: {
      'browser-chromium': {
        display: ':99',
        sites: [{ match: 'example.test', profile: 'main' }],
      },
    },
  });
  // carol holds the browser grant; dave is an operator without it.
  await writeFile(
    join(dirname(f.path), 'permissions.json'),
    JSON.stringify({
      grants: [
        { user: `${adapterId}:carol`, system: true, items: ['browser'] },
        { user: `${adapterId}:dave`, system: true, items: ['update'] },
      ],
    }),
  );
  const group = { chatKind: 'group' } as const;
  await f.platform.emit(inbound('allow', '/allowlist add', group));
  let seq = 0;
  const say = async (userId: string, text: string) => {
    await f.platform.emit(
      inbound(`m${seq++}`, text, { ...group, mentionsBot: true, userId }),
    );
    await f.gateway.idle();
  };
  return { ...f, say };
}

async function outcome(run: () => Promise<unknown>) {
  try {
    const { result } = splitToolResult(await run());
    return (result as { identity: string }).identity;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

test('web.browse uses the signed-in profile only in turns of the owner or an operator with the browser grant', async (t) => {
  fakeProfile(t);
  let input = '';
  const browsers = watchBrowsers(t, () => input);
  const identities = new Map<string, string>();
  const { say } = await turnsFixture(t, async function* (request) {
    input = String(request.context.at(-1)?.content);
    const browse = request.tools.find(({ name }) => name === 'web.browse')!;
    identities.set(input, await outcome(() => browse.run({ url, wait: 0 })));
    yield { type: 'text.final', text: 'Read.' };
  });
  await say('owner', 'owner reads');
  await say('carol', 'operator with the browser grant reads');
  await say('dave', 'operator without the browser grant reads');
  await say('erin', 'member reads');
  assert.deepEqual(Object.fromEntries(identities), {
    'owner reads': 'main',
    'operator with the browser grant reads': 'main',
    'operator without the browser grant reads': anonymous,
    'member reads': anonymous,
  });
  assert.deepEqual(browsers.anonymousReads, [
    'operator without the browser grant reads',
    'member reads',
  ]);
  assert.ok(
    browsers.signedIn.every(
      (entry) => entry.startsWith('owner') || entry.startsWith('operator with'),
    ),
    browsers.signedIn.join('\n'),
  );
});

test('a turn without the signed-in browser cannot operate it and is told why', async (t) => {
  fakeProfile(t);
  let input = '';
  watchBrowsers(t, () => input);
  const results = new Map<string, string>();
  const { say } = await turnsFixture(t, async function* (request) {
    input = String(request.context.at(-1)?.content);
    const act = request.tools.find(({ name }) => name === 'web.act')!;
    results.set(
      input,
      await outcome(() => act.run({ action: 'click', ref: 'e1' })),
    );
    yield { type: 'text.final', text: 'Tried.' };
  });
  await say('owner', 'owner clicks');
  await say('carol', 'operator with the browser grant clicks');
  await say('dave', 'operator without the browser grant clicks');
  await say('erin', 'member clicks');
  // These turns pass the check and reach web.act itself, which finds no
  // control to click on the fixture page.
  for (const turn of ['owner clicks', 'operator with the browser grant clicks'])
    assert.match(results.get(turn)!, /control is no longer on the page/u);
  assert.match(
    results.get('operator without the browser grant clicks')!,
    refused,
  );
  assert.match(results.get('member clicks')!, refused);
});

test('a member’s turn never resumes the owner’s parked tab, and its screenshots stay anonymous', async (t) => {
  const counts = fakeProfile(t);
  let input = '';
  const browsers = watchBrowsers(t, () => input);
  const results = new Map<string, unknown>();
  const { say } = await turnsFixture(t, async function* (request) {
    input = String(request.context.at(-1)?.content);
    const browse = request.tools.find(({ name }) => name === 'web.browse')!;
    results.set(
      input,
      await outcome(() =>
        browse.run({
          url,
          wait: 0,
          ...(input.includes('screenshot') && { screenshot: true }),
        }),
      ),
    );
    yield { type: 'text.final', text: 'Done.' };
  });
  await say('owner', 'owner opens');
  assert.deepEqual(counts, { navigations: 1, opens: 1 });
  await say('erin', 'member opens');
  await say('erin', 'member takes a screenshot');
  assert.deepEqual(counts, { navigations: 1, opens: 1 });
  await say('owner', 'owner opens again');
  // The owner's next turn still resumes the tab the member never touched.
  assert.deepEqual(counts, { navigations: 1, opens: 1 });
  assert.equal(results.get('member opens'), anonymous);
  assert.equal(results.get('member takes a screenshot'), anonymous);
  assert.equal(results.get('owner opens again'), 'main');
  assert.deepEqual(
    browsers.signedIn.filter((entry) => entry.startsWith('member')),
    [],
  );
});

test('the media cookie service gives a member’s turn nothing from the signed-in profile', async (t) => {
  fakeProfile(t);
  let input = '';
  const browsers = watchBrowsers(t, () => input);
  const directory = await mkdtemp(join(tmpdir(), 'tsugimori-turn-cookies-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const exported = new Map<string, unknown>();
  const f = await fixture(
    t,
    async function* (request) {
      input = String(request.context.at(-1)?.content);
      await request.tools
        .find(({ name }) => name === 'fixture.cookies')!
        .run({});
      yield { type: 'text.final', text: 'Done.' };
    },
    true,
    {
      isolatedRuntime: true,
      plugins: [
        { ...browserChromium(), checks: () => [] },
        {
          name: 'fixture',
          tools: [
            {
              name: 'fixture.cookies',
              description: 'Export media cookies for a test URL',
              schema: { type: 'object' },
              async run(_args, { getService, signal }) {
                const service = getService?.('browser.mediaCookies');
                exported.set(
                  input,
                  await service?.export(
                    new URL(url),
                    join(directory, input.replaceAll(' ', '-')),
                    signal,
                  ),
                );
                return {};
              },
            },
          ],
        },
      ],
      pluginOptions: {
        'browser-chromium': {
          display: ':99',
          sites: [{ match: 'example.test', profile: 'main' }],
        },
      },
    },
  );
  const group = { chatKind: 'group' } as const;
  await f.platform.emit(inbound('allow', '/allowlist add', group));
  await f.platform.emit(
    inbound('member', 'member exports', {
      ...group,
      mentionsBot: true,
      userId: 'erin',
    }),
  );
  await f.gateway.idle();
  assert.ok(exported.has('member exports'));
  assert.equal(exported.get('member exports'), undefined);
  assert.deepEqual(browsers.signedIn, []);
});

test('a browser grant removed during a turn takes effect on the next call', async (t) => {
  fakeProfile(t);
  let input = '';
  watchBrowsers(t, () => input);
  const results: string[] = [];
  let revoke: () => Promise<void> = async () => {};
  const f = await turnsFixture(t, async function* (request) {
    input = String(request.context.at(-1)?.content);
    const tool = (name: string) =>
      request.tools.find((candidate) => candidate.name === name)!;
    results.push(await outcome(() => tool('web.browse').run({ url, wait: 0 })));
    await revoke();
    results.push(await outcome(() => tool('web.browse').run({ url, wait: 0 })));
    results.push(
      await outcome(() => tool('web.act').run({ action: 'click', ref: 'e1' })),
    );
    yield { type: 'text.final', text: 'Done.' };
  });
  revoke = () =>
    writeFile(
      join(dirname(f.path), 'permissions.json'),
      JSON.stringify({ grants: [] }),
    );
  await f.say('carol', 'operator reads while the grant is removed');
  assert.equal(results[0], 'main');
  assert.equal(results[1], anonymous);
  assert.match(results[2]!, refused);
});
