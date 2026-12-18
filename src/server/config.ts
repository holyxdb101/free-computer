import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { AIProvider, AISettingsPublic } from '../shared/types';

export const ROOT_DIR = path.resolve(fileURLToPath(new URL('../../', import.meta.url)));
export const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(ROOT_DIR, '.data'));
export const PROFILE_DIR = path.join(DATA_DIR, 'browser-profile');
export const MCP_PROFILE_DIR = path.join(DATA_DIR, 'browser-profile-mcp');
export const OUTPUTS_DIR = path.join(DATA_DIR, 'outputs');
export const DOWNLOADS_DIR = path.join(DATA_DIR, 'downloads');
export const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
export const WORKSPACE_DIR = path.join(DATA_DIR, 'workspace');
export const WORKSPACE_TMP_DIR = path.join(WORKSPACE_DIR, '.tmp');
export const MEMORY_DIR = path.join(DATA_DIR, 'memory');
export const CONFIG_PATH = path.join(DATA_DIR, 'config.json');
export const GMAIL_TOKEN_PATH = path.join(DATA_DIR, 'gmail-token.json');
export const GMAIL_APP_PASSWORD_PATH = path.join(DATA_DIR, 'gmail-app-password.json');
export const ACCESS_KEY_PATH = path.join(DATA_DIR, 'access-key.txt');
export const APP_VERSION = '1.2.0';

for (const dir of [DATA_DIR, PROFILE_DIR, MCP_PROFILE_DIR, OUTPUTS_DIR, DOWNLOADS_DIR, UPLOADS_DIR, WORKSPACE_DIR, WORKSPACE_TMP_DIR, MEMORY_DIR]) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

export interface AIConfig {
  provider: AIProvider;
  baseUrl: string;
  apiKey: string;
  model: string;
  vision: boolean;
  maxSteps: number;
  temperature: number;
}

export interface GmailCredentials {
  clientId: string;
  clientSecret: string;
}

/** OAuth 2.0 sign-in for the user's mcp.gd account ("Sign in with mcp.gd"). */
export interface MemoryOAuth {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  scope: string;
}

/** External long-term memory: the user's mcp.gd account (MCP over SSE). */
export interface MemoryConfig {
  mcpGdUrl: string;
  mcpGdToken: string;
  oauth: MemoryOAuth;
}

export function emptyMemoryOAuth(): MemoryOAuth {
  return { clientId: '', clientSecret: '', redirectUri: '', accessToken: '', refreshToken: '', expiresAt: 0, scope: '' };
}

export interface StoredConfig {
  ai: AIConfig;
  gmail: GmailCredentials;
  memory: MemoryConfig;
}

export const DEFAULT_MCP_GD_URL = 'https://mcp.gd/mcp/sse';

// Built-in free AI: public keyless relays with tool calling. No signup and no API key.
const DEFAULT_AI: AIConfig = {
  provider: 'free',
  baseUrl: 'https://api.free.ai/v1',
  apiKey: '',
  model: 'auto',
  vision: true,
  maxSteps: 40,
  temperature: 0.2,
};

function defaultConfig(): StoredConfig {
  return {
    ai: { ...DEFAULT_AI },
    gmail: { clientId: '', clientSecret: '' },
    // Empty URL means: use MCP_GD_URL when set, otherwise DEFAULT_MCP_GD_URL.
    memory: { mcpGdUrl: '', mcpGdToken: '', oauth: emptyMemoryOAuth() },
  };
}

function readJsonFile<T>(filePath: string): Partial<T> | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<T>;
  } catch {
    return null;
  }
}

function loadConfig(): StoredConfig {
  const base = defaultConfig();
  const raw = readJsonFile<StoredConfig>(CONFIG_PATH);
  if (!raw) return base;
  const ai = { ...base.ai, ...(raw.ai ?? {}) };
  const providers: AIProvider[] = ['free', 'openrouter', 'gemini', 'ollama', 'custom'];
  if (!providers.includes(ai.provider)) ai.provider = base.ai.provider;
  ai.baseUrl = typeof ai.baseUrl === 'string' ? ai.baseUrl : base.ai.baseUrl;
  ai.apiKey = typeof ai.apiKey === 'string' ? ai.apiKey : '';
  ai.model = typeof ai.model === 'string' ? ai.model : base.ai.model;
  ai.vision = typeof ai.vision === 'boolean' ? ai.vision : base.ai.vision;
  ai.maxSteps = clampNumber(ai.maxSteps, 1, 100, base.ai.maxSteps);
  ai.temperature = clampNumber(ai.temperature, 0, 1, base.ai.temperature);
  const gmail = {
    clientId: typeof raw.gmail?.clientId === 'string' ? raw.gmail.clientId : '',
    clientSecret: typeof raw.gmail?.clientSecret === 'string' ? raw.gmail.clientSecret : '',
  };
  const rawOauth = (raw.memory?.oauth ?? {}) as Partial<MemoryOAuth>;
  const oauth: MemoryOAuth = {
    clientId: typeof rawOauth.clientId === 'string' ? rawOauth.clientId : '',
    clientSecret: typeof rawOauth.clientSecret === 'string' ? rawOauth.clientSecret : '',
    redirectUri: typeof rawOauth.redirectUri === 'string' ? rawOauth.redirectUri : '',
    accessToken: typeof rawOauth.accessToken === 'string' ? rawOauth.accessToken : '',
    refreshToken: typeof rawOauth.refreshToken === 'string' ? rawOauth.refreshToken : '',
    expiresAt: Number.isFinite(Number(rawOauth.expiresAt)) ? Number(rawOauth.expiresAt) : 0,
    scope: typeof rawOauth.scope === 'string' ? rawOauth.scope : '',
  };
  const memory = {
    mcpGdUrl:
      typeof raw.memory?.mcpGdUrl === 'string' && /^https?:\/\//.test(raw.memory.mcpGdUrl.trim())
        ? raw.memory.mcpGdUrl.trim()
        : base.memory.mcpGdUrl,
    mcpGdToken: typeof raw.memory?.mcpGdToken === 'string' ? raw.memory.mcpGdToken : '',
    oauth,
  };
  return { ai, gmail, memory };
}

export function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

let config: StoredConfig = loadConfig();

export function getConfig(): StoredConfig {
  return config;
}

/** Re-read config.json from disk (used after a cloud backup is restored at startup). */
export function reloadConfig(): StoredConfig {
  config = loadConfig();
  return config;
}

function persistConfig(): void {
  const tmp = `${CONFIG_PATH}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, CONFIG_PATH);
  try {
    fs.chmodSync(CONFIG_PATH, 0o600);
  } catch {
    // Best effort on platforms without chmod support.
  }
}

export function updateAiConfig(patch: Partial<AIConfig>): AIConfig {
  config.ai = { ...config.ai, ...patch };
  persistConfig();
  return config.ai;
}

export function updateGmailCredentials(patch: Partial<GmailCredentials>): GmailCredentials {
  config.gmail = { ...config.gmail, ...patch };
  persistConfig();
  return config.gmail;
}

export function updateMemoryConfig(patch: Partial<MemoryConfig>): MemoryConfig {
  config.memory = { ...config.memory, ...patch };
  persistConfig();
  return config.memory;
}

export function updateMemoryOAuth(patch: Partial<MemoryOAuth>): MemoryOAuth {
  config.memory.oauth = { ...config.memory.oauth, ...patch };
  persistConfig();
  return config.memory.oauth;
}

/**
 * Effective mcp.gd settings: values saved in Settings win, then environment
 * variables (MCP_GD_URL / MCP_GD_TOKEN) for headless deployments.
 */
export function getMemoryConfig(): MemoryConfig {
  const envUrl = (process.env.MCP_GD_URL || '').trim();
  const envToken = (process.env.MCP_GD_TOKEN || '').trim();
  return {
    mcpGdUrl:
      (config.memory.mcpGdUrl && config.memory.mcpGdUrl.trim()) ||
      (envUrl && /^https?:\/\//.test(envUrl) ? envUrl : DEFAULT_MCP_GD_URL),
    mcpGdToken: config.memory.mcpGdToken.trim() || envToken,
    oauth: config.memory.oauth,
  };
}

export function hasMemoryToken(): boolean {
  const memory = getMemoryConfig();
  return Boolean(memory.mcpGdToken || memory.oauth.accessToken || memory.oauth.refreshToken);
}

/**
 * Saved Google OAuth credentials, or server-wide defaults from the environment.
 * This lets an operator preconfigure "Sign in with Google" with GOOGLE_CLIENT_ID
 * and GOOGLE_CLIENT_SECRET (or GMAIL_CLIENT_ID / GMAIL_CLIENT_SECRET).
 */
export function getGmailCredentials(): GmailCredentials {
  const envId = process.env.GOOGLE_CLIENT_ID?.trim() || process.env.GMAIL_CLIENT_ID?.trim() || '';
  const envSecret = process.env.GOOGLE_CLIENT_SECRET?.trim() || process.env.GMAIL_CLIENT_SECRET?.trim() || '';
  return {
    clientId: config.gmail.clientId.trim() || envId,
    clientSecret: config.gmail.clientSecret.trim() || envSecret,
  };
}

export function hasEnvGmailCredentials(): boolean {
  const envId = process.env.GOOGLE_CLIENT_ID?.trim() || process.env.GMAIL_CLIENT_ID?.trim() || '';
  const envSecret = process.env.GOOGLE_CLIENT_SECRET?.trim() || process.env.GMAIL_CLIENT_SECRET?.trim() || '';
  return Boolean(envId && envSecret);
}

export function normalizeBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

function envAiKeyFor(provider: AIProvider): string {
  if (provider === 'gemini') return (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '').trim();
  if (provider === 'openrouter') return (process.env.OPENROUTER_API_KEY || '').trim();
  if (provider === 'custom') return (process.env.AI_API_KEY || '').trim();
  return '';
}

/**
 * Saved AI settings plus an API-key fallback from the environment (GEMINI_API_KEY,
 * OPENROUTER_API_KEY, AI_API_KEY). Environment keys are used only at runtime and
 * are never written to config.json.
 */
export function getEffectiveAi(): AIConfig {
  const ai = config.ai;
  const apiKey = ai.apiKey.trim() || envAiKeyFor(ai.provider);
  return apiKey === ai.apiKey ? ai : { ...ai, apiKey };
}

export function isAiConfigured(ai: AIConfig = getEffectiveAi()): boolean {
  // The built-in free relays need no key, signup, or endpoint setup.
  if (ai.provider === 'free') return true;
  if (!ai.baseUrl.trim() || !ai.model.trim()) return false;
  if (ai.provider === 'openrouter' || ai.provider === 'gemini') return ai.apiKey.trim().length > 0;
  return true;
}

export function toPublicAi(ai: AIConfig = getEffectiveAi()): AISettingsPublic {
  return {
    provider: ai.provider,
    baseUrl: ai.baseUrl,
    model: ai.model,
    vision: ai.vision,
    maxSteps: ai.maxSteps,
    temperature: ai.temperature,
    hasApiKey: ai.apiKey.trim().length > 0,
    configured: isAiConfigured(ai),
  };
}

function loadAccessKey(): string {
  const fromEnv = process.env.APP_ACCESS_KEY?.trim();
  if (fromEnv) return fromEnv;
  try {
    const existing = fs.readFileSync(ACCESS_KEY_PATH, 'utf8').trim();
    if (existing) return existing;
  } catch {
    // Generate a new key below.
  }
  const generated = `fc_${crypto.randomBytes(18).toString('base64url')}`;
  fs.writeFileSync(ACCESS_KEY_PATH, `${generated}\n`, { mode: 0o600 });
  try {
    fs.chmodSync(ACCESS_KEY_PATH, 0o600);
  } catch {
    // Best effort.
  }
  return generated;
}

export const ACCESS_KEY = loadAccessKey();

export function safeEqual(a: string, b: string): boolean {
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

export function relativeToRoot(filePath: string): string {
  const rel = path.relative(ROOT_DIR, filePath);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : filePath;
}

