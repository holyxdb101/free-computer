import crypto from 'node:crypto';
import * as z from 'zod/v4';
import { Client, SSEClientTransport } from '@modelcontextprotocol/client';
import {
  ACCESS_KEY,
  APP_VERSION,
  getConfig,
  getMemoryConfig,
  hasMemoryToken,
  updateMemoryConfig,
  updateMemoryOAuth,
  type MemoryOAuth,
} from './config';
import type { ToolDef } from './tools';
import type { ToolImage } from '../shared/types';

/**
 * mcp.gd cloud memory: the user's persistent file memory (https://mcp.gd/mcp/sse).
 *
 * Two ways to connect:
 *  - Browser sign-in (OAuth 2.0 + PKCE, recommended): click "Sign in with mcp.gd"
 *    in Settings → Memory. mcp.gd opens, the user signs in and approves access, and
 *    the app stores the access + refresh tokens in config.json (synced by cloud backup).
 *  - API token (for servers, CI, or headless use): save a token from mcp.gd →
 *    Dashboard → API Tokens, or set MCP_GD_TOKEN in the environment.
 *
 * When connected, the account's memory tools are exposed to the agent as mcp_<tool>.
 * Without a connection everything else still works; the built-in memory is always on.
 */

export interface McpGdToolInfo {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpGdStatus {
  url: string;
  hasToken: boolean;
  hasOAuth: boolean;
  authMode: 'oauth' | 'token' | 'none';
  connected: boolean;
  toolCount: number;
  tools: string[];
  error: string | null;
  lastSyncAt: string | null;
}

const TOOL_PREFIX = 'mcp_';
const REQUEST_TIMEOUT_MS = 20_000;
const OAUTH_SCOPE = 'read write';
const OAUTH_STATE_TTL_MS = 15 * 60_000;

let client: Client | null = null;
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
    return 'mcp.gd rejected the sign-in or token. Open Settings → Memory and click Sign in with mcp.gd again (or save a new API token).';
  }
  if (/missing_token/i.test(text)) return 'mcp.gd is not signed in. Open Settings → Memory and click Sign in with mcp.gd.';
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

// ---------------------------------------------------------------- OAuth sign-in

// OAuth endpoints live on the same host as the MCP server (https://mcp.gd by default).
function oauthEndpoint(path: string): string {
  try {
    const url = new URL(getMemoryConfig().mcpGdUrl);
    if (url.protocol === 'https:' || url.protocol === 'http:') return `${url.origin}${path}`;
  } catch {
    // Fall through to the public mcp.gd service.
  }
  return `https://mcp.gd${path}`;
}

// The OAuth "state" carries the PKCE verifier across the mcp.gd redirect. It is
// encrypted and authenticated with a key derived from the app access key, so the
// callback works on any backend instance without server-side session storage.
function stateKey(): Buffer {
  return crypto.createHash('sha256').update(`free-computer:mcp-gd-state:${ACCESS_KEY}`).digest();
}

function encodeState(payload: { v: string; r: string; t: number }): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', stateKey(), iv);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64url');
}

function decodeState(state: string): { v: string; r: string; t: number } | null {
  try {
    const raw = Buffer.from(state, 'base64url');
    if (raw.length < 32) return null;
    const decipher = crypto.createDecipheriv('aes-256-gcm', stateKey(), raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    const text = Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
    const data = JSON.parse(text);
    if (!data || typeof data.v !== 'string' || typeof data.r !== 'string' || typeof data.t !== 'number') return null;
    if (Date.now() - data.t > OAUTH_STATE_TTL_MS) return null;
    return data;
  } catch {
    return null;
  }
}

async function registerOAuthClient(redirectUri: string): Promise<MemoryOAuth> {
  let res: Response;
  try {
    res = await fetch(oauthEndpoint('/oauth/register'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        client_name: 'Free Computer',
        redirect_uris: [redirectUri],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'client_secret_post',
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new Error('Could not reach mcp.gd to start sign-in. Check the server connection and try again.');
  }
  const text = await res.text();
  if (!res.ok) throw new Error(`mcp.gd sign-in could not register this app (HTTP ${res.status}).`);
  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('mcp.gd sign-in returned an invalid response.');
  }
  if (!data?.client_id) throw new Error('mcp.gd sign-in did not return a client id.');
  return updateMemoryOAuth({
    clientId: String(data.client_id),
    clientSecret: typeof data.client_secret === 'string' ? data.client_secret : '',
    redirectUri,
  });
}

async function postOAuthToken(form: Record<string, string>): Promise<any> {
  let res: Response;
  try {
    res = await fetch(oauthEndpoint('/oauth/token'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams(form).toString(),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new Error('Could not reach mcp.gd to finish sign-in.');
  }
  const text = await res.text();
  let data: any = {};
  try {
    data = JSON.parse(text);
  } catch {
    // Non-JSON error page; fall through with the raw text below.
  }
  if (!res.ok) {
    const message = data?.error_description || data?.message || data?.error || text.slice(0, 160) || `HTTP ${res.status}`;
    const err = new Error(String(message));
    (err as any).oauthError = typeof data?.error === 'string' ? data.error : '';
    (err as any).oauthStatus = res.status;
    throw err;
  }
  return data;
}

async function saveTokenResponse(data: any): Promise<string> {
  const accessToken = typeof data?.access_token === 'string' ? data.access_token : '';
  if (!accessToken) throw new Error('mcp.gd did not return an access token.');
  const expiresIn = Number(data.expires_in) || 3600;
  const previous = getConfig().memory.oauth;
  updateMemoryOAuth({
    accessToken,
    refreshToken: typeof data.refresh_token === 'string' && data.refresh_token ? data.refresh_token : previous.refreshToken,
    expiresAt: Date.now() + Math.max(60, expiresIn) * 1000,
    scope: typeof data.scope === 'string' ? data.scope : previous.scope,
  });
  return accessToken;
}

async function refreshOAuthAccessToken(): Promise<string> {
  const oauth = getConfig().memory.oauth;
  if (!oauth.refreshToken || !oauth.clientId) {
    throw new Error('Your mcp.gd sign-in has expired. Open Settings → Memory and click Sign in with mcp.gd again.');
  }
  try {
    const data = await postOAuthToken({
      grant_type: 'refresh_token',
      refresh_token: oauth.refreshToken,
      client_id: oauth.clientId,
      ...(oauth.clientSecret ? { client_secret: oauth.clientSecret } : {}),
    });
    return await saveTokenResponse(data);
  } catch (err: any) {
    const code = String(err?.oauthError || '');
    const message = String(err?.message || '');
    if (/invalid_grant|invalid_client|unauthorized/i.test(code) || /invalid|expired|revoked|denied/i.test(message)) {
      updateMemoryOAuth({ accessToken: '', refreshToken: '', expiresAt: 0 });
      throw new Error('Your mcp.gd sign-in has expired. Open Settings → Memory and click Sign in with mcp.gd again.');
    }
    throw err;
  }
}

/** The bearer token for the mcp.gd SSE connection: API token first, else OAuth access token. */
async function getAuthToken(): Promise<string> {
  const cfg = getMemoryConfig();
  if (cfg.mcpGdToken.trim()) return cfg.mcpGdToken.trim();
  const oauth = cfg.oauth;
  if (oauth.accessToken && Date.now() < oauth.expiresAt - 60_000) return oauth.accessToken;
  if (oauth.refreshToken) return refreshOAuthAccessToken();
  if (oauth.accessToken) return oauth.accessToken;
  throw new Error('mcp.gd is not connected. Open Settings → Memory and click Sign in with mcp.gd.');
}

function hasAnyAuth(): boolean {
  const cfg = getMemoryConfig();
  return Boolean(cfg.mcpGdToken.trim() || cfg.oauth.accessToken || cfg.oauth.refreshToken);
}

/** Step 1 of browser sign-in: register this app (once), create PKCE + state, return the mcp.gd URL. */
export async function startMemoryGdOAuth(redirectUri: string): Promise<{ authUrl: string; redirectUri: string }> {
  let parsed: URL;
  try {
    parsed = new URL(redirectUri);
  } catch {
    throw new Error('The sign-in redirect URL is not valid.');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('The sign-in redirect URL must start with http:// or https://.');
  }
  let oauth = getConfig().memory.oauth;
  if (!oauth.clientId || !oauth.clientSecret || oauth.redirectUri !== redirectUri) {
    oauth = await registerOAuthClient(redirectUri);
  }
  const verifier = crypto.randomBytes(48).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const state = encodeState({ v: verifier, r: redirectUri, t: Date.now() });
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: oauth.clientId,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state,
    scope: OAUTH_SCOPE,
  });
  return { authUrl: `${oauthEndpoint('/oauth/authorize')}?${params.toString()}`, redirectUri };
}

/** Step 2 of browser sign-in: exchange the code for tokens, then connect and list tools. */
export async function completeMemoryGdOAuth(code: string, state: string): Promise<McpGdStatus> {
  const decoded = decodeState(state);
  if (!decoded) {
    throw new Error('This mcp.gd sign-in link is invalid or expired. Go back to Settings → Memory and click Sign in with mcp.gd again.');
  }
  if (!code) throw new Error('mcp.gd did not send an authorization code. Go back and try again.');
  const oauth = getConfig().memory.oauth;
  if (!oauth.clientId || oauth.redirectUri !== decoded.r) {
    throw new Error('The mcp.gd sign-in session was lost. Go back to Settings → Memory and click Sign in with mcp.gd again.');
  }
  let data: any;
  try {
    data = await postOAuthToken({
      grant_type: 'authorization_code',
      code,
      redirect_uri: decoded.r,
      client_id: oauth.clientId,
      ...(oauth.clientSecret ? { client_secret: oauth.clientSecret } : {}),
      code_verifier: decoded.v,
    });
  } catch (err) {
    throw new Error(`mcp.gd sign-in failed: ${(err as Error).message || 'unknown error'}`);
  }
  // Browser sign-in takes over from any old API token.
  if (getConfig().memory.mcpGdToken) updateMemoryConfig({ mcpGdToken: '' });
  await saveTokenResponse(data);
  await disconnectClient();
  connected = false;
  tools = [];
  lastError = null;
  return refreshMemoryGdTools();
}

// ---------------------------------------------------------------- Connection

async function disconnectClient(): Promise<void> {
  const old = client;
  client = null;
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
  const { mcpGdUrl } = getMemoryConfig();
  if (!hasAnyAuth()) {
    throw new Error('mcp.gd is not connected. Open Settings → Memory and click Sign in with mcp.gd.');
  }
  if (client && clientUrl === mcpGdUrl) {
    if (connected) return client;
  }
  if (connecting) {
    await connecting;
    if (client && clientUrl === mcpGdUrl) return client;
  }
  await disconnectClient();
  connecting = (async () => {
    const transport = new SSEClientTransport(new URL(mcpGdUrl), {
      authProvider: { token: async () => await getAuthToken() },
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
  if (!hasAnyAuth()) {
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
  const cfg = getMemoryConfig();
  const hasToken = Boolean(cfg.mcpGdToken.trim());
  const hasOAuth = Boolean(cfg.oauth.accessToken || cfg.oauth.refreshToken);
  return {
    url: cfg.mcpGdUrl,
    hasToken,
    hasOAuth,
    authMode: hasToken ? 'token' : hasOAuth ? 'oauth' : 'none',
    connected,
    toolCount: tools.length,
    tools: tools.map((tool) => tool.name),
    error: lastError,
    lastSyncAt,
  };
}

/** Save or clear the API token, then try to connect right away. Clearing also removes OAuth sign-in. */
export async function setMemoryGdToken(token: string | null): Promise<McpGdStatus> {
  const clean = token === null ? '' : String(token).trim().slice(0, 2000);
  updateMemoryConfig({ mcpGdToken: clean });
  if (clean) {
    // An API token replaces an older browser sign-in.
    updateMemoryOAuth({ accessToken: '', refreshToken: '', expiresAt: 0 });
  } else {
    updateMemoryOAuth({ accessToken: '', refreshToken: '', expiresAt: 0 });
  }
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
    const description = `mcp.gd cloud memory (${original}): ${(tool.description || "Store or fetch files in the user's mcp.gd account.").slice(0, 700)}`;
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
