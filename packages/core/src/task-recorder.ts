import type { AssembledEntry } from '@tsugimori/context';
import type {
  AgentFailureDetails,
  BrowserEgressAudit,
  ContextBlock,
  RenderedContextBlock,
  SendPart,
  TaskAgent,
  TaskEvent,
  TaskExecution,
  TaskOutcome,
  TaskRefs,
  TaskSupplement,
  TaskTiming,
} from '@tsugimori/plugin-sdk';
import type { Store } from '@tsugimori/storage';

import {
  AgentFailure,
  compactContextReplies,
  noReplyReason,
} from '@tsugimori/plugin-sdk';

import type { Logger } from './hooks.ts';

import { describeError, describeTaskError } from './errors.ts';
import { platformGuidanceRef, ruleReferences } from './record-context.ts';

type EventEntry<T = TaskEvent> = T extends TaskEvent
  ? Omit<T, 'seq' | 'at'>
  : never;
type TextKind = 'text' | 'reasoning';
type Stage = 'contextMs' | 'agentMs' | 'toolsMs' | 'deliveryMs';
type OutcomeError = NonNullable<TaskOutcome['error']>;
type Delivery = NonNullable<TaskOutcome['delivery']>;

interface Dependencies {
  log: Logger;
  redact(text: string): string;
  revision?: string;
  store: Store;
  taskId: string;
  workspace: string;
}

const chunkBytes = 4096;
const batchDelay = 100;

function chunks(text: string) {
  const bytes = Buffer.from(text);
  const parts: string[] = [];
  for (let start = 0; start < bytes.length;) {
    let end = Math.min(start + chunkBytes, bytes.length);
    while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
    parts.push(bytes.subarray(start, end).toString());
    start = end;
  }
  return parts;
}

export function silentReason(
  output: string,
  redact = (text: string) => text,
): string | undefined {
  const reason = noReplyReason(output);
  if (reason !== undefined)
    return Array.from(redact(reason)).slice(0, 500).join('');
}

export class TaskRecorder {
  readonly #deps: Dependencies;
  readonly #start = performance.now();
  readonly #timing: TaskTiming;
  readonly #input: RenderedContextBlock[] = [];
  readonly #supplements: TaskSupplement[] = [];
  readonly #refs: TaskRefs;
  #seq = 0;
  #run?: {
    at: number;
    bytes: number;
    checkpoint: string[];
    checkpointBytes: number;
    firstSeq: number;
    kind: TextKind;
    text: string;
  };
  #replaceAfterSeq?: number;
  #events: TaskEvent[] = [];
  #browserEgressCount = 0;
  #browserEgressOverflow?: Extract<
    TaskEvent,
    { kind: 'browser-egress-overflow' }
  >;
  #timer?: NodeJS.Timeout;
  #closed = false;
  #agent: TaskAgent | null = null;
  #output: string | null = null;
  #delivery?: Delivery;
  #agentStarted?: number;
  readonly #errorSessionIds = new Set<string>();

  constructor(deps: Dependencies, queuedMs: number) {
    this.#deps = deps;
    this.#refs = {
      tsugimori: { commit: deps.revision || 'unknown' },
      history: {},
      session: { mode: 'new' },
      order: [],
    };
    this.#timing = {
      queuedMs,
      contextMs: 0,
      agentMs: 0,
      toolsMs: 0,
      deliveryMs: 0,
      totalMs: 0,
    };
  }

  #save(action: () => void) {
    try {
      action();
    } catch (error) {
      this.#warn(error);
    }
  }

  #warn(error: unknown) {
    const { log, redact, taskId } = this.#deps;
    log({
      level: 'warn',
      event: 'task.record_failed',
      taskId,
      error: describeError(error, redact),
    });
  }

  get sessionRef(): Readonly<TaskRefs['session']> {
    return this.#refs.session;
  }

  get references() {
    const { order, summary, workspace } = this.#refs;
    return { order, summary, workspace };
  }

  async context(entries: readonly AssembledEntry[], incognito = false) {
    const { store, workspace } = this.#deps;
    const history: number[] = [];
    let index = 0;
    // Record messages as the agent receives them, with repeated reply targets shortened.
    const rendered = compactContextReplies(entries.map(({ block }) => block));
    for (const [position, entry] of entries.entries()) {
      const block = rendered[position] ?? entry.block;
      switch (entry.kind) {
        case 'system':
          this.#refs.order.push({ kind: 'system', name: entry.name });
          break;
        case 'platform':
          this.#refs.order.push(
            platformGuidanceRef(store, this.#deps.redact(entry.block.content)),
          );
          break;
        case 'rule':
          this.#refs.order.push({ kind: 'rule', index: index++ });
          break;
        case 'skills':
          this.#refs.order.push({
            kind: 'skills',
            scope: entry.scope,
            text: this.#deps.redact(entry.block.content),
          });
          break;
        case 'summary':
          if (entry.revision !== undefined)
            this.#refs.summary = {
              revision: entry.revision,
              chatId: entry.chatId,
            };
          this.#refs.order.push({ kind: 'summary' });
          break;
        case 'history':
          if (entry.seq !== undefined) {
            const { seq, revision } = entry;
            history.push(seq);
            this.#refs.order.push({
              kind: 'history',
              seq,
              trust: block.trust,
              revision,
              // Album membership and cached descriptions can change independently
              // of this message's revision.
              ...(block.message &&
                (incognito ||
                  block.message.albumId ||
                  // A reply target can be shortened against the rest of this turn.
                  block.message.replyTo ||
                  block.message.attachments?.some(
                    ({ description }) => description,
                  )) && {
                  message: block.message,
                }),
            });
          }
          break;
        case 'new':
          this.newBlock(block);
          break;
      }
    }
    if (history.length)
      this.#refs.history = {
        fromSeq: history[0],
        throughSeq: history.at(-1),
        seqs: history,
      };
    try {
      this.#refs.workspace = await ruleReferences(workspace, entries, store);
    } catch (error) {
      this.#warn(error);
    }
  }

  newBlock(block: RenderedContextBlock) {
    this.#refs.order.push({
      kind: 'new',
      index: this.#input.push({ ...block }) - 1,
    });
  }

  session(session: TaskRefs['session'], hiddenSessionId?: string) {
    this.#refs.session = session;
    for (const id of [
      session.sessionId,
      session.previousSessionId,
      hiddenSessionId,
    ])
      if (id) this.#errorSessionIds.add(id);
  }

  sessionId(id: string, ephemeral?: boolean) {
    if (id) this.#errorSessionIds.add(id);
    const previous = this.#refs.session;
    if (ephemeral) return;
    // Resuming at a checkpoint always continues in a new copy of the session.
    this.#refs.session =
      previous.mode === 'resumed' &&
      previous.sessionId !== id &&
      previous.resumedAt === undefined
        ? {
            mode: 'new',
            previousSessionId: previous.sessionId,
            sessionId: id,
            reason: 'backend-started-new-session',
          }
        : { ...previous, sessionId: id };
  }

  agent(agent: TaskAgent) {
    this.#agent = agent;
  }

  model(model: string, reasoning?: string) {
    if (!this.#agent || this.#closed) return;
    this.#agent = {
      ...this.#agent,
      model,
      reasoning: reasoning ?? this.#agent.reasoning,
    };
    this.#save(() => this.#deps.store.updateTask(this.#deps.taskId, { model }));
  }

  timing(stage: Stage) {
    const start = performance.now();
    if (stage === 'agentMs') this.#agentStarted ??= start;
    return () => {
      this.#timing[stage] += performance.now() - start;
    };
  }

  output(text: string) {
    this.#output = this.#deps.redact(text);
  }

  restartContext() {
    this.#input.length = 0;
    this.#refs.order.length = 0;
    this.#refs.history = {};
    this.#refs.summary = undefined;
    this.#refs.workspace = undefined;
  }

  rerun(data: Extract<TaskEvent, { kind: 'rerun' }>['data']) {
    this.restartContext();
    this.event({ kind: 'rerun', data });
  }

  text(kind: TextKind, text: string) {
    if (!text || this.#closed) return;
    if (this.#agentStarted !== undefined)
      this.#timing.firstTokenMs ??= performance.now() - this.#agentStarted;
    if (this.#run?.kind !== kind) {
      this.#seal();
      this.#run = {
        kind,
        text: '',
        at: Date.now(),
        firstSeq: this.#seq + 1,
        bytes: 0,
        checkpointBytes: 0,
        checkpoint: [],
      };
    }
    this.#run.text += text;
    this.#run.bytes += Buffer.byteLength(text);
    if (this.#run.bytes - this.#run.checkpointBytes >= chunkBytes)
      this.#flush();
    else this.#schedule();
  }

  #checkpoint() {
    const run = this.#run;
    if (!run || run.bytes === run.checkpointBytes) return;
    // Redact the full run before chunking so a credential can span deltas or a checkpoint.
    const parts = chunks(this.#deps.redact(run.text));
    if (parts.length < run.checkpoint.length)
      this.#replaceAfterSeq = run.firstSeq + parts.length - 1;
    for (const [index, text] of parts.entries())
      if (index >= run.checkpoint.length || text !== run.checkpoint[index])
        this.#events.push({
          kind: run.kind,
          seq: run.firstSeq + index,
          at: run.at,
          data: { text },
        });
    run.checkpoint = parts;
    run.checkpointBytes = run.bytes;
  }

  #seal() {
    if (!this.#run) return;
    this.#checkpoint();
    this.#seq += this.#run.checkpoint.length;
    this.#run = undefined;
  }

  event(entry: EventEntry) {
    if (this.#closed) {
      // Compaction, native send receipts, and the agent CLI's additions,
      // read after the reply, can arrive after task completion.
      if (
        entry.kind === 'compaction' ||
        entry.kind === 'delivery' ||
        entry.kind === 'cli-additions'
      ) {
        const { store, taskId } = this.#deps;
        this.#save(() =>
          store.appendTaskEvents(taskId, [
            { ...entry, seq: ++this.#seq, at: Date.now() },
          ]),
        );
      }
      return;
    }
    this.#seal();
    const event = { ...entry, seq: ++this.#seq, at: Date.now() };
    this.#events.push(event);
    if (this.#events.length >= 16) this.#flush();
    else this.#schedule();
    return event;
  }

  browserEgress(data: BrowserEgressAudit) {
    if (++this.#browserEgressCount > 500) {
      if (!this.#browserEgressOverflow) {
        this.#seal();
        this.#browserEgressOverflow = {
          at: Date.now(),
          data: { omitted: 0 },
          kind: 'browser-egress-overflow',
          seq: ++this.#seq,
        };
      }
      this.#browserEgressOverflow.data.omitted++;
      this.#queueBrowserEvent(this.#browserEgressOverflow);
      return;
    }
    this.#seal();
    const event = {
      at: Date.now(),
      data,
      kind: 'browser-egress',
      seq: ++this.#seq,
    } as const;
    this.#queueBrowserEvent(event);
    return (update: Partial<BrowserEgressAudit>) => {
      Object.assign(data, update);
      this.#queueBrowserEvent(event);
    };
  }

  #queueBrowserEvent(event: TaskEvent) {
    if (!this.#events.includes(event)) this.#events.push(event);
    if (this.#events.length >= 16) this.#flush();
    else this.#schedule();
  }

  toolStarted(toolSeq?: number) {
    if (this.#closed) return;
    if (toolSeq !== undefined) this.event({ kind: 'tool', data: { toolSeq } });
    else {
      this.#seal();
      this.#schedule();
    }
  }

  supplement(messageId: string, block: ContextBlock, contextOnly?: true) {
    this.newBlock(block);
    const marker = contextOnly ? { contextOnly } : {};
    const event = this.event({
      kind: 'supplement',
      data: { messageId, ...marker },
    });
    if (event)
      this.#supplements.push({
        messageId,
        at: event.at,
        afterEventSeq: event.seq - 1,
        ...marker,
      });
  }

  #schedule() {
    this.#timer ??= setTimeout(() => this.#flush(), batchDelay).unref();
  }

  #flush() {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#checkpoint();
    const events = this.#events.splice(0);
    const replaceAfterSeq = this.#replaceAfterSeq;
    this.#replaceAfterSeq = undefined;
    if (events.length || replaceAfterSeq !== undefined)
      this.#save(() =>
        this.#deps.store.appendTaskEvents(
          this.#deps.taskId,
          events,
          replaceAfterSeq,
        ),
      );
  }

  #redactError(text: string, singleLine: boolean) {
    for (const id of [...this.#errorSessionIds].sort(
      (a, b) => b.length - a.length,
    ))
      text = text.replaceAll(id, '[redacted session]');
    const redacted = this.#deps.redact(text);
    return singleLine ? redacted.replace(/\s+/gu, ' ').trim() : redacted;
  }

  errorMessage(error: unknown) {
    return describeTaskError(error, (text) =>
      this.#redactError(text, error instanceof AgentFailure),
    );
  }

  /** Full redacted error for the task trace and the admin console. */
  errorDetail(error: unknown) {
    return describeError(error, (text) => this.#redactError(text, false));
  }

  retry(error: unknown, attempt: number, delayMs: number | null) {
    const data = {
      attempt,
      code: this.#errorCode(error),
      delayMs,
      detail: this.errorDetail(error),
      message: this.errorMessage(error),
    };
    this.event({ kind: 'retry', data });
    return data;
  }

  #errorCode(error: unknown) {
    const code =
      error instanceof Error
        ? 'code' in error && typeof error.code === 'string'
          ? error.code
          : error.name
        : 'Error';
    return this.#deps.redact(code).slice(0, 100);
  }

  error(error: unknown, stage: OutcomeError['stage']): OutcomeError {
    const details: AgentFailureDetails = {};
    if (error instanceof AgentFailure)
      for (const key of [
        'category',
        'explanation',
        'model',
        'requestId',
      ] as const) {
        const value = error.details[key];
        if (value)
          details[key] = describeTaskError(value, (text) =>
            this.#redactError(text, true),
          );
      }
    const data = {
      ...details,
      code: this.#errorCode(error),
      detail: this.errorDetail(error),
      message: this.errorMessage(error),
      stage,
    };
    this.event({ kind: 'error', data });
    return data;
  }

  delivery(adapterId: string, messageIds: readonly string[], error?: unknown) {
    const delivery = (this.#delivery ??= { adapterId, parts: [] });
    delivery.parts.push(
      ...messageIds.map((messageId) => ({ messageId, ok: true })),
    );
    if (error !== undefined)
      delivery.parts.push({
        ok: false,
        error: this.errorDetail(error),
      });
  }

  deliveredParts(parts: readonly SendPart[], intermediate?: true) {
    for (const { messageId, metered, text } of parts)
      this.event({
        kind: 'delivery',
        data: {
          intermediate,
          messageId,
          metered,
          text: this.#deps.redact(text),
        },
      });
  }

  progress(text: string, messageId: string) {
    this.event({
      kind: 'progress',
      data: { messageId, text: this.#deps.redact(text) },
    });
  }

  finish(outcome: TaskOutcome) {
    this.#seal();
    this.#flush();
    this.#closed = true;
    this.#timing.totalMs =
      this.#timing.queuedMs + performance.now() - this.#start;
    const record: TaskExecution = {
      agent: this.#agent,
      refs: this.#refs,
      input: this.#input,
      output: this.#output,
      outcome: { ...outcome, delivery: this.#delivery },
      timing: this.#timing,
      supplements: this.#supplements,
    };
    this.#save(() =>
      this.#deps.store.saveTaskExecution(this.#deps.taskId, record),
    );
  }
}
