import type { Logger } from '@tsugimori/core';
import type { ToolContext } from '@tsugimori/plugin-sdk';
import type { TestContext } from 'node:test';

import { configFilename, parseConfig, updateSettings } from '@tsugimori/config';
import { PluginRegistry } from '@tsugimori/core';
import { ToolFailure } from '@tsugimori/plugin-sdk';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { browserOptions } from '../src/config.ts';
import browserChromium from '../src/index.ts';
import { webRemoveSiteTool } from '../src/web-request-site.ts';

const registry = new PluginRegistry([browserChromium()]);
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
    plugins: { 'browser-chromium': { display: ':99', sites: [parent, child] } },
  });
  const read = () => readFile(path, 'utf8');
  await writeFile(path, original);
  let current = parseConfig(original, registry);
  const reload = t.mock.fn(async () => {
    current = parseConfig(await read(), registry);
    return true;
  });
  const log = t.mock.fn<Logger>();
  const tool = webRemoveSiteTool({
    config: () => browserOptions(current.plugins!['browser-chromium']!),
    hasSystemGrant: () => false,
    isOwner: (principal) => principal.userId === owner.principal.userId,
    log: (row) => log({ ...row, taskId: owner.taskId }),
    reloadConfig: reload,
    updateOptions: (update) =>
      updateSettings(workspace, registry, (config) =>
        update(config.plugins!['browser-chromium']!, []),
      ),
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
  assert.deepEqual(
    browserOptions(
      parseConfig(await f.read(), registry).plugins!['browser-chromium']!,
    ).sites,
    [parent],
  );
  assert.equal(f.reload.mock.callCount(), 1);
  assert.deepEqual(
    browserOptions(f.current().plugins!['browser-chromium']!).sites,
    [parent],
  );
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
