import { useEffect, useMemo, useRef, useState, type ChangeEvent, type KeyboardEvent } from 'react';
import {
  AlertCircle,
  Check,
  CornerDownLeft,
  ExternalLink,
  FileCode2,
  FilePlus,
  FileText,
  Folder,
  Loader2,
  Plus,
  RotateCw,
  Save,
  SquareTerminal,
  Trash2,
  X,
} from 'lucide-react';
import { api } from '../api';
import { formatBytes, uid } from '../utils';

interface SandboxEntry {
  path: string;
  name: string;
  type: 'file' | 'directory';
  size: number;
}

interface TerminalEntry {
  id: string;
  command: string;
  cwd: string;
  output: string;
  state: 'running' | 'done' | 'error';
}

interface TerminalApiResult {
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
  cwd: string;
  changedCwd?: boolean;
  display?: string;
}

interface CodePanelProps {
  active: boolean;
  token: string;
  aiActive: boolean;
  notify: (message: string, kind?: 'success' | 'error' | 'info') => void;
}

function languageLabel(filePath: string): string {
  const ext = filePath.split('.').pop()?.toLowerCase() || '';
  const names: Record<string, string> = {
    html: 'HTML',
    htm: 'HTML',
    css: 'CSS',
    js: 'JavaScript',
    mjs: 'JavaScript',
    cjs: 'JavaScript',
    jsx: 'React',
    ts: 'TypeScript',
    tsx: 'React TS',
    json: 'JSON',
    md: 'Markdown',
    py: 'Python',
    sh: 'Shell',
    svg: 'SVG',
    txt: 'Text',
    yml: 'YAML',
    yaml: 'YAML',
    sql: 'SQL',
  };
  return names[ext] || (ext ? ext.toUpperCase() : 'Text');
}

function isHtmlFile(filePath: string): boolean {
  return /\.html?$/i.test(filePath);
}

export function CodePanel({ active, token, aiActive, notify }: CodePanelProps) {
  const [entries, setEntries] = useState<SandboxEntry[]>([]);
  const [treeLoading, setTreeLoading] = useState(true);
  const [treeError, setTreeError] = useState('');
  const [treeTruncated, setTreeTruncated] = useState(false);

  const [newFileOpen, setNewFileOpen] = useState(false);
  const [newFileName, setNewFileName] = useState('');

  const [selectedPath, setSelectedPath] = useState('');
  const [content, setContent] = useState('');
  const [savedContent, setSavedContent] = useState('');
  const [fileLoading, setFileLoading] = useState(false);
  const [fileError, setFileError] = useState('');
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const [terminalEntries, setTerminalEntries] = useState<TerminalEntry[]>([]);
  const [terminalInput, setTerminalInput] = useState('');
  const [terminalCwd, setTerminalCwd] = useState('.');
  const [terminalBusy, setTerminalBusy] = useState(false);
  const [history, setHistory] = useState<string[]>([]);
  const [historyIndex, setHistoryIndex] = useState(-1);

  const logRef = useRef<HTMLDivElement>(null);
  const terminalInputRef = useRef<HTMLInputElement>(null);
  const tokenRef = useRef(token);
  tokenRef.current = token;

  const dirty = Boolean(selectedPath) && content !== savedContent;

  async function loadTree(silent = false) {
    if (!silent) {
      setTreeLoading(true);
      setTreeError('');
    }
    try {
      const result = await api<{ entries: SandboxEntry[]; truncated: boolean }>('/api/sandbox/tree');
      setEntries(Array.isArray(result.entries) ? result.entries : []);
      setTreeTruncated(Boolean(result.truncated));
      setTreeError('');
    } catch (err) {
      if (!silent) setTreeError(err instanceof Error ? err.message : 'Could not load workspace files.');
    } finally {
      if (!silent) setTreeLoading(false);
    }
  }

  useEffect(() => {
    void loadTree(false);
  }, []);

  useEffect(() => {
    if (!active) return undefined;
    void loadTree(true);
    const timer = window.setInterval(() => void loadTree(true), 5000);
    return () => window.clearInterval(timer);
  }, [active]);

  useEffect(() => {
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [terminalEntries, terminalBusy]);

  async function openFile(path: string, force = false) {
    if (!force && dirty && path !== selectedPath) {
      const discard = window.confirm(`Discard unsaved changes to ${selectedPath}?`);
      if (!discard) return;
    }
    setFileLoading(true);
    setFileError('');
    try {
      const result = await api<{ path: string; content: string }>(`/api/sandbox/file?path=${encodeURIComponent(path)}`);
      setSelectedPath(result.path);
      setContent(result.content);
      setSavedContent(result.content);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Could not open that file.';
      setFileError(message);
      notify(message, 'error');
    } finally {
      setFileLoading(false);
    }
  }

  async function handleCreateFile() {
    const name = newFileName.trim().replace(/^\.\//, '');
    if (!name) return;
    if (entries.some((entry) => entry.path === name && entry.type === 'file')) {
      notify('A file with that name already exists.', 'error');
      return;
    }
    try {
      await api('/api/sandbox/file', { method: 'PUT', body: { path: name, content: '' } });
      setNewFileOpen(false);
      setNewFileName('');
      await loadTree(true);
      await openFile(name, true);
      notify(`Created ${name}`, 'success');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not create the file.', 'error');
    }
  }

  async function handleSave() {
    if (!selectedPath || saving) return;
    setSaving(true);
    setFileError('');
    try {
      const result = await api<{ path: string; bytes: number }>('/api/sandbox/file', {
        method: 'PUT',
        body: { path: selectedPath, content },
      });
      setSavedContent(content);
      await loadTree(true);
      notify(`Saved ${result.path}`, 'success');
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Could not save the file.';
      setFileError(message);
      notify(message, 'error');
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete() {
    if (!selectedPath || deleting) return;
    if (!window.confirm(`Delete ${selectedPath}? This cannot be undone.`)) return;
    setDeleting(true);
    setFileError('');
    try {
      await api('/api/sandbox/file/delete', { method: 'POST', body: { path: selectedPath } });
      notify(`Deleted ${selectedPath}`, 'info');
      setSelectedPath('');
      setContent('');
      setSavedContent('');
      await loadTree(true);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Could not delete the file.';
      setFileError(message);
      notify(message, 'error');
    } finally {
      setDeleting(false);
    }
  }

  async function handlePreview() {
    if (!selectedPath || !isHtmlFile(selectedPath)) return;
    const previewWindow = window.open('about:blank', '_blank');
    try {
      const result = await api<{ url: string; path: string }>('/api/sandbox/preview', {
        method: 'POST',
        body: { path: selectedPath },
      });
      if (previewWindow) {
        previewWindow.opener = null;
        previewWindow.location.href = result.url;
      } else {
        try {
          await navigator.clipboard.writeText(result.url);
          notify('Popup blocked. Preview link copied to clipboard.', 'info');
        } catch {
          notify('Popup blocked. Allow popups to open the preview.', 'error');
        }
      }
    } catch (err) {
      try {
        previewWindow?.close();
      } catch {
        // Ignore.
      }
      notify(err instanceof Error ? err.message : 'Could not create a preview.', 'error');
    }
  }

  async function runTerminal(rawCommand?: string) {
    const command = (rawCommand ?? terminalInput).trim();
    if (!command || terminalBusy) return;
    const entryId = uid('term');
    const cwdBefore = terminalCwd;
    setTerminalBusy(true);
    setTerminalInput('');
    setHistoryIndex(-1);
    setHistory((prev) => [...prev.slice(-49), command]);
    setTerminalEntries((prev) => [...prev.slice(-39), { id: entryId, command, cwd: cwdBefore, output: '', state: 'running' }]);
    try {
      const result = await api<TerminalApiResult>('/api/sandbox/terminal', {
        method: 'POST',
        body: { command, cwd: cwdBefore, timeoutMs: 15000 },
      });
      setTerminalEntries((prev) =>
        prev.map((entry) =>
          entry.id === entryId
            ? {
                ...entry,
                cwd: result.cwd || cwdBefore,
                output: result.display || result.stdout || result.stderr || '(no output)',
                state: result.ok || result.changedCwd ? 'done' : 'error',
              }
            : entry,
        ),
      );
      if (result.cwd) setTerminalCwd(result.cwd);
    } catch (err) {
      setTerminalEntries((prev) =>
        prev.map((entry) =>
          entry.id === entryId
            ? { ...entry, output: err instanceof Error ? err.message : 'The command could not run.', state: 'error' }
            : entry,
        ),
      );
    } finally {
      setTerminalBusy(false);
      terminalInputRef.current?.focus();
    }
  }

  function handleTerminalKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (!history.length) return;
      const next = Math.min(history.length - 1, historyIndex + 1);
      setHistoryIndex(next);
      setTerminalInput(history[history.length - 1 - next] || '');
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (historyIndex <= 0) {
        setHistoryIndex(-1);
        setTerminalInput('');
      } else {
        const next = historyIndex - 1;
        setHistoryIndex(next);
        setTerminalInput(history[history.length - 1 - next] || '');
      }
    }
  }

  function handleEditorKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
      event.preventDefault();
      void handleSave();
      return;
    }
    if (event.key === 'Tab') {
      event.preventDefault();
      const target = event.currentTarget;
      const start = target.selectionStart;
      const end = target.selectionEnd;
      const next = `${content.slice(0, start)}  ${content.slice(end)}`;
      setContent(next);
      window.requestAnimationFrame(() => {
        target.selectionStart = start + 2;
        target.selectionEnd = start + 2;
      });
    }
  }

  const fileEntries = useMemo(
    () => entries.map((entry) => ({ ...entry, depth: Math.max(0, entry.path.split('/').length - 1) })),
    [entries],
  );
  const lineCount = content ? content.split('\n').length : 0;
  const cwdLabel = terminalCwd === '.' ? 'workspace root' : terminalCwd;

  return (
    <section className="code-panel">
      <div className="code-topbar">
        <div className="code-top-title">
          <span className="panel-kicker">Coding studio</span>
          <span className="code-root">.data/workspace</span>
        </div>
        <div className="code-top-actions">
          {aiActive && (
            <span className="code-ai-pill">
              <span className="live-dot is-busy" /> AI is working
            </span>
          )}
          <button
            type="button"
            className="code-icon-button"
            onClick={() => void loadTree(false)}
            title="Refresh files"
            aria-label="Refresh files"
          >
            <RotateCw size={14} className={treeLoading ? 'spin' : ''} />
          </button>
        </div>
      </div>

      <div className="code-body">
        <aside className="code-files" aria-label="Workspace files">
          <div className="files-head">
            <span>Files</span>
            <button
              type="button"
              className="code-icon-button"
              onClick={() => setNewFileOpen((value) => !value)}
              title="New file"
              aria-label="New file"
            >
              {newFileOpen ? <X size={14} /> : <Plus size={15} />}
            </button>
          </div>

          {newFileOpen && (
            <div className="new-file-row">
              <input
                autoFocus
                value={newFileName}
                onChange={(event) => setNewFileName(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') void handleCreateFile();
                  if (event.key === 'Escape') {
                    setNewFileOpen(false);
                    setNewFileName('');
                  }
                }}
                placeholder="site/index.html"
                aria-label="New file path"
                spellCheck={false}
                autoComplete="off"
              />
              <button type="button" onClick={() => void handleCreateFile()} disabled={!newFileName.trim()} aria-label="Create file">
                <Check size={14} />
              </button>
            </div>
          )}

          {treeError && (
            <div className="files-message error">
              <AlertCircle size={13} /> {treeError}
            </div>
          )}

          <div className="file-list">
            {treeLoading && entries.length === 0 && (
              <div className="files-message">
                <Loader2 size={13} className="spin" /> Loading files…
              </div>
            )}
            {!treeLoading && !treeError && entries.length === 0 && (
              <div className="files-empty">
                <FilePlus size={20} />
                <strong>No files yet</strong>
                <span>Ask the AI in chat to build a page or a script. Files show up here.</span>
              </div>
            )}
            {fileEntries.map((entry) => {
              const isDir = entry.type === 'directory';
              const activeFile = !isDir && entry.path === selectedPath;
              return (
                <button
                  type="button"
                  key={entry.path}
                  className={`file-row ${isDir ? 'is-dir' : ''} ${activeFile ? 'is-active' : ''}`}
                  style={{ paddingLeft: 9 + entry.depth * 13 }}
                  onClick={() => {
                    if (!isDir) void openFile(entry.path);
                  }}
                  disabled={isDir}
                  title={entry.path}
                >
                  {isDir ? (
                    <Folder size={14} />
                  ) : /\.(html?|css|jsx?|tsx?|mjs|cjs|json|py|md|svg)$/i.test(entry.name) ? (
                    <FileCode2 size={14} />
                  ) : (
                    <FileText size={14} />
                  )}
                  <span className="file-name">{entry.name}</span>
                  {!isDir && <span className="file-size">{formatBytes(entry.size)}</span>}
                </button>
              );
            })}
            {treeTruncated && <div className="files-message">Showing the first 600 items.</div>}
          </div>
        </aside>

        <div className="code-main">
          <div className="editor-head">
            <div className="editor-file">
              <span className="editor-path" title={selectedPath || 'No file open'}>
                {selectedPath || 'No file open'}
              </span>
              {selectedPath && (
                <span className="editor-meta">
                  {languageLabel(selectedPath)} · {lineCount} line{lineCount === 1 ? '' : 's'}
                </span>
              )}
            </div>
            <div className="editor-actions">
              {selectedPath && isHtmlFile(selectedPath) && (
                <button type="button" className="code-btn preview" onClick={() => void handlePreview()} title="Open live preview in a new tab">
                  <ExternalLink size={13} /> Preview
                </button>
              )}
              {selectedPath && (
                <button
                  type="button"
                  className="code-icon-button"
                  onClick={() => void openFile(selectedPath, true)}
                  title="Reload file from disk"
                  aria-label="Reload file"
                  disabled={fileLoading || dirty}
                >
                  <RotateCw size={13} />
                </button>
              )}
              {selectedPath && (
                <button
                  type="button"
                  className="code-icon-button danger"
                  onClick={() => void handleDelete()}
                  title="Delete file"
                  aria-label="Delete file"
                  disabled={deleting}
                >
                  {deleting ? <Loader2 size={13} className="spin" /> : <Trash2 size={13} />}
                </button>
              )}
              <button
                type="button"
                className="code-btn save"
                onClick={() => void handleSave()}
                disabled={!selectedPath || !dirty || saving}
                title="Save (Ctrl+S)"
              >
                {saving ? <Loader2 size={13} className="spin" /> : <Save size={13} />}
                {dirty ? 'Save' : 'Saved'}
              </button>
            </div>
          </div>

          {fileError && (
            <div className="editor-error" role="alert">
              <AlertCircle size={13} /> {fileError}
            </div>
          )}

          <div className="editor-wrap">
            {selectedPath ? (
              <textarea
                className="code-editor"
                value={content}
                onChange={(event: ChangeEvent<HTMLTextAreaElement>) => setContent(event.target.value)}
                onKeyDown={handleEditorKeyDown}
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                aria-label={`Editor for ${selectedPath}`}
              />
            ) : (
              <div className="editor-empty">
                <FileCode2 size={26} />
                <strong>Your coding workspace</strong>
                <span>
                  Pick a file on the left, or create one with the + button. Ask the AI in chat to build a website, write
                  code, run tests, or edit these files. It has its own terminal too.
                </span>
              </div>
            )}
            {fileLoading && (
              <div className="editor-loading">
                <Loader2 size={16} className="spin" /> Opening…
              </div>
            )}
          </div>

          <div className="terminal-panel">
            <div className="terminal-head">
              <div className="terminal-title">
                <SquareTerminal size={14} />
                <span>Terminal</span>
                <span className="terminal-cwd" title="Working folder">{cwdLabel}</span>
              </div>
              <button
                type="button"
                className="terminal-clear"
                onClick={() => setTerminalEntries([])}
                disabled={terminalEntries.length === 0 || terminalBusy}
              >
                Clear
              </button>
            </div>
            <div className="terminal-log" ref={logRef}>
              {terminalEntries.length === 0 && (
                <div className="terminal-hint">
                  <span>$</span> Type a command below. It runs inside <code>.data/workspace</code>. Try <code>node --version</code>,{' '}
                  <code>ls</code>, or <code>cd my-site</code>.
                </div>
              )}
              {terminalEntries.map((entry) => (
                <div className={`terminal-entry is-${entry.state}`} key={entry.id}>
                  <pre>{entry.output || (entry.state === 'running' ? `${entry.command}\n…` : '')}</pre>
                </div>
              ))}
              {terminalBusy && (
                <div className="terminal-running">
                  <Loader2 size={12} className="spin" /> Running…
                </div>
              )}
            </div>
            <form
              className="terminal-form"
              onSubmit={(event) => {
                event.preventDefault();
                void runTerminal();
              }}
            >
              <span className="terminal-prompt" title={cwdLabel}>
                {terminalCwd === '.' ? '~' : terminalCwd.split('/').pop()}$
              </span>
              <input
                ref={terminalInputRef}
                value={terminalInput}
                onChange={(event) => setTerminalInput(event.target.value)}
                onKeyDown={handleTerminalKeyDown}
                placeholder="Run a command in the coding workspace…"
                aria-label="Terminal command"
                spellCheck={false}
                autoComplete="off"
                autoCapitalize="off"
                disabled={terminalBusy}
              />
              <button type="submit" disabled={terminalBusy || !terminalInput.trim()} aria-label="Run command" title="Run (Enter)">
                {terminalBusy ? <Loader2 size={14} className="spin" /> : <CornerDownLeft size={14} />}
              </button>
            </form>
          </div>
        </div>
      </div>
    </section>
  );
}
