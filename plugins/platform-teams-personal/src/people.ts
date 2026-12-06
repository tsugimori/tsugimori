import type { teamsPersonalSession } from './auth.ts';

import { propertyList } from './inbound.ts';
import { mri, object, readJson, request, string } from './wire.ts';

type Data = Record<string, unknown>;

// Same query the web client sends when it resolves people by MRI.
const fetchPath =
  '/beta/users/fetch?isMailAddress=false&enableGuest=true&skypeTeamsInfo=true&canBeSmtpAddress=false&includeIBBarredUsers=false&includeDisabledAccounts=false&ggEnabled=true';
const profileTtlMs = 24 * 60 * 60 * 1000;
const failureTtlMs = 10 * 60 * 1000;
const lookupTimeoutMs = 5_000;
const maxEntries = 5_000;

function cleanName(value: unknown) {
  const name = string(value)
    ?.replace(/[\s\p{Cc}]+/gu, ' ')
    .trim()
    .slice(0, 200);
  return name || undefined;
}

function remember<T>(map: Map<string, T>, key: string, value: T) {
  map.delete(key);
  map.set(key, value);
  if (map.size > maxEntries) map.delete(map.keys().next().value!);
}

/**
 * Resolves account names for MRIs. Names other people's clients put in
 * mentions come first, then the people service, then the sender's own label.
 */
export function teamsPeople(
  fetch: typeof globalThis.fetch,
  auth: Pick<
    ReturnType<typeof teamsPersonalSession>,
    'get' | 'getMt' | 'invalidateMt'
  >,
  logError?: (event: string, error: unknown) => void,
  now = Date.now,
) {
  const mentioned = new Map<string, string>();
  const profiles = new Map<string, { expiresAt: number; name?: string }>();
  const pending = new Map<string, Promise<string | undefined>>();

  async function lookup(id: string, signal: AbortSignal) {
    const deadline = AbortSignal.any([
      signal,
      AbortSignal.timeout(lookupTimeoutMs),
    ]);
    const [chat, mt] = await Promise.all([auth.get(), auth.getMt()]);
    const response = await request(
      fetch,
      `${chat.middleTier ?? 'https://teams.live.com/api/mt'}${fetchPath}`,
      {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${mt.token}`,
          'Content-Type': 'application/json;charset=UTF-8',
          'x-skypetoken': chat.token,
        },
        body: JSON.stringify([id]),
      },
      deadline,
    );
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401) auth.invalidateMt(mt.token);
      throw new Error(`Teams people lookup failed (HTTP ${response.status})`);
    }
    const data = await readJson(response);
    const list = Array.isArray(data.value)
      ? data.value
      : Array.isArray(data.resolvedUsers)
        ? data.resolvedUsers
        : [];
    for (const value of list) {
      const user = object(value);
      if (!user || mri(user.mri) !== id) continue;
      return (
        cleanName(user.displayName) ??
        cleanName(
          [string(user.givenName), string(user.surname)]
            .filter(Boolean)
            .join(' '),
        )
      );
    }
  }

  function profileName(id: string, signal: AbortSignal) {
    const cached = profiles.get(id);
    if (cached && cached.expiresAt > now()) return Promise.resolve(cached.name);
    let running = pending.get(id);
    if (!running) {
      running = lookup(id, signal)
        .then(
          (name) => {
            remember(profiles, id, {
              name,
              expiresAt: now() + (name ? profileTtlMs : failureTtlMs),
            });
            return name;
          },
          (error: unknown) => {
            if (signal.aborted) throw error;
            logError?.('teams_personal.people_lookup_failed', error);
            remember(profiles, id, { expiresAt: now() + failureTtlMs });
            return undefined;
          },
        )
        .finally(() => pending.delete(id));
      pending.set(id, running);
    }
    return running;
  }

  return {
    /** Learns names from the mentions in a raw message. */
    observe(raw: Data, account: string) {
      const properties = object(raw.properties);
      for (const item of propertyList(properties?.mentions)) {
        const id = mri(item.mri);
        const name = cleanName(item.displayName);
        if (id && name && id !== account) remember(mentioned, id, name);
      }
    },
    async name(id: string, fallback: string, signal: AbortSignal) {
      return mentioned.get(id) ?? (await profileName(id, signal)) ?? fallback;
    },
  };
}
