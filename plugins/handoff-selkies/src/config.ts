import type { JSONSchema } from '@tsugimori/plugin-sdk';

export const pluginName = 'handoff-selkies';
export const defaultDisplay = ':99';
export const loopback = '127.0.0.1';
const defaultControlPort = 6080;

export interface HandoffOptions {
  controlPort: number;
  display: string;
  exposure: 'always' | 'during-handoff';
  viewer?: { port: number };
  xvfb: boolean;
}

const port = { type: 'integer', minimum: 1, maximum: 65535 } as const;

export const configSchema: JSONSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    display: {
      type: 'string',
      pattern: '^:[0-9]+(?:\\.[0-9]+)?$',
      default: defaultDisplay,
    },
    xvfb: { type: 'boolean', default: true },
    controlPort: { ...port, default: defaultControlPort },
    exposure: { enum: ['always', 'during-handoff'], default: 'always' },
    viewer: {
      type: 'object',
      additionalProperties: false,
      required: ['port'],
      properties: { port },
    },
  },
};

export function handoffOptions(
  options: Readonly<Record<string, unknown>>,
): HandoffOptions {
  const {
    controlPort = defaultControlPort,
    exposure = 'always',
    display = defaultDisplay,
    viewer,
    xvfb = true,
  } = options as Partial<HandoffOptions>;
  return { controlPort, display, exposure, viewer, xvfb };
}

export function validateConfig(options: Record<string, unknown>) {
  const { controlPort, viewer } = handoffOptions(options);
  if (viewer?.port === controlPort)
    return '/viewer/port must differ from controlPort';
}
