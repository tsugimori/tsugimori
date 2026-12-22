import type { Config } from '@tsugimori/config';

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  applyChanges,
  checkChanges,
  describeChanges,
  settingAllowed,
} from '../src/system-configure.ts';

test('system.configure allows only listed non-security settings', () => {
  for (const path of [
    ['defaultAgent'],
    ['context', 'summary', 'model'],
    ['agents', 'claude', 'model'],
    ['platforms', 'main', 'richMessages'],
    ['update', 'checkMinutes'],
  ])
    assert.ok(settingAllowed(path), path.join('.'));
  for (const path of [
    ['owner', 'telegram'],
    ['ingress', 'provider'],
    ['exec', 'network', 'mode'],
    ['web', 'enabled'],
    ['approvals', 'review'],
    ['plugins', 'browser'],
    ['agents', 'claude', 'options'],
    ['agents', 'claude', 'web'],
    ['platforms', 'main', 'tokenEnv'],
    ['context'],
    ['agents', 'claude', 'model', 'extra'],
  ])
    assert.equal(settingAllowed(path), false, path.join('.'));
});

test('system.configure rejects empty, duplicate and ambiguous changes', () => {
  assert.throws(() => checkChanges({ summary: 'none' }), /at least one/);
  assert.throws(
    () =>
      checkChanges({
        summary: 'twice',
        changes: [
          { path: ['locale'], value: 'en' },
          { path: ['locale'], value: 'zh-TW' },
        ],
      }),
    /Duplicate setting: locale/,
  );
  assert.throws(
    () =>
      checkChanges({
        summary: 'both',
        changes: [{ path: ['locale'], value: 'en', delete: true }],
      }),
    /either value or delete/,
  );
  assert.deepEqual(
    checkChanges({ summary: 'chats', clearChatOverrides: true }),
    [],
  );
});

test('system.configure applies and describes changes by instance id', () => {
  const config = {
    agents: [
      { id: 'codex', kind: 'codex', model: 'old' },
      { id: 'claude', kind: 'claude', thinking: 'high' },
    ],
    defaultAgent: 'codex',
  } as unknown as Config;
  const request = {
    summary: 'Switch to Claude',
    changes: [
      { path: ['defaultAgent'], value: 'claude' },
      { path: ['agents', 'claude', 'thinking'], delete: true as const },
      { path: ['context', 'summary', 'model'], value: 'small' },
    ],
  };
  assert.equal(
    describeChanges(config, request),
    [
      'Switch to Claude',
      'defaultAgent: "codex" → "claude"',
      'agents.claude.thinking: "high" → (unset)',
      'context.summary.model: (unset) → "small"',
    ].join('\n'),
  );
  applyChanges(config, request.changes);
  assert.equal(config.defaultAgent, 'claude');
  assert.equal('thinking' in config.agents[1]!, false);
  assert.equal(config.context.summary?.model, 'small');
  assert.throws(
    () =>
      applyChanges(config, [
        { path: ['agents', 'missing', 'model'], value: 'x' },
      ]),
    /Unknown agents instance: missing/,
  );
});

test('system.configure can turn reply review on, change its keys and turn it off', () => {
  for (const path of [
    ['replyReview'],
    ['replyReview', 'agent'],
    ['replyReview', 'model'],
    ['replyReview', 'ticket'],
    ['replyReview', 'weeklyBudgetUsd'],
  ])
    assert.ok(settingAllowed(path), path.join('.'));
  assert.equal(settingAllowed(['replyReview', 'other']), false);
  const config = { agents: [] } as unknown as Config;
  const on = {
    summary: 'Turn on reply review',
    changes: [
      {
        path: ['replyReview'],
        value: { model: 'claude-opus-5-5', ticket: 149, weeklyBudgetUsd: 65 },
      },
    ],
  };
  assert.deepEqual(checkChanges(on), on.changes);
  assert.equal(
    describeChanges(config, on),
    'Turn on reply review\nreplyReview: (unset) → {"model":"claude-opus-5-5","ticket":149,"weeklyBudgetUsd":65}',
  );
  applyChanges(config, on.changes);
  applyChanges(config, [
    { path: ['replyReview', 'weeklyBudgetUsd'], value: 40 },
    { path: ['replyReview', 'ticket'], delete: true },
  ]);
  assert.deepEqual(config.replyReview, {
    model: 'claude-opus-5-5',
    weeklyBudgetUsd: 40,
  });
  applyChanges(config, [{ path: ['replyReview'], delete: true }]);
  assert.equal('replyReview' in config, false);
});

test('system.configure sets the Claude CLI version on the plugin, not on Claude agents', () => {
  assert.ok(settingAllowed(['plugins', 'agent-claude-sdk', 'cliVersion']));
  assert.equal(settingAllowed(['plugins', 'agent-claude-sdk']), false);
  const config = {
    agents: [
      { id: 'claude', kind: 'claude-sdk' },
      { id: 'codex', kind: 'codex', version: '0.50.0' },
    ],
  } as unknown as Config;
  applyChanges(config, [
    { path: ['plugins', 'agent-claude-sdk', 'cliVersion'], value: '2.1.352' },
  ]);
  assert.deepEqual(config.plugins, {
    'agent-claude-sdk': { cliVersion: '2.1.352' },
  });
  assert.throws(
    () =>
      applyChanges(config, [
        { path: ['agents', 'claude', 'version'], value: '2.1.352' },
      ]),
    /plugins\.agent-claude-sdk\.cliVersion/,
  );
  // Codex keeps pinning its CLI with the agent's version.
  applyChanges(config, [
    { path: ['agents', 'codex', 'version'], value: '0.51.0' },
  ]);
  assert.equal((config.agents as { version?: string }[])[1]?.version, '0.51.0');
});

test('the configuration takes cliVersion on the plugin and refuses it on Claude agents', async () => {
  const { parseConfig } = await import('@tsugimori/config');
  const plugin = (
    await import('../../../plugins/agent-claude-sdk/src/index.ts')
  ).default;
  const kinds = {
    agentKinds: new Set(['claude-sdk', 'codex']),
    platformKinds: new Set<string>(),
    pluginConfigSchemas: new Map([[plugin.name, plugin.configSchema ?? true]]),
  };
  const parse = (value: object) => parseConfig(JSON.stringify(value), kinds);
  for (const cliVersion of ['latest', '2.1.352'])
    assert.equal(
      parse({ plugins: { 'agent-claude-sdk': { cliVersion } } }).plugins?.[
        'agent-claude-sdk'
      ]?.cliVersion,
      cliVersion,
    );
  assert.throws(() =>
    parse({ plugins: { 'agent-claude-sdk': { cliVersion: 'next' } } }),
  );
  assert.throws(() =>
    parse({
      agents: [{ id: 'claude', kind: 'claude-sdk', version: '2.1.352' }],
    }),
  );
  // Codex still pins its CLI with the agent's version.
  assert.equal(
    parse({ agents: [{ id: 'codex', kind: 'codex', version: '0.50.0' }] })
      .agents[0]?.version,
    '0.50.0',
  );
});
