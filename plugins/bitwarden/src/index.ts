import type {
  CheckContext,
  SetupStep,
  ToolDefinition,
} from '@tsugimori/plugin-sdk';

import {
  credentialDirectory,
  definePlugin,
  SetupError,
  ToolFailure,
} from '@tsugimori/plugin-sdk';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';

import {
  Bitwarden,
  credentialNames,
  managedBinary,
  runtimePath,
  validCredential,
} from './client.ts';

const clients = new Map<string, Bitwarden>();
const setupQuestions = {
  client_id: {
    text: 'Enter the Bitwarden API client_id.',
    localized: { 'zh-TW': '請輸入 Bitwarden API 的 client_id。' },
  },
  client_secret: {
    text: 'Enter the Bitwarden API client_secret.',
    localized: { 'zh-TW': '請輸入 Bitwarden API 的 client_secret。' },
  },
  password: {
    text: 'Enter the Bitwarden master password.',
    localized: { 'zh-TW': '請輸入 Bitwarden 主密碼。' },
  },
};

async function install(
  ctx: CheckContext,
  { signal, upgrade }: { signal?: AbortSignal; upgrade: boolean },
): Promise<undefined> {
  if (!upgrade && existsSync(managedBinary(ctx.workspace))) return;
  try {
    const location = runtimePath(ctx.workspace);
    await mkdir(resolve(location, '..'), { recursive: true, mode: 0o700 });
    const directory = await credentialDirectory(ctx.workspace, location)(true);
    const result = await ctx.runCommand(
      [
        'npm',
        'install',
        '--prefix',
        directory,
        '--no-audit',
        '--no-fund',
        '--workspaces=false',
        '@bitwarden/cli',
      ],
      { signal, timeoutMs: 240_000 },
    );
    if (result.exitCode === 0 && existsSync(managedBinary(ctx.workspace)))
      return;
  } catch {
    signal?.throwIfAborted();
  }
  throw new SetupError('Could not install the Bitwarden CLI.');
}

const setupSteps: SetupStep[] = [
  {
    id: 'install',
    title: 'Install the Bitwarden CLI',
    localized: { 'zh-TW': '安裝 Bitwarden CLI' },
    asks: [],
    run: (ctx) => ctx.install(),
  },
  {
    id: 'bitwarden',
    title: 'Set up Bitwarden credentials',
    localized: { 'zh-TW': '設定 Bitwarden 憑證' },
    asks: credentialNames.map((name) => ({
      ...setupQuestions[name],
      secret: true,
    })),
    saves: {
      text: 'Bitwarden credentials',
      localized: { 'zh-TW': 'Bitwarden 憑證' },
    },
    async run(ctx) {
      const invalid =
        ctx.locale === 'zh-TW'
          ? 'Bitwarden 憑證不得為空白。'
          : 'Bitwarden credentials must be non-empty text.';
      for (const name of credentialNames) {
        const { text, localized } = setupQuestions[name];
        const answer = await ctx.prompt({
          secret: true,
          text: ctx.locale === 'zh-TW' ? localized['zh-TW'] : text,
        });
        const value = name === 'password' ? answer : answer.trim();
        if (!validCredential(value)) throw new SetupError(invalid);
        ctx.writeCredential(name, value);
      }
    },
  },
];

function loginTool(
  client: Bitwarden,
  server: string | undefined,
  warn: (step: string, reason: string) => void,
): ToolDefinition {
  return {
    name: 'web.login',
    description:
      'Submit a Bitwarden login on the configured HTTPS site in this task’s current persistent browser tab. Open the sign-in page with web.browse first. If multiple usernames are returned, call again with one of them. Call again on the next page if sign-in uses two steps.',
    schema: {
      type: 'object',
      properties: { username: { type: 'string' } },
      additionalProperties: false,
    },
    async run(args, { browser, signal: parent }) {
      const { username } = args as { username?: string };
      if (!browser)
        throw new ToolFailure(
          'Open a persistent browser tab with web.browse first',
        );
      const signal = AbortSignal.any([parent, AbortSignal.timeout(40_000)]);
      try {
        const tab = await browser.current(signal);
        if (!tab)
          throw new ToolFailure(
            'Open a configured HTTPS site with web.browse first',
          );
        const { origin } = tab;
        const logins = await client.list(origin, server, signal, warn);
        const passwords = logins.flatMap(({ password }) =>
          password ? [password] : [],
        );
        browser.redact(passwords);
        if (username === undefined && logins.length > 1) {
          const usernames = logins
            .map(({ username }) => username ?? '')
            .filter(
              (name) => !passwords.some((password) => name.includes(password)),
            );
          return { usernames: [...new Set(usernames)] };
        }
        const selected =
          username === undefined
            ? logins[0]
            : logins.find((login) => (login.username ?? '') === username);
        if (!selected) throw new ToolFailure(`No vault item for ${origin}`);
        return await browser.fillCredentials(selected, {
          origin,
          signal,
          submit: true,
        });
      } catch (error) {
        parent.throwIfAborted();
        if (error instanceof ToolFailure) throw error;
        if (signal.aborted) throw new ToolFailure('Browser login timed out');
        throw new ToolFailure('Browser login could not be submitted');
      }
    },
  };
}

export default definePlugin({
  name: 'bitwarden',
  workspaceSetup: { label: 'Bitwarden' },
  configSchema: {
    type: 'object',
    additionalProperties: false,
    properties: { server: { type: 'string', format: 'https-server-url' } },
  },
  credentialNames: () => credentialNames,
  install,
  managedRuntimePaths: (workspace) => [runtimePath(workspace)],
  setupSteps,
  setupComplete: {
    title: 'Finish Bitwarden setup',
    localized: { 'zh-TW': '完成 Bitwarden 設定' },
    asks: [],
    run: ({ locale }) =>
      locale === 'zh-TW'
        ? '已儲存 Bitwarden 憑證。'
        : 'Bitwarden credentials saved.',
  },
  async createTools({ browser, options, warn, workspace }) {
    if (!browser) return [];
    let client = clients.get(workspace);
    if (!client) {
      client = new Bitwarden(workspace);
      clients.set(workspace, client);
    }
    if (!(await client.configured())) return [];
    return [
      loginTool(
        client,
        typeof options.server === 'string' ? options.server : undefined,
        warn,
      ),
    ];
  },
});
