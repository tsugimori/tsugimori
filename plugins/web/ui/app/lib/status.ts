import type {
  DevelopDelivery,
  DevelopTicketStatus,
  JobStatus,
} from '@tsugimori/plugin-sdk';

/** Color tones of the design: each status shows a tone plus text or an icon. */
export type Tone =
  'ok' | 'run' | 'warn' | 'bad' | 'wait' | 'neutral' | 'primary';

export const ticketStatusOrder: readonly DevelopTicketStatus[] = [
  'discussing',
  'in_progress',
  'todo',
  'done',
  'deferred',
  'dropped',
];

export function ticketTone(status: DevelopTicketStatus): Tone {
  switch (status) {
    case 'discussing':
      return 'wait';
    case 'in_progress':
      return 'run';
    case 'done':
      return 'ok';
    default:
      return 'neutral';
  }
}

export function jobTone(status: JobStatus): Tone {
  switch (status) {
    case 'running':
    case 'queued':
      return 'run';
    case 'waiting_input':
      return 'primary';
    case 'waiting_quota':
      return 'warn';
    case 'done':
      return 'ok';
    case 'failed':
    case 'timed_out':
    case 'interrupted':
      return 'bad';
    default:
      return 'neutral';
  }
}

/** States a job leaves only by ending. */
export const activeJobStatuses: readonly JobStatus[] = [
  'queued',
  'running',
  'waiting_input',
  'waiting_quota',
];

export type DeliveryState = 'none' | 'notDeployed' | 'unverified' | 'verified';

/**
 * Merged but not deployed is not deployed yet; deployed while the ticket is
 * not done waits for verification; deployed and done is verified.
 */
export function deliveryState(
  delivery: DevelopDelivery,
  status: DevelopTicketStatus,
): DeliveryState {
  if (delivery.deployed) return status === 'done' ? 'verified' : 'unverified';
  if (delivery.merged) return 'notDeployed';
  return 'none';
}

export function deliveryTone(state: DeliveryState): Tone {
  return state === 'verified' ? 'ok' : state === 'none' ? 'neutral' : 'warn';
}

/** A running job without progress for this long shows how long it has been quiet. */
export const staleProgressMs = 10 * 60_000;

/** Minutes since a running job's last reported progress, when that is stale. */
export function staleMinutes(
  job: { lastProgress: { at: number } | null; status: JobStatus },
  now: number,
) {
  if (job.status !== 'running' || !job.lastProgress) return;
  const quiet = now - job.lastProgress.at;
  return quiet >= staleProgressMs ? Math.floor(quiet / 60_000) : undefined;
}

export function shortSha(sha: string) {
  return sha.slice(0, 7);
}

export function shortJobId(id: string) {
  return id.slice(0, 8);
}
