import { definePlugin } from '@tsugimori/plugin-sdk';

import { cloudflareProvider } from './provider.ts';

export default function cloudflare() {
  return definePlugin({
    name: 'tunnel-cloudflare',
    ingressProviders: [cloudflareProvider()],
  });
}
