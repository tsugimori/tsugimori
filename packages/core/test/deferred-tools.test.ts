import type { AgentRequest } from '@tsugimori/plugin-sdk';

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { fixture, inbound } from './fixtures/gateway.ts';

/** Tools most turns use, counted over chat, job-wake, ticket and schedule turns. */
const resident = new Set([
  'exec.request',
  'exec.run',
  'guide.read',
  'history.read',
  'history.search',
  'job.cancel',
  'job.diff',
  'job.get',
  'job.list',
  'job.reply',
  'job.start',
  'memory.edit',
  'memory.save',
  'project.list',
  'send.progress',
  'system.check_update',
  'ticket.artifact',
  'ticket.ask',
  'ticket.attach_messages',
  'ticket.decide',
  'ticket.delivery',
  'ticket.get',
  'ticket.list',
  'ticket.open',
  'ticket.plan',
  'ticket.status',
  'web.browse',
  'web.download',
  'web.fetch',
  'web.media',
]);

test('rarely used gateway tools are deferred with a summary of when to use them and how people ask', async (t) => {
  let seen: AgentRequest | undefined;
  const { gateway, platform } = await fixture(
    t,
    async function* (request) {
      seen ??= request;
      yield { type: 'text.final', text: 'ok' };
    },
    true,
    {
      downloadAttachment: async () => ({
        bytes: Buffer.from('x'),
        mime: 'text/plain',
      }),
    },
  );
  await platform.emit(inbound('m1', 'hello'));
  await gateway.idle();
  assert.ok(seen);
  const tools = seen.tools.filter(({ name }) => name !== 'scoped_tool');
  const deferred = tools.filter(({ deferred }) => deferred);
  for (const { name, deferred } of tools) {
    if (resident.has(name)) {
      assert.equal(deferred, undefined, name);
      continue;
    }
    assert.ok(deferred, `${name} should be deferred`);
    // One line with common ways people ask for it.
    assert.doesNotMatch(deferred.summary, /\n/, name);
    assert.match(deferred.summary, /\(e\.g\. ".+"/, name);
    assert.ok(deferred.summary.length <= 220, name);
  }
  for (const name of ['schedule.create', 'history.read_chat', 'send.message'])
    assert.ok(
      deferred.some((tool) => tool.name === name),
      name,
    );
});
