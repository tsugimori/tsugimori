import type {
  PluginLifecycleContext,
  TaskToolContext,
} from '@tsugimori/plugin-sdk';

import { definePlugin, ToolFailure } from '@tsugimori/plugin-sdk';
import { lstatSync } from 'node:fs';
import { lstat, rename, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import type { BrowseTask } from './web-browse.ts';

import { browserCredentials } from './browser-credentials.ts';
import { BrowserDownloads } from './browser-downloads.ts';
import { launchBrowser, TaskBrowserSession } from './browser-session.ts';
import {
  browserOptions,
  browserPluginName,
  configSchema,
  validateConfig,
} from './config.ts';
import { browserChecks, installBrowser } from './install.ts';
import { PersistentBrowser } from './persistent-browser.ts';
import { webActTool } from './web-act.ts';
import { browserRedactor, webBrowseTool } from './web-browse.ts';
import { webHandoffTool } from './web-handoff.ts';
import { browserMediaExtractor } from './web-media-browser.ts';
import { exportMediaCookies } from './web-media-cookies.ts';
import { webRemoveSiteTool, webRequestSiteTool } from './web-request-site.ts';

async function directoryIfPresent(path: string) {
  const info = await lstat(path).catch((error: unknown) => {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT'))
      throw error;
  });
  if (!info) return false;
  if (!info.isDirectory())
    throw new Error('Expected a private browser runtime directory');
  return true;
}

async function migrateProfile(runtimeDir: string) {
  const legacy = join(dirname(runtimeDir), 'browser');
  const current = await directoryIfPresent(runtimeDir);
  if (current) await rm(join(runtimeDir, 'owner.lock'), { force: true });
  if (!(await directoryIfPresent(legacy))) return;
  await rm(join(legacy, 'owner.lock'), { force: true });
  if (!current) {
    await rename(legacy, runtimeDir);
    return;
  }
  // Setup may have created the new directory for the executable cache.
  // A provisioned new profile takes precedence over the legacy data.
  const destination = join(runtimeDir, 'profile');
  if (lstatSync(destination, { throwIfNoEntry: false })) return;
  await rename(join(legacy, 'profile'), destination).catch((error: unknown) => {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT'))
      throw error;
  });
}

export default function browserChromium() {
  let settings = browserOptions({ sites: [] });
  let browser: PersistentBrowser | undefined;
  let active = new AbortController();
  let configured: Promise<void> | undefined;
  let startupCheck: ReturnType<typeof browserChecks> | undefined;
  const tasks = new Map<string, () => BrowseTask | undefined>();
  const sites = () => settings.sites;
  const configure = async (
    ctx: PluginLifecycleContext,
    signal: AbortSignal,
  ) => {
    if (active.signal.aborted) active = new AbortController();
    settings = browserOptions(ctx.options);
    configured ??= migrateProfile(ctx.runtimeDir).catch((error: unknown) => {
      configured = undefined;
      throw error;
    });
    await configured;
    signal.throwIfAborted();
    const routes = ctx.getService('web.routes');
    routes?.refresh();
    const display = settings.sites.length ? settings.display : undefined;
    const handoff = ctx.getService('display.handoff');
    if (browser?.display === display) {
      browser?.setHandoff(handoff);
      return;
    }
    const previous = browser;
    browser = undefined;
    await previous?.close();
    signal.throwIfAborted();
    if (!display || active.signal.aborted) return;
    const current = new PersistentBrowser(
      ctx.runtimeDir,
      display,
      undefined,
      routes && { routes, sites },
      handoff,
    );
    browser = current;
    void current.start().catch(() => {
      if (current === browser)
        ctx.warn(
          'web.headed_browser_unavailable',
          'Headed Chromium could not start. Check the X display and install Chromium for the gateway service user.',
        );
    });
  };

  function taskTools(ctx: TaskToolContext) {
    if (!ctx.webAllowed || active.signal.aborted) return { tools: [] };
    const activeSignal = active.signal;
    const routes = ctx.getService('web.routes');
    const siteOptions = {
      config: () => settings,
      hasSystemGrant: ctx.hasSystemGrant,
      isOwner: ctx.isOwner,
      log: ctx.log,
      reloadConfig: ctx.reloadConfig,
      routes,
      updateOptions: ctx.updateOptions,
    };
    const siteTools = settings.display
      ? [webRequestSiteTool(siteOptions), webRemoveSiteTool(siteOptions)]
      : [];
    if (ctx.deferredTool)
      return {
        tools: siteTools.filter(({ name }) => name === ctx.deferredTool),
      };
    let current:
      | { attempt: AbortSignal; close(): Promise<void>; task: BrowseTask }
      | undefined;
    const pending = new Set<Promise<void>>();
    const conversation = JSON.stringify([ctx.chat.adapterId, ctx.chat.chatId]);
    const getTask = () => {
      const attempt = ctx.attemptSignal();
      if (attempt.aborted || ctx.signal.aborted || activeSignal.aborted) return;
      if (current?.attempt === attempt) return current.task;
      const lifetime = new AbortController();
      const scope = AbortSignal.any([
        ctx.signal,
        activeSignal,
        attempt,
        lifetime.signal,
      ]);
      const redactions = new Set<string>();
      const session = new TaskBrowserSession(scope, (signal) =>
        launchBrowser(signal, ctx.runtimeDir),
      );
      const downloads = new BrowserDownloads(
        scope,
        undefined,
        undefined,
        ctx.registerTemporaryFile,
      );
      const egress = {
        audit: ctx.auditBrowserEgress,
        notify: (host: string, site: string) => {
          const text =
            ctx.locale === 'zh-TW'
              ? `已阻擋瀏覽器傳送機密資料。任務 ${ctx.taskId}，目的主機 ${host}，機密資料所屬網站 ${site}。`
              : `Blocked browser secret egress. Task ${ctx.taskId}, destination host ${host}, secret site ${site}.`;
          void ctx.notifyOwner(text, 'browser.egress').catch(() => {});
        },
      };
      let registered: PersistentBrowser | undefined;
      const task: BrowseTask = {
        browser: session,
        downloads,
        redact: ctx.redact,
        persistent: {
          browser: () => {
            if (!scope.aborted && browser) {
              browser.registerTask(scope, conversation, redactions, egress);
              registered = browser;
              return browser;
            }
          },
          redact: ctx.redact,
          redactions,
          sites,
          task: scope,
        },
      };
      let closing: Promise<void> | undefined;
      const close = () =>
        (closing ??= (async () => {
          // Defer the abort until the close promise has been assigned.
          await Promise.resolve();
          scope.removeEventListener('abort', abort);
          lifetime.abort();
          await Promise.all([
            session.close(),
            registered?.closeTask(scope),
            downloads.close(),
          ]);
        })());
      const abort = () => {
        const work = close();
        pending.add(work);
        void work.then(
          () => pending.delete(work),
          () => {},
        );
      };
      scope.addEventListener('abort', abort, { once: true });
      current = { attempt, task, close };
      return task;
    };
    tasks.set(ctx.taskId, getTask);
    ctx.registerRedactor((text) => {
      const task = getTask() ?? current?.task;
      task?.persistent?.browser();
      return browserRedactor(task?.persistent?.redactions)(text);
    });
    const required = () => {
      const task = getTask();
      if (!task) throw new ToolFailure('Browser session is unavailable');
      return task;
    };
    const task: BrowseTask = {
      get browser() {
        return required().browser;
      },
      get downloads() {
        return required().downloads;
      },
      get persistent() {
        return getTask()?.persistent;
      },
      redact: ctx.redact,
    };
    const persistent = {
      browser: () => getTask()?.persistent?.browser(),
      get task() {
        return required().persistent!.task;
      },
      get redactions() {
        return required().persistent!.redactions;
      },
      redact: ctx.redact,
      sites,
    };
    const displayHandoff = ctx.getService('display.handoff');
    const handoff =
      ctx.sendAllowed &&
      webHandoffTool({
        available: () =>
          displayHandoff !== undefined &&
          displayHandoff.display === settings.display &&
          displayHandoff.available(),
        begin: async (signal) =>
          displayHandoff && displayHandoff.display === settings.display
            ? displayHandoff.begin(signal)
            : Promise.resolve(undefined),
        locale: () => ctx.locale,
        notify: (text, signal) =>
          ctx.sendMessage(text, { immediate: true, signal }),
        persistent,
        redact: ctx.redact,
      });
    return {
      tools: [
        webBrowseTool(ctx.workdir, task, handoff || undefined, routes),
        ...siteTools,
        ...(browser ? [webActTool(persistent, ctx.workdir)] : []),
        ...(handoff ? [handoff] : []),
      ],
      async dispose() {
        if (tasks.get(ctx.taskId) === getTask) tasks.delete(ctx.taskId);
        await Promise.all([...pending, current?.close()]);
      },
    };
  }

  return definePlugin({
    name: browserPluginName,
    requiresConfig: true,
    configSchema,
    validateConfig,
    checks(ctx) {
      if (!ctx.startup || !startupCheck) startupCheck = browserChecks(ctx);
      return startupCheck;
    },
    install: installBrowser,
    managedRuntimePaths: (workspace) => [
      resolve(workspace, '..', 'runtime', browserPluginName),
    ],
    workspaceSetup: { label: 'Chromium browser' },
    setupSteps: [
      { id: 'install', title: 'Install Chromium', run: (ctx) => ctx.install() },
    ],
    hooks: {
      'config.applied': { mode: 'sync', timeoutMs: 12_000, run: configure },
      'gateway.started': { mode: 'sync', timeoutMs: 12_000, run: configure },
      'gateway.stopping': {
        mode: 'sync',
        timeoutMs: 5_000,
        async run({ getService }) {
          active.abort();
          startupCheck = undefined;
          settings = browserOptions({ sites: [] });
          getService('web.routes')?.refresh();
          const previous = browser;
          browser = undefined;
          await previous?.close();
        },
      },
    },
    createTaskTools: taskTools,
    deferredTaskTools: ['web.request_site'],
    mediaExtractors: () => [browserMediaExtractor((id) => tasks.get(id)?.())],
    webReaderServices: [
      'browser.credentials',
      'browser.downloads',
      'browser.mediaCookies',
      'browser.sites',
    ],
    serviceAvailable: (name) =>
      name !== 'browser.credentials' ||
      Boolean(browser && settings.sites.length),
    workspaceServices: { 'browser.sites': () => sites },
    services: {
      'browser.credentials': ({ checkAuthority, signal, taskId }) =>
        browserCredentials(
          tasks.get(taskId)?.()?.persistent,
          signal,
          checkAuthority ?? (() => signal.throwIfAborted()),
        ),
      'browser.downloads': ({ taskId }) => tasks.get(taskId)?.()?.downloads,
      'browser.mediaCookies': ({ taskId }) => {
        const task = tasks.get(taskId)?.();
        return (
          task && {
            export: (url: URL, directory: string, signal: AbortSignal) =>
              exportMediaCookies(task, url, directory, signal),
          }
        );
      },
    },
  });
}
