import { useEffect, useRef, useState } from 'react';
import {
  Bot,
  Brain,
  Check,
  Copy,
  Database,
  ExternalLink,
  Eye,
  EyeOff,
  Globe,
  KeyRound,
  Loader2,
  LogIn,
  Mail,
  Plug,
  RefreshCw,
  Save,
  Server,
  ShieldCheck,
  Sparkles,
  Terminal,
  Trash2,
  X,
  Zap,
} from 'lucide-react';
import type { AIProvider, GmailStatusPublic, StatusResponse } from '../../shared/types';
import { api } from '../api';
import type { SettingsTab } from '../types';

interface Preset {
  label: string;
  tagline: string;
  baseUrl: string;
  model: string;
  vision: boolean;
  needsKey: boolean;
  keyUrl: string;
  keyLabel: string;
  help: string;
}

const PRESETS: Record<AIProvider, Preset> = {
  free: {
    label: 'Free · No key',
    tagline: 'Built in · no signup, no key',
    baseUrl: 'https://api.free.ai/v1',
    model: 'auto',
    vision: true,
    needsKey: false,
    keyUrl: '',
    keyLabel: '',
    help: 'Works right away with no signup and no API key. It uses public free AI relays with tool calling (free.ai first, then Kilo Gateway and OVHcloud if busy) and can read screenshots. Relays are best-effort and can be slow or busy at times. Keep "auto" or "auto-coding", or click Load models to pick another free model.',
  },
  openrouter: {
    label: 'OpenRouter Free',
    tagline: 'Free models · API key · no card',
    baseUrl: 'https://openrouter.ai/api/v1',
    model: 'openrouter/free',
    vision: true,
    needsKey: true,
    keyUrl: 'https://openrouter.ai/settings/keys',
    keyLabel: 'Get a free OpenRouter key',
    help: 'Free models have daily request limits. "openrouter/free" automatically picks an available free tool-capable model. Some free models accept images too.',
  },
  gemini: {
    label: 'Google Gemini',
    tagline: 'Fast streaming · your Gemini key',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    model: 'gemini-3.8-flash',
    vision: true,
    needsKey: true,
    keyUrl: 'https://aistudio.google.com/apikey',
    keyLabel: 'Get a free Gemini API key',
    help: 'Fast direct connection to Google Gemini (streaming, tools, and screenshots). 1) Open the key link and create a free key in Google AI Studio. 2) Paste it below. 3) Click Load models — fast Flash models are listed first and the first one is picked for you. 4) Click Connect Gemini. The key is tested with Google before it is saved.',
  },
  ollama: {
    label: 'Ollama · Local',
    tagline: '100% free & private · no key',
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'qwen3:8b',
    vision: false,
    needsKey: false,
    keyUrl: 'https://ollama.com/download',
    keyLabel: 'Install Ollama',
    help: 'Runs on your own computer with no limits or bills. Install Ollama, run "ollama pull qwen3:8b" (about 5 GB), keep "ollama serve" running, then click Load models. Use a tool-capable model; for vision try qwen2.5vl or llama3.2-vision.',
  },
  custom: {
    label: 'Custom API',
    tagline: 'Any OpenAI-compatible endpoint',
    baseUrl: '',
    model: '',
    vision: false,
    needsKey: false,
    keyUrl: '',
    keyLabel: '',
    help: 'Use any OpenAI-compatible chat completions endpoint, such as LM Studio, vLLM, Together, Groq, or a self-hosted server. The model must support tool calling. Base URL usually ends with /v1.',
  },
};

const PROVIDER_ORDER: AIProvider[] = ['free', 'openrouter', 'gemini', 'ollama', 'custom'];

interface AiForm {
  provider: AIProvider;
  baseUrl: string;
  apiKey: string;
  model: string;
  vision: boolean;
  maxSteps: number;
  temperature: number;
}

interface MemoryNote {
  id: string;
  text: string;
  tags: string[];
  createdAt: string;
  updatedAt: string;
}

interface SettingsPanelProps {
  open: boolean;
  initialTab: SettingsTab;
  onClose: () => void;
  status: StatusResponse | null;
  token: string;
  refreshStatus: () => Promise<void>;
  notify: (message: string, kind?: 'success' | 'error' | 'info') => void;
  onOpenBrowser?: (url: string) => void;
}

function normalizeUrl(value: string): string {
  return value.trim().replace(/\/+$/, '');
}

export function SettingsPanel({
  open,
  initialTab,
  onClose,
  status,
  token,
  refreshStatus,
  notify,
  onOpenBrowser,
}: SettingsPanelProps) {
  const [tab, setTab] = useState<SettingsTab>(initialTab);

  // AI form
  const [aiForm, setAiForm] = useState<AiForm>({
    provider: 'free',
    baseUrl: PRESETS.free.baseUrl,
    apiKey: '',
    model: PRESETS.free.model,
    vision: true,
    maxSteps: 40,
    temperature: 0.2,
  });
  const aiDirtyRef = useRef(false);
  const [showApiKey, setShowApiKey] = useState(false);
  const [models, setModels] = useState<string[]>([]);
  const [modelsNote, setModelsNote] = useState('');
  const [modelsBusy, setModelsBusy] = useState(false);
  const [aiBusy, setAiBusy] = useState(false);
  const [aiError, setAiError] = useState('');

  // Gmail form: quick app-password connect + optional Google OAuth.
  const [gmailEmail, setGmailEmail] = useState('');
  const [gmailAppPassword, setGmailAppPassword] = useState('');
  const [showAppPassword, setShowAppPassword] = useState(false);
  const [appPasswordBusy, setAppPasswordBusy] = useState(false);
  const [gmailClientId, setGmailClientId] = useState('');
  const [gmailSecret, setGmailSecret] = useState('');
  const gmailDirtyRef = useRef(false);
  const [showSecret, setShowSecret] = useState(false);
  const [gmailBusy, setGmailBusy] = useState(false);
  const [gmailWaiting, setGmailWaiting] = useState(false);
  const [gmailError, setGmailError] = useState('');
  const [manualAuthUrl, setManualAuthUrl] = useState('');
  const popupRef = useRef<Window | null>(null);
  const pollRef = useRef<number | null>(null);

  // MCP tab
  const [showKey, setShowKey] = useState(false);
  const [copiedKey, setCopiedKey] = useState('');

  // Memory tab
  const [memoryItems, setMemoryItems] = useState<MemoryNote[]>([]);
  const [memoryListBusy, setMemoryListBusy] = useState(false);
  const [memoryToken, setMemoryToken] = useState('');
  const [showMemoryToken, setShowMemoryToken] = useState(false);
  const [memoryBusy, setMemoryBusy] = useState(false);
  const [memorySignInBusy, setMemorySignInBusy] = useState(false);
  const [memoryError, setMemoryError] = useState('');

  const savedAi = status?.ai;
  const savedGmail = status?.gmail;
  const savedMcpGd = status?.memory?.mcpGd;
  const gmailConnected = Boolean(savedGmail?.connected);
  const preset = PRESETS[aiForm.provider];
  const savedSameEndpoint = Boolean(
    savedAi && savedAi.provider === aiForm.provider && normalizeUrl(savedAi.baseUrl) === normalizeUrl(aiForm.baseUrl),
  );
  const hasSavedKey = Boolean(savedAi?.hasApiKey && savedSameEndpoint);
  const gmailHasSavedSecret = Boolean(savedGmail?.hasClientSecret && gmailClientId.trim() === (savedGmail?.clientId || ''));

  function clearPoll() {
    if (pollRef.current !== null) {
      window.clearInterval(pollRef.current);
      pollRef.current = null;
    }
  }

  function stopWaiting() {
    clearPoll();
    setGmailWaiting(false);
    setGmailBusy(false);
  }

  // Open / close lifecycle.
  useEffect(() => {
    if (open) {
      setTab(initialTab);
      aiDirtyRef.current = false;
      gmailDirtyRef.current = false;
      setAiError('');
      setGmailError('');
      setGmailSecret('');
      setGmailAppPassword('');
      setShowAppPassword(false);
      setManualAuthUrl('');
      setModels([]);
      setModelsNote('');
      setShowApiKey(false);
      setShowSecret(false);
      setMemoryToken('');
      setMemoryError('');
      setShowMemoryToken(false);
      void refreshStatus();
    } else {
      stopWaiting();
      clearPoll();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialTab]);

  useEffect(() => {
    if (!open) return undefined;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  useEffect(() => {
    return () => clearPoll();
  }, []);

  // Load saved memories whenever the Memory tab is opened.
  useEffect(() => {
    if (!open || tab !== 'memory') return undefined;
    let cancelled = false;
    setMemoryListBusy(true);
    api<{ memories: MemoryNote[] }>('/api/memory')
      .then((data) => {
        if (!cancelled) setMemoryItems(Array.isArray(data.memories) ? data.memories : []);
      })
      .catch(() => {
        if (!cancelled) setMemoryItems([]);
      })
      .finally(() => {
        if (!cancelled) setMemoryListBusy(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, tab]);

  async function loadMemories(): Promise<void> {
    setMemoryListBusy(true);
    try {
      const data = await api<{ memories: MemoryNote[] }>('/api/memory');
      setMemoryItems(Array.isArray(data.memories) ? data.memories : []);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not load memories.', 'error');
    } finally {
      setMemoryListBusy(false);
    }
  }

  async function handleDeleteMemory(id: string): Promise<void> {
    try {
      await api('/api/memory/delete', { method: 'POST', body: { id } });
      setMemoryItems((items) => items.filter((item) => item.id !== id));
      void refreshStatus();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not delete the memory.', 'error');
    }
  }

  async function handleSaveMemoryToken(clear: boolean): Promise<void> {
    if (!clear && !memoryToken.trim()) {
      setMemoryError('Paste your mcp.gd API token first.');
      return;
    }
    setMemoryBusy(true);
    setMemoryError('');
    try {
      const result = await api<{ mcpGd: { connected: boolean; toolCount: number; error: string | null } }>('/api/settings/memory', {
        method: 'PUT',
        body: clear ? { clearToken: true } : { token: memoryToken.trim() },
      });
      setMemoryToken('');
      void refreshStatus();
      if (clear) notify('mcp.gd token removed.', 'info');
      else if (result.mcpGd?.connected) notify(`mcp.gd connected · ${result.mcpGd.toolCount} memory tools added.`, 'success');
      else notify(result.mcpGd?.error || 'Token saved, but mcp.gd did not connect.', 'error');
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Could not save the token.';
      setMemoryError(message);
      notify(message, 'error');
    } finally {
      setMemoryBusy(false);
    }
  }

  async function handleSignInMcpGd(): Promise<void> {
    if (memorySignInBusy) return;
    setMemoryError('');
    setMemorySignInBusy(true);
    try {
      const result = await api<{ authUrl: string }>('/api/memory/mcp-gd/start', { method: 'POST', body: {} });
      if (!result?.authUrl) throw new Error('Could not start the mcp.gd sign-in.');
      // Leave the app and open mcp.gd in this tab. mcp.gd returns to /auth/mcp-gd/callback.
      window.location.href = result.authUrl;
    } catch (err) {
      setMemoryError(err instanceof Error ? err.message : 'Could not start the mcp.gd sign-in.');
      setMemorySignInBusy(false);
    }
  }

  // Hydrate AI fields from server status until the user edits the form.
  useEffect(() => {
    if (!open || !savedAi || aiDirtyRef.current) return;
    setAiForm({
      provider: savedAi.provider,
      baseUrl: savedAi.baseUrl,
      apiKey: '',
      model: savedAi.model,
      vision: savedAi.vision,
      maxSteps: savedAi.maxSteps,
      temperature: savedAi.temperature,
    });
  }, [open, savedAi?.provider, savedAi?.baseUrl, savedAi?.model, savedAi?.vision, savedAi?.maxSteps, savedAi?.temperature]);

  // Hydrate Gmail client ID until edited.
  useEffect(() => {
    if (!open || gmailDirtyRef.current) return;
    setGmailClientId(savedGmail?.clientId || '');
  }, [open, savedGmail?.clientId]);

  // Prefill the Gmail address when the account is already connected.
  useEffect(() => {
    if (open && savedGmail?.email) setGmailEmail(savedGmail.email);
  }, [open, savedGmail?.email]);

  function updateAi<K extends keyof AiForm>(key: K, value: AiForm[K]) {
    aiDirtyRef.current = true;
    setAiForm((prev) => ({ ...prev, [key]: value }));
    if (aiError) setAiError('');
  }

  function chooseProvider(provider: AIProvider) {
    if (provider === aiForm.provider) return;
    aiDirtyRef.current = true;
    const next = PRESETS[provider];
    setAiForm((prev) => ({
      ...prev,
      provider,
      baseUrl: next.baseUrl,
      model: next.model,
      vision: next.vision,
      apiKey: '',
    }));
    setModels([]);
    setModelsNote('');
    setAiError('');
  }

  async function handleLoadModels() {
    if (!aiForm.baseUrl.trim()) {
      setAiError('Enter a Base URL first.');
      return;
    }
    setModelsBusy(true);
    setAiError('');
    setModelsNote('');
    try {
      const result = await api<{ models: string[]; note?: string }>('/api/ai/models', {
        method: 'POST',
        body: {
          provider: aiForm.provider,
          baseUrl: aiForm.baseUrl.trim(),
          ...(aiForm.apiKey.trim() ? { apiKey: aiForm.apiKey.trim() } : {}),
        },
      });
      const loaded = Array.isArray(result.models) ? result.models : [];
      setModels(loaded);
      setModelsNote(result.note || `${loaded.length} models loaded.`);
      if (loaded.length > 0 && !loaded.includes(aiForm.model.trim())) {
        aiDirtyRef.current = true;
        setAiForm((prev) => ({ ...prev, model: loaded[0] }));
      }
    } catch (err) {
      setModels([]);
      setAiError(err instanceof Error ? err.message : 'Could not load models.');
    } finally {
      setModelsBusy(false);
    }
  }

  async function handleSaveAi() {
    const baseUrl = aiForm.baseUrl.trim();
    const model = aiForm.model.trim();
    if (!/^https?:\/\//i.test(baseUrl)) {
      setAiError('Base URL must start with http:// or https://.');
      return;
    }
    try {
      new URL(baseUrl);
    } catch {
      setAiError('Base URL is not a valid URL.');
      return;
    }
    if (!model) {
      setAiError('Choose or type a model name.');
      return;
    }
    if (preset.needsKey && !aiForm.apiKey.trim() && !hasSavedKey) {
      setAiError(`Enter your ${preset.label} API key first.${preset.keyUrl ? ' Use the free key link above.' : ''}`);
      return;
    }
    setAiBusy(true);
    setAiError('');
    try {
      const result = await api<{ check?: string }>('/api/settings/ai', {
        method: 'PUT',
        body: {
          provider: aiForm.provider,
          baseUrl,
          model,
          vision: aiForm.vision,
          maxSteps: Number(aiForm.maxSteps) || 40,
          temperature: Number.isFinite(Number(aiForm.temperature)) ? Number(aiForm.temperature) : 0.2,
          ...(aiForm.apiKey.trim() ? { apiKey: aiForm.apiKey.trim() } : {}),
        },
      });
      aiDirtyRef.current = false;
      await refreshStatus();
      if (aiForm.provider === 'gemini') {
        notify(result?.check ? `Gemini connected · ${result.check}` : 'Gemini connected — ready to use.', 'success');
      } else {
        notify('AI settings saved', 'success');
      }
      onClose();
    } catch (err) {
      setAiError(err instanceof Error ? err.message : 'Could not save AI settings.');
    } finally {
      setAiBusy(false);
    }
  }

  async function copyText(text: string, key: string, message = 'Copied to clipboard') {
    let ok = false;
    try {
      await navigator.clipboard.writeText(text);
      ok = true;
    } catch {
      try {
        const helper = document.createElement('textarea');
        helper.value = text;
        helper.style.position = 'fixed';
        helper.style.opacity = '0';
        document.body.appendChild(helper);
        helper.select();
        ok = document.execCommand('copy');
        document.body.removeChild(helper);
      } catch {
        ok = false;
      }
    }
    if (ok) {
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((current) => (current === key ? '' : current)), 1800);
      notify(message, 'success');
    } else {
      notify('Could not copy automatically. Select the text and copy it manually.', 'error');
    }
  }

  async function saveGmailCredentials(showToast: boolean): Promise<boolean> {
    const clientId = gmailClientId.trim();
    const clientSecret = gmailSecret.trim();
    if (!clientId) {
      setGmailError('Paste your Google OAuth Client ID first.');
      return false;
    }
    if (!clientSecret && !gmailHasSavedSecret) {
      setGmailError('Paste your Google OAuth Client Secret too.');
      return false;
    }
    try {
      await api('/api/gmail/credentials', {
        method: 'PUT',
        body: { clientId, ...(clientSecret ? { clientSecret } : {}) },
      });
      gmailDirtyRef.current = false;
      setGmailSecret('');
      await refreshStatus();
      if (showToast) notify('Gmail credentials saved', 'success');
      setGmailError('');
      return true;
    } catch (err) {
      setGmailError(err instanceof Error ? err.message : 'Could not save Gmail credentials.');
      return false;
    }
  }

  async function handleSaveGmailCredentials() {
    if (gmailBusy || gmailWaiting) return;
    setGmailBusy(true);
    await saveGmailCredentials(true);
    setGmailBusy(false);
  }

  function finishGmailSuccess(account: GmailStatusPublic) {
    clearPoll();
    setGmailWaiting(false);
    setGmailBusy(false);
    setGmailSecret('');
    setManualAuthUrl('');
    setGmailError('');
    gmailDirtyRef.current = false;
    void refreshStatus().then(() => notify(`Gmail connected${account.email ? ` as ${account.email}` : ''}`, 'success'));
  }

  async function pollGmail(attempt: number) {
    try {
      const current = await api<GmailStatusPublic>('/api/gmail/status');
      if (current.connected) {
        finishGmailSuccess(current);
        return;
      }
    } catch {
      // Keep polling; a transient error should not end sign-in.
    }
    const popup = popupRef.current;
    const finishedPopup = popup ? popup.closed : false;
    if (finishedPopup || attempt > 100) {
      // One final check, because the callback page closes just after it reports success.
      try {
        const current = await api<GmailStatusPublic>('/api/gmail/status');
        if (current.connected) {
          finishGmailSuccess(current);
          return;
        }
      } catch {
        // Fall through to the timeout message.
      }
      clearPoll();
      setGmailWaiting(false);
      setGmailBusy(false);
      setGmailError('Gmail sign-in was not completed. If Google showed an error, double-check the redirect URI above and try again.');
    }
  }

  function startPolling() {
    clearPoll();
    let attempt = 0;
    pollRef.current = window.setInterval(() => {
      attempt += 1;
      void pollGmail(attempt);
    }, 1300);
  }

  async function handleConnectGmail() {
    if (gmailBusy || gmailWaiting) return;
    const popup = window.open('about:blank', 'fc_gmail_oauth', 'width=640,height=780');
    popupRef.current = popup;
    setGmailBusy(true);
    setGmailError('');
    setManualAuthUrl('');
    try {
      const needsSave =
        !savedGmail?.hasCredentials || gmailDirtyRef.current || Boolean(gmailSecret.trim()) || gmailClientId.trim() !== (savedGmail?.clientId || '');
      if (needsSave) {
        const ok = await saveGmailCredentials(false);
        if (!ok) {
          popup?.close();
          setGmailBusy(false);
          return;
        }
      }
      const result = await api<{ authUrl: string; redirectUri: string }>('/api/gmail/connect', { method: 'POST' });
      if (popup) {
        try {
          popup.location.href = result.authUrl;
        } catch {
          setManualAuthUrl(result.authUrl);
        }
      } else {
        setManualAuthUrl(result.authUrl);
      }
      setGmailWaiting(true);
      startPolling();
    } catch (err) {
      popup?.close();
      setGmailBusy(false);
      setGmailWaiting(false);
      setGmailError(err instanceof Error ? err.message : 'Could not start Gmail sign-in.');
    }
  }

  async function handleConnectAppPassword() {
    if (appPasswordBusy || gmailBusy || gmailWaiting) return;
    const email = gmailEmail.trim();
    const appPassword = gmailAppPassword.replace(/[\s-]+/g, '');
    if (!email) {
      setGmailError('Enter your full Gmail address first.');
      return;
    }
    if (appPassword.length !== 16) {
      setGmailError('Paste the 16-character app password from myaccount.google.com/apppasswords (not your normal Google password).');
      return;
    }
    setAppPasswordBusy(true);
    setGmailError('');
    try {
      const result = await api<{ email: string; gmail: GmailStatusPublic }>('/api/gmail/app-password', {
        method: 'POST',
        body: { email, appPassword },
      });
      setGmailAppPassword('');
      setGmailEmail(result.email || email);
      await refreshStatus();
      notify(`Gmail connected${result.email ? ` as ${result.email}` : ''}`, 'success');
    } catch (err) {
      setGmailError(err instanceof Error ? err.message : 'Could not connect Gmail with that app password.');
    } finally {
      setAppPasswordBusy(false);
    }
  }

  async function handleDisconnectGmail() {
    if (gmailBusy || appPasswordBusy) return;
    setGmailBusy(true);
    setGmailError('');
    clearPoll();
    try {
      await api('/api/gmail/disconnect', { method: 'POST' });
      setGmailAppPassword('');
      await refreshStatus();
      notify('Gmail disconnected', 'info');
    } catch (err) {
      setGmailError(err instanceof Error ? err.message : 'Could not disconnect Gmail.');
    } finally {
      setGmailBusy(false);
      setGmailWaiting(false);
    }
  }

  if (!open) return null;

  const remoteUrl = status?.mcpUrl || `${window.location.origin}/mcp`;
  const remoteConfig = JSON.stringify(
    {
      mcpServers: {
        'free-computer': {
          type: 'http',
          url: remoteUrl,
          headers: { Authorization: `Bearer ${token}` },
        },
      },
    },
    null,
    2,
  );
  const stdioConfig = JSON.stringify(
    {
      mcpServers: {
        'free-computer': {
          command: 'npm',
          args: ['run', '--silent', 'mcp'],
          cwd: status?.projectRoot || '.',
        },
      },
    },
    null,
    2,
  );
  const maskedRemoteConfig = showKey ? remoteConfig : remoteConfig.split(token).join('fc_••••••••••••');
  const toolNames = status?.toolNames || [];
  const isCodeTool = (name: string) => name.startsWith('file_') || name.startsWith('terminal_') || name.startsWith('sandbox_');
  const isCreativeTool = (name: string) => ['generate_image', 'youtube_transcript'].includes(name);
  const groups = [
    { key: 'browser', label: 'Browser', names: toolNames.filter((name) => name.startsWith('browser_')) },
    { key: 'gmail', label: 'Gmail', names: toolNames.filter((name) => name.startsWith('gmail_')) },
    { key: 'code', label: 'Code', names: toolNames.filter(isCodeTool) },
    { key: 'creative', label: 'Creative', names: toolNames.filter(isCreativeTool) },
    {
      key: 'utility',
      label: 'Utility',
      names: toolNames.filter(
        (name) => !name.startsWith('browser_') && !name.startsWith('gmail_') && !isCodeTool(name) && !isCreativeTool(name),
      ),
    },
  ].filter((group) => group.names.length > 0);
  const gmailConnectedViaApp = savedGmail?.method === 'app-password';
  const gmailRedirectUri = savedGmail?.redirectUri || `${window.location.origin}/auth/google/callback`;
  const oauthFields = (
    <>
      <div className="field">
        <label htmlFor="gmail-client-id">OAuth Client ID</label>
        <input
          id="gmail-client-id"
          className="settings-input"
          value={gmailClientId}
          onChange={(event) => {
            gmailDirtyRef.current = true;
            setGmailClientId(event.target.value);
            if (gmailError) setGmailError('');
          }}
          placeholder="1234567890-xxxx.apps.googleusercontent.com"
          spellCheck={false}
          autoComplete="off"
        />
      </div>
      <div className="field">
        <label htmlFor="gmail-client-secret">OAuth Client Secret</label>
        <div className="secret-input">
          <input
            id="gmail-client-secret"
            className="settings-input"
            type={showSecret ? 'text' : 'password'}
            value={gmailSecret}
            onChange={(event) => {
              gmailDirtyRef.current = true;
              setGmailSecret(event.target.value);
              if (gmailError) setGmailError('');
            }}
            placeholder={gmailHasSavedSecret ? 'Saved — leave blank to keep it' : 'Paste the Client Secret'}
            spellCheck={false}
            autoComplete="off"
          />
          <button
            type="button"
            className="secret-toggle"
            onClick={() => setShowSecret((value) => !value)}
            aria-label={showSecret ? 'Hide client secret' : 'Show client secret'}
            title={showSecret ? 'Hide client secret' : 'Show client secret'}
          >
            {showSecret ? <EyeOff size={16} /> : <Eye size={16} />}
          </button>
        </div>
        <div className="field-hint">
          Stored only in .data/config.json on this server (or set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in .env). The
          Google sign-in permission (Gmail modify) lets the AI read, send, and organize mail.
        </div>
      </div>
    </>
  );

  return (
    <div
      className="settings-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <aside className="settings-panel" role="dialog" aria-modal="true" aria-label="Connections and setup">
        <header className="settings-head">
          <div>
            <span className="panel-kicker">Setup</span>
            <h2>Connections</h2>
          </div>
          <button type="button" className="icon-button settings-close" onClick={onClose} aria-label="Close settings">
            <X size={19} />
          </button>
        </header>

        <nav className="settings-tabs" role="tablist" aria-label="Settings sections">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'ai'}
            className={tab === 'ai' ? 'active' : ''}
            onClick={() => setTab('ai')}
          >
            <Bot size={15} /> AI operator
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'gmail'}
            className={tab === 'gmail' ? 'active' : ''}
            onClick={() => setTab('gmail')}
          >
            <Mail size={15} /> Gmail
            {gmailConnected && <span className="tab-ok-dot" aria-label="Connected" />}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'memory'}
            className={tab === 'memory' ? 'active' : ''}
            onClick={() => setTab('memory')}
          >
            <Brain size={15} /> Memory
            {savedMcpGd?.connected && <span className="tab-ok-dot" aria-label="Connected" />}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'mcp'}
            className={tab === 'mcp' ? 'active' : ''}
            onClick={() => setTab('mcp')}
          >
            <Plug size={15} /> MCP &amp; setup
          </button>
        </nav>

        <div className="settings-body">
          {tab === 'ai' && (
            <div className="settings-section">
              <div className="section-intro">
                <h3>Connect an AI</h3>
                <p>
                  <strong>Free · No key</strong> works right away. Connect <strong>Google Gemini</strong> with your own
                  API key for much faster answers with streaming and screenshots. The AI must support{' '}
                  <strong>tool calling</strong> so it can use the browser and Gmail. Keys stay on this server.
                </p>
              </div>

              <div className="provider-grid" role="radiogroup" aria-label="AI provider">
                {PROVIDER_ORDER.map((provider) => {
                  const item = PRESETS[provider];
                  const active = aiForm.provider === provider;
                  return (
                    <button
                      type="button"
                      role="radio"
                      aria-checked={active}
                      key={provider}
                      className={`provider-card ${active ? 'active' : ''}`}
                      onClick={() => chooseProvider(provider)}
                    >
                      <span className="provider-card-top">
                        <strong>{item.label}</strong>
                        {active && <Check size={14} />}
                      </span>
                      <span className="provider-card-sub">{item.tagline}</span>
                    </button>
                  );
                })}
              </div>

              <div className="preset-help">
                <Sparkles size={14} />
                <span>{preset.help}</span>
              </div>

              {preset.keyUrl && (
                <a className="key-link" href={preset.keyUrl} target="_blank" rel="noopener noreferrer">
                  {preset.keyLabel} <ExternalLink size={13} />
                </a>
              )}

              {aiForm.provider !== 'free' && (
                <>
                  <div className="field">
                    <label htmlFor="ai-base-url">Base URL</label>
                    <input
                      id="ai-base-url"
                      className="settings-input"
                      value={aiForm.baseUrl}
                      onChange={(event) => updateAi('baseUrl', event.target.value)}
                      placeholder="https://…/v1"
                      spellCheck={false}
                      autoComplete="off"
                    />
                  </div>

                  <div className="field">
                    <label htmlFor="ai-api-key">API key</label>
                    <div className="secret-input">
                      <input
                        id="ai-api-key"
                        className="settings-input"
                        type={showApiKey ? 'text' : 'password'}
                        value={aiForm.apiKey}
                        onChange={(event) => updateAi('apiKey', event.target.value)}
                        placeholder={
                          hasSavedKey ? 'Saved — leave blank to keep it' : preset.needsKey ? 'Paste your API key' : 'Optional for this provider'
                        }
                        spellCheck={false}
                        autoComplete="off"
                      />
                      <button
                        type="button"
                        className="secret-toggle"
                        onClick={() => setShowApiKey((value) => !value)}
                        aria-label={showApiKey ? 'Hide API key' : 'Show API key'}
                        title={showApiKey ? 'Hide API key' : 'Show API key'}
                      >
                        {showApiKey ? <EyeOff size={16} /> : <Eye size={16} />}
                      </button>
                    </div>
                    <div className="field-hint">
                      {hasSavedKey
                        ? 'A key is saved for this endpoint. Leave the field blank unless you want to replace it.'
                        : preset.needsKey
                          ? 'Free keys work without a credit card. The key is stored only in .data/config.json on this server.'
                          : 'Not needed for the default local setup.'}
                    </div>
                  </div>
                </>
              )}
              {aiForm.provider === 'free' && (
                <div className="field-hint is-note">No API key, signup, or payment is needed for this provider. Nothing leaves this server except the request to the public free AI relays.</div>
              )}

              <div className="field">
                <label htmlFor="ai-model">Model</label>
                <div className="model-row">
                  <input
                    id="ai-model"
                    className="settings-input"
                    value={aiForm.model}
                    onChange={(event) => updateAi('model', event.target.value)}
                    placeholder="Model ID"
                    list="fc-model-list"
                    spellCheck={false}
                    autoComplete="off"
                  />
                  <button
                    type="button"
                    className="btn btn-ghost btn-small load-models"
                    onClick={() => void handleLoadModels()}
                    disabled={modelsBusy || !aiForm.baseUrl.trim()}
                  >
                    {modelsBusy ? <Loader2 size={14} className="spin" /> : <RefreshCw size={14} />}
                    {modelsBusy ? 'Loading…' : 'Load models'}
                  </button>
                </div>
                <datalist id="fc-model-list">
                  {models.map((model) => (
                    <option key={model} value={model} />
                  ))}
                </datalist>
                {models.length > 0 && (
                  <select
                    className="settings-input model-select"
                    value={models.includes(aiForm.model.trim()) ? aiForm.model.trim() : ''}
                    onChange={(event) => {
                      if (event.target.value) updateAi('model', event.target.value);
                    }}
                    aria-label="Pick a loaded model"
                  >
                    <option value="">Pick from {models.length} loaded models…</option>
                    {models.map((model) => (
                      <option key={model} value={model}>
                        {model}
                      </option>
                    ))}
                  </select>
                )}
                {modelsNote && <div className="field-hint is-note">{modelsNote}</div>}
              </div>

              <label className="toggle-row">
                <input
                  type="checkbox"
                  checked={aiForm.vision}
                  onChange={(event) => updateAi('vision', event.target.checked)}
                />
                <span className="toggle-ui" aria-hidden="true" />
                <span className="toggle-copy">
                  <strong>Send screenshots to the AI</strong>
                  <small>Lets the AI see pages, video frames, and generated images. Turn this off for text-only models.</small>
                </span>
              </label>

              <div className="field-row">
                <div className="field">
                  <label htmlFor="ai-max-steps">Max tool steps</label>
                  <input
                    id="ai-max-steps"
                    className="settings-input"
                    type="number"
                    min={1}
                    max={100}
                    value={aiForm.maxSteps}
                    onChange={(event) => updateAi('maxSteps', Number(event.target.value))}
                  />
                </div>
                <div className="field">
                  <label htmlFor="ai-temperature">Creativity (0–1)</label>
                  <input
                    id="ai-temperature"
                    className="settings-input"
                    type="number"
                    min={0}
                    max={1}
                    step={0.1}
                    value={aiForm.temperature}
                    onChange={(event) => updateAi('temperature', Number(event.target.value))}
                  />
                </div>
              </div>
              <p className="field-hint">
                Each tool step is one action (search, click, read an email, and so on). 30 steps is good for most tasks.
              </p>

              {aiError && (
                <div className="settings-error" role="alert">
                  {aiError}
                </div>
              )}

              <div className="settings-actions">
                <button type="button" className="btn btn-primary" onClick={() => void handleSaveAi()} disabled={aiBusy}>
                  {aiBusy ? <Loader2 size={15} className="spin" /> : <Check size={15} />}
                  {aiBusy
                    ? aiForm.provider === 'gemini'
                      ? 'Checking key with Google…'
                      : 'Saving…'
                    : aiForm.provider === 'gemini'
                      ? 'Connect Gemini'
                      : 'Save AI settings'}
                </button>
              </div>
            </div>
          )}

          {tab === 'gmail' && (
            <div className="settings-section">
              <div className="section-intro">
                <h3>Connect Gmail</h3>
                <p>
                  <strong>Sign in with Google</strong> to let the AI search, read, send, reply to, archive, and trash
                  email when you ask. Prefer no setup? Use a free Google <strong>app password</strong> instead, or just
                  sign in to Gmail inside the virtual browser.
                </p>
              </div>

              {gmailConnected ? (
                <div className="connected-card">
                  <span className="connected-icon">
                    <Check size={17} />
                  </span>
                  <div className="connected-copy">
                    <strong>Gmail is connected</strong>
                    <span>
                      {savedGmail?.email || 'Your Google account'}
                      {savedGmail?.method ? ` · ${gmailConnectedViaApp ? 'App password' : 'Google sign-in'}` : ''}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="btn btn-ghost btn-small"
                    onClick={() => void handleDisconnectGmail()}
                    disabled={gmailBusy}
                  >
                    Disconnect
                  </button>
                </div>
              ) : (
                savedGmail?.error && (
                  <div className="settings-error" role="alert">
                    {savedGmail.error}
                  </div>
                )
              )}

              {!gmailConnected && (
                <div className="gmail-quick gmail-app-password-card">
                  <div className="gmail-quick-head">
                    <span className="gmail-quick-icon">
                      <Zap size={17} />
                    </span>
                    <div>
                      <strong>Or connect with an app password</strong>
                      <span>About 2 minutes · no Google Cloud project</span>
                    </div>
                    <span className="gmail-quick-badge">No Cloud project</span>
                  </div>

                  <ol className="setup-steps gmail-quick-steps">
                    <li>
                      Turn on{' '}
                      <a
                        href="https://myaccount.google.com/signinoptions/two-step-verification"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        2-Step Verification <ExternalLink size={11} />
                      </a>{' '}
                      for your Google account (if it is not on yet).
                    </li>
                    <li>
                      Open{' '}
                      <a href="https://myaccount.google.com/apppasswords" target="_blank" rel="noopener noreferrer">
                        Google App passwords <ExternalLink size={11} />
                      </a>{' '}
                      and create one named <strong>Free Computer</strong>.
                    </li>
                    <li>Copy the 16-letter password Google shows, paste it below, and click Connect Gmail.</li>
                  </ol>

                  <div className="field">
                    <label htmlFor="gmail-quick-email">Gmail address</label>
                    <input
                      id="gmail-quick-email"
                      className="settings-input"
                      type="email"
                      value={gmailEmail}
                      onChange={(event) => {
                        setGmailEmail(event.target.value);
                        if (gmailError) setGmailError('');
                      }}
                      placeholder="name@gmail.com"
                      spellCheck={false}
                      autoComplete="email"
                    />
                  </div>

                  <div className="field">
                    <label htmlFor="gmail-quick-password">16-character app password</label>
                    <div className="secret-input">
                      <input
                        id="gmail-quick-password"
                        className="settings-input"
                        type={showAppPassword ? 'text' : 'password'}
                        value={gmailAppPassword}
                        onChange={(event) => {
                          setGmailAppPassword(event.target.value);
                          if (gmailError) setGmailError('');
                        }}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter') void handleConnectAppPassword();
                        }}
                        placeholder="abcd efgh ijkl mnop"
                        spellCheck={false}
                        autoComplete="off"
                      />
                      <button
                        type="button"
                        className="secret-toggle"
                        onClick={() => setShowAppPassword((value) => !value)}
                        aria-label={showAppPassword ? 'Hide app password' : 'Show app password'}
                        title={showAppPassword ? 'Hide app password' : 'Show app password'}
                      >
                        {showAppPassword ? <EyeOff size={16} /> : <Eye size={16} />}
                      </button>
                    </div>
                    <div className="field-hint">
                      Spaces are fine. Use the app password from Google, not your normal Google password. It is saved only
                      on this server in <code>.data/gmail-app-password.json</code>.
                    </div>
                  </div>

                  {gmailError && (
                    <div className="settings-error" role="alert">
                      {gmailError}
                    </div>
                  )}

                  <div className="settings-actions">
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={() => void handleConnectAppPassword()}
                      disabled={appPasswordBusy || gmailBusy || gmailWaiting}
                    >
                      {appPasswordBusy ? <Loader2 size={15} className="spin" /> : <ShieldCheck size={15} />}
                      {appPasswordBusy ? 'Checking with Google…' : 'Connect Gmail'}
                    </button>
                  </div>
                  <div className="soft-tip">
                    No &quot;App passwords&quot; option? School, work, or Advanced Protection accounts may not allow them.
                    Use Sign in with Google above, or open Gmail in the virtual browser and sign in by hand.
                  </div>
                </div>
              )}

              {gmailConnected && gmailError && (
                <div className="settings-error" role="alert">
                  {gmailError}
                </div>
              )}

              <details className="setup-steps-wrap gmail-oauth-wrap gmail-google-card" open={!gmailConnected}>
                <summary>
                  {gmailConnected
                    ? 'Google sign-in · change OAuth app credentials'
                    : 'Sign in with Google — recommended (free one-time setup)'}
                </summary>
                {!savedGmail?.hasCredentials && (
                  <ol className="setup-steps">
                  <li>
                    Open the{' '}
                    <a href="https://console.cloud.google.com/projectcreate" target="_blank" rel="noopener noreferrer">
                      Google Cloud Console <ExternalLink size={11} />
                    </a>{' '}
                    and create a project (any name). No billing is needed.
                  </li>
                  <li>
                    Enable the{' '}
                    <a
                      href="https://console.cloud.google.com/apis/library/gmail.googleapis.com"
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      Gmail API <ExternalLink size={11} />
                    </a>
                    .
                  </li>
                  <li>
                    Go to{' '}
                    <a
                      href="https://console.cloud.google.com/apis/credentials/consent"
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      OAuth consent screen <ExternalLink size={11} />
                    </a>
                    , choose <strong>External</strong>, publish or keep it in Testing, and add your own Gmail address as a
                    test user.
                  </li>
                  <li>
                    Go to{' '}
                    <a href="https://console.cloud.google.com/apis/credentials" target="_blank" rel="noopener noreferrer">
                      Credentials <ExternalLink size={11} />
                    </a>
                    , click <strong>Create credentials → OAuth client ID → Web application</strong>, and add this exact
                    authorized redirect URI:
                    <div className="copy-row redirect-row">
                      <code>{savedGmail?.redirectUri || `${window.location.origin}/auth/google/callback`}</code>
                      <button
                        type="button"
                        className="copy-button"
                        onClick={() =>
                          void copyText(
                            savedGmail?.redirectUri || `${window.location.origin}/auth/google/callback`,
                            'redirect',
                            'Redirect URI copied',
                          )
                        }
                        aria-label="Copy redirect URI"
                      >
                        {copiedKey === 'redirect' ? <Check size={14} /> : <Copy size={14} />}
                        Copy
                      </button>
                    </div>
                  </li>
                  <li>Paste the Client ID and Client Secret below, then click Sign in with Google.</li>
                  </ol>
                )}
                {!savedGmail?.hasCredentials && (
                  <p className="gmail-google-lead">
                    This uses your own free Google Cloud OAuth app. Google does not charge for it and no billing account is
                    needed. You only do this once per computer — after that it is one click.
                  </p>
                )}

                {savedGmail?.hasCredentials ? (
                  <details className="gmail-cred-details">
                    <summary>Change Google OAuth app credentials</summary>
                    {oauthFields}
                  </details>
                ) : (
                  oauthFields
                )}

              {gmailWaiting && (
                <div className="waiting-box" role="status">
                  <Loader2 size={15} className="spin" />
                  <div>
                    <strong>Waiting for Google sign-in…</strong>
                    <span>
                      Finish in the Google popup. This panel updates by itself after you approve access.
                      {manualAuthUrl && (
                        <>
                          {' '}
                          <a href={manualAuthUrl} target="_blank" rel="noopener noreferrer">
                            Open sign-in page <ExternalLink size={11} />
                          </a>
                        </>
                      )}
                    </span>
                  </div>
                </div>
              )}
              {!gmailWaiting && manualAuthUrl && (
                <div className="waiting-box" role="status">
                  <ExternalLink size={15} />
                  <div>
                    <strong>Popup blocked</strong>
                    <span>
                      <a href={manualAuthUrl} target="_blank" rel="noopener noreferrer">
                        Open the Google sign-in page in a new tab <ExternalLink size={11} />
                      </a>{' '}
                      to finish connecting.
                    </span>
                  </div>
                </div>
              )}

              <div className="settings-actions">
                {savedGmail?.hasCredentials && (
                  <button
                    type="button"
                    className="btn btn-ghost"
                    onClick={() => void handleSaveGmailCredentials()}
                    disabled={gmailBusy || gmailWaiting || appPasswordBusy}
                  >
                    {gmailBusy && !gmailWaiting ? <Loader2 size={15} className="spin" /> : null}
                    Save OAuth credentials
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => void handleConnectGmail()}
                  disabled={gmailBusy || gmailWaiting || appPasswordBusy}
                >
                  {gmailBusy || gmailWaiting ? <Loader2 size={15} className="spin" /> : <Mail size={15} />}
                  {gmailWaiting ? 'Waiting for sign-in…' : gmailConnected ? 'Reconnect with Google' : 'Sign in with Google'}
                </button>
              </div>

              <div className="soft-tip">
                <strong>No setup at all:</strong> use Gmail inside the virtual browser. Sign in there once, then ask the AI
                to work with your inbox on the page.
                {onOpenBrowser && (
                  <button
                    type="button"
                    className="btn btn-ghost btn-small gmail-browser-button"
                    onClick={() => onOpenBrowser('https://mail.google.com')}
                  >
                    <Globe size={14} /> Open Gmail in the virtual browser
                  </button>
                )}
              </div>
              </details>
            </div>
          )}

          {tab === 'memory' && (
            <div className="settings-section">
              <div className="section-intro">
                <h3>Long-term memory</h3>
                <p>
                  The AI saves short notes here when you ask it to remember something. Every new chat starts with these
                  notes, and they are saved with your cloud backup. The <strong>mcp.gd</strong> card below connects your
                  own cloud memory account for larger files.
                </p>
              </div>

              <div className="memory-list-head">
                <strong>Saved notes{memoryItems.length ? ` (${memoryItems.length})` : ''}</strong>
                <button type="button" className="btn btn-ghost btn-small" onClick={() => void loadMemories()} disabled={memoryListBusy}>
                  {memoryListBusy ? <Loader2 size={14} className="spin" /> : <RefreshCw size={14} />} Refresh
                </button>
              </div>
              {memoryItems.length === 0 ? (
                <p className="field-hint">
                  {memoryListBusy
                    ? 'Loading…'
                    : 'No saved memories yet. In chat, say “Remember that…” and the AI saves a note here.'}
                </p>
              ) : (
                <ul className="memory-list">
                  {memoryItems.map((item) => (
                    <li key={item.id} className="memory-item">
                      <div className="memory-copy">
                        <p>{item.text}</p>
                        <span className="memory-meta">
                          {item.updatedAt.slice(0, 10)}
                          {item.tags.length ? ` · ${item.tags.join(', ')}` : ''}
                        </span>
                      </div>
                      <button
                        type="button"
                        className="icon-button"
                        onClick={() => void handleDeleteMemory(item.id)}
                        aria-label={`Delete memory ${item.id}`}
                        title="Delete memory"
                      >
                        <Trash2 size={15} />
                      </button>
                    </li>
                  ))}
                </ul>
              )}

              <div className="memory-gd-card">
                <div className="gmail-quick-head">
                  <span className="gmail-quick-icon">
                    <Database size={17} />
                  </span>
                  <div>
                    <strong>mcp.gd cloud memory</strong>
                    <span>Optional · free account at mcp.gd · 10 GB free</span>
                  </div>
                </div>
                <p className="field-hint">
                  Sign in with your free mcp.gd account to give the AI larger cloud memory files (10 GB free). Click{' '}
                  <strong>Sign in with mcp.gd</strong>, sign in and approve on mcp.gd, and you come back here connected —
                  no key to copy. Server or CI? An API token works too (below).
                </p>
                {!savedMcpGd?.connected && (
                  <div className="settings-actions">
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={() => void handleSignInMcpGd()}
                      disabled={memorySignInBusy || memoryBusy}
                    >
                      {memorySignInBusy ? <Loader2 size={15} className="spin" /> : <LogIn size={15} />}
                      {memorySignInBusy
                        ? 'Opening mcp.gd…'
                        : savedMcpGd?.hasOAuth
                          ? 'Sign in with mcp.gd again'
                          : 'Sign in with mcp.gd'}
                    </button>
                    <a className="key-link" href="https://mcp.gd/login" target="_blank" rel="noopener noreferrer">
                      Open mcp.gd <ExternalLink size={13} />
                    </a>
                  </div>
                )}
                {savedMcpGd?.connected ? (
                  <div className="connected-card">
                    <span className="connected-icon">
                      <Check size={17} />
                    </span>
                    <div className="connected-copy">
                      <strong>mcp.gd is connected</strong>
                      <span>
                        {savedMcpGd.toolCount} memory tools added to the AI
                        {savedMcpGd.authMode === 'oauth' ? ' · signed in' : savedMcpGd.authMode === 'token' ? ' · API token' : ''}
                      </span>
                    </div>
                    <button
                      type="button"
                      className="btn btn-ghost btn-small"
                      onClick={() => void handleSaveMemoryToken(true)}
                      disabled={memoryBusy}
                    >
                      Disconnect
                    </button>
                  </div>
                ) : (
                  savedMcpGd?.error && (
                    <div className="settings-error" role="alert">
                      {savedMcpGd.error}
                    </div>
                  )
                )}
                {!savedMcpGd?.connected && (
                  <details className="memory-token-details">
                    <summary>Use an API token instead (servers, CI, or headless use)</summary>
                    <div className="field">
                      <label htmlFor="memory-gd-token">mcp.gd API token</label>
                      <div className="secret-input">
                        <input
                          id="memory-gd-token"
                          className="settings-input"
                          type={showMemoryToken ? 'text' : 'password'}
                          value={memoryToken}
                          onChange={(event) => {
                            setMemoryToken(event.target.value);
                            if (memoryError) setMemoryError('');
                          }}
                          placeholder={savedMcpGd?.hasToken ? 'Paste a new token to replace the saved one' : 'Paste your mcp.gd API token'}
                          spellCheck={false}
                          autoComplete="off"
                        />
                        <button
                          type="button"
                          className="secret-toggle"
                          onClick={() => setShowMemoryToken((value) => !value)}
                          aria-label={showMemoryToken ? 'Hide token' : 'Show token'}
                          title={showMemoryToken ? 'Hide token' : 'Show token'}
                        >
                          {showMemoryToken ? <EyeOff size={16} /> : <Eye size={16} />}
                        </button>
                      </div>
                    </div>
                    {memoryError && (
                      <div className="settings-error" role="alert">
                        {memoryError}
                      </div>
                    )}
                    <div className="settings-actions">
                      <button type="button" className="btn btn-ghost" onClick={() => void handleSaveMemoryToken(false)} disabled={memoryBusy}>
                        {memoryBusy ? <Loader2 size={15} className="spin" /> : <Save size={15} />}
                        {memoryBusy ? 'Connecting…' : 'Save token & connect'}
                      </button>
                      {savedMcpGd?.hasToken && (
                        <button type="button" className="btn btn-ghost" onClick={() => void handleSaveMemoryToken(true)} disabled={memoryBusy}>
                          Remove token
                        </button>
                      )}
                    </div>
                  </details>
                )}
              </div>
            </div>
          )}

          {tab === 'mcp' && (
            <div className="settings-section">
              <div className="section-intro">
                <h3>Use it from any MCP client</h3>
                <p>
                  Free Computer is also a standard Model Context Protocol server. Connect Claude Desktop, Cursor, VS
                  Code, another agent, or your own app and give it the same browser, coding workspace, terminal, Gmail,
                  and creative tools.
                </p>
              </div>

              <div className="tool-summary">
                <div className="tool-count">
                  <strong>{status?.toolCount ?? 48}</strong>
                  <span>tools ready</span>
                </div>
                <div className="tool-badges">
                  {groups.map((group) => (
                    <span key={group.key} className={`tool-badge badge-${group.key}`}>
                      {group.names.length} {group.label}
                    </span>
                  ))}
                </div>
              </div>

              <div className="mcp-block">
                <div className="mcp-block-head">
                  <Terminal size={15} />
                  <div>
                    <strong>One-command setup for your MCP client</strong>
                    <span>
                      Writes the MCP config for Claude Desktop, Cursor, VS Code, or Claude Code on this computer. That client
                      then gets every tool on this virtual computer.
                    </span>
                  </div>
                </div>
                <div className="copy-row">
                  <code>npm run mcp:connect -- --client cursor</code>
                  <button
                    type="button"
                    className="copy-button"
                    onClick={() => void copyText('npm run mcp:connect -- --client cursor', 'mcp-connect', 'Connect command copied')}
                  >
                    {copiedKey === 'mcp-connect' ? <Check size={14} /> : <Copy size={14} />}
                    Copy
                  </button>
                </div>
                <p className="field-hint">
                  Replace <code>cursor</code> with <code>claude</code>, <code>vscode</code>, <code>claude-code</code>, or{' '}
                  <code>all</code>. Run <code>npm run mcp:connect -- --print</code> to see the configs without writing them.
                  Restart the client after setup.
                </p>
              </div>

              <div className="mcp-block">
                <div className="mcp-block-head">
                  <Server size={15} />
                  <div>
                    <strong>Remote MCP · Streamable HTTP</strong>
                    <span>Uses the same live browser, coding workspace, terminal, and Gmail connection as this app.</span>
                  </div>
                </div>
                <div className="copy-row">
                  <code>{remoteUrl}</code>
                  <button
                    type="button"
                    className="copy-button"
                    onClick={() => void copyText(remoteUrl, 'mcp-url', 'MCP URL copied')}
                  >
                    {copiedKey === 'mcp-url' ? <Check size={14} /> : <Copy size={14} />}
                    Copy
                  </button>
                </div>
                <div className="mcp-code-head">
                  <span>Client config (includes your access key)</span>
                  <div className="mcp-code-actions">
                    <button type="button" className="text-button" onClick={() => setShowKey((value) => !value)}>
                      {showKey ? <EyeOff size={13} /> : <Eye size={13} />}
                      {showKey ? 'Hide key' : 'Reveal key'}
                    </button>
                    <button
                      type="button"
                      className="copy-button"
                      onClick={() => void copyText(remoteConfig, 'remote-config', 'MCP config copied')}
                    >
                      {copiedKey === 'remote-config' ? <Check size={14} /> : <Copy size={14} />}
                      Copy config
                    </button>
                  </div>
                </div>
                <pre className="code-block">{maskedRemoteConfig}</pre>
                <p className="field-hint">
                  Send the header <code>Authorization: Bearer &lt;access key&gt;</code> with every request. Some clients
                  call this header <code>headers</code> in their config file; import the JSON above or enter the URL and
                  key manually.
                </p>
              </div>

              <div className="mcp-block">
                <div className="mcp-block-head">
                  <Terminal size={15} />
                  <div>
                    <strong>Local MCP · stdio</strong>
                    <span>Starts its own headless browser profile and uses the same coding workspace and saved Gmail login.</span>
                  </div>
                </div>
                <div className="copy-row">
                  <code>npm run --silent mcp</code>
                  <button
                    type="button"
                    className="copy-button"
                    onClick={() => void copyText('npm run --silent mcp', 'stdio-cmd', 'Command copied')}
                  >
                    {copiedKey === 'stdio-cmd' ? <Check size={14} /> : <Copy size={14} />}
                    Copy
                  </button>
                </div>
                <div className="mcp-code-head">
                  <span>Example stdio client config</span>
                  <button
                    type="button"
                    className="copy-button"
                    onClick={() => void copyText(stdioConfig, 'stdio-config', 'Stdio config copied')}
                  >
                    {copiedKey === 'stdio-config' ? <Check size={14} /> : <Copy size={14} />}
                    Copy config
                  </button>
                </div>
                <pre className="code-block">{stdioConfig}</pre>
                <p className="field-hint">
                  Run it from the project folder shown above, on the machine where the app is installed. On Linux, run{' '}
                  <code>npx playwright install --with-deps chromium</code> once so Chromium can start.
                </p>
              </div>

              <div className="mcp-block">
                <div className="mcp-block-head">
                  <Sparkles size={15} />
                  <div>
                    <strong>What the AI can use</strong>
                    <span>Click a group to see the tool names. Every tool is exposed over MCP and in the chat.</span>
                  </div>
                </div>
                <div className="tool-groups">
                  {groups.map((group) => (
                    <details key={group.key} className="tool-group" open={group.key === 'browser'}>
                      <summary>
                        <span className={`tool-group-dot dot-${group.key}`} />
                        {group.label}
                        <span className="tool-group-count">{group.names.length}</span>
                      </summary>
                      <div className="tool-name-list">
                        {group.names.map((name) => (
                          <code key={name}>{name}</code>
                        ))}
                      </div>
                    </details>
                  ))}
                </div>
              </div>

              <div className="mcp-block">
                <div className="mcp-block-head">
                  <KeyRound size={15} />
                  <div>
                    <strong>Your access key</strong>
                    <span>Protects this app, its API, and the MCP endpoint. Keep it private.</span>
                  </div>
                </div>
                <div className="copy-row">
                  <code>{showKey ? token : 'fc_••••••••••••••••••••••••'}</code>
                  <button
                    type="button"
                    className="copy-button"
                    onClick={() => void copyText(token, 'access-key', 'Access key copied')}
                  >
                    {copiedKey === 'access-key' ? <Check size={14} /> : <Copy size={14} />}
                    Copy key
                  </button>
                </div>
                <p className="field-hint">
                  Saved in <code>.data/access-key.txt</code> unless you set <code>APP_ACCESS_KEY</code> in your environment
                  or <code>.env</code> file.
                </p>
              </div>
            </div>
          )}
        </div>
      </aside>
    </div>
  );
}
