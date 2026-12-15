import type { CheckContext, CheckItem, SetupStep } from '@tsugimori/plugin-sdk';

import { credentialKey, linkPart, SetupError } from '@tsugimori/plugin-sdk';

import {
  discordMessages,
  tokenFailure,
  tokenMissing,
  tokenOk,
  unavailable,
} from './messages.ts';
import { createRest, DiscordApi, DiscordError } from './rest.ts';

/**
 * Permissions the invite link asks for: View Channels (1 << 10), Send
 * Messages (1 << 11), Send Messages in Threads (1 << 38), Read Message History
 * (1 << 16), Add Reactions (1 << 6), Attach Files (1 << 15) and Embed Links
 * (1 << 14).
 */
export const invitePermissions =
  (1n << 10n) |
  (1n << 11n) |
  (1n << 38n) |
  (1n << 16n) |
  (1n << 6n) |
  (1n << 15n) |
  (1n << 14n);

export function inviteLink(applicationId: string) {
  return `https://discord.com/oauth2/authorize?client_id=${applicationId}&scope=bot&permissions=${invitePermissions}`;
}

const tokenPattern = /^[\w-]{20,}\.[\w-]{4,}\.[\w-]{20,}$/u;
const snowflake = /^[1-9]\d{16,19}$/u;

export interface BotUser {
  displayName?: string;
  id: string;
  username: string;
}

export async function discordIdentity(
  api: DiscordApi,
  signal: AbortSignal,
): Promise<BotUser> {
  const user = await api.call<{
    global_name?: unknown;
    id?: unknown;
    username?: unknown;
  }>('GET', '/users/@me', { signal });
  if (
    typeof user.id !== 'string' ||
    !snowflake.test(user.id) ||
    typeof user.username !== 'string'
  )
    throw new Error('Discord /users/@me returned an invalid bot identity');
  return {
    id: user.id,
    username: user.username,
    ...(typeof user.global_name === 'string' && {
      displayName: user.global_name,
    }),
  };
}

/** Discord's answer means the token itself is wrong. */
export function invalidToken(error: unknown) {
  return error instanceof DiscordError && error.status === 401;
}

function api(fetch: typeof globalThis.fetch, token: string) {
  return new DiscordApi(createRest(fetch, token));
}

export async function discordChecks(ctx: CheckContext): Promise<CheckItem[]> {
  const key =
    'tokenEnv' in ctx.entry && typeof ctx.entry.tokenEnv === 'string'
      ? ctx.entry.tokenEnv
      : undefined;
  const token = key ? ctx.credential(key) : undefined;
  if (!token) return [tokenMissing];
  // The adapter's start reports a refused token itself.
  if (ctx.startup) return [];
  try {
    await discordIdentity(api(ctx.fetch, token), AbortSignal.timeout(8_000));
    return [tokenOk];
  } catch (error) {
    return [
      invalidToken(error)
        ? { ...tokenFailure, error }
        : { ...unavailable, error },
    ];
  }
}

export const discordSetup: SetupStep[] = [
  {
    id: 'token',
    supportsDelegatedLogin: true,
    title: 'Verify Discord bot token',
    localized: { 'zh-TW': '驗證 Discord 機器人權杖' },
    asks: [
      { text: 'Bot token', localized: { 'zh-TW': '機器人權杖' }, secret: true },
    ],
    saves: {
      text: 'saves the verified bot token in the instance’s private home',
      localized: { 'zh-TW': '將通過驗證的機器人權杖儲存至執行個體的私有目錄' },
    },
    async run(ctx) {
      const m = discordMessages[ctx.locale ?? 'en'].setup;
      const token = (await ctx.prompt({ secret: true, text: m.token })).trim();
      if (!tokenPattern.test(token)) throw new SetupError(m.invalidToken);
      try {
        const bot = await discordIdentity(
          api(ctx.fetch, token),
          AbortSignal.any([ctx.signal, AbortSignal.timeout(8_000)]),
        );
        ctx.record('discord.setup_identity', { botId: bot.id });
      } catch (error) {
        ctx.signal.throwIfAborted();
        throw new SetupError(
          invalidToken(error) ? m.rejectedToken : m.unavailable,
          { cause: error },
        );
      }
      const tokenEnv = credentialKey('DISCORD_BOT_TOKEN', ctx.entry.id);
      ctx.writeCredential(tokenEnv, token);
      ctx.writeConfig({ entry: { tokenEnv } });
    },
  },
  {
    id: 'owner',
    setsOwner: true,
    title: 'Set Discord owner',
    localized: { 'zh-TW': '設定 Discord 主人' },
    asks: [
      {
        text: 'Owner’s Discord user ID',
        localized: { 'zh-TW': '主人的 Discord 使用者 ID' },
      },
    ],
    async run(ctx) {
      const m = discordMessages[ctx.locale ?? 'en'].setup;
      const ownerId = (await ctx.prompt({ text: m.owner })).trim();
      if (!snowflake.test(ownerId)) throw new SetupError(m.invalidOwner);
      ctx.writeConfig({ ownerId });
    },
  },
  {
    id: 'invite',
    title: 'Invite the Discord bot',
    localized: { 'zh-TW': '邀請 Discord 機器人' },
    asks: [],
    async run(ctx) {
      const m = discordMessages[ctx.locale ?? 'en'].setup;
      const key =
        'tokenEnv' in ctx.entry && typeof ctx.entry.tokenEnv === 'string'
          ? ctx.entry.tokenEnv
          : undefined;
      const token = key ? ctx.credential(key) : undefined;
      let applicationId: unknown;
      try {
        if (!token) throw new Error('The Discord bot token is not saved');
        applicationId = (
          await api(ctx.fetch, token).call<{ id?: unknown }>(
            'GET',
            '/applications/@me',
            {
              signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(8_000)]),
            },
          )
        ).id;
      } catch (error) {
        ctx.signal.throwIfAborted();
        throw new SetupError(m.inviteFailed, { cause: error });
      }
      if (typeof applicationId !== 'string' || !snowflake.test(applicationId))
        throw new SetupError(m.inviteFailed);
      await ctx.show(`${m.invite} ${linkPart(inviteLink(applicationId))}`);
    },
  },
];
