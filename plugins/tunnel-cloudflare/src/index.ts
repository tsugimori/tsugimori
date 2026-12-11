import { definePlugin } from '@tsugimori/plugin-sdk';

import { cloudflareProvider } from './provider.ts';

export default function cloudflare() {
  return definePlugin({
    name: 'tunnel-cloudflare',
    // The provider's own cloudflared check reports it where it is used.
    hostPrograms: [
      {
        program: 'cloudflared',
        // From Cloudflare's package repository; Debian does not ship it.
        debian: 'cloudflared',
        required: false,
        installUrl:
          'https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/',
        features: [
          {
            en: 'Cloudflare Quick Tunnel previews',
            'zh-TW': 'Cloudflare 快速通道預覽',
          },
        ],
      },
    ],
    ingressProviders: [cloudflareProvider()],
  });
}
