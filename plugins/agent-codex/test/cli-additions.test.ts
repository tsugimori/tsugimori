import type { AgentCliAdditionsRequest } from '@tsugimori/plugin-sdk';
import type { TestContext } from 'node:test';

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { CodexAgent } from '../src/index.ts';

const thread = '019b0000-0000-7000-8000-000000000001';
const base = 'You are Codex, a coding agent based on GPT-5.';
const permissions =
  '<permissions instructions>\nFilesystem sandboxing: workspace-write.\n</permissions instructions>';
const environment =
  '<environment_context>\n  <cwd>/chat</cwd>\n</environment_context>';
const agentsMd =
  '# AGENTS.md instructions for /chat\n\n<INSTRUCTIONS>\nBe brief.\n</INSTRUCTIONS>';
const gateway =
  '{"source":"message","trust":"owner","content":"hi"}\n<trusted_turn_instructions>\n</trusted_turn_instructions>';
const first = Date.parse('2026-12-09T10:00:00.000Z');
const second = Date.parse('2026-12-09T10:05:00.000Z');

function message(role: string, ...texts: string[]) {
  return {
    type: 'message',
    role,
    content: texts.map((text) => ({ type: 'input_text', text })),
  };
}

/** A rollout in the shape Codex writes, one line per item. */
function rollout(compacted = false) {
  const line = (at: number, type: string, payload: unknown) =>
    JSON.stringify({ timestamp: new Date(at).toISOString(), type, payload });
  return [
    line(first + 1, 'session_meta', {
      id: thread,
      base_instructions: { text: base },
    }),
    line(first + 2, 'response_item', message('developer', permissions)),
    line(first + 3, 'response_item', message('user', agentsMd, environment)),
    line(first + 4, 'response_item', message('user', gateway)),
    line(first + 5, 'response_item', {
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text: 'Hello' }],
    }),
    ...(compacted
      ? [
          line(second + 1, 'compacted', {
            message: 'summary',
            replacement_history: [message('user', 'Summary of the chat')],
          }),
        ]
      : []),
    line(second + 2, 'response_item', message('user', gateway)),
  ].join('\n');
}

async function setup(t: TestContext, compacted?: boolean) {
  const home = await mkdtemp(join(tmpdir(), 'codex-additions-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const day = join(home, 'sessions', '2026', '12', '09');
  await mkdir(day, { recursive: true });
  await writeFile(
    join(day, `rollout-2026-12-09T18-00-00-${thread}.jsonl`),
    rollout(compacted),
  );
  const agent = new CodexAgent({}, 'codex', { codexHome: home });
  const request = (
    startedAt: number,
    endedAt: number,
  ): AgentCliAdditionsRequest => ({
    endedAt,
    instructions: [],
    sessionId: thread,
    startedAt,
    workdir: '/chat',
  });
  return { agent, request };
}

test('reads what Codex added to a turn, without the gateway input', async (t) => {
  const { agent, request } = await setup(t);
  assert.deepEqual(await agent.readCliAdditions(request(first, second)), [
    { location: { kind: 'system-prompt' }, text: base },
    {
      location: { kind: 'message', index: 1, role: 'developer' },
      text: permissions,
    },
    { location: { kind: 'message', index: 2, role: 'user' }, text: agentsMd },
    {
      location: { kind: 'message', index: 2, role: 'user' },
      text: environment,
    },
  ]);
  // The next turn's context still carries them.
  assert.equal(
    (await agent.readCliAdditions(request(second, second + 60_000))).length,
    4,
  );
});

test('a compaction drops the segments it replaced', async (t) => {
  const { agent, request } = await setup(t, true);
  assert.deepEqual(
    await agent.readCliAdditions(request(second, second + 60_000)),
    [{ location: { kind: 'system-prompt' }, text: base }],
  );
});

test('says why it cannot read the turn', async (t) => {
  const { agent, request } = await setup(t);
  await assert.rejects(
    agent.readCliAdditions({ ...request(first, second), sessionId: 'other' }),
    /rollout of thread other was not found/,
  );
  await assert.rejects(
    agent.readCliAdditions(request(second + 60_000, second + 120_000)),
    /no model input in this turn/,
  );
});
