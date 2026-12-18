import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { chromium, type BrowserContext, type CDPSession, type Locator, type Page } from 'playwright';
import { DOWNLOADS_DIR, OUTPUTS_DIR, PROFILE_DIR, UPLOADS_DIR, WORKSPACE_DIR, relativeToRoot } from './config';
import type { BrowserFrame, BrowserLogEvent, BrowserState, BrowserTab } from '../shared/types';

export const VIEWPORT = { width: 1024, height: 640 };
export const SEARCH_ENGINES = ['duckduckgo', 'google', 'bing', 'youtube', 'news'] as const;
export type SearchEngine = (typeof SEARCH_ENGINES)[number];

export function isSearchEngine(value: unknown): value is SearchEngine {
  return typeof value === 'string' && (SEARCH_ENGINES as readonly string[]).includes(value);
}

export interface ObservedElement {
  ref: string;
  kind: string;
  label: string;
  value?: string;
  href?: string;
  placeholder?: string;
  checked?: boolean;
  disabled?: boolean;
}

export interface Observation {
  url: string;
  title: string;
  scrollY: number;
  scrollHeight: number;
  viewportHeight: number;
  text: string;
  elements: ObservedElement[];
  consoleErrors?: { type: string; text: string }[];
  failedRequests?: { method: string; url: string; error: string }[];
}

export interface ConsoleLogEntry {
  type: string;
  text: string;
  url: string;
  ts: number;
}

export interface NetworkLogEntry {
  method: string;
  url: string;
  pageUrl?: string;
  resourceType?: string;
  status?: number;
  ok?: boolean;
  failed?: boolean;
  error?: string;
  durationMs?: number;
  ts: number;
}

export interface FindResult {
  query: string;
  count: number;
  matches: { context: string; index: number }[];
  scrolled: boolean;
  truncated: boolean;
}

export interface ObservationWithShot extends Observation {
  screenshot?: string;
}

export interface DownloadRecord {
  filename: string;
  relativePath: string;
  url: string;
  bytes: number;
  ts: number;
}

export interface TargetInput {
  ref?: string;
  selector?: string;
  text?: string;
}

export interface ClickOptions extends TargetInput {
  x?: number;
  y?: number;
  button?: 'left' | 'right' | 'middle';
  doubleClick?: boolean;
  timeoutMs?: number;
}

export interface BrowserManagerOptions {
  headless?: boolean;
  enableScreencast?: boolean;
  profileDir?: string;
  downloadsDir?: string;
  onFrame?: (frame: BrowserFrame) => void;
  onState?: (state: BrowserState) => void;
  onEvent?: (event: BrowserLogEvent) => void;
}

// A phone user agent makes heavy sites (YouTube, Google, news sites) serve their
// light mobile pages, which load several times faster on small free CPUs. Set
// BROWSER_UA to use a desktop or other user agent instead.
const DEFAULT_UA =
  'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/160.0.0.0 Mobile Safari/537.36';

const START_PAGE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>New Tab</title>
<style>
  * { box-sizing: border-box; }
  html, body { margin: 0; min-height: 100%; }
  body {
    font-family: "Segoe UI", "Helvetica Neue", Arial, sans-serif;
    color: #14201c;
    background:
      radial-gradient(900px 520px at 78% -8%, rgba(240, 90, 42, 0.16), transparent 62%),
      radial-gradient(760px 520px at 8% 108%, rgba(25, 107, 88, 0.16), transparent 60%),
      #f4f1e9;
    min-height: 100vh;
    display: flex; flex-direction: column;
    padding: 54px 64px 34px;
  }
  .top { display: flex; align-items: center; justify-content: space-between; font-size: 13px; letter-spacing: .08em; text-transform: uppercase; color: #6a746d; }
  .brand { display: flex; align-items: center; gap: 10px; font-weight: 700; color: #14201c; letter-spacing: .02em; }
  .spark { width: 26px; height: 26px; border-radius: 8px; background: #14201c; display: grid; place-items: center; color: #ffb38f; }
  main { flex: 1; display: flex; flex-direction: column; justify-content: center; max-width: 960px; width: 100%; margin: 0 auto; padding-bottom: 36px; }
  .eyebrow { font-size: 12px; font-weight: 700; letter-spacing: .16em; text-transform: uppercase; color: #f05a2a; margin-bottom: 18px; }
  h1 { font-family: Georgia, "Times New Roman", serif; font-weight: 500; font-size: clamp(46px, 6vw, 78px); line-height: .98; letter-spacing: -.035em; margin: 0 0 18px; }
  h1 em { font-style: italic; color: #196b58; }
  p.lead { margin: 0 0 34px; max-width: 600px; font-size: 17px; line-height: 1.55; color: #56615b; }
  form.search { display: flex; align-items: center; gap: 10px; background: #fffdf8; border: 1px solid rgba(20,32,28,.14); border-radius: 18px; padding: 9px 9px 9px 20px; max-width: 720px; box-shadow: 0 18px 50px -24px rgba(20,32,28,.35); }
  form.search svg { flex: none; color: #6a746d; }
  form.search input { flex: 1; min-width: 0; border: 0; outline: 0; background: transparent; font: inherit; font-size: 18px; color: #14201c; padding: 11px 4px; }
  form.search input::placeholder { color: #929a94; }
  form.search button { border: 0; background: #14201c; color: #fffdf8; font: inherit; font-weight: 650; font-size: 14px; padding: 13px 22px; border-radius: 12px; cursor: pointer; }
  form.search button:hover { background: #24362e; }
  .links-label { margin: 44px 0 14px; font-size: 12px; font-weight: 700; letter-spacing: .14em; text-transform: uppercase; color: #7b857f; }
  .tiles { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; max-width: 820px; }
  a.tile { display: flex; align-items: center; gap: 12px; padding: 14px 16px; border-radius: 14px; background: rgba(255,253,248,.72); border: 1px solid rgba(20,32,28,.1); color: #14201c; text-decoration: none; font-weight: 600; font-size: 14px; transition: transform .15s ease, background .15s ease, box-shadow .15s ease; }
  a.tile:hover { background: #fffdf8; transform: translateY(-2px); box-shadow: 0 12px 28px -18px rgba(20,32,28,.45); }
  .dot { width: 32px; height: 32px; flex: none; border-radius: 10px; color: white; display: grid; place-items: center; font-weight: 800; font-size: 14px; }
  footer { display: flex; justify-content: space-between; gap: 16px; font-size: 12px; color: #7b857f; }
  @media (max-width: 760px) { body { padding: 32px 24px 24px; } .tiles { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
</style>
</head>
<body>
  <div class="top">
    <div class="brand"><span class="spark"><svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor"><path d="M12 2l2.1 6.6L21 10l-6.9 1.8L12 19l-2.1-7.2L3 10l6.9-1.4L12 2z"/></svg></span> FREE COMPUTER</div>
    <div id="clock">New Tab</div>
  </div>
  <main>
    <div class="eyebrow">A browser that works for you</div>
    <h1>Where to <em>next?</em></h1>
    <p class="lead">Search the web yourself, or tell the AI operator on the left what to find, watch, read, or make. Everything you both do shows up live here.</p>
    <form class="search" action="https://duckduckgo.com/" method="get">
      <svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"></circle><path d="M20 20l-3.5-3.5"></path></svg>
      <input name="q" autocomplete="off" placeholder="Search the web with DuckDuckGo" aria-label="Search the web">
      <button type="submit">Search</button>
    </form>
    <div class="links-label">Jump back in</div>
    <div class="tiles">
      <a class="tile" href="https://www.youtube.com"><span class="dot" style="background:#ff0033">Y</span>YouTube</a>
      <a class="tile" href="https://mail.google.com"><span class="dot" style="background:#ea4335">M</span>Gmail</a>
      <a class="tile" href="https://news.google.com"><span class="dot" style="background:#4285f4">N</span>Google News</a>
      <a class="tile" href="https://www.wikipedia.org"><span class="dot" style="background:#14201c">W</span>Wikipedia</a>
      <a class="tile" href="https://news.ycombinator.com"><span class="dot" style="background:#ff6600">H</span>Hacker News</a>
      <a class="tile" href="https://www.reddit.com"><span class="dot" style="background:#ff4500">R</span>Reddit</a>
      <a class="tile" href="https://www.google.com/maps"><span class="dot" style="background:#34a853">G</span>Maps</a>
      <a class="tile" href="https://weather.com"><span class="dot" style="background:#0ea5e9">W</span>Weather</a>
    </div>
  </main>
  <footer><span>Private to this workspace · Persistent sign-ins</span><span>1440 × 900 live viewport</span></footer>
  <script>
    (function () {
      try {
        var el = document.getElementById('clock');
        var now = new Date();
        el.textContent = now.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' }) + ' · ' + now.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
      } catch (e) {}
    })();
  </script>
</body>
</html>`;

export function buildSearchUrl(query: string, engine: SearchEngine = 'duckduckgo'): string {
  const q = String(query ?? '').trim();
  if (!q) throw new Error('Enter something to search for.');
  const enc = encodeURIComponent(q);
  switch (engine) {
    case 'google':
      return `https://www.google.com/search?q=${enc}&hl=en`;
    case 'bing':
      return `https://www.bing.com/search?q=${enc}`;
    case 'youtube':
      return `https://www.youtube.com/results?search_query=${enc}`;
    case 'news':
      return `https://news.google.com/search?q=${enc}&hl=en-US&gl=US&ceid=US:en`;
    case 'duckduckgo':
    default:
      return `https://duckduckgo.com/?q=${enc}&ia=web`;
  }
}

export function isPrivateHost(hostname: string): boolean {
  let host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host === 'metadata.google.internal' || host === 'metadata' || host === 'instance-data') return true;
  if (host.endsWith('.internal') || host.endsWith('.local')) return true;

  const ipVersion = net.isIP(host);
  if (ipVersion === 4) {
    const parts = host.split('.').map((p) => Number(p));
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a >= 224) return true;
    return false;
  }
  if (ipVersion === 6) {
    if (host === '::' || host === '::1') return true;
    if (host.startsWith('::ffff:')) return isPrivateHost(host.slice(7));
    const first = parseInt(host.split(':')[0] || '0', 16);
    if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
    if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link local
    if ((first & 0xff00) === 0xff00) return true; // multicast
    return false;
  }
  return false;
}

export function assertSafeHttpUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`That is not a valid web address: "${String(raw).slice(0, 120)}"`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only normal http and https web addresses are allowed in the virtual browser.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Web addresses with embedded usernames or passwords are blocked for safety.');
  }
  if (isPrivateHost(parsed.hostname)) {
    throw new Error('Local and private network addresses are blocked for safety. Only public websites can be opened.');
  }
  return parsed.toString();
}

// Common site names people (and the AI) type without a domain.
const SITE_ALIASES: Record<string, string> = {
  youtube: 'https://www.youtube.com',
  google: 'https://www.google.com',
  gmail: 'https://mail.google.com',
  'google maps': 'https://www.google.com/maps',
  maps: 'https://www.google.com/maps',
  'google news': 'https://news.google.com',
  news: 'https://news.google.com',
  'google drive': 'https://drive.google.com',
  drive: 'https://drive.google.com',
  'google docs': 'https://docs.google.com',
  docs: 'https://docs.google.com',
  reddit: 'https://www.reddit.com',
  wikipedia: 'https://www.wikipedia.org',
  twitter: 'https://x.com',
  x: 'https://x.com',
  facebook: 'https://www.facebook.com',
  instagram: 'https://www.instagram.com',
  tiktok: 'https://www.tiktok.com',
  github: 'https://github.com',
  netflix: 'https://www.netflix.com',
  amazon: 'https://www.amazon.com',
  'hacker news': 'https://news.ycombinator.com',
  hackernews: 'https://news.ycombinator.com',
  twitch: 'https://www.twitch.tv',
  linkedin: 'https://www.linkedin.com',
  whatsapp: 'https://web.whatsapp.com',
  chatgpt: 'https://chatgpt.com',
  spotify: 'https://open.spotify.com',
  roblox: 'https://www.roblox.com',
  pinterest: 'https://www.pinterest.com',
  'stack overflow': 'https://stackoverflow.com',
  stackoverflow: 'https://stackoverflow.com',
  weather: 'https://weather.com',
  yahoo: 'https://www.yahoo.com',
  bing: 'https://www.bing.com',
  duckduckgo: 'https://duckduckgo.com',
};

function siteAliasUrl(raw: string): string | null {
  const key = raw.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/+$/, '');
  return SITE_ALIASES[key] || null;
}

function labelForUrl(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

// "open YouTube", "go to example.com", "visit wikipedia.org" can be done right
// away without waiting for the AI model. Anything with more steps returns null
// and goes to the normal AI agent.
const QUICK_OPEN_PATTERN =
  /^(?:hey[,\s]+|ok[,\s]+|okay[,\s]+)?(?:please\s+)?(?:can\s+you\s+|could\s+you\s+|would\s+you\s+)?(?:open|go\s+to|goto|visit|navigate\s+to|launch|pull\s+up|bring\s+up|show\s+me)\s+(.+)$/i;
const NON_SIMPLE_TARGET =
  /\b(and|then|play|search|find|look\s+up|watch|click|type|scroll|log\s?in|sign\s?in|send|write|create|make|tell|explain|summar|read|download|upload|buy|book|order|fill|select|choose|answer|reply|comment|like|subscribe|pause|skip)\b/i;

export function parseQuickOpenCommand(prompt: string): { url: string; label: string } | null {
  let text = String(prompt ?? '').trim();
  if (!text || text.length > 400) return null;
  text = text
    .replace(/[.!?]+$/g, '')
    .replace(/\s+(?:please|for me|now)$/i, '')
    .replace(/\s+in (?:the )?(?:virtual )?browser$/i, '')
    .trim();
  const match = text.match(QUICK_OPEN_PATTERN);
  if (!match) return null;
  const target = match[1].trim().replace(/^["'\u201c\u201d]+|["'\u201c\u201d]+$/g, '').replace(/\s+(?:please|for me|now)$/i, '').trim();
  if (!target || target.length > 500) return null;
  // A plain URL can contain words like "watch" or "search" in its path or query;
  // that does not make it a multi-step task.
  const bareUrl = /^https?:\/\/\S+$/i.test(target);
  if (!bareUrl && NON_SIMPLE_TARGET.test(target)) return null;
  const alias = siteAliasUrl(target);
  if (alias) return { url: alias, label: labelForUrl(alias) };
  const looksLikeAddress =
    /^https?:\/\//i.test(target) || /^(www\.)?[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?([/?#].*)?$/i.test(target);
  if (!looksLikeAddress) return null;
  try {
    const url = resolveSmartInput(target);
    return { url, label: labelForUrl(url) };
  } catch {
    return null;
  }
}

export function resolveSmartInput(input: string, engine: SearchEngine = 'duckduckgo'): string {
  const raw = String(input ?? '').trim();
  if (!raw) throw new Error('Enter a web address or search text.');
  if (raw.length > 4000) throw new Error('That address or search text is too long.');
  const alias = siteAliasUrl(raw);
  if (alias) return alias;
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) {
    if (/^https?:\/\//i.test(raw)) return assertSafeHttpUrl(raw);
    if (/^[\w.-]+:\d+(\/.*)?$/i.test(raw) && !/^https?:/i.test(raw)) {
      // host:port (for example localhost:3000) is handled below as a possible domain.
    } else {
      throw new Error('Only normal http and https web addresses are allowed in the virtual browser.');
    }
  }
  const looksLikeHostPort = /^[\w.-]+:\d+(\/.*)?$/i.test(raw);
  const looksLikeDomain = /^(www\.)?[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?([/?#].*)?$/i.test(raw);
  if (looksLikeDomain || looksLikeHostPort) {
    const candidate = raw.startsWith('http://') || raw.startsWith('https://') ? raw : `https://${raw}`;
    try {
      const parsed = new URL(candidate);
      if (parsed.hostname.includes('.') || looksLikeHostPort) {
        return assertSafeHttpUrl(candidate);
      }
    } catch (err) {
      if (err instanceof Error && /blocked|valid|Only normal/i.test(err.message)) throw err;
    }
  }
  return buildSearchUrl(raw, engine);
}

export function formatObservation(obs: Observation, opts: { maxText?: number; maxElements?: number } = {}): string {
  const maxText = opts.maxText ?? 2800;
  const maxElements = opts.maxElements ?? 70;
  const lines: string[] = [];
  lines.push(`URL: ${obs.url && obs.url !== 'about:blank' ? obs.url : '(new tab)'}`);
  lines.push(`Title: ${obs.title || 'Untitled'}`);
  const maxScroll = Math.max(0, obs.scrollHeight - obs.viewportHeight);
  lines.push(`Scroll: ${obs.scrollY}px of ${maxScroll}px (viewport height ${obs.viewportHeight}px)`);
  const text = (obs.text || '').trim();
  if (text) {
    if (text.length > maxText) {
      lines.push(`Page text (truncated):\n${text.slice(0, maxText)}\n… [text truncated]`);
    } else {
      lines.push(`Page text:\n${text}`);
    }
  } else {
    lines.push('Page text: (no readable text — the page may still be loading, or it may be a canvas, PDF, or video.)');
  }
  if (obs.elements.length) {
    lines.push('Interactive elements (use the ref like e12 with browser_click / browser_type):');
    for (const el of obs.elements.slice(0, maxElements)) {
      let line = `[${el.ref}] ${el.kind} "${el.label}"`;
      if (el.value) line += ` value="${el.value}"`;
      if (el.placeholder && !el.value) line += ` placeholder="${el.placeholder}"`;
      if (el.href) line += ` -> ${el.href.length > 150 ? `${el.href.slice(0, 147)}...` : el.href}`;
      if (el.checked) line += ' (checked)';
      if (el.disabled) line += ' (disabled)';
      lines.push(line);
    }
    if (obs.elements.length > maxElements) {
      lines.push(`… and ${obs.elements.length - maxElements} more interactive elements. Scroll or call browser_observe again.`);
    }
  } else {
    lines.push('Interactive elements: none detected in the visible DOM.');
  }
  if (obs.consoleErrors?.length) {
    lines.push('Console errors on this page (latest first — fix these first):');
    for (const entry of obs.consoleErrors) {
      lines.push(`- [${entry.type}] ${entry.text.length > 400 ? `${entry.text.slice(0, 397)}...` : entry.text}`);
    }
  }
  if (obs.failedRequests?.length) {
    lines.push('Failed network requests on this page:');
    for (const req of obs.failedRequests) {
      const shown = req.url.length > 160 ? `${req.url.slice(0, 157)}...` : req.url;
      lines.push(`- ${req.method} ${shown} (${req.error})`);
    }
  }
  return lines.join('\n');
}

function shortError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw
    .replace(/\u001b\[[0-9;]*m/g, '')
    .replace(/\s+Call log:[\s\S]*$/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 700);
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<T>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

interface NavigateTiming {
  commitMs: number;
  settleMs: number;
  totalMs: number;
}

// Quick "open <site>" commands return fast. AI tools wait a little longer so the
// page snapshot they receive already shows results (mobile pages on a slow host
// can take a few seconds to draw).
const FAST_NAV: NavigateTiming = { commitMs: 3000, settleMs: 1200, totalMs: 4200 };
const NORMAL_NAV: NavigateTiming = { commitMs: 3500, settleMs: 3200, totalMs: 6800 };

// Evaluated as a string so tsx/esbuild cannot inject its __name() helper into page code.
// Cheap page-settle check: no full-page innerText/layout work here, because that
// is very slow on small free CPUs (for example YouTube's large DOM).
const PAGE_SETTLE_SCRIPT = String.raw`(() => {
  const host = location.hostname;
  const path = location.pathname;
  const title = document.title || '';
  const interactive = document.querySelectorAll('a[href],button,input:not([type="hidden"]),textarea,select,[role="button"],[role="link"]').length;
  const blocks = document.querySelectorAll('p,h1,h2,h3,li,article').length;
  let resultsReady = true;
  if (host.endsWith('youtube.com') && path === '/results') {
    resultsReady = document.querySelectorAll('a[href*="/watch?v="], ytd-video-renderer, ytd-reel-item-renderer').length > 0 || /no results|did not match/i.test(document.body ? (document.body.textContent || '') : '');
  } else if (host.endsWith('youtube.com') && path === '/watch') {
    const normalTitle = title && title !== 'YouTube' && !/^https?:/i.test(title);
    resultsReady =
      (Boolean(normalTitle) && (interactive >= 10 || blocks >= 2)) ||
      /confirm you.re not a bot|this video isn.t available|video unavailable|private video|sign in to confirm/i.test(document.body ? (document.body.textContent || '') : '');
  } else if (host.indexOf('duckduckgo.com') !== -1) {
    resultsReady = document.querySelectorAll('article[data-testid="result"], a[data-testid="result-title-a"], ol.react-results--main li').length > 0 || /no results/i.test(document.body ? (document.body.textContent || '') : '');
  } else if (host.endsWith('google.com') && path === '/search') {
    resultsReady = document.querySelectorAll('#search a h3, #rso a h3, #search article').length > 0 || /did not match any documents/i.test(document.body ? (document.body.textContent || '') : '');
  } else if (host.endsWith('bing.com') && path === '/search') {
    resultsReady = document.querySelectorAll('#b_results li.b_algo').length > 0 || /there are no results/i.test(document.body ? (document.body.textContent || '') : '');
  } else if (host.endsWith('news.google.com')) {
    resultsReady = document.querySelectorAll('article').length > 0;
  }
  return {
    url: location.href,
    readyState: document.readyState,
    title: title,
    interactive: interactive,
    blocks: blocks,
    resultsReady: resultsReady,
  };
})()`;

export class BrowserManager {
  private opts: BrowserManagerOptions;
  private context: BrowserContext | null = null;
  private starting: Promise<void> | null = null;
  private startingUp = false;
  private closing = false;
  private tabs = new Map<number, Page>();
  private pageIds = new WeakMap<Page, number>();
  private activeTabId: number | null = null;
  private nextTabId = 1;
  private titles = new WeakMap<Page, string>();
  private loadingPages = new Set<Page>();
  private activeScreencastPage: Page | null = null;
  private activeCdp: CDPSession | null = null;
  private lastFrame: BrowserFrame | null = null;
  private lastBroadcastAt = 0;
  private streamEnabled = false;
  private downloads: DownloadRecord[] = [];
  private consoleLogs = new Map<number, ConsoleLogEntry[]>();
  private networkLogs = new Map<number, NetworkLogEntry[]>();
  private requestEntries = new WeakMap<object, NetworkLogEntry>();
  private queue: Promise<void> = Promise.resolve();
  private stateTimer: NodeJS.Timeout | null = null;
  private lastError: string | null = null;
  private profileDir: string;
  private downloadsDir: string;

  constructor(opts: BrowserManagerOptions = {}) {
    this.opts = opts;
    this.profileDir = opts.profileDir || PROFILE_DIR;
    this.downloadsDir = opts.downloadsDir || DOWNLOADS_DIR;
    fs.mkdirSync(this.profileDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.downloadsDir, { recursive: true, mode: 0o700 });
  }

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private emitEvent(type: BrowserLogEvent['type'], message: string): void {
    this.opts.onEvent?.({ type, message, ts: Date.now() });
  }

  private emitState(): void {
    if (this.stateTimer) return;
    this.stateTimer = setTimeout(() => {
      this.stateTimer = null;
      void this.getState()
        .then((state) => this.opts.onState?.(state))
        .catch(() => undefined);
    }, 50);
  }

  private displayUrl(raw: string): string {
    if (!raw) return '';
    if (raw === 'about:blank' || raw.startsWith('data:') || raw.startsWith('chrome-error:') || raw.startsWith('chrome://newtab')) {
      return '';
    }
    return raw;
  }

  private refreshTitleSoon(page: Page): void {
    if (page.isClosed()) return;
    void page
      .title()
      .then((title) => {
        if (title && this.titles.get(page) !== title) {
          this.titles.set(page, title);
          this.emitState();
        }
      })
      .catch(() => undefined);
  }

  private resetPageLogs(id: number): void {
    // Console messages belong to the current document, so a new page load clears them.
    // Network logs are kept as a rolling buffer; reads filter them to the current URL.
    const consoleList = this.consoleLogs.get(id);
    if (consoleList) consoleList.length = 0;
    else this.consoleLogs.set(id, []);
    if (!this.networkLogs.has(id)) this.networkLogs.set(id, []);
  }

  private scopedNetwork(page: Page): NetworkLogEntry[] {
    const all = this.networkFor(page);
    let current = '';
    try {
      current = page.url();
    } catch {
      current = '';
    }
    if (!current || current === 'about:blank') return all;
    const norm = (value: string) => value.split('#')[0].replace(/\/+$/, '');
    const cur = norm(current);
    const scoped = all.filter((entry) => norm(entry.pageUrl || '') === cur || norm(entry.url) === cur);
    return scoped.length ? scoped : all.slice(-12);
  }

  private pushConsole(id: number, type: string, text: string, url: string): void {
    const list = this.consoleLogs.get(id);
    const target = list ?? [];
    if (!list) this.consoleLogs.set(id, target);
    target.push({ type, text: text.slice(0, 600), url, ts: Date.now() });
    if (target.length > 150) target.splice(0, target.length - 150);
  }

  private consoleFor(page: Page): ConsoleLogEntry[] {
    const id = this.pageIds.get(page);
    return id === undefined ? [] : this.consoleLogs.get(id) ?? [];
  }

  private networkFor(page: Page): NetworkLogEntry[] {
    const id = this.pageIds.get(page);
    return id === undefined ? [] : this.networkLogs.get(id) ?? [];
  }

  private registerPage(page: Page, makeActive: boolean): number {
    const existing = this.pageIds.get(page);
    if (existing !== undefined) return existing;
    const id = this.nextTabId++;
    this.pageIds.set(page, id);
    this.tabs.set(id, page);
    this.titles.set(page, '');
    this.resetPageLogs(id);

    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame()) {
        this.resetPageLogs(id);
        // Clear the old title so the tab list never shows the previous site's title
        // while the new page is still loading.
        this.titles.set(page, '');
        this.refreshTitleSoon(page);
        this.emitState();
      }
    });
    page.on('console', (msg) => {
      const text = msg.text().replace(/\s+/g, ' ').trim();
      if (!text) return;
      this.pushConsole(id, msg.type(), text, page.url());
    });
    page.on('pageerror', (err) => {
      this.pushConsole(id, 'pageerror', (err as any)?.message || String(err), page.url());
    });
    page.on('request', (request) => {
      try {
        const url = request.url();
        if (!/^https?:/i.test(url)) return;
        const entry: NetworkLogEntry = {
          method: request.method(),
          url: url.slice(0, 600),
          pageUrl: page.url(),
          resourceType: request.resourceType(),
          ts: Date.now(),
        };
        const list = this.networkLogs.get(id) ?? [];
        if (!this.networkLogs.has(id)) this.networkLogs.set(id, list);
        list.push(entry);
        if (list.length > 120) list.splice(0, list.length - 120);
        this.requestEntries.set(request, entry);
      } catch {
        // Request object may be gone.
      }
    });
    page.on('response', (response) => {
      try {
        const entry = this.requestEntries.get(response.request());
        if (entry) {
          entry.status = response.status();
          entry.ok = response.ok();
        }
      } catch {
        // Ignore.
      }
    });
    page.on('requestfinished', (request) => {
      const entry = this.requestEntries.get(request);
      if (entry) entry.durationMs = Date.now() - entry.ts;
    });
    page.on('requestfailed', (request) => {
      const entry = this.requestEntries.get(request);
      if (entry) {
        entry.failed = true;
        entry.error = request.failure()?.errorText || 'Request failed';
        entry.durationMs = Date.now() - entry.ts;
      }
    });
    page.on('domcontentloaded', () => {
      this.loadingPages.delete(page);
      this.refreshTitleSoon(page);
      this.emitState();
    });
    page.on('load', () => {
      this.loadingPages.delete(page);
      this.refreshTitleSoon(page);
      this.emitState();
    });
    page.on('close', () => this.handlePageClosed(page, id));
    page.on('crash', () => {
      this.emitEvent('error', 'A browser tab crashed. Opening a fresh tab.');
      if (this.activeTabId === id) {
        this.handlePageClosed(page, id);
      }
    });
    page.on('dialog', (dialog) => {
      this.emitEvent('dialog', `Page dialog (${dialog.type()}): "${dialog.message().slice(0, 160)}" — dismissed automatically.`);
      void dialog.dismiss().catch(() => undefined);
    });
    page.on('download', (download) => {
      void this.handleDownload(download);
    });

    if (makeActive) {
      void this.activatePage(page, true).catch(() => undefined);
    } else {
      this.emitState();
    }
    return id;
  }

  private handlePageClosed(page: Page, id: number): void {
    if (!this.tabs.has(id)) return;
    this.tabs.delete(id);
    this.consoleLogs.delete(id);
    this.networkLogs.delete(id);
    this.loadingPages.delete(page);
    if (this.activeScreencastPage === page) {
      void this.stopScreencast();
    }
    if (this.activeTabId === id) {
      this.activeTabId = null;
      const remaining = [...this.tabs.entries()].sort((a, b) => b[0] - a[0]);
      if (remaining.length > 0) {
        void this.activatePage(remaining[0][1], true).catch(() => undefined);
      } else if (this.context && !this.closing) {
        void this.openReplacementTab().catch(() => undefined);
      }
    }
    this.emitState();
  }

  private async openReplacementTab(): Promise<void> {
    if (!this.context || this.closing) return;
    const page = await this.context.newPage();
    if (!this.pageIds.has(page)) this.registerPage(page, true);
    await this.loadStartPage(page);
  }

  private currentPage(): Page {
    const active = this.activeTabId !== null ? this.tabs.get(this.activeTabId) : undefined;
    if (active && !active.isClosed()) return active;
    const remaining = [...this.tabs.entries()].sort((a, b) => b[0] - a[0]);
    if (remaining.length > 0) {
      this.activeTabId = remaining[0][0];
      return remaining[0][1];
    }
    throw new Error('The virtual browser has no open tab. Try again in a moment.');
  }

  private currentPageOrNull(): Page | null {
    try {
      return this.currentPage();
    } catch {
      return null;
    }
  }

  async ensureStarted(): Promise<void> {
    if (this.context && !this.closing) return;
    if (this.starting) return this.starting;
    this.starting = this.startBrowser().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private async startBrowser(): Promise<void> {
    this.closing = false;
    this.lastError = null;
    fs.mkdirSync(this.profileDir, { recursive: true, mode: 0o700 });
    try {
      const headless = this.opts.headless ?? process.env.HEADLESS !== 'false';
      // The lightweight headless shell uses far less memory than full Chromium, so the
      // virtual browser works on free 512 MB hosts without running out of memory.
      // Full Chromium stays as the fallback.
      const preferredChannel = process.env.BROWSER_CHANNEL || 'chromium-headless-shell';
      const baseArgs = [
        '--no-sandbox',
        '--disable-dev-shm-usage',
        '--disable-blink-features=AutomationControlled',
        '--autoplay-policy=user-gesture-required',
        '--mute-audio',
        '--disable-gpu',
        '--disable-features=Translate,OptimizationHints',
      ];
      // Low-memory mode for the headless shell: one process, a small JavaScript
      // heap, and Chromium's low-end-device savings. Heavy sites such as YouTube
      // use about a third of the memory of normal Chromium this way.
      const lowMemoryArgs =
        preferredChannel === 'chromium'
          ? []
          : ['--single-process', '--no-zygote', '--enable-low-end-device-mode', '--js-flags=--max-old-space-size=96 --max-semi-space-size=2'];
      const launchOptions = {
        headless,
        viewport: VIEWPORT,
        screen: VIEWPORT,
        locale: 'en-US',
        userAgent: process.env.BROWSER_UA || DEFAULT_UA,
        acceptDownloads: true,
        downloadsPath: this.downloadsDir,
        ignoreDefaultArgs: ['--enable-automation'],
        args: [...baseArgs, ...lowMemoryArgs],
      };
      let context: BrowserContext;
      try {
        context = await chromium.launchPersistentContext(this.profileDir, { ...launchOptions, channel: preferredChannel });
      } catch (firstErr) {
        if (preferredChannel === 'chromium') throw firstErr;
        console.warn(`[browser] ${preferredChannel} did not start (${shortError(firstErr)}); trying full Chromium.`);
        context = await chromium.launchPersistentContext(this.profileDir, {
          ...launchOptions,
          args: baseArgs,
          channel: 'chromium',
        });
      }
      this.context = context;
      this.startingUp = true;
      context.on('page', (page) => {
        if (!this.pageIds.has(page)) this.registerPage(page, !this.startingUp);
      });
      context.on('close', () => {
        if (this.closing) return;
        this.context = null;
        this.activeTabId = null;
        this.activeScreencastPage = null;
        this.activeCdp = null;
        this.tabs.clear();
        this.loadingPages.clear();
        this.emitState();
        // The single-process headless shell closes fully if a tab crashes. Bring it
        // back automatically so the next action is fast and the live view recovers.
        setTimeout(() => {
          if (this.closing || this.context) return;
          void this.ensureStarted().catch(() => undefined);
        }, 300);
      });

      const existing = context.pages();
      for (const page of existing) this.registerPage(page, false);
      let first = existing[0];
      if (!first) {
        first = await context.newPage();
        if (!this.pageIds.has(first)) this.registerPage(first, false);
      }
      this.startingUp = false;
      await this.activatePage(first, false);
      if (first.url() === 'about:blank' || first.url() === '') {
        await this.loadStartPage(first);
      } else {
        this.loadingPages.delete(first);
        this.refreshTitleSoon(first);
        this.emitState();
        await this.captureFrame(first);
      }
    } catch (err) {
      this.startingUp = false;
      const raw = shortError(err);
      let message = `Could not start the virtual browser. ${raw}`;
      if (/shared librar|libglib|libnss|libgbm|cannot open shared object/i.test(raw)) {
        message = 'Chromium could not start because Linux browser libraries are missing. Run: npx playwright install --with-deps chromium (Ubuntu/Debian), or use the setup steps in the README.';
      } else if (/Executable doesn't exist|playwright install|Chromium distribution/i.test(raw)) {
        message = 'Chromium is not installed yet. Run: npx playwright install chromium, then restart the app.';
      }
      this.lastError = message;
      this.emitEvent('error', message);
      this.emitState();
      throw new Error(message);
    }
  }

  /** Turn the live frame stream on or off. Off saves CPU and bandwidth when nobody watches. */
  async setLiveStream(enabled: boolean): Promise<void> {
    const next = Boolean(enabled);
    if (this.streamEnabled === next) return;
    this.streamEnabled = next;
    if (!next) {
      await this.stopScreencast();
      return;
    }
    if (this.opts.enableScreencast === false || !this.context) return;
    const page = this.activeTabId !== null ? this.tabs.get(this.activeTabId) : null;
    if (page && !page.isClosed() && this.activeTabId === this.pageIds.get(page)) {
      await this.startScreencast(page);
    }
  }

  private async stopScreencast(): Promise<void> {
    const cdp = this.activeCdp;
    const page = this.activeScreencastPage;
    this.activeCdp = null;
    this.activeScreencastPage = null;
    if (!cdp) return;
    try {
      await cdp.send('Page.stopScreencast');
    } catch {
      // Session may already be gone.
    }
    try {
      await cdp.detach();
    } catch {
      // Ignore.
    }
    void page;
  }

  private async startScreencast(page: Page): Promise<void> {
    if (this.opts.enableScreencast === false || !this.streamEnabled || !this.context) return;
    if (page.isClosed() || this.activeTabId !== this.pageIds.get(page)) return;
    if (this.activeScreencastPage === page && this.activeCdp) return;
    await this.stopScreencast();
    if (page.isClosed() || this.activeTabId !== this.pageIds.get(page)) return;
    let cdp: CDPSession;
    try {
      cdp = await this.context.newCDPSession(page);
    } catch {
      return;
    }
    this.activeCdp = cdp;
    this.activeScreencastPage = page;
    this.lastBroadcastAt = 0;
    cdp.on('Page.screencastFrame', (event: any) => {
      const sessionId = event.sessionId;
      void cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => undefined);
      if (this.activeScreencastPage !== page || this.activeCdp !== cdp) return;
      if (this.activeTabId !== this.pageIds.get(page)) return;
      const now = Date.now();
      if (now - this.lastBroadcastAt < 200) return;
      this.lastBroadcastAt = now;
      if (typeof event.data !== 'string' || event.data.length < 100) return;
      const frame: BrowserFrame = { jpeg: event.data, ts: now, tabId: this.pageIds.get(page) || 0 };
      this.lastFrame = frame;
      this.opts.onFrame?.(frame);
    });
    try {
      // Small frames at a low frame rate use much less CPU on a small free
      // instance, so watching the live view does not slow the page. The live
      // view only needs about 5 frames per second anyway.
      await cdp.send('Page.startScreencast', {
        format: 'jpeg',
        quality: 38,
        maxWidth: 1024,
        maxHeight: 640,
        everyNthFrame: 3,
      });
    } catch {
      if (this.activeCdp === cdp) {
        this.activeCdp = null;
        this.activeScreencastPage = null;
      }
      await cdp.detach().catch(() => undefined);
    }
  }

  private async captureFrame(page: Page, force = false): Promise<void> {
    if (page.isClosed()) return;
    // Screenshots are expensive on small CPUs. Only take one for a live viewer;
    // the screencast already sends frames while a viewer watches.
    if (!force && !this.streamEnabled) return;
    if (this.activeTabId !== this.pageIds.get(page) || !this.context) return;
    try {
      const buffer = await page.screenshot({ type: 'jpeg', quality: 45, timeout: 6000 });
      if (this.activeTabId !== this.pageIds.get(page)) return;
      const frame: BrowserFrame = { jpeg: buffer.toString('base64'), ts: Date.now(), tabId: this.pageIds.get(page) || 0 };
      this.lastFrame = frame;
      this.opts.onFrame?.(frame);
    } catch {
      // Screenshot can fail during navigation; the screencast will catch up.
    }
  }

  /** Send one fresh frame to live viewers (used when a viewer opens the live view). */
  async pushFrame(): Promise<void> {
    const page = this.currentPageOrNull();
    if (page && !page.isClosed()) await this.captureFrame(page, true).catch(() => undefined);
  }

  private async activatePage(page: Page, capture: boolean): Promise<void> {
    const id = this.pageIds.get(page);
    if (id === undefined || page.isClosed()) return;
    this.activeTabId = id;
    this.emitState();
    if (this.activeScreencastPage && this.activeScreencastPage !== page) {
      await this.stopScreencast();
    }
    if (this.activeTabId !== id || page.isClosed()) return;
    await page.bringToFront().catch(() => undefined);
    if (this.opts.enableScreencast !== false && this.streamEnabled && this.activeTabId === id) {
      await this.startScreencast(page);
    }
    this.emitState();
    if (capture && this.activeTabId === id) await this.captureFrame(page);
  }

  getLastFrame(): BrowserFrame | null {
    return this.lastFrame;
  }

  async getState(): Promise<BrowserState> {
    if (!this.context) {
      return {
        tabs: [],
        activeTabId: null,
        ready: false,
        starting: Boolean(this.starting),
        error: this.lastError,
      };
    }
    const entries = [...this.tabs.entries()];
    const tabs: BrowserTab[] = await Promise.all(
      entries.map(async ([id, page]) => {
        let title = this.titles.get(page) || '';
        try {
          const fresh = await Promise.race([page.title(), sleep(350).then(() => '')]);
          if (fresh) {
            title = fresh;
            this.titles.set(page, fresh);
          }
        } catch {
          // Page may be closing.
        }
        const url = this.displayUrl(page.isClosed() ? '' : page.url());
        if (!title) {
          try {
            title = url ? new URL(url).hostname.replace(/^www\./, '') : 'New Tab';
          } catch {
            title = 'New Tab';
          }
        }
        return {
          id,
          title: title.slice(0, 140),
          url,
          active: id === this.activeTabId,
          loading: this.loadingPages.has(page),
        };
      }),
    );
    return {
      tabs,
      activeTabId: this.activeTabId,
      ready: true,
      starting: false,
      error: null,
    };
  }

  private async loadStartPage(page: Page): Promise<void> {
    try {
      await page.setContent(START_PAGE_HTML, { waitUntil: 'domcontentloaded', timeout: 20000 });
      this.titles.set(page, 'New Tab');
      this.loadingPages.delete(page);
    } catch (err) {
      this.emitEvent('error', `Could not draw the new-tab page: ${shortError(err)}`);
    }
    this.emitState();
  }

  private friendlyNavigationError(raw: string, url: string): string {
    let host = url;
    try {
      host = new URL(url).hostname;
    } catch {
      // Keep raw URL.
    }
    if (/ERR_NAME_NOT_RESOLVED|ERR_NAME_RESOLUTION_FAILED/i.test(raw)) {
      return `Could not find the website "${host}". Check the address for typos.`;
    }
    if (/ERR_CONNECTION_REFUSED/i.test(raw)) return `The website "${host}" refused the connection.`;
    if (/ERR_INTERNET_DISCONNECTED|ERR_NETWORK_CHANGED/i.test(raw)) return 'The virtual browser has no internet connection right now.';
    if (/ERR_CERT_|ERR_SSL_/i.test(raw)) return `The website "${host}" has a certificate or secure-connection problem.`;
    if (/ERR_TOO_MANY_REDIRECTS/i.test(raw)) return `The website "${host}" redirected too many times.`;
    if (/ERR_ABORTED/i.test(raw)) return `The navigation to "${host}" was interrupted (this often happens with download links).`;
    return `Could not open "${host}": ${raw.replace(/^page\.goto:\s*/i, '').slice(0, 300)}`;
  }

  /**
   * Wait until a page has real content (title, text, and controls) and, for search
   * engines, until results are rendered. Many sites are JavaScript apps that finish
   * after domcontentloaded, so an immediate snapshot would otherwise be nearly empty.
   */
  private async waitForContent(page: Page, maxWaitMs = 3500): Promise<void> {
    const deadline = Date.now() + maxWaitMs;
    await sleep(150);
    while (Date.now() < deadline) {
      if (page.isClosed()) return;
      let info: any = null;
      try {
        info = await withTimeout(page.evaluate(PAGE_SETTLE_SCRIPT), 900, 'busy');
      } catch {
        info = null;
      }
      if (info) {
        const title = String(info.title || '').trim();
        const blankTitle = !title || title === 'Untitled' || /^https?:\/\//i.test(title);
        const busyTitle = /\b(loading|just a moment|please wait|checking your browser|redirecting)\b/i.test(title);
        const hasContent = Number(info.interactive) >= 3 || Number(info.blocks) >= 2;
        const settled = info.readyState === 'complete' || info.readyState === 'interactive';
        if (settled && !blankTitle && !busyTitle && hasContent && info.resultsReady) {
          await sleep(120);
          return;
        }
      }
      await sleep(180);
    }
  }

  /** Close YouTube/Google cookie consent dialogs so the real page is usable right away. */
  private isConsentHost(page: Page): boolean {
    try {
      const host = new URL(page.url()).hostname.toLowerCase();
      return /(^|\.)(youtube\.com|google\.[a-z]{2,3}(\.[a-z]{2})?)$/.test(host);
    } catch {
      return false;
    }
  }

  /** Click "Reject all" or "Accept all" on a YouTube/Google cookie dialog. */
  private async dismissConsent(page: Page, deadlineMs = 800): Promise<boolean> {
    if (!this.isConsentHost(page)) return false;
    const deadline = Date.now() + deadlineMs;
    try {
      while (true) {
        if (page.isClosed()) return false;
        // One small script instead of heavy locator queries: click a visible
        // "Reject all" or "Accept all" button if the dialog is already drawn.
        const clicked = await withTimeout(
          page.evaluate(() => {
            const list = document.querySelectorAll('button, tp-yt-paper-button, [role="button"]');
            for (const pattern of [/^\s*reject all\s*$/i, /^\s*accept all\s*$/i]) {
              for (const el of list) {
                const text = String(el.textContent || '').replace(/\s+/g, ' ').trim();
                const label = String(el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
                if (!pattern.test(text) && !pattern.test(label)) continue;
                const rect = el.getBoundingClientRect();
                if (rect.width < 2 || rect.height < 2) continue;
                (el as HTMLElement).click();
                return text || label;
              }
            }
            return '';
          }),
          900,
          'busy',
        ).catch(() => '');
        if (clicked) {
          await sleep(250);
          return true;
        }
        if (Date.now() >= deadline) return false;
        await sleep(180);
      }
    } catch {
      return false;
    }
  }

  /**
   * The consent dialog often appears a few seconds after the first paint on a slow
   * host. Retry in the background so it does not cover the page or block clicks.
   */
  private scheduleConsentDismiss(page: Page): void {
    if (!this.isConsentHost(page)) return;
    let done = false;
    for (const delay of [2200, 5000, 9000]) {
      const timer = setTimeout(() => {
        if (done || page.isClosed() || !this.context) return;
        void this.dismissConsent(page, 500)
          .then((clicked) => {
            if (clicked) done = true;
          })
          .catch(() => undefined);
      }, delay);
      timer.unref?.();
    }
  }

  private async gotoUrl(page: Page, url: string, timing: NavigateTiming): Promise<{ url: string; timedOut: boolean }> {
    const safe = assertSafeHttpUrl(url);
    const startedAt = Date.now();
    this.loadingPages.add(page);
    this.emitState();
    let timedOut = false;
    try {
      // Wait only for the server to answer (commit), not for the whole page.
      // Slow pages keep loading in the background, and the live view shows them
      // as they paint, so one page never blocks for many seconds.
      await page.goto(safe, { waitUntil: 'commit', timeout: timing.commitMs });
    } catch (err) {
      const raw = shortError(err);
      if ((err as any)?.name === 'TimeoutError' || /Timeout \d+ms exceeded/i.test(raw)) {
        timedOut = true;
      } else {
        this.loadingPages.delete(page);
        this.emitState();
        throw new Error(this.friendlyNavigationError(raw, safe));
      }
    }
    // Simple "open" commands give the page a short moment only. AI tools wait a
    // little longer so their page snapshot already has results to work with.
    const remaining = Math.max(350, Math.min(timing.settleMs, timing.totalMs - (Date.now() - startedAt)));
    await this.waitForContent(page, remaining);
    const dismissed = await this.dismissConsent(page);
    if (!dismissed) this.scheduleConsentDismiss(page);
    // If the page is still loading, keep the loading flag until it finishes
    // (the event handlers clear it), with a safety timer so it never sticks.
    if (this.loadingPages.has(page) && !page.isClosed()) {
      const timer = setTimeout(() => {
        if (this.loadingPages.delete(page)) this.emitState();
      }, 15000);
      timer.unref?.();
    }
    this.emitState();
    this.refreshTitleSoon(page);
    return { url: page.url(), timedOut };
  }

  private browserGone(page?: Page): boolean {
    return Boolean(page?.isClosed()) || !this.context;
  }

  /** Restart the tiny browser after a crash so the next try has a clean tab. */
  private async restartBrowser(): Promise<void> {
    await withTimeout(this.destroy().catch(() => undefined), 4000, 'restart timeout').catch(() => undefined);
    await this.ensureStarted();
  }

  async navigate(input: string, engine: SearchEngine = 'duckduckgo', options: { fast?: boolean } = {}): Promise<{ url: string; timedOut: boolean }> {
    return this.exclusive(async () => {
      const url = resolveSmartInput(input, engine);
      const timing = options.fast ? FAST_NAV : NORMAL_NAV;
      for (let attempt = 0; attempt < 2; attempt++) {
        await this.ensureStarted();
        const page = this.currentPage();
        try {
          const result = await this.gotoUrl(page, url, timing);
          if (!this.browserGone(page)) return result;
        } catch (err) {
          const message = String(err instanceof Error ? err.message : err);
          if (attempt === 1 || !/closed|crash|Target page|Target closed/i.test(message)) throw err;
        }
        // The single-process browser closed (for example a heavy page hit a memory
        // limit). Start a fresh browser and try the address one more time.
        await this.restartBrowser();
      }
      throw new Error('The virtual browser closed while opening that page. It has been restarted — try again.');
    });
  }

  async search(query: string, engine: SearchEngine = 'duckduckgo'): Promise<{ url: string; engine: SearchEngine; timedOut: boolean }> {
    return this.exclusive(async () => {
      const url = buildSearchUrl(query, engine);
      for (let attempt = 0; attempt < 2; attempt++) {
        await this.ensureStarted();
        const page = this.currentPage();
        try {
          const result = await this.gotoUrl(page, url, NORMAL_NAV);
          if (!this.browserGone(page)) return { ...result, engine };
        } catch (err) {
          const message = String(err instanceof Error ? err.message : err);
          if (attempt === 1 || !/closed|crash|Target page|Target closed/i.test(message)) throw err;
        }
        await this.restartBrowser();
      }
      throw new Error('The virtual browser closed while searching. It has been restarted — try again.');
    });
  }

  async reload(): Promise<void> {
    return this.exclusive(async () => {
      await this.ensureStarted();
      const page = this.currentPage();
      this.loadingPages.add(page);
      this.emitState();
      try {
        await page.reload({ waitUntil: 'domcontentloaded', timeout: 8000 });
      } catch (err) {
        const raw = shortError(err);
        if (!((err as any)?.name === 'TimeoutError' || /Timeout \d+ms exceeded/i.test(raw))) {
          throw new Error(this.friendlyNavigationError(raw, page.url()));
        }
      } finally {
        this.loadingPages.delete(page);
        this.emitState();
      }
      await this.dismissConsent(page);
      await this.waitForContent(page, 2800);
    });
  }

  async goBack(): Promise<boolean> {
    return this.goHistory('back');
  }

  async goForward(): Promise<boolean> {
    return this.goHistory('forward');
  }

  private async goHistory(direction: 'back' | 'forward'): Promise<boolean> {
    return this.exclusive(async () => {
      await this.ensureStarted();
      const page = this.currentPage();
      this.loadingPages.add(page);
      this.emitState();
      let moved = false;
      try {
        const response = direction === 'back'
          ? await page.goBack({ waitUntil: 'domcontentloaded', timeout: 8000 })
          : await page.goForward({ waitUntil: 'domcontentloaded', timeout: 8000 });
        moved = response !== null;
      } catch (err) {
        const raw = shortError(err);
        if (!((err as any)?.name === 'TimeoutError' || /Timeout \d+ms exceeded/i.test(raw))) {
          throw new Error(this.friendlyNavigationError(raw, page.url()));
        }
      } finally {
        this.loadingPages.delete(page);
        this.emitState();
      }
      await this.dismissConsent(page);
      await this.waitForContent(page, 2200);
      return moved;
    });
  }

  async home(): Promise<void> {
    return this.exclusive(async () => {
      await this.ensureStarted();
      await this.loadStartPage(this.currentPage());
    });
  }

  private async afterInteraction(fallbackPage?: Page): Promise<void> {
    await sleep(250);
    const page = this.currentPageOrNull() || fallbackPage;
    if (!page || page.isClosed()) return;
    await withTimeout(page.waitForLoadState('domcontentloaded', { timeout: 3000 }).catch(() => undefined), 3300, 'busy').catch(() => undefined);
    await this.dismissConsent(page);
    await this.waitForContent(page, 2200);
  }

  private async resolveTarget(page: Page, target: TargetInput): Promise<Locator> {
    if (target.ref !== undefined && String(target.ref).trim() !== '') {
      const raw = String(target.ref).trim();
      const match = raw.match(/^\[?@?(e\d+)\]?$/i);
      if (!match) throw new Error(`Invalid element ref "${raw}". Refs look like e12 and come from browser_observe.`);
      const ref = match[1].toLowerCase();
      const locator = page.locator(`[data-fc-ref="${ref}"]`).first();
      if ((await locator.count()) === 0) {
        throw new Error(`Ref ${ref} is no longer on the page. Call browser_observe to get fresh refs.`);
      }
      return locator;
    }
    if (target.selector !== undefined && String(target.selector).trim() !== '') {
      const selector = String(target.selector).trim();
      let locator: Locator;
      try {
        locator = page.locator(selector).first();
        await locator.count();
      } catch {
        throw new Error(`Invalid selector "${selector}". Use a CSS selector, a ref from browser_observe, or visible text.`);
      }
      if ((await locator.count()) === 0) {
        throw new Error(`No element matched selector "${selector}". Call browser_observe to see the page.`);
      }
      return locator;
    }
    if (target.text !== undefined && String(target.text).trim() !== '') {
      const text = String(target.text).trim();
      const roles = ['link', 'button', 'menuitem', 'tab', 'option', 'checkbox', 'radio', 'combobox', 'searchbox', 'textbox'] as const;
      for (const role of roles) {
        const matches = page.getByRole(role, { name: text, exact: false });
        const count = Math.min(await matches.count().catch(() => 0), 8);
        for (let i = 0; i < count; i++) {
          const candidate = matches.nth(i);
          if (await candidate.isVisible().catch(() => false)) return candidate;
        }
      }
      const placeholders = page.getByPlaceholder(text, { exact: false });
      const phCount = Math.min(await placeholders.count().catch(() => 0), 5);
      for (let i = 0; i < phCount; i++) {
        const candidate = placeholders.nth(i);
        if (await candidate.isVisible().catch(() => false)) return candidate;
      }
      const texts = page.getByText(text, { exact: false });
      const tCount = Math.min(await texts.count().catch(() => 0), 12);
      for (let i = 0; i < tCount; i++) {
        const candidate = texts.nth(i);
        if (await candidate.isVisible().catch(() => false)) return candidate;
      }
      throw new Error(`Could not find a visible element labelled "${text}". Call browser_observe to see the current page and refs.`);
    }
    throw new Error('A target is required: pass a ref from browser_observe, a selector, or visible text.');
  }

  async click(options: ClickOptions): Promise<string> {
    return this.exclusive(async () => {
      await this.ensureStarted();
      const page = this.currentPage();
      const button = options.button || 'left';
      const clickCount = options.doubleClick ? 2 : 1;
      if (options.x !== undefined && options.y !== undefined) {
        const x = clamp(Number(options.x), 0, VIEWPORT.width - 1);
        const y = clamp(Number(options.y), 0, VIEWPORT.height - 1);
        await page.mouse.click(x, y, { button, clickCount });
        await this.afterInteraction(page);
        return `Clicked at (${Math.round(x)}, ${Math.round(y)}).`;
      }
      const locator = await this.resolveTarget(page, options);
      const label = options.ref || options.text || options.selector || 'element';
      await locator.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => undefined);
      this.loadingPages.add(page);
      this.emitState();
      try {
        await locator.click({ button, clickCount, timeout: options.timeoutMs ?? 9000 });
      } catch (err) {
        throw new Error(
          `Could not click ${label}: ${shortError(err)}. The element may be covered or disabled. Call browser_observe for fresh refs, press Escape to close popups, or click at viewport x/y coordinates.`,
        );
      } finally {
        this.loadingPages.delete(page);
        this.emitState();
      }
      await this.afterInteraction(page);
      return `Clicked ${label}.`;
    });
  }

  async type(options: { ref?: string; selector?: string; targetText?: string; value: string; clear?: boolean; submit?: boolean }): Promise<string> {
    return this.exclusive(async () => {
      await this.ensureStarted();
      const page = this.currentPage();
      const text = String(options.value ?? '');
      if (text.length > 10_000) throw new Error('That text is too long to type (maximum 10,000 characters).');
      const locator = await this.resolveTarget(page, { ref: options.ref, selector: options.selector, text: options.targetText });
      const label = options.ref || options.targetText || options.selector || 'field';
      await locator.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => undefined);
      try {
        await locator.click({ timeout: 8000 });
      } catch (err) {
        throw new Error(`Could not focus ${label}: ${shortError(err)}. Call browser_observe to check the field.`);
      }
      if (options.clear !== false) {
        try {
          await locator.fill('', { timeout: 2500 });
        } catch {
          await page.keyboard.press('ControlOrMeta+A').catch(() => undefined);
          await page.keyboard.press('Backspace').catch(() => undefined);
        }
      }
      await page.keyboard.insertText(text);
      if (options.submit) {
        await page.keyboard.press('Enter');
      }
      await this.afterInteraction(page);
      return `Typed ${text.length} character${text.length === 1 ? '' : 's'} into ${label}${options.submit ? ' and pressed Enter' : ''}.`;
    });
  }

  async press(key: string): Promise<string> {
    return this.exclusive(async () => {
      await this.ensureStarted();
      const page = this.currentPage();
      let normalized = String(key ?? '');
      if (!normalized || normalized.length > 40) throw new Error('Invalid key.');
      if (normalized === ' ') normalized = 'Space';
      if (normalized === 'Esc') normalized = 'Escape';
      if (normalized === 'Del') normalized = 'Delete';
      normalized = normalized.replace(/^Meta\+/i, 'Control+');
      await page.keyboard.press(normalized);
      await sleep(120);
      return `Pressed ${normalized}.`;
    });
  }

  async insertText(text: string): Promise<void> {
    return this.exclusive(async () => {
      await this.ensureStarted();
      const page = this.currentPage();
      const value = String(text ?? '').slice(0, 4000);
      if (value) await page.keyboard.insertText(value);
    });
  }

  async clickNormalized(xNorm: number, yNorm: number, options: { button?: 'left' | 'right' | 'middle'; count?: number } = {}): Promise<void> {
    return this.exclusive(async () => {
      await this.ensureStarted();
      const page = this.currentPage();
      const x = clamp(Number(xNorm) || 0, 0, 1) * (VIEWPORT.width - 1);
      const y = clamp(Number(yNorm) || 0, 0, 1) * (VIEWPORT.height - 1);
      await page.mouse.click(x, y, { button: options.button || 'left', clickCount: options.count === 2 ? 2 : 1 });
    });
  }

  async wheel(deltaX: number, deltaY: number): Promise<void> {
    return this.exclusive(async () => {
      await this.ensureStarted();
      const page = this.currentPage();
      const dx = clamp(Number(deltaX) || 0, -3000, 3000);
      const dy = clamp(Number(deltaY) || 0, -3000, 3000);
      await page.mouse.move(VIEWPORT.width / 2, VIEWPORT.height / 2).catch(() => undefined);
      await page.mouse.wheel(dx, dy);
    });
  }

  async scroll(direction: 'up' | 'down' | 'left' | 'right', amount = 650): Promise<string> {
    return this.exclusive(async () => {
      await this.ensureStarted();
      const page = this.currentPage();
      const dist = clamp(Math.round(Number(amount) || 650), 50, 6000);
      await page.mouse.move(VIEWPORT.width / 2, VIEWPORT.height / 2);
      if (direction === 'up') await page.mouse.wheel(0, -dist);
      else if (direction === 'down') await page.mouse.wheel(0, dist);
      else if (direction === 'left') await page.mouse.wheel(-dist, 0);
      else await page.mouse.wheel(dist, 0);
      await page.waitForTimeout(450);
      return `Scrolled ${direction} by ${dist}px.`;
    });
  }

  async hover(target: TargetInput): Promise<string> {
    return this.exclusive(async () => {
      await this.ensureStarted();
      const page = this.currentPage();
      const locator = await this.resolveTarget(page, target);
      await locator.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => undefined);
      await locator.hover({ timeout: 8000 });
      await page.waitForTimeout(450);
      return `Hovered over ${target.ref || target.text || target.selector || 'element'}.`;
    });
  }

  async select(target: TargetInput & { values: string[] }): Promise<string> {
    return this.exclusive(async () => {
      await this.ensureStarted();
      const page = this.currentPage();
      const locator = await this.resolveTarget(page, target);
      await locator.selectOption(target.values, { timeout: 8000 });
      await this.afterInteraction(page);
      return `Selected ${JSON.stringify(target.values)} in ${target.ref || target.text || target.selector || 'element'}.`;
    });
  }

  async wait(options: { seconds?: number; text?: string }): Promise<{ found: boolean }> {
    return this.exclusive(async () => {
      await this.ensureStarted();
      const page = this.currentPage();
      const seconds = clamp(Number(options.seconds ?? 10), 0.2, 60);
      if (options.text && options.text.trim()) {
        const found = await page
          .getByText(options.text.trim(), { exact: false })
          .first()
          .waitFor({ state: 'visible', timeout: seconds * 1000 })
          .then(() => true)
          .catch(() => false);
        return { found };
      }
      const ms = options.seconds === undefined ? 2000 : seconds * 1000;
      await page.waitForTimeout(clamp(ms, 200, 60000));
      return { found: true };
    });
  }

  private async observeInternal(page: Page): Promise<Observation> {
    return page.evaluate(() => {
      document.querySelectorAll('[data-fc-ref]').forEach((el) => el.removeAttribute('data-fc-ref'));
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const selector =
        'a[href],button,input:not([type="hidden"]),textarea,select,[role="button"],[role="link"],[role="textbox"],[role="searchbox"],[role="combobox"],[role="menuitem"],[role="menuitemcheckbox"],[role="menuitemradio"],[role="tab"],[role="checkbox"],[role="radio"],[role="switch"],[role="option"],[contenteditable="true"],[contenteditable=""],[onclick],[tabindex]:not([tabindex="-1"])';
      // Note: keep this as an object method, not a named arrow function. tsx/esbuild
      // wraps named functions with a __name() helper that does not exist inside
      // page.evaluate(), which would make the snapshot script throw.
      const clean = {
        clean(value: string | null | undefined) {
          return String(value || '').replace(/\s+/g, ' ').trim();
        },
      }.clean;
      const raw = Array.from(document.querySelectorAll(selector)) as HTMLElement[];
      const seen = new Set<Element>();
      const candidates: {
        el: HTMLElement;
        kind: string;
        label: string;
        value?: string;
        href?: string;
        placeholder?: string;
        checked?: boolean;
        disabled?: boolean;
        inView: boolean;
        top: number;
        left: number;
      }[] = [];

      for (const el of raw) {
        if (seen.has(el)) continue;
        seen.add(el);
        const tag = el.tagName.toLowerCase();
        if (tag === 'a' && !el.getAttribute('href')) continue;
        if (el.hidden || el.closest('[aria-hidden="true"]') || el.closest('[inert]')) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width < 2 || rect.height < 2) continue;
        const explicitInteractive = ['a', 'button', 'input', 'textarea', 'select'].includes(tag);
        if (!explicitInteractive && rect.width * rect.height > vw * vh * 0.7) continue;

        const type = (el.getAttribute('type') || '').toLowerCase();
        if (tag === 'input' && ['hidden', 'range', 'color', 'image'].includes(type)) continue;
        const role = (el.getAttribute('role') || '').toLowerCase();
        let kind = 'element';
        if (tag === 'a') kind = 'link';
        else if (tag === 'button') kind = 'button';
        else if (tag === 'textarea') kind = 'textbox';
        else if (tag === 'select') kind = 'select';
        else if (tag === 'input') {
          if (type === 'checkbox') kind = 'checkbox';
          else if (type === 'radio') kind = 'radio';
          else if (type === 'submit' || type === 'button') kind = 'button';
          else if (type === 'search') kind = 'searchbox';
          else if (type === 'file') kind = 'file';
          else kind = 'textbox';
        } else if (role) kind = role;
        else if (el.isContentEditable) kind = 'editable';

        const aria = clean(el.getAttribute('aria-label'));
        const placeholder = clean(el.getAttribute('placeholder'));
        const titleAttr = clean(el.getAttribute('title'));
        const imgAlt = clean(el.querySelector('img[alt]')?.getAttribute('alt'));
        let label = '';
        if (tag === 'input' && (type === 'submit' || type === 'button')) {
          label = clean((el as HTMLInputElement).value) || aria || titleAttr || 'Button';
        } else if (tag === 'input' || tag === 'textarea' || tag === 'select') {
          label = aria || placeholder || titleAttr || clean(el.getAttribute('name')) || clean(el.getAttribute('id')) || kind;
        } else {
          const inner = clean((el as HTMLElement).textContent);
          label = aria || inner || titleAttr || imgAlt || clean(el.getAttribute('name')) || clean(el.getAttribute('id')) || kind;
        }
        if (!label) label = aria || placeholder || titleAttr || clean(el.getAttribute('name')) || clean(el.getAttribute('id')) || kind;
        if (label.length > 90) label = `${label.slice(0, 87)}...`;

        let value: string | undefined;
        if ((tag === 'input' || tag === 'textarea' || tag === 'select') && type !== 'password' && type !== 'file') {
          const v = clean((el as HTMLInputElement).value);
          if (v) value = v.length > 80 ? `${v.slice(0, 77)}...` : v;
        }
        const href = tag === 'a' ? (el as HTMLAnchorElement).href : undefined;
        const checked =
          tag === 'input' && (type === 'checkbox' || type === 'radio')
            ? Boolean((el as HTMLInputElement).checked)
            : el.getAttribute('aria-checked') === 'true'
              ? true
              : undefined;
        const disabled =
          (el as HTMLButtonElement).disabled === true || el.getAttribute('aria-disabled') === 'true' ? true : undefined;
        const inView = rect.bottom > 0 && rect.top < vh && rect.right > 0 && rect.left < vw;
        candidates.push({
          el,
          kind,
          label,
          value,
          href,
          placeholder: placeholder || undefined,
          checked,
          disabled,
          inView,
          top: rect.top + window.scrollY,
          left: rect.left + window.scrollX,
        });
        // Large pages (for example YouTube) can have thousands of links; a few
        // hundred candidates are plenty for a useful snapshot and keep it fast.
        if (candidates.length >= 500) break;
      }

      candidates.sort((a, b) => Number(b.inView) - Number(a.inView) || a.top - b.top || a.left - b.left);
      const topItems = candidates.slice(0, 140);
      const elements = topItems.map((item, index) => {
        const ref = `e${index + 1}`;
        item.el.setAttribute('data-fc-ref', ref);
        return {
          ref,
          kind: item.kind,
          label: item.label,
          ...(item.value ? { value: item.value } : {}),
          ...(item.href ? { href: item.href } : {}),
          ...(item.placeholder ? { placeholder: item.placeholder } : {}),
          ...(item.checked ? { checked: true } : {}),
          ...(item.disabled ? { disabled: true } : {}),
        };
      });

      const main = document.querySelector('main, [role="main"], #search, #main, ytd-page-manager, ytd-two-column-search-results-renderer') as HTMLElement | null;
      const mainText = main ? (main.innerText || '') : '';
      const text = (mainText.trim().length > 120 ? mainText : (document.body?.innerText || ''))
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim()
        .slice(0, 30000);

      return {
        url: window.location.href,
        title: document.title || 'Untitled',
        scrollY: Math.round(window.scrollY),
        scrollHeight: Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight || 0),
        viewportHeight: window.innerHeight,
        text,
        elements,
      };
    });
  }

  async observe(options: { includeScreenshot?: boolean } = {}): Promise<ObservationWithShot> {
    return this.exclusive(async () => {
      await this.ensureStarted();
      const page = this.currentPage();
      const observation = await withTimeout(
        this.observeInternal(page),
        10000,
        'The page is busy and did not answer in time. Try again in a moment — it may still be loading.',
      );
      const consoleErrors = this.consoleFor(page)
        .filter((entry) => entry.type === 'error' || entry.type === 'pageerror')
        .slice(-6)
        .map((entry) => ({ type: entry.type, text: entry.text }));
      const failedRequests = this.scopedNetwork(page)
        .filter((entry) => entry.failed || (typeof entry.status === 'number' && entry.status >= 400))
        .slice(-5)
        .map((entry) => ({
          method: entry.method,
          url: entry.url,
          error: entry.error || (typeof entry.status === 'number' ? `HTTP ${entry.status}` : 'Request failed'),
        }));
      const extras = {
        ...(consoleErrors.length ? { consoleErrors } : {}),
        ...(failedRequests.length ? { failedRequests } : {}),
      };
      if (options.includeScreenshot) {
        try {
          const buffer = await page.screenshot({ type: 'jpeg', quality: 65, timeout: 8000 });
          return { ...observation, ...extras, screenshot: buffer.toString('base64') };
        } catch {
          return { ...observation, ...extras };
        }
      }
      return { ...observation, ...extras };
    });
  }

  async getConsole(options: { limit?: number; types?: string[]; clear?: boolean } = {}): Promise<{
    url: string;
    title: string;
    entries: ConsoleLogEntry[];
    total: number;
  }> {
    return this.exclusive(async () => {
      await this.ensureStarted();
      const page = this.currentPage();
      const all = [...this.consoleFor(page)];
      const types = options.types?.filter(Boolean).map((type) => type.toLowerCase());
      const filtered = types?.length ? all.filter((entry) => types.includes(entry.type.toLowerCase())) : all;
      const limit = clamp(Math.round(Number(options.limit) || 40), 1, 150);
      const entries = filtered.slice(-limit);
      if (options.clear) {
        const id = this.pageIds.get(page);
        const list = id === undefined ? undefined : this.consoleLogs.get(id);
        if (list) list.length = 0;
      }
      return {
        url: this.displayUrl(page.url()) || '(new tab)',
        title: await withTimeout(page.title(), 700, '').catch(() => ''),
        entries,
        total: filtered.length,
      };
    });
  }

  async getNetwork(options: { limit?: number; onlyProblems?: boolean; clear?: boolean } = {}): Promise<{
    url: string;
    title: string;
    entries: NetworkLogEntry[];
    total: number;
  }> {
    return this.exclusive(async () => {
      await this.ensureStarted();
      const page = this.currentPage();
      const all = [...this.scopedNetwork(page)];
      const filtered = options.onlyProblems
        ? all.filter((entry) => entry.failed || (typeof entry.status === 'number' && entry.status >= 400))
        : all;
      const limit = clamp(Math.round(Number(options.limit) || 40), 1, 120);
      const entries = filtered.slice(-limit);
      if (options.clear) {
        const id = this.pageIds.get(page);
        const list = id === undefined ? undefined : this.networkLogs.get(id);
        if (list) list.length = 0;
      }
      return {
        url: this.displayUrl(page.url()) || '(new tab)',
        title: await withTimeout(page.title(), 700, '').catch(() => ''),
        entries,
        total: filtered.length,
      };
    });
  }

  async findText(query: string, options: { matchCase?: boolean; maxMatches?: number } = {}): Promise<FindResult> {
    return this.exclusive(async () => {
      await this.ensureStarted();
      const page = this.currentPage();
      const q = String(query ?? '').trim();
      if (!q) throw new Error('Enter text to find on the page.');
      const maxMatches = clamp(Math.round(Number(options.maxMatches) || 10), 1, 40);
      const matchCase = Boolean(options.matchCase);
      const result = await withTimeout(page.evaluate(
        ({ q, matchCase, maxMatches }) => {
          const raw = document.body?.innerText || '';
          const haystack = matchCase ? raw : raw.toLowerCase();
          const needle = matchCase ? q : q.toLowerCase();
          let count = 0;
          const matches: { context: string; index: number }[] = [];
          let from = 0;
          while (count < 5000) {
            const at = haystack.indexOf(needle, from);
            if (at < 0) break;
            count += 1;
            if (matches.length < maxMatches) {
              const start = Math.max(0, at - 90);
              const end = Math.min(raw.length, at + needle.length + 110);
              const before = raw.slice(start, at).replace(/\s+/g, ' ').trim();
              const hit = raw.slice(at, at + needle.length).replace(/\s+/g, ' ').trim();
              const after = raw.slice(at + needle.length, end).replace(/\s+/g, ' ').trim();
              matches.push({
                context: `${start > 0 ? '…' : ''}${before}${before ? ' ' : ''}[${hit}]${after ? ` ${after}` : ''}${end < raw.length ? '…' : ''}`,
                index: at,
              });
            }
            from = at + Math.max(1, needle.length);
          }
          let scrolled = false;
          if (count > 0) {
            try {
              scrolled = Boolean((window as any).find(q, !matchCase, false, true, false, false, false));
            } catch {
              scrolled = false;
            }
          }
          return { count, matches, scrolled };
        },
        { q, matchCase, maxMatches },
      ), 6000, 'The page is busy and did not answer in time. Try again in a moment — it may still be loading.');
      return {
        query: q,
        count: result.count,
        matches: result.matches,
        scrolled: result.scrolled,
        truncated: result.count > result.matches.length,
      };
    });
  }

  async readPage(maxChars = 12000): Promise<{ url: string; title: string; text: string; truncated: boolean }> {
    return this.exclusive(async () => {
      await this.ensureStarted();
      const page = this.currentPage();
      const limit = clamp(Math.round(maxChars), 1500, 30000);
      const data = await withTimeout(
        page.evaluate(() => {
          const text = (document.body?.innerText || '')
            .replace(/[ \t]+\n/g, '\n')
            .replace(/\n{3,}/g, '\n\n')
            .trim();
          return { url: location.href, title: document.title || 'Untitled', text };
        }),
        6000,
        'The page is busy and did not answer in time. Try again in a moment — it may still be loading.',
      );
      const truncated = data.text.length > limit;
      return { ...data, text: data.text.slice(0, limit), truncated };
    });
  }

  async screenshot(options: { fullPage?: boolean; quality?: number } = {}): Promise<{ data: string; mime: string; url: string; title: string }> {
    return this.exclusive(async () => {
      await this.ensureStarted();
      const page = this.currentPage();
      const quality = clamp(Math.round(Number(options.quality) || 70), 30, 90);
      const buffer = await page.screenshot({ type: 'jpeg', quality, fullPage: Boolean(options.fullPage), timeout: 20000 });
      return { data: buffer.toString('base64'), mime: 'image/jpeg', url: page.url(), title: await withTimeout(page.title(), 800, '').catch(() => '') };
    });
  }

  async newTab(input?: string): Promise<number> {
    return this.exclusive(async () => {
      await this.ensureStarted();
      if (!this.context) throw new Error('Browser is not ready.');
      const page = await this.context.newPage();
      let id = this.pageIds.get(page);
      if (id === undefined) id = this.registerPage(page, true);
      await this.activatePage(page, false);
      if (input && input.trim()) {
        const url = resolveSmartInput(input);
        await this.gotoUrl(page, url, NORMAL_NAV);
      } else {
        await this.loadStartPage(page);
      }
      return id;
    });
  }

  async switchTab(tabId: number): Promise<void> {
    return this.exclusive(async () => {
      await this.ensureStarted();
      const page = this.tabs.get(Number(tabId));
      if (!page) throw new Error(`Tab ${tabId} does not exist.`);
      await this.activatePage(page, true);
    });
  }

  async closeTab(tabId?: number): Promise<void> {
    return this.exclusive(async () => {
      await this.ensureStarted();
      const id = tabId === undefined ? this.activeTabId : Number(tabId);
      if (id === null || id === undefined) throw new Error('There is no active tab to close.');
      const page = this.tabs.get(id);
      if (!page) throw new Error(`Tab ${id} does not exist.`);
      if (this.tabs.size <= 1) {
        if (!this.context) return;
        const replacement = await this.context.newPage();
        if (!this.pageIds.has(replacement)) this.registerPage(replacement, true);
        await this.activatePage(replacement, false);
        await this.loadStartPage(replacement);
        await page.close().catch(() => undefined);
        return;
      }
      await page.close();
      await sleep(120);
      if (this.activeTabId === null || !this.tabs.has(this.activeTabId)) {
        const remaining = [...this.tabs.entries()].sort((a, b) => b[0] - a[0]);
        if (remaining.length) await this.activatePage(remaining[0][1], true);
      }
    });
  }

  async upload(target: TargetInput, filePath: string): Promise<string> {
    return this.exclusive(async () => {
      await this.ensureStarted();
      const page = this.currentPage();
      const rawPath = String(filePath || '').trim();
      if (!rawPath) throw new Error('A file path is required.');
      const abs = path.resolve(process.cwd(), rawPath);
      if (!fs.existsSync(abs)) throw new Error(`File not found: ${rawPath}`);
      const real = fs.realpathSync(abs);
      const allowedDirs = [UPLOADS_DIR, OUTPUTS_DIR, DOWNLOADS_DIR, WORKSPACE_DIR].map((dir) => fs.realpathSync(dir));
      if (!allowedDirs.some((dir) => real === dir || real.startsWith(dir + path.sep))) {
        throw new Error('Files can only be uploaded from .data/workspace, .data/uploads, .data/outputs, or .data/downloads.');
      }
      const locator = await this.resolveTarget(page, target);
      try {
        await locator.setInputFiles(real, { timeout: 8000 });
      } catch (err) {
        throw new Error(`Could not upload the file: ${shortError(err)}. The target must be a file input (for example selector input[type=file]).`);
      }
      await this.afterInteraction(page);
      return `Uploaded ${path.basename(real)} using ${target.ref || target.text || target.selector || 'file input'}.`;
    });
  }

  async getDownloads(): Promise<DownloadRecord[]> {
    return [...this.downloads];
  }

  private async handleDownload(download: any): Promise<void> {
    try {
      const suggested = String(download.suggestedFilename() || 'download');
      const safe = suggested.replace(/[^A-Za-z0-9._ -]+/g, '_').replace(/^\.+/, '').slice(0, 120) || 'download';
      const filename = `${Date.now()}-${safe}`;
      const filePath = path.join(this.downloadsDir, filename);
      await download.saveAs(filePath);
      let bytes = 0;
      try {
        bytes = fs.statSync(filePath).size;
      } catch {
        bytes = 0;
      }
      const record: DownloadRecord = {
        filename,
        relativePath: relativeToRoot(filePath),
        url: String(download.url() || ''),
        bytes,
        ts: Date.now(),
      };
      this.downloads.unshift(record);
      this.downloads = this.downloads.slice(0, 50);
      this.emitEvent('download', `Downloaded ${suggested} to ${record.relativePath}`);
    } catch (err) {
      this.emitEvent('error', `Download failed: ${shortError(err)}`);
    }
  }

  async destroy(): Promise<void> {
    this.closing = true;
    if (this.stateTimer) {
      clearTimeout(this.stateTimer);
      this.stateTimer = null;
    }
    await this.stopScreencast();
    const ctx = this.context;
    this.context = null;
    this.tabs.clear();
    this.activeTabId = null;
    if (ctx) await ctx.close().catch(() => undefined);
  }
}
