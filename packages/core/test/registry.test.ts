import type { PlatformFactory, PluginDefinition } from '@tsugimori/plugin-sdk';

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { PluginRegistry } from '../src/registry.ts';

function platformPlugin(
  declarations: Partial<
    Pick<PlatformFactory, 'mentionSyntax' | 'userIdPattern'>
  >,
): PluginDefinition {
  const factory = Object.assign(
    () => assert.fail('The factory does not start in this test'),
    declarations,
  ) as PlatformFactory;
  return { name: 'platform-chat', adapters: { chat: factory } };
}

test('the registry rejects a platform whose mention syntax does not compile', () => {
  for (const mentionSyntax of [
    { linkPrefix: 'chat://u?id=', userId: '(' },
    { linkPrefix: 'chat://u?id=', userId: '\\d+', otherLinks: '[' },
  ])
    assert.throws(
      () => new PluginRegistry([platformPlugin({ mentionSyntax })]),
      /Plugin platform-chat declares an invalid mention syntax for platform chat/,
    );
});

test('the registry rejects a stateful userIdPattern', () => {
  for (const userIdPattern of [/^\d+$/gu, /\d+/uy])
    assert.throws(
      () => new PluginRegistry([platformPlugin({ userIdPattern })]),
      /declares userIdPattern for platform chat with the g or y flag/,
    );
});

test('the registry returns the mention syntax a platform declares', () => {
  const mentionSyntax = { linkPrefix: 'chat://u?id=', userId: '\\d+' };
  const registry = new PluginRegistry([
    platformPlugin({ mentionSyntax, userIdPattern: /^\d+$/u }),
  ]);
  assert.equal(registry.mentionSyntax('chat'), mentionSyntax);
  assert.equal(registry.mentionSyntax('missing'), undefined);
});
