import { useState, type FormEvent } from 'react';
import {
  ArrowRight,
  Eye,
  EyeOff,
  KeyRound,
  Lock,
  Mail,
  MousePointer2,
  Search,
  ShieldCheck,
  Sparkles,
  SquareTerminal,
} from 'lucide-react';
import { BrandMark } from './BrandMark';

export function LoginScreen({ onLogin }: { onLogin: (token: string) => void }) {
  const [key, setKey] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    const value = key.trim();
    if (!value) {
      setError('Enter your access key.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const response = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: value }),
      });
      let data: any = null;
      try {
        data = await response.json();
      } catch {
        data = null;
      }
      if (!response.ok) {
        setError(data?.error || 'That access key is not correct.');
        setBusy(false);
        return;
      }
      onLogin(value);
    } catch {
      setError('Could not reach the server. Check that it is running and try again.');
      setBusy(false);
    }
  }

  return (
    <div className="login-page">
      <div className="login-shell">
        <section className="login-hero">
          <div className="login-brand">
            <BrandMark size="md" />
            <span>Free Computer</span>
          </div>
          <div className="login-hero-copy">
            <span className="eyebrow">Self-hosted AI operator</span>
            <h1>
              A real browser.
              <br />
              <em>A mind of its own.</em>
            </h1>
            <p>
              Tell your AI what to do. It searches and clicks in a live browser, builds and edits files in its own coding
              sandbox, runs commands in its own terminal, makes images, and handles Gmail — while you watch every move.
            </p>
          </div>

          <div className="hero-stage" aria-hidden="true">
            <div className="hero-window">
              <div className="hero-window-bar">
                <span />
                <span />
                <span />
                <div className="hero-address">
                  <Search size={11} /> Search the web or enter an address
                </div>
              </div>
              <div className="hero-window-body">
                <div className="hero-line w-45 strong" />
                <div className="hero-line w-70" />
                <div className="hero-results">
                  <div className="hero-result">
                    <div className="hero-thumb a" />
                    <div>
                      <div className="hero-line w-80 strong" />
                      <div className="hero-line w-60" />
                    </div>
                  </div>
                  <div className="hero-result">
                    <div className="hero-thumb b" />
                    <div>
                      <div className="hero-line w-70 strong" />
                      <div className="hero-line w-45" />
                    </div>
                  </div>
                </div>
                <div className="hero-cursor">
                  <MousePointer2 size={13} />
                  AI is driving
                </div>
              </div>
            </div>
            <div className="hero-chips">
              <span>
                <Search size={12} /> browser_search
              </span>
              <span>
                <Mail size={12} /> gmail_send
              </span>
              <span>
                <Sparkles size={12} /> generate_image
              </span>
              <span>
                <SquareTerminal size={12} /> terminal_run
              </span>
            </div>
          </div>

          <ul className="login-points">
            <li>Live virtual browser with its own search bar</li>
            <li>Coding studio with files, live HTML previews, and its own terminal</li>
            <li>Gmail connects in about two minutes with a free Google app password</li>
            <li>44 free tools for the web, Gmail, code, images, and video</li>
            <li>Works with free AI keys or local Ollama, and doubles as an MCP server</li>
          </ul>
        </section>

        <section className="login-card">
          <div className="login-card-badge">
            <Lock size={13} /> Workspace access
          </div>
          <h2>Enter your access key</h2>
          <p className="login-card-text">
            This key was printed in the terminal when the app started. It is also saved in{' '}
            <code>.data/access-key.txt</code>, or you can set it with <code>APP_ACCESS_KEY</code>.
          </p>
          <form onSubmit={handleSubmit} className="login-form">
            <label htmlFor="access-key">Access key</label>
            <div className={`key-input ${error ? 'has-error' : ''}`}>
              <KeyRound size={17} />
              <input
                id="access-key"
                type={showKey ? 'text' : 'password'}
                value={key}
                onChange={(event) => {
                  setKey(event.target.value);
                  if (error) setError('');
                }}
                placeholder="fc_…"
                autoComplete="current-password"
                autoFocus
                spellCheck={false}
              />
              <button
                type="button"
                className="key-reveal"
                onClick={() => setShowKey((value) => !value)}
                aria-label={showKey ? 'Hide access key' : 'Show access key'}
                title={showKey ? 'Hide access key' : 'Show access key'}
              >
                {showKey ? <EyeOff size={16} /> : <Eye size={16} />}
              </button>
            </div>
            {error && (
              <div className="form-error" role="alert">
                {error}
              </div>
            )}
            <button type="submit" className="btn btn-primary login-submit" disabled={busy || !key.trim()}>
              {busy ? 'Checking…' : 'Open workspace'}
              {!busy && <ArrowRight size={17} />}
            </button>
          </form>
          <div className="login-card-foot">
            <ShieldCheck size={15} /> Single-user and self-hosted. Your keys, browser profile, and Gmail session stay on
            this server.
          </div>
        </section>
      </div>
      <footer className="login-footer">Free Computer · free tools, your own machine, no subscriptions</footer>
    </div>
  );
}
