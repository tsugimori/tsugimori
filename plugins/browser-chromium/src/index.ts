import type {
  ChatRef,
  PluginLifecycleContext,
  TaskToolContext,
  ToolDefinition,
} from '@tsugimori/plugin-sdk';

import { siteFor } from '@tsugimori/egress';
import {
  definePlugin,
  ToolFailure,
  usesSignedInBrowser,
} from '@tsugimori/plugin-sdk';
import { resolve } from 'node:path';

import type {
  BrowserPopupLog,
  UncheckedFrameOutcome,
} from './browser-egress.ts';
import type { BrowserTiming } from './browser-timing.ts';
import type { BrowseTask } from './web-browse.ts';

import {
  browserControlRefused,
  signedInRevoked,
  signedInTurnOnly,
} from './browser-authority.ts';
import { browserCredentials } from './browser-credentials.ts';
import { BrowserDownloads } from './browser-downloads.ts';
import { withRemovedFrameNotes } from './browser-egress.ts';
import { withPopupReport } from './browser-popups.ts';
import { launchBrowser, TaskBrowserSession } from './browser-session.ts';
import { defaultBrowserTiming } from './browser-timing.ts';
import {
  browserOptions,
  browserPluginName,
  configSchema,
  validateConfig,
} from './config.ts';
import { browserChecks, installBrowser } from './install.ts';
import { browserMessages } from './messages.ts';
import { PersistentBrowser } from './persistent-browser.ts';
import { webActTool } from './web-act.ts';
import { browserRedactor, webBrowseTool } from './web-browse.ts';
import { webHandoffTool, webHandoffUsable } from './web-handoff.ts';
import { browserMediaExtractor } from './web-media-browser.ts';
import { exportMediaCookies } from './web-media-cookies.ts';
import { webReadPostsTool } from './web-read-posts.ts';
import { webRemoveSiteTool, webRequestSiteTool } from './web-request-site.ts';

export interface BrowserPluginDependencies {
  timing?: BrowserTiming;
}

export default function browserChromium({
  timing = defaultBrowserTiming,
}: BrowserPluginDependencies = {}) {
  let settings = browserOptions({ sites: [] });
  let browser: PersistentBrowser | undefined;
  let active = new AbortController();
  let startupCheck: ReturnType<typeof browserChecks> | undefined;
  const tasks = new Map<string, () => BrowseTask | undefined>();
  const sites = () => settings.sites;
  const configure = async (
    ctx: PluginLifecycleContext,
    signal: AbortSignal,
  ) => {
    if (active.signal.aborted) active = new AbortController();
    settings = browserOptions(ctx.options);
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
      timing,
    );
    browser = current;
    void current.start().catch((error: unknown) => {
      if (current !== browser) return;
      ctx.logError('web.headed_browser_failed', error);
      ctx.warn(
        'web.headed_browser_unavailable',
        'Headed Chromium could not start. Check the X display, or run tsugimori setup --yes as the gateway service user to install Chromium.',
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
    // Every use checks again, because a grant can be revoked mid-turn. A
    // turn without the signed-in browser gets no persistent scope, so its
    // pages, screenshots, media, and popups are anonymous and it never
    // resumes a tab another turn parked.
    const signedIn = () => usesSignedInBrowser(ctx, ctx.principal);
    let current:
      | {
          attempt: AbortSignal;
          close(): Promise<void>;
          redactions: Set<string>;
          task: BrowseTask;
        }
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
      const session = new TaskBrowserSession(
        scope,
        (signal) => launchBrowser(signal, ctx.runtimeDir),
        timing,
      );
      const downloads = new BrowserDownloads(
        scope,
        undefined,
        undefined,
        ctx.registerTemporaryFile,
      );
      const egress = {
        audit: ctx.auditBrowserEgress,
        frameUnchecked: (
          outcome: UncheckedFrameOutcome,
          target: string,
          reason: string,
        ) =>
          ctx.log({
            event: `browser.frame_${outcome}`,
            level: 'warn',
            reason: ctx.redact(reason),
            target: ctx.redact(target),
          }),
        popup: ({ error, event, id, reason, url }: BrowserPopupLog) => {
          const clean = browserRedactor(redactions, ctx.redact);
          ctx.log({
            event: `browser.popup_${event}`,
            level: error ? 'warn' : 'info',
            reason: clean(`${id}: ${reason}${error ? `\n${error}` : ''}`),
            target: clean(url),
          });
        },
        notify: (host: string, site: string) => {
          const text = browserMessages[ctx.locale].egressBlocked(
            ctx.taskId,
            host,
            site,
          );
          void ctx.notifyOwner(text, 'browser.egress').catch(() => {});
        },
      };
      let registered: PersistentBrowser | undefined;
      const persistent: NonNullable<BrowseTask['persistent']> = {
        browser: () => {
          // A step later in a call that started signed in, such as a media
          // download, stops once the grant is gone.
          if (!signedIn()) throw new ToolFailure(signedInRevoked);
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
      };
      const task: BrowseTask = {
        browser: session,
        downloads,
        redact: ctx.redact,
        get persistent() {
          return signedIn() ? persistent : undefined;
        },
        reader: {
          browser: () => (scope.aborted ? undefined : browser),
          egress,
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
      current = { attempt, task, close, redactions };
      return task;
    };
    tasks.set(ctx.taskId, getTask);
    ctx.registerRedactor((text) => {
      const task = getTask() ?? current?.task;
      task?.persistent?.browser();
      return browserRedactor(current?.redactions)(text);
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
      get reader() {
        return getTask()?.reader;
      },
      redact: ctx.redact,
    };
    const screenshots = Object.assign((chat: ChatRef) => ctx.workdir(chat), {
      saved: (path: string) => ctx.registerTemporaryFile(path),
    });
    const signedInScope = () => {
      const scope = required().persistent;
      if (!scope) throw new ToolFailure(browserControlRefused);
      return scope;
    };
    const persistent = {
      browser: () => getTask()?.persistent?.browser(),
      get task() {
        return signedInScope().task;
      },
      get redactions() {
        return signedInScope().redactions;
      },
      redact: ctx.redact,
      sites,
    };
    // Offer web.act and web.handoff from configuration alone. Whether the
    // browser, a tab, or the handoff display is ready is checked per call, so
    // the tool list stays the same for the whole session.
    const persistentConfigured = Boolean(
      settings.display && settings.sites.length,
    );
    const displayHandoff = ctx.getService('display.handoff');
    const handoffAvailable = () =>
      displayHandoff !== undefined &&
      displayHandoff.display === settings.display &&
      displayHandoff.available();
    const handoff =
      persistentConfigured &&
      ctx.sendAllowed &&
      displayHandoff?.display === settings.display &&
      signedInTurnOnly(
        webHandoffTool({
          available: handoffAvailable,
          begin: async (signal) =>
            displayHandoff && displayHandoff.display === settings.display
              ? displayHandoff.begin(signal)
              : Promise.resolve(undefined),
          locale: () => ctx.locale,
          notify: (text, signal) =>
            ctx.sendMessage(text, { immediate: true, signal }),
          persistent,
          redact: ctx.redact,
        }),
        signedIn,
      );
    const noted = (tool: ToolDefinition) =>
      withPopupReport(
        withRemovedFrameNotes(
          tool,
          () => {
            const scope = getTask()?.persistent;
            return scope?.browser()?.takeRemovedFrames(scope.task);
          },
          () => ctx.locale,
        ),
        () => {
          const scope = getTask()?.persistent;
          return scope?.browser()?.takePopupReport(scope.task);
        },
        () => ctx.locale,
        () => browserRedactor(getTask()?.persistent?.redactions, ctx.redact),
      );
    return {
      tools: [
        noted(
          webBrowseTool(
            screenshots,
            task,
            handoff
              ? {
                  name: handoff.name,
                  usable: () => webHandoffUsable(handoffAvailable, persistent),
                }
              : undefined,
            routes,
            (url) => !signedIn() && Boolean(siteFor(url, sites())),
          ),
        ),
        webReadPostsTool(task),
        ...siteTools,
        ...(persistentConfigured
          ? [
              noted(
                signedInTurnOnly(webActTool(persistent, screenshots), signedIn),
              ),
            ]
          : []),
        ...(handoff ? [noted(handoff)] : []),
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
    // A Playwright upgrade needs new browser builds; install them at startup.
    updateOnStartup: true,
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
