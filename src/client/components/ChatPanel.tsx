import { useEffect, useRef, useState, type ChangeEvent, type KeyboardEvent } from 'react';
import type { Socket } from 'socket.io-client';
import {
  AlertCircle,
  ArrowRight,
  ArrowUp,
  Check,
  FileText,
  Loader2,
  Mail,
  Monitor,
  Newspaper,
  Paperclip,
  Play,
  Plus,
  Code2,
  Sparkles,
  Square,
  X,
} from 'lucide-react';
import type { StatusResponse } from '../../shared/types';
import { api } from '../api';
import type { AssistantChatItem, ChatItem, SettingsTab, ToolActivity, UploadedFile, UserChatItem } from '../types';
import {
  clearStoredChat,
  describeTool,
  formatBytes,
  historyFromItems,
  loadStoredChat,
  persistChat,
  uid,
} from '../utils';
import { BrandMark } from './BrandMark';
import { Markdown } from './Markdown';
import { ToolActivityCard } from './ToolActivityCard';

interface ChatPanelProps {
  socket: Socket | null;
  connected: boolean;
  status: StatusResponse | null;
  onOpenSettings: (tab: SettingsTab) => void;
  onAiActiveChange: (active: boolean) => void;
  onAiActionChange?: (action: string) => void;
  onViewBrowser: () => void;
}

const SUGGESTIONS = [
  {
    icon: Code2,
    title: 'Build a mini website',
    desc: 'Code an HTML page and preview it live',
    prompt:
      'Build a small, beautiful one-page website for a cozy coffee shop called "Maple & Steam" in a folder named "coffee-shop". Use index.html, style.css, and script.js. Include a menu, opening hours, and a working contact form that shows a friendly message. Check your files, then give me the preview link.',
  },
  {
    icon: Newspaper,
    title: "Today's tech news",
    desc: 'Search, read, and summarize the top stories',
    prompt: "Search for today's top technology news, open the two most important stories, and give me a short summary with links.",
  },
  {
    icon: Play,
    title: 'Play a Roblox video',
    desc: 'Open YouTube, search, and start a video',
    prompt: 'Open YouTube, search for a Roblox video, play the first good result, and tell me what it is about.',
  },
  {
    icon: Sparkles,
    title: 'Make an AI image',
    desc: 'Create original art for free',
    prompt: 'Create a cozy pixel-art image of a small robot reading a book in a library, with warm lighting.',
  },
  {
    icon: Mail,
    title: 'Triage my inbox',
    desc: 'Summarize unread Gmail messages',
    prompt: 'Check my latest 5 unread emails and summarize them, with the most important first.',
  },
  {
    icon: FileText,
    title: 'Write a Python script',
    desc: 'Create a file, run it in the sandbox terminal',
    prompt:
      'Create a Python script in the coding workspace that prints a neat times table and saves it to a text file. Run it in the terminal, fix any error, and show me the output.',
  },
];

const PROVIDER_NAMES: Record<string, string> = {
  free: 'Free AI',
  openrouter: 'OpenRouter',
  gemini: 'Gemini',
  ollama: 'Ollama',
  custom: 'Custom AI',
};

function providerLabel(provider: string | undefined): string {
  return PROVIDER_NAMES[provider || ''] || 'AI';
}

function makeAssistantError(message: string): string {
  return message || 'Something went wrong while running that request.';
}

export function ChatPanel({
  socket,
  connected,
  status,
  onOpenSettings,
  onAiActiveChange,
  onAiActionChange,
  onViewBrowser,
}: ChatPanelProps) {
  const [items, setItems] = useState<ChatItem[]>(() => loadStoredChat());
  const [input, setInput] = useState('');
  const [uploads, setUploads] = useState<UploadedFile[]>([]);
  const [uploading, setUploading] = useState(false);
  const [notice, setNotice] = useState('');
  const [activeChatId, setActiveChatId] = useState<string | null>(null);

  const itemsRef = useRef(items);
  itemsRef.current = items;
  const activeRef = useRef<{ chatId: string } | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const openSettingsRef = useRef(onOpenSettings);
  openSettingsRef.current = onOpenSettings;
  const aiActionRef = useRef(onAiActionChange);
  aiActionRef.current = onAiActionChange;

  function reportAiAction(action: string) {
    aiActionRef.current?.(action);
  }

  const aiConfigured = Boolean(status?.ai.configured);
  const gmailConnected = Boolean(status?.gmail.connected);

  function markActive(chatId: string | null) {
    activeRef.current = chatId ? { chatId } : null;
    setActiveChatId(chatId);
  }

  useEffect(() => {
    persistChat(items);
  }, [items]);

  useEffect(() => {
    onAiActiveChange(activeChatId !== null);
    if (activeChatId === null) aiActionRef.current?.('');
    return () => onAiActiveChange(false);
  }, [activeChatId, onAiActiveChange]);

  // Scroll to the newest activity.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 220;
    if (activeChatId || nearBottom) {
      const frame = window.requestAnimationFrame(() => {
        el.scrollTo({ top: el.scrollHeight, behavior: activeChatId ? 'auto' : 'smooth' });
      });
      return () => window.cancelAnimationFrame(frame);
    }
    return undefined;
  }, [items, activeChatId]);

  // Scroll to the latest saved message on first load.
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, []);

  useEffect(() => {
    if (!socket) return undefined;

    const updateAssistant = (chatId: string, updater: (item: AssistantChatItem) => AssistantChatItem) => {
      setItems((prev) =>
        prev.map((item) => (item.role === 'assistant' && item.chatId === chatId ? updater(item) : item)),
      );
    };

    const clearActiveIf = (chatId: string) => {
      if (activeRef.current?.chatId === chatId) markActive(null);
    };

    // Streamed text arrives token by token. Buffer it and flush once per animation
    // frame so fast streams do not re-render the chat on every token.
    let deltaBuf: { chatId: string; text: string } | null = null;
    let deltaRaf: number | null = null;
    const flushDeltas = () => {
      deltaRaf = null;
      if (!deltaBuf) return;
      const { chatId, text } = deltaBuf;
      deltaBuf = null;
      if (!text) return;
      updateAssistant(chatId, (item) =>
        item.status === 'running' ? { ...item, liveText: `${item.liveText || ''}${text}`.slice(-80_000) } : item,
      );
    };
    const clearPendingDeltas = () => {
      deltaBuf = null;
      if (deltaRaf !== null) {
        window.cancelAnimationFrame(deltaRaf);
        deltaRaf = null;
      }
    };

    const onStatus = (payload: any) => {
      if (!payload?.chatId) return;
      updateAssistant(payload.chatId, (item) =>
        item.status === 'running' ? { ...item, statusText: payload.text || 'Working…' } : item,
      );
    };

    const onDelta = (payload: any) => {
      if (!payload?.chatId) return;
      const delta = typeof payload.delta === 'string' ? payload.delta : '';
      if (!delta) return;
      if (deltaBuf && deltaBuf.chatId === payload.chatId) {
        deltaBuf.text += delta;
      } else {
        deltaBuf = { chatId: String(payload.chatId), text: delta };
      }
      if (deltaRaf === null) deltaRaf = window.requestAnimationFrame(flushDeltas);
    };

    const onNote = (payload: any) => {
      if (!payload?.chatId) return;
      const text = typeof payload.text === 'string' ? payload.text.trim() : '';
      if (!text) return;
      clearPendingDeltas();
      updateAssistant(payload.chatId, (item) => {
        if (item.status !== 'running') return item;
        return { ...item, notes: [...(item.notes || []), text.slice(0, 1200)].slice(-4), liveText: undefined };
      });
    };

    const onToolStart = (payload: any) => {
      if (!payload?.chatId) return;
      const name = String(payload.name || 'tool');
      const args = payload.args && typeof payload.args === 'object' ? payload.args : {};
      reportAiAction(describeTool(name, args));
      updateAssistant(payload.chatId, (item) => {
        if (item.status !== 'running') return item;
        const tool: ToolActivity = {
          callId: String(payload.callId || uid('call')),
          name,
          args,
          status: 'running',
        };
        return { ...item, statusText: undefined, tools: [...item.tools, tool] };
      });
    };

    const onToolEnd = (payload: any) => {
      if (!payload?.chatId) return;
      reportAiAction('');
      updateAssistant(payload.chatId, (item) => ({
        ...item,
        tools: item.tools.map((tool) =>
          tool.callId === payload.callId
            ? {
                ...tool,
                status: payload.ok ? 'done' : 'error',
                summary: typeof payload.summary === 'string' ? payload.summary : tool.summary,
                detail: typeof payload.detail === 'string' ? payload.detail : undefined,
                images: Array.isArray(payload.images) ? payload.images : undefined,
                durationMs: typeof payload.durationMs === 'number' ? payload.durationMs : undefined,
              }
            : tool,
        ),
      }));
    };

    const onDone = (payload: any) => {
      if (!payload?.chatId) return;
      clearPendingDeltas();
      reportAiAction('');
      updateAssistant(payload.chatId, (item) => ({
        ...item,
        content: String(payload.content || ''),
        status: 'done',
        statusText: undefined,
        liveText: undefined,
        error: undefined,
      }));
      clearActiveIf(payload.chatId);
    };

    const onError = (payload: any) => {
      if (!payload?.chatId) return;
      clearPendingDeltas();
      reportAiAction('');
      updateAssistant(payload.chatId, (item) => ({
        ...item,
        status: 'error',
        statusText: undefined,
        liveText: undefined,
        error: makeAssistantError(payload.message),
      }));
      clearActiveIf(payload.chatId);
      if (payload.code === 'AI_NOT_CONFIGURED') openSettingsRef.current('ai');
    };

    const onAborted = (payload: any) => {
      if (!payload?.chatId) return;
      clearPendingDeltas();
      reportAiAction('');
      updateAssistant(payload.chatId, (item) => ({ ...item, status: 'aborted', statusText: undefined, liveText: undefined }));
      clearActiveIf(payload.chatId);
    };

    const onDisconnect = () => {
      clearPendingDeltas();
      const active = activeRef.current;
      if (!active) return;
      reportAiAction('');
      updateAssistant(active.chatId, (item) =>
        item.status === 'running'
          ? {
              ...item,
              status: 'error',
              statusText: undefined,
              liveText: undefined,
              error: 'Connection to the server was lost, so this run was interrupted.',
            }
          : item,
      );
      markActive(null);
    };

    socket.on('chat:status', onStatus);
    socket.on('chat:delta', onDelta);
    socket.on('chat:note', onNote);
    socket.on('chat:tool_start', onToolStart);
    socket.on('chat:tool_end', onToolEnd);
    socket.on('chat:done', onDone);
    socket.on('chat:error', onError);
    socket.on('chat:aborted', onAborted);
    socket.on('disconnect', onDisconnect);

    return () => {
      clearPendingDeltas();
      socket.off('chat:status', onStatus);
      socket.off('chat:delta', onDelta);
      socket.off('chat:note', onNote);
      socket.off('chat:tool_start', onToolStart);
      socket.off('chat:tool_end', onToolEnd);
      socket.off('chat:done', onDone);
      socket.off('chat:error', onError);
      socket.off('chat:aborted', onAborted);
      socket.off('disconnect', onDisconnect);
    };
  }, [socket]);

  function handleInput(event: ChangeEvent<HTMLTextAreaElement>) {
    setInput(event.target.value);
    const el = event.target;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 168)}px`;
    if (notice) setNotice('');
  }

  function dispatchMessage(rawText: string, includeAttachments = true) {
    const baseText = rawText.trim();
    if (!baseText || activeRef.current) return;
    if (!aiConfigured) {
      openSettingsRef.current('ai');
      setNotice('Connect an AI provider first. It is free and takes about a minute.');
      return;
    }
    if (!socket || !connected) {
      setNotice('Not connected to the server yet. Wait a moment and try again.');
      return;
    }
    if (uploading) {
      setNotice('Wait for the upload to finish first.');
      return;
    }
    const attachments = includeAttachments ? uploads : [];
    const conversation = historyFromItems(itemsRef.current);
    const fullPrompt = attachments.length
      ? `${baseText}\n\nAttached files saved in the workspace (use these exact paths with Gmail tools or browser_upload):\n${attachments
          .map((file) => `- ${file.path} (${file.name}, ${formatBytes(file.size)})`)
          .join('\n')}`
      : baseText;

    const chatId = uid('chat');
    const now = Date.now();
    const userItem: UserChatItem = {
      id: uid('u'),
      role: 'user',
      content: baseText,
      attachments: attachments.length ? attachments : undefined,
      createdAt: now,
    };
    const assistantItem: AssistantChatItem = {
      id: uid('a'),
      role: 'assistant',
      chatId,
      content: '',
      tools: [],
      status: 'running',
      statusText: 'Waking up the operator…',
      createdAt: now + 1,
    };

    setItems((prev) => [...prev, userItem, assistantItem]);
    setInput('');
    setUploads([]);
    setNotice('');
    if (textareaRef.current) textareaRef.current.style.height = 'auto';
    markActive(chatId);

    socket.emit('chat:send', { chatId, prompt: fullPrompt, history: conversation }, (ack: any) => {
      if (ack?.ok) return;
      setItems((prev) =>
        prev.map((item) =>
          item.role === 'assistant' && item.chatId === chatId
            ? {
                ...item,
                status: 'error',
                statusText: undefined,
                error: ack?.error || 'Could not start the request.',
              }
            : item,
        ),
      );
      if (activeRef.current?.chatId === chatId) markActive(null);
      if (ack?.code === 'AI_NOT_CONFIGURED') openSettingsRef.current('ai');
    });
  }

  function handleSend() {
    dispatchMessage(input, true);
  }

  function handleSuggestion(prompt: string) {
    if (!aiConfigured) {
      openSettingsRef.current('ai');
      setNotice('Connect an AI provider first. It is free and takes about a minute.');
      return;
    }
    dispatchMessage(prompt, false);
  }

  function handleComposerKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      if (!activeRef.current) handleSend();
    }
  }

  function stopRun() {
    const active = activeRef.current;
    if (!active) return;
    setItems((prev) =>
      prev.map((item) =>
        item.role === 'assistant' && item.chatId === active.chatId && item.status === 'running'
          ? { ...item, statusText: 'Stopping…' }
          : item,
      ),
    );
    reportAiAction('');
    if (socket) {
      socket.emit('chat:abort', { chatId: active.chatId });
    } else {
      setItems((prev) =>
        prev.map((item) =>
          item.role === 'assistant' && item.chatId === active.chatId
            ? { ...item, status: 'aborted', statusText: undefined }
            : item,
        ),
      );
      markActive(null);
    }
  }

  function startNewChat() {
    const active = activeRef.current;
    if (active && socket) socket.emit('chat:abort', { chatId: active.chatId });
    reportAiAction('');
    markActive(null);
    setItems([]);
    setInput('');
    setUploads([]);
    setNotice('');
    clearStoredChat();
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
      textareaRef.current.focus();
    }
  }

  async function handleFilesSelected(event: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.target.files || []);
    event.target.value = '';
    if (!files.length) return;
    const room = Math.max(0, 5 - uploads.length);
    if (room === 0) {
      setNotice('You can attach up to 5 files at a time.');
      return;
    }
    const chosen = files.slice(0, room);
    if (files.length > room) setNotice('Only 5 files can be attached at a time.');
    setUploading(true);
    for (const file of chosen) {
      if (file.size > 25 * 1024 * 1024) {
        setNotice(`"${file.name}" is larger than the 25 MB limit.`);
        continue;
      }
      try {
        const form = new FormData();
        form.append('file', file);
        const result = await api<UploadedFile>('/api/uploads', { method: 'POST', formData: form });
        setUploads((prev) => [...prev, result]);
      } catch (err) {
        setNotice(err instanceof Error ? err.message : 'Upload failed.');
      }
    }
    setUploading(false);
  }

  function removeUpload(path: string) {
    setUploads((prev) => prev.filter((file) => file.path !== path));
  }

  const showEmpty = items.length === 0;
  const running = activeChatId !== null;
  // Compact status line shown above the floating composer in full-screen live view.
  const lastAssistant = [...items].reverse().find((item): item is AssistantChatItem => item.role === 'assistant');
  const focusHud = !lastAssistant
    ? ''
    : lastAssistant.status === 'running'
      ? lastAssistant.statusText || (lastAssistant.tools.length ? 'AI is using tools…' : 'AI is working…')
      : lastAssistant.status === 'error'
        ? `AI error: ${lastAssistant.error || 'Something went wrong.'}`
        : lastAssistant.content || '';

  return (
    <section className="chat-panel">
      <div className="chat-head">
        <div className="chat-head-title">
          <span className="panel-kicker">Mission control</span>
          <span className="chat-live">
            <span className={`live-dot ${running ? 'is-busy' : ''}`} />
            {running ? 'AI is working' : connected || !socket ? 'Operator ready' : 'Reconnecting…'}
          </span>
        </div>
        <button
          type="button"
          className="btn btn-ghost btn-small"
          onClick={startNewChat}
          disabled={showEmpty && !running}
          title="Start a new conversation"
        >
          <Plus size={14} /> New chat
        </button>
      </div>

      <div className="chat-messages" ref={scrollRef}>
        {showEmpty ? (
          <div className="chat-empty">
            <div className="empty-mark">
              <BrandMark size="lg" />
            </div>
            <span className="eyebrow">Your AI operator</span>
            <h2>
              What should I <em>handle?</em>
            </h2>
            <p className="empty-lead">
              I can search the web in the live browser, build websites and code in the coding sandbox, run commands in
              my terminal, make images, review videos, and take care of Gmail. Tell me what you need.
            </p>
            <div className="suggestions">
              {SUGGESTIONS.map((suggestion) => {
                const Icon = suggestion.icon;
                return (
                  <button
                    type="button"
                    className="suggestion"
                    key={suggestion.title}
                    onClick={() => handleSuggestion(suggestion.prompt)}
                  >
                    <span className="suggestion-icon">
                      <Icon size={17} />
                    </span>
                    <span className="suggestion-copy">
                      <strong>{suggestion.title}</strong>
                      <span>{suggestion.desc}</span>
                    </span>
                    <ArrowRight size={15} className="suggestion-arrow" />
                  </button>
                );
              })}
            </div>

            {(!aiConfigured || !gmailConnected) && (
              <div className="setup-card">
                <div className="setup-card-head">
                  <strong>Finish setup</strong>
                  <span>Free · about 2 minutes</span>
                </div>
                <div className="setup-row">
                  <span className={`setup-step ${aiConfigured ? 'done' : ''}`}>
                    {aiConfigured ? <Check size={13} /> : '1'}
                  </span>
                  <div className="setup-copy">
                    <strong>AI operator {aiConfigured ? '' : '(required)'}</strong>
                    <span>
                      {aiConfigured
                        ? `${providerLabel(status?.ai.provider)} · ${status?.ai.model}`
                        : 'Connect Free AI, Google Gemini, OpenRouter Free, or local Ollama.'}
                    </span>
                  </div>
                  {aiConfigured ? (
                    <span className="setup-done-label">Ready</span>
                  ) : (
                    <button type="button" className="btn btn-small btn-dark" onClick={() => onOpenSettings('ai')}>
                      Connect AI
                    </button>
                  )}
                </div>
                <div className="setup-row">
                  <span className={`setup-step ${gmailConnected ? 'done' : ''}`}>
                    {gmailConnected ? <Check size={13} /> : '2'}
                  </span>
                  <div className="setup-copy">
                    <strong>Gmail {gmailConnected ? '' : '(optional)'}</strong>
                    <span>
                      {gmailConnected
                        ? `Connected as ${status?.gmail.email || 'your account'}`
                        : 'Sign in with Google, use an app password, or sign in inside the browser.'}
                    </span>
                  </div>
                  {gmailConnected ? (
                    <span className="setup-done-label">Ready</span>
                  ) : (
                    <button type="button" className="btn btn-small btn-ghost" onClick={() => onOpenSettings('gmail')}>
                      Connect Gmail
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        ) : (
          items.map((item) =>
            item.role === 'user' ? (
              <div className="msg msg-user" key={item.id}>
                <div className="user-bubble">
                  <div className="user-text">{item.content}</div>
                  {item.attachments && item.attachments.length > 0 && (
                    <div className="user-attachments">
                      {item.attachments.map((file) => (
                        <span className="user-attachment" key={file.path}>
                          <FileText size={12} /> {file.name}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            ) : (
              <div className="msg msg-assistant" key={item.id}>
                <div className="assistant-avatar">
                  <BrandMark size="sm" />
                </div>
                <div className="assistant-main">
                  {item.notes && item.notes.length > 0 && (
                    <div className="assistant-notes">
                      {item.notes.map((note, index) => (
                        <div className="assistant-note" key={`${item.id}-note-${index}`}>
                          <Markdown content={note} />
                        </div>
                      ))}
                    </div>
                  )}

                  {item.tools.length > 0 && (
                    <div className="tool-stack">
                      {item.tools.map((tool) => (
                        <ToolActivityCard key={tool.callId} tool={tool} />
                      ))}
                    </div>
                  )}

                  {item.status === 'running' && (
                    <div className="run-status">
                      <Loader2 size={14} className="spin" />
                      <span>{item.statusText || 'Working on it…'}</span>
                      {activeChatId === item.chatId && (
                        <button type="button" className="watch-live" onClick={onViewBrowser}>
                          <Monitor size={13} /> Watch live
                        </button>
                      )}
                    </div>
                  )}

                  {item.status === 'running' && item.liveText && (
                    <div className="assistant-live">
                      <Markdown content={item.liveText} />
                      <span className="stream-caret" aria-hidden="true" />
                    </div>
                  )}

                  {item.content && <Markdown content={item.content} />}

                  {item.status === 'error' && item.error && (
                    <div className="run-error" role="alert">
                      <AlertCircle size={17} />
                      <div>
                        <strong>I couldn&apos;t finish that.</strong>
                        <p>{item.error}</p>
                        <button type="button" className="run-error-link" onClick={() => onOpenSettings('ai')}>
                          Open AI settings
                        </button>
                      </div>
                    </div>
                  )}

                  {item.status === 'aborted' && (
                    <div className="run-note">
                      {item.content ? 'Stopped.' : 'Stopped before I could finish.'}
                    </div>
                  )}
                </div>
              </div>
            ),
          )
        )}
      </div>

      <div className="focus-hud" aria-live="polite">
        {focusHud}
      </div>

      <div className="composer-area">
        {notice && (
          <div className="composer-notice" role="alert">
            <AlertCircle size={14} />
            <span>{notice}</span>
          </div>
        )}
        <div className={`composer ${running ? 'is-running' : ''}`}>
          {(uploads.length > 0 || uploading) && (
            <div className="attachment-row">
              {uploads.map((file) => (
                <span className="attachment-chip" key={file.path} title={file.path}>
                  <FileText size={12} />
                  <span className="attachment-name">{file.name}</span>
                  <button
                    type="button"
                    onClick={() => removeUpload(file.path)}
                    aria-label={`Remove ${file.name}`}
                  >
                    <X size={12} />
                  </button>
                </span>
              ))}
              {uploading && (
                <span className="attachment-chip is-uploading">
                  <Loader2 size={12} className="spin" /> Uploading…
                </span>
              )}
            </div>
          )}
          <textarea
            ref={textareaRef}
            rows={1}
            value={input}
            onChange={handleInput}
            onKeyDown={handleComposerKeyDown}
            placeholder={aiConfigured ? 'Ask your AI operator to do something…' : 'Connect an AI to start…'}
            aria-label="Message your AI operator"
          />
          <div className="composer-bar">
            <div className="composer-left">
              <input
                ref={fileRef}
                type="file"
                multiple
                className="visually-hidden"
                onChange={handleFilesSelected}
                aria-label="Choose files to attach"
              />
              <button
                type="button"
                className="composer-icon-btn"
                onClick={() => fileRef.current?.click()}
                disabled={uploading || running || uploads.length >= 5}
                title="Attach files (for Gmail or browser uploads)"
                aria-label="Attach files"
              >
                <Paperclip size={17} />
              </button>
              <span className="composer-model">
                {aiConfigured
                  ? `${providerLabel(status?.ai.provider)} · ${status?.ai.vision ? 'vision' : 'text'}`
                  : 'No AI connected'}
              </span>
            </div>
            {running ? (
              <button
                type="button"
                className="send-button stop-button"
                onClick={stopRun}
                title="Stop the current run"
                aria-label="Stop the current run"
              >
                <Square size={13} fill="currentColor" />
              </button>
            ) : (
              <button
                type="button"
                className="send-button"
                onClick={handleSend}
                disabled={!input.trim() || uploading || (Boolean(socket) && !connected)}
                title="Send"
                aria-label="Send message"
              >
                <ArrowUp size={18} />
              </button>
            )}
          </div>
        </div>
        <div className="composer-foot">
          The AI acts in the live browser, Gmail, and coding workspace. Check important results before you rely on them.
        </div>
      </div>
    </section>
  );
}
