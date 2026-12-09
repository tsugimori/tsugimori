/**
 * Production waits that tests shorten through the gateway's dependencies.
 * The gateway uses these values when a dependency is not given.
 */
export const gatewayTimingDefaults = Object.freeze({
  /** How long a turn waits for a non-sandbox approval before it goes on with the approval pending. */
  approvalWaitMs: 120_000,
  /** How often a delegated setup rechecks the operator's grant. */
  delegatedSetupCheckMs: 1_000,
  /** How long the gateway waits for an agent's model catalog. */
  modelCatalogTimeoutMs: 2_000,
  /** How long a turn waits for more edits of its source message before it reruns. */
  sourceEditDelayMs: 1_500,
});
