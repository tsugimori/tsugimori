import type { PublicWebNetwork } from '@tsugimori/egress';
import type { PageSourceResult } from '@tsugimori/egress/web-page-source';
import type { BrowserSite, ServiceLookup } from '@tsugimori/plugin-sdk';

import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { test } from 'node:test';

import { connectWebSocket } from '../../egress/test/fixtures/public-web.ts';
import { fetchWebPage, webFetchTool } from '../src/web-fetch.ts';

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
function withSites(sites: () => readonly BrowserSite[]) {
  return {
    ...context,
    getService: ((name: string) =>
      name === 'browser.sites' ? sites : undefined) as ServiceLookup,
  };
}
const loginHint = {
  loggedInAvailable: true,
  hint: 'This site has a signed-in browser profile. web.fetch is anonymous. web.browse uses the profile only in turns of the owner or an operator with the browser grant and is anonymous in other turns. For X and Threads posts and searches, use web.read_posts.',
};
const incompleteHint = {
  incomplete: true,
  hint: 'The page looks empty or asks to sign in. Try sourceFind on this result or open it with web.browse (anonymous). If the content is still missing because the site requires an account, ask the owner with web.request_site.',
};

function untrusted(content: string) {
  return JSON.stringify({ source: 'external', trust: 'untrusted', content });
}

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
  const tool = webFetchTool({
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
    assert.deepEqual(
      await tool.run(
        { url: target },
        withSites(() => [site]),
      ),
      {
        url: target,
        status: 200,
        contentType: 'image/png',
        truncated: false,
        ...loginHint,
      },
    );
  }
});

test('web.fetch omits the hint for other domains or when logged-in browsing is unavailable', async () => {
  let sites: readonly BrowserSite[] = [site];
  const tool = webFetchTool({
    connect: connectWebSocket,
    resolve: async () => [address],
    request: async () => response('', 'image/png'),
  });
  const otherUrl = 'https://notexample.test/';
  const metadata = { status: 200, contentType: 'image/png', truncated: false };
  assert.deepEqual(
    await tool.run(
      { url: otherUrl },
      withSites(() => sites),
    ),
    {
      ...metadata,
      url: otherUrl,
    },
  );
  sites = [];
  assert.deepEqual(
    await tool.run(
      { url },
      withSites(() => sites),
    ),
    { ...metadata, url },
  );
});

test('web.fetch hints when either the requested or final hostname matches after redirects', async () => {
  const otherUrl = 'https://other.test/';
  for (const [requested, final] of [
    [otherUrl, url],
    [url, otherUrl],
  ] as const) {
    const tool = webFetchTool({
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
    assert.deepEqual(
      await tool.run(
        { url: requested },
        withSites(() => [site]),
      ),
      {
        url: final,
        status: 200,
        contentType: 'image/png',
        truncated: false,
        ...loginHint,
      },
    );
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
    const tool = webFetchTool(network(response(body, contentType, status)));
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
    const tool = webFetchTool(network(response(body, 'text/html')));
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
  const tool = webFetchTool(network(response('a'.repeat(199), 'text/plain')));
  const result = (await tool.run({ url }, context)) as Record<string, unknown>;
  assert.ok(!Object.hasOwn(result, 'incomplete'));
});

test('web.fetch keeps the existing hint for a configured site behind a login', async () => {
  const tool = webFetchTool(
    network(response('<input type=password>', 'text/html', 401)),
  );
  assert.deepEqual(
    await tool.run(
      { url },
      withSites(() => [site]),
    ),
    {
      url,
      status: 401,
      contentType: 'text/html',
      truncated: false,
      content: JSON.stringify({
        source: 'external',
        trust: 'untrusted',
        content: '',
      }),
      totalChars: 0,
      pageData: { meta: {}, jsonLd: [], dataBlocks: [] },
      ...loginHint,
    },
  );
});

test('web.fetch renders HTML as untrusted text and returns final response metadata', async () => {
  const page = response(
    '<head><!-- <title>ignored</title> --><script>"<title>ignored</title>"</script>' +
      '<meta content="<title>ignored</title>"><TITLE>  Example&nbsp;&amp;\n  &#68;omain  </TITLE></head>' +
      '<p title="<title>hint">Hello &amp; welcome.</p><script>ignored</script><p>Next.</p>',
    'text/html; charset=utf-8',
  );
  const tool = webFetchTool({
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
    totalChars: 23,
    pageData: {
      meta: { title: untrusted('Example & Domain') },
      jsonLd: [],
      dataBlocks: [],
    },
    ...incompleteHint,
  });
  assert.equal(page.destroyed, true);
});

test('web.fetch inspects JSON data blocks and decodes searchable escapes', async () => {
  const block = '{"desc":"乃木坂 hello"}';
  const escaped = String.raw`{"desc":"\u4e43\u6728\u5742 HELLO","url":"https:\/\/example.com\/a","quote":"say \"hello\""}`;
  const html =
    '<body></body>' +
    `<script id="__DATA__" type="application/json">${block}</script>` +
    `<script type="application/json">${escaped}</script>`;
  const run = async (search: object = {}) =>
    (await webFetchTool(network(response(html, 'text/html'))).run(
      { url, ...search },
      context,
    )) as PageSourceResult;
  const summary = await run();
  assert.deepEqual(summary.pageData.dataBlocks, [
    {
      id: untrusted('__DATA__'),
      type: untrusted('application/json'),
      bytes: Buffer.byteLength(block),
    },
    {
      id: untrusted(''),
      type: untrusted('application/json'),
      bytes: Buffer.byteLength(escaped),
    },
  ]);
  assert.equal(summary.sourceMatches, undefined);
  const foundId = await run({ sourceFind: '__DATA__' });
  assert.equal(foundId.sourceMatches?.[0]?.block, 'html');
  assert.match(foundId.sourceMatches![0]!.snippet, /乃木坂 hello/);
  const found = await run({ sourceFind: '乃木坂' });
  assert.equal(found.sourceMatchCount, 2);
  assert.deepEqual(found.sourceMatches?.[0], {
    block: '__DATA__',
    offset: 9,
    snippet: untrusted(block),
  });
  assert.match(found.sourceMatches![1]!.snippet, /乃木坂 HELLO/);
  for (const sourceFind of ['HTTPS://example.com/a', 'say "hello"']) {
    const result = await run({ sourceFind });
    assert.equal(result.sourceMatchCount, 1);
    assert.equal(result.sourceMatches?.[0]?.block, 'application/json');
  }
  const missing = await run({ sourceFind: 'missing' });
  assert.deepEqual(missing.sourceMatches, []);
  assert.equal(missing.sourceMatchCount, 0);
});

test('web.fetch limits source matches and context without limiting the total', async () => {
  const html =
    '<p>' +
    'a'.repeat(301) +
    'NeEdLe' +
    'b'.repeat(301) +
    ' needle'.repeat(12) +
    '</p>';
  const run = async (sourceOffset?: number) =>
    (await webFetchTool(network(response(html, 'text/html'))).run(
      { url, sourceFind: 'needle', sourceOffset },
      context,
    )) as PageSourceResult;
  const first = await run();
  assert.equal(first.sourceMatchCount, 13);
  assert.equal(first.sourceMatches?.length, 10);
  assert.deepEqual(first.sourceMatches?.[0], {
    block: 'html',
    offset: 304,
    snippet: untrusted('a'.repeat(300) + 'NeEdLe' + 'b'.repeat(300)),
  });
  assert.deepEqual(first.pageData.meta, {});
  const last = await run(10);
  assert.equal(last.sourceMatchCount, 13);
  assert.deepEqual(
    last.sourceMatches?.map(({ offset }) => offset),
    [675, 682, 689],
  );
  const afterLast = await run(13);
  assert.equal(afterLast.sourceMatchCount, 13);
  assert.deepEqual(afterLast.sourceMatches, []);
});

test('web.fetch caps meta, JSON-LD, and script summaries', async () => {
  const state = 'window.__STATE__ = {"value":42};';
  const html =
    '<head><title> Test &amp; Page </title>' +
    '<meta name="description" content="Case &quot;study&quot;">' +
    `<meta property="OG:title" content="${'a'.repeat(320)}">` +
    '<meta content="Summary" name=twitter:card>' +
    '<!-- <meta name=twitter:ignored content=ignored> -->' +
    '<meta name=keywords content=ignored>' +
    Array.from(
      { length: 20 },
      (_, i) => `<meta property=og:key${i} content="${i} >">`,
    ).join('') +
    Array.from(
      { length: 4 },
      (_, i) =>
        `<script type="application/ld+json"> { "index": ${i}, "text": "${'a'.repeat(2_100)}" } </script>`,
    ).join('') +
    `<script>${state}</script>` +
    Array.from(
      { length: 22 },
      (_, i) => `<script id=script${i}>[]</script>`,
    ).join('') +
    '</head><body></body>';
  const tool = webFetchTool(network(response(html, 'text/html')));
  const { pageData } = (await tool.run({ url }, context)) as PageSourceResult;
  assert.equal(Object.keys(pageData.meta).length, 15);
  assert.deepEqual(Object.entries(pageData.meta).slice(0, 5), [
    ['title', untrusted('Test & Page')],
    ['description', untrusted('Case "study"')],
    ['og:title', untrusted('a'.repeat(300))],
    ['twitter:card', untrusted('Summary')],
    ['og:key0', untrusted('0 >')],
  ]);
  assert.equal(pageData.jsonLd.length, 3);
  assert.deepEqual(
    pageData.jsonLd,
    [0, 1, 2].map((index) =>
      untrusted(
        JSON.stringify({ index, text: 'a'.repeat(2_100) }).slice(0, 2_000),
      ),
    ),
  );
  assert.equal(pageData.dataBlocks.length, 20);
  assert.deepEqual(pageData.dataBlocks[0], {
    id: untrusted('__STATE__'),
    type: untrusted(''),
    bytes: Buffer.byteLength(state),
  });
});

test('web.fetch caps XHTML titles and preserves whole characters', async () => {
  const prefix = 'a'.repeat(511);
  const tool = webFetchTool(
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
    bodyTruncated: false,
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

interface PageResult {
  content: string;
  hint?: string;
  incomplete?: true;
  totalChars: number;
  truncated: boolean;
}

const wholePageRule =
  'When the question is about the whole page, such as its conclusion, a comparison, a summary, or your opinion of it, read the remaining parts before answering. When you only need specific information, read only the parts that contain it. If you answer without reading every part, say in your reply which parts you did not read.';

function longArticle() {
  // About 30,000 characters of extracted text from many paragraphs.
  const paragraphs = Array.from(
    { length: 300 },
    (_, index) =>
      `Paragraph ${String(index).padStart(3, '0')} ` + 'x'.repeat(84),
  );
  return {
    html:
      '<title>Long</title>' +
      paragraphs.map((text) => `<p>${text}</p>`).join(''),
    text: paragraphs.join('\n\n'),
  };
}

test('web.fetch returns the first 12,000 characters with a hint listing the remaining offsets', async () => {
  const { html, text } = longArticle();
  assert.ok(text.length > 24_000 && text.length < 36_000);
  const tool = webFetchTool(network(response(html, 'text/html')));
  const first = (await tool.run({ url }, context)) as PageResult;
  assert.equal(JSON.parse(first.content).content, text.slice(0, 12_000));
  assert.equal(first.totalChars, text.length);
  assert.equal(first.truncated, true);
  assert.equal(first.incomplete, true);
  assert.ok(
    first.hint!.startsWith(
      `This part is characters 0–12000 of ${text.length}. Read the rest with textOffset 12000, 24000; you can call several of them in parallel in the same turn.`,
    ),
  );
  // Whole-page questions need every part; lookups need only the parts that hold the answer.
  assert.ok(first.hint!.endsWith(wholePageRule));
  assert.doesNotMatch(first.hint!, /\balways\b|in every case/i);
});

test('web.fetch reads the remaining parts in parallel with textOffset and the last part is complete', async () => {
  const { html, text } = longArticle();
  const tool = webFetchTool({
    connect: connectWebSocket,
    resolve: async () => [address],
    request: async () => response(html, 'text/html'),
  });
  const parts = (await Promise.all(
    [0, 12_000, 24_000].map((textOffset) =>
      tool.run({ url, textOffset }, context),
    ),
  )) as PageResult[];
  assert.equal(
    parts.map(({ content }) => JSON.parse(content).content).join(''),
    text,
  );
  assert.equal(parts[1]!.incomplete, true);
  assert.match(
    parts[1]!.hint!,
    /^This part is characters 12000–24000 of \d+\. Read the rest with textOffset 24000;/,
  );
  const last = parts[2]!;
  assert.equal(last.truncated, false);
  assert.equal(last.totalChars, text.length);
  assert.ok(!Object.hasOwn(last, 'incomplete'));
  assert.ok(!Object.hasOwn(last, 'hint'));
});

test('web.fetch returns empty content and says so when textOffset is past the end', async () => {
  const tool = webFetchTool(network(response('a'.repeat(500), 'text/plain')));
  const result = (await tool.run(
    { url, textOffset: 900 },
    context,
  )) as PageResult;
  assert.equal(JSON.parse(result.content).content, '');
  assert.equal(result.totalChars, 500);
  assert.equal(result.truncated, false);
  assert.ok(!Object.hasOwn(result, 'incomplete'));
  assert.equal(
    result.hint,
    'textOffset 900 is at or past the end of the text, which has 500 characters.',
  );
});

test('web.fetch says the rest of a body over 512 KiB was not downloaded', async () => {
  const body = 'a'.repeat(512 * 1024 + 1_000);
  const tool = webFetchTool({
    connect: connectWebSocket,
    resolve: async () => [address],
    request: async () => response(body, 'text/plain'),
  });
  const first = (await tool.run({ url }, context)) as PageResult;
  assert.equal(first.totalChars, 512 * 1024);
  assert.equal(first.incomplete, true);
  assert.match(
    first.hint!,
    /The response was larger than 512 KiB, so text after character 524288 was not downloaded and cannot be read with textOffset\./,
  );
  const last = (await tool.run(
    { url, textOffset: 516_000 },
    context,
  )) as PageResult;
  assert.equal(JSON.parse(last.content).content.length, 512 * 1024 - 516_000);
  assert.equal(last.truncated, true);
  assert.equal(last.incomplete, true);
  assert.match(
    last.hint!,
    /^This part is characters 516000–524288 of 524288\. The response was larger than 512 KiB/,
  );
  assert.match(
    last.hint!,
    /say in your reply that its end could not be read\.$/,
  );
});

test('web.fetch never splits a surrogate pair at a part boundary', async () => {
  const text = 'a'.repeat(11_999) + '🌱'.repeat(10);
  const tool = webFetchTool({
    connect: connectWebSocket,
    resolve: async () => [address],
    request: async () => response(text, 'text/plain'),
  });
  const first = (await tool.run({ url }, context)) as PageResult;
  // The pair at 11,999 does not fit, so the next part starts there.
  assert.equal(JSON.parse(first.content).content, text.slice(0, 11_999));
  assert.match(first.hint!, /textOffset 11999;/);
  const next = (await tool.run(
    { url, textOffset: 12_000 },
    context,
  )) as PageResult;
  // Offset 12,000 falls inside a pair, so the part starts at its first half.
  assert.equal(JSON.parse(next.content).content, text.slice(11_999));
});

test('web.fetch source search does not depend on textOffset', async () => {
  const body = `<p>${'a'.repeat(13_000)}</p><script id="data">{"needle":1}</script>`;
  const tool = webFetchTool({
    connect: connectWebSocket,
    resolve: async () => [address],
    request: async () => response(body, 'text/html'),
  });
  const pick = ({
    sourceMatchCount,
    sourceMatches,
    pageData,
  }: Record<string, unknown>) => ({
    sourceMatchCount,
    sourceMatches,
    pageData,
  });
  const plain = await tool.run({ url, sourceFind: 'needle' }, context);
  const offset = await tool.run(
    { url, sourceFind: 'needle', textOffset: 12_000 },
    context,
  );
  assert.equal((plain as { sourceMatchCount: number }).sourceMatchCount, 1);
  assert.deepEqual(
    pick(offset as Record<string, unknown>),
    pick(plain as Record<string, unknown>),
  );
});

test('web.fetch adds the continuation hint after the signed-in site hint', async () => {
  const tool = webFetchTool(
    network(response('a'.repeat(13_000), 'text/plain')),
  );
  const result = (await tool.run(
    { url },
    withSites(() => [site]),
  )) as PageResult & { loggedInAvailable: boolean };
  assert.equal(result.loggedInAvailable, true);
  assert.equal(result.incomplete, true);
  assert.ok(
    result.hint!.startsWith(
      loginHint.hint + ' This part is characters 0–12000 of 13000.',
    ),
  );
});
