import type { Config } from '@tsugimori/config';
import type { SetupDependencies, SetupRequest } from '@tsugimori/core';

import claude from '@tsugimori/agent-claude-sdk';
import codex from '@tsugimori/agent-codex';
import { Auth, pairingCodeHours } from '@tsugimori/auth';
import bitwarden from '@tsugimori/bitwarden';
import browserChromium from '@tsugimori/browser-chromium';
import {
  ConfigError,
  configFilename,
  configuredOwners,
  loadConfig,
  loadSettings,
  updateSettings,
} from '@tsugimori/config';
import {
  chatSettingsFileMigration,
  connectToLauncher,
  describeError,
  EnvironmentChecks,
  Gateway,
  GuidedSetup,
  memorySectionsMigration,
  migrateClaudeCliVersion,
  migrateExecKindList,
  migrateWorkspaceLayout,
  platformGuidesDirectory,
  PluginRegistry,
  Removal,
  removalMessages,
  requireCurrentWorkspaceLayout,
  SetupCancelled,
  systemInstallPlan,
  Webhooks,
  workspaceLayoutMigration,
} from '@tsugimori/core';
import { plainSetupText, SetupError } from '@tsugimori/core';
import sandbox from '@tsugimori/exec-local-sandbox';
import podman from '@tsugimori/exec-podman';
import handoffSelkies from '@tsugimori/handoff-selkies';
import mailImap from '@tsugimori/mail-imap';
import discord from '@tsugimori/platform-discord';
import line from '@tsugimori/platform-line';
import teamsPersonal from '@tsugimori/platform-teams-personal';
import telegram from '@tsugimori/platform-telegram';
import { SqliteStore } from '@tsugimori/storage-sqlite';
import cloudflare from '@tsugimori/tunnel-cloudflare';
import { AdminServer } from '@tsugimori/web';
import ytDlp from '@tsugimori/yt-dlp';
import { access, mkdir, realpath, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { formatPromptReport } from './prompt-report.ts';
import {
  activateGatewayLogin,
  listenForRemoval,
  readGatewayPromptReport,
  readGatewaySpeedReport,
  readGatewayWebhook,
  reportDays,
  requestRunnerPairing,
  runGatewayDoctor,
  runRemoval,
} from './removal.ts';
import {
  doctorText,
  guideWorkspace,
  hasTerminal,
  runSetup,
  terminalIO,
} from './setup.ts';
import { formatSpeedReport } from './speed-report.ts';

const usage =
  'Usage: tsugimori init [dir] | start [dir] | pair [dir] --adapter <id> | previews [dir] | doctor [dir] [--json] | prompt-report [dir] [--json] | speed-report [dir] [--days <n>] [--json] | setup [dir] [--yes] [--upgrade] [--guided] | update-runtimes [dir] | add <agent|platform> <kind> [--id <id>] [--dir <dir>] | add <plugin> [--dir <dir>] | setup <agent|platform> <kind> [--id <id>] [--dir <dir>] | setup login <id> [--dir <dir>] | remove <platform|agent> <id> [--dir <dir>] [--yes] | runner connect [<gateway URL> <code>] [--dir <dir>] [--local <workspace>]';

class UsageError extends Error {}

export function defaultRegistry() {
  return new PluginRegistry([
    telegram,
    line,
    teamsPersonal,
    discord,
    codex,
    claude,
    sandbox,
    podman,
    cloudflare(),
    bitwarden,
    browserChromium(),
    handoffSelkies(),
    ytDlp,
    mailImap(),
  ]);
}

export async function main(
  argv: string[],
  registry = defaultRegistry(),
  deps: SetupDependencies = {},
) {
  const [action, ...parameters] = argv;
  const [target, name] = parameters;
  const guided = action === 'setup' && name && !name.startsWith('-');
  const login = guided && target === 'login';
  const command =
    guided && (target === 'agent' || target === 'platform') ? 'add' : action;
  const args = login ? parameters.slice(1) : parameters;
  if (action === 'runner') {
    // Loaded only for this command, so the gateway never loads the runner.
    const { runnerMain } = await import('@tsugimori/runner');
    return runnerMain(parameters, {
      pairLocal: (workspace) => requestRunnerPairing(workspace),
    });
  }
  if (command === '--help' || command === '-h') {
    console.log(usage);
    return;
  }
  if (
    command !== 'init' &&
    command !== 'start' &&
    command !== 'pair' &&
    command !== 'previews' &&
    command !== 'doctor' &&
    command !== 'prompt-report' &&
    command !== 'speed-report' &&
    command !== 'setup' &&
    command !== 'update-runtimes' &&
    command !== 'add' &&
    command !== 'remove'
  ) {
    throw new UsageError(usage);
  }
  let parsed;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      options: login
        ? { dir: { type: 'string' } }
        : command === 'pair'
          ? { adapter: { type: 'string' } }
          : command === 'doctor' || command === 'prompt-report'
            ? { json: { type: 'boolean' } }
            : command === 'speed-report'
              ? { json: { type: 'boolean' }, days: { type: 'string' } }
              : command === 'setup'
                ? {
                    yes: { type: 'boolean' },
                    upgrade: { type: 'boolean' },
                    guided: { type: 'boolean' },
                    'remaining-file': { type: 'string' },
                  }
                : command === 'add'
                  ? { id: { type: 'string' }, dir: { type: 'string' } }
                  : command === 'remove'
                    ? { dir: { type: 'string' }, yes: { type: 'boolean' } }
                    : {},
    });
  } catch {
    throw new UsageError(usage);
  }
  if (command === 'remove') {
    const [category, id] = parsed.positionals;
    if (
      (category !== 'platform' && category !== 'agent') ||
      !id ||
      parsed.positionals.length !== 2
    )
      throw new UsageError(usage);
    const { dir, yes } = parsed.values;
    const workspace = resolve(typeof dir === 'string' ? dir : '.');
    const target = { category, id } as const;
    await requireCurrentWorkspaceLayout(workspace);
    await runRemoval(workspace, target, yes === true, async (confirmPlan) => {
      const store = await openStore(
        workspace,
        await loadSettings(workspace, registry),
      );
      const removal = new Removal({ registry, store, workspace });
      try {
        const plan = await removal.plan(target);
        console.log(
          (await confirmPlan(plan))
            ? await removal.execute(plan)
            : removalMessages(plan.locale).cancelled,
        );
      } finally {
        try {
          await removal.flushTrace();
        } finally {
          store.close();
        }
      }
    });
    return;
  }
  if (command === 'add' || login) {
    const [category, kind] = parsed.positionals;
    const request: SetupRequest | undefined = login
      ? category && parsed.positionals.length === 1
        ? { mode: 'login', id: category }
        : undefined
      : (category === 'agent' || category === 'platform') &&
          kind &&
          parsed.positionals.length === 2
        ? {
            mode: 'add',
            category,
            kind,
            id:
              typeof parsed.values.id === 'string'
                ? parsed.values.id
                : undefined,
          }
        : !login &&
            category &&
            parsed.positionals.length === 1 &&
            parsed.values.id === undefined &&
            registry.workspacePlugins.some(({ name }) => name === category)
          ? { mode: 'add', category: 'plugin', kind: category }
          : undefined;
    if (!request) throw new UsageError(usage);
    const workspace = resolve(
      typeof parsed.values.dir === 'string' ? parsed.values.dir : '.',
    );
    await requireCurrentWorkspaceLayout(workspace);
    await runGuidedSetup(workspace, registry, deps, request);
    return;
  }
  if (parsed.positionals.length > 1) throw new UsageError(usage);
  const workspace = resolve(parsed.positionals[0] ?? '.');
  // Only the gateway start converts a workspace from an earlier layout.
  if (command !== 'start' && command !== 'init')
    await requireCurrentWorkspaceLayout(workspace);

  switch (command) {
    case 'prompt-report': {
      const report = await readGatewayPromptReport(workspace);
      console.log(
        parsed.values.json
          ? JSON.stringify(report, null, 2)
          : formatPromptReport(report),
      );
      return;
    }
    case 'speed-report': {
      const { days, json } = parsed.values;
      const period =
        days === undefined
          ? 7
          : typeof days === 'string' && /^\d+$/.test(days)
            ? reportDays(Number(days))
            : undefined;
      if (period === undefined) throw new UsageError(usage);
      const report = await readGatewaySpeedReport(workspace, period);
      console.log(
        json ? JSON.stringify(report, null, 2) : formatSpeedReport(report),
      );
      return;
    }
    case 'doctor': {
      const checks = new EnvironmentChecks(deps, workspace);
      const snapshot = await loadConfig(workspace, registry);
      const items =
        (await runGatewayDoctor(workspace)) ??
        (await checks.all(snapshot, registry));
      await systemInstallPlan(
        checks.context({ id: 'core', kind: 'core' }),
        items,
      );
      console.log(
        parsed.values.json
          ? JSON.stringify(items, null, 2)
          : doctorText(items, snapshot.config.locale),
      );
      return items.some(({ status }) => status === 'fail') ? 1 : 0;
    }
    case 'update-runtimes': {
      // The launcher runs this after building a release so plugin runtimes,
      // such as the browser builds of a new Playwright release, are ready
      // before the switch. The gateway repeats it at startup.
      const snapshot = await loadConfig(workspace, registry);
      let failed = false;
      await new EnvironmentChecks(deps, workspace).updateAtStartup(
        snapshot,
        registry,
        AbortSignal.timeout(30 * 60_000),
        (kind, error) => {
          failed = true;
          console.error(
            `${kind}: ${JSON.stringify(describeError(error), null, 2)}`,
          );
        },
      );
      return failed ? 1 : 0;
    }
    case 'setup': {
      const guided = parsed.values.guided === true;
      const remainingFile = parsed.values['remaining-file'];
      if (
        remainingFile !== undefined &&
        (!guided || typeof remainingFile !== 'string')
      )
        throw new UsageError(usage);
      const browser =
        remainingFile === undefined ? undefined : process.env.TSUGIMORI_BROWSER;
      const sandbox =
        remainingFile === undefined ? undefined : process.env.TSUGIMORI_SANDBOX;
      if (sandbox && sandbox !== 'podman' && sandbox !== 'bubblewrap')
        throw new UsageError('Sandbox must be podman or bubblewrap.');
      const linux = (deps.platform ?? process.platform) === 'linux';
      const kind = sandbox === 'bubblewrap' ? 'local-sandbox' : 'podman';
      const exec =
        linux && sandbox ? registry.forFeature('exec', kind) : undefined;
      if (linux && sandbox && !exec)
        throw new SetupError(`Execution backend is unavailable: ${kind}.`);
      const initialized = await access(join(workspace, configFilename)).then(
        () => true,
        (error: unknown) => {
          if (
            error instanceof Error &&
            'code' in error &&
            error.code === 'ENOENT'
          )
            return false;
          throw error;
        },
      );
      if (!initialized)
        await initialize(
          workspace,
          registry,
          exec
            ? { kind: [kind] }
            : guided && linux && registry.execution('local-sandbox')
              ? {}
              : undefined,
        );
      else if (exec)
        await updateSettings(workspace, registry, (current) => {
          current.exec = { ...current.exec, kind: [kind] };
          const options = current.plugins?.[exec.name];
          if (options?.enabled === false) options.enabled = true;
        });
      if (browser === 'yes') {
        const { config } = await loadConfig(workspace, registry);
        if (!config.plugins?.['browser-chromium'])
          await updateSettings(workspace, registry, (current) => {
            current.plugins ??= {};
            current.plugins['browser-chromium'] ??= {};
          });
      }
      const remaining = new Set<string>();
      if (guided && hasTerminal())
        await guideWorkspace(workspace, registry, async (request) => {
          try {
            await runGuidedSetup(workspace, registry, deps, request);
          } catch (error) {
            reportError(error);
          }
        });
      const status = await runSetup(deps, workspace, registry, {
        yes: parsed.values.yes === true,
        upgrade: parsed.values.upgrade === true,
        print: console.log,
        installer: guided
          ? {
              ...(browser === 'yes' || browser === 'no'
                ? { browser: browser === 'yes' }
                : {}),
              prefix:
                remainingFile === undefined
                  ? ['tsugimori']
                  : [
                      process.execPath,
                      '--conditions=production',
                      process.argv[1]!,
                    ],
              remaining: (command) => remaining.add(command),
            }
          : undefined,
      });
      if (remainingFile !== undefined)
        await writeFile(
          remainingFile,
          [...remaining].map((command) => command + '\n').join(''),
        );
      else if (remaining.size)
        console.log(
          'Remaining steps\n' +
            [...remaining].map((command) => '  ' + command).join('\n'),
        );
      return status;
    }
    case 'init':
      await initialize(workspace, registry);
      console.log('Workspace initialized.');
      break;
    case 'pair': {
      const adapterId = parsed.values.adapter;
      if (
        typeof adapterId !== 'string' ||
        !/^[A-Za-z0-9_][A-Za-z0-9_.:-]*$/.test(adapterId)
      ) {
        throw new UsageError(usage);
      }
      const config = await loadSettings(workspace, registry);
      const store = await openStore(workspace, config);
      try {
        const kind = config.platforms.find(
          (entry) => entry.id === adapterId,
        )?.kind;
        const auth = new Auth({
          store,
          configuredOwners: (id) => configuredOwners(config, id, kind),
        });
        if (auth.owners(adapterId).length) {
          store.deletePairingCode(adapterId);
          throw new UsageError('This adapter already has an owner.');
        }
        const code = auth.createPairingCode(adapterId);
        console.log(
          `Send /setup pair ${code} to the bot in a direct message. The code expires in ${pairingCodeHours} hours.`,
        );
      } finally {
        store.close();
      }
      break;
    }
    case 'previews': {
      const store = await openStore(
        workspace,
        await loadSettings(workspace, registry),
      );
      try {
        for (const preview of store.listPreviews()) {
          if (preview.expiresAt > Date.now())
            console.log(JSON.stringify(preview));
        }
      } finally {
        store.close();
      }
      break;
    }
    case 'start':
      await start(workspace, registry, deps);
      break;
  }
}

async function runGuidedSetup(
  workspace: string,
  registry: PluginRegistry,
  deps: SetupDependencies,
  request: SetupRequest,
) {
  const store = await openStore(
    workspace,
    await loadSettings(workspace, registry),
  );
  const io = terminalIO();
  try {
    const requiresWebhook =
      request.mode === 'add' &&
      request.category === 'platform' &&
      registry.requiresWebhook(request.kind);
    const webhook = requiresWebhook
      ? cliWebhookSetup(workspace, registry, deps, io.signal)
      : undefined;
    const setup = new GuidedSetup({
      ...deps,
      registry,
      store,
      workspace,
      webhookIngress: webhook?.ingress,
    });
    const result = await setup.run(request, {
      ...io,
      webhookStatus: webhook?.status,
      waitForAttach: webhook?.waitForAttach,
      activateLogin: (target, signal, write) =>
        activateGatewayLogin(workspace, target, signal, write),
    });
    console.log(
      plainSetupText(
        [
          result.category === 'plugin'
            ? result.summary
              ? undefined
              : `Saved ${result.id}.`
            : `Saved ${result.id}. A running gateway will attach it after reloading the workspace.`,
          result.summary,
        ]
          .filter(Boolean)
          .join('\n'),
      ),
    );
  } catch (error) {
    if (!(error instanceof SetupCancelled)) throw error;
    console.log(error.message);
  } finally {
    io.close();
    store.close();
  }
}

function cliWebhookSetup(
  workspace: string,
  registry: PluginRegistry,
  deps: SetupDependencies,
  signal: AbortSignal,
) {
  let live: Awaited<ReturnType<typeof readGatewayWebhook>>;
  let offline: ReturnType<Webhooks['status']> = { state: 'unconfigured' };
  return {
    async status() {
      live = await readGatewayWebhook(workspace);
      if (live) return live.status;
      const ingress = new Webhooks({ ...deps, registry, workspace });
      try {
        await ingress.configure(await loadConfig(workspace, registry));
        offline = await ingress.check();
        return offline;
      } finally {
        await ingress.stop();
      }
    },
    async waitForAttach(id: string) {
      if (!live) return;
      const wait = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
      try {
        do {
          live = await readGatewayWebhook(workspace, id);
          if (!live || live.attached) return;
          await delay(50, undefined, { signal: wait });
        } while (!wait.aborted);
      } catch (error) {
        if (!wait.aborted || signal.aborted) throw error;
      }
    },
    ingress: {
      status: () => live?.status ?? offline,
      url(path: string) {
        const key = path.replace(/\/$/, '') || '/';
        if (
          live?.status.state === 'ok' &&
          live.status.baseUrl &&
          live.paths.includes(key)
        )
          return live.status.baseUrl + path;
      },
      async register() {
        throw new Error('Webhook routes are registered by the gateway');
      },
      // Adapters run in the gateway, which reports status changes itself.
      onStatus() {},
    },
  };
}

async function initialize(
  workspace: string,
  registry: PluginRegistry,
  exec?: Partial<NonNullable<Config['exec']>>,
) {
  for (const dir of ['data', 'rules', platformGuidesDirectory, 'chats']) {
    await mkdir(join(workspace, dir), { recursive: true });
  }
  const config = {
    owner: {},
    timezone: 'Asia/Taipei',
    storage: { kind: 'sqlite', path: 'data/tsugimori.db' },
    platforms: [],
    agents: [],
    context: { recentMessages: 30 },
    ...(exec ? { exec } : {}),
  };
  await createFile(
    join(workspace, configFilename),
    JSON.stringify(config, null, 2) + '\n',
    0o600,
  );
  const store = await openStore(
    workspace,
    await loadSettings(workspace, registry),
  );
  // A new workspace starts in the current layout and chat settings files.
  for (const name of [
    workspaceLayoutMigration,
    chatSettingsFileMigration,
    memorySectionsMigration,
  ])
    if (!store.dataMigrationApplied(name))
      store.recordDataMigration(name, Date.now());
  store.close();
}

async function createFile(path: string, text: string, mode: number) {
  try {
    await writeFile(path, text, { flag: 'wx', mode });
  } catch (error) {
    if (
      !(error instanceof Error) ||
      !('code' in error) ||
      error.code !== 'EEXIST'
    )
      throw error;
  }
}

async function openStore(workspace: string, config: Config) {
  const path = resolve(workspace, config.storage.path);
  await mkdir(dirname(path), { recursive: true });
  return new SqliteStore(path);
}

async function start(
  workspace: string,
  registry: PluginRegistry,
  deps: SetupDependencies,
) {
  const ready = Promise.withResolvers<Gateway | undefined>();
  const terminated = Promise.withResolvers<void>();
  let stopRequested = false;
  // Logged before stopping, so an exit that never reaches gateway.stopped still shows why it began.
  const requestStop = (reason: NodeJS.Signals | 'disconnect') => {
    if (!stopRequested)
      console.error(
        JSON.stringify({
          level: 'info',
          event: 'gateway.stop_requested',
          reason,
          pid: process.pid,
        }),
      );
    stopRequested = true;
    terminated.resolve();
  };
  const stop = (signal: NodeJS.Signals) => requestStop(signal);
  const disconnected = () => requestStop('disconnect');
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  const updates = await connectToLauncher();
  const writeStderr = process.stderr.write;
  if (updates) {
    process.on('disconnect', disconnected);
    process.stderr.write = (
      chunk,
      encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
      callback?: (error?: Error | null) => void,
    ) => {
      const text =
        typeof chunk === 'string'
          ? chunk.slice(-2_500)
          : Buffer.from(chunk).subarray(-2_500).toString();
      updates.notify({ type: 'stderr', text });
      return typeof encodingOrCallback === 'function'
        ? writeStderr.call(process.stderr, chunk, undefined, encodingOrCallback)
        : writeStderr.call(process.stderr, chunk, encodingOrCallback, callback);
    };
    if (!updates.connected) disconnected();
  }
  const gateway = async () => {
    const active = await ready.promise;
    if (!active) throw new SetupError('The gateway is not running.');
    return active;
  };
  try {
    // The socket claim refuses to start while another gateway answers.
    const close = await listenForRemoval(workspace, {
      plan: async (target) => (await gateway()).removal.plan(target),
      execute: async (plan) => (await gateway()).removeInstance(plan),
      webhookInfo: async (id) => (await gateway()).webhookInfo(id),
      activateLogin: async (target, restoring, write) =>
        (await gateway()).activateLogin(
          target,
          restoring ? undefined : AbortSignal.timeout(20_000),
          write,
        ),
      promptReport: async () => (await gateway()).promptReport(),
      speedReport: async (days) => (await gateway()).speedReport(days),
      runnerPairing: async () => (await gateway()).runnerPairing(),
      doctor: async () => (await gateway()).doctor(),
      logError: (event, error) =>
        void ready.promise.then((active) => active?.logError(event, error)),
    });
    try {
      // Before the configuration is validated.
      await migrateWorkspaceLayout(workspace, {
        openStore: (path) => new SqliteStore(path),
      });
      await migrateExecKindList(workspace, {
        openStore: (path) => new SqliteStore(path),
      });
      await migrateClaudeCliVersion(workspace, {
        openStore: (path) => new SqliteStore(path),
      });
      await startGateway(
        workspace,
        registry,
        deps,
        ready.resolve,
        terminated.promise,
        updates,
      );
    } finally {
      ready.resolve(undefined);
      await close();
    }
  } finally {
    process.off('SIGTERM', stop);
    process.off('SIGINT', stop);
    if (updates) {
      process.off('disconnect', disconnected);
      process.stderr.write = writeStderr;
      updates.close();
    }
  }
}

async function startGateway(
  workspace: string,
  registry: PluginRegistry,
  deps: SetupDependencies,
  ready: (gateway: Gateway) => void,
  terminated: Promise<void>,
  updates: Awaited<ReturnType<typeof connectToLauncher>>,
) {
  const snapshot = await loadConfig(workspace, registry);
  const config = snapshot.config.web;
  const store = await openStore(workspace, snapshot.config).catch(
    (error: unknown) => {
      throw new ConfigError(
        'Could not open the workspace SQLite database. Check its path and write permissions.',
        { cause: error },
      );
    },
  );

  let adminReady = false;
  const gateway = new Gateway({
    store,
    workspace,
    registry,
    setup: deps,
    updates: updates
      ? { connection: updates, ready: () => adminReady }
      : undefined,
  });
  const admin =
    config && config.enabled !== false
      ? new AdminServer(
          {
            reader: gateway.admin,
            chat: gateway.chatWrites,
            develop: gateway.develop,
            ingress: gateway.ingress,
            logError: (error) => gateway.logError('web.request_failed', error),
          },
          {
            allowLocalWithoutAccess: config.allowLocalWithoutAccess,
            listen: config.listen,
          },
        )
      : undefined;
  try {
    await gateway.start(snapshot);
    await admin?.start();
    adminReady = true;
    ready(gateway);
    await terminated;
  } finally {
    try {
      try {
        // Stop ingress before the admin server closes its publication, so a
        // restart or update keeps the remote web publication in place.
        await gateway.ingress.stop();
        await admin?.stop();
      } finally {
        await gateway.stop();
      }
    } finally {
      store.close();
    }
  }
}

export function reportError(error: unknown) {
  let reason;
  if (
    error instanceof UsageError ||
    error instanceof ConfigError ||
    error instanceof SetupError
  )
    reason = plainSetupText(error.message);
  else if (
    error instanceof Error &&
    'code' in error &&
    typeof error.code === 'string'
  ) {
    reason = error.code;
  }
  // No workspace secrets are known here; describeError still removes bot tokens and pairing codes.
  console.error(
    JSON.stringify({
      level: 'error',
      event: 'cli.failed',
      reason,
      error: describeError(error),
    }),
  );
}

if (
  import.meta.main ??
  (process.argv[1] &&
    (await realpath(process.argv[1]).catch(() => undefined)) ===
      fileURLToPath(import.meta.url))
) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    reportError(error);
    process.exitCode = 1;
  }
}
