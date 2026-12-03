import type { BrowserSite } from '@tsugimori/plugin-sdk';

import { ToolFailure } from '@tsugimori/plugin-sdk';
import { domainToASCII } from 'node:url';

export function matchesDomain(hostname: string, domain: string) {
  const host = hostname.replace(/\.$/u, '');
  return host === domain || host.endsWith(`.${domain}`);
}

export function siteFor(url: URL, sites: readonly BrowserSite[]) {
  return siteForHostname(url.hostname, sites);
}

export function siteForHostname(
  hostname: string,
  sites: readonly BrowserSite[],
) {
  let match: BrowserSite | undefined;
  for (const site of sites) {
    if (
      (!match || site.match.length > match.match.length) &&
      matchesDomain(hostname, site.match)
    )
      match = site;
  }
  return match;
}

export function normalizeSandboxDomain(value: string) {
  const wildcard = value.startsWith('*.');
  const name = wildcard ? value.slice(2) : value;
  const host = /^[\p{L}\p{M}\p{N}.-]+$/u.test(name)
    ? domainToASCII(name).replace(/\.$/u, '')
    : '';
  if (
    host.length > 253 ||
    !/^(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/u.test(
      host,
    ) ||
    /^\d+$/.test(host.slice(host.lastIndexOf('.') + 1))
  )
    throw new ToolFailure(
      'Expected a hostname or a domain wildcard such as example.com or *.example.com',
    );
  return wildcard ? '*.' + host : host;
}

export function sandboxDomains(values: readonly string[]) {
  return [...new Set(values.map(normalizeSandboxDomain))];
}

export function coversSandboxDomain(allowed: string, requested: string) {
  if (allowed.startsWith('*.'))
    return matchesDomain(
      requested.startsWith('*.') ? requested.slice(2) : requested,
      allowed.slice(2),
    );
  return allowed === requested.replace(/\.$/u, '');
}
