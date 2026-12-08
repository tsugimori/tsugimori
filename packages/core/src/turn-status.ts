/** How long a turn runs without a status before the framework shows one. */
export const statusDelayMs = 10_000;
/** How long the agent's own status stays unchanged before the elapsed time follows it. */
export const staleStatusMs = 30_000;
/** How often the framework updates its status, unless the platform edits more slowly. */
export const statusIntervalMs = 5_000;

/** `m:ss`, or `h:mm:ss` from one hour. */
export function formatElapsed(ms: number) {
  const total = Math.max(0, Math.floor(ms / 1_000));
  const seconds = String(total % 60).padStart(2, '0');
  const minutes = Math.floor(total / 60) % 60;
  const hours = Math.floor(total / 3_600);
  return hours
    ? `${hours}:${String(minutes).padStart(2, '0')}:${seconds}`
    : `${minutes}:${seconds}`;
}

export interface StatusClock {
  now(): number;
  /** Runs `run` once after `ms`; the returned function cancels it. */
  schedule(ms: number, run: () => void): () => void;
}

export const systemClock: StatusClock = {
  now: () => Date.now(),
  schedule(ms, run) {
    const timer = setTimeout(run, ms).unref();
    return () => clearTimeout(timer);
  },
};

interface StatusDependencies {
  clock: StatusClock;
  /** Milliseconds between updates. */
  intervalMs: number;
  /** Shows the note in the turn's progress message; undefined clears it. */
  show(note: string | undefined): void;
  /** When the turn started running, on the clock; time in the queue does not count. */
  startedAt: number;
  text: {
    preparing(tool: string, elapsed: string): string;
    thinking(elapsed: string): string;
  };
}

/**
 * What a running turn shows before and between the agent's own statuses.
 * After `statusDelayMs` without one it shows that the model thinks or which
 * tool call it prepares, with the turn's elapsed time. Once the agent writes
 * a status, only the elapsed time follows it, after `staleStatusMs` without
 * a new one.
 */
export class TurnStatus {
  readonly #deps: StatusDependencies;
  /** When the agent last wrote a status. */
  #agentAt?: number;
  #cancel?: () => void;
  #stopped = false;
  #tool?: string;

  constructor(deps: StatusDependencies) {
    this.#deps = deps;
    this.#schedule(0);
  }

  /** The tool call the model writes or runs, or undefined while it thinks. */
  activity(tool: string | undefined) {
    if (tool === this.#tool) return;
    this.#tool = tool;
    if (this.#agentAt === undefined && this.#elapsed() >= statusDelayMs)
      this.#render();
  }

  /** The agent wrote a status, which replaces the note. */
  agentUpdated() {
    if (this.#stopped) return;
    this.#agentAt = this.#deps.clock.now();
    this.#schedule();
  }

  stop() {
    this.#stopped = true;
    this.#cancel?.();
    this.#cancel = undefined;
  }

  #elapsed() {
    return this.#deps.clock.now() - this.#deps.startedAt;
  }

  #render() {
    if (this.#stopped) return;
    const { show, text } = this.#deps;
    const elapsed = formatElapsed(this.#elapsed());
    if (this.#agentAt !== undefined)
      show(
        this.#deps.clock.now() - this.#agentAt >= staleStatusMs
          ? ` · ${elapsed}`
          : undefined,
      );
    else if (this.#elapsed() >= statusDelayMs)
      show(
        this.#tool === undefined
          ? text.thinking(elapsed)
          : text.preparing(this.#tool, elapsed),
      );
  }

  /** Waits until the note is due, then updates it at each interval. */
  #schedule(overdueMs = this.#deps.intervalMs) {
    this.#cancel?.();
    if (this.#stopped) return;
    const { clock, startedAt } = this.#deps;
    const due =
      this.#agentAt === undefined
        ? startedAt + statusDelayMs
        : this.#agentAt + staleStatusMs;
    const wait = due - clock.now();
    this.#cancel = clock.schedule(wait > 0 ? wait : overdueMs, () => {
      this.#render();
      this.#schedule();
    });
  }
}

/**
 * How often one chat's turns may edit the framework's status together, on
 * average: one edit every 4 seconds, 15 a minute. Telegram's Bot FAQ allows
 * a bot 20 messages a minute in a group and does not say whether edits
 * count; Microsoft's Teams rate limits list no edit operation. 15 leaves
 * room for replies, and is more than one turn's 12 updates a minute so a
 * switch between thinking and a tool call still shows at once.
 */
export const chatStatusEditGapMs = 4_000;
/** How many status edits a chat may make at once after a quiet spell. */
export const chatStatusEditBurst = 3;

interface ChatStatusEdits {
  /** When `credit` was last brought up to date. */
  at: number;
  /** Saved-up edit time, up to `chatStatusEditBurst` edits' worth. */
  credit: number;
  /** The turns whose edit was skipped, with when their first skip was. */
  skipped: Map<object, number>;
}

/**
 * Decides whether a turn may edit the framework's status now, so that all
 * turns in a chat stay within `chatStatusEditGapMs` per edit on average. A
 * turn leaves one edit's worth for each turn in the chat whose edit was
 * skipped before its own, so the turns take turns instead of one taking
 * every edit. A skipped edit is not queued; the turn's next update shows
 * the current status.
 */
export class StatusEdits {
  readonly #chats = new Map<string, ChatStatusEdits>();
  readonly #now: () => number;

  constructor(now: () => number) {
    this.#now = now;
  }

  take(chat: string, turn: object) {
    const now = this.#now();
    const full = chatStatusEditBurst * chatStatusEditGapMs;
    const state = this.#chats.get(chat) ?? {
      credit: full,
      at: now,
      skipped: new Map(),
    };
    this.#chats.set(chat, state);
    state.credit = Math.min(full, state.credit + now - state.at);
    state.at = now;
    const since = state.skipped.get(turn) ?? now;
    const ahead = [...state.skipped].filter(
      ([other, at]) => other !== turn && at < since,
    ).length;
    if (state.credit < (ahead + 1) * chatStatusEditGapMs) {
      state.skipped.set(turn, since);
      return false;
    }
    state.credit -= chatStatusEditGapMs;
    state.skipped.delete(turn);
    return true;
  }

  /** The turn no longer edits the framework's status until it asks again. */
  release(turn: object) {
    const now = this.#now();
    const full = chatStatusEditBurst * chatStatusEditGapMs;
    for (const [chat, state] of this.#chats) {
      state.skipped.delete(turn);
      if (!state.skipped.size && state.credit + now - state.at >= full)
        this.#chats.delete(chat);
    }
  }
}
