import type { Config, PluginKinds } from '@tsugimori/config';
import type { PrincipalRef, ToolDefinition } from '@tsugimori/plugin-sdk';

import { updateSettings } from '@tsugimori/config';
import { ToolFailure } from '@tsugimori/plugin-sdk';
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';

import type { Logger } from './hooks.ts';

import { browserSiteForHostname } from './browser-network.ts';

export const browserSiteAddAction = 'browser.site_add';

interface SiteRequest {
  match: string;
  reason: string;
  route?: string;
}

interface BrowserSiteToolOptions {
  config(): Config;
  isOwner(principal: PrincipalRef): boolean;
  kinds: PluginKinds;
  log: Logger;
  reload(): Promise<boolean>;
  workspace: string;
}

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

function browserConfig(config: Config, route: string | undefined) {
  if (!config.browser)
    throw new ToolFailure('Logged-in browsing is unavailable');
  if (route !== undefined && !Object.hasOwn(config.web?.routes ?? {}, route))
    throw new ToolFailure('Unknown browser route');
  return config.browser;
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
  isOwner,
  kinds,
  log,
  reload,
  workspace,
}: BrowserSiteToolOptions): ToolDefinition {
  const routeNames = Object.keys(config().web?.routes ?? {});
  return {
    name: 'web.request_site',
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
      action: browserSiteAddAction,
      preflight: (args) => {
        const { match, route } = siteRequest(args);
        const { sites } = browserConfig(config(), route);
        const existing = browserSiteForHostname(match, sites);
        if (existing) return { result: alreadyAllowed(existing.match) };
      },
      describe: (args) => {
        const { match, reason, route } = siteRequest(args);
        const { sites } = browserConfig(config(), route);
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
        const { sites } = browserConfig(config(), route);
        return siteResource(match, sites[0]?.profile ?? 'main', route);
      },
    },
    async run(args, { approval, chat, signal, taskId }) {
      if (!approval)
        throw new ToolFailure('Only the owner can approve a browser site');
      const { approverId, resource } = approval;
      const { match, route } = siteRequest(args);
      let existingMatch: string | undefined;
      let profile = 'main';
      await updateSettings(workspace, kinds, (current) => {
        signal.throwIfAborted();
        if (!isOwner({ ...chat, userId: approverId }))
          throw new ToolFailure('Only the owner can approve a browser site');
        const { sites } = browserConfig(current, route);
        const existing = browserSiteForHostname(match, sites);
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
        if (
          !browserSiteForHostname(match, config().browser?.sites ?? []) &&
          !(await reload())
        )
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
        taskId,
        approverId,
      });
      if (!(await reload()))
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
  kinds,
  log,
  reload,
  workspace,
}: BrowserSiteToolOptions): ToolDefinition {
  return {
    name: 'web.remove_site',
    description:
      'Remove a site from the logged-in browser after the owner says it is not needed. Later web.fetch calls for it are anonymous again.',
    schema: {
      type: 'object',
      properties: { match: { type: 'string' } },
      required: ['match'],
      additionalProperties: false,
    },
    async run(args, { principal, signal, taskId }) {
      if (!isOwner(principal))
        throw new ToolFailure('Only the owner can remove a browser site');
      const match = siteHostname((args as { match: string }).match);
      let removed = false;
      await updateSettings(workspace, kinds, (current) => {
        signal.throwIfAborted();
        const sites = current.browser?.sites;
        if (!sites) return false;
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
          taskId,
          userId: principal.userId,
        });
      if (
        (removed ||
          config().browser?.sites.some((site) => site.match === match)) &&
        !(await reload())
      )
        throw new ToolFailure(
          'The browser site was removed and is waiting for a configuration reload',
        );
      return { status: removed ? 'removed' : 'not_found', match };
    },
  };
}
