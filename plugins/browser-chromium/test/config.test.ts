import { ConfigError, parseConfig } from '@tsugimori/config';
import { PluginRegistry } from '@tsugimori/core';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { browserOptions } from '../src/config.ts';
import browserChromium from '../src/index.ts';

const registry = new PluginRegistry([browserChromium()]);
const settingsFor = (options: Record<string, unknown>) =>
  browserOptions(
    parseConfig(
      JSON.stringify({ plugins: { 'browser-chromium': options } }),
      registry,
    ).plugins!['browser-chromium']!,
  );

test('validates and normalizes logged-in browser sites', () => {
  const site = { match: 'Threads.COM.', profile: 'main' };
  const settings = (sites: unknown[]) =>
    settingsFor({ display: ':99', sites }).sites;
  assert.deepEqual(settings([site]), [
    { match: 'threads.com', profile: 'main', concurrent: true },
  ]);
  assert.equal(
    settings([{ ...site, concurrent: false }])?.[0]?.concurrent,
    false,
  );
  for (const match of [
    'https://threads.com',
    '*.threads.com',
    '127.0.0.1',
    'threads.com:80',
  ])
    assert.throws(
      () => settings([{ ...site, match }]),
      /\/plugins\/browser-chromium\/sites\/0\/match/,
    );
  for (const profile of ['../main', 'anonymous'])
    assert.throws(
      () => settings([{ ...site, profile }]),
      /\/plugins\/browser-chromium\/sites\/0\/profile/,
    );
  assert.throws(
    () => settings([{ ...site, concurrent: 'false' }]),
    /\/plugins\/browser-chromium\/sites\/0\/concurrent/,
  );
  assert.throws(
    () => settings([site, { ...site, match: 'threads.com' }]),
    /\/plugins\/browser-chromium\/sites\/1\/match/,
  );
  assert.throws(
    () => settings([site, { match: 'x.com', profile: 'other' }]),
    /\/plugins\/browser-chromium\/sites\/1\/profile/,
  );
  assert.throws(
    () => settingsFor({ display: 'remote:99' }),
    /\/plugins\/browser-chromium\/display/,
  );
});

test('validates the browser control viewer URL', () => {
  const settings = (controlUrl: unknown) =>
    settingsFor({ display: ':99', controlUrl });
  assert.equal(
    settings('https://browser.example.com/control')?.controlUrl,
    'https://browser.example.com/control',
  );
  for (const url of [
    'http://browser.example.com',
    'https://user:password@browser.example.com',
    'https://browser.example.com/?token=secret',
    'https://browser.example.com/#fragment',
    null,
  ])
    assert.throws(
      () => settings(url),
      /\/plugins\/browser-chromium\/controlUrl/,
    );
});

test('validates SOCKS5 routes and references from browser sites', () => {
  const route = {
    socks5: '127.0.0.1:18080',
    command: ['/usr/bin/ssh', '-N', ''],
  };
  const parse = (routes: unknown, siteRoute?: string) =>
    parseConfig(
      JSON.stringify({
        web: { routes },
        ...(siteRoute && {
          plugins: {
            'browser-chromium': {
              display: ':99',
              sites: [{ match: 'x.com', profile: 'main', route: siteRoute }],
            },
          },
        }),
      }),
      registry,
    );
  assert.deepEqual(parse({ tpe: route }).web?.routes, { tpe: route });
  assert.equal(
    browserOptions(
      parse({ tpe: { ...route, socks5: '[::1]:65535' } }, 'tpe').plugins![
        'browser-chromium'
      ]!,
    ).sites[0]?.route,
    'tpe',
  );
  for (const name of ['direct', 'TPE', '1tpe', 'tpe_', 'a'.repeat(33)])
    assert.throws(() => parse({ [name]: route }), ConfigError);
  for (const socks5 of [
    '0.0.0.0:80',
    '127.0.0.2:80',
    'localhost:80',
    '::1:80',
    '127.0.0.1:0',
    '[::1]:65536',
  ])
    assert.throws(() => parse({ tpe: { ...route, socks5 } }), ConfigError);
  for (const command of [
    undefined,
    [],
    ['ssh'],
    ['/usr/bin/ssh', 1],
    ['/usr/bin/ssh', '\0'],
  ])
    assert.throws(() => parse({ tpe: { ...route, command } }), ConfigError);
  for (const name of ['unknown', 'direct', 'constructor'])
    assert.throws(() => parse({ tpe: route }, name), ConfigError);
});
