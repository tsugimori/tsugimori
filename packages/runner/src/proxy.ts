import type { Socket } from 'node:net';

import { Agent as HttpAgent } from 'node:http';
import { Agent as HttpsAgent } from 'node:https';
import { isIP, connect as netConnect } from 'node:net';
import { connect as tlsConnect } from 'node:tls';

export interface ProxySettings {
  http?: string;
  https?: string;
  noProxy?: string;
}

/** `HTTPS_PROXY`, `HTTP_PROXY` and `NO_PROXY`, lowercase variants included. */
export function proxySettings(env: NodeJS.ProcessEnv = process.env) {
  const pick = (name: string) => env[name] ?? env[name.toLowerCase()];
  const settings: ProxySettings = {};
  const https = pick('HTTPS_PROXY');
  const http = pick('HTTP_PROXY');
  const noProxy = pick('NO_PROXY');
  if (https) settings.https = https;
  if (http) settings.http = http;
  if (noProxy) settings.noProxy = noProxy;
  return settings;
}

const loopback = (host: string) =>
  host === 'localhost' ||
  host === '::1' ||
  host === '[::1]' ||
  /^127\./.test(host);

/**
 * Whether `NO_PROXY` exempts a host: `*`, exact hosts or IPs, domain suffixes
 * (`example.com` and `.example.com` both match subdomains) and `host:port`.
 * Loopback is always direct.
 */
export function bypassesProxy(host: string, port: number, noProxy = '') {
  const name = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (loopback(name)) return true;
  for (const raw of noProxy.split(/[\s,]+/)) {
    const entry = raw.trim().toLowerCase();
    if (!entry) continue;
    if (entry === '*') return true;
    const match = /^(.*?)(?::(\d+))?$/.exec(entry);
    const pattern = (match?.[1] ?? entry).replace(/^\[|\]$/g, '');
    const entryPort = match?.[2];
    if (entryPort && Number(entryPort) !== port) continue;
    if (isIP(pattern)) {
      if (pattern === name) return true;
      continue;
    }
    const suffix = pattern.replace(/^\*?\./, '');
    if (name === suffix || name.endsWith(`.${suffix}`)) return true;
  }
  return false;
}

/** The proxy for a target URL, or undefined when it goes direct. */
export function proxyFor(target: URL, settings: ProxySettings) {
  const secure = target.protocol === 'https:' || target.protocol === 'wss:';
  const proxy = secure ? settings.https : settings.http;
  if (!proxy) return;
  const port = Number(target.port) || (secure ? 443 : 80);
  if (bypassesProxy(target.hostname, port, settings.noProxy)) return;
  return new URL(proxy);
}

/** Opens a raw TCP tunnel to `host:port` through an HTTP CONNECT proxy. */
export function connectTunnel(
  proxy: URL,
  host: string,
  port: number,
): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = netConnect({
      host: proxy.hostname.replace(/^\[|\]$/g, ''),
      port: Number(proxy.port) || (proxy.protocol === 'https:' ? 443 : 80),
    });
    const target = `${host.includes(':') ? `[${host}]` : host}:${port}`;
    const auth =
      proxy.username || proxy.password
        ? `Proxy-Authorization: Basic ${Buffer.from(
            `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`,
          ).toString('base64')}\r\n`
        : '';
    let buffer = Buffer.alloc(0);
    const fail = (error: Error) => {
      socket.destroy();
      reject(error);
    };
    socket.once('error', fail);
    socket.once('connect', () =>
      socket.write(
        `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${auth}\r\n`,
      ),
    );
    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf('\r\n\r\n');
      if (end === -1) {
        if (buffer.length > 16_384) fail(new Error('Proxy response too long'));
        return;
      }
      socket.off('data', onData);
      socket.off('error', fail);
      const status = /^HTTP\/1\.[01] (\d{3})/.exec(
        buffer.subarray(0, end).toString('latin1'),
      )?.[1];
      if (status !== '200') {
        // Never include the proxy URL: it may hold credentials.
        fail(
          new Error(
            `The proxy refused CONNECT to ${target} with status ${status ?? 'unknown'}`,
          ),
        );
        return;
      }
      const rest = buffer.subarray(end + 4);
      if (rest.length) socket.unshift(rest);
      resolve(socket);
    };
    socket.on('data', onData);
  });
}

type ConnectionCallback = (error: Error | null, socket?: Socket) => void;

/** An agent for `ws`, `http` and `https` that tunnels through a proxy. */
export function proxyAgent(target: URL, settings: ProxySettings) {
  const proxy = proxyFor(target, settings);
  if (!proxy) return;
  const secure = target.protocol === 'https:' || target.protocol === 'wss:';
  const create = (
    options: {
      host?: null | string;
      port?: null | number | string;
      servername?: string;
    },
    callback: ConnectionCallback,
  ) => {
    const host = options.host ?? target.hostname;
    const port = Number(options.port ?? target.port) || (secure ? 443 : 80);
    connectTunnel(proxy, host, port).then(
      (socket) => {
        if (!secure) return callback(null, socket);
        const tls = tlsConnect({
          socket,
          servername: options.servername ?? host,
        });
        tls.once('secureConnect', () =>
          callback(null, tls as unknown as Socket),
        );
        tls.once('error', (error) => callback(error));
      },
      (error: Error) => callback(error),
    );
    return undefined;
  };
  const agent = secure ? new HttpsAgent() : new HttpAgent();
  (agent as unknown as { createConnection: typeof create }).createConnection =
    create;
  return agent;
}
