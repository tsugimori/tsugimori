import type { Config } from '@tsugimori/config';
import type { JobStatus } from '@tsugimori/plugin-sdk';
import type {
  TicketArtifactKind,
  TicketEvent,
  TicketKind,
  TicketQuestion,
  TicketQuestionCategory,
  TicketQuestionStatus,
  TicketRelationKind,
  TicketStatus,
} from '@tsugimori/storage';

import { setupCode as c, markdownPart } from '@tsugimori/plugin-sdk';

import type { ReviewedAction } from './decision-review.ts';

type DeliveryStage = 'deployed' | 'merged';

interface EventTemplates {
  answer(questions: string, status: string, blanket: boolean): string;
  artifact(kind: string, version: number, title: string): string;
  attached(count: number): string;
  decision(text: string, autonomous: boolean): string;
  delivery(stage: DeliveryStage, sha: string): string;
  home(chat: string): string;
  jobFinished(label: string, status: string): string;
  jobsPaused(paused: number, total: number, version: number): string;
  jobsSupplemented(count: number, version: number): string;
  jobStarted(label: string): string;
  /** Kept for `jobs_voided` events written before new requirements stopped cancelling jobs. */
  jobsVoided(count: number, version: number): string;
  mergedFrom(id: number): string;
  mergedInto(id: number): string;
  moved(from: number | null, to: number | null): string;
  opened(title: string, kind: string): string;
  override(text: string, reason: string): string;
  plan(done: number, items: number): string;
  question(id: string, text: string, category?: string): string;
  relation(kind: string, id: number): string;
  replyReview(errorType: string, location: string): string;
  replyReviewPaused(
    budget: boolean,
    spentUsd: number | null,
    budgetUsd: number,
  ): string;
  review(action: string, count: number, skipped?: string): string;
  reviewFailed(action: string): string;
  splitChild(id: number, title: string): string;
  splitParent(id: number): string;
  status(from: string, to: string, note?: string): string;
}

const messages = {
  en: {
    status: {
      discussing: 'discussing',
      todo: 'to do',
      in_progress: 'in progress',
      done: 'done',
      deferred: 'deferred',
      dropped: 'dropped',
    } satisfies Record<TicketStatus, string>,
    kind: { dev: 'dev', ops: 'ops' } satisfies Record<TicketKind, string>,
    /** The owner's answer to a question from the admin console, as the work chat records it. */
    webAnswer: {
      accepted: (id: string) => `${id}: as proposed`,
      changed: (id: string, text: string) => `${id}: ${text}`,
      option: (id: string, label: string, text: string, proposed: boolean) =>
        `${id}: (${label}) ${proposed ? 'as proposed, ' : ''}${text}`,
    },
    questionCategory: {
      irreversible: 'irreversible',
      cost: 'costs money',
      security: 'permissions and security',
      deviation: 'deviates from a decision',
      no_direction: 'no direction from the goal',
      missing_info: 'missing information or needs the owner',
    } satisfies Record<TicketQuestionCategory, string>,
    questionStatus: {
      open: 'open',
      answered: 'answered',
      accepted: 'accepted',
      changed: 'changed',
      deferred: 'deferred',
    } satisfies Record<TicketQuestionStatus, string>,
    artifactKind: {
      requirements: 'requirements',
      design: 'design',
      mockup: 'mockup',
      diff: 'diff',
      test_report: 'test report',
      deploy_record: 'deploy record',
      evidence: 'evidence',
      note: 'note',
    } satisfies Record<TicketArtifactKind, string>,
    relationKind: {
      blocks: 'blocks',
      regression_of: 'regression of',
      release: 'released with',
    } satisfies Record<TicketRelationKind, string>,
    jobStatus: {
      queued: 'queued',
      running: 'running',
      waiting_input: 'waiting for answer',
      waiting_quota: 'paused for usage limit',
      done: 'done',
      failed: 'failed',
      cancelled: 'cancelled',
      interrupted: 'interrupted',
      timed_out: 'timed out',
    } satisfies Record<JobStatus, string>,
    events: {
      answer: (questions, status, blanket) =>
        `${questions} ${status}${blanket ? ' (blanket answer)' : ''}`,
      artifact: (kind, version, title) => `${kind} v${version}: ${title}`,
      attached: (count) =>
        `${count} ${count === 1 ? 'message' : 'messages'} attached`,
      decision: (text, autonomous) =>
        `${autonomous ? 'Decided by the agent' : 'Decision'}: ${text}`,
      override: (text, reason) =>
        `You overrode the agent’s decision: ${text} (reason: ${reason})`,
      delivery: (stage, sha) =>
        `${stage === 'merged' ? 'Merged' : 'Deployed'} ${sha}`,
      home: (chat) => `Now discussed in ${chat}`,
      jobFinished: (label, status) => `Job ${status}: ${label}`,
      jobStarted: (label) => `Job started: ${label}`,
      jobsPaused: (paused, total, version) =>
        paused === total
          ? `Review of requirements v${version} paused ${total} running ${total === 1 ? 'job' : 'jobs'}: the fix covers only the triggering case`
          : `Review of requirements v${version} paused ${paused} of ${total} running jobs: the fix covers only the triggering case`,
      jobsSupplemented: (count, version) =>
        `Requirements v${version} sent as a supplement to ${count} ${count === 1 ? 'job' : 'jobs'}`,
      jobsVoided: (count, version) =>
        `Requirements v${version} cancelled ${count} running ${count === 1 ? 'job' : 'jobs'}`,
      mergedFrom: (id) => `#${id} merged in`,
      mergedInto: (id) => `Merged into #${id}`,
      moved: (from, to) =>
        `Message moved ${from === null ? 'in' : `from #${from}`} ${to === null ? 'out of tickets' : `to #${to}`}`,
      opened: (title, kind) => `Opened (${kind}): ${title}`,
      plan: (done, items) => `Plan updated: ${done}/${items} done`,
      question: (id, text, category) =>
        `Asked ${id}${category ? ` (${category})` : ''}: ${text}`,
      relation: (kind, id) => `${kind} #${id}`,
      replyReview: (errorType, location) =>
        `Reply review found ${errorType} at ${location}`,
      replyReviewPaused: (budget, spent, limit) =>
        budget
          ? `Reply review paused: US$${spent ?? '?'} spent of the US$${limit} weekly budget`
          : `Reply review paused: a run could not be priced (weekly budget US$${limit})`,
      review: (action, count, skipped) =>
        `Review of ${action}: ${count} ${count === 1 ? 'finding' : 'findings'}${skipped ? ` (principles not checked: ${skipped})` : ''}`,
      reviewFailed: (action) => `Review of ${action} failed`,
      splitChild: (id, title) => `Split into #${id}: ${title}`,
      splitParent: (id) => `Split from #${id}`,
      status: (from, to, note) =>
        `Status ${from} → ${to}${note ? `: ${note}` : ''}`,
    } satisfies EventTemplates,
    question: (id: string, text: string, proposal: string | null) =>
      `${id} ${text}` + (proposal ? `\nProposal: ${proposal}` : ''),
    option: (label: string, text: string, proposed: boolean) =>
      `(${label}) ${proposed ? 'Proposal: ' : ''}${text}`,
    optionButton: (label: string, short: string, proposed: boolean) =>
      `(${label}) ${proposed ? 'Proposal · ' : ''}${short}`,
    questions: {
      header: (id: number, title: string) =>
        `#${id} ${title} needs your decision`,
      answered: (answer: string) => `Answered: ${answer}`,
      asProposed: 'as proposed',
      deferred: (to: string | null) => `deferred${to ? `, ${to}` : ''}`,
      reply:
        'Reply to this message to answer. You can answer several at once, for example “Q1 a, Q2 ok”.',
      allAnswered: 'All questions are answered.',
      ownerOnly: 'Only the owner can answer this question.',
      notOpen: 'This question is already answered.',
      replaced: (id: number) =>
        `#${id}: the open questions are in a newer message below.`,
    },
    requirements: {
      pain: 'Pain point',
      outcome: 'After this ships',
      adds: 'Adds',
      addsNothing: 'Adds nothing',
      notDoing: 'Not doing',
      existing: 'Can what exists do it?',
      untouched: 'Behavior that must not change',
      premises: 'Premises for the lead to check',
      rootCause: 'Root cause',
      selfDecided: 'Decided by me, visible to users',
      line: (label: string, text: string) => `**${label}:** ${text}`,
      separator: '; ',
    },
    remaining: 'Open tickets',
    waiting: 'Waiting on you',
    today: 'Changed today',
    noTickets: 'No open tickets.',
    nothingWaiting: 'Nothing is waiting on you.',
    noChanges: 'No ticket changes today.',
    ticketLine: (
      id: number,
      title: string,
      kind: string,
      project?: string,
      delivered?: string,
    ) =>
      `#${id} ${title} (${kind}${project ? `, ${project}` : ''})${delivered ? ` · ${delivered}` : ''}`,
    delivered: (stage: DeliveryStage, sha: string) =>
      `${stage === 'merged' ? 'merged' : 'deployed'} ${sha}`,
    stale: (days: number) =>
      `Open tickets without activity for ${days} ${days === 1 ? 'day' : 'days'}`,
    staleLine: (id: number, title: string, status: string, last: string) =>
      `#${id} ${title} (${status}) · last activity ${last}`,
    noStale: (days: number) =>
      `No open ticket has been idle for ${days} ${days === 1 ? 'day' : 'days'}.`,
    checkFailed: (project: string, error: string) =>
      `Could not check project ${project} for merged commits: ${error}`,
    openQuestion: (id: string, text: string) => `${id} ${text}`,
    answeredQuestion: (id: string, text: string) =>
      `${id} ${text} · answered, waiting for your decision`,
    pendingApproval: (id: number, count: number) =>
      `#${id}: ${count} pending ${count === 1 ? 'approval' : 'approvals'}`,
    eventLine: (time: string, id: number, text: string) =>
      `${time} #${id} ${text}`,
    usage: `Usage: ${c('/tickets')} [remaining|waiting|today|stale] or ${c('/tickets home')} <number>`,
    home: {
      usage: `Usage: ${c('/tickets home')} <number>, sent in the chat where you want to discuss the ticket.`,
      notFound: (id: string) => `Ticket ${id} does not exist.`,
      set: (id: number, title: string) =>
        `#${id} ${title} is now discussed in this chat. Its questions, cards, job updates and notices come here; reply to this message to continue it.`,
      moved: (id: number, title: string, chat: string) =>
        `#${id} ${title} moved to ${chat}. Replies to its messages here still continue it.`,
      failed: (id: number, error: string) =>
        `#${id} could not be moved here: ${error}`,
      noticeFailed: (id: number, chat: string, error: string) =>
        `#${id} is now discussed here, but the notice to ${chat} could not be sent: ${error}`,
    },
    review: {
      action: (action: ReviewedAction) =>
        action.kind === 'decision'
          ? 'the decision'
          : action.kind === 'requirements'
            ? 'the new requirements'
            : `the job “${action.label}”`,
    },
    dev: {
      on: 'Dev mode is on in this chat: my turns list the open tickets and the ticket state, and I file messages into tickets myself.',
      off: 'Dev mode is off in this chat: I suggest a ticket when something looks like development or operations work, and file messages only after you agree. Replies to ticket messages still continue the ticket.',
      usage: `Usage: ${c('/dev')} [on|off]`,
    },
    recentTickets: {
      line: (id: number, title: string, minutes: number) =>
        `#${id} ${title} (opened ${minutes < 1 ? 'less than a minute' : minutes === 1 ? '1 minute' : `${minutes} minutes`} ago)`,
      failure: (lines: readonly string[], ids: readonly number[]) =>
        [
          'Other tickets were opened from this chat in the last 10 minutes:',
          ...lines,
          `When this is the same work, use that ticket. When it is different work, call ticket.open again with distinctFrom: [${ids.join(', ')}], naming every ticket listed here.`,
        ].join('\n'),
    },
    projectsOwnerOnly:
      'Only the owner can manage projects. Tell the sender politely that this needs the owner.',
    ownerOnly: (what: string) =>
      `Only the owner can use ${what}. Other senders can report a problem or request (ticket.open, ticket.attach_messages, ticket.attach_evidence), see the status of tickets they reported in the turn context, and answer questions asked in their chat. Tell the sender politely that this needs the owner.`,
    notOwnMessage: (ref: string) =>
      `Message ${ref} was not sent by this sender in this chat. Other senders can only add their own messages from their own chat to a ticket.`,
  },
  'zh-TW': {
    status: {
      discussing: '討論中',
      todo: '待辦',
      in_progress: '進行中',
      done: '完成',
      deferred: '延後',
      dropped: '不做',
    } satisfies Record<TicketStatus, string>,
    kind: { dev: '開發', ops: '維運' } satisfies Record<TicketKind, string>,
    webAnswer: {
      accepted: (id: string) => `${id}：照建議`,
      changed: (id: string, text: string) => `${id}：${text}`,
      option: (id: string, label: string, text: string, proposed: boolean) =>
        `${id}：(${label}) ${proposed ? '照建議，' : ''}${text}`,
    },
    questionCategory: {
      irreversible: '不可逆',
      cost: '花錢',
      security: '權限和安全',
      deviation: '偏離決定',
      no_direction: '推不出方向',
      missing_info: '缺資訊或要本人動手',
    } satisfies Record<TicketQuestionCategory, string>,
    questionStatus: {
      open: '待回答',
      answered: '已回覆，待確認',
      accepted: '照建議',
      changed: '已改答',
      deferred: '延後',
    } satisfies Record<TicketQuestionStatus, string>,
    artifactKind: {
      requirements: '需求',
      design: '設計',
      mockup: '模型稿',
      diff: '變更',
      test_report: '測試報告',
      deploy_record: '部署紀錄',
      evidence: '證據',
      note: '筆記',
    } satisfies Record<TicketArtifactKind, string>,
    relationKind: {
      blocks: '擋住',
      regression_of: '回歸自',
      release: '同批發布',
    } satisfies Record<TicketRelationKind, string>,
    jobStatus: {
      running: '執行中',
      queued: '排隊中',
      waiting_input: '等待回覆',
      waiting_quota: '用量上限暫停',
      done: '已完成',
      failed: '失敗',
      cancelled: '已取消',
      interrupted: '已中斷',
      timed_out: '已逾時',
    } satisfies Record<JobStatus, string>,
    events: {
      answer: (questions, status, blanket) =>
        `${questions} ${status}${blanket ? '（整批回覆）' : ''}`,
      artifact: (kind, version, title) => `${kind} v${version}：${title}`,
      attached: (count) => `加入 ${count} 則訊息`,
      decision: (text, autonomous) =>
        `${autonomous ? 'agent 自己定的' : '決定'}：${text}`,
      override: (text, reason) =>
        `你推翻了 agent 的決定：${text}（原因：${reason}）`,
      delivery: (stage, sha) =>
        `${stage === 'merged' ? '已合併' : '已部署'} ${sha}`,
      home: (chat) => `改在 ${chat} 討論`,
      jobFinished: (label, status) => `背景工作${status}：${label}`,
      jobStarted: (label) => `背景工作開始：${label}`,
      jobsPaused: (paused, total, version) =>
        paused === total
          ? `需求 v${version} 的審查暫停了 ${total} 個執行中的背景工作：做法只涵蓋觸發的案例`
          : `需求 v${version} 的審查暫停了 ${total} 個執行中背景工作中的 ${paused} 個：做法只涵蓋觸發的案例`,
      jobsSupplemented: (count, version) =>
        `需求 v${version} 已當補充送給 ${count} 個工作`,
      jobsVoided: (count, version) =>
        `需求 v${version} 取消了 ${count} 個執行中的背景工作`,
      mergedFrom: (id) => `#${id} 已併入`,
      mergedInto: (id) => `已併入 #${id}`,
      moved: (from, to) =>
        `訊息${from === null ? '移入' : `從 #${from} 移出`}${to === null ? '，不屬於任何工單' : `，移到 #${to}`}`,
      opened: (title, kind) => `開單（${kind}）：${title}`,
      plan: (done, items) => `更新計畫：完成 ${done}/${items}`,
      question: (id, text, category) =>
        `提問 ${id}${category ? `（${category}）` : ''}：${text}`,
      relation: (kind, id) => `${kind} #${id}`,
      replyReview: (errorType, location) =>
        `回覆檢查發現 ${errorType}，位置：${location}`,
      replyReviewPaused: (budget, spent, limit) =>
        budget
          ? `回覆檢查已暫停：每週預算 US$${limit}，已花費 US$${spent ?? '?'}`
          : `回覆檢查已暫停：有一次檢查無法計價（每週預算 US$${limit}）`,
      review: (action, count, skipped) =>
        `審查${action}：${count} 個問題${skipped ? `（沒有對照原則：${skipped}）` : ''}`,
      reviewFailed: (action) => `審查${action}失敗`,
      splitChild: (id, title) => `拆出 #${id}：${title}`,
      splitParent: (id) => `從 #${id} 拆出`,
      status: (from, to, note) =>
        `狀態 ${from} → ${to}${note ? `：${note}` : ''}`,
    } satisfies EventTemplates,
    question: (id: string, text: string, proposal: string | null) =>
      `${id} ${text}` + (proposal ? `\n建議：${proposal}` : ''),
    option: (label: string, text: string, proposed: boolean) =>
      `(${label}) ${proposed ? '建議：' : ''}${text}`,
    optionButton: (label: string, short: string, proposed: boolean) =>
      `(${label}) ${proposed ? '建議・' : ''}${short}`,
    questions: {
      header: (id: number, title: string) => `#${id} ${title} 需要你決定`,
      answered: (answer: string) => `已回答：${answer}`,
      asProposed: '照建議',
      deferred: (to: string | null) => `延後${to ? `，${to}` : ''}`,
      reply: '回覆這則訊息即可回答，可以一次回答多題，例如「Q1 a，Q2 ok」。',
      allAnswered: '所有問題都已回答。',
      ownerOnly: '只有 owner 能回答這個問題。',
      notOpen: '這個問題已經回答了。',
      replaced: (id: number) => `#${id}：待回答的問題已移到下方較新的訊息。`,
    },
    requirements: {
      pain: '痛點',
      outcome: '做完之後',
      adds: '會新增',
      addsNothing: '不新增',
      notDoing: '不做',
      existing: '用現有的東西能不能做到',
      untouched: '不能被動到的行為',
      premises: '給 lead 先查的前提',
      rootCause: '根因',
      selfDecided: '自己定、會改變使用者看到什麼的項目',
      line: (label: string, text: string) => `**${label}**：${text}`,
      separator: '；',
    },
    remaining: '未完成的工單',
    waiting: '等你處理',
    today: '今天的變更',
    noTickets: '沒有未完成的工單。',
    nothingWaiting: '沒有等你處理的項目。',
    noChanges: '今天沒有工單變更。',
    ticketLine: (
      id: number,
      title: string,
      kind: string,
      project?: string,
      delivered?: string,
    ) =>
      `#${id} ${title}（${kind}${project ? `，${project}` : ''}）${delivered ? ` · ${delivered}` : ''}`,
    delivered: (stage: DeliveryStage, sha: string) =>
      `${stage === 'merged' ? '已合併' : '已部署'} ${sha}`,
    stale: (days: number) => `超過 ${days} 天沒有動靜的未完成工單`,
    staleLine: (id: number, title: string, status: string, last: string) =>
      `#${id} ${title}（${status}）· 最後動靜 ${last}`,
    noStale: (days: number) => `沒有超過 ${days} 天沒有動靜的未完成工單。`,
    checkFailed: (project: string, error: string) =>
      `無法檢查專案 ${project} 的合併紀錄：${error}`,
    openQuestion: (id: string, text: string) => `${id} ${text}`,
    answeredQuestion: (id: string, text: string) =>
      `${id} ${text} · 已回覆，等你決定`,
    pendingApproval: (id: number, count: number) =>
      `#${id}：${count} 個待核准項目`,
    eventLine: (time: string, id: number, text: string) =>
      `${time} #${id} ${text}`,
    usage: `用法：${c('/tickets')} [remaining|waiting|today|stale] 或 ${c('/tickets home')} <編號>`,
    home: {
      usage: `用法：在想討論工單的聊天室傳送 ${c('/tickets home')} <編號>。`,
      notFound: (id: string) => `工單 ${id} 不存在。`,
      set: (id: number, title: string) =>
        `#${id} ${title} 之後改在這個聊天室討論。它的問題、卡片、背景工作進度和通知都會傳到這裡；回覆這則訊息即可接續。`,
      moved: (id: number, title: string, chat: string) =>
        `#${id} ${title} 已改到 ${chat} 討論。在這裡回覆它的訊息仍會接續這張工單。`,
      failed: (id: number, error: string) =>
        `#${id} 無法改到這裡討論：${error}`,
      noticeFailed: (id: number, chat: string, error: string) =>
        `#${id} 已改到這裡討論，但無法通知 ${chat}：${error}`,
    },
    review: {
      action: (action: ReviewedAction) =>
        action.kind === 'decision'
          ? '這項決定'
          : action.kind === 'requirements'
            ? '新版需求'
            : `背景工作「${action.label}」`,
    },
    dev: {
      on: '這個聊天室已開啟開發模式：我每次回應都會看到未完成的工單和工單狀態，並自己把訊息歸到工單。',
      off: '這個聊天室已關閉開發模式：看起來像開發或維運工作時，我會建議開工單，等你同意後才把訊息歸到工單。回覆工單訊息仍會接續那張工單。',
      usage: `用法：${c('/dev')} [on|off]`,
    },
    recentTickets: {
      line: (id: number, title: string, minutes: number) =>
        `#${id} ${title}（${minutes < 1 ? '不到 1 分鐘' : `${minutes} 分鐘`}前開立）`,
      failure: (lines: readonly string[], ids: readonly number[]) =>
        [
          '這個聊天室在過去 10 分鐘內已經開了其他工單：',
          ...lines,
          `如果是同一件工作，請使用那張工單。如果是不同的工作，請再呼叫一次 ticket.open，並用 distinctFrom: [${ids.join(', ')}] 列出這裡的每一張工單。`,
        ].join('\n'),
    },
    projectsOwnerOnly:
      '只有擁有者能管理專案。請禮貌地告訴發送者這需要擁有者處理。',
    ownerOnly: (what: string) =>
      `只有擁有者能使用 ${what}。其他發送者可以回報問題或需求（ticket.open、ticket.attach_messages、ticket.attach_evidence）、在本輪脈絡中查看自己回報的工單狀態，並回答在自己聊天室提出的問題。請禮貌地告訴發送者這需要擁有者處理。`,
    notOwnMessage: (ref: string) =>
      `訊息 ${ref} 不是這位發送者在這個聊天室傳的。其他發送者只能把自己在自己聊天室的訊息加入工單。`,
  },
};

type Messages = (typeof messages)['en'];

/** The fields of a requirements version's opening section and fixed parts. */
export interface RequirementsOpening {
  /** Empty when the version adds nothing. */
  adds: readonly string[];
  notDoing?: string;
  outcome: string;
  pain: string;
  /** The agent's own decisions in this version that change what users see. */
  selfDecided: readonly string[];
  /** Why what exists is not enough; only when `adds` lists something. */
  whyNotExisting?: string;
}

/** The fixed body headings of requirements in every workspace language. */
/** A fixed requirements heading as guidance names it, in every workspace language. */
export function requirementsHeadingNames(
  key: 'existing' | 'premises' | 'rootCause' | 'untouched',
) {
  return requirementsHeadings()
    .map((names) => `“${names[key]}”`)
    .join(' or ');
}

export function requirementsHeadings() {
  return Object.values(messages).map(({ requirements: r }) => ({
    existing: r.existing,
    premises: r.premises,
    rootCause: r.rootCause,
    untouched: r.untouched,
  }));
}

/**
 * A requirements body with its opening section first, one line per item in
 * the workspace language (pain point, after this ships, adds, not doing),
 * then the answer to "can what exists do it?" when it adds something, then
 * the agent's body.
 */
export function requirementsBody(
  locale: Config['locale'],
  opening: RequirementsOpening,
  body: string,
) {
  const r = messages[locale].requirements;
  const line = (text: string) => text.replace(/\s+/gu, ' ').trim();
  const adds = opening.adds.map(line).filter(Boolean);
  return [
    [
      r.line(r.pain, line(opening.pain)),
      r.line(r.outcome, line(opening.outcome)),
      r.line(r.adds, adds.length ? adds.join(r.separator) : r.addsNothing),
      ...(opening.notDoing?.trim()
        ? [r.line(r.notDoing, line(opening.notDoing))]
        : []),
    ].join('\n'),
    ...(adds.length && opening.whyNotExisting?.trim()
      ? [`## ${r.existing}\n\n${opening.whyNotExisting.trim()}`]
      : []),
    ...(opening.selfDecided.length
      ? [
          `## ${r.selfDecided}\n\n${opening.selfDecided.map((entry) => `- ${line(entry)}`).join('\n')}`,
        ]
      : []),
    body.trim(),
  ]
    .filter(Boolean)
    .join('\n\n');
}

const number = (value: unknown) =>
  typeof value === 'number' && Number.isSafeInteger(value) ? value : 0;
const string = (value: unknown) => (typeof value === 'string' ? value : '');

/** A ticket event as one localized line, built from its kind and data. */
function renderEvent(m: Messages, ticketId: number, event: TicketEvent) {
  const data = event.data ?? {};
  const e: EventTemplates = m.events;
  const status = (value: unknown) =>
    m.status[string(value) as TicketStatus] ?? string(value);
  switch (event.kind) {
    case 'opened':
      return e.opened(
        event.text,
        m.kind[string(data.kind) as TicketKind] ?? string(data.kind),
      );
    case 'status':
      return e.status(
        status(data.from),
        status(data.to),
        string(data.note) || undefined,
      );
    case 'decision':
      return typeof data.overrides === 'number'
        ? e.override(event.text, string(data.reason))
        : e.decision(event.text, data.autonomous === true);
    case 'artifact': {
      const kind = string(data.kind) as TicketArtifactKind;
      return e.artifact(
        m.artifactKind[kind] ?? kind,
        number(data.version),
        string(data.title),
      );
    }
    case 'question': {
      const category = string(data.category) as TicketQuestionCategory;
      return e.question(
        `#${ticketId}-Q${number(data.n)}`,
        string(data.text) || event.text,
        m.questionCategory[category],
      );
    }
    case 'answer': {
      const questions = Array.isArray(data.questions)
        ? data.questions.map((n) => `#${ticketId}-Q${number(n)}`).join(', ')
        : '';
      const value = string(data.status) as TicketQuestionStatus;
      return e.answer(
        questions,
        m.questionStatus[value] ?? value,
        data.blanket === true,
      );
    }
    case 'plan':
      return e.plan(number(data.done), number(data.items));
    case 'split':
      return data.child !== undefined
        ? e.splitChild(number(data.child), string(data.title))
        : e.splitParent(number(data.parent));
    case 'merged':
      return data.into !== undefined
        ? e.mergedInto(number(data.into))
        : e.mergedFrom(number(data.from));
    case 'moved':
      return e.moved(
        data.from == null ? null : number(data.from),
        data.to == null ? null : number(data.to),
      );
    case 'attached':
      return e.attached(
        Array.isArray(data.messages) ? data.messages.length : 0,
      );
    case 'relation': {
      const kind = string(data.kind) as TicketRelationKind;
      return e.relation(m.relationKind[kind] ?? kind, number(data.to));
    }
    case 'job_started':
      return e.jobStarted(string(data.label) || event.text);
    case 'job_finished': {
      const value = string(data.status) as JobStatus;
      return e.jobFinished(
        string(data.label) || event.text,
        m.jobStatus[value] ?? value,
      );
    }
    case 'jobs_paused': {
      const jobs = Array.isArray(data.jobs)
        ? (data.jobs as { outcome?: unknown }[])
        : [];
      return e.jobsPaused(
        jobs.filter(({ outcome }) => outcome === 'paused').length,
        jobs.length,
        number(data.version),
      );
    }
    case 'jobs_supplemented':
      return e.jobsSupplemented(number(data.sent), number(data.version));
    case 'jobs_voided':
      return e.jobsVoided(
        Array.isArray(data.jobs) ? data.jobs.length : 0,
        number(data.version),
      );
    case 'delivery':
      return e.delivery(
        data.stage === 'deployed' ? 'deployed' : 'merged',
        string(data.sha).slice(0, 7),
      );
    case 'home':
      return e.home(string(data.chat) || event.text);
    case 'reply_review':
      if (typeof data.pause === 'string')
        return e.replyReviewPaused(
          data.pause === 'budget',
          typeof data.spentUsd === 'number' ? data.spentUsd : null,
          number(data.budgetUsd),
        );
      return e.replyReview(
        string(data.errorType) || event.text,
        string(data.location),
      );
    case 'review': {
      const action = data.action as ReviewedAction | undefined;
      const name = action ? m.review.action(action) : event.text;
      return typeof data.error === 'string'
        ? e.reviewFailed(name)
        : e.review(
            name,
            Array.isArray(data.findings) ? data.findings.length : 0,
            string(data.principlesSkipped) || undefined,
          );
    }
  }
}

/**
 * The open-questions message of a ticket: a header naming the ticket, each
 * question with its ID, text and proposal, a recorded answer after
 * "Answered:", and a last line that says how to answer, or that every
 * question is answered.
 */
export function questionsMessage(
  locale: Config['locale'],
  ticket: { id: number; title: string },
  questions: readonly TicketQuestion[],
) {
  const m = messages[locale];
  const answer = ({ answer, status }: TicketQuestion) =>
    status === 'open'
      ? undefined
      : status === 'accepted'
        ? m.questions.asProposed
        : status === 'deferred'
          ? m.questions.deferred(answer)
          : (answer ?? '');
  // Questions, proposals and options are the agent's Markdown.
  return [
    m.questions.header(ticket.id, ticket.title),
    ...questions.map((question) => {
      const recorded = answer(question);
      const id = `#${question.ticketId}-Q${question.n}`;
      const text = markdownPart(question.text);
      return (
        (question.options
          ? [
              `${id} ${text}`,
              ...question.options.map(({ label, text }, index) =>
                m.option(label, markdownPart(text), index === 0),
              ),
            ].join('\n')
          : m.question(
              id,
              text,
              question.proposal && markdownPart(question.proposal),
            )) +
        (recorded === undefined ? '' : `\n${m.questions.answered(recorded)}`)
      );
    }),
    questions.some(({ status }) => status === 'open')
      ? m.questions.reply
      : m.questions.allAnswered,
  ].join('\n\n');
}

const optionPrefix = 'tq:';

/** The callback ID of an option button: ticket, question and option label. */
export function optionCallbackId(ticketId: number, n: number, label: string) {
  return `${optionPrefix}${ticketId}:${n}:${label}`;
}

/** The question and option an option button's callback ID names. */
export function parseOptionCallbackId(id: string) {
  const match = /^tq:([1-9]\d*):([1-9]\d*):(.+)$/u.exec(id);
  if (!match) return;
  return {
    ticketId: Number(match[1]),
    n: Number(match[2]),
    label: match[3]!,
  };
}

/**
 * One button per option of each open question with options: the first marked
 * as the proposal. Labels name the question when several have buttons.
 */
export function questionButtons(
  locale: Config['locale'],
  questions: readonly TicketQuestion[],
) {
  const m = messages[locale];
  const choosable = questions.filter(
    ({ options, status }) => status === 'open' && options,
  );
  const named = choosable.length > 1;
  return choosable.flatMap(({ n, options, ticketId }) =>
    options!.map(({ label, short }, index) => ({
      id: optionCallbackId(ticketId, n, label),
      label:
        (named ? `Q${n} ` : '') + m.optionButton(label, short, index === 0),
    })),
  );
}

export function ticketMessages(locale: Config['locale']) {
  const m = messages[locale];
  return {
    ...m,
    event: (event: TicketEvent) => renderEvent(m, event.ticketId, event),
  };
}
