import * as z from 'zod/v4';
import { Client, SSEClientTransport } from '@modelcontextprotocol/client';
import { APP_VERSION, getMemoryConfig, hasMemoryToken, updateMemoryConfig } from './config';
import type { ToolDef } from './tools';
import type { ToolImage } from '../shared/types';

/**
 * mcp.gd cloud memory: the user's persistent file memory (https://mcp.gd/mcp/sse).
 * mcp.gd speaks MCP over SSE and needs an API token (Dashboard -> API Tokens).
 * When a token is saved (Settings -> Memory, or the MCP_GD_TOKEN env var), the
 * app connects, lists the account's memory tools and exposes them to the agent
 * as mcp_<tool> tools. Without a token everything else still works; the
 * built-in memory (src/server/memory.ts) is always available.
 */

export interface McpGdToolInfo {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpGdStatus {
  url: string;
  hasToken: boolean;
  connected: boolean;
  toolCount: number;
  tools: string[];
  error: string | null;
  lastSyncAt: string | null;
}

const TOOL_PREFIX = 'mcp_';
const REQUEST_TIMEOUT_MS = 20_000;

let client: Client | null = null;
let clientToken = '';
let clientUrl = '';
let connecting: Promise<void> | null = null;
let tools: McpGdToolInfo[] = [];
let connected = false;
let lastError: string | null = null;
let lastSyncAt: string | null = null;

function friendlyError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const text = raw.replace(/\s+/g, ' ').trim();
  if (/invalid_token|invalid token|401|unauthor/i.test(text)) {
    return 'mcp.gd rejected the token. Create a new API token on mcp.gd (Dashboard → API Tokens) and save it again.';
  }
  if (/missing_token/i.test(text)) return 'No mcp.gd token was sent. Save your mcp.gd API token.';
  if (/timeout|timed out|abort/i.test(text)) return 'mcp.gd did not answer in time. Check the connection and try again.';
  return text.slice(0, 220) || 'Could not reach mcp.gd.';
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`)), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function disconnectClient(): Promise<void> {
  const old = client;
  client = null;
  clientToken = '';
  clientUrl = '';
  if (old) {
    try {
      await old.close();
    } catch {
      // The connection is already gone.
    }
  }
}

async function ensureConnected(): Promise<Client> {
  const { mcpGdUrl, mcpGdToken } = getMemoryConfig();
  if (!mcpGdToken) {
    throw new Error('mcp.gd cloud memory is not connected. Add your mcp.gd API token in Settings → Memory (mcp.gd → Dashboard → API Tokens).');
  }
  if (client && connected && clientToken === mcpGdToken && clientUrl === mcpGdUrl) return client;
  if (connecting) {
    await connecting;
    if (client && clientToken === mcpGdToken && clientUrl === mcpGdUrl) return client;
  }
  await disconnectClient();
  connecting = (async () => {
    const transport = new SSEClientTransport(new URL(mcpGdUrl), {
      authProvider: { token: async () => mcpGdToken },
    });
    const next = new Client({ name: 'free-computer', version: APP_VERSION });
    try {
      await withTimeout(next.connect(transport), REQUEST_TIMEOUT_MS, 'mcp.gd connection');
    } catch (err) {
      try {
        await next.close();
      } catch {
        // Ignore close errors after a failed connect.
      }
      throw err;
    }
    client = next;
    clientToken = mcpGdToken;
    clientUrl = mcpGdUrl;
  })();
  try {
    await connecting;
  } catch (err) {
    lastError = friendlyError(err);
    connected = false;
    throw new Error(lastError);
  } finally {
    connecting = null;
  }
  if (!client) throw new Error(lastError || 'Could not connect to mcp.gd.');
  return client;
}

/** Connect (if needed) and refresh the tool list. Never throws; errors are saved for the status view. */
export async function refreshMemoryGdTools(): Promise<McpGdStatus> {
  const { mcpGdUrl, mcpGdToken } = getMemoryConfig();
  if (!mcpGdToken) {
    await disconnectClient();
    connected = false;
    tools = [];
    lastError = null;
    return getMemoryGdStatus();
  }
  try {
    const active = await ensureConnected();
    const listed = await withTimeout(active.listTools(), REQUEST_TIMEOUT_MS, 'mcp.gd tool list');
    const list: McpGdToolInfo[] = [];
    for (const tool of listed.tools ?? []) {
      if (!tool || typeof tool.name !== 'string' || !tool.name) continue;
      list.push({
        name: tool.name,
        description: typeof tool.description === 'string' ? tool.description : '',
        inputSchema:
          tool.inputSchema && typeof tool.inputSchema === 'object'
            ? (tool.inputSchema as Record<string, unknown>)
            : { type: 'object', properties: {} },
      });
    }
    tools = list;
    connected = true;
    lastError = null;
    lastSyncAt = new Date().toISOString();
  } catch (err) {
    connected = false;
    tools = [];
    lastError = friendlyError(err);
    await disconnectClient();
  }
  return getMemoryGdStatus();
}

export function getMemoryGdStatus(): McpGdStatus {
  const { mcpGdUrl, mcpGdToken } = getMemoryConfig();
  return {
    url: mcpGdUrl,
    hasToken: Boolean(mcpGdToken),
    connected,
    toolCount: tools.length,
    tools: tools.map((tool) => tool.name),
    error: lastError,
    lastSyncAt,
  };
}

/** Save or clear the token, then try to connect right away. */
export async function setMemoryGdToken(token: string | null): Promise<McpGdStatus> {
  const clean = token === null ? '' : String(token).trim().slice(0, 2000);
  updateMemoryConfig({ mcpGdToken: clean });
  await disconnectClient();
  connected = false;
  tools = [];
  lastError = null;
  if (!clean) return getMemoryGdStatus();
  return refreshMemoryGdTools();
}

function remoteToolName(name: string): string {
  const safe = name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 60 - TOOL_PREFIX.length);
  return `${TOOL_PREFIX}${safe}`;
}

async function callMemoryGdTool(name: string, args: Record<string, unknown>): Promise<{ text: string; images?: ToolImage[]; isError?: boolean }> {
  const active = await ensureConnected();
  const result: any = await withTimeout(active.callTool({ name, arguments: args }), 60_000, 'mcp.gd tool call');
  if (result && result.isError) {
    // A tool error came back from mcp.gd itself (for example "file not found").
    lastError = null;
  }
  const texts: string[] = [];
  const images: ToolImage[] = [];
  const content = Array.isArray(result?.content) ? result.content : [];
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    if (part.type === 'text' && typeof part.text === 'string') texts.push(part.text);
    else if (part.type === 'image' && typeof part.data === 'string' && typeof part.mimeType === 'string') {
      images.push({ data: part.data, mime: part.mimeType, label: 'mcp.gd memory file' });
    } else if (part.type === 'resource' && part.resource && typeof part.resource.text === 'string') {
      texts.push(part.resource.text);
    } else if (part.type === 'resource_link' && part.uri) {
      texts.push(`${part.name || 'resource'}: ${part.uri}`);
    }
  }
  if (result && typeof result.structuredContent === 'object' && result.structuredContent && !texts.length) {
    texts.push(JSON.stringify(result.structuredContent));
  }
  let text = texts.join('\n').trim() || '(mcp.gd returned no text)';
  if (text.length > 60_000) text = `${text.slice(0, 60_000)}\n... (truncated)`;
  const isError = Boolean(result?.isError);
  return { text: isError ? `mcp.gd returned an error: ${text}` : text, ...(images.length ? { images } : {}), ...(isError ? { isError: true } : {}) };
}

/** The connected mcp.gd tools as normal agent tools (named mcp_<tool>). */
export function buildRemoteMemoryTools(): ToolDef[] {
  if (!connected) return [];
  const used = new Set<string>();
  const defs: ToolDef[] = [];
  for (const tool of tools) {
    let name = remoteToolName(tool.name);
    while (used.has(name)) name = `${name.slice(0, 60)}_`;
    used.add(name);
    const original = tool.name;
    const description = `mcp.gd cloud memory (${original}): ${(tool.description || 'Store or fetch files in the user\'s mcp.gd account.').slice(0, 700)}`;
    const parameters = { ...tool.inputSchema };
    delete parameters.$schema;
    if (typeof parameters.type !== 'string') parameters.type = 'object';
    if (!parameters.properties) parameters.properties = {};
    defs.push({
      name,
      title: `mcp.gd: ${original}`,
      description,
      category: 'memory',
      schema: z.any(),
      parametersSchema: parameters,
      annotations: { openWorldHint: true },
      run: async (args: any) => {
        const input = args && typeof args === 'object' && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
        try {
          const result = await callMemoryGdTool(original, input);
          return { text: result.text, summary: `mcp.gd ${original}`, ...(result.images?.length ? { images: result.images } : {}), ...(result.isError ? { isError: true } : {}) };
        } catch (err) {
          lastError = friendlyError(err);
          connected = false;
          tools = [];
          await disconnectClient();
          throw new Error(lastError);
        }
      },
    });
  }
  return defs;
}

/** Prompt note about the connected mcp.gd memory, or '' when it is not connected. */
export function mcpGdPromptBlock(): string {
  if (!connected || !tools.length) return '';
  const names = tools.map((tool) => remoteToolName(tool.name)).slice(0, 20).join(', ');
  return [
    'MCP.GD CLOUD MEMORY (connected)',
    `The user's mcp.gd account is connected at ${getMemoryConfig().mcpGdUrl}. Its tools are available to you: ${names}. Use them when the user asks to save or fetch memory files, documents, or larger notes in their mcp.gd account. For short everyday notes, memory_save is enough.`,
  ].join('\n');
}

export function disconnectMemoryGd(): Promise<void> {
  connected = false;
  return disconnectClient();
}

export { hasMemoryToken };
