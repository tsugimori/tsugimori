import type { InboundMessage, TriggerDecision } from '@tsugimori/plugin-sdk';
import type { TriggerMode } from '@tsugimori/storage';

type Decision = Pick<TriggerDecision, 'reason' | 'triggered'>;

export const triggerModes = ['always', 'mention', 'off'] as const;

/**
 * Whether the message is a forward in a group. Its text was written by
 * another author, so its tags, the bot's name and commands in it do not
 * address the bot. A forward in a DM is sent for the bot to read and still
 * counts.
 */
export function forwardedIntoGroup(
  message: Pick<InboundMessage, 'chatKind' | 'forwarded'>,
) {
  return message.forwarded === true && message.chatKind !== 'dm';
}

/** The message without a mention of the bot when it is a forward in a group. */
export function withoutForwardedMention<T extends InboundMessage>(
  message: T,
): T {
  return forwardedIntoGroup(message) && message.mentionsBot
    ? { ...message, mentionsBot: false }
    : message;
}

export function shouldTrigger(
  message: InboundMessage,
  owner: boolean,
  allowlisted: boolean,
  ownerReplyTriggers = false,
  mode: TriggerMode | boolean | null = null,
): Decision {
  if (mode === 'off' && message.chatKind !== 'dm')
    return { triggered: false, reason: 'off' };
  if (message.addressedToOther && !message.mentionsBot && !message.repliesToBot)
    return { triggered: false, reason: 'addressed-to-other' };
  if (owner && message.chatKind === 'dm')
    return { triggered: true, reason: 'dm-owner' };
  if (
    message.repliesToBot &&
    (allowlisted || (owner && (message.mentionsBot || ownerReplyTriggers)))
  )
    return { triggered: true, reason: 'reply-to-bot' };
  if (message.mentionsBot && (owner || allowlisted))
    return { triggered: true, reason: 'mention' };
  // Other bots still need a mention or reply, which keeps bot pairs from looping.
  if (
    (mode === 'always' || mode === true) &&
    message.chatKind !== 'dm' &&
    !message.botMessage &&
    (owner || allowlisted)
  )
    return { triggered: true, reason: 'always' };
  return {
    triggered: false,
    reason:
      message.mentionsBot || message.repliesToBot
        ? 'not-allowlisted'
        : forwardedIntoGroup(message)
          ? 'forwarded'
          : 'not-addressed',
  };
}

export function canTrigger(
  message: InboundMessage,
  owner: boolean,
  allowlisted: boolean,
  ownerReplyTriggers?: boolean,
  mode?: TriggerMode | boolean | null,
) {
  return shouldTrigger(message, owner, allowlisted, ownerReplyTriggers, mode)
    .triggered;
}
