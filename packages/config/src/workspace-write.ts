import {
  credentialStore,
  namedCredentialStore,
  parseWebhookListen,
} from '@tsugimori/plugin-sdk';
import { randomUUID } from 'node:crypto';
import { lstat, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import type { Config, PluginKinds } from './index.ts';

import { ConfigError, configFilename, parseConfig } from './index.ts';

const updates = new Map<string, Promise<unknown>>();

async function queueUpdate<T>(path: string, update: () => Promise<T>) {
  const pending = (updates.get(path) ?? Promise.resolve()).then(update);
  const tail = pending.catch(() => {});
  updates.set(path, tail);
  try {
    return await pending;
  } finally {
    if (updates.get(path) === tail) updates.delete(path);
  }
}

function isOptions(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function options(value: unknown): Record<string, unknown> {
  return isOptions(value) ? value : {};
}

function legacyHostname(value: unknown) {
  const url = typeof value === 'string' ? URL.parse(value) : null;
  return url?.protocol === 'https:' && !url.username && !url.password
    ? url.hostname
    : undefined;
}

function migrate(
  contents: string,
  warn = (message: string) => process.emitWarning(message),
) {
  let value: unknown;
  try {
    value = JSON.parse(contents);
  } catch {
    return;
  }
  if (!isOptions(value)) return;
  const { browser, plugins, webhooks, ...rest } = value;
  if (plugins !== undefined && !isOptions(plugins)) return;

  const entries = { ...plugins };
  const browserName = 'browser-chromium';
  const handoffName = 'handoff-selkies';
  let browserOptions = entries[browserName];
  const hasLegacyBrowser = Object.hasOwn(value, 'browser');
  if (hasLegacyBrowser) {
    if (
      !isOptions(browser) ||
      (browserOptions !== undefined && !isOptions(browserOptions))
    )
      return;
    browserOptions = { ...browser, ...browserOptions, enabled: true };
    entries[browserName] = browserOptions;
  }
  if (
    isOptions(browserOptions) &&
    Object.hasOwn(browserOptions, 'controlUrl')
  ) {
    const handoff = entries[handoffName];
    if (handoff !== undefined && !isOptions(handoff)) return;
    const { controlUrl, ...remaining } = browserOptions;
    entries[browserName] = remaining;
    entries[handoffName] = {
      controlUrl,
      display: remaining.display,
      ...handoff,
      enabled: true,
    };
  }

  const legacyHooks = options(webhooks);
  const preview = options(rest.preview);
  const { named, ...previewOptions } = preview;
  const legacyPreview = options(named);
  const web = options(rest.web);
  const pluginWeb = options(entries.web);
  const accessKeys = [
    'accessTeam',
    'accessAud',
    'ownerEmail',
    'ownerSub',
    'viewerEmails',
    'viewerServiceTokens',
  ];
  const webAccess = Object.fromEntries(
    accessKeys.map((key) => [key, pluginWeb[key] ?? web[key]]),
  );
  const migratedWeb = accessKeys.some(
    (key) => Object.hasOwn(web, key) || Object.hasOwn(pluginWeb, key),
  );
  const handoff = options(entries[handoffName]);
  const legacyControl = Object.hasOwn(handoff, 'controlUrl');
  const platforms = Array.isArray(rest.platforms)
    ? rest.platforms.map(options)
    : [];
  const legacyLine = platforms.filter(
    (entry) =>
      entry.kind === 'line' &&
      (Object.hasOwn(entry, 'listen') || Object.hasOwn(entry, 'publicUrl')),
  );
  const legacyListen = legacyLine.find(
    ({ listen }) =>
      typeof listen === 'string' &&
      listen !== '127.0.0.1:8789' &&
      parseWebhookListen(listen),
  )?.listen;
  if (
    !webhooks &&
    !named &&
    !migratedWeb &&
    !legacyControl &&
    legacyLine.length === 0
  )
    return hasLegacyBrowser
      ? JSON.stringify({ ...rest, plugins: entries }, null, 2) + '\n'
      : undefined;

  if (named) rest.preview = previewOptions;
  if (migratedWeb) {
    const remaining = (source: Record<string, unknown>) =>
      Object.fromEntries(
        Object.entries(source).filter(([key]) => !accessKeys.includes(key)),
      );
    if (rest.web || entries.web)
      rest.web = { ...remaining(pluginWeb), ...remaining(web) };
    delete entries.web;
  }
  if (legacyControl) {
    const remaining = { ...handoff };
    delete remaining.controlUrl;
    entries[handoffName] = remaining;
  }
  if (legacyLine.length)
    rest.platforms = platforms.map((entry) => {
      if (!legacyLine.includes(entry)) return entry;
      const remaining = { ...entry };
      delete remaining.listen;
      delete remaining.publicUrl;
      return remaining;
    });

  const existing = options(rest.ingress);
  const { hostname: hookHostname, ...hookCloudflare } = options(
    legacyHooks.cloudflare,
  );
  const hostname = hookHostname ?? legacyHostname(legacyHooks.publicBaseUrl);
  const controlHostname = legacyHostname(handoff.controlUrl);
  const endpoints = options(existing.endpoints);
  const webAllow = [
    'owner',
    ...(Array.isArray(webAccess.viewerEmails) ? webAccess.viewerEmails : []),
    ...(Array.isArray(webAccess.viewerServiceTokens)
      ? webAccess.viewerServiceTokens
      : []),
  ];
  const populated = (source: Record<string, unknown>) =>
    Object.fromEntries(
      Object.entries(source).filter(([, value]) => value !== undefined),
    );
  if (hostname)
    endpoints.webhooks = { hostname, ...options(endpoints.webhooks) };
  if (controlHostname)
    endpoints['handoff.control'] = {
      hostname: controlHostname,
      ...options(endpoints['handoff.control']),
    };
  if (migratedWeb)
    endpoints.web = {
      allow: [...new Set(webAllow)],
      ...options(endpoints.web),
    };
  const cloudflare = populated({
    zoneId: legacyPreview.zoneId,
    tunnelId: legacyPreview.tunnelId,
    previewDomain: legacyPreview.domain,
    tokenEnv: legacyPreview.tokenEnv,
    accessTeam: webAccess.accessTeam ?? legacyPreview.accessTeam,
    ...hookCloudflare,
    ...(legacyHooks.provider === 'cloudflare' && {
      tokenEnv: hookCloudflare.tokenEnv ?? 'CLOUDFLARE_API_TOKEN',
    }),
    ...options(existing.cloudflare),
  });
  if (
    (webAccess.ownerEmail || webAccess.ownerSub) &&
    (legacyPreview.ownerEmail || legacyPreview.ownerSub) &&
    (String(webAccess.ownerEmail ?? '').toLowerCase() !==
      String(legacyPreview.ownerEmail ?? '').toLowerCase() ||
      webAccess.ownerSub !== legacyPreview.ownerSub)
  )
    warn(
      'Ingress owner identities differed in the web and preview configuration. Kept the web values.',
    );
  const owner = populated({
    ...(webAccess.ownerEmail || webAccess.ownerSub
      ? { email: webAccess.ownerEmail, sub: webAccess.ownerSub }
      : { email: legacyPreview.ownerEmail, sub: legacyPreview.ownerSub }),
    ...options(existing.owner),
  });
  const provider =
    existing.provider ??
    (legacyHooks.provider === 'cloudflare'
      ? 'cloudflare'
      : webhooks
        ? 'reverse-proxy'
        : named || rest.preview || webAccess.accessTeam
          ? 'cloudflare'
          : 'reverse-proxy');
  if (
    provider === 'reverse-proxy' &&
    !Object.hasOwn(entries, 'ingress-reverse-proxy')
  )
    entries['ingress-reverse-proxy'] = { enabled: true };
  rest.ingress = populated({
    ...existing,
    provider,
    owner,
    endpoints,
    listen: existing.listen ?? legacyPreview.listen,
    webhookListen: existing.webhookListen ?? legacyHooks.listen ?? legacyListen,
    ...(Object.keys(cloudflare).length && { cloudflare }),
  });
  return JSON.stringify({ ...rest, plugins: entries }, null, 2) + '\n';
}

export async function readSettings(
  workspace: string,
  kinds: PluginKinds,
  warn?: (message: string) => void,
) {
  const path = resolve(workspace, configFilename);
  const contents = await readFile(path, 'utf8');
  if (
    !migrate(contents, () => {}) &&
    !(await legacyCredentialsExist(workspace))
  )
    return parseConfig(contents, kinds);
  return queueUpdate(path, async () => {
    const current = await readFile(path, 'utf8');
    const migrated = migrate(current, warn);
    const config = parseConfig(migrated ?? current, kinds);
    if (migrated) {
      await requireRegularFile(path);
      await replace(path, migrated);
    }
    await migrateCredentials(workspace, warn);
    return config;
  });
}

async function requireRegularFile(path: string) {
  if (!(await lstat(path)).isFile())
    throw new ConfigError('Expected a regular workspace configuration file');
}

export async function updateSettings(
  workspace: string,
  kinds: PluginKinds,
  update: (config: Config) => void | false,
) {
  const path = resolve(workspace, configFilename);
  await queueUpdate(path, async () => {
    await requireRegularFile(path);
    const contents = await readFile(path, 'utf8');
    const migrated = migrate(contents, (message) =>
      process.emitWarning(message),
    );
    await migrateCredentials(workspace);
    const config = parseConfig(migrated ?? contents, kinds);
    if (update(config) === false) {
      if (migrated) await replace(path, migrated);
      return;
    }
    const text = JSON.stringify(config, null, 2) + '\n';
    parseConfig(text, kinds);
    await replace(path, text);
  });
}

async function replace(path: string, text: string) {
  const temporary = path + '.' + randomUUID();
  try {
    await writeFile(temporary, text, { flag: 'wx', mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

const legacyHomes = ['webhooks', 'previews'] as const;

function legacyHome(workspace: string, category: (typeof legacyHomes)[number]) {
  return join(workspace, 'data', category, 'cloudflare', 'home');
}

async function legacyCredentialsExist(workspace: string) {
  for (const category of legacyHomes) {
    try {
      await lstat(join(legacyHome(workspace, category), 'credentials.json'));
      return true;
    } catch (error) {
      if (!(
        error instanceof Error &&
        'code' in error &&
        error.code === 'ENOENT'
      ))
        throw error;
    }
  }
  return false;
}

async function migrateCredentials(
  workspace: string,
  warn = (message: string) => process.emitWarning(message),
) {
  if (!(await legacyCredentialsExist(workspace))) return;
  const stores = legacyHomes.map((category) =>
    credentialStore(workspace, legacyHome(workspace, category), {
      filename: 'credentials.json',
      validate(value) {
        if (
          !isOptions(value) ||
          !Object.entries(value).every(
            ([key, secret]) =>
              /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) &&
              typeof secret === 'string',
          )
        )
          throw new ConfigError('Invalid legacy ingress credential file');
        return value as Record<string, string>;
      },
    }),
  );
  const [webhook, preview] = await Promise.all(
    stores.map((store) => store.read()),
  );
  const destination = namedCredentialStore(workspace, 'ingress', 'cloudflare');
  const current = await destination.read();
  if (
    webhook &&
    preview &&
    Object.entries(webhook).some(([key, value]) =>
      Object.hasOwn(preview, key)
        ? preview[key] !== value
        : !Object.values(preview).includes(value),
    )
  )
    warn(
      'Cloudflare ingress credentials differed. Kept the webhook credential in the consolidated store.',
    );
  const merged = { ...preview, ...webhook, ...current };
  if (Object.keys(merged).length) await destination.save(merged);
  for (const [index, saved] of [webhook, preview].entries()) {
    if (saved)
      await rm(
        join(legacyHome(workspace, legacyHomes[index]!), 'credentials.json'),
        { force: true },
      );
  }
}
