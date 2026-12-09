/**
 * Chat replay harness: feeds an exported chat thread through the gateway's
 * real turn pipeline with a fake platform and an isolated throwaway
 * workspace, then reports which ticket each message joined, how much context
 * the ticket blocks added, and how long each turn took. See
 * docs/replay.md.
 */
import type { Config } from '@tsugimori/config';
import type {
  InboundMessage,
  PluginDefinition,
  RenderedContextBlock,
} from '@tsugimori/plugin-sdk';
import type { TaskRecord, TraceSpan } from '@tsugimori/storage';

import { loadConfig } from '@tsugimori/config';
import { agentHome, renderContextLine } from '@tsugimori/plugin-sdk';
import { parseMirrorId } from '@tsugimori/storage';
import { SqliteStore } from '@tsugimori/storage-sqlite';
import { Tracer } from '@tsugimori/trace';
import {
  cp,
  mkdir,
  mkdtemp,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import type { Logger } from '../src/index.ts';

import { rulesWriteAction } from '../src/content-write.ts';
import { Gateway, PluginRegistry } from '../src/index.ts';
import { Tickets } from '../src/tickets.ts';
import { workspaceEditAction } from '../src/workspace-edit.ts';
import { createPlatform } from '../test/fixtures/gateway.ts';

/** One message of an exported thread. */
export interface ReplayMessage {
  date: string;
  /** A username, or `bot:<name>` for a bot. */
  from: string;
  id: string;
  replyTo: string | null;
  text: string;
}

/** What a replayed message replies to. */
export type PlannedReply =
  /** Another replayed message, by its original ID. */
  | { id: string; kind: 'message' }
  /** The first reply of the turn that answered this replayed message. */
  | { answers: string; kind: 'reply' };

export interface PlannedMessage extends ReplayMessage {
  reply?: PlannedReply;
}

export interface ReplayRange {
  /** First message ID to replay, inclusive. */
  from?: string;
  /** Maximum number of messages to feed. */
  limit?: number;
  /** The thread root: a reply to it counts as no reply. */
  root?: string;
  /** Last message ID to replay, inclusive. */
  to?: string;
}

export type DevMode = 'current' | 'off' | 'on';
export const devModes: readonly DevMode[] = ['current', 'on', 'off'];

/** `{ messageId: [ticketKey] }`; an empty list expects no ticket. */
export type ExpectedLabels = Record<string, string[]>;
/** `{ ticketKey: ticketNumber }` for the tickets of one run. */
export type TicketMap = Record<string, number>;

export interface ReplayTicketCall {
  args: string | null;
  name: string;
  result: string | null;
  status: string | null;
}

export interface ReplayTask {
  chat: { adapterId: string; chatId: string };
  /** Full error of a failed turn, as recorded by the gateway. */
  error?: unknown;
  finishedAt: number | null;
  id: string;
  /** Bytes of the turn's new context blocks, as rendered for the agent. */
  inputBytes: number;
  status: TaskRecord['status'];
  ticketBlocks: number;
  /** Bytes of the blocks that ticket context added to the turn. */
  ticketBytes: number;
  ticketCalls: ReplayTicketCall[];
  timing?: unknown;
}

export interface ReplayEntry {
  context: {
    inputBytes: number;
    inputTokens: number;
    ticketBytes: number;
    ticketTokens: number;
    withoutTicketsBytes: number;
  };
  date: string;
  from: string;
  id: string;
  latency: {
    /** Message received to the last of its turns finished. */
    finishedMs: number | null;
    /** Message received to first reply sent. */
    firstReplyMs: number | null;
  };
  replies: { messageId: string; text: string }[];
  /** The original reply target and the ID it was replayed as. */
  replyTo: { original: string; replayed: string | null } | null;
  role: 'member' | 'owner';
  tasks: ReplayTask[];
  text: string;
  /** Tickets of the message at the end of the run. */
  tickets: number[];
  /** Tickets of the message right after its own turn. */
  ticketsAfterTurn: number[];
  /**
   * Approval cards the message's turns left pending, because nobody answers
   * them in a replay. Turns waiting for such a card were stopped.
   */
  unansweredApprovals: { action: string; id: string }[];
}

export interface Distribution {
  count: number;
  max: number | null;
  p50: number | null;
  p90: number | null;
  sum: number;
}

export interface ReplayTotals {
  finishedMs: Distribution;
  firstReplyMs: Distribution;
  inputBytes: Distribution;
  messages: number;
  messagesInTickets: number;
  messagesWithReply: number;
  messagesWithTurn: number;
  ticketBytes: Distribution;
  /** Ticket bytes as a share of all turn input bytes. */
  ticketShare: number | null;
  ticketsOpened: number;
}

export interface ReplayComparison {
  correct: number;
  items: {
    actual: number[];
    expected: string[];
    expectedTickets: (number | null)[];
    id: string;
    ok: boolean;
  }[];
  labeled: number;
  misclassified: number;
  /** Keys that matched no ticket by mapping or title. */
  unresolvedKeys: string[];
}

export interface ReplayTicket {
  id: number;
  kind: string;
  parentId: number | null;
  status: string;
  title: string;
}

export interface ReplayReport {
  comparison?: ReplayComparison;
  /** Gateway warnings and errors, in full. */
  logs: Parameters<Logger>[0][];
  messages: ReplayEntry[];
  run: {
    agent: string;
    dev: DevMode;
    devReply?: string;
    finishedAt: string;
    model: string | null;
    owner: string;
    range: ReplayRange;
    startedAt: string;
  };
  tickets: ReplayTicket[];
  totals: ReplayTotals;
}

/** Bot senders are written as `bot:<name>`. */
export const isBot = (from: string) => from.startsWith('bot:');

/** Rough token estimate, the same as the prompt report's. */
export const estimateTokens = (bytes: number) => Math.ceil(bytes / 4);

const id = (value: unknown, field: string, index: number) => {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'string' && value) return value;
  throw new Error(`Message ${index}: ${field} must be a number or string`);
};

/** Validates an exported thread: `[{ id, from, date, replyTo, text }]`. */
export function parseReplayInput(raw: unknown): ReplayMessage[] {
  if (!Array.isArray(raw)) throw new Error('Input must be a JSON array');
  const seen = new Set<string>();
  return raw.map((item: unknown, index) => {
    if (!item || typeof item !== 'object')
      throw new Error(`Message ${index} must be an object`);
    const record = item as Record<string, unknown>;
    const messageId = id(record.id, 'id', index);
    if (seen.has(messageId))
      throw new Error(`Message ${index}: duplicate id ${messageId}`);
    seen.add(messageId);
    if (typeof record.from !== 'string' || !record.from)
      throw new Error(`Message ${messageId}: from must be a string`);
    if (typeof record.text !== 'string')
      throw new Error(`Message ${messageId}: text must be a string`);
    const date = record.date;
    if (typeof date !== 'string' && typeof date !== 'number')
      throw new Error(`Message ${messageId}: date must be a string or number`);
    return {
      id: messageId,
      from: record.from,
      date: String(date),
      replyTo:
        record.replyTo === null || record.replyTo === undefined
          ? null
          : id(record.replyTo, 'replyTo', index),
      text: record.text,
    };
  });
}

/**
 * Selects the messages to feed and resolves what each one replies to. Bot
 * messages are not fed: the replayed agent writes its own replies. A reply to
 * a bot message replies to the replayed answer of the last user message
 * before it; a reply to the root, or to a message that is not replayed,
 * counts as no reply.
 */
export function planReplay(
  messages: readonly ReplayMessage[],
  range: ReplayRange = {},
): PlannedMessage[] {
  const index = (messageId: string | undefined, end: number) => {
    if (messageId === undefined) return end;
    const at = messages.findIndex(({ id }) => id === messageId);
    if (at < 0) throw new Error(`Message ${messageId} is not in the input`);
    return at;
  };
  const first = index(range.from, 0);
  const last = index(range.to, messages.length - 1);
  if (range.limit !== undefined && !(range.limit > 0))
    throw new Error('limit must be a positive number');
  const fed = messages
    .slice(first, last + 1)
    .filter(({ from }) => !isBot(from))
    .slice(0, range.limit);
  const replayed = new Set(fed.map(({ id }) => id));
  const position = new Map(messages.map((message, at) => [message.id, at]));
  return fed.map((message) => {
    const { replyTo } = message;
    if (replyTo === null || replyTo === range.root) return { ...message };
    const at = position.get(replyTo);
    const target = at === undefined ? undefined : messages[at];
    if (!target) return { ...message };
    if (!isBot(target.from))
      return replayed.has(replyTo)
        ? { ...message, reply: { kind: 'message', id: replyTo } }
        : { ...message };
    const answered = messages.slice(0, at).findLast(({ from }) => !isBot(from));
    return answered && replayed.has(answered.id)
      ? { ...message, reply: { kind: 'reply', answers: answered.id } }
      : { ...message };
  });
}

/** The replayed message a planned reply points at, if it exists. */
export function resolveReply(
  reply: PlannedReply | undefined,
  texts: ReadonlyMap<string, string>,
  replies: ReadonlyMap<string, { messageId: string; text: string }>,
): (NonNullable<InboundMessage['replyTo']> & { bot: boolean }) | undefined {
  if (!reply) return undefined;
  if (reply.kind === 'message') {
    const text = texts.get(reply.id);
    return text === undefined ? undefined : { id: reply.id, text, bot: false };
  }
  const answer = replies.get(reply.answers);
  return answer && { id: answer.messageId, text: answer.text, bot: true };
}

function distribution(samples: readonly (number | null)[]): Distribution {
  const values = samples
    .filter((value) => value !== null)
    .sort((a, b) => a - b);
  const at = (percentile: number) =>
    values[Math.ceil(percentile * values.length) - 1] ?? null;
  return {
    count: values.length,
    sum: values.reduce((sum, value) => sum + value, 0),
    p50: at(0.5),
    p90: at(0.9),
    max: at(1),
  };
}

export function summarize(
  entries: readonly ReplayEntry[],
  tickets: readonly ReplayTicket[],
): ReplayTotals {
  const turns = entries.filter(({ tasks }) => tasks.length);
  const ticketBytes = distribution(
    turns.map(({ context }) => context.ticketBytes),
  );
  const inputBytes = distribution(
    turns.map(({ context }) => context.inputBytes),
  );
  return {
    messages: entries.length,
    messagesWithTurn: turns.length,
    messagesWithReply: entries.filter(({ replies }) => replies.length).length,
    messagesInTickets: entries.filter(({ tickets }) => tickets.length).length,
    ticketsOpened: tickets.length,
    ticketBytes,
    inputBytes,
    ticketShare: inputBytes.sum ? ticketBytes.sum / inputBytes.sum : null,
    firstReplyMs: distribution(
      entries.map(({ latency }) => latency.firstReplyMs),
    ),
    finishedMs: distribution(entries.map(({ latency }) => latency.finishedMs)),
  };
}

function bigrams(text: string) {
  const chars = Array.from(text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ''));
  if (chars.length < 2) return chars;
  return chars.slice(1).map((char, at) => chars[at] + char);
}

/** Dice coefficient of character bigrams; works for CJK and Latin titles. */
export function titleSimilarity(a: string, b: string) {
  const left = bigrams(a);
  const right = bigrams(b);
  if (!left.length || !right.length) return 0;
  const counts = new Map<string, number>();
  for (const gram of left) counts.set(gram, (counts.get(gram) ?? 0) + 1);
  let shared = 0;
  for (const gram of right) {
    const count = counts.get(gram) ?? 0;
    if (count) {
      shared++;
      counts.set(gram, count - 1);
    }
  }
  return (2 * shared) / (left.length + right.length);
}

/** The minimum title similarity for a ticket key to match a ticket title. */
export const titleMatchThreshold = 0.5;

/** A ticket key names a ticket by an explicit mapping, else by its most similar title. */
export function resolveTicketKey(
  key: string,
  tickets: readonly ReplayTicket[],
  map: TicketMap = {},
) {
  if (Object.hasOwn(map, key)) return map[key]!;
  let best: { id: number; score: number } | undefined;
  for (const ticket of tickets) {
    const score = titleSimilarity(key, ticket.title);
    if (score >= titleMatchThreshold && score > (best?.score ?? 0))
      best = { id: ticket.id, score };
  }
  return best?.id;
}

/** Compares each labeled message's final tickets with the expected ones. */
export function compareExpected(
  entries: readonly ReplayEntry[],
  tickets: readonly ReplayTicket[],
  labels: ExpectedLabels,
  map: TicketMap = {},
): ReplayComparison {
  const unresolved = new Set<string>();
  const items = entries.flatMap((entry) => {
    const expected = labels[entry.id];
    if (!expected) return [];
    const expectedTickets = expected.map((key) => {
      const ticket = resolveTicketKey(key, tickets, map);
      if (ticket === undefined) unresolved.add(key);
      return ticket ?? null;
    });
    const want = [...new Set(expectedTickets)].sort(
      (a, b) => (a ?? 0) - (b ?? 0),
    );
    const actual = [...entry.tickets].sort((a, b) => a - b);
    const ok =
      want.length === actual.length &&
      want.every((ticket, at) => ticket === actual[at]);
    return [{ id: entry.id, expected, expectedTickets, actual, ok }];
  });
  const correct = items.filter(({ ok }) => ok).length;
  return {
    labeled: items.length,
    correct,
    misclassified: items.length - correct,
    unresolvedKeys: [...unresolved],
    items,
  };
}

/** Validates `{ messageId: [ticketKey] }`. */
export function parseExpected(raw: unknown): ExpectedLabels {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new Error('Expected labels must be an object of message IDs');
  for (const [key, value] of Object.entries(raw))
    if (
      !Array.isArray(value) ||
      !value.every((item) => typeof item === 'string')
    )
      throw new Error(
        `Expected labels of ${key} must be a list of ticket keys`,
      );
  return raw as ExpectedLabels;
}

/** Validates `{ ticketKey: ticketNumber }`. */
export function parseTicketMap(raw: unknown): TicketMap {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new Error('Ticket map must be an object of ticket keys');
  for (const [key, value] of Object.entries(raw))
    if (!Number.isInteger(value))
      throw new Error(`Ticket map entry ${key} must be a ticket number`);
  return raw as TicketMap;
}

const cell = (text: string) =>
  text.replace(/\s+/gu, ' ').replace(/\|/gu, '\\|').trim();
const snippet = (text: string, length = 60) => {
  const chars = Array.from(text.replace(/\s+/gu, ' ').trim());
  return chars.length > length
    ? chars.slice(0, length - 1).join('') + '…'
    : chars.join('');
};
const ms = (value: number | null) =>
  value === null ? '–' : `${(value / 1000).toFixed(1)} s`;
const num = (value: number | null) => (value === null ? '–' : String(value));

export function renderMarkdown(report: ReplayReport) {
  const { run, totals, comparison } = report;
  const titles = new Map(report.tickets.map(({ id, title }) => [id, title]));
  const lines = [
    '# Replay report',
    '',
    `Agent \`${run.agent}\`, model \`${run.model ?? 'default'}\`, dev mode \`${run.dev}\`, ${run.startedAt} to ${run.finishedAt}.`,
    '',
    '## Totals',
    '',
    '| Measure | Count | p50 | p90 | Max | Sum |',
    '| --- | --- | --- | --- | --- | --- |',
    `| Ticket context bytes | ${totals.ticketBytes.count} | ${num(totals.ticketBytes.p50)} | ${num(totals.ticketBytes.p90)} | ${num(totals.ticketBytes.max)} | ${totals.ticketBytes.sum} |`,
    `| Turn input bytes | ${totals.inputBytes.count} | ${num(totals.inputBytes.p50)} | ${num(totals.inputBytes.p90)} | ${num(totals.inputBytes.max)} | ${totals.inputBytes.sum} |`,
    `| First reply | ${totals.firstReplyMs.count} | ${ms(totals.firstReplyMs.p50)} | ${ms(totals.firstReplyMs.p90)} | ${ms(totals.firstReplyMs.max)} | |`,
    `| Turn finished | ${totals.finishedMs.count} | ${ms(totals.finishedMs.p50)} | ${ms(totals.finishedMs.p90)} | ${ms(totals.finishedMs.max)} | |`,
    '',
    `- Messages: ${totals.messages}; with a turn: ${totals.messagesWithTurn}; with a reply: ${totals.messagesWithReply}; in a ticket: ${totals.messagesInTickets}.`,
    `- Tickets opened: ${totals.ticketsOpened}.`,
    `- Ticket context share of turn input: ${totals.ticketShare === null ? '–' : `${(totals.ticketShare * 100).toFixed(1)}%`} (≈${estimateTokens(totals.ticketBytes.sum)} tokens).`,
  ];
  if (comparison)
    lines.push(
      `- Labeled: ${comparison.labeled}; correct: ${comparison.correct}; misclassified: ${comparison.misclassified}${comparison.unresolvedKeys.length ? `; unresolved keys: ${comparison.unresolvedKeys.map((key) => `\`${cell(key)}\``).join(', ')}` : ''}.`,
    );
  lines.push(
    '',
    '## Tickets',
    '',
    '| Ticket | Status | Title |',
    '| --- | --- | --- |',
    ...report.tickets.map(
      ({ id, status, title }) => `| #${id} | ${status} | ${cell(title)} |`,
    ),
    '',
    '## Messages',
    '',
    '| ID | Sender | Text | Tickets | Ticket / input bytes | First reply | Finished |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    ...report.messages.map((entry) => {
      const tickets = entry.tickets.length
        ? entry.tickets
            .map(
              (ticket) =>
                `#${ticket} ${cell(snippet(titles.get(ticket) ?? '', 24))}`,
            )
            .join(', ')
        : '–';
      const miss = comparison?.items.find(
        (item) => item.id === entry.id && !item.ok,
      );
      return `| ${entry.id} | ${cell(entry.from)} | ${cell(snippet(entry.text))} | ${tickets}${miss ? ' ✗' : ''} | ${entry.context.ticketBytes} / ${entry.context.inputBytes} | ${ms(entry.latency.firstReplyMs)} | ${ms(entry.latency.finishedMs)} |`;
    }),
    '',
  );
  return lines.join('\n');
}

export interface ReplayOptions {
  /** Agent ID from the source workspace; defaults to its default agent. */
  agent?: string;
  dev: DevMode;
  messages: readonly ReplayMessage[];
  /** Model override for the agent. */
  model?: string;
  /**
   * Called with each message entry as soon as its turns finished, before the
   * next message is fed; `tickets` is still empty then. Lets a caller keep
   * the completed entries when a long run fails.
   */
  onEntry?(entry: ReplayEntry): Promise<void> | void;
  /** Owner username; every other non-bot sender is a member. */
  owner: string;
  /** Installed plugins, such as the CLI's default registry. */
  plugins: readonly PluginDefinition[];
  progress?(line: string): void;
  range?: ReplayRange;
  /** The workspace whose agent configuration and sign-in the replay uses. */
  source: string;
}

const platformKind = 'replay';
const platformId = `${platformKind}-main`;
const replayChat = { adapterId: platformId, chatId: 'replay' };
const chatTitle = 'Replay';
/** Workspace guideline files the replayed agent reads, copied when present. */
const guidelinePaths = [
  'AGENTS.md',
  'SOUL.md',
  'WORDING.md',
  'skills',
  'references',
  join('memory', 'global.md'),
];
const settleIntervalMs = 500;
/** Approval actions whose cards do not hold their turn, as in `Tasks`. */
const deferredActions = new Set([rulesWriteAction, workspaceEditAction]);

async function exists(path: string) {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
      return false;
    throw error;
  }
}

/** The agent option that names the sign-in home, per agent kind. */
const homeOptions: Record<string, string> = {
  'claude-sdk': 'claudeHome',
  codex: 'codexHome',
};

/**
 * The agent options for the replay: the sign-in home points at the source
 * agent's own home. A copy would refresh its own token and sign the source
 * agent out, and agents refuse linked credential files.
 */
export function replayAgentOptions(
  source: string,
  entry: Config['agents'][number],
) {
  const homeOption = homeOptions[entry.kind];
  if (!homeOption) return entry.options;
  const configured = entry.options?.[homeOption];
  return {
    ...entry.options,
    [homeOption]: agentHome(
      source,
      entry.id,
      typeof configured === 'string' ? configured : undefined,
    ),
  };
}

/**
 * A throwaway workspace with the fake platform and the chosen agent of
 * `source`: its configuration, sign-in home and the workspace guideline
 * files. Web tools are off, so only the model provider is contacted.
 */
async function prepareWorkspace(
  root: string,
  source: string,
  config: Config,
  options: Pick<ReplayOptions, 'agent' | 'model' | 'owner'>,
) {
  const agentId =
    options.agent ??
    config.defaultAgent ??
    config.agents.find(({ enabled }) => enabled !== false)?.id;
  const entry = config.agents.find(({ id }) => id === agentId);
  if (!entry)
    throw new Error(
      agentId
        ? `Agent ${agentId} is not configured in ${source}`
        : `No agent is configured in ${source}`,
    );
  const workspace = join(root, 'ws');
  await mkdir(join(workspace, 'data'), { recursive: true });
  const agentOptions = replayAgentOptions(source, entry);
  // Managed runtimes, such as pinned Codex releases, live next to the workspace.
  const runtime = resolve(source, '..', 'runtime');
  if (await exists(runtime)) await symlink(runtime, join(root, 'runtime'));
  for (const path of guidelinePaths)
    if (await exists(join(source, path)))
      await cp(join(source, path), join(workspace, path), { recursive: true });
  const agent = {
    ...entry,
    ...(agentOptions && { options: agentOptions }),
    enabled: true,
    ...(options.model && { model: options.model }),
    web: { search: false, fetch: false },
  };
  await writeFile(
    join(workspace, 'tsugimori.json'),
    JSON.stringify(
      {
        owner: { [platformKind]: options.owner },
        notifications: { startup: false },
        timezone: config.timezone,
        locale: config.locale,
        context: config.context,
        platforms: [{ id: platformId, kind: platformKind }],
        agents: [agent],
        defaultAgent: agent.id,
        agentWeb: { search: false, fetch: false },
      },
      null,
      2,
    ),
  );
  return { workspace, agent };
}

const line = (block: RenderedContextBlock) => renderContextLine(block);
const bytes = (blocks: readonly RenderedContextBlock[]) =>
  blocks.reduce((sum, block) => sum + Buffer.byteLength(line(block)) + 1, 0);

/**
 * Runs the replay. Messages are fed one at a time, each after every turn of
 * the previous one finished, in a group chat that is allowlisted with the
 * trigger mode `always`.
 */
export async function runReplay(options: ReplayOptions): Promise<ReplayReport> {
  const plan = planReplay(options.messages, options.range);
  const platform = createPlatform('reply');
  platform.platform.id = platformId;
  platform.platform.kind = platformKind;
  const registry = new PluginRegistry([
    ...options.plugins,
    {
      name: 'replay',
      adapters: { [platformKind]: () => platform.platform },
    },
  ]);
  const { config } = await loadConfig(options.source, registry);
  const root = await mkdtemp(join(tmpdir(), 'tsugimori-replay-'));
  const logs: Parameters<Logger>[0][] = [];
  const spans: TraceSpan[] = [];
  // Ticket context blocks of the current message's turns.
  const ticketLines = new Set<string>();
  const original = Tickets.prototype.context;
  Tickets.prototype.context = function (this: Tickets, ...args) {
    const blocks = original.apply(this, args);
    for (const block of blocks) ticketLines.add(line(block));
    return blocks;
  };
  let store: SqliteStore | undefined;
  let gateway: Gateway | undefined;
  const startedAt = new Date().toISOString();
  try {
    const { workspace, agent } = await prepareWorkspace(
      root,
      options.source,
      config,
      options,
    );
    const db = (store = new SqliteStore(
      join(workspace, 'data', 'tsugimori.db'),
    ));
    const trace = new Tracer({
      writeTraceSpans(batch) {
        spans.push(...batch);
        return db.writeTraceSpans(batch);
      },
      latestSessionSpan: (scope, metric) => db.latestSessionSpan(scope, metric),
      sessionHistory: (scope) => db.sessionHistory(scope),
    });
    db.ensureChat({ ...replayChat, kind: 'group', title: chatTitle }, true);
    db.setTriggerMode(replayChat, 'always');
    const running = (gateway = new Gateway({
      store: db,
      workspace,
      registry,
      trace,
      log(entry) {
        if (entry.level === 'warn' || entry.level === 'error') logs.push(entry);
      },
    }));
    await running.start();

    let controls = 0;
    const emit = (
      message: Omit<InboundMessage, 'chatId' | 'chatKind' | 'type'>,
    ) =>
      platform.emit({
        type: 'message',
        chatId: replayChat.chatId,
        chatKind: 'group',
        chatTitle,
        userDisplay: message.userId,
        userUsername: message.userId,
        ...message,
      });
    const seen = new Set<string>();
    /**
     * Waits until every turn finished. Nobody answers approval cards in a
     * replay, so each pending approval is recorded once. A card that blocks
     * its turn stops the running turns, because that turn would wait for it.
     * A deferred card, such as a rule write, lets its turn go on, so the
     * replay waits for that turn to end instead.
     */
    const settle = async () => {
      const unanswered: { action: string; id: string }[] = [];
      const recordPending = () => {
        const pending = db
          .listApprovals(Date.now())
          .filter(({ id, status }) => status === 'pending' && !seen.has(id));
        for (const { id, action } of pending) {
          seen.add(id);
          unanswered.push({ id, action });
        }
        return pending.some(({ action }) => !deferredActions.has(action));
      };
      for (;;) {
        const idle = running.idle().then(() => true);
        let stopped = false;
        while (
          !(await Promise.race([
            idle,
            delay(settleIntervalMs).then(() => false),
          ]))
        ) {
          if (!recordPending()) continue;
          stopped = true;
          await emit({
            messageId: `replay-control-${++controls}`,
            text: '/stop',
            userId: options.owner,
          });
        }
        recordPending();
        // A stop can start more work, such as a cancellation reply.
        if (!stopped) return unanswered;
      }
    };

    let devReply: string | undefined;
    if (options.dev !== 'current') {
      const before = platform.sent.length;
      await emit({
        messageId: `replay-control-${++controls}`,
        text: `/dev ${options.dev}`,
        userId: options.owner,
      });
      await settle();
      devReply = platform.sent
        .slice(before)
        .map(({ text }) => text)
        .join('\n');
    }

    const texts = new Map<string, string>();
    const firstReplies = new Map<string, { messageId: string; text: string }>();
    const entries: ReplayEntry[] = [];
    const ticketsOf = (messageId: string) => {
      const ticket = db.getMessage(replayChat, messageId)?.ticketId;
      return typeof ticket === 'number' ? [ticket] : [];
    };
    for (const [at, message] of plan.entries()) {
      ticketLines.clear();
      const spanStart = spans.length;
      const sentStart = platform.sent.length;
      const target = resolveReply(message.reply, texts, firstReplies);
      await emit({
        messageId: message.id,
        text: message.text,
        userId: message.from,
        ...(target && {
          replyTo: { id: target.id, text: target.text },
          ...(target.bot && { repliesToBot: true }),
        }),
      });
      texts.set(message.id, message.text);
      const unansweredApprovals = await settle();
      const window = spans.slice(spanStart);
      const replies = platform.sent
        .slice(sentStart)
        .filter(({ replyTo }) => replyTo === message.id)
        .map(({ messageId, text }) => ({ messageId, text }));
      if (replies[0]) firstReplies.set(message.id, replies[0]);
      const ownTask = (task: TaskRecord) =>
        task.purpose !== 'memory' &&
        (task.sourceMessageId === message.id ||
          parseMirrorId(task.sourceMessageId)?.messageId === message.id);
      const taskIds = [
        ...new Set(
          window.flatMap(({ attrs }) =>
            typeof attrs.taskId === 'string' ? [attrs.taskId] : [],
          ),
        ),
      ];
      const records = taskIds.flatMap((taskId) => {
        const task = db.getTask(taskId);
        return task && ownTask(task) ? [task] : [];
      });
      const calls = records.length
        ? db.taskToolCalls(
            records.map(({ id }) => id),
            true,
          )
        : [];
      const tasks = records.map((task): ReplayTask => {
        const execution = db.getTaskExecution(task.id);
        const input = execution?.input ?? [];
        const ticket = input.filter((block) => ticketLines.has(line(block)));
        return {
          id: task.id,
          chat: { adapterId: task.adapterId, chatId: task.chatId },
          status: task.status,
          finishedAt: task.finishedAt,
          inputBytes: bytes(input),
          ticketBytes: bytes(ticket),
          ticketBlocks: ticket.length,
          ticketCalls: calls
            .filter(
              ({ taskId, name }) =>
                taskId === task.id && name.startsWith('ticket.'),
            )
            .map(({ name, args, result, status }) => ({
              name,
              args,
              result,
              status,
            })),
          ...(execution && { timing: execution.timing }),
          ...(execution?.outcome.error && { error: execution.outcome.error }),
        };
      });
      const received = window.find(
        ({ name, attrs }) =>
          name === 'inbound.received' &&
          attrs.adapterId === replayChat.adapterId &&
          attrs.chatId === replayChat.chatId,
      )?.startedAt;
      const sends = window
        .filter(
          ({ name, attrs }) =>
            name === 'outbound.send' &&
            typeof attrs.taskId === 'string' &&
            records.some(({ id }) => id === attrs.taskId),
        )
        .map(({ endedAt }) => endedAt);
      const finished = records.flatMap(({ finishedAt }) =>
        finishedAt === null ? [] : [finishedAt],
      );
      const since = (time: number | undefined) =>
        received === undefined || time === undefined ? null : time - received;
      const inputBytes = tasks.reduce((sum, task) => sum + task.inputBytes, 0);
      const ticketBytes = tasks.reduce(
        (sum, task) => sum + task.ticketBytes,
        0,
      );
      entries.push({
        id: message.id,
        from: message.from,
        date: message.date,
        text: message.text,
        role: message.from === options.owner ? 'owner' : 'member',
        replyTo:
          message.replyTo === null || message.replyTo === options.range?.root
            ? null
            : { original: message.replyTo, replayed: target?.id ?? null },
        ticketsAfterTurn: ticketsOf(message.id),
        tickets: [],
        context: {
          inputBytes,
          inputTokens: estimateTokens(inputBytes),
          ticketBytes,
          ticketTokens: estimateTokens(ticketBytes),
          withoutTicketsBytes: inputBytes - ticketBytes,
        },
        latency: {
          firstReplyMs: since(sends.length ? Math.min(...sends) : undefined),
          finishedMs: since(
            finished.length ? Math.max(...finished) : undefined,
          ),
        },
        replies,
        unansweredApprovals,
        tasks,
      });
      const entry = entries.at(-1)!;
      await options.onEntry?.(entry);
      options.progress?.(
        `[${at + 1}/${plan.length}] ${message.id} ${message.from}: ${entry.ticketsAfterTurn.map((ticket) => `#${ticket}`).join(', ') || 'no ticket'}, ${entry.context.ticketBytes} ticket bytes, ${ms(entry.latency.finishedMs)}`,
      );
    }
    for (const entry of entries) entry.tickets = ticketsOf(entry.id);
    const tickets = db.listTickets({}).map((ticket) => ({
      id: ticket.id,
      kind: ticket.kind,
      parentId: ticket.parentId,
      status: ticket.status,
      title: ticket.title,
    }));
    return {
      run: {
        agent: agent.id,
        model: agent.model ?? null,
        dev: options.dev,
        ...(devReply !== undefined && { devReply }),
        owner: options.owner,
        range: options.range ?? {},
        startedAt,
        finishedAt: new Date().toISOString(),
      },
      tickets,
      messages: entries,
      totals: summarize(entries, tickets),
      logs,
    };
  } finally {
    Tickets.prototype.context = original;
    try {
      await gateway?.stop();
    } finally {
      store?.close();
      await rm(root, { recursive: true, force: true });
    }
  }
}
