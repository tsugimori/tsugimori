import type {
  IngressProvider,
  IngressProviderContext,
} from '@tsugimori/plugin-sdk';

import {
  definePlugin,
  ingressEmailPattern,
  ingressIdentityHeader,
  IngressProviderError,
  serviceTokenPattern,
  SetupError,
  yesNoChoices,
} from '@tsugimori/plugin-sdk';

function validHeader(value: string) {
  return (
    /^[!#$%&'*+.^_`|~0-9a-z-]+$/.test(value) &&
    ![
      ingressIdentityHeader,
      'host',
      'origin',
      'cookie',
      'authorization',
      'connection',
      'forwarded',
    ].includes(value) &&
    !value.startsWith('x-forwarded-')
  );
}

export function reverseProxyProvider(): IngressProvider {
  let header: string | undefined;
  let ownerEmail: string | undefined;
  return {
    id: 'reverse-proxy',
    audiences(config) {
      const name =
        config['reverse-proxy']?.restricted?.identityHeader.toLowerCase();
      return name && validHeader(name)
        ? ['public', 'link', 'restricted']
        : ['public', 'link'];
    },
    async start(ctx: IngressProviderContext) {
      const name =
        ctx.config['reverse-proxy']?.restricted?.identityHeader.toLowerCase();
      header = name && validHeader(name) ? name : undefined;
      ownerEmail = ctx.config.owner?.email;
    },
    async stop() {
      header = undefined;
      ownerEmail = undefined;
    },
    async ensure({ hostname, audience, allow }) {
      if (
        audience === 'restricted' &&
        (!header ||
          allow.some(
            (id) =>
              (id === 'owner' && !ownerEmail) || serviceTokenPattern.test(id),
          ))
      )
        throw new IngressProviderError(
          'reverse_proxy_identity',
          'The reverse proxy requires a verified email for each restricted identity.',
        );
      if (!hostname)
        throw new IngressProviderError(
          'not_configured',
          'Configure an endpoint hostname.',
        );
      return { url: 'https://' + hostname };
    },
    async remove() {},
    async verify(req) {
      const value = header ? req.headers[header] : undefined;
      if (
        typeof value === 'string' &&
        !value.includes(',') &&
        ingressEmailPattern.test(value)
      )
        return { email: value.toLowerCase() };
    },
    async checks(ctx) {
      const name =
        ctx.config['reverse-proxy']?.restricted?.identityHeader.toLowerCase();
      if (name && !validHeader(name))
        return [
          {
            id: 'reverse-proxy-identity-header',
            title: 'Reverse proxy identity header',
            detail:
              'Configure a dedicated header set by the authenticated reverse proxy.',
            status: 'fail',
          },
        ];
      return [];
    },
    setupSteps: [
      {
        id: 'reverse-proxy-authentication',
        title: 'Configure reverse proxy authentication',
        async run(ctx) {
          const authenticated = await ctx.prompt({
            text: 'Does your loopback reverse proxy authenticate requests for restricted endpoints?',
            choices: yesNoChoices,
          });
          let settings: NonNullable<typeof ctx.ingress>['reverse-proxy'] = {};
          if (authenticated === 'yes') {
            const identityHeader = (
              await ctx.prompt({
                text: 'Header your proxy sets to the authenticated email address',
              })
            )
              .trim()
              .toLowerCase();
            if (!validHeader(identityHeader))
              throw new SetupError('Enter a dedicated HTTP identity header.');
            settings = { restricted: { identityHeader } };
          }
          const confirmed = await ctx.prompt({
            text: 'Confirm that your reverse proxy preserves Host and forwards to the loopback ingress router.',
            choices: yesNoChoices,
          });
          if (confirmed !== 'yes')
            throw new SetupError('Reverse proxy setup was not confirmed.');
          ctx.writeConfig({ ingress: { 'reverse-proxy': settings } });
        },
      },
    ],
  };
}

export default function reverseProxy() {
  return definePlugin({
    name: 'ingress-reverse-proxy',
    ingressProviders: [reverseProxyProvider()],
  });
}
