import type {
  DisplayHandoffService,
  PluginLifecycleContext,
} from '@tsugimori/plugin-sdk';

import { definePlugin, untilAborted } from '@tsugimori/plugin-sdk';
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import type { RestartBackoff } from './supervisor.ts';

import {
  configSchema,
  defaultDisplay,
  handoffOptions,
  pluginName,
  validateConfig,
} from './config.ts';
import { handoffChecks, installHandoff } from './install.ts';
import { defaultRestartBackoff, Supervisor } from './supervisor.ts';

export interface HandoffPluginDependencies {
  restartBackoff?: RestartBackoff;
}

export default function handoffSelkies({
  restartBackoff = defaultRestartBackoff,
}: HandoffPluginDependencies = {}) {
  let current: Supervisor | undefined;
  let queue = Promise.resolve();
  const listeners = new Set<() => void>();
  const changed = () => {
    for (const listener of listeners) listener();
  };
  const handoff: DisplayHandoffService = {
    get display() {
      return current?.options.display ?? defaultDisplay;
    },
    available: () => current?.available() ?? false,
    begin: async (signal) => current?.begin(signal),
    controlUrl: () => current?.controlUrl(),
    viewerUrl: () => current?.viewerUrl(),
    ownerActive: () => current?.ownerActive() ?? false,
    onOwnerChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };

  const update = <T>(work: () => Promise<T>) => {
    const pending = queue.then(work);
    queue = pending.then(
      () => {},
      () => {},
    );
    return pending;
  };
  const start = async (ctx: PluginLifecycleContext, signal: AbortSignal) => {
    const session = await update(async () => {
      signal.throwIfAborted();
      const options = handoffOptions(ctx.options);
      if (!current || !isDeepStrictEqual(current.options, options)) {
        await current?.stop();
        signal.throwIfAborted();
        current = new Supervisor(ctx, options, changed, restartBackoff);
      }
      return current;
    });
    await untilAborted(signal, () => session.started);
  };

  return definePlugin({
    name: pluginName,
    requiresConfig: true,
    configSchema,
    validateConfig,
    checks: (ctx) =>
      handoffChecks(ctx, (port) => current?.ownsPort(port) ?? false),
    install: installHandoff,
    managedRuntimePaths: (workspace) => [
      resolve(workspace, '..', 'runtime', pluginName),
    ],
    workspaceSetup: { label: 'Selkies browser handoff' },
    setupSteps: [
      { id: 'install', title: 'Install Selkies', run: (ctx) => ctx.install() },
    ],
    hooks: {
      'config.applied': { mode: 'sync', timeoutMs: 20_000, run: start },
      'gateway.started': { mode: 'sync', timeoutMs: 20_000, run: start },
      'gateway.stopping': {
        mode: 'sync',
        timeoutMs: 5_000,
        run: () =>
          update(async () => {
            await current?.stop();
            current = undefined;
          }),
      },
    },
    webReaderServices: ['display.handoff'],
    workspaceServices: { 'display.handoff': () => handoff },
  });
}
