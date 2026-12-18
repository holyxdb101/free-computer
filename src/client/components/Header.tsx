import { Activity as ActivityPulse, Bot, Code2, Mail, MessageSquare, Monitor, Plug, Settings } from 'lucide-react';
import type { StatusResponse } from '../../shared/types';
import { truncateMiddle } from '../utils';
import { BrandMark } from './BrandMark';
import type { SettingsTab } from '../types';

interface HeaderProps {
  status: StatusResponse | null;
  aiActive: boolean;
  mobilePane: 'chat' | 'browser' | 'code' | 'activity';
  onPaneChange: (pane: 'chat' | 'browser' | 'code' | 'activity') => void;
  onOpenSettings: (tab: SettingsTab) => void;
}

export function Header({ status, aiActive, mobilePane, onPaneChange, onOpenSettings }: HeaderProps) {
  const aiConfigured = Boolean(status?.ai.configured);
  const gmailConnected = Boolean(status?.gmail.connected);
  const aiLabel = aiConfigured ? truncateMiddle(status?.ai.model || 'AI ready', 24) : 'Connect AI';
  const gmailLabel = gmailConnected
    ? status?.gmail.email
      ? truncateMiddle(status.gmail.email, 24)
      : 'Gmail connected'
    : 'Connect Gmail';

  return (
    <header className="app-header">
      <div className="header-brand">
        <BrandMark size="md" />
        <div className="header-brand-text">
          <span className="header-brand-name">Free Computer</span>
          <span className="header-brand-sub">AI browser · Gmail · Code · MCP</span>
        </div>
      </div>

      <div className="pane-switch" role="tablist" aria-label="Mobile view">
        <button
          type="button"
          role="tab"
          aria-selected={mobilePane === 'chat'}
          className={mobilePane === 'chat' ? 'active' : ''}
          onClick={() => onPaneChange('chat')}
        >
          <MessageSquare size={14} /> Chat
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={mobilePane === 'browser'}
          className={mobilePane === 'browser' ? 'active' : ''}
          onClick={() => onPaneChange('browser')}
        >
          <Monitor size={14} /> Browser
          {aiActive && <span className="pane-live-dot" aria-label="AI is using the browser" />}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={mobilePane === 'code'}
          className={mobilePane === 'code' ? 'active' : ''}
          onClick={() => onPaneChange('code')}
        >
          <Code2 size={14} /> Code
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={mobilePane === 'activity'}
          className={mobilePane === 'activity' ? 'active' : ''}
          onClick={() => onPaneChange('activity')}
        >
          <ActivityPulse size={14} /> Activity
        </button>
      </div>

      <div className="header-actions">
        <button
          type="button"
          className={`chip ${aiConfigured ? 'chip-ok' : 'chip-warn'}`}
          onClick={() => onOpenSettings('ai')}
          title={aiConfigured ? `AI connected: ${status?.ai.model}` : 'Connect an AI provider'}
        >
          <span className="chip-dot" />
          <Bot size={14} />
          <span className="chip-text">{aiLabel}</span>
        </button>
        <button
          type="button"
          className={`chip ${gmailConnected ? 'chip-ok' : 'chip-idle'}`}
          onClick={() => onOpenSettings('gmail')}
          title={gmailConnected ? `Gmail connected as ${status?.gmail.email || ''}` : 'Connect Gmail'}
        >
          <span className="chip-dot" />
          <Mail size={14} />
          <span className="chip-text">{gmailLabel}</span>
        </button>
        <button
          type="button"
          className="icon-button header-icon"
          onClick={() => onOpenSettings('mcp')}
          title="MCP & setup"
          aria-label="MCP and setup"
        >
          <Plug size={18} />
        </button>
        <button
          type="button"
          className="icon-button header-icon"
          onClick={() => onOpenSettings('ai')}
          title="Settings"
          aria-label="Open settings"
        >
          <Settings size={18} />
        </button>
      </div>
    </header>
  );
}
