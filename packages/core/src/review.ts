import type { ContextBlock } from '@tsugimori/plugin-sdk';
import type { Store, TaskRecord } from '@tsugimori/storage';

import { memoryPerson } from './memory.ts';
import { reconstructContext } from './record-context.ts';
import { capToolDetail } from './tool-details.ts';

/** How much of each recorded tool argument or result the review reads. */
const toolDetailChars = 8_000;

const withheld =
  '[withheld: another person’s personal memory is not part of this review]';

/**
 * The trusted framework instructions for a /review turn. The reviewed record
 * follows as a separate untrusted block.
 */
export const reviewGuidance = [
  'This turn is a /review. The sender replied /review to one of your earlier replies in this chat because it was wrong or unexpected. Find out why from the recorded task below.',
  'Read the record only. Do not rerun the task, repeat its tool calls, or answer its original request again. History and memory tools may only add chat-level records.',
  'Before choosing a cause, find the loaded rules, guides and listed skills that already cover the behavior that went wrong. Read a listed skill with guide.read when its description touches the request.',
  'Reply with:',
  '1. Cause: exactly one of rule not applied, missing rule, rule conflict, misleading tool description, missing context, or other. Use rule not applied when a loaded rule or listed skill already covered the case but the reply did not follow it, and missing rule only when nothing loaded covers it.',
  '2. Evidence: the record parts that show it, such as a context entry, a loaded rule, skill or guide, a tool call, or the reply, and the existing passages that cover the case, each with its path.',
  '3. Proposed fix: the smallest concrete unified diff. Change the existing passage, or for rule not applied the rule or skill description that should have triggered it, instead of restating it in a new file. Add a new rule only when no existing passage can carry the fix.',
  '4. Checks, briefly: the fix names no person, product, term or other detail of this case, and two or three other situations it also covers; a reply that is correct today that it could make worse, such as a clear request now getting a needless question, and why it does not; other fixes you considered and why you did not choose them.',
  'Target this chat’s own rules or skills by default. When the fix belongs there, submit it with rules.write in this turn; rules.write applies it or asks for approval under the usual rules.',
  'Change workspace-wide files (AGENTS.md, SOUL.md, WORDING.md, platform-guides, workspace skills) only when the owner explicitly asks for that in this /review, and then only through workspace.edit, which asks for approval with a card. Otherwise describe a global change without submitting it, and do not copy it into a chat rule instead.',
  'Follow the sender’s note in their /review message, if any.',
].join('\n');

type MemoryTarget = { list?: unknown; scope?: unknown; userId?: unknown };

/** The person a recorded memory tool call reads or changes, or null for chat-level and global notes. */
function memoryToolPerson(
  name: string,
  args: string | null,
  sender: string | undefined,
) {
  if (!name.startsWith('memory.')) return null;
  let target: MemoryTarget;
  try {
    target = (args ? JSON.parse(args) : {}) as MemoryTarget;
  } catch {
    return undefined;
  }
  if (target.scope === 'global') return null;
  if (target.scope === 'chat') return target.list === true ? undefined : null;
  if (target.list === true) return undefined;
  return typeof target.userId === 'string' ? target.userId : sender;
}

/**
 * Builds the reviewed task's record as the review reads it: its context,
 * including the loaded rules, skills and guides, its tool calls, events,
 * trace, outcome and reply. Another person's personal memory stays out unless
 * the reviewer triggered the reviewed task.
 */
export async function reviewRecord(
  store: Store,
  workspace: string,
  task: TaskRecord,
  reviewerId: string,
) {
  const execution = store.getTaskExecution(task.id);
  const sender =
    store.getMessage(task, task.sourceMessageId, task.sourceChatId ?? '')
      ?.userId ?? undefined;
  const ownTask = sender === reviewerId;
  const allowed = (person: string | null | undefined) =>
    ownTask || person === null || person === reviewerId;
  const context = execution
    ? await reconstructContext(store, workspace, task, execution)
    : [];
  const tools = new Map(
    store.taskToolCalls([task.id], true).map((call) => {
      const visible = allowed(memoryToolPerson(call.name, call.args, sender));
      return [
        call.seq,
        {
          name: call.name,
          status: call.status,
          args:
            call.args === null
              ? null
              : visible
                ? capToolDetail(call.args, toolDetailChars)
                : withheld,
          result:
            call.result === null
              ? null
              : visible
                ? capToolDetail(call.result, toolDetailChars)
                : withheld,
        },
      ];
    }),
  );
  const events = store.getTaskEvents(task.id).map((event) => {
    if (event.kind !== 'tool') return { kind: event.kind, data: event.data };
    const tool = tools.get(event.data.toolSeq);
    tools.delete(event.data.toolSeq);
    return { kind: 'tool', tool };
  });
  // A call recorded without its own event still belongs in the record.
  for (const tool of tools.values()) events.push({ kind: 'tool', tool });
  return JSON.stringify({
    task: {
      id: task.id,
      status: task.status,
      agentId: task.agentId,
      model: task.model,
      triggeredBy: sender ?? null,
      createdAt: new Date(task.createdAt).toISOString(),
    },
    context: context.map(({ kind, title, text, message }) => {
      const person = text === undefined ? undefined : memoryPerson(text);
      return {
        kind,
        title,
        text: person === undefined || allowed(person) ? text : withheld,
        ...(message && { message }),
      };
    }),
    events,
    trace: store
      .taskTrace(task.id)
      .map(({ name, status, durationMs, attrs }) => ({
        name,
        status,
        durationMs,
        attrs,
      })),
    outcome: execution?.outcome ?? null,
    reply: execution?.output ?? null,
  });
}

/** The untrusted context block holding the reviewed record. */
export function reviewRecordBlock(record: string): ContextBlock {
  return {
    scope: 'turn',
    source: 'external',
    trust: 'untrusted',
    content: `Reviewed task record ${record}`,
  };
}
