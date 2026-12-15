import type {
  ApprovalDecision,
  ApprovalRequest,
  ChatRef,
  PrincipalRef,
  ResourceRef,
} from '@tsugimori/plugin-sdk';
import type {
  ApprovalRecord,
  ScheduleRecord,
  ScheduleSummaryParts,
  Store,
  StoredGrant,
} from '@tsugimori/storage';

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { isAbsolute, relative, resolve, sep } from 'node:path';

export const pairingCodeHours = 24;
const approvalTtlMs = 24 * 60 * 60_000;
const scheduleGrantAction = 'schedule.delivery';

interface AuthDependencies {
  /** The configured owner IDs of an adapter, primary owner first. */
  configuredOwners?(adapterId: string): readonly string[] | undefined;
  now?: () => number;
  /**
   * Maps a principal or chat that stands in for another one, such as a ticket
   * work chat user, to the platform identity and chat whose rights apply.
   */
  origin?: {
    chat(chat: ChatRef): ChatRef | undefined;
    principal(principal: PrincipalRef): PrincipalRef | undefined;
  };
  /** The parent chat whose allowlist also applies to a thread, when the platform declares that threads follow it. */
  parentChat?(chat: ChatRef): ChatRef | undefined;
  store: Store;
}

export type ApprovalInput = ChatRef & {
  userId: string;
} & (
    | { callbackId: string; messageId: string }
    | { replyTo?: string; text: string }
    /** The owner's decision from the admin console, like a press of approve once or deny. */
    | { approvalId: string; choice: ApprovalDecision }
  );

function digest(code: string) {
  return createHash('sha256').update(code).digest('hex');
}

type ApprovalChoice = ApprovalDecision | 'turn' | 'chat' | 'all';

function replyDecision(text: string): ApprovalChoice | undefined {
  switch (text.trim().toLowerCase()) {
    case 'yes':
    case 'ok':
    case '好':
    case '同意':
    case '允許':
    case '允許一次':
    case 'once':
    case 'allow':
    case 'allow once':
    case 'approve':
    case 'always':
    case '一律允許':
      return 'approve';
    case 'no':
    case 'deny':
    case '不':
    case '拒絕':
      return 'deny';
    case 'this chat':
    case '此聊天室':
      return 'chat';
    case 'all chats':
    case '所有聊天室':
      return 'all';
  }
}

export function approvalCallbackId(
  approvalId: string,
  decision: ApprovalChoice,
) {
  return `approval:${decision === 'approve' ? 'once' : decision}:${approvalId}`;
}

function matchesResource(scope: StoredGrant['scope'], resource: ResourceRef) {
  switch (scope.type) {
    case 'global':
      return resource.type === 'global';
    case 'project':
      return resource.type === 'project' && resource.id === scope.id;
    case 'schedule':
      return (
        resource.type === 'schedule' &&
        resource.id === scope.id &&
        resource.deliveryKey === scope.deliveryKey
      );
    case 'chat':
      return (
        resource.type === 'chat' &&
        resource.adapterId === scope.adapterId &&
        resource.chatId === scope.chatId
      );
    case 'path': {
      if (
        resource.type !== 'path' ||
        !isAbsolute(resource.path) ||
        !isAbsolute(scope.path)
      )
        return false;
      const distance = relative(resolve(scope.path), resolve(resource.path));
      return (
        distance === '' ||
        ('recursive' in scope &&
          distance !== '..' &&
          !distance.startsWith(`..${sep}`) &&
          !isAbsolute(distance))
      );
    }
  }
}

export class Auth {
  readonly #store: Store;
  readonly #configuredOwners: NonNullable<AuthDependencies['configuredOwners']>;
  readonly #now: () => number;
  readonly #origin: AuthDependencies['origin'];
  readonly #parentChat: AuthDependencies['parentChat'];

  constructor({
    store,
    configuredOwners = () => undefined,
    now = Date.now,
    origin,
    parentChat,
  }: AuthDependencies) {
    this.#origin = origin;
    this.#parentChat = parentChat;
    this.#store = store;
    this.#configuredOwners = configuredOwners;
    this.#now = now;
  }

  /**
   * Every owner ID of an adapter, primary owner first: the configured list,
   * or else the owner a pairing stored. Use {@link isOwner} to check a sender
   * and {@link primaryOwner} to pick a recipient.
   */
  owners(adapterId: string): readonly string[] {
    const configured = this.#configuredOwners(adapterId);
    if (configured) return configured;
    const paired = this.#store.getOwner(adapterId);
    return paired === undefined ? [] : [paired];
  }

  /** The owner who receives notifications, approval cards and DMs. */
  primaryOwner(adapterId: string): string | undefined {
    return this.owners(adapterId)[0];
  }

  /** Whether the sender's platform user ID is one of the adapter's owners. */
  isOwner(principal: PrincipalRef) {
    const { adapterId, userId } =
      this.#origin?.principal(principal) ?? principal;
    return this.owners(adapterId).includes(userId);
  }

  /**
   * A thread that follows its parent chat uses its own allowlist entry when
   * it has one, and the parent chat's otherwise.
   */
  isAllowlisted(chat: ChatRef) {
    chat = this.#origin?.chat(chat) ?? chat;
    const own = this.#store.getChat(chat);
    if (own?.allowlisted) return true;
    if (own?.allowlistConfigured) return false;
    const parent = this.#parentChat?.(chat);
    return (
      parent !== undefined &&
      (this.#store.getChat(parent)?.allowlisted ?? false)
    );
  }

  createPairingCode(adapterId: string) {
    if (this.owners(adapterId).length)
      throw new Error('This adapter already has an owner');
    const code = randomBytes(12).toString('base64url');
    this.#store.savePairingCode(
      adapterId,
      digest(code),
      this.#now() + pairingCodeHours * 60 * 60_000,
    );
    return code;
  }

  claimPairing(adapterId: string, userId: string, code: string) {
    if (this.owners(adapterId).length || !/^[\w-]{16}$/.test(code))
      return false;
    return this.#store.claimPairing(
      { adapterId, userId },
      digest(code),
      this.#now(),
    );
  }

  createApproval(
    chat: ChatRef,
    taskId: string,
    requester: string,
    request: ApprovalRequest,
    options: {
      approverId?: string;
      continuation?: ApprovalRecord['continuation'];
      /** What a schedule approval's summary says, worded when the console reads it. */
      scheduleSummary?: ScheduleSummaryParts;
      /** One sentence of what the approval asks for, kept for the console. */
      summary?: string;
      ttlMs?: number;
    } = {},
  ) {
    const now = this.#now();
    const approval: ApprovalRecord = {
      requestedAt: now,
      adapterId: chat.adapterId,
      chatId: chat.chatId,
      id: randomUUID(),
      taskId,
      requester,
      action: request.action,
      resource: request.resource,
      continuation: options.continuation ?? null,
      expiresAt: Math.min(
        now + (options.ttlMs ?? approvalTtlMs),
        options.continuation?.kind === 'schedule'
          ? (options.continuation.change.schedule.nextDueAt ?? Infinity)
          : Infinity,
      ),
      imagePath:
        request.image && 'path' in request.image ? request.image.path : null,
      promptMessageId: null,
      promptFormat: null,
      approverId: options.approverId ?? null,
      status: 'pending',
      summary: options.summary ?? null,
      scheduleSummary: options.scheduleSummary ?? null,
      decidedBy: null,
      decidedAt: null,
    };
    this.#store.createApproval(approval);
    return approval;
  }

  resolveApproval(
    input: ApprovalInput,
    checkSchedule?: (
      approval: ApprovalRecord,
      schedule: ScheduleRecord,
    ) => number | string | undefined,
    canOperate?: (approval: ApprovalRecord) => boolean | string,
    canApprove?: (approval: ApprovalRecord) => boolean,
    /** Override who may approve or deny this card, or use normal authority. */
    canDecide?: (
      approval: ApprovalRecord,
      choice: ApprovalChoice,
    ) => boolean | undefined,
  ) {
    let approval: ApprovalRecord | undefined;
    let choice: ApprovalChoice | undefined;
    let denialReason: string | undefined;
    if ('callbackId' in input) {
      const [, action, approvalId] =
        /^approval:(once|turn|chat|all|deny):([\w-]+)$/.exec(
          input.callbackId,
        ) ?? [];
      if (!approvalId || !action) return;
      choice = action === 'once' ? 'approve' : (action as ApprovalChoice);
      approval = this.#store.getApproval(approvalId);
      if (approval?.promptMessageId !== input.messageId) return;
    } else if ('approvalId' in input) {
      choice = input.choice;
      approval = this.#store.getApproval(input.approvalId);
    } else if (input.replyTo) {
      choice = replyDecision(input.text);
      approval = this.#store.findApprovalByPrompt(input, input.replyTo);
      if (
        !choice &&
        approval?.continuation?.kind === 'tool' &&
        approval.continuation.sandbox
      ) {
        const reason = /^(?:no|deny|拒絕|不)\s*[:：]\s*(.+)$/iu.exec(
          input.text.trim(),
        )?.[1];
        if (reason) {
          choice = 'deny';
          denialReason = reason.slice(0, 300);
        }
      }
    }
    if (
      !choice ||
      approval?.adapterId !== input.adapterId ||
      approval.chatId !== input.chatId
    )
      return;

    const owner = this.isOwner(input);
    const operatorAuthority = !owner && approval.approverId !== input.userId;
    const authority = canDecide?.(approval, choice);
    const standing =
      choice === 'turn' || choice === 'chat' || choice === 'all'
        ? choice
        : undefined;
    if (standing && authority === undefined) return;
    if (authority === false) {
      if (
        approval.status === 'pending' &&
        (approval.expiresAt ?? 0) > this.#now()
      )
        return { decision: 'owner-required' as const };
      return;
    }
    const operatorGrant =
      operatorAuthority && (authority === true || canOperate?.(approval));
    if (operatorAuthority && !operatorGrant) return;

    const now = this.#now();
    if (
      approval.status === 'expired' ||
      (approval.status === 'pending' &&
        approval.expiresAt !== null &&
        approval.expiresAt <= now)
    )
      return { id: approval.id, decision: 'expired' as const };
    if (approval.status !== 'pending') return;

    const approved = choice !== 'deny';
    const decision: ApprovalDecision = approved ? 'approve' : 'deny';
    if (approved && canApprove?.(approval) === false) return;
    const grant: StoredGrant | undefined =
      approved && !operatorAuthority
        ? {
            adapterId: approval.adapterId,
            chatId: approval.chatId,
            id: randomUUID(),
            action:
              approval.resource.type === 'schedule'
                ? scheduleGrantAction
                : approval.action,
            scope: approval.resource,
            mode: 'once',
            grantedTo: approval.requester,
            grantedBy: input.userId,
            createdAt: now,
            revokedAt: null,
            consumedAt: now,
          }
        : undefined;
    const eligibility =
      approved && approval.continuation?.kind === 'schedule'
        ? checkSchedule?.(approval, approval.continuation.change.schedule)
        : undefined;
    const failureReason =
      typeof eligibility === 'string' ? eligibility : denialReason;
    const changed = this.#store.decideApproval(
      approval.id,
      {
        status: approved ? 'approved' : 'denied',
        decidedBy: input.userId,
        decidedVia: 'approvalId' in input ? 'console' : 'chat',
        decidedAt: now,
        failureReason,
      },
      grant,
      typeof eligibility === 'number' ? eligibility : undefined,
      owner
        ? 'owner'
        : typeof operatorGrant === 'string'
          ? { operatorGrant }
          : undefined,
    );
    if (changed)
      return {
        id: approval.id,
        approved,
        decision,
        ...(standing && { standing }),
        ...(operatorAuthority && { operatorAuthority }),
        ...(failureReason && { failureReason }),
        ...changed,
      };
  }

  hasGrant(
    chat: ChatRef,
    requester: string,
    request: ApprovalRequest,
    grantedBy: string,
  ) {
    return this.#store.consumeGrant(
      {
        ...chat,
        grantedBy,
        requester,
        resource: request.resource,
        action:
          request.resource.type === 'schedule'
            ? scheduleGrantAction
            : request.action,
      },
      this.#now(),
      matchesResource,
    );
  }
}
