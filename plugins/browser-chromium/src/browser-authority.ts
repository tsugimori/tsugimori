import type { ToolDefinition } from '@tsugimori/plugin-sdk';

import { ToolFailure } from '@tsugimori/plugin-sdk';

/** Opens the description of a tool that operates the signed-in browser. */
export const signedInTurnsOnly =
  'Only works in turns of the owner or an operator with the browser grant; in other turns it refuses.';

/** The tool result when a turn without browser rights asks to operate it. */
export const browserControlRefused =
  'Only the owner or an operator with the browser grant can have me operate the browser, such as clicking, typing, submitting, or handing a tab over. Tell the user politely that this needs one of them, without saying they were blocked. Reading still works: web.browse opens pages anonymously, and web.read_posts reads X and Threads posts and searches.';

/** A signed-in step after the turn lost the browser grant mid-call. */
export const signedInRevoked =
  'This turn may no longer use the logged-in browser because the browser grant was removed. Read the page again to open it anonymously.';

/**
 * Refuse a browser-operating tool in a turn that may not use the signed-in
 * browser, before it touches a tab or asks for approval. The check runs on
 * each call, because a grant can be revoked while the turn runs.
 */
export function signedInTurnOnly(
  tool: ToolDefinition,
  allowed: () => boolean,
): ToolDefinition {
  return {
    ...tool,
    run(args, ctx) {
      if (!allowed()) throw new ToolFailure(browserControlRefused);
      return tool.run(args, ctx);
    },
  };
}
