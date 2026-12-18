export type AIProvider = 'free' | 'openrouter' | 'gemini' | 'ollama' | 'custom';

export interface AISettingsPublic {
  provider: AIProvider;
  baseUrl: string;
  model: string;
  vision: boolean;
  maxSteps: number;
  temperature: number;
  hasApiKey: boolean;
  configured: boolean;
}

export interface GmailStatusPublic {
  connected: boolean;
  email?: string;
  method?: 'oauth' | 'app-password';
  clientId?: string;
  hasCredentials: boolean;
  hasClientSecret: boolean;
  redirectUri: string;
  error?: string;
}

export interface MemoryStatusPublic {
  builtinCount: number;
  mcpGd: {
    url: string;
    hasToken: boolean;
    hasOAuth?: boolean;
    authMode?: 'oauth' | 'token' | 'none';
    connected: boolean;
    toolCount: number;
    tools: string[];
    error: string | null;
    lastSyncAt: string | null;
  };
}

export interface StatusResponse {
  ai: AISettingsPublic;
  gmail: GmailStatusPublic;
  memory?: MemoryStatusPublic;
  toolCount: number;
  toolCounts: Record<string, number>;
  toolNames: string[];
  mcpUrl: string;
  projectRoot: string;
  version: string;
  workspace?: WorkspaceSummary;
}

export interface WorkspaceSummary {
  files: number;
  folders: number;
  bytes: number;
  truncated: boolean;
}

export type ActivityKind = 'browser' | 'gmail' | 'code' | 'creative' | 'chat' | 'system' | 'error';

export interface ActivityEntry {
  id: string;
  ts: number;
  kind: ActivityKind;
  text: string;
  tool?: string;
  args?: Record<string, unknown>;
  status?: 'running' | 'done' | 'error';
  durationMs?: number;
}

export interface BrowserTab {
  id: number;
  title: string;
  url: string;
  active: boolean;
  loading: boolean;
}

export interface BrowserState {
  tabs: BrowserTab[];
  activeTabId: number | null;
  ready: boolean;
  starting: boolean;
  error: string | null;
}

export interface BrowserFrame {
  jpeg: string;
  ts: number;
  tabId: number;
}

export interface BrowserLogEvent {
  type: 'info' | 'download' | 'popup' | 'dialog' | 'error';
  message: string;
  ts: number;
}

export interface ToolImage {
  data: string;
  mime: string;
  label?: string;
}

export interface ToolEndPayload {
  chatId: string;
  callId: string;
  name: string;
  ok: boolean;
  summary: string;
  images?: ToolImage[];
  detail?: string;
  durationMs?: number;
}

export type ChatHistoryItem = {
  role: 'user' | 'assistant';
  content: string;
};
