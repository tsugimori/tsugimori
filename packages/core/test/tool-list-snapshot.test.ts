import type { AgentRequest } from '@tsugimori/plugin-sdk';

import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';

import { fixture, inbound } from './fixtures/gateway.ts';

const snapshotPath = new URL(
  './fixtures/tool-list.snapshot.json',
  import.meta.url,
);

/**
 * The tool list and the stable framework guidance an agent sees, as the
 * fixed start of its context. A change to either shows up as a snapshot diff
 * with its size; run with UPDATE_SNAPSHOT=1 to accept it.
 */
test('the tool list and framework guidance match the snapshot', async (t) => {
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
      exec: { kind: ['local-sandbox'], network: { mode: 'strict' } },
      plugins: [
        {
          name: 'fake-exec',
          execBackends: [
            {
              id: 'local-sandbox',
              capabilities: () => ({
                packages: false,
                persistent: false,
                fork: false,
                network: 'proxy',
                remote: false,
              }),
              buildImage: async (spec) => JSON.stringify(spec),
              prepare: async () => ({
                exec: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
                stop: async () => {},
              }),
            },
          ] as never,
        },
      ],
    },
  );
  // Show send.progress and send.image too.
  Object.assign(platform.platform, {
    editMessage: async () => {},
    deleteMessage: async () => {},
    sendImage: async () => ({ messageId: 'image' }),
  });
  platform.platform.capabilities.images = { maxBytes: 1_000_000, maxGroup: 4 };
  await platform.emit(inbound('m1', 'hello'));
  await gateway.idle();
  assert.ok(seen);
  const actual = {
    tools: seen.tools.map(({ name, description, schema, deferred }) => ({
      name,
      ...(deferred && { deferred: deferred.summary }),
      description,
      schema,
    })),
    guidance: seen.context
      .filter((block) => block.scope === 'stable' && block.source === 'system')
      .map((block) => block.content),
  };
  const text = `${JSON.stringify(actual, null, 2)}\n`;
  if (process.env.UPDATE_SNAPSHOT) writeFileSync(snapshotPath, text);
  const expected = JSON.parse(readFileSync(snapshotPath, 'utf8')) as {
    tools: { name: string; description: string; schema: unknown }[];
    guidance: string[];
  };
  const size = ({ description, schema }: (typeof expected.tools)[number]) =>
    description.length + JSON.stringify(schema).length;
  const total = (snapshot: typeof expected) =>
    snapshot.tools.reduce((sum, tool) => sum + size(tool), 0) +
    snapshot.guidance.join('').length;
  assert.deepEqual(
    actual,
    expected,
    `Tool list and guidance changed: ${total(expected)} → ${total(actual)} chars. Run with UPDATE_SNAPSHOT=1 to accept.`,
  );
});
