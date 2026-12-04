import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { connect } from 'node:net';
import { text } from 'node:stream/consumers';
import { test } from 'node:test';

import { startViewProxy } from '../src/view-proxy.ts';

test(
  'the loopback proxy replaces authorization and preserves Host and Origin over HTTP and upgrades',
  { timeout: 5_000 },
  async (t) => {
    const password = 'viewer-fixture';
    const authorization =
      'Basic ' + Buffer.from('viewer:' + password).toString('base64');
    const host = 'screen.example.test';
    const origin = 'https://' + host;
    const upstream = createServer(async (req, res) => {
      assert.equal(req.method, 'POST');
      assert.equal(req.url, '/view?test=1');
      assert.deepEqual(
        [req.headers.authorization, req.headers.host, req.headers.origin],
        [authorization, host, origin],
      );
      res.writeHead(201, { 'x-fixture': 'forwarded' });
      res.end(await text(req));
    });
    upstream.on('upgrade', (req, socket, head) => {
      assert.equal(req.url, '/ws');
      assert.deepEqual(
        [req.headers.authorization, req.headers.host, req.headers.origin],
        [authorization, host, origin],
      );
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\nupstream head,',
      );
      socket.write(head);
      socket.pipe(socket);
    });
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    const address = upstream.address();
    assert.ok(address && typeof address === 'object');
    t.after(() => {
      upstream.close();
    });
    const proxy = await startViewProxy(0, address.port, password);
    t.after(() => proxy.close());
    assert.ok(proxy.address && typeof proxy.address === 'object');
    assert.equal(proxy.address.address, '127.0.0.1');
    const { port } = proxy.address;

    const call = request({
      host: '127.0.0.1',
      port,
      path: '/view?test=1',
      method: 'POST',
      headers: {
        Authorization: 'Basic client-fixture',
        Host: host,
        Origin: origin,
      },
    });
    const incoming = once(call, 'response');
    call.end('request body');
    const [response] = await incoming;
    assert.equal(response.statusCode, 201);
    assert.equal(response.headers['x-fixture'], 'forwarded');
    assert.equal(await text(response), 'request body');

    const socket = connect(port, '127.0.0.1');
    t.after(() => {
      socket.destroy();
    });
    await once(socket, 'connect');
    const upgraded = Promise.withResolvers<void>();
    let received = '';
    socket.on('data', (chunk) => {
      received += chunk;
      if (received.endsWith('upstream head,client head,client frame'))
        upgraded.resolve();
    });
    socket.write(
      [
        'GET /ws HTTP/1.1',
        'Connection: Upgrade',
        'Upgrade: websocket',
        'Authorization: Basic client-fixture',
        'Host: ' + host,
        'Origin: ' + origin,
        '',
        'client head,',
      ].join('\r\n'),
    );
    socket.write('client frame');
    await upgraded.promise;
    assert.match(received, /^HTTP\/1\.1 101 Switching Protocols\r\n/u);
    const closed = once(socket, 'close');
    await proxy.close();
    await closed;
  },
);
