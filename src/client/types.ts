import type { ToolImage } from '../shared/types';

export type SettingsTab = 'ai' | 'gmail' | 'memory' | 'mcp';

export interface UploadedFile {
  name: string;
  path: string;
  size: number;
}

export interface ToolActivity {
  callId: string;
  name: string;
  args: Record<string, unknown>;
  status: 'running' | 'done' | 'error';
  summary?: string;
  detail?: string;
  images?: ToolImage[];
  durationMs?: number;
}

export interface UserChatItem {
  id: string;
  role: 'user';
  content: string;
  attachments?: UploadedFile[];
  createdAt: number;
}

export interface AssistantChatItem {
  id: string;
  role: 'assistant';
  chatId: string;
  content: string;
  tools: ToolActivity[];
  status: 'running' | 'done' | 'error' | 'aborted';
  statusText?: string;
  error?: string;
  /** Short plans the AI explained before calling tools. */
  notes?: string[];
  /** Text streaming in while the AI is still writing. */
  liveText?: string;
  createdAt: number;
}

export type ChatItem = UserChatItem | AssistantChatItem;

export interface ToastItem {
  id: string;
  message: string;
  kind: 'success' | 'error' | 'info';
}
