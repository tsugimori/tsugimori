import type { Config } from '@tsugimori/config';
import type { ToolDefinition } from '@tsugimori/plugin-sdk';

import { ToolFailure } from '@tsugimori/plugin-sdk';

export const systemConfigureAction = 'system.configure';

interface SettingChange {
  delete?: true;
  path: string[];
  value?: unknown;
}

export interface SystemConfigureArgs {
  changes?: SettingChange[];
  clearChatOverrides?: true;
  summary: string;
}

const instanceSettings = {
  agents: [
    'compactAt',
    'enabled',
    'model',
    'serviceTier',
    'thinking',
    'version',
  ],
  platforms: ['richMessages'],
} as const;

const topSettings = [
  ['defaultAgent'],
  ['locale'],
  ['name'],
  ['timezone'],
  ['notifications', 'startup'],
  ['context', 'recentMessages'],
  ...[
    'enabled',
    'maxBatchChars',
    'maxMessageChars',
    'maxMessages',
    'minIntervalMinutes',
    'minMessages',
    'model',
    'thinking',
    'timeoutMs',
  ].map((key) => ['context', 'summary', key]),
  ['stickers', 'model'],
  ['scheduler', 'highCostModels'],
  ['scheduler', 'maxActivePerUser'],
  ['scheduler', 'minIntervalMinutes'],
  ['preview', 'maxTtlMinutes'],
  ['records', 'maxBytes'],
  ['update', 'checkMinutes'],
  // The Claude CLI the gateway and runners run: `latest` or a version.
  ['plugins', 'agent-claude-sdk', 'cliVersion'],
  // The whole block turns reply review on (an object) or off (delete).
  ['replyReview'],
  ...['agent', 'model', 'ticket', 'weeklyBudgetUsd'].map((key) => [
    'replyReview',
    key,
  ]),
].map((path) => path.join('.'));

/** Settings that change security, exposure, credentials or ownership stay with the owner's own edits. */
export function settingAllowed(path: readonly string[]) {
  const [section, id, key, ...rest] = path;
  if (section === 'agents' || section === 'platforms')
    return (
      Boolean(id) &&
      rest.length === 0 &&
      (instanceSettings[section] as readonly string[]).includes(key ?? '')
    );
  return topSettings.includes(path.join('.'));
}

function locate(config: Config, path: readonly string[]) {
  const [section, id] = path;
  if (section === 'agents' || section === 'platforms') {
    const entry = (config[section] as { id: string }[]).find(
      (item) => item.id === id,
    );
    if (!entry) throw new ToolFailure(`Unknown ${section} instance: ${id}`);
    return { parent: entry as Record<string, unknown>, key: path[2]! };
  }
  let parent = config as unknown as Record<string, unknown>;
  for (const key of path.slice(0, -1)) {
    parent[key] ??= {};
    parent = parent[key] as Record<string, unknown>;
  }
  return { parent, key: path.at(-1)! };
}

export function readSetting(config: Config, path: readonly string[]) {
  const [section, id] = path;
  if (section === 'agents' || section === 'platforms')
    return (
      (config[section] as Record<string, unknown>[]).find(
        (item) => item.id === id,
      ) as Record<string, unknown> | undefined
    )?.[path[2]!];
  let value: unknown = config;
  for (const key of path)
    value =
      value && typeof value === 'object'
        ? (value as Record<string, unknown>)[key]
        : undefined;
  return value;
}

export function checkChanges(args: SystemConfigureArgs) {
  const changes = args.changes ?? [];
  if (!changes.length && !args.clearChatOverrides)
    throw new ToolFailure('Request at least one change');
  const seen = new Set<string>();
  for (const change of changes) {
    const key = JSON.stringify(change.path);
    if (seen.has(key))
      throw new ToolFailure(`Duplicate setting: ${change.path.join('.')}`);
    seen.add(key);
    if (!settingAllowed(change.path))
      throw new ToolFailure(
        `Setting is not available to system.configure: ${change.path.join('.')}. Ask the owner to change it.`,
      );
    if ((change.delete === true) === 'value' in change)
      throw new ToolFailure(
        `Give either value or delete for ${change.path.join('.')}`,
      );
  }
  return changes;
}

export function applyChanges(config: Config, changes: SettingChange[]) {
  for (const change of changes) {
    const { parent, key } = locate(config, change.path);
    if (
      change.path[0] === 'agents' &&
      key === 'version' &&
      parent.kind === 'claude-sdk' &&
      !change.delete
    )
      throw new ToolFailure(
        'Claude agents take no version: set plugins.agent-claude-sdk.cliVersion to latest or an exact Claude CLI version',
      );
    if (change.delete) delete parent[key];
    else parent[key] = structuredClone(change.value);
  }
}

const show = (value: unknown) =>
  value === undefined ? '(unset)' : JSON.stringify(value);

export function describeChanges(config: Config, args: SystemConfigureArgs) {
  const lines = [args.summary];
  for (const change of args.changes ?? [])
    lines.push(
      `${change.path.join('.')}: ${show(readSetting(config, change.path))} → ${show(change.delete ? undefined : change.value)}`,
    );
  if (args.clearChatOverrides)
    lines.push(
      'Every chat: clear the provider, model, thinking and speed overrides',
    );
  return lines.join('\n');
}

export function systemConfigureTool(deps: {
  apply(args: SystemConfigureArgs, changes: SettingChange[]): Promise<unknown>;
  config(): Config;
  /** Throws when the configuration breaks the schema, before a card is sent. */
  validate(config: Config): void;
}): ToolDefinition {
  const string = { type: 'string', minLength: 1 } as const;
  return {
    name: systemConfigureAction,
    deferred: {
      summary:
        'Owner only. Change gateway settings such as default agent, model, locale, timezone, or scheduler (e.g. "switch the default model", "set the timezone to Taipei").',
    },
    description:
      'Change gateway settings in one owner-approved batch: defaultAgent, locale, name, timezone, notifications.startup, context.*, stickers.model, scheduler.*, preview.maxTtlMinutes, records.maxBytes, update.checkMinutes, replyReview (an object such as {"model":"…"} turns background reply review on; delete turns it off) and replyReview.{agent,model,ticket,weeklyBudgetUsd}, agents.<id>.{model,thinking,serviceTier,compactAt,enabled,version}, platforms.<id>.richMessages. Paths are arrays such as ["agents","claude-sdk","model"]. Use delete to restore a default; setting or deleting a replyReview key leaves reply review on. Values are checked against the configuration schema. clearChatOverrides resets every chat to the defaults. Security, ingress, credentials, owners, sandbox and web settings are owner-only and not available here.',
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['summary'],
      properties: {
        summary: string,
        changes: {
          type: 'array',
          maxItems: 30,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['path'],
            properties: {
              path: {
                type: 'array',
                minItems: 1,
                maxItems: 3,
                items: string,
              },
              value: {},
              delete: { type: 'boolean', const: true },
            },
          },
        },
        clearChatOverrides: { type: 'boolean', const: true },
      },
    },
    permission: {
      action: systemConfigureAction,
      describe: (args) => {
        const request = args as SystemConfigureArgs;
        const changes = checkChanges(request);
        const config = deps.config();
        if (changes.length) {
          const draft = structuredClone(config);
          applyChanges(draft, changes);
          try {
            deps.validate(draft);
          } catch (error) {
            throw new ToolFailure(
              error instanceof Error ? error.message : String(error),
            );
          }
        }
        return describeChanges(config, request);
      },
      resource: () => ({ type: 'global' }),
    },
    run: async (args, task) => {
      task.signal.throwIfAborted();
      const request = args as SystemConfigureArgs;
      return deps.apply(request, checkChanges(request));
    },
  };
}
