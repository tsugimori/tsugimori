import type { TaskToolContext, ToolDefinition } from '@tsugimori/plugin-sdk';

import { ToolFailure } from '@tsugimori/plugin-sdk';

import type { BrowseTask } from './web-browse.ts';

import {
  CurrentBrowserTabUnavailable,
  webHandoffTimeoutMs,
} from './persistent-browser.ts';

const webHandoffToolName = 'web.handoff';

export function webHandoffTool({
  controlUrl,
  locale,
  notify,
  persistent,
  redact,
}: {
  controlUrl(): string | undefined;
  locale(): TaskToolContext['locale'];
  notify(text: string, signal: AbortSignal): Promise<void>;
  persistent: NonNullable<BrowseTask['persistent']>;
  redact(reason: string): string;
}): ToolDefinition | undefined {
  if (!controlUrl()) return;
  return {
    available: () =>
      Boolean(
        controlUrl() &&
        persistent.sites().length &&
        persistent.browser()?.hasTab(persistent.task),
      ),
    name: webHandoffToolName,
    webReader: true,
    details: { input: 'reason', result: 'omit' },
    timeoutMs: webHandoffTimeoutMs,
    description:
      'Ask the owner to take control of the current persistent browser tab for a step you cannot do, such as a CAPTCHA or a code you do not have, then wait until they hand it back.',
    schema: {
      type: 'object',
      properties: {
        reason: {
          type: 'string',
          description:
            'Why the owner is needed, 1–200 characters after trimming.',
        },
      },
      required: ['reason'],
      additionalProperties: false,
    },
    run(args, { signal }) {
      const url = controlUrl();
      if (!url) throw new ToolFailure('Browser owner handoff is unavailable');
      const reason = (args as { reason: string }).reason.trim();
      if (!reason || [...reason].length > 200)
        throw new ToolFailure('The reason must be 1–200 characters');
      const browser = persistent.browser();
      if (!persistent.sites().length || !browser?.hasTab(persistent.task))
        throw new CurrentBrowserTabUnavailable();
      const prefix =
        locale() === 'zh-TW'
          ? '需要你接手瀏覽器：'
          : 'I need you to take over the browser: ';
      return browser.handoff(persistent.task, signal, (active) =>
        notify(`${prefix}${redact(reason)}\n${url}`, active),
      );
    },
  };
}
