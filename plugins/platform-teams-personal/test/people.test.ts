import assert from 'node:assert/strict';
import { test } from 'node:test';

import { teamsPeople } from '../src/people.ts';

function fixture(respond: (body: unknown) => Response) {
  const calls: { body: unknown; headers: Headers; url: string }[] = [];
  const warnings: string[] = [];
  const errors: unknown[] = [];
  const invalidated: string[] = [];
  let clock = 0;
  const people = teamsPeople(
    async (input, init) => {
      const body = JSON.parse(String(init?.body));
      calls.push({
        url: String(input),
        headers: new Headers(init?.headers),
        body,
      });
      return respond(body);
    },
    {
      get: async () =>
        ({
          token: 'skype',
          middleTier: 'https://teams.live.com/api/mt/part/apac-01',
        }) as never,
      getMt: async () => ({ token: 'mt', expiresAt: Infinity }),
      invalidateMt: (token) => invalidated.push(token),
    },
    (event, error) => {
      warnings.push(event);
      errors.push(error);
    },
    () => clock,
  );
  return {
    calls,
    errors,
    invalidated,
    people,
    warnings,
    advance(ms: number) {
      clock += ms;
    },
  };
}

const signal = new AbortController().signal;

test('Teams names prefer mention names over profiles and the sender label', async () => {
  const { calls, people } = fixture(() =>
    Response.json({ value: [{ mri: '8:peer', displayName: 'Profile' }] }),
  );
  people.observe(
    {
      properties: {
        mentions: JSON.stringify([
          { mri: '8:peer', displayName: ' Mentioned\nName ' },
          { mri: '8:self', displayName: 'Own name' },
        ]),
      },
    },
    '8:self',
  );
  assert.equal(await people.name('8:peer', 'Label', signal), 'Mentioned Name');
  assert.equal(calls.length, 0);
  assert.equal(await people.name('8:self', 'Label', signal), 'Label');
});

test('Teams names look up profiles once and cache them', async () => {
  const { calls, people, advance } = fixture(() =>
    Response.json({ value: [{ mri: '8:peer', displayName: 'Profile' }] }),
  );
  const [first, second] = await Promise.all([
    people.name('8:peer', 'Label', signal),
    people.name('8:peer', 'Label', signal),
  ]);
  assert.equal(first, 'Profile');
  assert.equal(second, 'Profile');
  assert.equal(calls.length, 1);
  assert.equal(
    calls[0]!.url,
    'https://teams.live.com/api/mt/part/apac-01/beta/users/fetch?isMailAddress=false&enableGuest=true&skypeTeamsInfo=true&canBeSmtpAddress=false&includeIBBarredUsers=false&includeDisabledAccounts=false&ggEnabled=true',
  );
  assert.equal(calls[0]!.headers.get('authorization'), 'Bearer mt');
  assert.equal(calls[0]!.headers.get('x-skypetoken'), 'skype');
  assert.deepEqual(calls[0]!.body, ['8:peer']);
  advance(23 * 60 * 60 * 1000);
  await people.name('8:peer', 'Label', signal);
  assert.equal(calls.length, 1);
  advance(2 * 60 * 60 * 1000);
  await people.name('8:peer', 'Label', signal);
  assert.equal(calls.length, 2);
});

test('Teams names fall back to the sender label when the lookup fails', async () => {
  const { calls, errors, invalidated, people, warnings, advance } = fixture(
    () => new Response(null, { status: 401 }),
  );
  assert.equal(await people.name('8:peer', 'Label', signal), 'Label');
  assert.deepEqual(invalidated, ['mt']);
  assert.deepEqual(warnings, ['teams_personal.people_lookup_failed']);
  assert.ok(errors[0] instanceof Error);
  assert.match(errors[0].message, /HTTP 401/);
  await people.name('8:peer', 'Label', signal);
  assert.equal(calls.length, 1);
  advance(11 * 60 * 1000);
  await people.name('8:peer', 'Label', signal);
  assert.equal(calls.length, 2);
});

test('Teams names fall back when the profile has no name', async () => {
  const { people } = fixture(() =>
    Response.json({ value: [{ mri: '8:other', displayName: 'Other' }] }),
  );
  assert.equal(await people.name('8:peer', 'Label', signal), 'Label');
});
