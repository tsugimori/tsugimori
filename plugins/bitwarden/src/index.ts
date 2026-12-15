import type {
  SetupStep,
  ToolContext,
  ToolDefinition,
  WorkspaceToolContext,
} from '@tsugimori/plugin-sdk';

import {
  definePlugin,
  linkPart,
  SetupError,
  ToolFailure,
} from '@tsugimori/plugin-sdk';

import type { BitwardenOptions, VaultOptions } from './client.ts';

import { Bitwarden, credentialNames, validCredential } from './client.ts';
import {
  installBitwarden,
  pinnedVersion,
  runtimePath,
  versionPattern,
} from './install.ts';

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

type IsOwner = WorkspaceToolContext['isOwner'];

/**
 * Only the owner's turn may fill vault passwords into a page: a member's turn
 * could otherwise open a change-password form and submit the vault password as
 * the current one. The check runs before the vault or the page is touched.
 */
function requireOwner(isOwner: IsOwner, { principal }: ToolContext) {
  if (!isOwner(principal))
    throw new ToolFailure(
      'Signing in or signing up on this site must happen in the owner’s turn. Tell the user that this site is not signed in yet and that the owner needs to sign in. Do not fill a username or password with web.act instead.',
    );
}

const ownerOnly =
  'Only works in the owner’s turn; in any other turn it refuses.';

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

/** Bitwarden's US web vault, used when the instance names no other server. */
const defaultVault = 'https://vault.bitwarden.com';

/** Where the personal API key is shown, in the web vault of the configured server. */
function apiKeyHint(server: unknown, locale: 'en' | 'zh-TW') {
  const vault = typeof server === 'string' ? server : defaultVault;
  return locale === 'zh-TW'
    ? `可在網頁版密碼庫 ${linkPart(vault)} 的 Settings → Security → Keys 選擇 View API key 取得。`
    : `Find it in the web vault at ${linkPart(vault)}: Settings → Security → Keys → View API key.`;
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
      const locale = ctx.locale ?? 'en';
      const { invalid } = messages[locale];
      for (const name of credentialNames) {
        const { text, localized } = setupQuestions[name];
        const question = locale === 'zh-TW' ? localized['zh-TW'] : text;
        const answer = await ctx.prompt({
          secret: true,
          text:
            name === 'client_id'
              ? `${question} ${apiKeyHint(ctx.entry.options?.server, locale)}`
              : question,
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
  vault: VaultOptions,
  isOwner: IsOwner,
): ToolDefinition {
  return {
    name: 'web.login',
    deferred: {
      summary:
        'Owner only. Sign in to a site with the saved Bitwarden login in the current browser tab (e.g. "log in to the site", "sign in with my account").',
    },
    details: { redactResultUrls: true },
    description: `${ownerOnly} Submit a Bitwarden login on the configured HTTPS site in this task’s current persistent browser tab. Open the sign-in page with web.browse first. If the site has no saved login, stop and tell the owner the site is not signed in. Offer sign-up (web.signup), handoff (web.handoff), or removal if not needed (web.remove_site). Use web.signup only if the owner chooses it. Do not retry the site in any task until the owner answers. If multiple usernames are returned, call again with one of them. Call again on the next page if sign-in uses two steps. Call again on the two-factor page to fill the TOTP code when the vault item has one. Pass the same username again if multiple items match.`,
    schema: {
      type: 'object',
      properties: { username: { type: 'string' } },
      additionalProperties: false,
    },
    async run(args, task) {
      requireOwner(isOwner, task);
      const { getService, signal: parent } = task;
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

function signupTool(
  client: Bitwarden,
  vault: VaultOptions,
  isOwner: IsOwner,
): ToolDefinition {
  return {
    name: 'web.signup',
    deferred: {
      summary:
        'Owner only. Create and save a password on a sign-up page (e.g. "make an account there", "register on that site").',
    },
    description: `${ownerOnly} Create an account password on a sign-up page. Generates a strong password, saves it in Bitwarden with the username, and fills the new-password and any confirmation field without submitting. Use web.act to finish the form and web.login afterwards to sign in. Never ask the user for a password.`,
    schema: {
      type: 'object',
      properties: {
        username: { type: 'string', minLength: 1, maxLength: 200 },
      },
      required: ['username'],
      additionalProperties: false,
    },
    async run(args, task) {
      requireOwner(isOwner, task);
      const { getService, signal: parent } = task;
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

/** Tests pass a fake CLI runner or clock; the default plugin uses the real ones. */
export function createBitwardenPlugin(clientOptions: BitwardenOptions = {}) {
  const clients = new Map<string, Bitwarden>();
  const missingProvider = new WeakSet<Bitwarden>();
  return definePlugin({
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
      isOwner,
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
        client = new Bitwarden(workspace, clientOptions);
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
      return [
        loginTool(client, vault, isOwner),
        signupTool(client, vault, isOwner),
      ];
    },
  });
}

export default createBitwardenPlugin();
