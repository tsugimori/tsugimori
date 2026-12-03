import assert from 'node:assert/strict';
import { test } from 'node:test';

import { siteFor } from '../src/domain.ts';

const serialSite = { concurrent: false, match: 'threads.com', profile: 'main' };

test('browser sites match DNS labels and prefer the most specific domain', () => {
  const specific = { ...serialSite, match: 'help.threads.com' };
  const sites = [serialSite, specific];
  for (const host of ['threads.com', 'www.threads.com.', 'WWW.THREADS.COM'])
    assert.equal(siteFor(new URL(`https://${host}/`), sites), serialSite);
  assert.equal(
    siteFor(new URL('https://docs.help.threads.com/'), sites),
    specific,
  );
  for (const host of ['notthreads.com', 'threads.com.example.org'])
    assert.equal(siteFor(new URL(`https://${host}/`), sites), undefined);
});
