import type { ChatHistoryItem } from '../shared/types';
import type { ChatItem, ToolActivity } from './types';

export function uid(prefix = 'id'): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `${prefix}_${crypto.randomUUID()}`;
    }
  } catch {
    // Fall back below.
  }
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms)) return '';
  if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function short(value: unknown, max = 60): string {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

const ENGINE_NAMES: Record<string, string> = {
  duckduckgo: 'DuckDuckGo',
  google: 'Google',
  bing: 'Bing',
  youtube: 'YouTube',
  news: 'Google News',
};

export function describeTool(name: string, args: Record<string, unknown> = {}): string {
  const a = args as Record<string, any>;
  switch (name) {
    case 'browser_search':
      return `Searching ${ENGINE_NAMES[a.engine] || 'DuckDuckGo'} for “${short(a.query, 48)}”`;
    case 'browser_navigate':
      return `Opening ${short(a.url, 56)}`;
    case 'browser_observe':
      return 'Looking at the page';
    case 'browser_read_page':
      return 'Reading the page';
    case 'browser_click':
      return `Clicking ${short(a.text || a.ref || a.selector || (a.x !== undefined ? `${a.x}, ${a.y}` : 'an element'), 46)}`;
    case 'browser_type':
      return `Typing into ${short(a.field || a.ref || a.selector || 'a field', 42)}`;
    case 'browser_press':
      return `Pressing ${short(a.key, 28)}`;
    case 'browser_scroll':
      return `Scrolling ${short(a.direction || 'down', 12)}`;
    case 'browser_hover':
      return `Hovering over ${short(a.text || a.ref || a.selector || 'an element', 40)}`;
    case 'browser_select':
      return `Choosing from a dropdown`;
    case 'browser_wait':
      return a.text ? `Waiting for “${short(a.text, 40)}”` : `Waiting ${a.seconds ?? 2}s`;
    case 'browser_back':
      return 'Going back';
    case 'browser_forward':
      return 'Going forward';
    case 'browser_reload':
      return 'Reloading the page';
    case 'browser_tabs':
      return `Tabs: ${short(a.action || 'list', 20)}${a.url ? ` ${short(a.url, 36)}` : ''}`;
    case 'browser_screenshot':
      return 'Taking a screenshot';
    case 'browser_upload':
      return `Uploading ${short(String(a.file || 'file').split('/').pop(), 36)}`;
    case 'browser_list_downloads':
      return 'Checking downloads';
    case 'browser_console':
      return 'Reading browser console and errors';
    case 'browser_network':
      return 'Checking network requests';
    case 'browser_find':
      return `Finding “${short(a.text, 40)}” on the page`;
    case 'computer_status':
      return 'Checking the whole virtual computer';
    case 'gmail_status':
      return 'Checking Gmail connection';
    case 'gmail_list_messages':
      return `Searching Gmail${a.query ? ` for “${short(a.query, 42)}”` : ' inbox'}`;
    case 'gmail_read_message':
      return 'Reading an email';
    case 'gmail_send_message':
      return `Emailing ${short(a.to, 36)}`;
    case 'gmail_reply':
      return 'Replying to an email';
    case 'gmail_create_draft':
      return `Drafting an email${a.subject ? `: “${short(a.subject, 38)}”` : ''}`;
    case 'gmail_list_drafts':
      return 'Listing Gmail drafts';
    case 'gmail_send_draft':
      return 'Sending a draft';
    case 'gmail_mark_read':
      return 'Updating email status';
    case 'gmail_archive':
      return 'Archiving an email';
    case 'gmail_trash':
      return 'Moving an email to Trash';
    case 'gmail_list_labels':
      return 'Listing Gmail labels';
    case 'gmail_download_attachment':
      return 'Downloading an attachment';
    case 'file_list':
      return `Listing files${a.path ? ` in ${short(a.path, 30)}` : ''}`;
    case 'file_read':
      return `Reading ${short(String(a.path || 'file').split('/').pop(), 42)}`;
    case 'file_write':
      return `${a.append ? 'Appending to' : 'Writing'} ${short(String(a.path || 'file').split('/').pop(), 42)}`;
    case 'file_edit':
      return `Editing ${short(String(a.path || 'file').split('/').pop(), 42)}`;
    case 'file_delete':
      return `Deleting ${short(a.path, 42)}`;
    case 'file_move':
      return `Moving ${short(String(a.from || 'file').split('/').pop(), 28)} → ${short(String(a.to || '').split('/').pop(), 28)}`;
    case 'file_make_dir':
      return `Creating folder ${short(a.path, 36)}`;
    case 'file_search':
      return `Searching workspace for “${short(a.query, 38)}”`;
    case 'terminal_run':
      return `Running: ${short(a.command, 48)}`;
    case 'sandbox_preview':
      return `Previewing ${short(String(a.path || 'page').split('/').pop(), 40)}`;
    case 'generate_image':
      return `Creating an image: “${short(a.prompt, 42)}”`;
    case 'youtube_transcript':
      return 'Reading the video transcript';
    case 'get_current_time':
      return 'Checking the current time';
    default:
      return name.replace(/_/g, ' ');
  }
}

export function historyFromItems(items: ChatItem[]): ChatHistoryItem[] {
  const out: ChatHistoryItem[] = [];
  for (const item of items) {
    if (item.role === 'user' && item.content.trim()) {
      out.push({ role: 'user', content: item.content.trim() });
    } else if (item.role === 'assistant' && item.content.trim()) {
      out.push({ role: 'assistant', content: item.content.trim() });
    }
  }
  return out.slice(-12);
}

const CHAT_STORAGE_KEY = 'freecomputer.chat.v2';

export function loadStoredChat(): ChatItem[] {
  try {
    const raw = localStorage.getItem(CHAT_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const items: ChatItem[] = [];
    for (const item of parsed.slice(-40)) {
      if (!item || typeof item !== 'object') continue;
      if (item.role === 'user' && typeof item.content === 'string') {
        items.push({
          id: String(item.id || uid('u')),
          role: 'user',
          content: item.content,
          attachments: Array.isArray(item.attachments) ? item.attachments : undefined,
          createdAt: Number(item.createdAt) || Date.now(),
        });
      } else if (item.role === 'assistant' && typeof item.content === 'string') {
        const tools: ToolActivity[] = Array.isArray(item.tools)
          ? item.tools.map((t: any) => ({
              callId: String(t?.callId || uid('call')),
              name: String(t?.name || 'tool'),
              args: t?.args && typeof t.args === 'object' ? t.args : {},
              status: t?.status === 'error' ? 'error' : t?.status === 'running' ? 'error' : 'done',
              summary: typeof t?.summary === 'string' ? t.summary : undefined,
              detail: typeof t?.detail === 'string' ? t.detail : undefined,
              durationMs: typeof t?.durationMs === 'number' ? t.durationMs : undefined,
            }))
          : [];
        const wasRunning = item.status === 'running';
        const notes = Array.isArray(item.notes)
          ? item.notes
              .filter((note: any) => typeof note === 'string' && note.trim())
              .slice(-4)
              .map((note: string) => note.slice(0, 800))
          : undefined;
        items.push({
          id: String(item.id || uid('a')),
          role: 'assistant',
          chatId: String(item.chatId || ''),
          content: item.content,
          tools,
          ...(notes && notes.length ? { notes } : {}),
          status: wasRunning ? 'error' : item.status === 'aborted' || item.status === 'error' ? item.status : 'done',
          error: wasRunning ? 'This run was interrupted when the page reloaded.' : typeof item.error === 'string' ? item.error : undefined,
          createdAt: Number(item.createdAt) || Date.now(),
        });
      }
    }
    return items;
  } catch {
    return [];
  }
}

export function persistChat(items: ChatItem[]): void {
  try {
    const compact = items.slice(-40).map((item) => {
      if (item.role === 'user') return item;
      return {
        ...item,
        statusText: undefined,
        liveText: undefined,
        notes: item.notes?.slice(-4).map((note) => note.slice(0, 800)),
        tools: item.tools.map((tool) => ({
          ...tool,
          // Keep local storage small: base64 images are not persisted.
          images: undefined,
          detail: tool.detail ? tool.detail.slice(0, 700) : undefined,
        })),
      };
    });
    localStorage.setItem(CHAT_STORAGE_KEY, JSON.stringify(compact));
  } catch {
    // Local storage may be full or blocked; chat still works in memory.
  }
}

export function clearStoredChat(): void {
  try {
    localStorage.removeItem(CHAT_STORAGE_KEY);
  } catch {
    // Ignore.
  }
}

export function truncateMiddle(value: string, max: number): string {
  const text = String(value || '');
  if (text.length <= max) return text;
  if (max <= 1) return '…';
  const head = Math.ceil((max - 1) / 2);
  const tail = Math.floor((max - 1) / 2);
  return `${text.slice(0, head)}…${text.slice(text.length - tail)}`;
}

export function hostOf(url: string): string {
  if (!url || url === 'about:blank') return 'New Tab';
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}
