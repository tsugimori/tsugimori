import type { BrowserSite } from '@tsugimori/config';

import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { test } from 'node:test';

import type { PublicWebNetwork } from '../src/public-web.ts';

import { fetchWebPage, webFetchTool } from '../src/web-fetch.ts';
import { connectWebSocket } from './fixtures/public-web.ts';

const url = 'https://public.example.test/';
const signal = new AbortController().signal;
const address = '93.184.216.34';
const context = {
  chat: { adapterId: 'fake', chatId: 'one' },
  principal: { adapterId: 'fake', userId: 'user' },
  taskId: 'task-one',
  signal,
};
const site = { match: 'example.test', profile: 'main' };
const loginHint = {
  loggedInAvailable: true,
  hint: 'This site has a logged-in browser profile. web.fetch is anonymous; use web.browse to see the signed-in version unless the user asked for anonymous access.',
};

function response(body: string, contentType: string) {
  return Object.assign(Readable.from([Buffer.from(body)]), {
    headers: { 'content-type': contentType },
    statusCode: 200,
  });
}

function network(reply: ReturnType<typeof response>): PublicWebNetwork {
  return {
    connect: connectWebSocket,
    resolve: async () => [address],
    request: async () => reply,
  };
}

test('web.fetch hints for configured domains and subdomains without sending cookies', async () => {
  const tool = webFetchTool(() => [site], {
    connect: connectWebSocket,
    resolve: async () => [address],
    async request(_target, _socket, { headers }) {
      assert.equal(
        Object.keys(headers ?? {}).some(
          (name) => name.toLowerCase() === 'cookie',
        ),
        false,
      );
      return response('', 'image/png');
    },
  });
  for (const target of ['https://example.test/', url]) {
    assert.deepEqual(await tool.run({ url: target }, context), {
      url: target,
      status: 200,
      contentType: 'image/png',
      truncated: false,
      ...loginHint,
    });
  }
});

test('web.fetch omits the hint for other domains or when logged-in browsing is unavailable', async () => {
  let sites: readonly BrowserSite[] = [site];
  const tool = webFetchTool(() => sites, {
    connect: connectWebSocket,
    resolve: async () => [address],
    request: async () => response('', 'image/png'),
  });
  const otherUrl = 'https://notexample.test/';
  const metadata = { status: 200, contentType: 'image/png', truncated: false };
  assert.deepEqual(await tool.run({ url: otherUrl }, context), {
    ...metadata,
    url: otherUrl,
  });
  sites = [];
  assert.deepEqual(await tool.run({ url }, context), { ...metadata, url });
});

test('web.fetch hints when either the requested or final hostname matches after redirects', async () => {
  const otherUrl = 'https://other.test/';
  for (const [requested, final] of [
    [otherUrl, url],
    [url, otherUrl],
  ] as const) {
    const tool = webFetchTool(() => [site], {
      connect: connectWebSocket,
      resolve: async () => [address],
      request: async (target) =>
        target.href === requested
          ? Object.assign(Readable.from([]), {
              statusCode: 302,
              headers: { location: final },
            })
          : response('', 'image/png'),
    });
    assert.deepEqual(await tool.run({ url: requested }, context), {
      url: final,
      status: 200,
      contentType: 'image/png',
      truncated: false,
      ...loginHint,
    });
  }
});

test('web.fetch renders HTML as untrusted text and returns final response metadata', async () => {
  const page = response(
    '<head><!-- <title>ignored</title> --><script>"<title>ignored</title>"</script>' +
      '<meta content="<title>ignored</title>"><TITLE>  Example&nbsp;&amp;\n  &#68;omain  </TITLE></head>' +
      '<p title="<title>hint">Hello &amp; welcome.</p><script>ignored</script><p>Next.</p>',
    'text/html; charset=utf-8',
  );
  const result = await fetchWebPage(url, signal, {
    connect: connectWebSocket,
    resolve: async () => [address],
    async request(target, { remoteAddress }) {
      assert.equal(remoteAddress, address);
      return target.pathname === '/article'
        ? page
        : Object.assign(Readable.from([]), {
            statusCode: 302,
            headers: { location: '/article' },
          });
    },
  });
  assert.deepEqual(result, {
    url: url + 'article',
    status: 200,
    contentType: 'text/html',
    title: JSON.stringify({
      source: 'external',
      trust: 'untrusted',
      content: 'Example & Domain',
    }),
    truncated: false,
    content: JSON.stringify({
      source: 'external',
      trust: 'untrusted',
      content: 'Hello & welcome.\n\nNext.',
    }),
  });
  assert.equal(page.destroyed, true);
});

test('web.fetch caps XHTML titles and preserves whole characters', async () => {
  const prefix = 'a'.repeat(511);
  const result = await fetchWebPage(
    url,
    signal,
    network(
      response(
        `<html><head><title>${prefix}&#x1f331;xyz</title></head><body>Example</body></html>`,
        'application/xhtml+xml',
      ),
    ),
  );
  assert.equal(result.truncated, true);
  assert.deepEqual('title' in result && JSON.parse(result.title!), {
    source: 'external',
    trust: 'untrusted',
    content: prefix,
  });
});

test('web.fetch limits bytes and characters and skips binary bodies', async () => {
  const long = await fetchWebPage(
    url,
    signal,
    network(response('界'.repeat(12_001), 'text/plain')),
  );
  assert.ok('content' in long);
  assert.equal('title' in long, false);
  assert.equal(JSON.parse(long.content).content.length, 12_000);
  assert.equal(long.truncated, true);

  const large = await fetchWebPage(
    url,
    signal,
    network(response('<script>' + ' '.repeat(512 * 1024), 'text/html')),
  );
  assert.equal(large.truncated, true);
  assert.equal('title' in large, false);
  assert.ok('content' in large);
  assert.equal(JSON.parse(large.content).content, '');

  const binary = response('unread', 'image/png');
  const result = await fetchWebPage(url, signal, network(binary));
  assert.deepEqual(result, {
    url,
    status: 200,
    contentType: 'image/png',
    truncated: false,
  });
  assert.equal(binary.readableEnded, false);
  assert.equal(binary.destroyed, true);
});

test('web.fetch rejects a redirect whose DNS includes a private address', async () => {
  let connections = 0;
  await assert.rejects(
    fetchWebPage(url, signal, {
      connect: connectWebSocket,
      resolve: async (host) =>
        host === 'internal.example.test' ? [address, '100.64.1.1'] : [address],
      async request() {
        connections++;
        return Object.assign(Readable.from([]), {
          statusCode: 302,
          headers: {
            location: 'http://internal.example.test/',
          },
        });
      },
    }),
    /blocked address/,
  );
  assert.equal(connections, 1);
});
