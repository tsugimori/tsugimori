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
const incompleteHint = {
  incomplete: true,
  hint: 'The page looks empty or asks to sign in. Open it with web.browse (anonymous). If the content is still missing because the site requires an account, ask the owner with web.request_site.',
};

function response(body: string, contentType: string, statusCode = 200) {
  return Object.assign(Readable.from([Buffer.from(body)]), {
    headers: { 'content-type': contentType },
    statusCode,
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

test('web.fetch hints to browse anonymously when a page is thin or asks for sign-in', async () => {
  const article = 'a'.repeat(2_048);
  for (const [body, contentType, status] of [
    ['<title>Empty shell</title><body></body>', 'text/html', 200],
    [`<p>${article}</p><input type="password">`, 'text/html', 200],
    [`<p>${article}</p><INPUT TyPe='PassWord'>`, 'text/html', 200],
    [`<p>${article}</p><INPUT TYPE=PASSWORD>`, 'application/xhtml+xml', 200],
    [`<title>SIGN-IN</title><p>${article}</p>`, 'text/html', 200],
    [`<p>登入 ${article}</p>`, 'text/html', 200],
    ['', 'image/png', 401],
    [article, 'text/plain', 403],
  ] as const) {
    const tool = webFetchTool(
      () => [],
      network(response(body, contentType, status)),
    );
    const result = (await tool.run({ url }, context)) as Record<
      string,
      unknown
    >;
    assert.equal(result.incomplete, incompleteHint.incomplete);
    assert.equal(result.hint, incompleteHint.hint);
    assert.ok(!Object.hasOwn(result, 'loginForm'));
  }
});

test('web.fetch leaves useful content unflagged', async () => {
  const article = 'a'.repeat(2_048);
  for (const body of [
    `<article>${article}</article>`,
    `<title>Sign in</title><p>${'a'.repeat(3_001)}</p>`,
    `<p>${article} Log in</p>`,
    `<p>${article}</p><!-- <input type=password> -->` +
      '<input title="type=password" data-type="password">',
    '<body>' + 'a'.repeat(200) + '</body>',
  ]) {
    const tool = webFetchTool(() => [], network(response(body, 'text/html')));
    const result = (await tool.run({ url }, context)) as Record<
      string,
      unknown
    >;
    assert.ok(!Object.hasOwn(result, 'incomplete'));
    assert.ok(!Object.hasOwn(result, 'hint'));
    assert.ok(!Object.hasOwn(result, 'loginForm'));
  }
});

test('web.fetch does not flag short plain text', async () => {
  const tool = webFetchTool(
    () => [],
    network(response('a'.repeat(199), 'text/plain')),
  );
  const result = (await tool.run({ url }, context)) as Record<string, unknown>;
  assert.ok(!Object.hasOwn(result, 'incomplete'));
});

test('web.fetch keeps the existing hint for a configured site behind a login', async () => {
  const tool = webFetchTool(
    () => [site],
    network(response('<input type=password>', 'text/html', 401)),
  );
  assert.deepEqual(await tool.run({ url }, context), {
    url,
    status: 401,
    contentType: 'text/html',
    truncated: false,
    content: JSON.stringify({
      source: 'external',
      trust: 'untrusted',
      content: '',
    }),
    ...loginHint,
  });
});

test('web.fetch renders HTML as untrusted text and returns final response metadata', async () => {
  const page = response(
    '<head><!-- <title>ignored</title> --><script>"<title>ignored</title>"</script>' +
      '<meta content="<title>ignored</title>"><TITLE>  Example&nbsp;&amp;\n  &#68;omain  </TITLE></head>' +
      '<p title="<title>hint">Hello &amp; welcome.</p><script>ignored</script><p>Next.</p>',
    'text/html; charset=utf-8',
  );
  const tool = webFetchTool(() => [], {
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
  const result = await tool.run({ url }, context);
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
    ...incompleteHint,
  });
  assert.equal(page.destroyed, true);
});

test('web.fetch caps XHTML titles and preserves whole characters', async () => {
  const prefix = 'a'.repeat(511);
  const tool = webFetchTool(
    () => [],
    network(
      response(
        `<html><head><title>${prefix}&#x1f331;xyz</title></head><body>Example</body></html>`,
        'application/xhtml+xml',
      ),
    ),
  );
  const result = (await tool.run({ url }, context)) as {
    title: string;
    truncated: boolean;
  };
  assert.equal(result.truncated, true);
  assert.deepEqual(JSON.parse(result.title), {
    source: 'external',
    trust: 'untrusted',
    content: prefix,
  });
});

test('web.fetch limits bytes and characters and skips binary bodies', async () => {
  const longTool = webFetchTool(
    () => [],
    network(response('界'.repeat(12_001), 'text/plain')),
  );
  const long = (await longTool.run({ url }, context)) as {
    content: string;
    truncated: boolean;
  };
  assert.ok(!Object.hasOwn(long, 'title'));
  assert.equal(JSON.parse(long.content).content.length, 12_000);
  assert.equal(long.truncated, true);

  const largeTool = webFetchTool(
    () => [],
    network(response('<script>' + ' '.repeat(512 * 1024), 'text/html')),
  );
  const large = (await largeTool.run({ url }, context)) as {
    content: string;
    truncated: boolean;
  };
  assert.equal(large.truncated, true);
  assert.ok(!Object.hasOwn(large, 'title'));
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
