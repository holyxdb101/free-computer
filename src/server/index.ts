import { applyLocalBrowserEnv } from './browser-env';
applyLocalBrowserEnv();

import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import { Server as SocketServer, type Socket } from 'socket.io';
import { toNodeHandler } from '@modelcontextprotocol/node';
import * as z from 'zod/v4';
import {
  ACCESS_KEY,
  APP_VERSION,
  OUTPUTS_DIR,
  ROOT_DIR,
  UPLOADS_DIR,
  clampNumber,
  getConfig,
  getEffectiveAi,
  getGmailCredentials,
  isAiConfigured,
  normalizeBaseUrl,
  relativeToRoot,
  safeEqual,
  toPublicAi,
  updateAiConfig,
  updateGmailCredentials,
} from './config';
import { BrowserManager, isSearchEngine, parseQuickOpenCommand } from './browser';
import { GmailService } from './gmail';
import { ToolRegistry } from './tools';
import { AgentAbortError, AgentConfigError, listModels, runAgent } from './ai';
import { flushCloudSync, getCloudSyncStatus, startCloudSync } from './cloud-sync';
import { createHttpMcpHandler } from './mcp';
import { deleteMemory, listMemories, memoryCount } from './memory';
import { buildRemoteMemoryTools, completeMemoryGdOAuth, disconnectMemoryGd, getMemoryGdStatus, refreshMemoryGdTools, setMemoryGdToken, startMemoryGdOAuth } from './mcp-gd';
import { startPeerKeepalive } from './keepalive';
import {
  createPreviewLink,
  deleteWorkspacePath,
  formatTerminalResult,
  listWorkspace,
  readWorkspaceRawFile,
  resolveWorkspacePath,
  runTerminalCommand,
  setSandboxPublicBaseUrl,
  verifyPreviewToken,
  writeWorkspaceFile,
} from './sandbox';
import type {
  ActivityEntry,
  ActivityKind,
  BrowserState,
  ChatHistoryItem,
  GmailStatusPublic,
  StatusResponse,
  ToolImage,
} from '../shared/types';

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.json({ limit: '4mb' }));

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});

let io: SocketServer | null = null;

// ---------------------------------------------------------------- Activity log
// Every tool call (chat, voice, or external MCP client) and browser event is
// recorded here so the user can watch what the virtual computer is doing.
const activityLog: ActivityEntry[] = [];
let activitySeq = 0;

function trimActivityArgs(name: string, args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (value === undefined || value === null) continue;
    if (typeof value === 'string') {
      if (name === 'browser_type' && key === 'text' && value.length > 24) {
        out[key] = `[${value.length} characters]`;
      } else if (['content', 'oldText', 'newText', 'body'].includes(key) && value.length > 120) {
        out[key] = `[${value.length} characters]`;
      } else {
        out[key] = value.length > 160 ? `${value.slice(0, 157)}...` : value;
      }
    } else if (typeof value === 'number' || typeof value === 'boolean') {
      out[key] = value;
    } else if (Array.isArray(value)) {
      out[key] = value.slice(0, 6).map((item) => {
        if (typeof item === 'string') return item.length > 80 ? `${item.slice(0, 77)}...` : item;
        if (typeof item === 'number' || typeof item === 'boolean') return item;
        return '[item]';
      });
    } else {
      out[key] = '[object]';
    }
  }
  return out;
}

function activityKindForTool(name: string): ActivityKind {
  if (name.startsWith('browser_')) return 'browser';
  if (name.startsWith('gmail_')) return 'gmail';
  if (name.startsWith('file_') || name.startsWith('terminal_') || name.startsWith('sandbox_')) return 'code';
  if (name === 'generate_image' || name === 'youtube_transcript') return 'creative';
  return 'system';
}

function pushActivity(entry: Omit<ActivityEntry, 'id' | 'ts'>): string {
  const full: ActivityEntry = {
    id: `act_${Date.now().toString(36)}_${(activitySeq += 1).toString(36)}`,
    ts: Date.now(),
    ...entry,
  };
  activityLog.push(full);
  if (activityLog.length > 250) activityLog.splice(0, activityLog.length - 250);
  io?.emit('activity:new', full);
  return full.id;
}

function updateActivity(id: string, patch: Partial<ActivityEntry>): void {
  const target = activityLog.find((entry) => entry.id === id);
  if (!target) {
    pushActivity({ kind: 'system', text: patch.text || 'Tool finished', ...patch });
    return;
  }
  Object.assign(target, patch);
  io?.emit('activity:new', { ...target });
}

// Sockets that currently show the live browser panel. Frames go only to them.
const watchers = new Set<Socket>();

const browser = new BrowserManager({
  onFrame: (frame) => {
    for (const client of watchers) client.emit('browser:frame', frame);
  },
  onState: (state) => io?.emit('browser:state', state),
  onEvent: (event) => {
    io?.emit('browser:event', event);
    pushActivity({
      kind: event.type === 'error' ? 'error' : 'browser',
      text: event.message.replace(/\s+/g, ' ').trim().slice(0, 300),
    });
  },
});
const gmail = new GmailService();
const registry = new ToolRegistry(
  { browser, gmail },
  {
    onToolStart: ({ name, args }) =>
      pushActivity({
        kind: activityKindForTool(name),
        text: `Running ${name}`,
        tool: name,
        args: trimActivityArgs(name, args),
        status: 'running',
      }),
    onToolEnd: ({ id, name, args, ok, summary, durationMs }) => {
      if (id) {
        updateActivity(id, { status: ok ? 'done' : 'error', text: summary, durationMs });
      } else {
        pushActivity({
          kind: ok ? activityKindForTool(name) : 'error',
          text: summary,
          tool: name,
          args: trimActivityArgs(name, args),
          status: ok ? 'done' : 'error',
          durationMs,
        });
      }
    },
  },
);
const mcpHandler = createHttpMcpHandler(registry);
const mcpNodeHandler = toNodeHandler(mcpHandler as any) as (req: any, res: any, parsedBody?: any) => unknown;

function cleanError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.replace(/\u001b\[[0-9;]*m/g, '').replace(/\s+/g, ' ').trim().slice(0, 1200) || 'Unknown error.';
}

function getBaseUrl(req: Request): string {
  const configured = process.env.PUBLIC_URL?.trim();
  if (configured) return configured.replace(/\/+$/, '');
  // The web UI sends its public origin, so preview links and OAuth redirects stay
  // reachable even when a reverse proxy rewrites Host to an internal address.
  const suppliedOrigin = String(req.headers['x-public-origin'] || '').trim().replace(/\/+$/, '');
  if (suppliedOrigin) {
    try {
      const parsed = new URL(suppliedOrigin);
      if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.origin === suppliedOrigin) {
        return parsed.origin;
      }
    } catch {
      // Ignore invalid values and fall back to request headers.
    }
  }
  // Same-origin browser calls know the public page URL, even when a reverse proxy
  // rewrites Host and X-Forwarded-Host to an internal address.
  if (String(req.headers['sec-fetch-site'] || '').toLowerCase() === 'same-origin') {
    for (const candidate of [req.headers.origin, req.headers.referer]) {
      try {
        const parsed = new URL(String(candidate || ''));
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.origin;
      } catch {
        // Try the next candidate.
      }
    }
  }
  // Otherwise use the public hostname a reverse proxy forwards when available.
  const forwardedHost = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
  const host = /^[a-z0-9.-]+(:\d+)?$/i.test(forwardedHost) ? forwardedHost : req.get('host');
  return `${req.protocol}://${host}`;
}

function getBearerToken(req: Request): string {
  const header = req.headers.authorization;
  if (typeof header === 'string' && header.toLowerCase().startsWith('bearer ')) {
    return header.slice(7).trim();
  }
  const apiKey = req.headers['x-api-key'];
  return typeof apiKey === 'string' ? apiKey.trim() : '';
}

function requireAuth(req: Request, res: Response, next: NextFunction): void {
  if (safeEqual(getBearerToken(req), ACCESS_KEY)) {
    next();
    return;
  }
  res.status(401).json({ error: 'Unauthorized. Enter your access key.' });
}

// ------------------------------------------------------------------- Auth API
const loginAttempts = new Map<string, { count: number; resetAt: number }>();

app.post('/api/auth/login', (req, res) => {
  const ip = req.ip || 'unknown';
  const now = Date.now();
  const record = loginAttempts.get(ip);
  if (record && record.resetAt > now && record.count >= 40) {
    res.status(429).json({ error: 'Too many attempts. Wait a few minutes and try again.' });
    return;
  }
  const key = typeof req.body?.key === 'string' ? req.body.key.trim() : '';
  if (key && safeEqual(key, ACCESS_KEY)) {
    loginAttempts.delete(ip);
    res.json({ ok: true });
    return;
  }
  if (!record || record.resetAt <= now) {
    loginAttempts.set(ip, { count: 1, resetAt: now + 5 * 60_000 });
  } else {
    record.count++;
  }
  res.status(401).json({ error: 'That access key is not correct.' });
});

app.get('/health', (_req, res) => {
  res.json({ ok: true, version: APP_VERSION });
});

// ------------------------------------------------------------------ Gmail API
async function gmailPublicStatus(req: Request): Promise<GmailStatusPublic> {
  const creds = getGmailCredentials();
  const account = await gmail.getAccount();
  return {
    connected: account.connected,
    ...(account.email ? { email: account.email } : {}),
    ...(account.method ? { method: account.method } : {}),
    ...(creds.clientId ? { clientId: creds.clientId } : {}),
    hasCredentials: Boolean(creds.clientId && creds.clientSecret),
    hasClientSecret: Boolean(creds.clientSecret),
    redirectUri: `${getBaseUrl(req)}/auth/google/callback`,
    ...(account.error ? { error: account.error } : {}),
  };
}

function oauthCallbackPage(success: boolean, message: string): string {
  const safeMessage = message.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch] || ch);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${success ? 'Gmail connected' : 'Gmail connection failed'} · Free Computer</title>
<style>
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #f3f0e8; color: #16211c; font-family: "Segoe UI", Arial, sans-serif; padding: 24px; box-sizing: border-box; }
  .card { background: #fffdf8; border: 1px solid #dcd7cb; border-radius: 20px; max-width: 440px; width: 100%; padding: 34px 32px; box-shadow: 0 24px 60px -30px rgba(20,32,28,.4); text-align: center; }
  .mark { width: 52px; height: 52px; border-radius: 16px; margin: 0 auto 18px; display: grid; place-items: center; background: ${success ? '#196b58' : '#f05a2a'}; color: white; font-size: 26px; font-weight: 700; }
  h1 { font-size: 24px; margin: 0 0 10px; letter-spacing: -.02em; }
  p { color: #5a665f; line-height: 1.55; margin: 0 0 22px; font-size: 15px; }
  a { color: #16211c; font-weight: 600; }
</style></head>
<body><div class="card"><div class="mark">${success ? '✓' : '!'}</div><h1>${success ? 'Gmail connected' : 'Could not connect Gmail'}</h1><p>${safeMessage}</p><a href="/">Back to Free Computer</a></div>
<script>
  try { if (window.opener) { window.opener.postMessage({ type: 'freecomputer:gmail', ok: ${success ? 'true' : 'false'} }, '*'); } } catch (e) {}
  ${success ? "setTimeout(function () { try { window.close(); } catch (e) {} }, 1600);" : ''}
</script></body></html>`;
}

const oauthStates = new Map<string, { redirectUri: string; createdAt: number }>();
function cleanupOAuthStates(): void {
  const cutoff = Date.now() - 15 * 60_000;
  for (const [state, info] of oauthStates) {
    if (info.createdAt < cutoff) oauthStates.delete(state);
  }
}

app.get('/auth/google/callback', async (req, res) => {
  cleanupOAuthStates();
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  const error = typeof req.query.error === 'string' ? req.query.error : '';
  const state = typeof req.query.state === 'string' ? req.query.state : '';
  const code = typeof req.query.code === 'string' ? req.query.code : '';
  if (error) {
    res.status(400).send(oauthCallbackPage(false, `Google sign-in was cancelled or denied (${error}). You can close this tab and try again.`));
    return;
  }
  const entry = state ? oauthStates.get(state) : undefined;
  if (!entry) {
    res.status(400).send(oauthCallbackPage(false, 'This sign-in link is invalid or expired. Close this tab, return to Settings → Gmail, and click Sign in with Google again.'));
    return;
  }
  oauthStates.delete(state);
  if (!code) {
    res.status(400).send(oauthCallbackPage(false, 'Google did not send an authorization code. Close this tab and try again.'));
    return;
  }
  try {
    const result = await gmail.completeAuth(code, entry.redirectUri);
    res.status(200).send(oauthCallbackPage(true, `Gmail is connected as ${result.email || 'your account'}. You can close this tab and return to Free Computer.`));
  } catch (err) {
    res.status(400).send(oauthCallbackPage(false, cleanError(err)));
  }
});

function mcpGdCallbackPage(success: boolean, message: string, redirectPath: string): string {
  const safeMessage = message.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch] || ch);
  const safeRedirect = JSON.stringify(redirectPath).replace(/</g, '\\u003c');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${success ? 'mcp.gd connected' : 'mcp.gd connection failed'} · Free Computer</title>
<style>
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #f3f0e8; color: #16211c; font-family: "Segoe UI", Arial, sans-serif; padding: 24px; box-sizing: border-box; }
  .card { background: #fffdf8; border: 1px solid #dcd7cb; border-radius: 20px; max-width: 440px; width: 100%; padding: 34px 32px; box-shadow: 0 24px 60px -30px rgba(20,32,28,.4); text-align: center; }
  .mark { width: 52px; height: 52px; border-radius: 16px; margin: 0 auto 18px; display: grid; place-items: center; background: ${success ? '#196b58' : '#f05a2a'}; color: white; font-size: 26px; font-weight: 700; }
  h1 { font-size: 24px; margin: 0 0 10px; letter-spacing: -.02em; }
  p { color: #5a665f; line-height: 1.55; margin: 0 0 22px; font-size: 15px; }
  a { color: #16211c; font-weight: 600; }
</style></head>
<body><div class="card"><div class="mark">${success ? '✓' : '!'}</div><h1>${success ? 'mcp.gd connected' : 'Could not connect mcp.gd'}</h1><p>${safeMessage}</p><a href="/">Back to Free Computer</a></div>
<script>
  setTimeout(function () { try { window.location.replace(${safeRedirect}); } catch (e) {} }, ${success ? 900 : 2800});
</script></body></html>`;
}

// mcp.gd browser sign-in callback (OAuth 2.0 + PKCE). The signed state proves the request
// came from this server, so no access key is needed on this browser redirect.
app.get('/auth/mcp-gd/callback', async (req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  const error = typeof req.query.error === 'string' ? req.query.error : '';
  const errorDescription = typeof req.query.error_description === 'string' ? req.query.error_description : '';
  const code = typeof req.query.code === 'string' ? req.query.code : '';
  const state = typeof req.query.state === 'string' ? req.query.state : '';
  if (error) {
    const message = errorDescription || `mcp.gd sign-in was cancelled or denied (${error}).`;
    res.status(400).send(mcpGdCallbackPage(false, message, `/?mcpGd=error&message=${encodeURIComponent(message)}`));
    return;
  }
  try {
    const status = await completeMemoryGdOAuth(code, state);
    await syncMemoryTools();
    await saveCloudNow();
    const detail = status.connected
      ? `${status.toolCount} memory tool${status.toolCount === 1 ? '' : 's'} added to the AI. Returning to Free Computer…`
      : status.error || 'Signed in, but mcp.gd did not send a tool list yet.';
    res.status(200).send(mcpGdCallbackPage(Boolean(status.connected), detail, '/?mcpGd=connected'));
  } catch (err) {
    const message = cleanError(err);
    res.status(400).send(mcpGdCallbackPage(false, message, `/?mcpGd=error&message=${encodeURIComponent(message)}`));
  }
});

// ------------------------------------------------------------------- App API
app.use('/api', (req, res, next) => {
  if (req.path === '/auth/login') {
    next();
    return;
  }
  setSandboxPublicBaseUrl(getBaseUrl(req));
  requireAuth(req, res, next);
});

app.get('/api/status', async (req, res) => {
  try {
    let workspace = { files: 0, folders: 0, bytes: 0, truncated: false };
    try {
      const listing = listWorkspace({ recursive: true, limit: 600 });
      for (const entry of listing.entries) {
        if (entry.type === 'directory') workspace.folders += 1;
        else {
          workspace.files += 1;
          workspace.bytes += entry.size;
        }
      }
      workspace.truncated = listing.truncated;
    } catch {
      // Status must still work if the workspace cannot be read.
    }
    const status: StatusResponse = {
      ai: toPublicAi(),
      gmail: await gmailPublicStatus(req),
      memory: { builtinCount: memoryCount(), mcpGd: getMemoryGdStatus() },
      toolCount: registry.list().length,
      toolCounts: registry.countByCategory(),
      toolNames: registry.list().map((tool) => tool.name),
      mcpUrl: `${getBaseUrl(req)}/mcp`,
      projectRoot: ROOT_DIR,
      version: APP_VERSION,
      workspace,
    };
    res.json(status);
  } catch (err) {
    res.status(500).json({ error: cleanError(err) });
  }
});

app.get('/api/sync/status', (_req, res) => {
  res.json(getCloudSyncStatus());
});

app.post('/api/sync/now', async (_req, res) => {
  const ok = await flushCloudSync();
  const status = getCloudSyncStatus();
  if (!status.enabled) {
    res.status(400).json({ error: 'Cloud backup is not turned on for this server (set SYNC_URL).', ...status });
    return;
  }
  if (!ok) {
    res.status(502).json({ error: `Cloud backup failed: ${status.lastError || 'unknown error'}`, ...status });
    return;
  }
  res.json({ ok: true, ...status });
});

// ---------------------------------------------------------------- Memory API
// Save recent changes (settings, tokens, files) to the cloud backup right away, so a
// restart or redeploy cannot lose a key that was just added.
async function saveCloudNow(): Promise<void> {
  await Promise.race([
    flushCloudSync().catch(() => false),
    new Promise((resolve) => setTimeout(resolve, 6000)),
  ]);
}

async function syncMemoryTools(): Promise<void> {
  await refreshMemoryGdTools();
  registry.setRemoteTools(buildRemoteMemoryTools());
}

// Start "Sign in with mcp.gd" (OAuth 2.0 + PKCE). Returns the mcp.gd sign-in URL.
app.post('/api/memory/mcp-gd/start', async (req, res) => {
  try {
    const redirectUri = `${getBaseUrl(req)}/auth/mcp-gd/callback`;
    const result = await startMemoryGdOAuth(redirectUri);
    // Back up the registered client right away, so the callback works even if
    // another backend handles it after a restart or failover.
    await saveCloudNow();
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: cleanError(err) });
  }
});

app.get('/api/memory', (_req, res) => {
  try {
    const memories = listMemories();
    res.json({ memories, count: memories.length, mcpGd: getMemoryGdStatus() });
  } catch (err) {
    res.status(500).json({ error: cleanError(err) });
  }
});

app.post('/api/memory/delete', (req, res) => {
  const id = typeof req.body?.id === 'string' ? req.body.id : '';
  if (!id) {
    res.status(400).json({ error: 'Missing memory id.' });
    return;
  }
  const deleted = deleteMemory(id);
  res.json({ ok: deleted, deleted, count: memoryCount(), memories: listMemories() });
});

app.put('/api/settings/memory', async (req, res) => {
  try {
    const body = req.body ?? {};
    if (body.clearToken === true) {
      await setMemoryGdToken(null);
    } else if (typeof body.token === 'string') {
      await setMemoryGdToken(body.token);
    }
    registry.setRemoteTools(buildRemoteMemoryTools());
    await saveCloudNow();
    res.json({ ok: true, mcpGd: getMemoryGdStatus(), toolCount: registry.list().length });
  } catch (err) {
    res.status(500).json({ error: cleanError(err) });
  }
});

const aiSettingsSchema = z.object({
  provider: z.enum(['free', 'openrouter', 'gemini', 'ollama', 'custom']),
  baseUrl: z.string().min(4).max(500),
  apiKey: z.string().max(1000).optional(),
  model: z.string().min(1).max(300),
  vision: z.boolean().optional(),
  maxSteps: z.number().int().min(1).max(100).optional(),
  temperature: z.number().min(0).max(1).optional(),
  clearApiKey: z.boolean().optional(),
});

app.put('/api/settings/ai', async (req, res) => {
  const parsed = aiSettingsSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ') });
    return;
  }
  const body = parsed.data;
  const baseUrl = normalizeBaseUrl(body.baseUrl);
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(baseUrl);
  } catch {
    res.status(400).json({ error: 'Base URL is not a valid URL.' });
    return;
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    res.status(400).json({ error: 'Base URL must start with http:// or https://.' });
    return;
  }
  const saved = getConfig().ai;
  const sameEndpoint = saved.provider === body.provider && normalizeBaseUrl(saved.baseUrl) === baseUrl;
  let apiKey = saved.apiKey;
  if (body.clearApiKey) apiKey = '';
  else if (typeof body.apiKey === 'string' && body.apiKey.trim()) apiKey = body.apiKey.trim();
  else if (!sameEndpoint) apiKey = '';

  // For Gemini, test the key with Google before saving so a wrong key fails fast
  // with a clear message. Network or rate-limit problems do not block saving.
  let checkNote: string | undefined;
  if (body.provider === 'gemini' && apiKey) {
    try {
      const checked = await listModels({ provider: 'gemini', baseUrl, apiKey });
      checkNote = checked.note;
    } catch (err) {
      const message = cleanError(err);
      if (/rejected|invalid/i.test(message) && !/HTTP 429|HTTP 5\d\d|Could not load/i.test(message)) {
        res.status(400).json({ error: message });
        return;
      }
    }
  }

  const updated = updateAiConfig({
    provider: body.provider,
    baseUrl,
    apiKey,
    model: body.model.trim(),
    vision: body.vision ?? saved.vision,
    maxSteps: clampNumber(body.maxSteps, 1, 100, saved.maxSteps),
    temperature: Number.isFinite(body.temperature) ? Number(body.temperature) : saved.temperature,
  });
  // Push to the cloud backup before replying, so a restart right after saving keeps the key.
  await saveCloudNow();
  res.json({ ok: true, ai: toPublicAi(updated), ...(checkNote ? { check: checkNote } : {}) });
});

const modelsSchema = z.object({
  provider: z.enum(['free', 'openrouter', 'gemini', 'ollama', 'custom']),
  baseUrl: z.string().min(4).max(500),
  apiKey: z.string().max(1000).optional(),
});

app.post('/api/ai/models', async (req, res) => {
  const parsed = modelsSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ') });
    return;
  }
  const body = parsed.data;
  const saved = getEffectiveAi();
  const baseUrl = normalizeBaseUrl(body.baseUrl);
  const sameEndpoint = saved.provider === body.provider && normalizeBaseUrl(saved.baseUrl) === baseUrl;
  const apiKey = (typeof body.apiKey === 'string' && body.apiKey.trim()) || (sameEndpoint ? saved.apiKey : '');
  try {
    const result = await listModels({ provider: body.provider, baseUrl, apiKey });
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: cleanError(err) });
  }
});

const gmailCredsSchema = z.object({
  clientId: z.string().max(400),
  clientSecret: z.string().max(600).optional(),
  clearClientSecret: z.boolean().optional(),
});

app.put('/api/gmail/credentials', async (req, res) => {
  const parsed = gmailCredsSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ') });
    return;
  }
  const saved = getConfig().gmail;
  const clientId = parsed.data.clientId.trim();
  let clientSecret = saved.clientSecret;
  if (!clientId) clientSecret = '';
  else if (parsed.data.clearClientSecret) clientSecret = '';
  else if (typeof parsed.data.clientSecret === 'string' && parsed.data.clientSecret.trim()) clientSecret = parsed.data.clientSecret.trim();
  updateGmailCredentials({ clientId, clientSecret });
  res.json({ ok: true, gmail: await gmailPublicStatus(req) });
});

app.post('/api/gmail/connect', async (req, res) => {
  try {
    cleanupOAuthStates();
    const redirectUri = `${getBaseUrl(req)}/auth/google/callback`;
    const state = crypto.randomBytes(24).toString('base64url');
    const authUrl = await gmail.beginAuth(redirectUri, state);
    oauthStates.set(state, { redirectUri, createdAt: Date.now() });
    res.json({ authUrl, redirectUri });
  } catch (err) {
    res.status(400).json({ error: cleanError(err) });
  }
});

const gmailAppPasswordSchema = z.object({
  email: z.string().min(3).max(320),
  appPassword: z.string().min(1).max(100),
});

app.post('/api/gmail/app-password', async (req, res) => {
  const parsed = gmailAppPasswordSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ') });
    return;
  }
  try {
    const result = await gmail.connectAppPassword(parsed.data.email, parsed.data.appPassword);
    res.json({ ok: true, email: result.email, gmail: await gmailPublicStatus(req) });
  } catch (err) {
    res.status(400).json({ error: cleanError(err) });
  }
});

app.get('/api/gmail/status', async (req, res) => {
  res.json(await gmailPublicStatus(req));
});

app.post('/api/gmail/disconnect', async (req, res) => {
  await gmail.disconnect();
  res.json({ ok: true, gmail: await gmailPublicStatus(req) });
});

// -------------------------------------------------------------------- Uploads
function safeUploadName(inputName: string): string {
  let name = String(inputName || 'file');
  try {
    const decoded = Buffer.from(name, 'latin1').toString('utf8');
    if (!decoded.includes('\uFFFD')) name = decoded;
  } catch {
    // Keep the original name.
  }
  const cleaned = name
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[^A-Za-z0-9._ -]+/g, '_')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 120);
  return cleaned || 'file';
}

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, UPLOADS_DIR),
    filename: (_req, file, cb) => cb(null, `${Date.now()}-${safeUploadName(file.originalname)}`),
  }),
  limits: { fileSize: 25 * 1024 * 1024, files: 1 },
});

app.post('/api/uploads', (req, res) => {
  upload.single('file')(req, res, (err: any) => {
    if (err) {
      const message = err?.code === 'LIMIT_FILE_SIZE' ? 'File is too large. The limit is 25 MB.' : cleanError(err);
      res.status(400).json({ error: message });
      return;
    }
    if (!req.file) {
      res.status(400).json({ error: 'No file uploaded. Use the form field name "file".' });
      return;
    }
    res.json({
      path: relativeToRoot(req.file.path),
      name: safeUploadName(req.file.originalname),
      size: req.file.size,
    });
  });
});

app.get('/api/outputs/:name', (req, res) => {
  const name = path.basename(String(req.params.name || ''));
  const filePath = path.join(OUTPUTS_DIR, name);
  if (!name || !fs.existsSync(filePath)) {
    res.status(404).json({ error: 'File not found.' });
    return;
  }
  res.sendFile(filePath);
});

// -------------------------------------------------------------- Coding sandbox
app.get('/api/sandbox/tree', (_req, res) => {
  try {
    const result = listWorkspace({ path: '', recursive: true, limit: 600 });
    res.json({ entries: result.entries, truncated: result.truncated, root: '.data/workspace' });
  } catch (err) {
    res.status(400).json({ error: cleanError(err) });
  }
});

app.get('/api/sandbox/file', (req, res) => {
  const filePath = typeof req.query.path === 'string' ? req.query.path : '';
  if (!filePath) {
    res.status(400).json({ error: 'Missing path.' });
    return;
  }
  try {
    res.json(readWorkspaceRawFile(filePath));
  } catch (err) {
    res.status(400).json({ error: cleanError(err) });
  }
});

const sandboxWriteSchema = z.object({
  path: z.string().min(1).max(300),
  content: z.string().max(400_000),
});

app.put('/api/sandbox/file', (req, res) => {
  const parsed = sandboxWriteSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ') });
    return;
  }
  try {
    res.json({ ok: true, ...writeWorkspaceFile(parsed.data) });
  } catch (err) {
    res.status(400).json({ error: cleanError(err) });
  }
});

const sandboxDeleteSchema = z.object({
  path: z.string().min(1).max(300),
  recursive: z.boolean().optional(),
});

app.post('/api/sandbox/file/delete', (req, res) => {
  const parsed = sandboxDeleteSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'A valid path is required.' });
    return;
  }
  try {
    res.json({ ok: true, ...deleteWorkspacePath(parsed.data) });
  } catch (err) {
    res.status(400).json({ error: cleanError(err) });
  }
});

const sandboxTerminalSchema = z.object({
  command: z.string().min(1).max(4000),
  cwd: z.string().max(300).optional(),
  timeoutMs: z.number().int().min(250).max(55_000).optional(),
});

app.post('/api/sandbox/terminal', async (req, res) => {
  const parsed = sandboxTerminalSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Enter a command to run.' });
    return;
  }
  const cwdBefore = parsed.data.cwd?.trim() || '.';
  const result = await runTerminalCommand(parsed.data);
  res.json({ ...result, display: formatTerminalResult(result, parsed.data.command, cwdBefore) });
});

app.post('/api/sandbox/preview', (req, res) => {
  const filePath = typeof req.body?.path === 'string' ? req.body.path : '';
  if (!filePath) {
    res.status(400).json({ error: 'Choose an HTML file to preview.' });
    return;
  }
  try {
    res.json({ ok: true, ...createPreviewLink(filePath) });
  } catch (err) {
    res.status(400).json({ error: cleanError(err) });
  }
});

// Signed, read-only preview links for HTML files in the coding workspace.
app.get(/^\/preview\/([^/]+)\/(.+)$/, (req, res) => {
  const token = String((req.params as any)[0] || '');
  const rawPath = String((req.params as any)[1] || '');
  const check = verifyPreviewToken(token);
  if (!check.ok) {
    res.status(403).type('text/plain').send(check.error);
    return;
  }
  let filePart = rawPath;
  try {
    filePart = decodeURIComponent(rawPath);
  } catch {
    res.status(400).type('text/plain').send('Invalid preview path.');
    return;
  }
  try {
    const abs = resolveWorkspacePath(filePart, { allowRoot: false });
    const stat = fs.statSync(abs);
    if (!stat.isFile()) {
      res.status(404).type('text/plain').send('File not found in the coding workspace.');
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    // The workspace lives under .data, so allow dot-segments in the absolute path.
    res.sendFile(abs, { dotfiles: 'allow' }, (err) => {
      if (err && !res.headersSent) res.status(404).type('text/plain').send('File not found in the coding workspace.');
    });
  } catch {
    res.status(404).type('text/plain').send('File not found in the coding workspace.');
  }
});

// ------------------------------------------------------------------------ MCP
app.all('/mcp', requireAuth, (req, res) => {
  setSandboxPublicBaseUrl(getBaseUrl(req));
  try {
    const maybe = mcpNodeHandler(req, res, req.method === 'POST' ? req.body : undefined);
    void Promise.resolve(maybe).catch((err) => {
      console.error('[mcp] request failed:', cleanError(err));
      if (!res.headersSent) res.status(500).json({ error: 'MCP request failed.' });
    });
  } catch (err) {
    console.error('[mcp] request failed:', cleanError(err));
    if (!res.headersSent) res.status(500).json({ error: 'MCP request failed.' });
  }
});

// ------------------------------------------------------------- Static frontend
const DIST_DIR = path.join(ROOT_DIR, 'dist');
app.use(
  express.static(DIST_DIR, {
    index: false,
    setHeaders: (res, filePath) => {
      if (filePath.includes(`${path.sep}assets${path.sep}`)) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      }
    },
  }),
);
app.use((req, res, next) => {
  if (
    req.method !== 'GET' ||
    req.path.startsWith('/api') ||
    req.path.startsWith('/mcp') ||
    req.path.startsWith('/auth') ||
    req.path.startsWith('/preview') ||
    req.path === '/health'
  ) {
    next();
    return;
  }
  const indexFile = path.join(DIST_DIR, 'index.html');
  if (!fs.existsSync(indexFile)) {
    res.status(503).type('text/plain').send('The frontend has not been built yet. Run "npm run build", then restart.');
    return;
  }
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(indexFile);
});

// --------------------------------------------------------------------- Server
const server = http.createServer(app);
io = new SocketServer(server, {
  cors: { origin: true },
  maxHttpBufferSize: 1_000_000,
});

io.use((socket, next) => {
  const token = typeof socket.handshake.auth?.token === 'string' ? socket.handshake.auth.token : '';
  if (token && safeEqual(token, ACCESS_KEY)) {
    next();
    return;
  }
  next(new Error('Unauthorized'));
});

interface ActiveChat {
  chatId: string;
  controller: AbortController;
}
const activeControllers = new Set<AbortController>();

async function browserCommand(payload: any): Promise<{ state: BrowserState }> {
  const action = String(payload?.action || '');
  const engine = isSearchEngine(payload?.engine) ? payload.engine : 'duckduckgo';
  switch (action) {
    case 'navigate': {
      const input = String(payload?.input ?? '').trim();
      if (!input) throw new Error('Enter a web address or search text.');
      if (input.length > 4000) throw new Error('That address or search text is too long.');
      await browser.navigate(input, engine);
      break;
    }
    case 'back':
      await browser.goBack();
      break;
    case 'forward':
      await browser.goForward();
      break;
    case 'reload':
      await browser.reload();
      break;
    case 'home':
      await browser.home();
      break;
    case 'newTab':
      await browser.newTab();
      break;
    case 'switchTab':
      await browser.switchTab(Number(payload?.tabId));
      break;
    case 'closeTab':
      await browser.closeTab(payload?.tabId === undefined ? undefined : Number(payload.tabId));
      break;
    default:
      throw new Error('Unknown browser action.');
  }
  return { state: await browser.getState() };
}

async function browserInput(payload: any): Promise<void> {
  const type = String(payload?.type || '');
  if (type === 'click') {
    await browser.clickNormalized(Number(payload?.x), Number(payload?.y), {
      count: Number(payload?.count) === 2 ? 2 : 1,
    });
  } else if (type === 'scroll') {
    await browser.wheel(Number(payload?.dx) || 0, Number(payload?.dy) || 0);
  } else if (type === 'text') {
    await browser.insertText(String(payload?.text ?? '').slice(0, 2000));
  } else if (type === 'key') {
    await browser.press(String(payload?.key ?? '').slice(0, 40));
  } else {
    throw new Error('Unknown browser input type.');
  }
}

io.on('connection', (socket) => {
  let activeChat: ActiveChat | null = null;
  socket.emit('activity:list', activityLog.slice(-100));

  const pushBrowserSnapshot = async () => {
    try {
      socket.emit('browser:state', await browser.getState());
      const frame = browser.getLastFrame();
      if (frame) socket.emit('browser:frame', frame);
    } catch {
      // Socket may already be closed.
    }
  };

  void (async () => {
    await pushBrowserSnapshot();
  })();

  // The web UI tells the server when the live browser panel is on screen. Chromium is
  // started only when someone watches or uses the browser, and frames stream only to
  // viewers. This keeps idle and chat-only use fast, especially on small free hosts.
  socket.on('browser:watch', (payload: any) => {
    const watching = Boolean(payload?.watching);
    if (watching) {
      watchers.add(socket);
      void (async () => {
        await pushBrowserSnapshot();
        try {
          await browser.ensureStarted();
        } catch {
          // The error is included in browser state and has been emitted as an event.
        }
        await pushBrowserSnapshot();
      })();
    } else {
      watchers.delete(socket);
    }
    void browser.setLiveStream(watchers.size > 0);
  });

  socket.on('browser:command', (payload: any, ack?: (response: any) => void) => {
    const respond = typeof ack === 'function' ? ack : () => undefined;
    void browserCommand(payload)
      .then((result) => respond({ ok: true, ...result }))
      .catch((err) => respond({ ok: false, error: cleanError(err) }));
  });

  socket.on('browser:input', (payload: any, ack?: (response: any) => void) => {
    const respond = typeof ack === 'function' ? ack : () => undefined;
    void browserInput(payload)
      .then(() => respond({ ok: true }))
      .catch((err) => respond({ ok: false, error: cleanError(err) }));
  });

  socket.on('chat:send', (payload: any, ack?: (response: any) => void) => {
    const respond = typeof ack === 'function' ? ack : () => undefined;
    const chatId = typeof payload?.chatId === 'string' ? payload.chatId.slice(0, 80) : '';
    const prompt = typeof payload?.prompt === 'string' ? payload.prompt.trim() : '';
    if (!chatId) {
      respond({ ok: false, error: 'Missing chat ID.' });
      return;
    }
    if (!prompt) {
      respond({ ok: false, error: 'Type a message first.' });
      return;
    }
    if (prompt.length > 8000) {
      respond({ ok: false, error: 'That message is too long (8,000 character limit).' });
      return;
    }
    if (activeChat) {
      respond({ ok: false, error: 'A request is still running. Stop it first or wait for it to finish.' });
      return;
    }
    if (!isAiConfigured()) {
      respond({
        ok: false,
        code: 'AI_NOT_CONFIGURED',
        error: 'Connect an AI first. Open Settings → AI, choose a free provider, and add your key or start local Ollama.',
      });
      return;
    }

    const history: ChatHistoryItem[] = [];
    if (Array.isArray(payload?.history)) {
      for (const item of payload.history.slice(-20)) {
        if (!item || (item.role !== 'user' && item.role !== 'assistant')) continue;
        const content = typeof item.content === 'string' ? item.content.trim() : '';
        if (content) history.push({ role: item.role, content: content.slice(0, 4000) });
      }
    }

    const controller = new AbortController();
    activeControllers.add(controller);
    activeChat = { chatId, controller };
    respond({ ok: true });
    socket.emit('chat:start', { chatId });
    pushActivity({ kind: 'chat', text: `You asked: ${prompt.replace(/\s+/g, ' ').slice(0, 160)}` });

    // Simple "open YouTube", "go to example.com", "visit wikipedia.org" commands
    // run right away in the browser. This takes a few seconds and does not wait
    // for the AI model. Anything with more steps goes to the normal AI agent.
    const quickOpen = parseQuickOpenCommand(prompt);
    if (quickOpen) {
      socket.emit('chat:status', { chatId, text: `Opening ${quickOpen.label}…` });
      void (async () => {
        const callId = `quick_${Date.now().toString(36)}`;
        const startedAt = Date.now();
        try {
          socket.emit('chat:tool_start', { chatId, callId, name: 'browser_navigate', args: { url: quickOpen.url } });
          const result = await registry.execute('browser_navigate', { url: quickOpen.url });
          socket.emit('chat:tool_end', {
            chatId,
            callId,
            name: 'browser_navigate',
            ok: !result.isError,
            summary: result.summary || (result.isError ? 'Failed' : 'Opened the website'),
            detail: String(result.text ?? '').slice(0, 1600),
            durationMs: Date.now() - startedAt,
          });
          if (controller.signal.aborted) {
            socket.emit('chat:aborted', { chatId });
            return;
          }
          if (result.isError) {
            const message = String(result.text ?? 'Could not open the website.').replace(/^TOOL_ERROR:\s*/i, '').slice(0, 800);
            pushActivity({ kind: 'error', text: message.slice(0, 280) });
            socket.emit('chat:error', { chatId, message });
            return;
          }
          const state = await browser.getState().catch(() => null);
          const tab = state?.tabs.find((item) => item.active);
          const rawTitle = tab?.title || '';
          const loadingTitle = !rawTitle || /^Loading\s/i.test(rawTitle);
          const title = loadingTitle ? quickOpen.label : rawTitle;
          const finalUrl = tab?.url || quickOpen.url;
          const stillLoading = tab?.loading || loadingTitle ? ' The page is still loading, so it may fill in over the next few seconds.' : '';
          socket.emit('chat:done', {
            chatId,
            content: `Opened ${title} — ${finalUrl}.${stillLoading}`,
          });
        } catch (err) {
          if (controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
            socket.emit('chat:aborted', { chatId });
          } else {
            const message = cleanError(err);
            pushActivity({ kind: 'error', text: message.slice(0, 280) });
            socket.emit('chat:error', { chatId, message });
          }
        } finally {
          activeControllers.delete(controller);
          if (activeChat?.chatId === chatId) activeChat = null;
        }
      })();
      return;
    }

    void (async () => {
      try {
        const content = await runAgent({
          ai: { ...getEffectiveAi() },
          registry,
          history,
          prompt,
          signal: controller.signal,
          emit: (event) => {
            if (event.type === 'step') {
              socket.emit('chat:status', {
                chatId,
                step: event.step,
                maxSteps: event.maxSteps,
                text: `Thinking… step ${event.step} of ${event.maxSteps}`,
              });
            } else if (event.type === 'text_delta') {
              socket.emit('chat:delta', { chatId, delta: event.delta });
            } else if (event.type === 'status') {
              socket.emit('chat:status', { chatId, text: event.text });
            } else if (event.type === 'narrate') {
              socket.emit('chat:note', { chatId, text: event.text });
            } else if (event.type === 'tool_start') {
              socket.emit('chat:tool_start', {
                chatId,
                callId: event.callId,
                name: event.name,
                args: event.args,
              });
            } else if (event.type === 'tool_end') {
              const images: ToolImage[] | undefined = event.images;
              socket.emit('chat:tool_end', {
                chatId,
                callId: event.callId,
                name: event.name,
                ok: event.ok,
                summary: event.summary,
                detail: event.detail,
                durationMs: event.durationMs,
                ...(images?.length ? { images } : {}),
              });
            }
          },
        });
        socket.emit('chat:done', { chatId, content });
      } catch (err) {
        if (err instanceof AgentAbortError || (err instanceof Error && err.name === 'AbortError')) {
          socket.emit('chat:aborted', { chatId });
        } else if (err instanceof AgentConfigError) {
          socket.emit('chat:error', { chatId, message: err.message, code: 'AI_NOT_CONFIGURED' });
        } else {
          const message = cleanError(err);
          pushActivity({ kind: 'error', text: message.slice(0, 280) });
          socket.emit('chat:error', { chatId, message });
        }
      } finally {
        activeControllers.delete(controller);
        if (activeChat?.chatId === chatId) activeChat = null;
      }
    })();
  });

  socket.on('chat:abort', (payload: any, ack?: (response: any) => void) => {
    const respond = typeof ack === 'function' ? ack : () => undefined;
    const chatId = typeof payload?.chatId === 'string' ? payload.chatId : '';
    if (activeChat && (!chatId || activeChat.chatId === chatId)) {
      activeChat.controller.abort();
      respond({ ok: true, aborted: true });
    } else {
      respond({ ok: true, aborted: false });
    }
  });

  socket.on('disconnect', () => {
    watchers.delete(socket);
    void browser.setLiveStream(watchers.size > 0);
    activeChat?.controller.abort();
  });
});

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\nStopping Free Computer (${signal})…`);
  for (const controller of activeControllers) controller.abort();
  const force = setTimeout(() => process.exit(0), 5000);
  force.unref();
  try {
    // Save the latest settings and files to the cloud backup before the instance stops.
    await Promise.race([flushCloudSync().catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 3500))]);
    await disconnectMemoryGd().catch(() => undefined);
    await mcpHandler.close().catch(() => undefined);
    io?.close();
    await new Promise<void>((resolve) => {
      try {
        server.close(() => resolve());
      } catch {
        resolve();
      }
    });
    await browser.destroy().catch(() => undefined);
  } finally {
    clearTimeout(force);
    process.exit(0);
  }
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

server.listen(PORT, HOST, () => {
  const shownHost = HOST === '0.0.0.0' ? 'localhost' : HOST;
  const keySource = process.env.APP_ACCESS_KEY ? 'from APP_ACCESS_KEY' : `saved in ${relativeToRoot(path.join(ROOT_DIR, '.data', 'access-key.txt'))}`;
  console.log('');
  console.log('  FREE COMPUTER is running');
  console.log(`  App:        http://${shownHost}:${PORT}`);
  console.log(`  Access key: ${ACCESS_KEY}  (${keySource})`);
  console.log(`  MCP URL:    http://${shownHost}:${PORT}/mcp  (Authorization: Bearer <access key>)`);
  console.log('  MCP setup:  npm run mcp:connect -- --client <claude|cursor|vscode|claude-code|all>');
  console.log(`  Tools:      ${registry.list().length} (${Object.entries(registry.countByCategory()).map(([k, v]) => `${v} ${k}`).join(', ')})`);
  console.log('');
  startCloudSync();
  startPeerKeepalive();
  void syncMemoryTools().catch(() => undefined);
  // Start the lightweight virtual browser right after boot so the first "open
  // YouTube" or AI browser action does not wait for a cold browser start.
  if (process.env.BROWSER_PREWARM !== 'false') {
    setTimeout(() => {
      void browser.ensureStarted().catch(() => undefined);
    }, 1500);
  }
});
