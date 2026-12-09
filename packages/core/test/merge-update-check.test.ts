import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  mergesIntoUpdateSource,
  repoIdentity,
} from '../src/merge-update-check.ts';

test('the SSH, HTTPS and git forms of one repository have the same identity', () => {
  for (const remote of [
    'git@github.com:tsugimori/tsugimori.git',
    'github.com:tsugimori/tsugimori',
    'https://github.com/tsugimori/tsugimori',
    'https://token@github.com/Tsugimori/Tsugimori.git/',
    'ssh://git@github.com:22/tsugimori/tsugimori.git',
    'git://github.com/tsugimori/tsugimori.git',
  ])
    assert.equal(
      repoIdentity(remote),
      'github.com/tsugimori/tsugimori',
      remote,
    );
  assert.equal(repoIdentity('/srv/app.git/'), '/srv/app');
  assert.notEqual(
    repoIdentity('https://github.com/tsugimori/tsugimori'),
    repoIdentity('https://gitlab.com/tsugimori/tsugimori'),
  );
});

test('a merge counts for the update source only on its repository and branch', () => {
  const source = {
    url: 'git@github.com:tsugimori/tsugimori.git',
    branch: 'main',
  };
  const repo = 'https://github.com/tsugimori/tsugimori';
  assert.ok(mergesIntoUpdateSource({ repo, branch: 'main' }, source));
  assert.ok(!mergesIntoUpdateSource({ repo, branch: 'next' }, source));
  assert.ok(
    !mergesIntoUpdateSource(
      { repo: 'https://github.com/tsugimori/other', branch: 'main' },
      source,
    ),
  );
});
