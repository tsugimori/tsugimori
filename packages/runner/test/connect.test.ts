import assert from 'node:assert/strict';
import { test } from 'node:test';

import { chooseGitIdentity } from '../src/index.ts';
import { runnerMessages } from '../src/messages.ts';

const text = runnerMessages('en');
const machine = { name: 'Host Person', email: 'host@example.com' };

function terminal(answers: string[]) {
  const asked: string[] = [];
  return {
    asked,
    prompt: {
      ask: async (question: string) => {
        asked.push(question);
        return answers.shift() ?? '';
      },
      close: () => {},
      interactive: true,
    },
  };
}

test('the git identity from the chat setup step wins over the prompt and the machine', async () => {
  const { asked, prompt } = terminal(['Typed Name', 'typed@example.com']);
  assert.deepEqual(
    await chooseGitIdentity(
      { name: 'Example Bot', email: 'bot@example.com' },
      prompt,
      text,
      machine,
    ),
    { name: 'Example Bot', email: 'bot@example.com' },
  );
  assert.deepEqual(asked, []);
});

test('without flags the answer, else the machine’s global identity, is used', async () => {
  const typed = terminal(['Typed Name', '']);
  assert.deepEqual(
    await chooseGitIdentity(
      { name: '', email: '' },
      typed.prompt,
      text,
      machine,
    ),
    { name: 'Typed Name', email: 'host@example.com' },
  );
  assert.match(typed.asked[0]!, /\[Host Person\]/);
  // No terminal (the gateway's own setup without --git-*): the machine's.
  assert.deepEqual(
    await chooseGitIdentity(
      { name: '', email: '' },
      { ask: async () => '', close: () => {}, interactive: false },
      text,
      machine,
    ),
    machine,
  );
  assert.deepEqual(
    await chooseGitIdentity(
      { name: '', email: '' },
      { ask: async () => '', close: () => {}, interactive: false },
      text,
      { name: '', email: '' },
    ),
    { name: '', email: '' },
  );
});
