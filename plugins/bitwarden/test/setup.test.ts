import type { SetupContext } from '@tsugimori/plugin-sdk';

import { SetupError } from '@tsugimori/plugin-sdk';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import bitwarden from '../src/index.ts';

const step = bitwarden.setupSteps!.find(({ id }) => id === 'bitwarden')!;

async function runSetup(
  answers: string[],
  { locale, server }: { locale?: 'en' | 'zh-TW'; server?: string } = {},
) {
  const prompts: { secret?: boolean; text: string }[] = [];
  const saved: [string, string][] = [];
  const ctx = {
    entry: { id: 'bitwarden', kind: 'bitwarden', options: { server } },
    locale,
    async prompt(options: { secret?: boolean; text: string }) {
      prompts.push(options);
      return answers.shift()!;
    },
    writeCredential(key: string, value: string) {
      saved.push([key, value]);
    },
  } as unknown as SetupContext;
  const result = Promise.resolve(step.run(ctx));
  return { prompts, result, saved };
}

test('Bitwarden setup asks for the same credentials in the same order and saves them', async () => {
  const { prompts, result, saved } = await runSetup([
    ' user.id ',
    ' secret ',
    ' master pass ',
  ]);
  await result;
  assert.deepEqual(saved, [
    ['client_id', 'user.id'],
    ['client_secret', 'secret'],
    ['password', ' master pass '],
  ]);
  assert.ok(prompts.every(({ secret }) => secret));
  assert.match(prompts[0]!.text, /^Enter the Bitwarden API client_id\. /u);
  assert.equal(prompts[1]!.text, 'Enter the Bitwarden API client_secret.');
  assert.equal(prompts[2]!.text, 'Enter the Bitwarden master password.');
});

test('the client_id prompt links the web vault of the configured server', async () => {
  const us = await runSetup(['a', 'b', 'c']);
  await us.result;
  assert.match(us.prompts[0]!.text, /https:\/\/vault\.bitwarden\.com/u);
  assert.match(us.prompts[0]!.text, /Settings → Security → Keys/u);

  const eu = await runSetup(['a', 'b', 'c'], {
    locale: 'zh-TW',
    server: 'https://vault.bitwarden.eu',
  });
  await eu.result;
  assert.match(eu.prompts[0]!.text, /^請輸入 Bitwarden API 的 client_id。/u);
  assert.match(eu.prompts[0]!.text, /https:\/\/vault\.bitwarden\.eu/u);
  assert.doesNotMatch(eu.prompts[0]!.text, /vault\.bitwarden\.com/u);
});

test('Bitwarden setup still rejects an empty credential', async () => {
  const { result, saved } = await runSetup(['  ']);
  await assert.rejects(result, SetupError);
  assert.deepEqual(saved, []);
});
