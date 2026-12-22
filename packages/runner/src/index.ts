import type {
  GitIdentity,
  RunnerCapabilities,
  RunnerTool,
} from '@tsugimori/core/runner-protocol';

import {
  formatRunnerTools,
  runnerPaths as gatewayPaths,
  parseRunnerTools,
  runnerCleanupCommands,
  runnerProtocol,
  runnerTools,
  runnerUpdateExitCode,
} from '@tsugimori/core/runner-protocol';
import { access, readFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { hostname, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import type { BackendSetup } from './backends.ts';
import type { RunnerConfig, RunnerPaths } from './config.ts';
import type { RunnerLocale } from './messages.ts';

import {
  chooseBackend,
  createBackend,
  createMountSources,
  run,
} from './backends.ts';
import { containerPaths } from './backends.ts';
import {
  claudeSecretEnv,
  claudeStatus,
  gatewayClaudeHomes,
  jobClaudeLogin,
} from './claude-auth.ts';
import { ContainerClaudeCli, readClaudeCliVersion } from './claude-version.ts';
import { readHostIdentity } from './commit-identity.ts';
import {
  defaultRunnerDir,
  readRunnerConfig,
  resolveRunnerEnv,
  runnerDefaults,
  runnerPaths,
  writeRunnerConfig,
} from './config.ts';
import { GhLogin } from './gh-login.ts';
import { ensureWorkKey, gitEnv, seedKnownHosts } from './git.ts';
import { ClaudeLogin } from './login.ts';
import { RunnerLoop } from './loop.ts';
import { localeFromEnv, runnerMessages } from './messages.ts';
import { proxyAgent, proxySettings } from './proxy.ts';
import { errorDetail, logLine, Redactor } from './redact.ts';
import {
  hasUserSystemd,
  installService,
  runnerUnit,
  unitPath,
  useUserRuntimeDir,
  writeProxyEnv,
} from './service.ts';
import {
  codeMount,
  installedApp,
  RunnerUpdater,
  stablePath,
} from './update.ts';

export { gatewayClaudeHomes } from './claude-auth.ts';
export { RunnerLoop } from './loop.ts';

const here = dirname(fileURLToPath(import.meta.url));
const production = import.meta.url.endsWith('.js');

/** The checkout's revision, reported in `hello` and compared for updates. */
export async function runnerRevision() {
  const result = await run('git', ['-C', here, 'rev-parse', 'HEAD']).catch(
    () => undefined,
  );
  return result?.code === 0 ? result.stdout.trim() : '';
}

async function packageVersion() {
  try {
    const text = await readFile(join(here, '..', 'package.json'), 'utf8');
    return (JSON.parse(text) as { version?: string }).version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/** `<base>/runner/pair` for a gateway URL given as `ws(s)://…/runner` or `http(s)://…`. */
export function pairUrl(gatewayUrl: string) {
  const url = new URL(gatewayUrl);
  if (url.protocol === 'wss:') url.protocol = 'https:';
  if (url.protocol === 'ws:') url.protocol = 'http:';
  if (url.protocol !== 'https:' && url.protocol !== 'http:')
    throw new Error(`Unsupported gateway URL ${gatewayUrl}`);
  url.pathname =
    url.pathname
      .replace(/\/+$/, '')
      .replace(new RegExp(`${gatewayPaths.socket}$`), '') + gatewayPaths.pair;
  url.search = '';
  return url;
}

export async function exchangeCode(
  gatewayUrl: string,
  body: { code: string; hostname: string; protocol: number; sha: string },
) {
  const url = pairUrl(gatewayUrl);
  const agent = proxyAgent(url, proxySettings());
  const payload = JSON.stringify(body);
  return new Promise<{ body: string; status: number }>(
    (resolvePromise, reject) => {
      const request = (url.protocol === 'https:' ? httpsRequest : httpRequest)(
        url,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(payload),
          },
          timeout: 30_000,
          ...(agent && { agent }),
        },
        (response) => {
          let text = '';
          response.setEncoding('utf8');
          response.on(
            'data',
            (chunk: string) => (text += chunk.slice(0, 16_384)),
          );
          response.on('end', () =>
            resolvePromise({ status: response.statusCode ?? 0, body: text }),
          );
        },
      );
      request.on('timeout', () =>
        request.destroy(new Error('The gateway did not answer within 30 s')),
      );
      request.on('error', reject);
      request.end(payload);
    },
  );
}

/** The host journal directory, persistent first, then volatile. */
export async function findJournal(): Promise<{
  error?: string;
  path?: string;
}> {
  let machineId: string;
  try {
    machineId = (await readFile('/etc/machine-id', 'utf8')).trim();
  } catch (error) {
    return { error: `Cannot read /etc/machine-id: ${errorDetail(error)}` };
  }
  const errors: string[] = [];
  for (const root of ['/var/log/journal', '/run/log/journal']) {
    const path = join(root, machineId);
    try {
      await access(path);
      const result = await run('journalctl', [
        '--directory',
        path,
        '-n',
        '1',
        '-q',
      ]);
      if (result.code === 0) return { path };
      errors.push(
        `${path}: ${result.stderr.trim() || `journalctl exited with ${result.code}`}`,
      );
    } catch (error) {
      errors.push(
        `${path}: ${(error as NodeJS.ErrnoException).code ?? String(error)}`,
      );
    }
  }
  return { error: errors.join('; ') };
}

export interface Prompt {
  ask(question: string): Promise<string>;
  close(): void;
  /** False without a terminal: every question takes its default. */
  interactive: boolean;
}

/**
 * Asks on the terminal. Without one (the gateway sets up its own host
 * runner), every question takes its default.
 */
function terminalPrompt(): Prompt {
  if (!process.stdin.isTTY)
    return {
      ask: () => Promise.resolve(''),
      close: () => {},
      interactive: false,
    };
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return {
    ask: (question) => rl.question(question),
    close: () => rl.close(),
    interactive: true,
  };
}

/**
 * `gh` and `glab` for the runner image: the `--tools` flag, else the answer
 * on the terminal, else none.
 */
export async function chooseTools(
  flag: RunnerTool[] | undefined,
  prompt: Prompt,
  text: ReturnType<typeof runnerMessages>,
  print: (text: string) => void,
) {
  if (flag) return { tools: flag, asked: true };
  if (!prompt.interactive) return { tools: [], asked: false };
  for (;;) {
    const answer = (await prompt.ask(text.tools)).trim();
    const tools = parseRunnerTools(answer || 'none');
    if (tools) return { tools, asked: true };
    print(text.toolsInvalid(answer));
  }
}

/**
 * The runner's own git identity: each of `--git-name` and `--git-email`,
 * else the answer on the terminal, else the machine's global git identity
 * (`machine`). An empty value means none was found.
 */
export async function chooseGitIdentity(
  flags: GitIdentity,
  prompt: Prompt,
  text: ReturnType<typeof runnerMessages>,
  machine: GitIdentity,
): Promise<GitIdentity> {
  const name =
    flags.name ||
    (await prompt.ask(text.gitName(machine.name))).trim() ||
    machine.name;
  const email =
    flags.email ||
    (await prompt.ask(text.gitEmail(machine.email))).trim() ||
    machine.email;
  return { name, email };
}

const fixes = (locale: RunnerLocale) => runnerMessages(locale).fix;

/**
 * `tsugimori runner connect [<url> <code>] [--dir <dir>] [--local <workspace>]
 * [--tools none|gh|glab|gh,glab] [--git-name <name>] [--git-email <email>]`.
 * With `--local` and no code, a runner that is not paired yet gets its code
 * from the gateway of that workspace through `pairLocal` (`install.sh`).
 */
export async function runnerMain(
  argv: string[],
  {
    pairLocal,
    print = console.log,
    prompt,
  }: {
    pairLocal?: (
      workspace: string,
    ) => Promise<{ code: string; id: string; url: string }>;
    print?: (text: string) => void;
    prompt?: Prompt;
  } = {},
) {
  const locale: RunnerLocale = localeFromEnv();
  const text = () => runnerMessages(locale);
  useUserRuntimeDir();
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        dir: { type: 'string' },
        'git-email': { type: 'string' },
        'git-name': { type: 'string' },
        local: { type: 'string' },
        tools: { type: 'string' },
      },
    });
  } catch {
    print(text().usage);
    return 2;
  }
  const tools =
    parsed.values.tools === undefined
      ? undefined
      : parseRunnerTools(parsed.values.tools);
  const [action, url, code] = parsed.positionals;
  if (
    action !== 'connect' ||
    parsed.positionals.length === 2 ||
    parsed.positionals.length > 3 ||
    (parsed.values.tools !== undefined && !tools)
  ) {
    print(text().usage);
    return 2;
  }
  const paths = runnerPaths(parsed.values.dir ?? defaultRunnerDir());
  const sha = await runnerRevision();
  let target = url && code ? { url, code } : undefined;
  const paired = await access(paths.config).then(
    () => true,
    () => false,
  );
  if (!target && !paired && parsed.values.local && pairLocal) {
    try {
      const pairing = await pairLocal(resolve(parsed.values.local));
      print(text().localPairing(pairing.id));
      target = pairing;
    } catch (error) {
      print(
        text().localPairingFailed(
          error instanceof Error ? error.message : String(error),
        ),
      );
      return 1;
    }
  }
  if (target) {
    const result = await pair(paths, {
      url: target.url,
      code: target.code,
      sha,
      print,
      prompt: prompt ?? terminalPrompt(),
      ...(tools && { tools }),
      git: {
        name: parsed.values['git-name']?.trim() ?? '',
        email: parsed.values['git-email']?.trim() ?? '',
      },
      ...(parsed.values.local && { local: resolve(parsed.values.local) }),
    });
    if (result !== 0) return result;
  } else if (paired && !process.env.INVOCATION_ID && (await hasUserSystemd())) {
    // Run by hand (not by the service) on a paired runner without its unit:
    // an earlier pairing stopped after writing the config, so finish it.
    const installed = await access(unitPath()).then(
      () => true,
      () => false,
    );
    if (!installed) {
      let config = await readRunnerConfig(paths);
      if (tools) {
        config = { ...config, tools };
        await writeRunnerConfig(paths, config);
      }
      const chosen = await chooseBackend(config.isolation, fixes(locale));
      if (!chosen.kind) {
        print(
          text().backendFailed(
            chosen.failures
              .map((failure) =>
                text().backendError(
                  failure.backend,
                  failure.error,
                  failure.fix,
                ),
              )
              .join('\n'),
          ),
        );
        return 1;
      }
      print(text().resuming);
      try {
        await seedKnownHosts(paths);
        if (chosen.kind !== 'host') print(text().image);
        await createBackend(
          chosen.kind,
          await backendSetup(config, paths),
        ).ensure();
      } catch (error) {
        print(errorDetail(error));
        return 1;
      }
      target = { url: config.gateway.url, code: '' };
    }
  }
  if (target) {
    if (await hasUserSystemd()) {
      // The unit follows app/current, so it runs the new slot after an update.
      const cli = await stablePath(
        join(
          here,
          '..',
          '..',
          'cli',
          production ? 'dist/index.js' : 'src/cli.ts',
        ),
        here,
      );
      await installService(
        runnerUnit({ cli, dir: paths.root, node: process.execPath }),
      );
      print(text().service);
      // systemd keeps a lingering user's services running without a login.
      const lingering = await access(
        `/var/lib/systemd/linger/${userInfo().username}`,
      ).then(
        () => true,
        () => false,
      );
      if (!lingering) print(text().linger);
      return 0;
    }
    print(text().foreground);
  }
  return runLoop(paths, sha, print);
}

async function pair(
  paths: RunnerPaths,
  {
    code,
    git: gitFlags,
    local,
    print,
    prompt,
    sha,
    tools: toolsFlag,
    url,
  }: {
    code: string;
    /** `--git-name` and `--git-email`; an empty value is asked for. */
    git: GitIdentity;
    local?: string;
    print: (text: string) => void;
    prompt: Prompt;
    sha: string;
    tools?: RunnerTool[];
    url: string;
  },
) {
  const locale: RunnerLocale = localeFromEnv();
  const text = () => runnerMessages(locale);
  let token: string | undefined;
  const cancel = () => {
    print(text().cancelled);
    process.exit(130);
  };
  process.once('SIGINT', cancel);
  try {
    print(text().steps(Boolean(local)));
    // 1. Backends, before the code is spent.
    print(text().probing);
    const isolation = runnerDefaults.isolation;
    const chosen = await chooseBackend(isolation, fixes(locale));
    if (!chosen.kind) {
      print(
        text().backendFailed(
          chosen.failures
            .map((failure) =>
              text().backendError(failure.backend, failure.error, failure.fix),
            )
            .join('\n'),
        ),
      );
      return 1;
    }
    print(text().backendChosen(chosen.kind));
    // 2. Git identity, before the code is spent.
    const { name, email } = await chooseGitIdentity(
      gitFlags,
      prompt,
      text(),
      await readHostIdentity(),
    );
    if (!name || !email) {
      print(text().gitMissing);
      return 1;
    }
    // 3. gh and glab in the image.
    const { tools, asked } = await chooseTools(
      toolsFlag,
      prompt,
      text(),
      print,
    );
    print(
      asked
        ? text().toolsChosen(formatRunnerTools(tools))
        : text().toolsLater(paths.config),
    );
    // 4. Pairing code, once every local check passed.
    print(text().pairing);
    const response = await exchangeCode(url, {
      code,
      hostname: hostname(),
      protocol: runnerProtocol,
      sha,
    });
    if (response.status === 401) {
      // A spent, expired or unknown code: the gateway tells them apart only
      // in its own log.
      print(text().codeRefused);
      return 1;
    }
    if (response.status !== 200) {
      print(text().pairFailed(response.status, response.body.slice(0, 200)));
      return 1;
    }
    const paired = JSON.parse(response.body) as {
      local?: boolean;
      runnerId: string;
      token: string;
    };
    token = paired.token;
    print(text().paired(paired.runnerId));
    // 5. SSH key.
    await seedKnownHosts(paths);
    const { publicKey } = await ensureWorkKey(paths);
    print(text().sshKey(publicKey));
    // 6. Gateway-host extras.
    let localConfig: RunnerConfig['local'];
    if (local && paired.local) {
      const homes = await gatewayClaudeHomes(local);
      let home = homes[0]?.home;
      if (homes.length > 1) {
        const answer = (
          await prompt.ask(
            text().claudeHome(
              homes
                .map((entry, index) => `${index + 1}. ${entry.id}`)
                .join(' '),
            ),
          )
        ).trim();
        home =
          homes[
            Math.max(0, Math.min(homes.length - 1, Number(answer) - 1 || 0))
          ]?.home;
      }
      const journal = await findJournal();
      localConfig = {
        workspace: local,
        claudeHome: home ?? join(local, 'agents', 'claude', 'home'),
        ...(journal.path && { journal: journal.path }),
      };
    }
    const config: RunnerConfig = {
      gateway: { url, runnerId: paired.runnerId, token: paired.token },
      git: { name, email },
      isolation: [...runnerDefaults.isolation],
      maxJobs: runnerDefaults.maxJobs,
      resources: { ...runnerDefaults.resources },
      share: [],
      env: {},
      agent: { model: null },
      tools,
      ...(localConfig && { local: localConfig }),
    };
    await writeRunnerConfig(paths, config);
    await writeProxyEnv(paths.proxyEnv, process.env);
    // 7. Image and container.
    if (chosen.kind !== 'host') print(text().image);
    await createBackend(
      chosen.kind,
      await backendSetup(config, paths),
    ).ensure();
    return 0;
  } catch (error) {
    print(errorDetail(error));
    return 1;
  } finally {
    process.off('SIGINT', cancel);
    prompt.close();
    void token;
  }
}

/**
 * The backend's setup. A container's image installs the Claude CLI version
 * the gateway last sent, stored across restarts, unless `extra` follows it
 * live.
 */
async function backendSetup(
  config: RunnerConfig,
  paths: RunnerPaths,
  extra: Pick<BackendSetup, 'claudeVersion' | 'onImage' | 'turnRunning'> = {},
): Promise<BackendSetup> {
  const stored = await readClaudeCliVersion(paths);
  return {
    config,
    paths,
    codeMount: await codeMount(here),
    claudeVersion: () => stored,
    ...extra,
  };
}

/**
 * The tools where jobs run: the image installs the configured ones; on the
 * host they are whatever is on the PATH.
 */
export async function installedTools(
  kind: RunnerCapabilities['backend'],
  configured: readonly RunnerTool[],
  find = (tool: string) =>
    run('sh', ['-c', `command -v ${tool}`]).then(
      (result) => result.code === 0,
      () => false,
    ),
): Promise<RunnerTool[]> {
  if (kind !== 'host') return [...configured];
  const found = await Promise.all(runnerTools.map((tool) => find(tool)));
  return runnerTools.filter((_tool, index) => found[index]);
}

/**
 * The tools in `tools` that are logged in, by the exit code of
 * `<tool> auth status` run where jobs run with the jobs' environment. Its
 * output is discarded, so no account or token detail leaves the check.
 */
export async function loggedInTools(
  tools: readonly RunnerTool[],
  check: (script: string) => Promise<{ code: null | number }>,
): Promise<RunnerTool[]> {
  const ok = await Promise.all(
    tools.map((tool) =>
      check(`${tool} auth status >/dev/null 2>&1`).then(
        (result) => result.code === 0,
        () => false,
      ),
    ),
  );
  return tools.filter((_tool, index) => ok[index]);
}

async function runLoop(
  paths: RunnerPaths,
  sha: string,
  print: (text: string) => void,
) {
  const config = await readRunnerConfig(paths);
  const locale = localeFromEnv();
  const redactor = new Redactor();
  redactor.add(config.gateway.token);
  const proxy = proxySettings();
  for (const value of [proxy.http, proxy.https])
    if (value) {
      const parsed = new URL(value);
      redactor.add(decodeURIComponent(parsed.password));
    }
  const env = resolveRunnerEnv(config.env);
  redactor.add(...Object.values(env));
  for (const share of config.share) await access(share.path);
  const chosen = await chooseBackend(config.isolation, fixes(locale));
  if (!chosen.kind) {
    print(
      runnerMessages(locale).backendFailed(
        chosen.failures
          .map((failure) =>
            runnerMessages(locale).backendError(
              failure.backend,
              failure.error,
              failure.fix,
            ),
          )
          .join('\n'),
      ),
    );
    return 1;
  }
  await createMountSources(config, paths);
  // A container runner follows the gateway's Claude CLI version, starting
  // from the one it last sent; a host runner runs `claude` from the PATH.
  const claudeCli =
    chosen.kind === 'host'
      ? undefined
      : new ContainerClaudeCli({
          paths,
          log: (level, event, fields) =>
            logLine(redactor.redact, level, event, fields),
          backend: () => backend,
          turnRunning: () => loop.turnRunning(),
          ...(await readClaudeCliVersion(paths).then(
            (stored) => (stored ? { stored } : {}),
            (error: unknown) => {
              logLine(
                redactor.redact,
                'error',
                'runner.claude_cli_unreadable',
                {
                  detail: errorDetail(error),
                },
              );
              return {};
            },
          )),
        });
  const backend = createBackend(
    chosen.kind,
    // The loop is created below; the container asks it only later.
    await backendSetup(config, paths, {
      turnRunning: () => loop.turnRunning(),
      ...(claudeCli && {
        claudeVersion: () => claudeCli.wanted,
        onImage: () => claudeCli.imageSettled(),
      }),
    }),
  );
  const shared = Boolean(config.local);
  const claudeConfigDir = config.local
    ? chosen.kind === 'host'
      ? resolve(config.local.workspace, config.local.claudeHome)
      : containerPaths.claudeHome
    : undefined;
  await seedKnownHosts(paths);
  // A runner whose key was removed after pairing gets a new one; the gateway
  // shows it with `/runner show`.
  const workKey = await ensureWorkKey(paths);
  const sshPublicKey = workKey.publicKey;
  if (workKey.created)
    logLine(redactor.redact, 'warn', 'runner.work_key_created', {
      key: paths.key,
    });
  const tools = await installedTools(chosen.kind, config.tools);
  let gatewayHost: RunnerCapabilities['gatewayHost'];
  if (config.local) {
    const exists = (path: string) =>
      access(path).then(
        () => true,
        () => false,
      );
    const journal = config.local.journal
      ? await findJournal()
      : { error: 'No journal directory was found at pairing' };
    gatewayHost = {
      claudeHome: await exists(
        resolve(config.local.workspace, config.local.claudeHome),
      ),
      data: await exists(join(config.local.workspace, 'data')),
      journal: journal.path
        ? { available: true }
        : { available: false, error: journal.error ?? 'unavailable' },
    };
  }
  const agentStatus = () =>
    claudeStatus(backend, paths, {
      ...(config.local && { local: config.local }),
    }).catch((error: unknown) => {
      // An unreadable gateway config or credential file: jobs cannot tell
      // which login to use, so none is reported; a job dispatched meanwhile
      // fails with the same error.
      logLine(redactor.redact, 'error', 'runner.login_status_failed', {
        detail: errorDetail(error),
      });
      return { login: 'missing' as const };
    });
  // The gateway-host runner follows the gateway's Claude login unless it has
  // its own API key or setup token; it never runs a browser login of its own,
  // which would replace the gateway's shared login file.
  const login = new ClaudeLogin({
    agentStatus,
    backend,
    log: (level, event, fields) =>
      logLine(redactor.redact, level, event, fields as Record<string, unknown>),
    model: config.agent.model,
    paths,
    secret: (value) => redactor.add(value),
  });
  const updater = new RunnerUpdater({
    app: await installedApp(here),
    local: shared,
    log: (level, event, fields) =>
      logLine(redactor.redact, level, event, fields as Record<string, unknown>),
    sha,
    stop: (code) => loop.stop(code),
  });
  if (await updater.start()) return runnerUpdateExitCode;
  const connectHelper = join(
    here,
    production ? 'connect-proxy.js' : 'connect-proxy.ts',
  );
  const proxied = Boolean(proxy.https ?? proxy.http);
  const jobSetup = async () => {
    const login = await jobClaudeLogin(paths, config.local);
    const secrets = claudeSecretEnv(login.secrets);
    redactor.add(...Object.values(secrets));
    return {
      env: { ...env, ...secrets },
      ...(login.auth && { login: login.auth }),
    };
  };
  const jobEnv = async () => (await jobSetup()).env;
  const checkLoggedInTools = async () => {
    const values = await jobEnv();
    return loggedInTools(tools, (script) =>
      backend.exec(script, { env: values, timeoutMs: 30_000 }),
    );
  };
  // The owner logs `gh` in through the DM; never started by the runner.
  const ghLogin = tools.includes('gh')
    ? new GhLogin({
        backend,
        env: jobEnv,
        loggedInTools: checkLoggedInTools,
        log: (level, event, fields) =>
          logLine(
            redactor.redact,
            level,
            event,
            fields as Record<string, unknown>,
          ),
      })
    : undefined;
  const loop: RunnerLoop = new RunnerLoop({
    backend,
    backendErrors: chosen.failures,
    agentStatus,
    ...(claudeCli && { claudeCli }),
    onUpdate: (update) => updater.update(update),
    onWelcome: () => updater.welcomed(),
    jobEnv,
    jobSetup,
    loggedInTools: checkLoggedInTools,
    // The lead fetches and pushes itself with the work key; in a container
    // the key and the proxy helper are mounted at these paths.
    leadGitEnv: (remote, gitConfig) =>
      gitEnv(paths, {
        connectHelper,
        proxied,
        node: chosen.kind === 'host' ? process.execPath : 'node',
        remote,
        ...(gitConfig && { config: gitConfig }),
      }),
    config,
    git: {
      paths,
      env: (remote) => ({
        ...process.env,
        ...gitEnv(paths, { connectHelper, proxied, remote }),
      }),
    },
    mcpHelper: join(here, production ? 'job-mcp.js' : 'job-mcp.ts'),
    paths,
    redactor,
    sha,
    sshPublicKey,
    tools,
    version: await packageVersion(),
    ...(claudeConfigDir && { claudeConfigDir }),
    ...(gatewayHost && { gatewayHost }),
    login,
    ...(ghLogin && { ghLogin }),
  });
  const cleanup = runnerCleanupCommands(
    config.gateway.runnerId,
    chosen.kind,
    paths.root,
  ).join('\n');
  const stop = () => loop.stop(0);
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  logLine(redactor.redact, 'info', 'runner.started', {
    backend: chosen.kind,
    sha,
  });
  return loop.run(print, cleanup);
}

export { runnerUpdateExitCode };
