import {
  Activity as ActivityPulse,
  AlertCircle,
  Bot,
  Check,
  Code2,
  Globe,
  Loader2,
  Mail,
  MessageSquare,
  Plug,
  Sparkles,
  SquareTerminal,
} from 'lucide-react';
import type { ActivityEntry, ActivityKind, BrowserState, StatusResponse } from '../../shared/types';
import { describeTool, formatBytes, formatDuration, hostOf } from '../utils';

interface ActivityPanelProps {
  activity: ActivityEntry[];
  browserState: BrowserState;
  status: StatusResponse | null;
  aiActive: boolean;
  connected: boolean;
}

function iconFor(entry: ActivityEntry) {
  const name = entry.tool || '';
  if (name.startsWith('gmail_')) return <Mail size={14} />;
  if (name.startsWith('terminal_') || name === 'sandbox_preview') return <SquareTerminal size={14} />;
  if (name.startsWith('file_')) return <Code2 size={14} />;
  if (name.startsWith('browser_')) return <Globe size={14} />;
  if (name === 'generate_image' || name === 'youtube_transcript') return <Sparkles size={14} />;
  switch (entry.kind) {
    case 'browser':
      return <Globe size={14} />;
    case 'gmail':
      return <Mail size={14} />;
    case 'code':
      return <Code2 size={14} />;
    case 'creative':
      return <Sparkles size={14} />;
    case 'chat':
      return <MessageSquare size={14} />;
    case 'error':
      return <AlertCircle size={14} />;
    default:
      return <ActivityPulse size={14} />;
  }
}

function kindLabel(kind: ActivityKind): string {
  switch (kind) {
    case 'browser':
      return 'Browser';
    case 'gmail':
      return 'Gmail';
    case 'code':
      return 'Code';
    case 'creative':
      return 'Creative';
    case 'chat':
      return 'Chat';
    case 'error':
      return 'Error';
    default:
      return 'System';
  }
}

function activityText(entry: ActivityEntry): string {
  if (entry.tool && entry.status === 'running') return describeTool(entry.tool, entry.args || {});
  return entry.text;
}

export function ActivityPanel({ activity, browserState, status, aiActive, connected }: ActivityPanelProps) {
  const ordered = [...activity].reverse();
  const activeTab = browserState.tabs.find((tab) => tab.id === browserState.activeTabId) || browserState.tabs.find((tab) => tab.active);
  const browserLine = browserState.error
    ? 'Error'
    : browserState.ready
      ? `${browserState.tabs.length} tab${browserState.tabs.length === 1 ? '' : 's'}`
      : 'Starting…';
  const browserSub = browserState.error
    ? browserState.error
    : activeTab?.url
      ? hostOf(activeTab.url)
      : browserState.ready
        ? 'New Tab'
        : 'Chromium is booting';
  const workspace = status?.workspace;
  const ai = status?.ai;
  const gmail = status?.gmail;
  let mcpHost = 'MCP server';
  if (status?.mcpUrl) {
    try {
      mcpHost = `${new URL(status.mcpUrl).host}/mcp`;
    } catch {
      mcpHost = status.mcpUrl;
    }
  }

  return (
    <section className="activity-panel">
      <div className="activity-top">
        <div>
          <span className="panel-kicker">Operator log</span>
          <h2>Everything the computer is doing</h2>
        </div>
        <span className="activity-live" aria-live="polite">
          <span className={`live-dot ${aiActive ? 'is-busy' : ''}`} />
          {!connected ? 'Reconnecting…' : aiActive ? 'AI working' : 'Live'}
        </span>
      </div>

      <div className="activity-status-grid">
        <div className={`activity-stat ${browserState.error ? 'is-bad' : browserState.ready ? 'is-ok' : ''}`}>
          <span className="activity-stat-icon">
            <Globe size={14} />
          </span>
          <div>
            <span className="activity-stat-label">Browser</span>
            <strong>{browserLine}</strong>
            <small title={browserSub}>{browserSub}</small>
          </div>
        </div>
        <div className={`activity-stat ${ai?.configured ? 'is-ok' : 'is-warn'}`}>
          <span className="activity-stat-icon">
            <Bot size={14} />
          </span>
          <div>
            <span className="activity-stat-label">AI operator</span>
            <strong>{ai?.configured ? ai.model : 'Not connected'}</strong>
            <small>{ai?.configured ? `${ai.provider} · ${ai.vision ? 'vision on' : 'text only'}` : 'Open Settings → AI'}</small>
          </div>
        </div>
        <div className={`activity-stat ${gmail?.connected ? 'is-ok' : ''}`}>
          <span className="activity-stat-icon">
            <Mail size={14} />
          </span>
          <div>
            <span className="activity-stat-label">Gmail</span>
            <strong>{gmail?.connected ? gmail.email || 'Connected' : 'Not connected'}</strong>
            <small>{gmail?.connected ? (gmail.method === 'app-password' ? 'App password' : 'Google sign-in') : 'Sign in with Google or app password'}</small>
          </div>
        </div>
        <div className="activity-stat">
          <span className="activity-stat-icon">
            <Code2 size={14} />
          </span>
          <div>
            <span className="activity-stat-label">Workspace</span>
            <strong>{workspace ? `${workspace.files} file${workspace.files === 1 ? '' : 's'}` : 'Ready'}</strong>
            <small>
              {workspace
                ? `${workspace.folders} folder${workspace.folders === 1 ? '' : 's'} · ${formatBytes(workspace.bytes) || '0 B'}${workspace.truncated ? ' · list shortened' : ''}`
                : 'Coding sandbox and terminal'}
            </small>
          </div>
        </div>
        <div className="activity-stat">
          <span className="activity-stat-icon">
            <Plug size={14} />
          </span>
          <div>
            <span className="activity-stat-label">MCP</span>
            <strong>{status?.toolCount ?? 0} tools</strong>
            <small title={status?.mcpUrl}>{mcpHost}</small>
          </div>
        </div>
      </div>

      <div className="activity-list-head">
        <ActivityPulse size={14} />
        <span>Live activity</span>
        <span className="activity-count">{activity.length}</span>
        <span className="activity-list-note">Chat, browser, files, terminal, Gmail, and MCP clients</span>
      </div>

      {ordered.length === 0 ? (
        <div className="activity-empty">
          <div className="activity-empty-icon">
            <ActivityPulse size={20} />
          </div>
          <strong>Nothing yet</strong>
          <p>Ask the AI to do something, use the browser or terminal, or connect an MCP client. Every action will appear here with its result.</p>
        </div>
      ) : (
        <ol className="activity-list" aria-live="polite">
          {ordered.map((entry) => (
            <li key={entry.id} className={`activity-item kind-${entry.kind} ${entry.status || ''}`}>
              <span className="activity-icon" title={kindLabel(entry.kind)}>
                {iconFor(entry)}
              </span>
              <div className="activity-main">
                <div className="activity-text">{activityText(entry)}</div>
                <div className="activity-meta">
                  <span>{kindLabel(entry.kind)}</span>
                  <span>{new Date(entry.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</span>
                  {entry.tool && <code>{entry.tool}</code>}
                  {entry.status && entry.status !== 'running' && typeof entry.durationMs === 'number' && (
                    <span>{formatDuration(entry.durationMs)}</span>
                  )}
                </div>
              </div>
              {entry.status === 'running' && <Loader2 size={14} className="spin activity-spinner" aria-label="Running" />}
              {entry.status === 'done' && <Check size={14} className="activity-ok" aria-label="Done" />}
              {entry.status === 'error' && <AlertCircle size={14} className="activity-fail" aria-label="Failed" />}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
