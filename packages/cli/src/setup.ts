import type { Config } from '@tsugimori/config';
import type { CheckReport, PluginRegistry, SetupIO } from '@tsugimori/core';
import type { SetupDependencies, SetupRequest } from '@tsugimori/core';

import { loadConfig, updateSettings } from '@tsugimori/config';
import {
  chromiumInstallPlan,
  EnvironmentChecks,
  systemInstallPlan,
} from '@tsugimori/core';
import { plainSetupText, SetupError } from '@tsugimori/core';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';

export function doctorText(items: CheckReport[], locale?: 'en' | 'zh-TW') {
  return items
    .map(({ detail, fix, localized, status, target, title }) => {
      const translation = locale === 'zh-TW' ? localized?.[locale] : undefined;
      return [
        `[${status.toUpperCase()}] ${target} · ${translation?.title ?? title}: ${translation?.detail ?? detail}`,
        ...(fix?.command ? [`  ${fix.command.join(' ')}`] : []),
        ...(fix?.hint ? [`  ${translation?.hint ?? fix.hint}`] : []),
      ].join('\n');
    })
    .join('\n');
}

export function shellCommand(args: readonly string[]) {
  return args
    .map((arg) =>
      /^[a-zA-Z0-9_./-]+$/.test(arg)
        ? arg
        : `'${arg.replaceAll("'", "'\\''")}'`,
    )
    .join(' ');
}

function missingSetup(
  config: Config,
  workspace: string,
  registry: PluginRegistry,
) {
  const [platforms, agents] = [config.platforms, config.agents];
  const groups = [];
  if (platforms.length === 0)
    groups.push({ category: 'platform', kinds: ['telegram'] } as const);
  if (agents.length === 0) {
    const kinds = [...registry.agentKinds];
    if (registry.agentKinds.has('codex')) {
      kinds.splice(kinds.indexOf('codex'), 1);
      kinds.unshift('codex');
    }
    groups.push({ category: 'agent', kinds } as const);
  }
  return groups.map(({ category, kinds }) => ({
    category,
    kinds,
    commands: kinds.map((kind) => [
      'setup',
      category,
      kind,
      '--dir',
      workspace,
    ]),
  }));
}

export function hasTerminal() {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

async function readAnswer(text: string) {
  const io = terminalIO();
  try {
    return (await io.prompt({ text })).trim().toLowerCase();
  } catch (error) {
    if (!io.signal.aborted && !io.cancelSignal.aborted) throw error;
    return '';
  } finally {
    io.close();
  }
}

export async function guideWorkspace(
  workspace: string,
  registry: PluginRegistry,
  run: (request: SetupRequest) => Promise<void>,
) {
  const { config } = await loadConfig(workspace, registry);
  for (const { category, kinds } of missingSetup(config, workspace, registry)) {
    if (category === 'platform') {
      if (/^y(es)?$/.test(await readAnswer('Set up Telegram? [y/N]')))
        await run({ mode: 'add', category, kind: 'telegram' });
    } else if (kinds.length) {
      for (;;) {
        const text = `Choose an agent (${kinds.map((kind, i) => `${i + 1}. ${kind}`).join(', ')}) or press Enter to skip.`;
        const answer = await readAnswer(text);
        if (!answer || answer === 'skip') break;
        const kind = kinds.find(
          (kind, i) => answer === kind || answer === String(i + 1),
        );
        if (kind) {
          await run({ mode: 'add', category, kind });
          break;
        }
      }
    }
  }
}

export async function runSetup(
  deps: SetupDependencies,
  workspace: string,
  registry: PluginRegistry,
  {
    yes,
    upgrade,
    print,
    installer,
  }: {
    installer?: { prefix: string[]; remaining(command: string): void };
    print(text: string): void;
    upgrade: boolean;
    yes: boolean;
  },
) {
  const checks = new EnvironmentChecks(deps, workspace);
  const snapshot = await loadConfig(workspace, registry);
  const guidance = missingSetup(snapshot.config, workspace, registry);
  const retry = () =>
    installer?.remaining(
      shellCommand([...installer.prefix, 'setup', workspace, '--yes']),
    );
  const printGuidance = () => {
    for (const { category, commands } of guidance) {
      print(
        `No ${category} is configured.${commands.length > 1 ? ' Choose one of these commands.' : ''}`,
      );
      for (const args of commands) {
        const command = shellCommand([
          ...(installer?.prefix ?? ['tsugimori']),
          ...args,
        ]);
        if (installer) installer.remaining(command);
        else print(`  ${command}`);
      }
    }
  };
  if (installer && guidance.length) {
    printGuidance();
    retry();
    return 0;
  }
  const ctx = checks.context({ id: 'core', kind: 'core' });
  const reports = [
    ...(await checks.core(snapshot)),
    ...(await checks.features(snapshot, registry)),
  ];
  const { command, missing, sudo } = await systemInstallPlan(ctx, reports);
  let failed = false;
  const runInstall = async (command: [string, ...string[]], sudo: boolean) => {
    const text = shellCommand(command);
    print(text);
    if (
      yes &&
      (!installer ||
        !sudo ||
        !hasTerminal() ||
        /^y(es)?$/.test(
          await readAnswer('Allow this command to use sudo? [y/N]'),
        ))
    ) {
      try {
        if (
          (
            await ctx.runCommand(command, {
              interactive: true,
              timeoutMs: 30 * 60_000,
            })
          ).exitCode === 0
        )
          return;
      } catch {
        // Keep the same retry command for failed and interrupted installs.
      }
      failed = true;
      print('System package installation failed.');
    }
    installer?.remaining(text);
  };
  if (command) await runInstall(command, sudo);
  else if (missing.length) {
    print(
      `Install these packages with your system package manager: ${missing.map(({ name }) => name).join(', ')}.`,
    );
    failed = yes;
    retry();
  }
  printGuidance();
  for (const { command, sudo } of await chromiumInstallPlan(
    snapshot.config,
    ctx,
  ))
    await runInstall(command, sudo);
  for (const item of reports) {
    if (
      item.status === 'fail' &&
      !missing.some(
        ({ id, target }) => id === item.id && target === item.target,
      )
    )
      print(doctorText([item]));
  }
  for (const agent of snapshot.config.agents) {
    if (agent.enabled === false) continue;
    const plugin = registry.forInstance('agent', agent.kind);
    if (!plugin?.install) {
      const items = await checks.plugin(
        plugin,
        checks.context(agent),
        `agent/${agent.id}`,
        'agent',
      );
      if (items.length) print(doctorText(items, snapshot.config.locale));
      continue;
    }
    try {
      const version = await plugin.install(
        checks.context(agent, undefined, plugin.name),
        { upgrade },
      );
      if (!version) continue;
      if (agent.version !== version)
        await updateSettings(workspace, registry, (config) => {
          const current = config.agents.find(
            ({ id, kind }) => id === agent.id && kind === agent.kind,
          );
          if (!current || current.version !== agent.version)
            throw new SetupError(
              'The agent configuration changed during installation.',
            );
          current.version = version;
        });
      print(`${agent.id} CLI ready at version ${version}.`);
    } catch (error) {
      failed = true;
      retry();
      print(
        `${agent.id}: ${error instanceof SetupError ? error.message : 'CLI installation failed.'}`,
      );
    }
  }
  for (const plugin of registry.workspacePlugins) {
    const options = snapshot.config.plugins?.[plugin.name];
    if (!options || options.enabled === false || !plugin.install) continue;
    try {
      const version = await plugin.install(
        checks.context({ id: plugin.name, kind: plugin.name, options }),
        { upgrade },
      );
      if (!version) continue;
      if (options.version !== version)
        await updateSettings(workspace, registry, (config) => {
          const current = config.plugins?.[plugin.name];
          if (!current || current.version !== options.version)
            throw new SetupError(
              'The plugin configuration changed during installation.',
            );
          current.version = version;
        });
      print(`${plugin.name} CLI ready at version ${version}.`);
    } catch (error) {
      failed = true;
      retry();
      print(
        `${plugin.name}: ${error instanceof SetupError ? error.message : 'CLI installation failed.'}`,
      );
    }
  }
  return failed ? 1 : 0;
}

export function terminalIO() {
  const abort = new AbortController();
  const cancel = new AbortController();
  const signal = AbortSignal.any([abort.signal, cancel.signal]);
  let hidden = false;
  const isTerminal = hasTerminal();
  const output = new Writable({
    write(chunk, _encoding, callback) {
      if (hidden) callback();
      else process.stdout.write(chunk, callback);
    },
  });
  const terminal = createInterface({
    input: process.stdin,
    output,
    terminal: isTerminal,
  });
  terminal.on('SIGINT', () => cancel.abort());
  const handleCancel = (text: string) => {
    if (text.trim().toLowerCase() === '/cancel') cancel.abort();
  };
  terminal.on('line', handleCancel);
  terminal.once('close', () => abort.abort());
  return {
    signal: abort.signal,
    cancelSignal: cancel.signal,
    secretInput: 'terminal',
    show: async (text, options) => {
      text = plainSetupText(text);
      console.log(options?.code ? `${text}\n${options.code}` : text);
    },
    async prompt({ secret, text }) {
      text = plainSetupText(text);
      if (secret && !isTerminal)
        throw new SetupError('Secret entry requires an interactive terminal.');
      hidden = secret === true;
      if (hidden) process.stdout.write(text + ' ');
      try {
        const answer = await terminal.question(hidden ? '' : text + ' ', {
          signal,
        });
        handleCancel(answer);
        signal.throwIfAborted();
        return answer;
      } finally {
        if (hidden) process.stdout.write('\n');
        hidden = false;
      }
    },
    close: () => terminal.close(),
  } satisfies SetupIO & { close(): void };
}
