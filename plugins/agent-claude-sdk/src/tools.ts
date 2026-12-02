import type {
  createSdkMcpServer,
  Options,
} from '@anthropic-ai/claude-agent-sdk';
import type { AgentTool } from '@tsugimori/plugin-sdk';

import {
  splitToolResult,
  ToolFailure,
  toolResultText,
  toolWireName,
  webHandoffTimeoutMs,
  webHandoffToolName,
} from '@tsugimori/plugin-sdk';

export function gatewayTools(
  createServer: typeof createSdkMcpServer,
  tools: readonly AgentTool[],
  supportsImages: () => boolean,
): Pick<Options, 'allowedTools' | 'mcpServers'> {
  const names = new Map(tools.map((tool) => [toolWireName(tool.name), tool]));
  if (names.size !== tools.length)
    throw new Error('Conflicting Claude tool names');
  const listChanged = tools.some(({ available }) => available);
  const config = createServer({
    name: 'tsugimori',
    tools: [],
    ...(tools.some(({ name }) => name === webHandoffToolName) && {
      timeout: webHandoffTimeoutMs + 5_000,
    }),
  });
  // The SDK owns the MCP handshake. Forward JSON Schema directly for Tsugimori tools.
  const instance = config.instance;
  instance.server.registerCapabilities({
    tools: listChanged ? { listChanged } : {},
  });
  const connect = instance.connect.bind(instance);
  instance.connect = async (transport) => {
    await connect(transport);
    const onmessage = transport.onmessage;
    const visibleTools = () =>
      [...names].filter(([, tool]) => tool.available?.() !== false);
    let lastTools = '';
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
        if (message.method === 'tools/list') {
          const visible = visibleTools();
          lastTools = visible.map(([name]) => name).join(' ');
          return {
            tools: visible.map(([name, tool]) => ({
              name,
              description: tool.description,
              inputSchema: tool.schema,
            })),
          };
        }
        const params = message.params;
        const tool =
          typeof params?.name === 'string' ? names.get(params.name) : undefined;
        try {
          if (!tool) throw new Error('Tool is unavailable');
          const { result, images } = splitToolResult(
            await tool.run(
              params?.arguments ?? {},
              undefined,
              String(message.id),
            ),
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
        .then(async (result) => {
          if (listChanged && message.method === 'tools/call') {
            const current = visibleTools()
              .map(([name]) => name)
              .join(' ');
            if (current !== lastTools) {
              lastTools = current;
              await instance.server.sendToolListChanged().catch(() => {});
            }
          }
          await transport.send({ jsonrpc: '2.0', id: message.id, result });
        })
        .catch((error: unknown) =>
          transport.onerror?.(
            error instanceof Error ? error : new Error('Tool response failed'),
          ),
        );
    };
  };
  return {
    mcpServers: { tsugimori: config },
    allowedTools: [...names.keys()].map((name) => `mcp__tsugimori__${name}`),
  };
}
