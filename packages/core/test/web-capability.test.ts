import { parseConfig } from '@tsugimori/config';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { resolveAgentWeb } from '../src/agent-web.ts';

const agents = [
  { id: 'codex', kind: 'codex' },
  { id: 'claude', kind: 'claude-sdk' },
];
const kinds = {
  agentKinds: new Set(agents.map(({ kind }) => kind)),
  platformKinds: new Set<string>(),
};

test('web config validates partial per-agent overrides and defaults', () => {
  const agent = { id: 'codex', capabilities: { webSearch: 'native' as const } };
  const parse = (config: object) =>
    parseConfig(JSON.stringify({ agents, ...config }), kinds);
  assert.deepEqual(resolveAgentWeb(parse({}), agent, false), {
    search: true,
    fetch: true,
  });
  const config = parse({
    agentWeb: { search: false, fetch: false },
    agents: [{ ...agents[0], web: { search: true } }, agents[1]],
  });
  assert.deepEqual(resolveAgentWeb(config, agent, false), {
    search: true,
    fetch: false,
  });
  assert.deepEqual(resolveAgentWeb(config, agent, true), {
    search: false,
    fetch: false,
  });
  assert.deepEqual(resolveAgentWeb(parse({}), { id: 'other' }, false), {
    search: false,
    fetch: true,
  });
  assert.throws(
    () => parse({ agentWeb: { search: 'true' } }),
    /agentWeb\/search/,
  );
  assert.throws(
    () => parse({ agents: [{ ...agents[0], web: { fetch: 1 } }] }),
    /agents\/0\/web\/fetch/,
  );
});
