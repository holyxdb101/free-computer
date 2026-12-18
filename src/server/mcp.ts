import { McpServer, createMcpHandler } from '@modelcontextprotocol/server';
import type { ToolRegistry } from './tools';
import { APP_VERSION } from './config';

type McpContent =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string };

export function createMcpServer(registry: ToolRegistry): McpServer {
  const server = new McpServer(
    {
      name: 'free-computer',
      version: APP_VERSION,
    },
    {
      instructions:
        'Free Computer is a private virtual computer with a live Chromium browser (tabs, clicks, typing, screenshots, console logs, network requests), Gmail, a coding workspace with files and a terminal, and free image generation. Start with computer_status or browser_observe to see the current state. Use browser_screenshot or browser_observe(includeScreenshot=true) to see pages. Browser actions return fresh snapshots. HTML preview links from sandbox_preview are valid for 7 days. Long-running servers do not stay alive in terminal_run; use sandbox_preview for web pages.',
    },
  );

  for (const tool of registry.list()) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.schema as any,
        ...(tool.annotations ? { annotations: tool.annotations } : {}),
      },
      async (args: any) => {
        const result = await registry.execute(tool.name, args);
        const content: McpContent[] = [];
        for (const image of result.images ?? []) {
          content.push({ type: 'image', data: image.data, mimeType: image.mime });
        }
        content.push({ type: 'text', text: result.text });
        return {
          content,
          isError: Boolean(result.isError),
        };
      },
    );
  }

  return server;
}

export function createHttpMcpHandler(registry: ToolRegistry) {
  return createMcpHandler(() => createMcpServer(registry), { responseMode: 'json' });
}
