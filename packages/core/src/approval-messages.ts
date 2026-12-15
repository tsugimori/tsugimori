import type { Config } from '@tsugimori/config';
import type {
  ApprovalFeedback,
  ApprovalRequest,
  ApprovalText,
  ChatRef,
  MentionSyntax,
  PushWithheldReason,
  ScheduleApprovalRequest,
  TextEntity,
  TextRange,
} from '@tsugimori/plugin-sdk';
import type {
  ApprovalRecord,
  ScheduleSummaryParts,
  Store,
} from '@tsugimori/storage';

import { approvalCallbackId } from '@tsugimori/auth';
import { setupCode as c } from '@tsugimori/plugin-sdk';
import {
  recurringScheduleTime,
  repeatingCadence,
  scheduleCadence,
  scheduleChatName,
  scheduleMentionAudience,
  scheduleTime,
} from '@tsugimori/scheduler';
import { basename, isAbsolute, relative, sep } from 'node:path';

import { chatDirectory } from './content-write.ts';
import { sandboxReview } from './executions.ts';
import { conversationId } from './outbound.ts';
import { packageList, requestedPackages } from './sandbox-packages.ts';
import { systemMessages } from './system-messages.ts';

// Paths listed in an applied-content outcome before the rest is counted.
const appliedPathLimit = 5;

const catalogs = {
  en: {
    privateDestination: 'Another chat',
    push: {
      title: 'Push this message?',
      summary:
        'The reply could not use a reply token, so this message needs a push. A push counts against the platform’s messaging quota.',
      chat: (name: string) => `Chat: ${name}`,
      reason: (reason: PushWithheldReason) =>
        `Reason: ${
          {
            'no-reply-token': 'no reply token',
            'reply-token-expired': 'the reply token expired',
            'reply-failed': 'the platform rejected the reply',
            'reply-limit': 'more than one reply can hold',
          }[reason]
        }`,
      size: (characters: number, media: number) =>
        `Length: ${characters} characters${media ? `, ${media} media` : ''}`,
      preview: 'Message:',
      failed: (detail: string) => `The push failed: ${detail}`,
      unavailable:
        'The message or its platform is no longer available, so nothing was pushed.',
      mediaLost: (count: number) =>
        `Pushed the text. ${count} media were lost while waiting for approval, for example in a restart, and were not sent.`,
    },
    buttons: {
      approve: 'Approve',
      deny: 'Deny',
    },
    outcomes: {
      denied:
        'Not going ahead this time — feel free to adjust it and ask me again.',
      expired:
        "No confirmation came, so I've cancelled it — just ask again if you still need it.",
      completed: 'The action is complete.',
      applied: (paths: readonly string[]) =>
        `Applied: ${paths.slice(0, appliedPathLimit).map(c).join(', ')}${
          paths.length > appliedPathLimit
            ? ` and ${paths.length - appliedPathLimit} more`
            : ''
        }.`,
      continuing: 'The request is moving ahead.',
      failed: 'The action could not be completed.',
      interrupted:
        'The action could not be completed this time. Please submit a new request.',
      workspaceEditStale: (path: string) =>
        `The workspace edit is stale because ${JSON.stringify(path)} changed after the request.`,
      scheduleCreated: (ref: string, timing?: string) =>
        `Schedule #${ref} was created.${timing ? ` It runs ${timing}.` : ''}`,
      scheduleUpdated: (ref: string, timing?: string) =>
        `Schedule #${ref} was updated.${timing ? ` It runs ${timing}.` : ''}`,
      scheduleDenied: (ref: string) =>
        `Schedule #${ref} won't be added this time — feel free to adjust it and ask me again.`,
      scheduleExpired: (ref: string) =>
        `No confirmation came for schedule #${ref}, so I've cancelled it — just ask again if you still need it.`,
      scheduleFailed: (ref: string) => `Schedule #${ref} could not be saved.`,
    },
    decisions: {
      approve: '✅ Approved',
      deny: '❌ Denied',
      expired: '⌛ Expired',
      cancelled: '🚫 Withdrawn',
    },
    expired: 'Expired',
    pendingReply:
      'This needs a confirmation first; it takes effect once confirmed.',
    pending: 'The requested action will go ahead once confirmed.',
    rulesPending: 'The chat rules or skills will be updated once confirmed.',
    workspaceWritePending: 'The file will be saved once confirmed.',
    workspaceEditPending:
      'The workspace guidelines will be updated once confirmed.',
    configurePending: 'The chat settings will be updated once confirmed.',
    commandPending: 'The command will run once confirmed.',
    fileChangePending: 'The file changes will be applied once confirmed.',
    permissionsPending: 'The permissions will be updated once confirmed.',
    unavailable: 'Approval is unavailable.',
    reply: 'Reply directly to this message with “approve” or “deny”.',
    title: 'Approval requested',
    create: {
      message: 'Schedule a reminder',
      agent: 'Schedule an agent task',
      script: 'Schedule a script',
    },
    update: {
      message: 'Update a reminder',
      agent: 'Update a scheduled agent task',
      script: 'Update a scheduled script',
    },
    actions: {
      'browser.site_add': 'Allow a site in the logged-in browser',
      'web.act.consequential': 'Act on a browser control',
      'codex.command': 'Run a Codex command',
      'codex.file_change': 'Apply Codex file changes',
      'codex.permissions': 'Change Codex permissions',
      'workspace.write': 'Write a chat workspace content file',
      'workspace.edit': 'Change workspace guidelines',
      'rules.write': 'Change chat rules or skills',
      'workspace.configure': 'Change chat workspace settings',
      'system.configure': 'Change gateway settings',
      'exec.request': 'Run a sandbox command',
    },
    chat: 'Location',
    mentions: 'Mentions',
    recipient: 'Recipient',
    requester: 'Requested by',
    when: 'When',
    content: 'Content',
    fullContent: {
      file: 'Full content: attached file above',
      messages: 'Full content: in the messages above',
    },
    model: 'Model',
    interpreter: 'Interpreter',
    path: 'Path',
    globalScope: 'Scope: Global',
    noMentions: 'none',
    unknownUser: 'Unknown user',
    reference: 'Ref',
    reason: 'Reason',
    replyReviewCard: {
      proposed: (summary: string) =>
        `Proposed by a background review of past replies: ${summary}`,
      rulesOf: (chat: string) => `Changes the rules of: ${chat}`,
      unnamedChat: 'a chat without a title',
      otherPending:
        'Another pending card changes the same file; deciding one can make the other stale.',
      replaced: '🔁 Replaced by a newer review card',
    },
    review: {
      label: 'Automatic reviewer',
      failed: 'The automatic review could not be completed.',
      invalid: 'The automatic reviewer returned an invalid response.',
      timedOut: 'The automatic review timed out.',
      unavailable: 'The automatic reviewer is unavailable.',
    },
    reasons: {
      agent: 'The agent requested owner approval.',
      crossChat: 'This agent task reads one chat and delivers to another.',
      delivery: 'This will send a message to another location.',
      recurringGroup: 'This will send recurring messages to the group.',
      mentions: 'This will mention specific people.',
      frequency:
        'The schedule can run faster than the configured minimum interval.',
      model: 'The selected model requires owner approval.',
    },
    separator: ': ',
    reasonSeparator: '; ',
    names: ', ',
    // The console's schedule card: when, where, what and how often, as one
    // sentence; a reject confirmation leaves out the one-time note.
    scheduleSummary: {
      message: (when: string, place: string, content: string, note?: string) =>
        `${when} in ${place}, remind “${content}”${note ? ` (${note})` : ''}`,
      agent: (when: string, place: string, content: string, note?: string) =>
        `${when} in ${place}, run “${content}”${note ? ` (${note})` : ''}`,
      script: (when: string, place: string, content: string, note?: string) =>
        `${when} in ${place}, run the script “${content}”${note ? ` (${note})` : ''}`,
      here: 'this chat',
      chat: (name: string) => name,
      once: 'once',
      since: (time: string) => `from ${time}`,
      until: (time: string) => `, until ${time}`,
      tonight: (clock: string) => `tonight at ${clock}`,
      today: (clock: string) => `today at ${clock}`,
      tomorrow: (clock: string) => `tomorrow at ${clock}`,
      date: (date: string, clock: string) => `${date} at ${clock}`,
    },
    changes: {
      verbs: { add: 'Add', delete: 'Delete', edit: 'Edit' },
      nouns: {
        file: 'file',
        files: 'files',
        guideline: 'workspace guideline',
        reference: 'reference file',
        rule: 'rule file',
        skill: 'skill file',
      },
      title: (verb: string, noun: string) => `${verb} ${noun}`,
      before: 'Before',
      after: 'After',
      removed: 'Remove',
      addAfter: (anchor: string) => `After “${anchor}”, add:`,
      addBefore: (anchor: string) => `Before “${anchor}”, add:`,
      removedAfter: (anchor: string) => ` (after “${anchor}”)`,
      removedBefore: (anchor: string) => ` (before “${anchor}”)`,
      addAtStart: 'At the start of the file, add:',
      newFile: ' (new file)',
      deletedFile: ' (delete this file)',
      unchanged: ' (no changes)',
      whitespace: '(only spaces or line breaks)',
      notText: '(not text)',
      more: (count: number) =>
        count === 1 ? '1 more change' : `${count} more changes`,
      fullInFile: '(full content in the .txt above)',
      context: 'Context',
      place: (numbers: readonly number[]) => `Change ${numbers.join(', ')}`,
      contextInFile: '(context in the .txt above)',
      redactedChange: ' (changed content redacted)',
    },
  },
  'zh-TW': {
    privateDestination: '其他聊天室',
    push: {
      title: '要推播這則訊息嗎？',
      summary:
        '這則回覆無法使用回覆權杖，需要改用推播。推播會計入平台的訊息額度。',
      chat: (name: string) => `聊天室：${name}`,
      reason: (reason: PushWithheldReason) =>
        `原因：${
          {
            'no-reply-token': '沒有回覆權杖',
            'reply-token-expired': '回覆權杖已過期',
            'reply-failed': '平台拒絕了回覆',
            'reply-limit': '超過一次回覆能容納的則數',
          }[reason]
        }`,
      size: (characters: number, media: number) =>
        `長度：${characters} 字元${media ? `，${media} 個媒體` : ''}`,
      preview: '訊息內容：',
      failed: (detail: string) => `推播失敗：${detail}`,
      unavailable: '這則訊息或它的平台已無法使用，所以沒有推播。',
      mediaLost: (count: number) =>
        `已推播文字。有 ${count} 個媒體在等待確認時遺失（例如服務重新啟動），沒有送出。`,
    },
    buttons: {
      approve: '同意',
      deny: '拒絕',
    },
    decisions: {
      approve: '✅ 已同意',
      deny: '❌ 已拒絕',
      expired: '⌛ 已逾時',
      cancelled: '🚫 已撤回',
    },
    outcomes: {
      denied: '這次先不處理喔，有需要的話可以調整一下再跟我說～',
      expired: '這個一直沒等到確認，先幫你取消了，需要的話再跟我說一次就好',
      completed: '已完成這項操作。',
      applied: (paths: readonly string[]) =>
        `已套用：${paths.slice(0, appliedPathLimit).map(c).join('、')}${
          paths.length > appliedPathLimit
            ? `，另有 ${paths.length - appliedPathLimit} 個`
            : ''
        }。`,
      continuing: '會接著處理這項請求。',
      failed: '未能完成這項操作。',
      interrupted: '這次沒能完成這項操作，請再提出一次。',
      workspaceEditStale: (path: string) =>
        `送出申請後 ${JSON.stringify(path)} 已變更，這次編輯已失效。`,
      scheduleCreated: (ref: string, timing?: string) =>
        `已建立排程 #${ref}${timing ? `，${timing}` : ''}。`,
      scheduleUpdated: (ref: string, timing?: string) =>
        `已更新排程 #${ref}${timing ? `，${timing}` : ''}。`,
      scheduleDenied: (ref: string) =>
        `排程 #${ref} 這次先不排入喔，有需要的話可以調整一下再跟我說～`,
      scheduleExpired: (ref: string) =>
        `排程 #${ref} 一直沒等到確認，先幫你取消了，需要的話再跟我說一次就好`,
      scheduleFailed: (ref: string) => `未能儲存排程 #${ref}。`,
    },
    expired: '已逾時',
    pendingReply: '這個要先確認，確認後就會生效。',
    pending: '確認後會處理這項請求。',
    rulesPending: '確認後會更新聊天室規則或技能。',
    workspaceWritePending: '確認後會儲存檔案。',
    workspaceEditPending: '確認後會更新工作區指引。',
    configurePending: '確認後會更新聊天室設定。',
    commandPending: '確認後會執行指令。',
    fileChangePending: '確認後會套用檔案變更。',
    permissionsPending: '確認後會更新權限。',
    unavailable: '這項審核已無法處理。',
    reply: '請直接回覆這則訊息，輸入「同意」或「拒絕」。',
    title: '需要你同意',
    create: { message: '排程提醒', agent: '排程代理任務', script: '排程腳本' },
    update: {
      message: '修改排程提醒',
      agent: '修改排程代理任務',
      script: '修改排程腳本',
    },
    actions: {
      'browser.site_add': '允許登入瀏覽器使用新網站',
      'web.act.consequential': '操作瀏覽器控制項',
      'codex.command': '執行 Codex 指令',
      'codex.file_change': '套用 Codex 檔案變更',
      'codex.permissions': '變更 Codex 權限',
      'workspace.write': '寫入聊天室工作區的內容檔案',
      'workspace.edit': '變更工作區指引',
      'rules.write': '變更聊天室規則或技能',
      'workspace.configure': '變更聊天室工作區設定',
      'system.configure': '變更系統設定',
      'exec.request': '沙箱執行指令',
    },
    chat: '位置',
    mentions: '對象',
    recipient: '對象',
    requester: '發起',
    when: '時間',
    content: '內容',
    fullContent: {
      file: '完整內容：見上方附件',
      messages: '完整內容：見上方訊息',
    },
    model: '模型',
    interpreter: '直譯器',
    path: '路徑',
    globalScope: '範圍：全域',
    noMentions: '不提及任何人',
    unknownUser: '未知使用者',
    reference: '識別碼',
    reason: '原因',
    replyReviewCard: {
      proposed: (summary: string) => `背景回覆檢查提出的修改：${summary}`,
      rulesOf: (chat: string) => `修改這個聊天室的規則：${chat}`,
      unnamedChat: '沒有名稱的聊天室',
      otherPending:
        '另一張待確認的卡片也在修改同一個檔案，決定其中一張可能讓另一張失效。',
      replaced: '🔁 已由較新的檢查卡片取代',
    },
    review: {
      label: '自動審核',
      failed: '無法完成自動審核。',
      invalid: '自動審核的回覆格式無效。',
      timedOut: '自動審核已逾時。',
      unavailable: '目前無法使用自動審核。',
    },
    reasons: {
      agent: '代理程式要求主人審核。',
      crossChat: '這項代理任務會讀取一個聊天室的內容，並傳送到另一個聊天室。',
      delivery: '會發訊息到其他位置',
      recurringGroup: '會定時在群組發訊息',
      mentions: '會提及特定的人',
      frequency: '這項排程的執行間隔可能短於設定的下限。',
      model: '所選模型需要主人授權。',
    },
    separator: '：',
    reasonSeparator: '；',
    names: '、',
    scheduleSummary: {
      message: (when: string, place: string, content: string, note?: string) =>
        `${when} 在${place}提醒「${content}」${note ? `（${note}）` : ''}`,
      agent: (when: string, place: string, content: string, note?: string) =>
        `${when} 在${place}執行「${content}」${note ? `（${note}）` : ''}`,
      script: (when: string, place: string, content: string, note?: string) =>
        `${when} 在${place}執行腳本「${content}」${note ? `（${note}）` : ''}`,
      here: '這個聊天室',
      chat: (name: string) => `「${name}」`,
      once: '一次',
      since: (time: string) => `${time} 起`,
      until: (time: string) => `，到 ${time} 為止`,
      tonight: (clock: string) => `今晚 ${clock}`,
      today: (clock: string) => `今天 ${clock}`,
      tomorrow: (clock: string) => `明天 ${clock}`,
      date: (date: string, clock: string) => `${date} ${clock}`,
    },
    changes: {
      verbs: { add: '新增', delete: '刪除', edit: '修改' },
      nouns: {
        file: '檔案',
        files: '檔案',
        guideline: '工作區指引',
        reference: '參考檔',
        rule: '規則檔',
        skill: '技能檔',
      },
      title: (verb: string, noun: string) => verb + noun,
      before: '原本',
      after: '改成',
      removed: '刪掉',
      addAfter: (anchor: string) => `在「${anchor}」後面加上：`,
      addBefore: (anchor: string) => `在「${anchor}」前面加上：`,
      removedAfter: (anchor: string) => `（在「${anchor}」後面）`,
      removedBefore: (anchor: string) => `（在「${anchor}」前面）`,
      addAtStart: '在檔案開頭加上：',
      newFile: '（新檔案）',
      deletedFile: '（刪除這個檔案）',
      unchanged: '（沒有變更）',
      whitespace: '（只改空白或換行）',
      notText: '（不是文字內容）',
      more: (count: number) => `還有 ${count} 處`,
      fullInFile: '（完整內容見 .txt）',
      context: '前後文',
      place: (numbers: readonly number[]) => `第 ${numbers.join('、')} 處`,
      contextInFile: '（前後文見 .txt）',
      redactedChange: '（改動內容已遮蔽）',
    },
  },
};

/**
 * Longest reviewed content an approval card shows. Longer content is shortened
 * on the card and delivered in full before it, so the approver can read
 * everything they approve.
 */
export const approvalContentLimit = 3500;

export type FullContentLocation = 'file' | 'messages';

export function approvalMessages(locale: Config['locale']) {
  return catalogs[locale];
}

/**
 * What an approval asks for in a few words, as the card titles it: the
 * schedule operation of a schedule approval, else the action's label; null
 * for an action without one.
 */
export function approvalActionLabel(
  { action, continuation }: Pick<ApprovalRecord, 'action' | 'continuation'>,
  locale: Config['locale'],
) {
  const m = approvalMessages(locale);
  if (continuation?.kind === 'schedule') {
    const { previous, schedule } = continuation.change;
    return m[previous ? 'update' : 'create'][schedule.action.kind];
  }
  return Object.hasOwn(m.actions, action)
    ? m.actions[action as keyof typeof m.actions]
    : null;
}

export function approvalDecisionText(
  locale: Config['locale'],
  decision: ApprovalFeedback['decision'],
) {
  const messages = approvalMessages(locale);
  if (!decision) return { notice: messages.unavailable };
  return {
    notice:
      decision === 'expired' ? messages.expired : messages.decisions[decision],
    decisionText: messages.decisions[decision],
  };
}

/**
 * A decided card that only the admin console shows, as the console keeps it:
 * the card without the reply instruction meant for a platform without
 * buttons, then the result, who decided it (absent for an expiry) and when.
 */
export function decidedConsoleCard(
  locale: Config['locale'],
  prompt: string,
  decision: NonNullable<ApprovalFeedback['decision']>,
  decided: { at: string; by?: string },
) {
  const hints = new Set(
    (['en', 'zh-TW'] as const).flatMap((each) => {
      const { sandbox } = systemMessages(each);
      return [
        approvalMessages(each).reply,
        sandbox.reply,
        sandbox.packages.reply,
      ];
    }),
  );
  const card = prompt
    .split('\n')
    .filter((line) => !hints.has(line))
    .join('\n')
    .trimEnd();
  const line = [
    approvalMessages(locale).decisions[decision],
    ...(decided.by ? [decided.by] : []),
    decided.at,
  ].join(' · ');
  return card ? `${card}\n\n${line}` : line;
}

export function sandboxApprovalOptions(
  review: NonNullable<ReturnType<typeof sandboxReview>>,
  owner = true,
): readonly ('once' | 'turn' | 'chat' | 'all' | 'deny')[] {
  if (!owner && (review.capabilities.remote || review.capabilities.cost))
    return [];
  const domains =
    review.capabilities.network === 'proxy' && review.newDomains.length > 0;
  const standing =
    (review.capabilities.packages && review.packageApproval) || domains;
  return [
    'once',
    ...(owner && domains && review.turnApproval ? (['turn'] as const) : []),
    ...(standing
      ? owner
        ? (['chat', 'all'] as const)
        : (['chat'] as const)
      : []),
    'deny',
  ];
}

export function approvalButtons(
  approval: ApprovalRecord,
  locale: Config['locale'],
) {
  const review = sandboxReview(approval);
  const { buttons } = approvalMessages(locale);
  const labels = systemMessages(locale).sandbox.options;
  const options = review
    ? sandboxApprovalOptions(review)
    : (['once', 'deny'] as const);
  return options.map((option) => {
    const decision = option === 'once' ? 'approve' : 'deny';
    return {
      id: approvalCallbackId(
        approval.id,
        option === 'once' ? 'approve' : option,
      ),
      label: review
        ? option === 'all' && review.packageApproval
          ? systemMessages(locale).sandbox.packages.ownerAll
          : labels[option]
        : buttons[decision],
    };
  });
}

export function sandboxApprovalPrompt(
  review: NonNullable<ReturnType<typeof sandboxReview>>,
  locale: Config['locale'],
  useButtons: boolean,
  reviewReason?: string,
) {
  const m = systemMessages(locale).sandbox;
  const { review: automaticReview, separator } = approvalMessages(locale);
  const argv = JSON.stringify(review.args.cmd);
  const prefix = [
    review.packageApproval ? m.packages.title : m.title,
    m.reason + separator + review.args.reason,
    m.domains + separator + (review.args.domains?.join(', ') || m.noDomains),
    m.newDomains + separator + (review.newDomains.join(', ') || m.noDomains),
    ...(review.args.packages
      ? [
          m.packages.label +
            separator +
            (packageList(requestedPackages(review.args.packages)) ||
              m.noDomains),
        ]
      : []),
    ...(reviewReason
      ? [automaticReview.label + separator + withoutPings(reviewReason)]
      : []),
    ...(useButtons
      ? []
      : [review.packageApproval ? m.packages.reply : m.reply]),
    m.argv + separator.trimEnd(),
    '',
  ].join('\n');
  const pre = { offset: prefix.length, length: argv.length };
  return {
    text: prefix + argv,
    pre,
    entities: [{ ...pre, type: 'pre' as const }],
  };
}

function withoutPings(text: string) {
  return text
    .replace(/@(?=[a-z0-9_])/gi, '＠')
    .replace(/[\r\n\u2028\u2029]+/g, ' ');
}

function approvalPath(path: string, workdir: string, workspace: string) {
  if (isAbsolute(path)) {
    for (const root of [workdir, workspace]) {
      const child = relative(root, path);
      if (child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child))
        return child || '.';
    }
  }
  return basename(path);
}

/** Longest stored approval summary, in characters. */
const summaryLimit = 200;

function oneLine(text: string, limit: number) {
  const flat = [...text.replace(/\s+/g, ' ').trim()];
  return flat.length > limit
    ? flat
        .slice(0, limit - 1)
        .join('')
        .trimEnd() + '…'
    : flat.join('');
}

/** What a schedule approval's summary is made of. */
export type ScheduleSummarySource = Pick<
  ScheduleApprovalRequest,
  'content' | 'dueAt' | 'kind' | 'repeat' | 'target' | 'targetUserId' | 'until'
>;

/**
 * One sentence of what an approval asks for, kept with the approval for the
 * console: the request's description, else the reason the agent gave for
 * it (a sandbox request). Undefined when the request has neither. A schedule
 * approval keeps `scheduleSummaryParts` instead.
 */
export function approvalSummary({
  chat,
  reason,
  request,
  workspace,
}: {
  chat: ChatRef;
  /** The reason the request's arguments give, used without a description. */
  reason?: unknown;
  request: ApprovalRequest;
  workspace: string;
}): string | undefined {
  const { description } = request;
  const workdir = chatDirectory(workspace, chat);
  const content =
    typeof description === 'function'
      ? description((path) => approvalPath(path, workdir, workspace))
      : description;
  const text =
    (typeof content === 'object' ? content.text : content)?.trim() ||
    (typeof reason === 'string' ? reason.trim() : undefined);
  return text ? oneLine(text, summaryLimit) : undefined;
}

/**
 * What a schedule approval's summary says, kept with the approval: what,
 * where and when. The console words it when it reads it, so its times stay
 * relative to that moment (see `scheduleSummaryText`).
 */
export function scheduleSummaryParts({
  cardChat,
  hideDestination,
  locale,
  redact,
  schedule,
  store,
}: {
  /** The chat whose card and console page show the approval. */
  cardChat: ChatRef;
  hideDestination: boolean;
  locale: Config['locale'];
  redact: (text: string) => string;
  schedule: ScheduleSummarySource;
  store: Store;
}): ScheduleSummaryParts {
  const resolved = store.resolveChat(schedule.target);
  const card = store.resolveChat(cardChat);
  const { dueAt, kind, repeat, until } = schedule;
  return {
    content: redact(oneLine(schedule.content, 120)),
    dueAt,
    kind,
    place: hideDestination
      ? { kind: 'hidden' }
      : resolved.adapterId === card.adapterId && resolved.chatId === card.chatId
        ? { kind: 'here' }
        : {
            kind: 'chat',
            name: scheduleChatName(
              store,
              schedule.target,
              locale,
              schedule.targetUserId,
            ),
          },
    ...(repeat && { repeat }),
    ...(until !== undefined && { until }),
  };
}

/**
 * A time as the console's schedule sentence says it, relative to `now`:
 * 「今天 08:00」 before 18:00 and 「今晚 18:30」 from then, 「明天 08:00」, and
 * otherwise, past times included, 「12月14日 09:30」 with the year when it
 * differs from now's.
 */
function summaryTime(
  at: number,
  timezone: string,
  locale: Config['locale'],
  now: number,
  absolute: boolean,
) {
  const words = approvalMessages(locale).scheduleSummary;
  const parts = (time: number) =>
    Object.fromEntries(
      new Intl.DateTimeFormat('en-CA', {
        timeZone: timezone,
        year: 'numeric',
        month: 'numeric',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
        hourCycle: 'h23',
      })
        .formatToParts(time)
        .map(({ type, value }) => [type, Number(value)]),
    ) as Record<'day' | 'hour' | 'minute' | 'month' | 'year', number>;
  const due = parts(at);
  const today = parts(now);
  const clock = `${String(due.hour).padStart(2, '0')}:${String(due.minute).padStart(2, '0')}`;
  const days =
    (Date.UTC(due.year, due.month - 1, due.day) -
      Date.UTC(today.year, today.month - 1, today.day)) /
    86_400_000;
  if (!absolute && at >= now && days === 0)
    return due.hour >= 18 ? words.tonight(clock) : words.today(clock);
  if (!absolute && at >= now && days === 1) return words.tomorrow(clock);
  const date = new Intl.DateTimeFormat(locale, {
    timeZone: timezone,
    month: locale === 'zh-TW' ? 'long' : 'short',
    day: 'numeric',
    ...(due.year !== today.year && { year: 'numeric' }),
  }).format(at);
  return words.date(date, clock);
}

/**
 * The console's sentence for a schedule approval at `now`, such as
 * 「今晚 18:30 在這個聊天室提醒「該出門了」（一次）」 or
 * 「每週一 09:30 在「Family」執行「…」（12月14日 09:30 起）」. A reject
 * confirmation (`confirm`) leaves out the one-time note.
 */
export function scheduleSummaryText(
  parts: ScheduleSummaryParts,
  {
    absolute = false,
    confirm = false,
    locale,
    now,
    timezone,
  }: {
    /** Dates only, as kept for an ended approval: 「12月10日 18:30」, with the year when it differs from now's. */
    absolute?: boolean;
    confirm?: boolean;
    locale: Config['locale'];
    now: number;
    timezone: string;
  },
) {
  const m = approvalMessages(locale);
  const words = m.scheduleSummary;
  const { dueAt, place, repeat, until } = parts;
  const at = (time: number) =>
    summaryTime(time, timezone, locale, now, absolute);
  const where =
    place.kind === 'hidden'
      ? m.privateDestination
      : place.kind === 'here'
        ? words.here
        : words.chat(place.name);
  const [when, note] = repeat
    ? [
        repeatingCadence(repeat, locale),
        words.since(at(dueAt)) +
          (until === undefined ? '' : words.until(at(until))),
      ]
    : [at(dueAt), confirm ? undefined : words.once];
  const text = oneLine(
    words[parts.kind](when, where, parts.content, note),
    summaryLimit,
  );
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export function approvalPrompt({
  chat,
  collapsible = false,
  hideScheduleDestination = false,
  locale,
  mentionSyntax,
  now = Date.now(),
  ownerId,
  request,
  requester,
  schedule,
  store,
  useButtons,
  workspace,
  fullContentIn = () => 'messages',
}: {
  chat: ChatRef;
  /** The card's platform can collapse text, so quoted ranges are sent collapsed. */
  collapsible?: boolean;
  /** Where the gateway can deliver complete content that the card shortens. */
  fullContentIn?: (content: string) => FullContentLocation;
  hideScheduleDestination?: boolean;
  locale: Config['locale'];
  /** Mention link syntax of the chat's platform, or undefined when it has none. */
  mentionSyntax: MentionSyntax | undefined;
  now?: number;
  ownerId?: string;
  request: ApprovalRequest;
  requester?: string;
  schedule?: ScheduleApprovalRequest;
  store: Store;
  useButtons: boolean;
  workspace: string;
}): {
  entities: TextEntity[];
  /** Complete content that the card shortened, to send before the card. */
  full?: { content: string; in: FullContentLocation };
  pre?: TextRange;
  text: string;
} {
  const m = approvalMessages(locale);
  const entities: TextEntity[] = [];
  const field = (label: string, value: string) => label + m.separator + value;
  const withContent = (lines: string[], content?: ApprovalText | string) => {
    const header = lines.join('\n');
    if (!content) return { text: header, entities };
    const prefix = header + '\n' + m.content + m.separator.trimEnd() + '\n';
    if (typeof content !== 'string') {
      const ranges = [
        ...content.code.map((range) => ({ ...range, type: 'pre' as const })),
        ...(collapsible
          ? (content.quotes ?? []).map((range) => ({
              ...range,
              type: 'expandableQuote' as const,
            }))
          : []),
      ].sort((a, b) => a.offset - b.offset);
      for (const range of ranges)
        entities.push({ ...range, offset: prefix.length + range.offset });
      const first = entities.find(({ type }) => type === 'pre');
      return {
        text: prefix + content.text,
        entities,
        pre: first && { offset: first.offset, length: first.length },
      };
    }
    const pre = { offset: prefix.length, length: content.length };
    entities.push({ ...pre, type: 'pre' });
    return {
      text: prefix + content,
      entities,
      pre,
    };
  };
  if (!schedule) {
    const { action, description, preview, resource } = request;
    const workdir = chatDirectory(workspace, chat);
    const displayPath = (path: string) =>
      approvalPath(path, workdir, workspace);
    const target = resource.type === 'chat' ? resource : chat;
    const title = Object.hasOwn(m.actions, action)
      ? m.actions[action as keyof typeof m.actions]
      : action;
    const reference =
      resource.type === 'project'
        ? resource.id.slice(0, 12)
        : resource.type === 'chat'
          ? target.chatId
          : undefined;
    const content =
      typeof description === 'function'
        ? description(displayPath)
        : description;
    const contentText = typeof content === 'object' ? content.text : content;
    const full =
      contentText !== undefined && contentText.length > approvalContentLimit
        ? { content: contentText, in: fullContentIn(contentText) }
        : undefined;
    const prompt = withContent(
      [
        field(m.title, title),
        field(m.chat, withoutPings(scheduleChatName(store, target, locale))),
        ...(resource.type === 'path'
          ? [field(m.path, withoutPings(displayPath(resource.path)))]
          : []),
        ...(resource.type === 'global' ? [m.globalScope] : []),
        ...(reference ? [field(m.reference, reference)] : []),
        ...(full ? [m.fullContent[full.in]] : []),
        ...(useButtons ? [] : [m.reply]),
      ],
      full
        ? (preview ??
            full.content.slice(0, approvalContentLimit).toWellFormed() + '…')
        : content,
    );
    return full ? { ...prompt, full } : prompt;
  }

  const { dueAt, recipients, repeat, timezone, until } = schedule;
  const audience = scheduleMentionAudience(
    store,
    { adapterId: chat.adapterId, chatId: conversationId(schedule.address) },
    locale,
    mentionSyntax,
    ownerId,
  );
  const hideDestination = hideScheduleDestination && !audience.ownerDm;
  const title = field('🔔 ' + m.title, m[schedule.operation][schedule.kind]);
  const recipientsPrefix = field(
    schedule.targetUserId ? m.recipient : m.mentions,
    '',
  );
  let names = '';
  for (const { name, userId } of hideDestination ? [] : recipients) {
    if (names) names += m.names;
    if (userId && !audience.canShow(userId)) {
      names += audience.placeholder;
      continue;
    }
    const user = userId
      ? store.getUser({ adapterId: schedule.target.adapterId, userId })
      : undefined;
    const display = user?.display || name;
    const label = display
      ? withoutPings(display.startsWith('@') ? display : '@' + display)
      : m.unknownUser;
    if (userId && (display || user?.username))
      entities.push({
        type: 'mention',
        userId,
        offset: title.length + 1 + recipientsPrefix.length + names.length,
        length: label.length,
      });
    names += label;
  }
  const lines = [
    title,
    ...(hideDestination ? [] : [recipientsPrefix + (names || m.noMentions)]),
    field(
      m.when,
      repeat
        ? recurringScheduleTime({ dueAt, repeat, timezone, until }, locale, now)
        : scheduleTime(dueAt, timezone, locale, now) +
            scheduleCadence(undefined, locale),
    ),
    field(
      m.chat,
      withoutPings(
        hideDestination
          ? m.privateDestination
          : scheduleChatName(
              store,
              schedule.target,
              locale,
              schedule.targetUserId,
            ),
      ),
    ),
    field(m.requester, withoutPings(requester || m.unknownUser)),
  ];
  if (schedule.model) lines.push(field(m.model, withoutPings(schedule.model)));
  if (schedule.interpreter)
    lines.push(field(m.interpreter, withoutPings(schedule.interpreter)));
  const reasons = schedule.reasons
    .filter((reason) => reason !== 'agent')
    .flatMap((reason) => {
      if (reason !== 'delivery' || hideDestination || schedule.targetUserId)
        return [m.reasons[reason]];
      const reasons = repeat ? [m.reasons.recurringGroup] : [];
      if (recipients.length) reasons.push(m.reasons.mentions);
      return reasons.length ? reasons : [m.reasons.delivery];
    });
  if (schedule.agentReason) {
    const reason = schedule.agentReason.replace(
      /\b(?:Telegram\s+)?(?:user\s+)?ID\s*[:：=]?\s*([1-9]\d{0,19})\b/gi,
      (_match, userId: string) =>
        (!hideDestination &&
          audience.canShow(userId) &&
          store.getUserDisplay({
            adapterId: schedule.target.adapterId,
            userId,
          })) ||
        (audience.ownerDm ? m.unknownUser : audience.placeholder),
    );
    const description = withoutPings(audience.content(reason))
      .replace(/\s+/g, ' ')
      .trim();
    if (description) reasons.push(description);
  }
  const withoutPeriod = (reason: string) => reason.replace(/[.。]+$/u, '');
  const unique = new Map<string, string>();
  for (const reason of reasons) {
    const key = withoutPeriod(reason);
    if (key && key !== withoutPeriod(m.reasons.agent) && !unique.has(key))
      unique.set(key, reason);
  }
  const specific = [...unique.values()];
  lines.push(
    field(
      m.reason,
      specific.length
        ? specific
            .map((reason, index) =>
              index === specific.length - 1 ? reason : withoutPeriod(reason),
            )
            .join(m.reasonSeparator)
        : m.reasons.agent,
    ),
  );
  if (!useButtons) lines.push(m.reply);
  return withContent(
    lines,
    audience.content(schedule.content, schedule.contentMentions),
  );
}
