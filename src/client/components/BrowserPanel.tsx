import {
  useEffect,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type CompositionEvent as ReactCompositionEvent,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import type { Socket } from 'socket.io-client';
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  Globe,
  Home,
  Keyboard,
  Loader2,
  Maximize2,
  Minimize2,
  Plus,
  RotateCw,
  Sparkles,
  WifiOff,
  X,
} from 'lucide-react';
import type { BrowserFrame, BrowserState } from '../../shared/types';
import { clamp, hostOf } from '../utils';

type Engine = 'duckduckgo' | 'google' | 'bing' | 'youtube' | 'news';

const ENGINES: { value: Engine; label: string }[] = [
  { value: 'duckduckgo', label: 'DuckDuckGo' },
  { value: 'google', label: 'Google' },
  { value: 'bing', label: 'Bing' },
  { value: 'youtube', label: 'YouTube' },
  { value: 'news', label: 'News' },
];

const SPECIAL_KEYS = new Set([
  'Enter',
  'Backspace',
  'Delete',
  'Tab',
  'Escape',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'PageUp',
  'PageDown',
  'Insert',
]);

function initialEngine(): Engine {
  try {
    const saved = localStorage.getItem('freecomputer.engine.v1');
    if (saved && ENGINES.some((item) => item.value === saved)) return saved as Engine;
  } catch {
    // Ignore storage errors.
  }
  return 'duckduckgo';
}

interface BrowserPanelProps {
  socket: Socket | null;
  connected: boolean;
  state: BrowserState;
  aiActive: boolean;
  aiAction?: string;
  focus: boolean;
  onToggleFocus: () => void;
}

export function BrowserPanel({ socket, connected, state, aiActive, aiAction, focus, onToggleFocus }: BrowserPanelProps) {
  const [address, setAddress] = useState('');
  const [addressFocused, setAddressFocused] = useState(false);
  const [engine, setEngine] = useState<Engine>(() => initialEngine());
  const [keyboardActive, setKeyboardActive] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hasFrame, setHasFrame] = useState(false);

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const hasFrameRef = useRef(false);
  const activeTabIdRef = useRef<number | null>(state.activeTabId);
  activeTabIdRef.current = state.activeTabId;
  const keyRef = useRef<HTMLTextAreaElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const omniboxRef = useRef<HTMLInputElement>(null);
  const composingRef = useRef(false);
  const wheelAccum = useRef({ dx: 0, dy: 0 });
  const wheelTimer = useRef<number | null>(null);
  const errorTimer = useRef<number | null>(null);
  const touch = useRef<{ id: number; lastX: number; lastY: number; moved: boolean } | null>(null);
  const lastTouchAt = useRef(0);
  const lastTapAt = useRef(0);

  const activeTab = state.tabs.find((tab) => tab.id === state.activeTabId) || state.tabs.find((tab) => tab.active) || null;

  useEffect(() => {
    if (!addressFocused) setAddress(activeTab?.url || '');
  }, [activeTab?.url, activeTab?.id, addressFocused]);

  useEffect(() => {
    return () => {
      if (wheelTimer.current !== null) window.clearTimeout(wheelTimer.current);
      if (errorTimer.current !== null) window.clearTimeout(errorTimer.current);
    };
  }, []);

  // Escape leaves the full-screen live view (unless you are typing in the page or a prompt box).
  useEffect(() => {
    if (!focus) return undefined;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      const target = event.target as HTMLElement | null;
      const tag = target?.tagName || '';
      if (tag === 'TEXTAREA' || tag === 'INPUT' || tag === 'SELECT') return;
      onToggleFocus();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [focus, onToggleFocus]);

  // Live frames are painted onto a canvas instead of swapping an <img> source.
  // The canvas keeps the last picture while the next frame decodes (no flashing),
  // and when frames arrive faster than they decode, only the newest one is drawn.
  useEffect(() => {
    if (!socket) return undefined;
    let disposed = false;
    let busy = false;
    let pending: BrowserFrame | null = null;

    const draw = (frame: BrowserFrame) => {
      const canvas = canvasRef.current;
      if (!canvas) {
        busy = false;
        return;
      }
      const img = new Image();
      img.decoding = 'async';
      img.onload = () => {
        if (disposed) return;
        const w = img.naturalWidth || 1152;
        const h = img.naturalHeight || 720;
        if (canvas.width !== w || canvas.height !== h) {
          canvas.width = w;
          canvas.height = h;
        }
        const ctx = canvas.getContext('2d', { alpha: false });
        if (ctx) {
          try {
            ctx.drawImage(img, 0, 0, w, h);
          } catch {
            // A single bad frame must not stop the live view.
          }
          if (!hasFrameRef.current) {
            hasFrameRef.current = true;
            setHasFrame(true);
          }
        }
        busy = false;
        if (pending && !disposed) {
          const next = pending;
          pending = null;
          busy = true;
          draw(next);
        }
      };
      img.onerror = () => {
        busy = false;
        if (!disposed && pending) {
          const next = pending;
          pending = null;
          busy = true;
          draw(next);
        }
      };
      img.src = `data:image/jpeg;base64,${frame.jpeg}`;
    };

    const onFrame = (next: BrowserFrame) => {
      if (!next || typeof next.jpeg !== 'string' || !next.jpeg) return;
      const activeId = activeTabIdRef.current;
      if (next.tabId && activeId != null && next.tabId !== activeId) return;
      pending = next;
      if (!busy) {
        const frame = pending;
        pending = null;
        busy = true;
        draw(frame);
      }
    };

    socket.on('browser:frame', onFrame);
    return () => {
      disposed = true;
      pending = null;
      socket.off('browser:frame', onFrame);
    };
  }, [socket]);

  function showError(message: string) {
    setError(message);
    if (errorTimer.current !== null) window.clearTimeout(errorTimer.current);
    errorTimer.current = window.setTimeout(() => {
      errorTimer.current = null;
      setError(null);
    }, 6500);
  }

  function runCommand(payload: Record<string, unknown>): Promise<void> {
    return new Promise((resolve, reject) => {
      if (!socket || !connected) {
        reject(new Error('Not connected to the server. Reconnecting…'));
        return;
      }
      socket.emit('browser:command', payload, (response: any) => {
        if (response?.ok) resolve();
        else reject(new Error(response?.error || 'The browser action failed.'));
      });
    });
  }

  function command(payload: Record<string, unknown>) {
    void runCommand(payload).catch((err) => showError(err instanceof Error ? err.message : 'The browser action failed.'));
  }

  function emitInput(payload: Record<string, unknown>, silent = false) {
    if (!socket || !connected) return;
    socket.emit('browser:input', payload, (response: any) => {
      if (response && response.ok === false && !silent) {
        showError(response.error || 'That input did not work.');
      }
    });
  }

  // Wheel scrolling: accumulate trackpad deltas and send them in small batches.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return undefined;
    const handleWheel = (event: WheelEvent) => {
      event.preventDefault();
      const unit = event.deltaMode === 1 ? 32 : event.deltaMode === 2 ? 400 : 1;
      wheelAccum.current.dx += event.deltaX * unit;
      wheelAccum.current.dy += event.deltaY * unit;
      if (wheelTimer.current !== null) return;
      wheelTimer.current = window.setTimeout(() => {
        wheelTimer.current = null;
        const { dx, dy } = wheelAccum.current;
        wheelAccum.current = { dx: 0, dy: 0 };
        if (!dx && !dy) return;
        if (!socket || !connected) return;
        socket.emit('browser:input', { type: 'scroll', dx: Math.round(dx), dy: Math.round(dy) });
      }, 30);
    };
    stage.addEventListener('wheel', handleWheel, { passive: false });
    return () => {
      stage.removeEventListener('wheel', handleWheel);
      if (wheelTimer.current !== null) {
        window.clearTimeout(wheelTimer.current);
        wheelTimer.current = null;
      }
    };
  }, [socket, connected]);

  function handleAddressSubmit(event: FormEvent) {
    event.preventDefault();
    const value = address.trim();
    if (!value) return;
    omniboxRef.current?.blur();
    setAddressFocused(false);
    void runCommand({ action: 'navigate', input: value, engine }).catch((err) =>
      showError(err instanceof Error ? err.message : 'Could not open that address.'),
    );
  }

  function handleEngineChange(value: Engine) {
    setEngine(value);
    try {
      localStorage.setItem('freecomputer.engine.v1', value);
    } catch {
      // Ignore.
    }
  }

  function focusKeyboard() {
    const el = keyRef.current;
    if (!el) return;
    try {
      el.focus({ preventScroll: true });
      setKeyboardActive(true);
    } catch {
      // Keyboard focus can fail in unusual embeds; clicks still work.
    }
  }

  function positionFromEvent(event: ReactMouseEvent<HTMLCanvasElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    return {
      x: clamp((event.clientX - rect.left) / Math.max(1, rect.width), 0, 1),
      y: clamp((event.clientY - rect.top) / Math.max(1, rect.height), 0, 1),
    };
  }

  function handleScreenClick(event: ReactMouseEvent<HTMLCanvasElement>) {
    // Ignore the synthetic click that follows a touch tap (touch taps are sent from pointerup).
    if (Date.now() - lastTouchAt.current < 700) return;
    focusKeyboard();
    // A click is sent right away. event.detail is 1 for a single click and 2 for the
    // second click of a double-click, so there is no waiting timer before clicks.
    emitInput({ type: 'click', ...positionFromEvent(event), count: event.detail >= 2 ? 2 : 1 });
  }

  // Touch control: tap to click, double-tap to double-click, drag to scroll.
  function handlePointerDown(event: ReactPointerEvent<HTMLCanvasElement>) {
    if (event.pointerType !== 'touch') return;
    touch.current = { id: event.pointerId, lastX: event.clientX, lastY: event.clientY, moved: false };
  }

  function handlePointerMove(event: ReactPointerEvent<HTMLCanvasElement>) {
    if (event.pointerType !== 'touch') return;
    const current = touch.current;
    if (!current || current.id !== event.pointerId) return;
    const dx = current.lastX - event.clientX;
    const dy = current.lastY - event.clientY;
    if (Math.abs(dx) + Math.abs(dy) < 8) return;
    current.lastX = event.clientX;
    current.lastY = event.clientY;
    current.moved = true;
    emitInput({ type: 'scroll', dx: Math.round(dx * 1.8), dy: Math.round(dy * 1.8) }, true);
  }

  function handlePointerUp(event: ReactPointerEvent<HTMLCanvasElement>) {
    if (event.pointerType !== 'touch') return;
    const current = touch.current;
    touch.current = null;
    if (!current || current.id !== event.pointerId) return;
    lastTouchAt.current = Date.now();
    if (current.moved) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const x = clamp((event.clientX - rect.left) / Math.max(1, rect.width), 0, 1);
    const y = clamp((event.clientY - rect.top) / Math.max(1, rect.height), 0, 1);
    const now = Date.now();
    const count = now - lastTapAt.current < 320 ? 2 : 1;
    lastTapAt.current = now;
    emitInput({ type: 'click', x, y, count }, true);
  }

  function handlePointerCancel() {
    touch.current = null;
  }

  function handleKeyDown(event: ReactKeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing) return;
    const key = event.key;
    if ((event.ctrlKey || event.metaKey) && !event.altKey) {
      if (key.toLowerCase() === 'a') {
        event.preventDefault();
        emitInput({ type: 'key', key: 'Control+a' }, true);
      }
      return;
    }
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (SPECIAL_KEYS.has(key)) {
      event.preventDefault();
      emitInput({ type: 'key', key: key === ' ' ? 'Space' : key }, true);
    }
  }

  function handleCapturedInput(event: FormEvent<HTMLTextAreaElement>) {
    // Wait for the keyboard to finish composing (accents, emoji, mobile keyboards).
    // Sending half-composed text and clearing the box mid-composition makes typing glitch.
    if (composingRef.current || (event.nativeEvent as InputEvent).isComposing) return;
    const target = event.currentTarget;
    const value = target.value;
    if (!value) return;
    emitInput({ type: 'text', text: value }, true);
    target.value = '';
  }

  function handleCompositionStart() {
    composingRef.current = true;
  }

  function handleCompositionEnd(event: ReactCompositionEvent<HTMLTextAreaElement>) {
    composingRef.current = false;
    const target = event.currentTarget;
    const value = target.value;
    if (!value) return;
    emitInput({ type: 'text', text: value }, true);
    target.value = '';
  }

  function handlePaste(event: ReactClipboardEvent<HTMLTextAreaElement>) {
    event.preventDefault();
    const text = event.clipboardData.getData('text/plain') || event.clipboardData.getData('text');
    if (text) emitInput({ type: 'text', text }, true);
  }

  function toggleKeyboard() {
    if (keyboardActive) {
      keyRef.current?.blur();
      setKeyboardActive(false);
      return;
    }
    focusKeyboard();
  }

  const showBoot = !state.ready;
  const showNoFrame = state.ready && !hasFrame;
  const hostLabel = activeTab?.url ? hostOf(activeTab.url) : 'New Tab';
  const tabsToShow = state.tabs.length > 0 ? state.tabs : [];

  return (
    <section className="browser-panel">
      <div className="tab-strip" role="tablist" aria-label="Browser tabs">
        <div className="tabs-scroll">
          {tabsToShow.length === 0 && (
            <div className="browser-tab active placeholder">
              <Globe size={13} />
              <span className="tab-title">New Tab</span>
            </div>
          )}
          {tabsToShow.map((tab) => (
            <div
              key={tab.id}
              role="tab"
              tabIndex={0}
              aria-selected={tab.active}
              className={`browser-tab ${tab.active ? 'active' : ''}`}
              onClick={() => {
                if (!tab.active) command({ action: 'switchTab', tabId: tab.id });
              }}
              onKeyDown={(event) => {
                if ((event.key === 'Enter' || event.key === ' ') && !tab.active) {
                  event.preventDefault();
                  command({ action: 'switchTab', tabId: tab.id });
                }
              }}
              title={tab.url || tab.title}
            >
              {tab.loading ? <Loader2 size={13} className="spin tab-icon" /> : <Globe size={13} className="tab-icon" />}
              <span className="tab-title">{tab.title || 'New Tab'}</span>
              <button
                type="button"
                className="tab-close"
                aria-label={`Close tab ${tab.title || 'New Tab'}`}
                onClick={(event) => {
                  event.stopPropagation();
                  command({ action: 'closeTab', tabId: tab.id });
                }}
              >
                <X size={12} />
              </button>
            </div>
          ))}
        </div>
        <button
          type="button"
          className="new-tab-button"
          onClick={() => command({ action: 'newTab' })}
          disabled={!state.ready}
          title="New tab"
          aria-label="New tab"
        >
          <Plus size={16} />
        </button>
      </div>

      <div className="browser-toolbar">
        <div className="nav-buttons">
          <button
            type="button"
            className="toolbar-button"
            onClick={() => command({ action: 'home' })}
            disabled={!state.ready}
            title="New-tab page"
            aria-label="Open new-tab page"
          >
            <Home size={17} />
          </button>
          <button
            type="button"
            className="toolbar-button"
            onClick={() => command({ action: 'back' })}
            disabled={!state.ready}
            title="Back"
            aria-label="Go back"
          >
            <ArrowLeft size={18} />
          </button>
          <button
            type="button"
            className="toolbar-button"
            onClick={() => command({ action: 'forward' })}
            disabled={!state.ready}
            title="Forward"
            aria-label="Go forward"
          >
            <ArrowRight size={18} />
          </button>
          <button
            type="button"
            className={`toolbar-button ${activeTab?.loading ? 'is-loading' : ''}`}
            onClick={() => command({ action: 'reload' })}
            disabled={!state.ready}
            title="Reload"
            aria-label="Reload page"
          >
            <RotateCw size={16} />
          </button>
          <button
            type="button"
            className={`toolbar-button ${focus ? 'is-active' : ''}`}
            onClick={onToggleFocus}
            title={focus ? 'Exit full screen (Esc)' : 'Full screen live view'}
            aria-label={focus ? 'Exit full screen' : 'Full screen live view'}
            aria-pressed={focus}
          >
            {focus ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
          </button>
        </div>

        <form className="omnibox" onSubmit={handleAddressSubmit}>
          <select
            className="omnibox-engine"
            value={engine}
            onChange={(event) => handleEngineChange(event.target.value as Engine)}
            aria-label="Search engine"
            title="Search engine used for plain-text searches"
          >
            {ENGINES.map((item) => (
              <option key={item.value} value={item.value}>
                {item.label}
              </option>
            ))}
          </select>
          <span className="omnibox-divider" aria-hidden="true" />
          <input
            ref={omniboxRef}
            className="omnibox-input"
            value={address}
            onChange={(event) => setAddress(event.target.value)}
            onFocus={(event) => {
              setAddressFocused(true);
              event.currentTarget.select();
            }}
            onBlur={() => {
              setAddressFocused(false);
              setAddress(activeTab?.url || '');
            }}
            placeholder={`Search with ${ENGINES.find((item) => item.value === engine)?.label || 'DuckDuckGo'} or enter an address`}
            aria-label="Search the web or enter a web address"
            autoComplete="off"
            spellCheck={false}
          />
          <button type="submit" className="omnibox-go" title="Go" aria-label="Go">
            <ArrowRight size={15} />
          </button>
        </form>
      </div>

      <div className="browser-stage" ref={stageRef}>
        {aiActive && (
          <div className="ai-driving" aria-live="polite" title={aiAction || 'The AI is using the browser'}>
            <Sparkles size={13} />
            <span className="ai-driving-dot" />
            <span className="ai-driving-text">{aiAction ? `AI is driving · ${aiAction}` : 'AI is driving'}</span>
          </div>
        )}

        <div className={`browser-screen ${keyboardActive ? 'is-keyboard' : ''}`}>
          {activeTab?.loading && activeTab.url && (
            <div className="browser-progress" aria-hidden="true">
              <span />
            </div>
          )}
          <canvas
            ref={canvasRef}
            className="browser-frame"
            role="img"
            aria-label="Live view of the virtual browser"
            onClick={handleScreenClick}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerCancel}
            onContextMenu={(event) => event.preventDefault()}
          />

          {showBoot && (
            <div className="browser-overlay">
              {state.error ? (
                <>
                  <div className="overlay-icon error">
                    <AlertCircle size={24} />
                  </div>
                  <strong>Browser couldn&apos;t start</strong>
                  <p>{state.error}</p>
                </>
              ) : (
                <>
                  <div className="boot-orb" aria-hidden="true">
                    <span />
                    <span />
                    <span />
                  </div>
                  <strong>{state.starting || !socket ? 'Booting your virtual browser…' : 'Connecting to the browser…'}</strong>
                  <p>The first start takes a few seconds. You will see every page load live here.</p>
                </>
              )}
            </div>
          )}

          {showNoFrame && (
            <div className="browser-overlay">
              <Loader2 size={24} className="spin" />
              <strong>Loading live view…</strong>
              <p>Waiting for the first frame from the browser.</p>
            </div>
          )}

          {!connected && state.ready && hasFrame && (
            <div className="browser-offline">
              <WifiOff size={13} /> Reconnecting to server…
            </div>
          )}
        </div>

        {error && (
          <div className="browser-error" role="alert">
            <AlertCircle size={15} />
            <span>{error}</span>
            <button type="button" onClick={() => setError(null)} aria-label="Dismiss error">
              <X size={13} />
            </button>
          </div>
        )}

        <textarea
          ref={keyRef}
          className="browser-key-capture"
          aria-label="Keyboard control for the virtual browser"
          tabIndex={-1}
          autoCapitalize="off"
          autoCorrect="off"
          autoComplete="off"
          inputMode="text"
          spellCheck={false}
          onKeyDown={handleKeyDown}
          onInput={handleCapturedInput}
          onCompositionStart={handleCompositionStart}
          onCompositionEnd={handleCompositionEnd}
          onPaste={handlePaste}
          onBlur={() => setKeyboardActive(false)}
        />
      </div>

      <div className="browser-status">
        <div className="browser-status-left">
          <span className={`live-dot ${state.ready ? '' : 'is-offline'}`} />
          <span>{connected || !socket ? 'Live' : 'Offline'}</span>
          <span className="status-sep">·</span>
          <span className="status-host">{hostLabel}</span>
        </div>
        <div className={`browser-status-hint ${keyboardActive ? 'is-active' : ''}`}>
          <Keyboard size={13} />
          <span>
            {keyboardActive
              ? 'Keyboard active — click a field in the page and type'
              : 'Click the page, then type or scroll to take control'}
          </span>
          <button
            type="button"
            className="browser-key-toggle"
            onClick={toggleKeyboard}
            title={keyboardActive ? 'Close the keyboard' : 'Open the keyboard to type in the page'}
            aria-label={keyboardActive ? 'Close the keyboard' : 'Open the keyboard'}
          >
            {keyboardActive ? 'Hide keys' : 'Keys'}
          </button>
        </div>
      </div>
    </section>
  );
}
