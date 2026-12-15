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
