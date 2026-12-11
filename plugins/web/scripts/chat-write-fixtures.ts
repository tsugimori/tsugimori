import type {
  AdminConversation,
  AdminEvent,
  AdminTask,
  ChatWriter,
  ChatWriteResult,
} from '@tsugimori/plugin-sdk';

import type { chatFixtures } from './chat-fixtures.ts';

type Rooms = ReturnType<typeof chatFixtures>;
type Message = AdminConversation['messages'][number];

/**
 * The chat page writes for the preview, changing the fixture data in memory.
 * With `fail`, every write fails the way the gateway reports it: an expired
 * approval, a schedule changed meanwhile or already ended, a missing grant,
 * an unavailable gateway, and a re-triggered task that fails.
 */
export function createFixtureChatWrites(
  rooms: Rooms,
  fail = false,
  emit?: (event: AdminEvent) => void,
): ChatWriter {
  const conversations = () =>
    rooms.chats
      .map(({ chatId }) => rooms.conversation(chatId))
      .filter((value): value is AdminConversation => Boolean(value));
  const failed = (error: string, detail?: string): ChatWriteResult => ({
    ok: false,
    error,
    ...(detail && { detail }),
  });
  const later = (run: () => void, ms: number) => setTimeout(run, ms).unref();
  let next = 1;
  return {
    async decideApproval({ decision, id }) {
      const conversation = conversations().find(({ approvals }) =>
        approvals?.some((approval) => approval.id === id),
      );
      const approval = conversation?.approvals?.find((item) => item.id === id);
      if (!conversation || !approval) return failed('notFound');
      if (approval.status !== 'pending') return failed('approvalDecided');
      if (fail) return failed('approvalExpired');
      conversation.approvals = conversation.approvals!.filter(
        (item) => item.id !== id,
      );
      conversation.recentApprovals = [
        {
          ...approval,
          status: decision === 'approve' ? 'approved' : 'denied',
          decidedAt: Date.now(),
          decidedBy: 'owner',
          decidedVia: 'console' as const,
        },
        ...(conversation.recentApprovals ?? []),
      ].slice(0, 20);
      const task = conversation.tasks.find(
        (item) => item.id === approval.taskId,
      );
      if (task?.tools[0])
        (task.tools[0] as { status: string }).status =
          decision === 'approve' ? 'ok' : 'denied';
      if (task && task.status === 'running') {
        (task as { status: string }).status = 'sent';
        (task as { finishedAt: number | null }).finishedAt = Date.now();
      }
      return { ok: true };
    },
    async changeSchedule({ action, id }) {
      const schedule = conversations()
        .flatMap(({ schedules }) => schedules ?? [])
        .find((item) => item.id === id);
      if (!schedule) return failed('notFound');
      const value = schedule as { status: string };
      if (!['active', 'paused'].includes(value.status))
        return failed('scheduleClosed', 'Schedule is already closed');
      if (action === 'resume' && schedule.deliveryApproval?.revoked)
        return failed(
          'scheduleNeedsUpdate',
          'Update the schedule before resuming delivery.',
        );
      if (fail)
        return action === 'cancel'
          ? failed('scheduleClosed', 'Schedule is already closed')
          : failed(
              'scheduleConflict',
              'Schedule changed while the request was running',
            );
      value.status =
        action === 'pause'
          ? 'paused'
          : action === 'resume'
            ? 'active'
            : 'cancelled';
      return { ok: true };
    },
    async revokeGrant(input) {
      const details = rooms.details(input.chatId);
      const index =
        details?.grants.findIndex(
          (grant) =>
            grant.kind === input.kind &&
            grant.scope === input.scope &&
            (grant.person?.userId ?? grant.name) === input.name,
        ) ?? -1;
      if (!details || index < 0 || fail) return failed('notFound');
      const [grant] = (details.grants as unknown[]).splice(index, 1) as [
        (typeof details.grants)[number],
      ];
      return grant.kind === 'operator'
        ? { ok: true, paused: grant.schedules ?? 0 }
        : { ok: true };
    },
    async setAllowlisted({ allowlisted, chatId }) {
      const details = rooms.details(chatId);
      const conversation = rooms.conversation(chatId);
      if (!details || !conversation) return failed('notFound');
      if (fail) return failed('unavailable');
      const pending = allowlisted
        ? 0
        : (conversation.approvals ?? []).filter(
            ({ status }) => status === 'pending',
          ).length;
      if (!allowlisted) {
        conversation.recentApprovals = [
          ...(conversation.approvals ?? []).map((item) => ({
            ...item,
            status: 'cancelled',
            decidedAt: Date.now(),
            decidedBy: 'owner',
            decidedVia: 'console' as const,
          })),
          ...(conversation.recentApprovals ?? []),
        ].slice(0, 20);
        conversation.approvals = [];
      }
      (details as { allowlisted: boolean }).allowlisted = allowlisted;
      (conversation.chat as { allowlisted: boolean }).allowlisted = allowlisted;
      (details.allowlistLog as unknown[]).unshift({
        added: allowlisted,
        at: Date.now(),
        by: {
          adapterId: conversation.chat.adapterId,
          userId: 'owner',
          display: '月太',
          owner: true,
        },
        cancelledApprovals: pending,
        source: 'console',
      });
      return { ok: true, cancelled: pending };
    },
    async retrigger({ chatId, seq }) {
      const conversation = rooms.conversation(chatId);
      const message = conversation?.messages.find((item) => item.seq === seq);
      if (!conversation || !message?.userId) return failed('notFound');
      const at = Date.now();
      const id = `t_rt${String(next++).padStart(4, '0')}`;
      const authorized = !conversation.chat.allowlisted;
      const task: AdminTask = {
        adapterId: conversation.chat.adapterId,
        chatId,
        id,
        agentId: 'miko',
        model: 'claude-sonnet-5-5',
        status: 'running',
        createdAt: at,
        startedAt: at + 300,
        finishedAt: null,
        sourceSeq: seq,
        tools: authorized
          ? [
              {
                seq: 1,
                name: 'exec.request',
                argsPreview: 'curl -sL https://wiki.example.tw/finance/…',
                args: null,
                result: null,
                callId: null,
                startedAt: at + 2000,
                endedAt: null,
                status: fail ? 'ok' : 'pending-approval',
              },
            ]
          : [],
      };
      (conversation.tasks as AdminTask[]).push(task);
      (message as { trigger?: unknown }).trigger = {
        adapterId: conversation.chat.adapterId,
        chatId,
        at,
        messageId: message.messageId ?? String(seq),
        reason: 'manual',
        triggered: true,
        taskId: id,
        ...(authorized && { ownerAuthorized: true }),
      };
      const settle = (status: string, error?: string) => {
        Object.assign(task, {
          status,
          finishedAt: Date.now(),
          ...(error && { error }),
        });
      };
      if (fail) later(() => settle('failed', 'authentication_failed'), 1200);
      else if (authorized)
        // A sandbox run that needs the owner's approval in the console.
        conversation.approvals = [
          ...(conversation.approvals ?? []),
          {
            adapterId: conversation.chat.adapterId,
            chatId,
            id: `apr_${id}`,
            action: 'exec.request',
            status: 'pending',
            requester: message.userId,
            requesterDisplay: message.displayName,
            requestedAt: at + 2000,
            expiresAt: at + 2 * 60_000,
            decidedAt: null,
            decidedBy: null,
            taskId: id,
            resource: { type: 'global' },
            args: JSON.stringify(
              {
                command:
                  'curl -sL https://wiki.example.tw/finance/expense-account',
                network: true,
              },
              null,
              2,
            ),
          },
        ];
      else later(() => settle('sent'), 1200);
      return { ok: true, at, taskId: id };
    },
    async commandAs({ chatId, text, userId }) {
      const conversation = rooms.conversation(chatId);
      const member = rooms
        .details(chatId)
        ?.members.find((person) => person.userId === userId);
      if (!conversation) return failed('notFound');
      if (!member) return failed('notMember');
      if (fail) return failed('unavailable');
      const at = Date.now();
      const seq =
        Math.max(...conversation.messages.map((item) => item.seq)) + 1;
      const id = `t_cmd${String(next++).padStart(4, '0')}`;
      const base = {
        adapterId: conversation.chat.adapterId,
        chatId,
        console: true,
        deleted: false,
        replyTo: null,
      };
      (conversation.messages as Message[]).unshift({
        ...base,
        seq,
        messageId: `console-${seq}`,
        direction: 'inbound',
        recordedAt: at,
        text,
        userId,
        displayName: member.display,
        trigger: {
          adapterId: conversation.chat.adapterId,
          chatId,
          at,
          messageId: `console-${seq}`,
          reason: 'console-member',
          triggered: true,
          taskId: id,
        },
      });
      const task: AdminTask = {
        adapterId: conversation.chat.adapterId,
        chatId,
        id,
        agentId: 'miko',
        model: 'claude-sonnet-5-5',
        status: 'running',
        createdAt: at,
        startedAt: at + 100,
        finishedAt: null,
        sourceSeq: seq,
        tools: [],
      };
      (conversation.tasks as AdminTask[]).push(task);
      // The reply arrives a little later, announced as a task event like the
      // gateway's, so the page reloads and follows the command.
      later(() => {
        (conversation.messages as Message[]).unshift({
          ...base,
          seq: seq + 1,
          messageId: `console-${seq + 1}`,
          direction: 'outbound',
          recordedAt: Date.now(),
          text: '好的。晚餐提醒改成每天 17:30，提醒時不會標記小晴。這則回覆只在後台看得到。',
          userId: null,
          displayName: null,
        });
        Object.assign(task, { status: 'sent', finishedAt: Date.now() });
        emit?.({
          kind: 'task',
          adapterId: task.adapterId,
          chatId,
          id,
          agentId: task.agentId,
          model: task.model,
          status: task.status,
          startedAt: task.startedAt,
          endedAt: task.finishedAt,
        });
      }, 2500);
      return { ok: true, at, taskId: id };
    },
  };
}
