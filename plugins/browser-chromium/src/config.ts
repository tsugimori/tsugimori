import type { BrowserSite, JSONSchema } from '@tsugimori/plugin-sdk';

import { isIP } from 'node:net';

export const browserPluginName = 'browser-chromium';

export interface BrowserOptions {
  controlUrl?: string;
  display?: string;
  sites: BrowserSite[];
}

export const configSchema: JSONSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    controlUrl: { type: 'string', format: 'https-server-url' },
    display: { type: 'string', pattern: '^:[0-9]+(?:\\.[0-9]+)?$' },
    sites: {
      type: 'array',
      default: [],
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['match', 'profile'],
        properties: {
          match: {
            type: 'string',
            maxLength: 254,
            pattern:
              '^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\\.)+[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\\.?$',
          },
          profile: {
            type: 'string',
            pattern: '^[A-Za-z0-9_][A-Za-z0-9_.:-]*$',
          },
          route: {
            type: 'string',
            pattern: '^(?!direct$)[a-z][a-z0-9-]{0,31}$',
          },
          concurrent: { type: 'boolean', default: true },
        },
      },
    },
  },
};

export function browserOptions(options: Readonly<Record<string, unknown>>) {
  return options as unknown as Readonly<BrowserOptions>;
}

export function validateConfig(
  settings: Record<string, unknown>,
  { webRouteNames }: { webRouteNames: readonly string[] },
) {
  const { display, sites, controlUrl } = browserOptions(settings);
  if ((controlUrl || sites.length) && !display)
    return '/display is required for logged-in browsing';
  const hosts = new Set<string>();
  for (const [index, site] of sites.entries()) {
    const host = site.match.toLowerCase().replace(/\.$/u, '');
    const url = URL.parse(`https://${host}`);
    const path = `/sites/${index}`;
    if (url?.hostname !== host || isIP(host))
      return `${path}/match must be a domain name`;
    if (hosts.has(host)) return `${path}/match duplicates ${host}`;
    if (site.route !== undefined && !webRouteNames.includes(site.route))
      return `${path}/route must name a configured web route`;
    if (
      site.profile.toLowerCase() === 'anonymous' ||
      site.profile !== sites[0]?.profile
    )
      return `${path}/profile must name the shared profile and cannot be anonymous`;
    hosts.add(host);
    site.match = host;
  }
}
