import { definePlugin } from '@tsugimori/plugin-sdk';

import { createYtDlpExtractor } from './extract.ts';
import {
  installedYtDlp,
  installYtDlp,
  latestKnown,
  runtimePath,
  versionPattern,
} from './install.ts';

export default definePlugin({
  name: 'yt-dlp',
  workspaceSetup: { label: 'yt-dlp' },
  configSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      enabled: { type: 'boolean' },
      version: { type: 'string', pattern: versionPattern.source },
    },
  },
  install: (ctx, options) =>
    ctx.entry.options?.enabled === false
      ? Promise.resolve(undefined)
      : installYtDlp(ctx, options),
  setupSteps: [
    {
      id: 'install',
      title: 'Install yt-dlp',
      localized: { 'zh-TW': '安裝 yt-dlp' },
      asks: [],
      run: (ctx) => ctx.install(),
    },
  ],
  updateOnStartup: true,
  managedRuntimePaths: (workspace) => [runtimePath(workspace)],
  mediaExtractors: ({ workspace }) => [createYtDlpExtractor(workspace)],
  async checks(ctx) {
    if (ctx.entry.options?.enabled === false) return [];
    const installed = await installedYtDlp(ctx);
    const latest = await latestKnown(ctx.workspace);
    return [
      {
        id: 'yt-dlp',
        title: 'yt-dlp',
        status:
          installed?.version && installed.version === latest ? 'ok' : 'warn',
        detail: installed
          ? `Installed ${installed.version}. ${installed.version === latest ? 'Matches the latest known release.' : latest ? `Latest known release is ${latest}.` : 'Latest release is unknown.'}`
          : 'Managed yt-dlp is unavailable.',
        fix:
          installed?.version && installed.version === latest
            ? undefined
            : { command: ['tsugimori', 'setup', '--upgrade'] },
      },
    ];
  },
});
