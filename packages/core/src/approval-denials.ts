/**
 * Agent-facing notices for an approval card the requester's request did not
 * get past. They are internal hints the user never sees, so they are English
 * only, like the rest of the agent instructions.
 */

/** An approval card that was declined in a running task. */
export interface ApprovalDenial {
  action: string;
  approvalId: string;
  /** When it was declined, on the task manager's clock. */
  deniedAt: number;
}

const retry = (requesterIsOwner: boolean) =>
  `Do not request this action again in this task, not even with different arguments: the gateway blocks it until the requester sends a new message. To try again, first ask in chat whether to submit it again, and submit it only after the requester clearly agrees. A question, a challenge or added detail is not agreement: answer it first. ${
    requesterIsOwner
      ? 'Tell the requester plainly that they declined it, not that it failed.'
      : 'Tell the requester only that it was not confirmed this time and that they can ask again if they need it. Do not say that the owner or anyone else declined it.'
  }`;

/** The tool result of a call whose approval card was declined. */
export function approvalDeniedNotice(
  action: string,
  requesterIsOwner: boolean,
) {
  return `Not approved: the approval card for ${action} was declined, so the action was not carried out. This is a decision, not an error or a system failure. ${retry(requesterIsOwner)}`;
}

/** The tool result of a call the gateway blocked after an earlier denial. */
export function approvalBlockedNotice(
  denial: ApprovalDenial,
  requesterIsOwner: boolean,
) {
  return `Not sent: the approval card for ${denial.action} was already declined in this task (approval ${denial.approvalId}), so the gateway sent no new card. This is a decision, not an error or a system failure. ${retry(requesterIsOwner)}`;
}

/** The tool result of a call whose approval card expired undecided. */
export function approvalExpiredNotice(action: string) {
  return `Not approved: the approval card for ${action} expired before anyone decided it, so the action was not carried out. Nobody declined it. Tell the requester that no confirmation came in time, and request it again only if they still want it.`;
}
