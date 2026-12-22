import type { DeliveryMode, JobStatus } from './index.ts';

/**
 * Data of the admin console's development pages (`/develop`): tickets with
 * their questions, decisions, artifacts, plans and runner jobs. Times are
 * epoch milliseconds; the console shows them in the workspace time zone.
 */

export type DevelopTicketStatus =
  'discussing' | 'todo' | 'in_progress' | 'done' | 'deferred' | 'dropped';

/** `answered`: the owner replied and the agent has not recorded the decision yet. */
export type DevelopQuestionStatus =
  'open' | 'answered' | 'accepted' | 'changed' | 'deferred';

/** Where to open a chat or one of its messages on its platform. */
export interface DevelopChat {
  adapterId: string;
  chatId: string;
  /** The platform kind, such as `telegram`. */
  platform: string;
  /** The platform's display name, such as `Telegram`; null when unknown. */
  platformName: string | null;
  title: string;
  /** A link that opens the chat on its platform, when the platform can make one. */
  url: string | null;
}

/** A merge or deploy recorded on a ticket. */
export interface DevelopDeliveryStage {
  at: number;
  sha: string;
}

/**
 * A ticket's delivery: `merged` without `deployed` is not deployed yet, a
 * `deployed` ticket that is not done waits for verification, and a done
 * ticket with `deployed` is verified.
 */
export interface DevelopDelivery {
  deployed: DevelopDeliveryStage | null;
  merged: DevelopDeliveryStage | null;
}

export interface DevelopPullRequest {
  /** The number parsed from the URL, when it has one. */
  number: number | null;
  url: string;
}

export interface DevelopTicketSummary {
  /** The chat the ticket is discussed in: its home chat, else its origin chat. */
  chat: DevelopChat | null;
  childIds: number[];
  createdAt: number;
  delivery: DevelopDelivery;
  id: number;
  jobCounts: {
    /** Active jobs: queued, running, or waiting for input or quota. */
    active: number;
    failed: number;
    /** Jobs waiting for the owner's answer. */
    waiting: number;
  };
  kind: 'dev' | 'ops';
  /** The ticket this one was merged into; a merged ticket is dropped. */
  mergedInto: number | null;
  /** Open questions waiting for the owner. */
  openQuestions: number;
  parentId: number | null;
  /** The latest pull or merge request a job of the ticket opened. */
  pr: DevelopPullRequest | null;
  project: string | null;
  /** IDs of the runners the ticket's jobs ran on. */
  runners: string[];
  status: DevelopTicketStatus;
  title: string;
  updatedAt: number;
}

export interface DevelopQuestionOption {
  /** Such as `a`. */
  label: string;
  /** The button text. */
  short: string;
  /** The full option. */
  text: string;
}

export interface DevelopQuestion {
  answer: string | null;
  category: string | null;
  checked: string | null;
  closedAt: number | null;
  createdAt: number;
  /** Such as `#60-Q2`. */
  id: string;
  /** Opens the questions message on its platform; else the ticket chat; null when neither has a link. */
  link: string | null;
  n: number;
  /** The options to choose from, first the proposal; null for a question without options. */
  options: DevelopQuestionOption[] | null;
  /** The platform the questions message is on, for "Open {platform}". */
  platformName: string | null;
  proposal: string | null;
  status: DevelopQuestionStatus;
  text: string;
  ticketId: number;
  ticketTitle: string;
}

export interface DevelopJobQuestion {
  askedAt: number;
  /** Opens the escalated question message on its platform, when there is one. */
  link: string | null;
  options: string[];
  platformName: string | null;
  /** The lead's proposal when it escalated the question (`job.escalate`); null otherwise. */
  proposal: string | null;
  text: string;
}

export interface DevelopJob {
  activeMs: number;
  branch: string | null;
  /** How the lead delivered the work, as it reported. */
  delivery: {
    compareUrl: string | null;
    error: string | null;
    mode: DeliveryMode;
    ref: string | null;
    sha: string | null;
    url: string | null;
  } | null;
  /** How the job delivers its work, as requested, else as the lead reported; null for a query. */
  deliveryMode: DeliveryMode | null;
  endedAt: number | null;
  /** The error of a failed job, short. */
  error: string | null;
  headSha: string | null;
  id: string;
  label: string;
  /** The latest progress line the runner reported and when; null when none was reported. */
  lastProgress: { at: number; text: string } | null;
  /** The open question while the job waits for input. */
  question: DevelopJobQuestion | null;
  /** While the job waits for quota: when the runner said the quota resets; null when unknown. */
  quotaResetAt: number | null;
  /** When the job first started running; null while it never ran. */
  ranAt: number | null;
  runnerId: string | null;
  /** While the job is queued because its runner is full: the slots in use and the limit. */
  slots: { max: number; used: number } | null;
  /** When the job was created; it is queued from then until it runs. */
  startedAt: number;
  /**
   * Why the job is queued or paused, such as `runner_busy`, or why it
   * ended: `user` for a cancel, `runner_offline` or `missing_on_runner` for
   * an interruption, `timeout`.
   */
  stateReason: string | null;
  status: JobStatus;
  ticketId: number | null;
  ticketTitle: string | null;
  /** The limit on the job's active time. */
  timeoutMs: number;
}

/** A job with its progress and report, for the ticket page. */
export interface DevelopJobDetail extends DevelopJob {
  /** Each progress line the runner reported, oldest first. */
  progress: { at: number; text: string }[];
  /** The full report (Markdown) once the job ended; null while it runs. */
  report: string | null;
}

/** One question a job asked and its answer, for the job page. */
export interface DevelopJobExchange {
  answer: {
    at: number;
    /** `owner`, `lead` (the chat's agent) or a platform user ID. */
    by: string;
    /**
     * Whether the answer took the proposal (`accepted`) or not (`changed`);
     * null when the question had no proposal.
     */
    proposal: 'accepted' | 'changed' | null;
    text: string;
  } | null;
  askedAt: number;
  options: string[];
  proposal: string | null;
  text: string;
}

/** A job in the job list, with its latest progress lines. */
export interface DevelopJobListItem extends DevelopJob {
  /** The ticket's project; null without a ticket or project. */
  project: string | null;
  /** The last three progress lines, oldest first. */
  recentProgress: { at: number; text: string }[];
}

/** Time ranges of the job list, by creation time; active jobs always show. */
export const developJobRanges = ['1d', '7d', '30d', 'all'] as const;
export type DevelopJobRange = (typeof developJobRanges)[number];

export interface DevelopJobFilter {
  project?: string;
  /** A substring of the job's name, ignoring case. */
  q?: string;
  range: DevelopJobRange;
  runner?: string;
  /** A job status, or `failures` for failed, timed out and interrupted. */
  status?: JobStatus | 'failures';
  /** A ticket ID, or `none` for jobs without a ticket. */
  ticket?: number | 'none';
}

/** The job list page (`GET /api/jobs`). */
export interface DevelopJobList {
  /** Jobs that match the filter: waiting for an answer first, then recent failures, then active jobs, then newest first. */
  jobs: DevelopJobListItem[];
  /** Filter choices over the jobs in the range. */
  options: {
    projects: string[];
    runners: string[];
    tickets: { count: number; id: number; title: string }[];
    unticketed: number;
  };
  /** Counts over every job regardless of the filter. */
  summary: {
    /** Failed, timed out or interrupted in the last 24 hours. */
    failed: number;
    queued: number;
    running: number;
    waitingInput: number;
    waitingQuota: number;
  };
  /** Jobs in the range before the other filters. */
  total: number;
}

/** One job with everything the job page shows (`GET /api/job`). */
export interface DevelopJobPage extends DevelopJobDetail {
  baseSha: string | null;
  commits: { sha: string; subject: string }[];
  /** Questions the job asked and their answers, oldest first. */
  exchanges: DevelopJobExchange[];
  files: { deletions: number; insertions: number; path: string }[];
  /** The pull or merge request the lead opened, or the page to open one. */
  pr: {
    compareUrl: string | null;
    number: number | null;
    url: string | null;
  } | null;
  /** Other jobs of the same ticket, newest first. */
  siblings: { id: string; label: string; status: JobStatus }[];
  /** Each status change, oldest first, with its reason. */
  states: {
    at: number;
    reason: { code: string; detail: string | null } | null;
    to: JobStatus;
  }[];
}

/** A runner's jobs for the runner page (`GET /api/runner-jobs`). */
export interface DevelopRunnerJobs {
  /** Running, waiting and queued jobs, oldest first. */
  live: DevelopJob[];
  /** The ten jobs that ended last, newest first. */
  recent: DevelopJob[];
  runnerId: string;
}

export interface DevelopRunner {
  /** Where jobs run; null when the runner never reported it. */
  backend: 'docker' | 'host' | 'podman' | null;
  /** The runner's Claude login; null when it never reported one. */
  claude: {
    /** The claude.ai account, when the runner could read it. */
    account: string | null;
    /** Why jobs do not run `cliTarget`, such as a failed image build. */
    cliError: string | null;
    /**
     * The Claude CLI version the gateway sent the runner to follow; null for
     * a `host` runner, which keeps the host's `claude`.
     */
    cliTarget: string | null;
    /** The Claude CLI version jobs run, as the runner reported it. */
    cliVersion: string | null;
    login: 'expired' | 'missing' | 'ok' | 'shared';
  } | null;
  connected: boolean;
  id: string;
  /** When the runner's agent login, its own or the shared one, ends; null when unknown. */
  loginExpiresAt: number | null;
  /** Slots of the last advertised capacity; null when the runner never reported one. */
  max: number | null;
  /** When the runner went offline, if it is offline since this gateway started. */
  offlineSince: number | null;
  revision: string | null;
  /** `gh` and `glab` where jobs run and whether each is logged in; null when never reported. */
  tools: { loggedIn: boolean; name: 'gh' | 'glab' }[] | null;
  used: number | null;
  /** Unfinished jobs of this runner waiting for quota. */
  waitingQuota: number;
}

export interface DevelopOverview {
  /** Projects and chats for the list filters. */
  chats: { adapterId: string; chatId: string; title: string }[];
  projects: string[];
  tickets: DevelopTicketSummary[];
  /** Runner jobs that belong to no ticket, newest first. */
  unticketedJobs: DevelopJob[];
}

/** The list page's side column, served apart so either half can fail alone. */
export interface DevelopActivity {
  /** Merged or deployed tickets whose delivery is not finished. */
  deliveries: (DevelopDelivery & {
    status: DevelopTicketStatus;
    ticketId: number;
    title: string;
  })[];
  /** Active jobs and jobs that failed recently, newest first. */
  jobs: DevelopJob[];
  /** Open questions waiting for the owner, oldest first. */
  questions: DevelopQuestion[];
  runners: DevelopRunner[];
}

export interface DevelopMessage {
  at: number;
  direction: 'inbound' | 'outbound';
  /** Sender name for display. */
  name: string;
  seq: number;
  /** `web` for a message sent from the console and the replies to it. */
  source: 'web' | 'platform';
  text: string;
}

export interface DevelopArtifact {
  body: string | null;
  createdAt: number;
  kind: string;
  title: string;
  version: number;
}

export interface DevelopDecision {
  at: number;
  autonomous: boolean;
  /** Review finding IDs it handles, such as `R12.1`. */
  handles: string[];
  id: number;
  /** The decision that overrode this one. */
  overriddenBy: { by: number; reason: string } | null;
  overrides: number | null;
  /** Question IDs it recorded. */
  questions: string[];
  text: string;
}

export interface DevelopReviewFinding {
  [key: string]: unknown;
  blocking: boolean;
  /** What handled it: a requirements version or a decision; null when open. */
  handledBy: string | null;
  id: string;
  problem: string;
}

export interface DevelopEvent {
  at: number;
  kind: string;
  seq: number;
  text: string;
}

export interface DevelopTicketDetail extends DevelopTicketSummary {
  artifacts: DevelopArtifact[];
  children: { id: number; status: DevelopTicketStatus; title: string }[];
  closedAt: number | null;
  decisions: DevelopDecision[];
  events: DevelopEvent[];
  jobs: DevelopJobDetail[];
  messages: DevelopMessage[];
  parent: { id: number; status: DevelopTicketStatus; title: string } | null;
  plan: { position: number; status: string; text: string }[];
  questions: DevelopQuestion[];
  reviews: DevelopReviewFinding[];
}

/** A ticket page whose ticket does not exist. */
export interface DevelopTicketMissing {
  /** The newest ticket's ID, if there is any ticket. */
  latestId: number | null;
}

export type DevelopTicketResult =
  { ticket: DevelopTicketDetail } | { missing: DevelopTicketMissing };

/** Reads for the development pages; owners and viewers both read them. */
export interface DevelopReader {
  activity(now: number): DevelopActivity;
  /** One runner job; undefined when it does not exist or is not a runner job. */
  job(id: string, now: number): DevelopJobPage | undefined;
  jobs(filter: DevelopJobFilter, now: number): DevelopJobList;
  overview(now: number): DevelopOverview;
  /** Each runner's jobs, and the gateway's revision (empty when unknown). */
  runnerJobs(now: number): { revision: string; runners: DevelopRunnerJobs[] };
  runners(): DevelopRunner[];
  ticket(id: number, now: number): DevelopTicketResult;
}

export type DevelopWriteResult =
  | { ok: true }
  | {
      /** Detail for the console, such as a runner error. */
      detail?: string;
      /** `notFound`, `notOpen` (already answered), `notWaiting`, `offline`, `unavailable`. */
      error: string;
      ok: false;
    };

/**
 * Writes from the development pages. The web server calls them only for the
 * owner. Each has the same effect as the owner doing it in the chat.
 */
export interface DevelopWriter {
  /**
   * Answers an open ticket question as if the owner replied to its questions
   * message: `accept` closes it as proposed, `change` records the text for the
   * agent, which logs the decision, and `option` picks the option with that
   * label: the first closes it as proposed, another as changed to that
   * option. The ticket's agent wakes as usual.
   */
  answerQuestion(input: {
    action: 'accept' | 'change' | 'option';
    n: number;
    /** The option's label, with `option`. */
    option?: string;
    text?: string;
    ticketId: number;
  }): Promise<DevelopWriteResult>;
  /** Answers a runner job's open question as the owner, like `job.reply`. */
  replyJob(input: { jobId: string; text: string }): Promise<DevelopWriteResult>;
  /**
   * Posts the owner's message in the ticket's work chat and starts an agent
   * turn whose replies stay in the work chat; nothing goes to a platform.
   */
  sendMessage(input: {
    text: string;
    ticketId: number;
  }): Promise<DevelopWriteResult>;
}
