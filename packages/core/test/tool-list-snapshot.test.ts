import type { AgentRequest } from '@tsugimori/plugin-sdk';

import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { test, type TestContext } from 'node:test';

import { fixture, inbound } from './fixtures/gateway.ts';

const snapshotPath = new URL(
  './fixtures/tool-list.snapshot.json',
  import.meta.url,
);

/** The tools and stable framework guidance of a first turn. */
async function fixedStart(t: TestContext) {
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
              buildImage: async (spec: unknown) => JSON.stringify(spec),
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
  return {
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
}

/**
 * The tool list and the stable framework guidance an agent sees, as the
 * fixed start of its context. A change to either shows up as a snapshot diff
 * with its size; run with UPDATE_SNAPSHOT=1 to accept it.
 */
test('the tool list and framework guidance match the snapshot', async (t) => {
  const actual = await fixedStart(t);
  const text = `${JSON.stringify(actual, null, 2)}\n`;
  if (process.env.UPDATE_SNAPSHOT) writeFileSync(snapshotPath, text);
  const expected = JSON.parse(readFileSync(snapshotPath, 'utf8')) as {
    guidance: string[];
    tools: { description: string; name: string; schema: unknown }[];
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

test('each shared rule is written once across the tools and the guidance', async (t) => {
  const all = JSON.stringify(await fixedStart(t));
  for (const rule of [
    // Schedule replies, in the guidance.
    'Confirm completed schedule changes in one sentence',
    // Schedule triggers, in schedule.create.
    'At, from, and until are Unix milliseconds.',
    // Replies after send tools, in the guidance.
    'Add text after using a send tool only if it adds something',
    'NO_REPLY: <short reason>',
    'Text before tool calls is only a temporary status',
    'Put a short question or explanation about the images',
    // Global memory, in the guidance.
    'verified owner’s own statements or corrections, in the source message itself',
    // Rule-writing checks, in rules.write.
    'find the existing passage that covers this kind of case',
    // Deciding for the owner, in the ticket guidance.
    'owner’s decider',
    // Delivery modes, in job.start.
    'push the branch and open a GitHub pull request',
  ])
    assert.equal(all.split(rule).length - 1, 1, rule);
});
