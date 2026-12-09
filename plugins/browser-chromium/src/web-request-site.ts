import type {
  TaskToolContext,
  ToolDefinition,
  WebRoutesService,
} from '@tsugimori/plugin-sdk';

import { siteForHostname } from '@tsugimori/egress';
import { ToolFailure } from '@tsugimori/plugin-sdk';
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';

import type { BrowserOptions } from './config.ts';

import { browserOptions } from './config.ts';

interface SiteRequest {
  match: string;
  reason: string;
  route?: string;
}

type BrowserSiteToolOptions = Pick<
  TaskToolContext,
  'hasSystemGrant' | 'isOwner' | 'log' | 'reloadConfig' | 'updateOptions'
> & {
  config(): Readonly<BrowserOptions>;
  routes?: Pick<WebRoutesService, 'names'>;
};

function siteHostname(hostname: string) {
  const match = hostname.toLowerCase();
  if (
    match.length > 253 ||
    !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(
      hostname,
    ) ||
    isIP(match) ||
    URL.parse(`https://${match}`)?.hostname !== match ||
    /(?:^|\.)(?:localhost|localdomain|local|internal|lan|home\.arpa)$/u.test(
      match,
    )
  )
    throw new ToolFailure('Expected a public DNS hostname such as example.com');
  return match;
}

function siteRequest(args: unknown) {
  const { match: hostname, reason, route } = args as SiteRequest;
  const match = siteHostname(hostname);
  if (!reason.trim()) throw new ToolFailure('Explain why the site is needed');
  return { match, reason, route };
}

function browserConfig(
  config: Readonly<BrowserOptions>,
  route: string | undefined,
  routeNames: readonly string[],
) {
  if (!config.display)
    throw new ToolFailure('Logged-in browsing is unavailable');
  if (route !== undefined && !routeNames.includes(route))
    throw new ToolFailure('Unknown browser route');
  return config;
}

function siteResource(match: string, profile: string, route?: string) {
  return {
    type: 'project' as const,
    id: createHash('sha256')
      .update(JSON.stringify([match, profile, route]))
      .digest('hex'),
  };
}

function alreadyAllowed(match: string) {
  return { status: 'already_allowed', match };
}

export function webRequestSiteTool({
  config,
  hasSystemGrant,
  isOwner,
  log,
  reloadConfig,
  routes,
  updateOptions,
}: BrowserSiteToolOptions): ToolDefinition {
  const names = () => routes?.names() ?? [];
  const routeNames = names();
  return {
    name: 'web.request_site',
    deferred: {
      summary:
        'Ask the owner to allow a site in the signed-in browser when it needs an account (e.g. "use my account on that site", "this page needs a login").',
    },
    description:
      'Ask the owner to allow a site in the logged-in browser when web.browse still lacks content because the site needs an account, or when a task needs to sign in. Approval only allows the site; it does not sign in. Explain why in reason.',
    schema: {
      type: 'object',
      properties: {
        match: { type: 'string' },
        reason: { type: 'string', minLength: 1, maxLength: 300 },
        ...(routeNames.length && {
          route: { type: 'string', enum: routeNames },
        }),
      },
      required: ['match', 'reason'],
      additionalProperties: false,
    },
    permission: {
      action: 'browser.site_add',
      pendingSummary: {
        en: 'The site will be allowed in the logged-in browser once confirmed.',
        'zh-TW': '確認後會允許登入瀏覽器使用該網站。',
      },
      reuseGrant: false,
      preflight: (args) => {
        const { match, route } = siteRequest(args);
        const { sites } = browserConfig(config(), route, names());
        const existing = siteForHostname(match, sites);
        if (existing) return { result: alreadyAllowed(existing.match) };
      },
      describe: (args) => {
        const { match, reason, route } = siteRequest(args);
        const { sites } = browserConfig(config(), route, names());
        return [
          `Hostname: ${match}`,
          `Profile: ${sites[0]?.profile ?? 'main'}`,
          ...(route === undefined ? [] : [`Route: ${route}`]),
          `Reason: ${reason}`,
          'After approval: this site opens in the logged-in browser from now on. If it is not signed in yet, the agent signs in with a saved Bitwarden login or hands the tab to you. If there is no account, it asks you before signing up.',
        ].join('\n');
      },
      resource: (args) => {
        const { match, route } = siteRequest(args);
        const { sites } = browserConfig(config(), route, names());
        return siteResource(match, sites[0]?.profile ?? 'main', route);
      },
    },
    async run(args, { approval, chat, signal }) {
      if (!approval)
        throw new ToolFailure(
          'Only the owner or a browser operator can approve a browser site',
        );
      const { approverId, resource } = approval;
      const { match, route } = siteRequest(args);
      let existingMatch: string | undefined;
      let profile = 'main';
      await updateOptions((current, webRouteNames) => {
        signal.throwIfAborted();
        const approver = { ...chat, userId: approverId };
        if (!isOwner(approver) && !hasSystemGrant(approver, 'browser'))
          throw new ToolFailure(
            'Only the owner or a browser operator can approve a browser site',
          );
        const { sites } = browserConfig(
          browserOptions(current),
          route,
          webRouteNames,
        );
        const existing = siteForHostname(match, sites);
        if (existing) {
          existingMatch = existing.match;
          return false;
        }
        profile = sites[0]?.profile ?? 'main';
        if (
          resource.type !== 'project' ||
          siteResource(match, profile, route).id !== resource.id
        )
          throw new ToolFailure(
            'The browser profile changed while approval was pending',
          );
        sites.push({
          match,
          profile,
          concurrent: true,
          ...(route !== undefined && { route }),
        });
      });
      if (existingMatch !== undefined) {
        if (!siteForHostname(match, config().sites) && !(await reloadConfig()))
          throw new ToolFailure(
            'The browser site is waiting for a configuration reload',
          );
        return alreadyAllowed(existingMatch);
      }
      log({
        level: 'info',
        event: 'browser.site_added',
        match,
        profile,
        route,
        approverId,
      });
      if (!(await reloadConfig()))
        throw new ToolFailure(
          'The browser site was saved and is waiting for a configuration reload',
        );
      return {
        status: 'added',
        match,
        profile,
        ...(route !== undefined && { route }),
      };
    },
  };
}

export function webRemoveSiteTool({
  config,
  isOwner,
  log,
  reloadConfig,
  updateOptions,
}: BrowserSiteToolOptions): ToolDefinition {
  return {
    name: 'web.remove_site',
    deferred: {
      summary:
        'Remove a site from the signed-in browser once the owner says it is not needed (e.g. "you do not need that site anymore").',
    },
    description:
      'Remove a site from the logged-in browser after the owner says it is not needed. Later web.fetch calls for it are anonymous again.',
    schema: {
      type: 'object',
      properties: { match: { type: 'string' } },
      required: ['match'],
      additionalProperties: false,
    },
    async run(args, { principal, signal }) {
      if (!isOwner(principal))
        throw new ToolFailure('Only the owner can remove a browser site');
      const match = siteHostname((args as { match: string }).match);
      let removed = false;
      await updateOptions((current) => {
        signal.throwIfAborted();
        const sites = browserOptions(current).sites;
        const index = sites.findIndex((site) => site.match === match);
        if (index === -1) return false;
        sites.splice(index, 1);
        removed = true;
      });
      if (removed)
        log({
          level: 'info',
          event: 'browser.site_removed',
          match,
          userId: principal.userId,
        });
      if (
        (removed || config().sites.some((site) => site.match === match)) &&
        !(await reloadConfig())
      )
        throw new ToolFailure(
          'The browser site was removed and is waiting for a configuration reload',
        );
      return { status: removed ? 'removed' : 'not_found', match };
    },
  };
}
