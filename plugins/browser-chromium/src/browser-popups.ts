import type { ToolDefinition } from '@tsugimori/plugin-sdk';
import type { Page } from 'playwright-core';

import { renderWebText } from '@tsugimori/egress/web-page-source';
import {
  errorDetail,
  splitToolResult,
  ToolFailure,
  toolResultWithImages,
} from '@tsugimori/plugin-sdk';

import type { BrowserPopupLog, DeferredNavigation } from './browser-egress.ts';

import { browserMessages } from './messages.ts';

export interface BrowserPopupReport {
  activePage: string;
  closed: BrowserPopupClosed[];
  popups: BrowserPopupInfo[];
}

/**
 * Add the task tab's open popups, and notes about popups closed since the last
 * result, to the result of a browser tool.
 */
export function withPopupReport(
  tool: ToolDefinition,
  takeReport: () => BrowserPopupReport | undefined,
  locale: () => 'en' | 'zh-TW',
  redact: () => (text: string) => string,
): ToolDefinition {
  const report = async () => {
    const taken = takeReport();
    if (!taken?.closed.length && !taken?.popups.length) return;
    const clean = redact();
    const messages = browserMessages[locale()];
    const notes = taken.closed.map(({ id, reason, returnedTo, url }) =>
      messages.popupClosed(id, reason, clean(url), returnedTo),
    );
    const popups = await Promise.all(
      taken.popups.map(async ({ active, id, opener, page, url }) => ({
        id,
        opener,
        url: clean(url),
        title: renderWebText(
          clean((await page.title().catch(() => '')).trim()),
          512,
        ),
        ...(active && { active }),
      })),
    );
    return { activePage: taken.activePage, notes, popups };
  };
  return {
    ...tool,
    async run(args, ctx) {
      let value;
      try {
        value = await tool.run(args, ctx);
      } catch (error) {
        const pending = await report();
        if (!pending) throw error;
        const message = error instanceof Error ? error.message : String(error);
        throw new ToolFailure(
          [
            message,
            ...pending.notes,
            ...(pending.popups.length
              ? [
                  `${browserMessages[locale()].openPopups}: ${JSON.stringify(pending.popups)}`,
                ]
              : []),
          ].join('\n'),
          { cause: error },
        );
      }
      const pending = await report();
      if (!pending) return value;
      const { images, result } = splitToolResult(value);
      const base =
        result && typeof result === 'object' && !Array.isArray(result)
          ? (result as Record<string, unknown>)
          : { result };
      const notes = [
        ...(Array.isArray(base.notes) ? (base.notes as unknown[]) : []),
        ...pending.notes,
      ];
      const reported = {
        ...base,
        ...(notes.length && { notes }),
        ...(pending.popups.length && { popups: pending.popups }),
        activePage: pending.activePage,
      };
      return images.length ? toolResultWithImages(reported, images) : reported;
    },
  };
}

/** Popups kept open per task tab. Opening another closes the oldest. */
export const maxBrowserPopups = 3;
/** A popup the agent has not used for this long is closed. */
export const browserPopupIdleMs = 5 * 60_000;
/** The id of a task tab's own page, which opened the first popups. */
export const mainPageId = 'main';

export type BrowserPopupCloseReason =
  | 'agent'
  | 'guard_failed'
  | 'idle'
  | 'internal_page'
  | 'limit'
  | 'not_opened_by_agent'
  | 'owner'
  | 'site'
  | 'tab_closed';

export interface BrowserPopupClosed {
  id: string;
  reason: BrowserPopupCloseReason;
  /** The page the agent acts on now, when the closed popup was active. */
  returnedTo?: string;
  url: string;
}

export interface BrowserPopupInfo {
  active: boolean;
  id: string;
  opener: string;
  page: Page;
  url: string;
}

interface Popup {
  closed?: boolean;
  error?: string;
  firstUrl?: string;
  id: string;
  page: Page;
  parent?: Popup;
  reason?: BrowserPopupCloseReason;
  timer?: NodeJS.Timeout;
  uses: number;
}

export interface BrowserPopupOptions {
  /** Attach the page's request guards. Its requests wait until this settles. */
  guard(page: Page): Promise<void>;
  hold(page: Page): (guarded: boolean) => void;
  idleMs?: number;
  isInternal(url: string): boolean;
  log(entry: BrowserPopupLog): void;
  ownerAccess(): boolean;
  takeDeferredNavigation(page: Page): Promise<DeferredNavigation | undefined>;
}

/**
 * Tracks the popups opened from one task tab: which page the agent acts on,
 * which popups to close automatically, and what the next tool result reports.
 */
export class BrowserPopups {
  readonly #main: Page;
  readonly #options: BrowserPopupOptions;
  readonly #popups = new Map<string, Popup>();
  readonly #closed: BrowserPopupClosed[] = [];
  #active?: Popup;
  #gestures = 0;
  #next = 0;
  #disposed = false;

  constructor(main: Page, options: BrowserPopupOptions) {
    this.#main = main;
    this.#options = options;
    main.on('popup', (popup) => this.#open(popup));
  }

  get size() {
    return this.#popups.size;
  }

  /** The page the agent acts on: the selected popup or the main page. */
  active() {
    return this.#active?.page ?? this.#main;
  }

  /** Count popups opened while `run` executes as opened by the agent's click. */
  async gesture<T>(run: () => Promise<T>) {
    this.#gestures++;
    try {
      return await run();
    } finally {
      this.#gestures--;
    }
  }

  /** Mark a page in use so it does not idle out. Call the result when done. */
  use(page: Page) {
    const popup = this.#find(page);
    if (!popup) return () => {};
    popup.uses++;
    this.#schedule(popup);
    return () => {
      popup.uses--;
      this.#schedule(popup);
    };
  }

  list(): BrowserPopupInfo[] {
    const open = [...this.#popups.values()].filter(({ reason }) => !reason);
    return open.map((popup) => ({
      active: popup === this.#active,
      id: popup.id,
      opener: this.#id(popup.parent),
      page: popup.page,
      url: this.#url(popup),
    }));
  }

  activeId() {
    return this.#id(this.#active);
  }

  takeClosed() {
    return this.#closed.splice(0);
  }

  select(id: string) {
    if (id === mainPageId) {
      this.#active = undefined;
      return;
    }
    const popup = this.#require(id);
    this.#active = popup;
    this.#schedule(popup);
  }

  async close(ids: readonly string[]) {
    const popups = ids.map((id) => this.#require(id));
    await Promise.all(popups.map((popup) => this.#close(popup, 'agent')));
  }

  /** Close every popup because the tab itself closed. */
  async dispose() {
    this.#disposed = true;
    await Promise.all(
      [...this.#popups.values()].map((popup) =>
        this.#close(popup, 'tab_closed'),
      ),
    );
  }

  #id(popup: Popup | undefined) {
    return popup?.id ?? mainPageId;
  }

  #find(page: Page) {
    for (const popup of this.#popups.values())
      if (popup.page === page) return popup;
  }

  #require(id: string) {
    const popup = this.#popups.get(id);
    if (!popup || popup.reason)
      throw new ToolFailure(
        `Unknown page ${id}. Open pages: ${[mainPageId, ...this.#popups.keys()].join(', ')}`,
      );
    return popup;
  }

  #open(page: Page, parent?: Popup) {
    if (page.isClosed()) return;
    const release = this.#options.hold(page);
    const owner = this.#options.ownerAccess();
    const popup: Popup = {
      id: `popup-${++this.#next}`,
      page,
      parent,
      uses: 0,
    };
    this.#popups.set(popup.id, popup);
    page.once('close', () => {
      release(false);
      this.#forget(popup);
    });
    const openedBy = owner
      ? 'owner'
      : this.#gestures
        ? 'agent_click'
        : 'page_script';
    const keep = openedBy !== 'page_script' && !this.#disposed;
    if (!keep)
      popup.reason = this.#disposed ? 'tab_closed' : 'not_opened_by_agent';
    else {
      page.on('popup', (child) => this.#open(child, popup));
      page.on('framenavigated', (frame) => {
        if (
          frame === page.mainFrame() &&
          this.#options.isInternal(frame.url()) &&
          !this.#options.ownerAccess()
        )
          void this.#close(popup, 'internal_page');
      });
      this.#schedule(popup);
      const open = [...this.#popups.values()].filter(({ reason }) => !reason);
      for (const oldest of open.slice(0, -maxBrowserPopups))
        void this.#close(oldest, 'limit');
    }
    void this.#start(popup, release, openedBy, keep);
  }

  // The popup's requests stay held until its guards attach or it closes.
  async #start(
    popup: Popup,
    release: (guarded: boolean) => void,
    openedBy: string,
    keep: boolean,
  ) {
    const { page } = popup;
    let deferred: DeferredNavigation | undefined;
    try {
      deferred = await this.#options.takeDeferredNavigation(page);
    } catch (error) {
      if (!page.isClosed())
        this.#options.log({
          error: errorDetail(error),
          event: 'opened',
          id: popup.id,
          reason: 'the refused first navigation could not be read',
          url: page.url(),
        });
    }
    popup.firstUrl = deferred?.url;
    this.#options.log({
      event: 'opened',
      id: popup.id,
      reason: `${openedBy}, opener ${this.#id(popup.parent)}`,
      url: this.#url(popup),
    });
    if (!keep) return this.#close(popup, popup.reason!);
    try {
      await this.#options.guard(page);
    } catch (error) {
      release(false);
      return this.#close(popup, 'guard_failed', errorDetail(error));
    }
    release(true);
    if (popup.closed || !deferred) return;
    if (deferred.method !== 'GET' && deferred.method !== 'HEAD')
      return this.#options.log({
        event: 'opened',
        id: popup.id,
        reason: `the first ${deferred.method} navigation was not repeated after the guards attached`,
        url: deferred.url,
      });
    await page
      .goto(deferred.url, { waitUntil: 'commit' })
      .catch((error: unknown) => {
        if (popup.closed) return;
        this.#options.log({
          error: errorDetail(error),
          event: 'opened',
          id: popup.id,
          reason: 'the first navigation failed after the guards attached',
          url: deferred.url,
        });
      });
  }

  #schedule(popup: Popup) {
    clearTimeout(popup.timer);
    if (popup.closed) return;
    popup.timer = setTimeout(() => {
      // The owner may be working in the popup, or a tool is still using it.
      if (popup.uses || this.#options.ownerAccess()) this.#schedule(popup);
      else void this.#close(popup, 'idle');
    }, this.#options.idleMs ?? browserPopupIdleMs);
    popup.timer.unref?.();
  }

  async #close(popup: Popup, reason: BrowserPopupCloseReason, detail?: string) {
    if (popup.closed) return;
    if (!popup.reason) {
      popup.reason = reason;
      popup.error = detail;
    }
    try {
      await popup.page.close();
    } catch (error) {
      if (!popup.page.isClosed())
        this.#options.log({
          error: errorDetail(error),
          event: 'closed',
          id: popup.id,
          reason: `${reason}: the popup could not be closed`,
          url: this.#url(popup),
        });
    }
    if (popup.page.isClosed()) this.#forget(popup);
  }

  /** The popup's address, or its refused first navigation before that loaded. */
  #url(popup: Popup) {
    const url = popup.page.url();
    return popup.firstUrl && !/^https?:/iu.test(url) ? popup.firstUrl : url;
  }

  #forget(popup: Popup) {
    if (popup.closed) return;
    popup.closed = true;
    clearTimeout(popup.timer);
    this.#popups.delete(popup.id);
    const reason =
      popup.reason ?? (this.#options.ownerAccess() ? 'owner' : 'site');
    let returnedTo: string | undefined;
    if (this.#active === popup) {
      let opener = popup.parent;
      while (opener?.closed) opener = opener.parent;
      this.#active = opener;
      returnedTo = this.#id(opener);
    }
    const url = this.#url(popup);
    this.#options.log({
      event: 'closed',
      id: popup.id,
      reason,
      url,
      ...(popup.error && { error: popup.error }),
    });
    // Tell the agent about popups it could have seen or acted on.
    if (!this.#disposed)
      this.#closed.push({
        id: popup.id,
        reason,
        url,
        ...(returnedTo && { returnedTo }),
      });
  }
}
