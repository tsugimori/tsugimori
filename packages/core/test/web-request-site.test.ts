import type { ToolContext } from '@tsugimori/plugin-sdk';
import type { TestContext } from 'node:test';

import { configFilename, noPluginKinds, parseConfig } from '@tsugimori/config';
import { ToolFailure } from '@tsugimori/plugin-sdk';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import type { Logger } from '../src/hooks.ts';

import { webRemoveSiteTool } from '../src/web-request-site.ts';

const owner: ToolContext = {
  chat: { adapterId: 'fake', chatId: 'chat' },
  principal: { adapterId: 'fake', userId: 'owner' },
  signal: new AbortController().signal,
  taskId: 'task-one',
};
const parent = { match: 'example.com', profile: 'main', concurrent: true };
const child = { ...parent, match: 'reports.example.com' };

async function fixture(t: TestContext) {
  const workspace = await mkdtemp(join(tmpdir(), 'tsm-remove-site-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const path = join(workspace, configFilename);
  const original = JSON.stringify({
    browser: { display: ':99', sites: [parent, child] },
  });
  const read = () => readFile(path, 'utf8');
  await writeFile(path, original);
  let current = parseConfig(original, noPluginKinds);
  const reload = t.mock.fn(async () => {
    current = parseConfig(await read(), noPluginKinds);
    return true;
  });
  const log = t.mock.fn<Logger>();
  const tool = webRemoveSiteTool({
    config: () => current,
    isOwner: (principal) => principal.userId === owner.principal.userId,
    kinds: noPluginKinds,
    log,
    reload,
    workspace,
  });
  return { current: () => current, log, original, read, reload, tool };
}

test('web.remove_site removes the exact hostname and reloads without approval', async (t) => {
  const f = await fixture(t);
  assert.equal(f.tool.permission, undefined);
  assert.deepEqual(
    await f.tool.run({ match: child.match.toUpperCase() }, owner),
    {
      status: 'removed',
      match: child.match,
    },
  );
  assert.deepEqual(parseConfig(await f.read(), noPluginKinds).browser?.sites, [
    parent,
  ]);
  assert.equal(f.reload.mock.callCount(), 1);
  assert.deepEqual(f.current().browser?.sites, [parent]);
  assert.deepEqual(
    f.log.mock.calls.map(({ arguments: args }) => args[0]),
    [
      {
        level: 'info',
        event: 'browser.site_removed',
        match: child.match,
        taskId: owner.taskId,
        userId: owner.principal.userId,
      },
    ],
  );
});

test('web.remove_site returns not_found when only a parent domain is configured', async (t) => {
  const f = await fixture(t);
  const match = 'unknown.example.com';
  assert.deepEqual(await f.tool.run({ match }, owner), {
    status: 'not_found',
    match,
  });
  assert.equal(await f.read(), f.original);
  assert.equal(f.reload.mock.callCount(), 0);
  assert.equal(f.log.mock.callCount(), 0);
});

test('web.remove_site requires the task requester to be the owner', async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    f.tool.run(
      { match: child.match },
      {
        ...owner,
        principal: { ...owner.principal, userId: 'member' },
      },
    ),
    (error) =>
      error instanceof ToolFailure &&
      error.message === 'Only the owner can remove a browser site',
  );
  assert.equal(await f.read(), f.original);
  assert.equal(f.reload.mock.callCount(), 0);
});

test('web.remove_site rejects invalid hostnames', async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    f.tool.run({ match: 'https://example.com' }, owner),
    /Expected a public DNS hostname/u,
  );
  assert.equal(await f.read(), f.original);
  assert.equal(f.reload.mock.callCount(), 0);
});
