import type { createSdkMcpServer } from '@anthropic-ai/claude-agent-sdk';
import type { AgentTool, JSONSchema, ToolResult } from '@tsugimori/plugin-sdk';

import {
  splitToolResult,
  ToolFailure,
  toolResultText,
  toolWireName,
} from '@tsugimori/plugin-sdk';

/** Loads full definitions of deferred tools as a tool result. */
export const toolLoadName = 'tool.load';
/** Calls a deferred tool by its name. */
export const toolCallName = 'tool.call';

const serverName = 'tsugimori';

export function gatewayToolName(name: string) {
  return `mcp__${serverName}__${toolWireName(name)}`;
}

/**
 * Serves gateway tools to Claude over an in-process MCP server. Tools with a
 * `deferred` summary are left out of the tool list: their names and summaries
 * go in the server instructions, and the model reads a full definition with
 * tool.load and runs the tool with tool.call. The tool list and instructions
 * stay the same for the whole session, so the prompt prefix stays cacheable.
 */
export function gatewayTools(
  createServer: typeof createSdkMcpServer,
  tools: readonly AgentTool[],
  supportsImages: () => boolean,
) {
  const byWire = new Map(tools.map((tool) => [toolWireName(tool.name), tool]));
  if (byWire.size !== tools.length)
    throw new Error('Conflicting Claude tool names');
  const deferred = new Map(
    tools.filter((tool) => tool.deferred).map((tool) => [tool.name, tool]),
  );
  const loaders = deferred.size ? loaderTools([...deferred.keys()]) : [];
  for (const { name } of loaders)
    if (byWire.has(toolWireName(name)))
      throw new Error('Conflicting Claude tool names');
  const timeoutMs = Math.max(0, ...tools.map((tool) => tool.timeoutMs ?? 0));
  const instructions = deferred.size
    ? deferredToolInstructions([...deferred.values()])
    : undefined;
  const config = createServer({
    name: serverName,
    tools: [],
    ...(instructions && { instructions }),
    ...(timeoutMs > 0 && { timeout: timeoutMs + 5_000 }),
  });
  // The SDK owns the MCP handshake. Forward JSON Schema directly for Tsugimori tools.
  const instance = config.instance;
  instance.server.registerCapabilities({ tools: {} });
  const listed = {
    tools: [...tools.filter((tool) => !tool.deferred), ...loaders].map(
      (tool) => ({
        name: toolWireName(tool.name),
        description: tool.description,
        inputSchema: tool.schema,
      }),
    ),
  };
  const run = (tool: AgentTool, args: unknown, callId: string) =>
    tool.run(args, undefined, callId);
  const call = async (
    name: string,
    args: unknown,
    callId: string,
  ): Promise<ToolResult> => {
    if (name === toolWireName(toolLoadName) && deferred.size)
      return loadDefinitions(deferred, args);
    if (name === toolWireName(toolCallName) && deferred.size) {
      const { name: target, arguments: targetArgs } = fields(args);
      const tool = typeof target === 'string' && deferred.get(target);
      if (!tool)
        throw new ToolFailure(
          `Unknown deferred tool. Use one of: ${[...deferred.keys()].join(', ')}`,
        );
      return run(tool, targetArgs ?? {}, callId);
    }
    const tool = byWire.get(name);
    if (!tool || tool.deferred) throw new Error('Tool is unavailable');
    return run(tool, args, callId);
  };
  const connect = instance.connect.bind(instance);
  instance.connect = async (transport) => {
    await connect(transport);
    const onmessage = transport.onmessage;
    transport.onmessage = (message, extra) => {
      if (
        !('id' in message) ||
        !('method' in message) ||
        (message.method !== 'tools/list' && message.method !== 'tools/call')
      ) {
        onmessage?.(message, extra);
        return;
      }
      const wire = async () => {
        if (message.method === 'tools/list') return listed;
        const params = message.params;
        try {
          if (typeof params?.name !== 'string')
            throw new Error('Tool is unavailable');
          const { result, images } = splitToolResult(
            await call(params.name, params.arguments ?? {}, String(message.id)),
          );
          const omitImages = images.length > 0 && !supportsImages();
          return {
            content: [
              { type: 'text', text: toolResultText(result, omitImages) },
              ...(omitImages
                ? []
                : images.map(({ data, mime }) => ({
                    type: 'image',
                    data,
                    mimeType: mime,
                  }))),
            ],
          };
        } catch (error) {
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text:
                  error instanceof ToolFailure
                    ? error.message
                    : 'The framework rejected or could not complete this tool call.',
              },
            ],
          };
        }
      };
      void wire()
        .then((result) =>
          transport.send({ jsonrpc: '2.0', id: message.id, result }),
        )
        .catch((error: unknown) =>
          transport.onerror?.(
            error instanceof Error ? error : new Error('Tool response failed'),
          ),
        );
    };
  };
  return {
    mcpServers: { [serverName]: config },
    /** Every tool name the model can call on this server. */
    names: [...listed.tools].map(({ name }) => `mcp__${serverName}__${name}`),
  };
}

function fields(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function loadDefinitions(
  deferred: ReadonlyMap<string, AgentTool>,
  args: unknown,
): ToolResult {
  const { names } = fields(args);
  const requested = Array.isArray(names) ? names : [];
  const unknown = requested.filter(
    (name) => typeof name !== 'string' || !deferred.has(name),
  );
  if (!requested.length || unknown.length)
    throw new ToolFailure(
      `Unknown deferred tool. Use one of: ${[...deferred.keys()].join(', ')}`,
    );
  return {
    tools: [...new Set(requested as string[])].map((name) => {
      const tool = deferred.get(name)!;
      return {
        name,
        description: tool.description,
        inputSchema: tool.schema,
      };
    }),
    next: `Call each tool with ${gatewayToolName(toolCallName)}, passing its name and arguments that follow inputSchema.`,
  };
}

function loaderTools(
  names: string[],
): Pick<AgentTool, 'description' | 'name' | 'schema'>[] {
  const name: JSONSchema = { type: 'string', enum: names };
  return [
    {
      name: toolLoadName,
      description:
        'Load the full definitions of deferred tools listed in the tsugimori server instructions. Load every tool the request needs in one call. A definition you loaded stays valid for the rest of the conversation, so load a tool again only when its definition is no longer in the conversation.',
      schema: {
        type: 'object',
        properties: {
          names: { type: 'array', items: name, minItems: 1, uniqueItems: true },
        },
        required: ['names'],
        additionalProperties: false,
      },
    },
    {
      name: toolCallName,
      description: `Call a deferred tool by name. Pass arguments that follow the inputSchema from ${gatewayToolName(toolLoadName)}. The tool runs with the same permissions, approvals and checks as any other tool, and a call with invalid arguments returns what to fix.`,
      schema: {
        type: 'object',
        properties: {
          name,
          arguments: { type: 'object' },
        },
        required: ['name', 'arguments'],
        additionalProperties: false,
      },
    },
  ];
}

/** Deferred tools are listed by name and summary so the model knows they exist. */
function deferredToolInstructions(tools: readonly AgentTool[]) {
  return [
    `Deferred tools: only their names and summaries are listed here. When a request needs one, whether it is asked for directly or indirectly, load its definition with ${gatewayToolName(toolLoadName)} and then run it with ${gatewayToolName(toolCallName)}. Do not guess arguments without the definition.`,
    ...tools.map((tool) => `- ${tool.name}: ${tool.deferred?.summary ?? ''}`),
  ].join('\n');
}
