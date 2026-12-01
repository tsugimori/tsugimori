import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import {
  lstat,
  open,
  readdir,
  realpath,
  rename,
  rm,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';

import { defaultRegistry } from '../packages/cli/src/index.ts';
import { loadSettings } from '../packages/config/src/index.ts';
import { credentialDirectory } from '../packages/plugin-sdk/src/credential-store.ts';
import {
  agentHome,
  credentialStore,
  namedCredentialStore,
} from '../packages/plugin-sdk/src/index.ts';
import { claudeCredentials } from '../plugins/agent-claude-sdk/src/credentials.ts';
import { codexCredentials } from '../plugins/agent-codex/src/credentials.ts';

const pointer = '.login-active';
const finished = '.login-setup-finished';
const profileName = /^\.login-profile-(?:[1-9]\d*-)?[A-Za-z0-9]+$/;

async function statIfPresent(path) {
  return lstat(path).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
}

// Accept legacy modes here so the migration can tighten them before the
// same file is opened and validated by the shared store.
async function legacyFile(path, limit, use) {
  let file;
  try {
    file = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > limit)
      throw new Error('Unsafe legacy credential file');
    return await use(file);
  } finally {
    await file.close();
  }
}

async function mergeState(from, to) {
  const existing = await statIfPresent(to);
  if (!existing) {
    await rename(from, to);
    return;
  }
  const source = await lstat(from);
  if (source.isDirectory() !== existing.isDirectory())
    throw new Error('Conflicting paths in the previous agent home');
  if (!source.isDirectory()) {
    await rename(from, to);
    return;
  }
  for (const name of await readdir(from))
    await mergeState(join(from, name), join(to, name));
  await rm(from, { recursive: true });
}

async function migrateAgent(workspace, entry) {
  const codex = entry.kind === 'codex';
  const options = codex ? codexCredentials : claudeCredentials;
  const override = entry.options?.[codex ? 'codexHome' : 'claudeHome'];
  const configuredHome = agentHome(
    workspace,
    entry.id,
    typeof override === 'string' ? override : undefined,
  );
  const directory = credentialDirectory(workspace, configuredHome);
  if (!(await statIfPresent(configuredHome))) return;
  const home = await directory(true);
  const selection = join(home, pointer);
  const active = await legacyFile(selection, 100, async (file) =>
    (await file.readFile('utf8')).trim(),
  );
  if (active !== undefined) {
    const fixed = credentialStore(workspace, home, options);
    if (!profileName.test(active))
      throw new Error('Invalid previous login profile');
    const profile = join(home, active);
    if (!(await lstat(profile)).isDirectory())
      throw new Error('Invalid previous login profile');
    await credentialDirectory(workspace, profile)(true);
    await legacyFile(join(profile, options.filename), 64_000, (file) =>
      file.chmod(0o600),
    );
    const candidate = await credentialStore(workspace, profile, options).read();
    const namedClaude =
      !codex &&
      (typeof entry.options?.apiKeyEnv === 'string' ||
        typeof entry.options?.tokenEnv === 'string');
    if (!candidate && !namedClaude && !(await fixed.read()))
      throw new Error(
        'The active profile has no file-backed sign-in. Sign in again or use a named credential.',
      );
    for (const name of await readdir(profile)) {
      if (
        name !== options.filename &&
        name !== finished &&
        name !== pointer &&
        name !== pointer + '.tmp' &&
        !profileName.test(name)
      )
        await mergeState(join(profile, name), join(home, name));
    }
    if (candidate) await fixed.save(candidate);
    await unlink(selection);
  } else {
    await legacyFile(join(home, options.filename), 64_000, (file) =>
      file.chmod(0o600),
    );
  }
  // Once the selected login is in place, retire old and abandoned candidates.
  for (const entry of await readdir(home, { withFileTypes: true }))
    if (entry.isDirectory() && profileName.test(entry.name))
      await rm(join(home, entry.name), { force: true, recursive: true });
}

function parseEnv(contents) {
  const values = new Map();
  for (const [index, line] of contents.split(/\r?\n/).entries()) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const assignment =
      /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(trimmed);
    const key = assignment?.[1];
    const raw = assignment?.[2];
    if (key === undefined || raw === undefined) throw envError(index);
    const quote = raw[0];
    if (quote === '"' || quote === "'") {
      const quoted = /^(?:"((?:[^"\\]|\\.)*)"|'([^']*)')\s*(?:#.*)?$/.exec(raw);
      if (!quoted) throw envError(index);
      values.set(
        key,
        quoted[2] ??
          (quoted[1] ?? '').replace(/\\([nrt"\\])/g, (_, char) => {
            return { n: '\n', r: '\r', t: '\t' }[char] ?? char;
          }),
      );
    } else {
      values.set(key, raw.split('#', 1)[0]?.trimEnd() ?? '');
    }
  }
  return values;
}

function envError(index) {
  return new Error(
    `Invalid workspace environment assignment at line ${index + 1}`,
  );
}

async function readLegacyEnv(path) {
  return legacyFile(path, Infinity, (file) => file.readFile('utf8'));
}

async function migrateEnv(workspace, config, registry) {
  const path = join(workspace, '.env');
  const source = await readLegacyEnv(path);
  if (source === undefined) return;
  const values = parseEnv(source);
  const moved = new Set();
  const retained = new Set();
  const preview = config.preview?.named;

  async function transfer(category, id, names) {
    const pending = names.filter((name) => values.has(name));
    if (!pending.length) return;
    const store = namedCredentialStore(workspace, category, id);
    const current = await store.read();
    // A completed store write wins if migration repeats before .env cleanup.
    const additions = pending.filter(
      (name) => !current || !Object.hasOwn(current, name),
    );
    if (additions.length)
      await store.save({
        ...current,
        ...Object.fromEntries(
          additions.map((name) => [name, values.get(name)]),
        ),
      });
    for (const name of pending) moved.add(name);
  }

  for (const [category, instances] of [
    ['platform', config.platforms],
    ['agent', config.agents],
  ]) {
    for (const entry of instances) {
      const plugin = registry.forInstance(category, entry.kind);
      const names = plugin?.credentialNames?.(entry) ?? [];
      for (const [key, value] of Object.entries({ ...entry, ...entry.options }))
        if (
          key.endsWith('Env') &&
          typeof value === 'string' &&
          !names.includes(value)
        )
          retained.add(value);
      await transfer(category, entry.id, names);
    }
  }
  if (config.webhooks) {
    const { provider } = config.webhooks;
    await transfer(
      'webhook',
      provider,
      registry.webhookProvider(provider)?.credentialNames?.(config.webhooks) ??
        [],
    );
  }
  if (preview)
    await transfer('preview', 'cloudflare', [
      preview.tokenEnv ?? 'CLOUDFLARE_API_TOKEN',
    ]);

  const migrated = new Set([...moved].filter((name) => !retained.has(name)));
  if (values.size && !migrated.size) return;
  if ((await readLegacyEnv(path)) !== source)
    throw new Error('Workspace environment file changed during migration');
  if (values.size === migrated.size) {
    await unlink(path);
    return;
  }
  const kept = (source.match(/[^\n]*(?:\n|$)/g) ?? [])
    .filter(
      (line) =>
        !migrated.has(/^\s*(?:export\s+)?([A-Za-z_]\w*)\s*=/.exec(line)?.[1]),
    )
    .join('');
  const temporary = path + '.' + randomUUID();
  try {
    await writeFile(temporary, kept, { flag: 'wx', mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function migrate(workspace) {
  workspace = await realpath(workspace);
  const registry = defaultRegistry();
  const config = await loadSettings(workspace, registry);
  await migrateEnv(workspace, config, registry);
  // Continue with independent homes when one profile needs owner attention.
  for (const entry of config.agents) {
    if (entry.kind !== 'codex' && entry.kind !== 'claude-sdk') continue;
    try {
      await migrateAgent(workspace, entry);
    } catch (error) {
      const reason = error.message.startsWith(
        'The active profile has no file-backed sign-in.',
      )
        ? error.message
        : 'Check the configured home, credential file and legacy profile.';
      console.error(`Could not migrate the login for ${entry.id}. ${reason}`);
      process.exitCode = 1;
    }
  }
}

const [, , workspace, ...extra] = process.argv;
if (!workspace || extra.length) {
  console.error('Usage: node scripts/migrate-credentials.mjs <workspace>');
  process.exitCode = 1;
} else {
  try {
    await migrate(workspace);
  } catch {
    console.error(
      'Could not migrate workspace credentials. Check the workspace configuration and file permissions.',
    );
    process.exitCode = 1;
  }
}
