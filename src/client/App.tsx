import { memo, useCallback, useEffect, useState } from 'react';
import { io, type Socket } from 'socket.io-client';
import { Activity as ActivityPulse, Code2, Monitor } from 'lucide-react';
import type { ActivityEntry, BrowserLogEvent, BrowserState, StatusResponse } from '../shared/types';
import { ApiError, api, clearStoredToken, getStoredToken, setStoredToken } from './api';
import { uid } from './utils';
import type { SettingsTab, ToastItem } from './types';
import { ActivityPanel } from './components/ActivityPanel';
import { BrandMark } from './components/BrandMark';
import { BrowserPanel } from './components/BrowserPanel';
import { ChatPanel } from './components/ChatPanel';
import { CodePanel } from './components/CodePanel';
import { Header } from './components/Header';
import { LoginScreen } from './components/LoginScreen';
import { SettingsPanel } from './components/SettingsPanel';
import { Toasts } from './components/Toasts';

const EMPTY_BROWSER_STATE: BrowserState = {
  tabs: [],
  activeTabId: null,
  ready: false,
  starting: false,
  error: null,
};

// Keep the chat, code, header, and activity panes from re-rendering on browser
// state changes. Live frames are handled inside BrowserPanel and painted to a
// canvas, so they never re-render the rest of the app.
const MemoHeader = memo(Header);
const MemoChatPanel = memo(ChatPanel);
const MemoCodePanel = memo(CodePanel);
const MemoActivityPanel = memo(ActivityPanel);
const MemoSettingsPanel = memo(SettingsPanel);

export function App() {
  const [token, setTokenState] = useState<string>(() => getStoredToken());
  const [status, setStatus] = useState<StatusResponse | null>(null);
  const [statusLoading, setStatusLoading] = useState<boolean>(() => Boolean(getStoredToken()));

  const [socket, setSocket] = useState<Socket | null>(null);
  const [connected, setConnected] = useState(false);
  const [browserState, setBrowserState] = useState<BrowserState>(EMPTY_BROWSER_STATE);
  const [aiActive, setAiActive] = useState(false);
  const [aiAction, setAiAction] = useState('');
  const [activity, setActivity] = useState<ActivityEntry[]>([]);

  const [mobilePane, setMobilePane] = useState<'chat' | 'browser' | 'code' | 'activity'>('chat');
  const [rightView, setRightView] = useState<'browser' | 'code' | 'activity'>('browser');
  const [browserFocus, setBrowserFocus] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('ai');

  const [toasts, setToasts] = useState<ToastItem[]>([]);

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((toast) => toast.id !== id));
  }, []);

  const notify = useCallback((message: string, kind: ToastItem['kind'] = 'info') => {
    const id = uid('toast');
    setToasts((prev) => [...prev.slice(-3), { id, message, kind }]);
    window.setTimeout(
      () => setToasts((prev) => prev.filter((toast) => toast.id !== id)),
      kind === 'error' ? 7000 : 3800,
    );
  }, []);

  const refreshStatus = useCallback(async () => {
    if (!getStoredToken()) return;
    try {
      const next = await api<StatusResponse>('/api/status');
      setStatus(next);
    } catch {
      // Auth failures are handled by the global "unauthorized" event.
    }
  }, []);

  // Load status whenever the access key changes.
  useEffect(() => {
    if (!token) {
      setStatus(null);
      setStatusLoading(false);
      return undefined;
    }
    let cancelled = false;
    setStatusLoading(true);
    api<StatusResponse>('/api/status')
      .then((next) => {
        if (!cancelled) setStatus(next);
      })
      .catch((err) => {
        if (cancelled) return;
        if (err instanceof ApiError && err.status === 401) return;
        notify(err instanceof Error ? err.message : 'Could not load app status.', 'error');
      })
      .finally(() => {
        if (!cancelled) setStatusLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [token, notify]);

  function handleLogin(newToken: string) {
    setStoredToken(newToken);
    setStatusLoading(true);
    setTokenState(newToken);
  }

  // Log out if any API call reports an invalid access key.
  useEffect(() => {
    const onUnauthorized = () => {
      clearStoredToken();
      setTokenState('');
      setSocket(null);
      setConnected(false);
      setBrowserState(EMPTY_BROWSER_STATE);
      setAiActive(false);
      setAiAction('');
      setActivity([]);
      setSettingsOpen(false);
      setStatus(null);
      setStatusLoading(false);
    };
    window.addEventListener('freecomputer:unauthorized', onUnauthorized);
    return () => window.removeEventListener('freecomputer:unauthorized', onUnauthorized);
  }, []);

  // Socket.IO connection: browser live view, browser commands, and chat events.
  useEffect(() => {
    if (!token) {
      setSocket(null);
      setConnected(false);
      return undefined;
    }

    const nextSocket = io({
      auth: { token },
      transports: ['websocket', 'polling'],
      reconnectionAttempts: Infinity,
      reconnectionDelay: 700,
      reconnectionDelayMax: 5000,
    });
    setSocket(nextSocket);
    setConnected(nextSocket.connected);
    setBrowserState(EMPTY_BROWSER_STATE);

    const onConnect = () => {
      setConnected(true);
      void refreshStatus();
    };
    const onDisconnect = () => {
      setConnected(false);
    };
    const onConnectError = (err: Error) => {
      setConnected(false);
      if (/unauthori[sz]ed/i.test(err?.message || '')) {
        clearStoredToken();
        setTokenState('');
      }
    };
    const onBrowserState = (next: BrowserState) => {
      setBrowserState(next);
    };
    const onBrowserEvent = (event: BrowserLogEvent) => {
      if (!event || !event.message) return;
      if (event.type === 'error') notify(event.message, 'error');
      else if (event.type === 'download') notify(`Download: ${event.message}`, 'success');
      else if (event.type === 'popup') notify(event.message, 'info');
    };
    const onActivityList = (list: ActivityEntry[]) => {
      if (!Array.isArray(list)) return;
      setActivity(list.filter((item) => item && typeof item.id === 'string').slice(-120));
    };
    const onActivityNew = (entry: ActivityEntry) => {
      if (!entry || typeof entry.id !== 'string') return;
      setActivity((prev) => {
        const index = prev.findIndex((item) => item.id === entry.id);
        if (index >= 0) {
          const next = prev.slice();
          next[index] = entry;
          return next;
        }
        return [...prev.slice(-149), entry];
      });
    };

    nextSocket.on('connect', onConnect);
    nextSocket.on('disconnect', onDisconnect);
    nextSocket.on('connect_error', onConnectError);
    nextSocket.on('browser:state', onBrowserState);
    nextSocket.on('browser:event', onBrowserEvent);
    nextSocket.on('activity:list', onActivityList);
    nextSocket.on('activity:new', onActivityNew);

    return () => {
      nextSocket.off('connect', onConnect);
      nextSocket.off('disconnect', onDisconnect);
      nextSocket.off('connect_error', onConnectError);
      nextSocket.off('browser:state', onBrowserState);
      nextSocket.off('browser:event', onBrowserEvent);
      nextSocket.off('activity:list', onActivityList);
      nextSocket.off('activity:new', onActivityNew);
      nextSocket.disconnect();
      setConnected(false);
      setSocket((current) => (current === nextSocket ? null : current));
    };
  }, [token, refreshStatus, notify]);

  // Tell the server when the live browser panel is on screen. The server starts
  // Chromium on demand and streams frames only to viewers. This keeps chat typing
  // smooth and saves CPU on small free hosts.
  useEffect(() => {
    if (!socket) return undefined;
    const media = typeof window.matchMedia === 'function' ? window.matchMedia('(min-width: 981px)') : null;
    const sendWatch = () => {
      const desktop = media ? media.matches : true;
      const watching = document.visibilityState !== 'hidden' && rightView === 'browser' && (desktop || mobilePane === 'browser');
      if (socket.connected) socket.emit('browser:watch', { watching });
    };
    sendWatch();
    socket.on('connect', sendWatch);
    document.addEventListener('visibilitychange', sendWatch);
    media?.addEventListener?.('change', sendWatch);
    return () => {
      socket.off('connect', sendWatch);
      document.removeEventListener('visibilitychange', sendWatch);
      media?.removeEventListener?.('change', sendWatch);
      if (socket.connected) socket.emit('browser:watch', { watching: false });
    };
  }, [socket, rightView, mobilePane]);

  const openSettings = useCallback((tab: SettingsTab) => {
    setSettingsTab(tab);
    setSettingsOpen(true);
  }, []);

  const closeSettings = useCallback(() => {
    setSettingsOpen(false);
  }, []);

  // Full-screen live browser view. The chat composer stays as a small floating bar,
  // so you can prompt the AI while you watch it work.
  const toggleBrowserFocus = useCallback(() => {
    setBrowserFocus((current) => !current);
    setRightView('browser');
    setMobilePane('browser');
  }, []);

  // After "Sign in with mcp.gd", the callback page returns with ?mcpGd=connected|error.
  useEffect(() => {
    if (!token) return;
    let url: URL;
    try {
      url = new URL(window.location.href);
    } catch {
      return;
    }
    const result = url.searchParams.get('mcpGd');
    if (!result) return;
    const message = url.searchParams.get('message') || '';
    url.searchParams.delete('mcpGd');
    url.searchParams.delete('message');
    window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
    if (result === 'connected') {
      notify('mcp.gd connected', 'success');
      void refreshStatus();
    } else if (result === 'error') {
      notify(message || 'mcp.gd sign-in failed.', 'error');
    }
    openSettings('memory');
  }, [token, notify, refreshStatus, openSettings]);

  const viewBrowser = useCallback(() => {
    setRightView('browser');
    setMobilePane('browser');
  }, []);

  const handlePaneChange = useCallback((pane: 'chat' | 'browser' | 'code' | 'activity') => {
    setMobilePane(pane);
    if (pane !== 'chat') setRightView(pane);
  }, []);

  const handleRightViewChange = useCallback((view: 'browser' | 'code' | 'activity') => {
    setRightView(view);
    setMobilePane((current) => (current === 'chat' ? current : view));
  }, []);

  // Open a page in the virtual browser (used by the "Use Gmail in the browser" shortcut).
  const openInBrowser = useCallback(
    (url: string) => {
      setSettingsOpen(false);
      setRightView('browser');
      setMobilePane('browser');
      if (socket) {
        socket.emit('browser:command', { action: 'navigate', input: url }, (ack: any) => {
          if (!ack?.ok) notify(ack?.error || 'Could not open that page in the virtual browser.', 'error');
        });
      }
    },
    [socket, notify],
  );

  if (!token) {
    return (
      <>
        <LoginScreen onLogin={handleLogin} />
        <Toasts toasts={toasts} onDismiss={dismissToast} />
      </>
    );
  }

  if (!status && statusLoading) {
    return (
      <div className="boot-screen">
        <div className="boot-orb" aria-hidden="true">
          <span />
          <span />
          <span />
        </div>
        <strong>Waking up your operator…</strong>
      </div>
    );
  }

  return (
    <div className={`app-root${browserFocus ? ' is-browser-focus' : ''}`}>
      <MemoHeader
        status={status}
        aiActive={aiActive}
        mobilePane={mobilePane}
        onPaneChange={handlePaneChange}
        onOpenSettings={openSettings}
      />

      <main className="workspace">
        <div className={`pane pane-chat ${mobilePane === 'chat' ? 'is-mobile-active' : ''}`}>
          <MemoChatPanel
            socket={socket}
            connected={connected}
            status={status}
            onOpenSettings={openSettings}
            onAiActiveChange={setAiActive}
            onAiActionChange={setAiAction}
            onViewBrowser={viewBrowser}
          />
        </div>
        <div className={`pane pane-browser pane-right ${mobilePane !== 'chat' ? 'is-mobile-active' : ''}`}>
          <div className="right-view-tabs" role="tablist" aria-label="Right panel">
            <button
              type="button"
              role="tab"
              aria-selected={rightView === 'browser'}
              className={rightView === 'browser' ? 'active' : ''}
              onClick={() => handleRightViewChange('browser')}
            >
              <Monitor size={14} /> Virtual browser
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={rightView === 'code'}
              className={rightView === 'code' ? 'active' : ''}
              onClick={() => handleRightViewChange('code')}
            >
              <Code2 size={14} /> Code studio
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={rightView === 'activity'}
              className={rightView === 'activity' ? 'active' : ''}
              onClick={() => handleRightViewChange('activity')}
            >
              <ActivityPulse size={14} /> Activity
              {activity.some((entry) => entry.status === 'running') && <span className="tab-live-dot" aria-label="A tool is running" />}
            </button>
          </div>
          <div className={`right-view ${rightView === 'browser' ? 'is-active' : ''}`}>
            <BrowserPanel
              socket={socket}
              connected={connected}
              state={browserState}
              aiActive={aiActive}
              aiAction={aiAction}
              focus={browserFocus}
              onToggleFocus={toggleBrowserFocus}
            />
          </div>
          <div className={`right-view ${rightView === 'code' ? 'is-active' : ''}`}>
            <MemoCodePanel active={rightView === 'code'} token={token} aiActive={aiActive} notify={notify} />
          </div>
          <div className={`right-view ${rightView === 'activity' ? 'is-active' : ''}`}>
            <MemoActivityPanel
              activity={activity}
              browserState={browserState}
              status={status}
              aiActive={aiActive}
              connected={connected}
            />
          </div>
        </div>
      </main>

      <MemoSettingsPanel
        open={settingsOpen}
        initialTab={settingsTab}
        onClose={closeSettings}
        status={status}
        token={token}
        refreshStatus={refreshStatus}
        notify={notify}
        onOpenBrowser={openInBrowser}
      />

      <Toasts toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
}
