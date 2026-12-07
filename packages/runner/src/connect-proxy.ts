/**
 * SSH `ProxyCommand` helper: `node connect-proxy.js <host> <port>` opens an
 * HTTP CONNECT tunnel through `HTTPS_PROXY` and joins it to stdin/stdout, so
 * git can push over SSH (to `ssh.github.com:443`) from a proxy-only network.
 */
import { connectTunnel, proxySettings } from './proxy.ts';

export async function runConnectProxy(argv: string[]) {
  const [host, port] = argv;
  const proxy = proxySettings().https ?? proxySettings().http;
  if (!host || !port || !proxy) {
    console.error(
      'Usage: connect-proxy <host> <port> (needs HTTPS_PROXY or HTTP_PROXY)',
    );
    return 2;
  }
  const socket = await connectTunnel(new URL(proxy), host, Number(port));
  process.stdin.pipe(socket);
  socket.pipe(process.stdout);
  await new Promise<void>((resolve) => socket.once('close', () => resolve()));
  return 0;
}

if (import.meta.url === `file://${process.argv[1]}`)
  runConnectProxy(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    },
  );
