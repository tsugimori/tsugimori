import type { Config } from '@tsugimori/config';
import type { PromptChoice } from '@tsugimori/plugin-sdk';
import type { Store } from '@tsugimori/storage';
import type { Tracer } from '@tsugimori/trace';

import {
  isInstanceId,
  plainSetupText,
  setupCode,
  SetupError,
} from '@tsugimori/plugin-sdk';

import type { PreparedRemoval } from './chat-removal.ts';
import type { Logger } from './hooks.ts';
import type { GitIdentity } from './runner-protocol.ts';
import type { RunnerHub } from './runners.ts';

import { describeError } from './errors.ts';
import {
  formatGitIdentity,
  formatRunnerTools,
  parseGitIdentity,
  parseRunnerTools,
  runnerCleanupCommands,
  runnerPaths,
} from './runner-protocol.ts';
import { systemMessages } from './system-messages.ts';

/** Where `/setup add runner` was run and by whom. */
export interface RunnerSetupContext {
  actor: { adapterId: string; userId: string };
  chat: { adapterId: string; chatId: string; threadId?: string };
  /** Posts a follow-up in the chat where setup ran. */
  post(text: string): Promise<void>;
  reply(text: string, choices?: PromptChoice[]): Promise<void>;
}

interface Dependencies {
  /**
   * Removes a removed runner's settings (`runners.<id>` in tsugimori.json),
   * so a new runner with the same ID starts with the defaults.
   */
  forgetSettings(id: string): Promise<void>;
  /** This host's global git identity, as `git config --global` reads it. */
  hostGitIdentity(): Promise<GitIdentity | undefined>;
  hub: RunnerHub;
  locale(): Config['locale'];
  /** The loopback base of the webhook listener, such as `ws://127.0.0.1:8787`. */
  localUrl(): string | undefined;
  log: Logger;
  /** Whether the public webhook endpoint is published and healthy. */
  publicReady(): boolean;
  /** The public URL of a path on the webhook endpoint, when it is published. */
  publicUrl(path: string): string | undefined;
  /**
   * Runs `tsugimori runner connect …` on this host as the gateway's user and
   * resolves with its exit status and output.
   */
  runConnect(args: string[]): Promise<{ code: number; output: string }>;
  /**
   * Sends a private message to the owner's DM; false when no DM took it.
   * `origin` is the platform the request came from.
   */
  sendOwnerSecret(
    text: string,
    target: string,
    origin: string,
  ): Promise<boolean>;
  store: Store;
  trace: Tracer;
  workspace: string;
}

/** The first free ID of `runner`, `runner-2`, `runner-3`, … */
export function suggestedRunnerId(taken: ReadonlySet<string>) {
  if (!taken.has('runner')) return 'runner';
  for (let n = 2; ; n++) if (!taken.has(`runner-${n}`)) return `runner-${n}`;
}

/**
 * `/setup add runner`, `/setup login <runner>` and `/setup remove runner`:
 * registration by a one-use pairing code (the owner running setup is the
 * approval), a Claude login relayed through the owner's DM, and removal.
 */
export class RunnerSetup {
  readonly #deps: Dependencies;

  constructor(deps: Dependencies) {
    this.#deps = deps;
  }

  #m() {
    return systemMessages(this.#deps.locale()).runners;
  }

  /**
   * `args` is what follows `/setup add runner`:
   * `[here|remote] [--id <id>] [--tools none|gh|glab|gh,glab]
   * [--git machine|<name> <email>]`. Without a place it states the steps and
   * offers both as buttons; without a tool choice it asks with buttons which
   * of `gh` and `glab` the image gets; without a git identity it asks for
   * the runner's own one, offering the machine's global git identity (what
   * `runner connect` defaults to) as a button.
   */
  async add(args: string, context: RunnerSetupContext) {
    const m = this.#m();
    const tokens = args.split(/\s+/u).filter(Boolean);
    const options = new Map<string, string | undefined>();
    const rest: string[] = [];
    for (let index = 0; index < tokens.length; index++) {
      const token = tokens[index]!;
      if (token === '--id' || token === '--tools')
        options.set(token, tokens[++index]);
      else if (token === '--git') {
        // A name may have spaces: the value runs to the next option.
        const value: string[] = [];
        while (
          index + 1 < tokens.length &&
          !tokens[index + 1]!.startsWith('--')
        )
          value.push(tokens[++index]!);
        options.set(token, value.join(' ') || undefined);
      } else rest.push(token);
    }
    const gitText = options.get('--git');
    const git =
      gitText === undefined || gitText === 'machine'
        ? undefined
        : parseGitIdentity(gitText);
    const where = rest[0];
    // Without --id a remote runner takes over the remote record that stopped
    // mid-pairing; anything else gets a new ID.
    const stuck =
      options.has('--id') || where !== 'remote' ? undefined : this.#stuck();
    const id = options.has('--id')
      ? options.get('--id')
      : (stuck?.id ??
        suggestedRunnerId(
          new Set(this.#deps.store.listRunners().map((runner) => runner.id)),
        ));
    const toolsText = options.get('--tools');
    const tools =
      toolsText === undefined ? undefined : parseRunnerTools(toolsText);
    if (
      !id ||
      !isInstanceId(id) ||
      rest.length > 1 ||
      (options.has('--tools') && !tools) ||
      (options.has('--git') && gitText !== 'machine' && !git)
    ) {
      await context.reply(m.usage);
      return;
    }
    if (where === undefined) {
      // A stuck remote record decides the remote ID once that place is
      // chosen, so the remote button leaves the ID open.
      const remoteOpen = !options.has('--id') && this.#stuck() !== undefined;
      await context.reply(`${m.plan}\n${m.name(id)}\n${m.where}`, [
        { value: `runner here --id ${id}`, label: m.thisHost },
        {
          value: remoteOpen ? 'runner remote' : `runner remote --id ${id}`,
          label: m.anotherMachine,
        },
      ]);
      return;
    }
    if (where !== 'here' && where !== 'remote') {
      await context.reply(m.usage);
      return;
    }
    if (where === 'remote' && !this.#deps.publicReady()) {
      await context.reply(m.needsIngress);
      return;
    }
    const takeover = stuck
      ? stuck.tokenHash
        ? m.replacesStuck(stuck.id)
        : m.reusesStuck(stuck.id)
      : undefined;
    if (!tools) {
      const choice = (value: string, label: string) => ({
        value: `runner ${where} --id ${id} --tools ${value}`,
        label,
      });
      await context.reply(takeover ? `${takeover}\n${m.tools}` : m.tools, [
        choice('none', m.noTools),
        choice('gh', 'gh'),
        choice('glab', 'glab'),
        choice('gh,glab', m.bothTools),
      ]);
      return;
    }
    const toolsArg = formatRunnerTools(tools);
    if (!options.has('--git')) {
      const typed = `/setup add runner ${where} --id ${id} --tools ${toolsArg} --git <name> <email>`;
      // This host's global identity is what `runner connect` reads here;
      // another machine's is read there.
      const machine =
        where === 'here' ? await this.#deps.hostGitIdentity() : undefined;
      const usable = where === 'remote' || Boolean(machine);
      await context.reply(
        [
          ...(takeover ? [takeover] : []),
          m.gitStep,
          where === 'remote'
            ? m.gitRemote
            : machine
              ? m.gitHere(formatGitIdentity(machine))
              : m.gitHereMissing,
          m.gitTyped(typed),
        ].join('\n'),
        usable
          ? [
              {
                value: `runner ${where} --id ${id} --tools ${toolsArg} --git machine`,
                label: machine ? formatGitIdentity(machine) : m.gitMachineLabel,
              },
            ]
          : [],
      );
      return;
    }
    if (where === 'remote') {
      const code = this.#pairing(id, false, context);
      await this.#deps.hub.syncRoutes();
      const url = this.#deps.publicUrl(runnerPaths.socket);
      if (!url) {
        await context.reply(m.needsIngress);
        return;
      }
      const sent = await this.#deps.sendOwnerSecret(
        m.code(url, code, toolsArg, git),
        `runner/${id}`,
        context.chat.adapterId,
      );
      const result = sent ? m.codeSent(id) : m.codeNotSent(id);
      await context.reply(takeover ? `${takeover}\n${result}` : result);
      return;
    }
    const base = this.#deps.localUrl();
    if (!base) {
      await context.reply(m.localFailed(id, m.noListener));
      return;
    }
    const code = this.#pairing(id, true, context);
    await this.#deps.hub.syncRoutes();
    await context.reply(m.localStarted(id));
    void this.#connectHere(
      id,
      `${base}${runnerPaths.socket}`,
      code,
      toolsArg,
      git,
      context,
    );
  }

  /**
   * A pairing for a runner on this host without a chat, for `install.sh`
   * through the workspace control socket. The runner connects over loopback.
   * `runner connect --local` asks only when this host has no `runner.json`,
   * so a paired local runner that is not connected stopped mid-setup after
   * its code was spent: it is paired again under the same ID. A connected
   * one is kept. Only a runner that paired over loopback counts as local.
   */
  async pairHere(actor: RunnerSetupContext['actor']) {
    const m = this.#m();
    const runners = this.#deps.store.listRunners();
    const paired = runners.find((runner) => runner.local && runner.pairedAt);
    if (paired && this.#deps.hub.connected(paired.id))
      throw new SetupError(plainSetupText(m.localExists(paired.id)));
    const id =
      paired?.id ??
      runners.find((runner) => runner.local)?.id ??
      suggestedRunnerId(new Set(runners.map((runner) => runner.id)));
    const base = this.#deps.localUrl();
    if (!base)
      throw new SetupError(plainSetupText(m.localFailed(id, m.noListener)));
    const code = this.#deps.hub.createPairing(id, {
      actor,
      local: true,
      setupChat: null,
    });
    await this.#deps.hub.syncRoutes();
    this.#deps.trace.record('runner.local_pairing', {
      runnerId: id,
      ...(paired && { repaired: true }),
    });
    return { id, url: `${base}${runnerPaths.socket}`, code };
  }

  /**
   * The remote runner record that stopped mid-pairing: never connected, not
   * connected now and holding no unexpired code. A record without a token
   * whose code expired counts too. The oldest one first.
   */
  #stuck() {
    const now = Date.now();
    return this.#deps.store
      .listRunners()
      .filter(
        (runner) =>
          !runner.local &&
          runner.lastConnectedAt === null &&
          !this.#deps.hub.connected(runner.id) &&
          !(runner.pairingDigest && (runner.pairingExpiresAt ?? 0) > now),
      )
      .sort((a, b) => a.createdAt - b.createdAt)[0];
  }

  #pairing(id: string, local: boolean, context: RunnerSetupContext) {
    return this.#deps.hub.createPairing(id, {
      actor: context.actor,
      local,
      setupChat: context.chat,
    });
  }

  /** The gateway runs the pairing step on its own host (§10.1, "this host"). */
  async #connectHere(
    id: string,
    url: string,
    code: string,
    tools: string,
    git: GitIdentity | undefined,
    context: RunnerSetupContext,
  ) {
    const m = this.#m();
    let result: { code: number; output: string };
    try {
      result = await this.#deps.runConnect([
        'runner',
        'connect',
        url,
        code,
        '--local',
        this.#deps.workspace,
        '--tools',
        tools,
        ...(git ? ['--git-name', git.name, '--git-email', git.email] : []),
      ]);
    } catch (error) {
      result = { code: -1, output: describeError(error) };
    }
    this.#deps.trace.record(
      'runner.local_setup',
      { runnerId: id, exitCode: result.code },
      0,
      result.code === 0 ? 'ok' : 'error',
    );
    if (result.code === 0) return;
    this.#deps.log({
      level: 'error',
      event: 'runner.local_setup_failed',
      runnerId: id,
      error: `exit ${result.code}\n${result.output}`,
    });
    await context
      .post(m.localFailed(id, result.output.trim().slice(-3000) || '—'))
      .catch(() => {});
  }

  /**
   * `/setup login <runner> [login|token|api-key|gateway]`. `gateway` drops a
   * gateway-host runner's own login, so it follows the gateway's again.
   */
  async login(
    id: string,
    method: string,
    reply: (text: string) => Promise<void>,
  ) {
    const m = this.#m();
    if (
      method &&
      method !== 'login' &&
      method !== 'token' &&
      method !== 'api-key' &&
      method !== 'gateway'
    ) {
      await reply(m.loginUsage);
      return;
    }
    const chosen = (method || 'login') as
      'api-key' | 'gateway' | 'login' | 'token';
    const local = Boolean(this.#deps.store.getRunner(id)?.local);
    // A gateway-host runner shares the gateway's login file, so it takes no
    // browser login of its own; only it has a gateway login to follow.
    if ((chosen === 'gateway' && !local) || (chosen === 'login' && local)) {
      this.#deps.trace.record(
        'runner.login_refused',
        { runnerId: id, method: chosen },
        0,
        'error',
      );
      await reply(
        chosen === 'gateway' ? m.loginGatewayRemote(id) : m.loginShared(id),
      );
      return;
    }
    try {
      await this.#deps.hub.startLogin(id, chosen);
      await reply(
        chosen === 'gateway' ? m.loginFollowsGateway(id) : m.loginStarted(id),
      );
    } catch (error) {
      this.#deps.log({
        level: 'warn',
        event: 'runner.login_start_failed',
        runnerId: id,
        error: describeError(error),
      });
      await reply(
        m.loginFailed(
          id,
          error instanceof Error ? error.message : String(error),
        ),
      );
    }
  }

  /** The confirmation plan of `/setup remove runner <id>`. */
  removal(id: string, locale: Config['locale']): PreparedRemoval {
    const m = systemMessages(locale).runners;
    const runner = this.#deps.store.getRunner(id);
    if (!runner)
      throw new SetupError(
        m.unknown(
          id,
          this.#deps.store
            .listRunners()
            .map((entry) => entry.id)
            .join(', ') || '—',
        ),
      );
    const jobs = this.#deps.store.activeRunnerJobs(id);
    const backend = this.#deps.hub.capabilities(id)?.backend ?? null;
    return {
      locale,
      target: `runner/${id}`,
      text: m.removalPlan(
        id,
        jobs.map((job) => `${job.id.slice(0, 8)} ${job.label}`),
      ),
      execute: async () => {
        const { cancelled } = await this.#deps.hub.remove(id);
        await this.#deps.forgetSettings(id).catch((error: unknown) =>
          this.#deps.log({
            level: 'error',
            event: 'runner.settings_forget_failed',
            runnerId: id,
            error: describeError(error),
          }),
        );
        return m.removed(
          id,
          cancelled,
          runnerCleanupCommands(id, backend)
            .map((line) => setupCode(line))
            .join('\n'),
        );
      },
    };
  }
}
