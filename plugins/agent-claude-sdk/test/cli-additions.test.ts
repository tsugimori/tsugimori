import type {
  AgentCliAdditionsRequest,
  ContextBlock,
} from '@tsugimori/plugin-sdk';
import type { TestContext } from 'node:test';

import { renderStableInstructions } from '@tsugimori/plugin-sdk';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { ClaudeAgent } from '../src/index.ts';

const instructions: ContextBlock[] = [
  {
    content: 'Answer in the chat language.',
    source: 'system',
    trust: 'trusted',
  },
];
const gateway = renderStableInstructions(instructions);
const identity =
  'You are a Claude agent, built on Anthropic’s Claude Agent SDK.';
const email =
  "<system-reminder>\nAs you answer the user's questions, you can use the following context:\n# userEmail\nThe user's email address is owner@example.com.\n</system-reminder>";
const environment =
  '# Environment\nYou have been invoked in the following environment.';
const date =
  '<system-reminder>\nThe date is now 2026-12-10.\n</system-reminder>';
const first = Date.parse('2026-12-09T10:00:00.000Z');
const second = Date.parse('2026-12-09T10:05:00.000Z');

/** A session file in the shape Claude CLI 2.1.329 writes. */
function sessionLines(sessionId: string) {
  const blob = (hash: string, role: string, content: unknown) => ({
    type: 'api-request-blob',
    sessionId,
    hash,
    message: { role, content },
  });
  const text = (value: string) => ({ type: 'text', text: value });
  return [
    {
      type: 'user',
      message: { role: 'user', content: '{"source":"message"}' },
    },
    {
      type: 'api-request-shape',
      sessionId,
      shapeHash: 'shape',
      shape: { system: [text(identity), text(gateway)], tools: [] },
    },
    blob('u1', 'user', [
      text(email),
      text('{"source":"message","trust":"owner","content":"hi"}'),
    ]),
    blob('s1', 'system', [text(environment)]),
    {
      type: 'api-request',
      sessionId,
      id: 'r1',
      timestamp: new Date(first + 1_000).toISOString(),
      shapeHash: 'shape',
      keep: 0,
      tail: ['u1', 's1'],
    },
    blob('a1', 'assistant', [text('Hello')]),
    blob('u2', 'user', [text(date), text('{"source":"message"}')]),
    {
      type: 'api-request',
      sessionId,
      id: 'r2',
      base: 'r1',
      timestamp: new Date(second + 1_000).toISOString(),
      shapeHash: 'shape',
      keep: 2,
      tail: ['a1', 'u2'],
    },
  ]
    .map((line) => JSON.stringify(line))
    .join('\n');
}

async function setup(t: TestContext) {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), 'claude-additions-')),
  );
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const workdir = join(root, 'chat');
  await mkdir(workdir);
  const project = join(home, 'projects', workdir.replace(/[^a-zA-Z0-9]/g, '-'));
  await mkdir(project, { recursive: true });
  await writeFile(join(project, 'session.jsonl'), sessionLines('session'));
  const agent = new ClaudeAgent({}, 'claude', null, { home });
  const request = (
    startedAt: number,
    endedAt: number,
  ): AgentCliAdditionsRequest => ({
    endedAt,
    instructions,
    sessionId: 'session',
    startedAt,
    workdir,
  });
  return { agent, home, request, workdir };
}

test('reads what the Claude CLI added to a turn, without the gateway input', async (t) => {
  const { agent, request } = await setup(t);
  assert.deepEqual(await agent.readCliAdditions(request(first, second)), [
    { location: { kind: 'system-prompt' }, text: identity },
    { location: { kind: 'message', index: 1, role: 'user' }, text: email },
    {
      location: { kind: 'message', index: 2, role: 'system' },
      text: environment,
    },
  ]);
});

test('a later turn still lists the segments its context carries', async (t) => {
  const { agent, request } = await setup(t);
  const later = await agent.readCliAdditions(request(second, second + 60_000));
  assert.deepEqual(
    later.map(({ location, text }) => [location, text]),
    [
      [{ kind: 'system-prompt' }, identity],
      [{ kind: 'message', index: 1, role: 'user' }, email],
      [{ kind: 'message', index: 2, role: 'system' }, environment],
      [{ kind: 'message', index: 4, role: 'user' }, date],
    ],
  );
});

test('finds a session file outside the expected project directory', async (t) => {
  const { agent, home, request } = await setup(t);
  const moved = join(home, 'projects', 'shortened-name');
  await mkdir(moved);
  await writeFile(join(moved, 'other.jsonl'), sessionLines('other'));
  const additions = await agent.readCliAdditions({
    ...request(first, second),
    sessionId: 'other',
  });
  assert.equal(additions[1]?.text, email);
});

test('says why it cannot read the turn', async (t) => {
  const { agent, home, request, workdir } = await setup(t);
  await assert.rejects(
    agent.readCliAdditions({ ...request(first, second), sessionId: 'missing' }),
    /missing\.jsonl was not found/,
  );
  await assert.rejects(
    agent.readCliAdditions(request(second + 60_000, second + 120_000)),
    /no API request in this turn/,
  );
  const project = join(home, 'projects', workdir.replace(/[^a-zA-Z0-9]/g, '-'));
  await writeFile(
    join(project, 'plain.jsonl'),
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' } }),
  );
  await assert.rejects(
    agent.readCliAdditions({ ...request(first, second), sessionId: 'plain' }),
    /records no API requests/,
  );
});
