import type { SetupStep, ToolDefinition } from '@tsugimori/plugin-sdk';

import { definePlugin, SetupError, ToolFailure } from '@tsugimori/plugin-sdk';

import type { VaultOptions } from './client.ts';

import { Bitwarden, credentialNames, validCredential } from './client.ts';
import {
  installBitwarden,
  pinnedVersion,
  runtimePath,
  versionPattern,
} from './install.ts';

const clients = new Map<string, Bitwarden>();
const missingProvider = new WeakSet<Bitwarden>();
const messages = {
  en: {
    invalid: 'Bitwarden credentials must be non-empty text.',
    saved: 'Bitwarden credentials saved.',
  },
  'zh-TW': {
    invalid: 'Bitwarden 憑證不得為空白。',
    saved: '已儲存 Bitwarden 憑證。',
  },
};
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
      const { invalid } = messages[ctx.locale ?? 'en'];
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

function loginTool(client: Bitwarden, vault: VaultOptions): ToolDefinition {
  return {
    name: 'web.login',
    details: { redactResultUrls: true },
    description:
      'Submit a Bitwarden login on the configured HTTPS site in this task’s current persistent browser tab. Open the sign-in page with web.browse first. If the site has no saved login, stop and tell the owner the site is not signed in. Offer sign-up (web.signup), handoff (web.handoff), or removal if not needed (web.remove_site). Use web.signup only if the owner chooses it. Do not retry the site in any task until the owner answers. If multiple usernames are returned, call again with one of them. Call again on the next page if sign-in uses two steps. Call again on the two-factor page to fill the TOTP code when the vault item has one. Pass the same username again if multiple items match.',
    schema: {
      type: 'object',
      properties: { username: { type: 'string' } },
      additionalProperties: false,
    },
    async run(args, { getService, signal: parent }) {
      const { username } = args as { username?: string };
      const browser = getService?.('browser.credentials');
      if (!browser)
        throw new ToolFailure(
          'Bitwarden requires the browser.credentials service',
        );
      const signal = AbortSignal.any([parent, AbortSignal.timeout(40_000)]);
      try {
        const tab = await browser.current(signal);
        if (!tab)
          throw new ToolFailure(
            'Open a configured HTTPS site with web.browse first',
          );
        const { origin } = tab;
        const logins = await client.list(origin, vault, signal);
        const passwords = logins.flatMap(({ password }) =>
          password ? [password] : [],
        );
        browser.redact(passwords);
        if (username === undefined && logins.length > 1) {
          const secrets = [
            ...passwords,
            ...logins.flatMap(({ totp }) => (totp ? [totp] : [])),
          ];
          const usernames = logins
            .map(({ username }) => username ?? '')
            .filter((name) => !secrets.some((secret) => name.includes(secret)));
          return { usernames: [...new Set(usernames)] };
        }
        const selected =
          username === undefined
            ? logins[0]
            : logins.find((login) => (login.username ?? '') === username);
        if (!selected) throw new ToolFailure(`No vault item for ${origin}`);
        return await browser.fillCredentials(
          { password: selected.password, username: selected.username },
          {
            getTotp: (active) => client.getTotp(selected, vault, active),
            origin,
            signal,
            submit: true,
          },
        );
      } catch (error) {
        parent.throwIfAborted();
        if (error instanceof ToolFailure) throw error;
        if (signal.aborted) throw new ToolFailure('Browser login timed out');
        throw new ToolFailure('Browser login could not be submitted', {
          cause: error,
        });
      }
    },
  };
}

function signupTool(client: Bitwarden, vault: VaultOptions): ToolDefinition {
  return {
    name: 'web.signup',
    description:
      'Create an account password on a sign-up page. Generates a strong password, saves it in Bitwarden with the username, and fills the new-password and any confirmation field without submitting. Use web.act to finish the form and web.login afterwards to sign in. Never ask the user for a password.',
    schema: {
      type: 'object',
      properties: {
        username: { type: 'string', minLength: 1, maxLength: 200 },
      },
      required: ['username'],
      additionalProperties: false,
    },
    async run(args, { getService, signal: parent }) {
      const { username } = args as { username: string };
      const browser = getService?.('browser.credentials');
      if (!browser)
        throw new ToolFailure(
          'Bitwarden requires the browser.credentials service',
        );
      const signal = AbortSignal.any([parent, AbortSignal.timeout(40_000)]);
      let saved = false;
      try {
        const tab = await browser.current(signal);
        if (!tab)
          throw new ToolFailure(
            'Open a configured HTTPS site with web.browse first',
          );
        const { origin } = tab;
        const newPassword = await client.signup(
          origin,
          username,
          vault,
          signal,
          () => browser.checkNewPassword(origin, signal),
          (password) => browser.redact([password]),
        );
        saved = true;
        const { filled } = await browser.fillCredentials(
          { newPassword, username },
          { origin, signal, submit: false },
        );
        return { filled, saved: true };
      } catch (error) {
        parent.throwIfAborted();
        const message =
          error instanceof ToolFailure
            ? error.message
            : signal.aborted
              ? 'Browser signup timed out'
              : 'Browser signup could not be completed';
        if (saved)
          throw new ToolFailure(
            `${message} The vault item is saved (saved: true). Use web.login next time.`,
          );
        if (error instanceof ToolFailure) throw error;
        throw new ToolFailure(message, { cause: error });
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
    properties: {
      server: { type: 'string', format: 'https-server-url' },
      version: { type: 'string', pattern: versionPattern.source },
    },
  },
  credentialNames: () => credentialNames,
  install: installBitwarden,
  managedRuntimePaths: (workspace) => [runtimePath(workspace)],
  setupSteps,
  setupComplete: {
    title: 'Finish Bitwarden setup',
    localized: { 'zh-TW': '完成 Bitwarden 設定' },
    asks: [],
    run: ({ locale }) => messages[locale ?? 'en'].saved,
  },
  async createTools({
    hasService,
    logError,
    options,
    runtimeDir,
    warn,
    webAllowed,
    workspace,
  }) {
    if (!webAllowed) return [];
    let client = clients.get(workspace);
    if (!client) {
      client = new Bitwarden(workspace);
      clients.set(workspace, client);
    }
    if (!(await client.configured())) return [];
    if (!hasService('browser.credentials')) {
      if (!missingProvider.has(client)) {
        missingProvider.add(client);
        warn(
          'browser.credentials',
          'Bitwarden tools require the browser.credentials service',
        );
      }
      return [];
    }
    missingProvider.delete(client);
    const vault = {
      runtimeDir,
      server: typeof options.server === 'string' ? options.server : undefined,
      version: pinnedVersion(options.version),
      logError,
      warn,
    };
    return [loginTool(client, vault), signupTool(client, vault)];
  },
});
