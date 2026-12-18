import os from 'node:os';
import path from 'node:path';
import * as z from 'zod/v4';
import { fetchTranscript as fetchYouTubeTranscript } from 'youtube-transcript-plus';
import {
  BrowserManager,
  SEARCH_ENGINES,
  formatObservation,
  type SearchEngine,
} from './browser';
import { APP_VERSION, getConfig, isAiConfigured } from './config';
import { cloudSyncSummary } from './cloud-sync';
import { GmailService } from './gmail';
import { generateFreeImage } from './image';
import { deleteMemory, listMemories, memoryCount, saveMemory, searchMemories } from './memory';
import { getMemoryGdStatus } from './mcp-gd';
import {
  createPreviewLink,
  deleteWorkspacePath,
  editWorkspaceFile,
  formatTerminalResult,
  getSandboxPublicBaseUrl,
  listWorkspace,
  makeWorkspaceDir,
  moveWorkspacePath,
  readWorkspaceFile,
  runTerminalCommand,
  searchWorkspace,
  writeWorkspaceFile,
} from './sandbox';
import type { ToolImage } from '../shared/types';

export interface ToolResult {
  text: string;
  images?: ToolImage[];
  isError?: boolean;
  summary?: string;
}

export type ToolCategory = 'browser' | 'gmail' | 'code' | 'creative' | 'utility' | 'memory';

export interface ToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface ToolDef {
  name: string;
  title: string;
  description: string;
  category: ToolCategory;
  schema: z.ZodType;
  /** Raw JSON Schema for tools that come from an MCP server (used instead of converting the Zod schema). */
  parametersSchema?: Record<string, unknown>;
  annotations?: ToolAnnotations;
  run: (args: any) => Promise<ToolResult>;
}

function defineTool<S extends z.ZodType>(def: {
  name: string;
  title: string;
  description: string;
  category: ToolCategory;
  schema: S;
  annotations?: ToolAnnotations;
  run: (args: z.infer<S>) => Promise<ToolResult>;
}): ToolDef {
  return { ...def, run: def.run as (args: any) => Promise<ToolResult> };
}

function oneLine(value: unknown, max = 80): string {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function cleanError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.replace(/\u001b\[[0-9;]*m/g, '').replace(/\s+/g, ' ').trim().slice(0, 1200) || 'Unknown tool error.';
}

function ok(text: string, summary: string, images?: ToolImage[]): ToolResult {
  return { text, summary, ...(images?.length ? { images } : {}) };
}

function fail(text: string, summary = 'Tool failed'): ToolResult {
  return { text, summary, isError: true };
}

const ENGINE_LABELS: Record<SearchEngine, string> = {
  duckduckgo: 'DuckDuckGo',
  google: 'Google',
  bing: 'Bing',
  youtube: 'YouTube',
  news: 'Google News',
};

const targetRef = z.string().optional().describe('Element ref from browser_observe, for example "e12". This is the most reliable target.');
const targetSelector = z.string().optional().describe('A CSS selector (or XPath) for the element, for example "#search" or "button.submit".');
const targetText = z.string().optional().describe('Visible text or accessible name of the element, for example "Sign in" or "Search".');

async function snap(
  browser: BrowserManager,
  prefix: string,
  opts: { screenshot?: boolean; maxText?: number; maxElements?: number } = {},
): Promise<{ text: string; images?: ToolImage[] }> {
  let obs;
  try {
    obs = await browser.observe({ includeScreenshot: Boolean(opts.screenshot) });
    // A heavy page on a slow host can still be blank for a moment. Wait briefly
    // and look again so the AI gets real page content instead of an empty page.
    for (let attempt = 0; attempt < 2 && !obs.text.trim() && obs.elements.length === 0; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 1600));
      obs = await browser.observe({ includeScreenshot: Boolean(opts.screenshot) });
    }
  } catch (err) {
    // On a slow free host a heavy page can still be busy. The action itself may
    // have worked, so report the page address instead of failing the whole tool.
    const state = await browser.getState().catch(() => null);
    const tab = state?.tabs.find((item) => item.active);
    const note = `The page is still loading. URL: ${tab?.url || 'unknown'} — Title: ${tab?.title || 'Loading'}.`;
    const text = prefix ? `${prefix}\n\n${note}` : note;
    return { text };
  }
  const body = formatObservation(obs, {
    maxText: opts.maxText ?? 2800,
    maxElements: opts.maxElements ?? 65,
  });
  const text = prefix ? `${prefix}\n\n${body}` : body;
  const images: ToolImage[] | undefined =
    opts.screenshot && obs.screenshot ? [{ data: obs.screenshot, mime: 'image/jpeg', label: 'Current browser view' }] : undefined;
  return { text, ...(images ? { images } : {}) };
}

function extractYouTubeId(input: string): string | null {
  const raw = String(input || '').trim();
  if (/^[A-Za-z0-9_-]{11}$/.test(raw)) return raw;
  const match = raw.match(/(?:v=|\/shorts\/|\/embed\/|\/live\/|youtu\.be\/|\/watch\/)([A-Za-z0-9_-]{11})/);
  return match ? match[1] : null;
}

function formatTimestamp(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}` : `${m}:${String(r).padStart(2, '0')}`;
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-fA-F]+);/g, (match, hex) => {
      try {
        return String.fromCodePoint(parseInt(hex, 16));
      } catch {
        return match;
      }
    })
    .replace(/&#(\d+);/g, (match, dec) => {
      try {
        return String.fromCodePoint(parseInt(dec, 10));
      } catch {
        return match;
      }
    })
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');
}

function cleanCaptionText(input: unknown): string {
  return decodeHtmlEntities(String(input ?? '')).replace(/\s+/g, ' ').trim();
}

function buildTools(browser: BrowserManager, gmail: GmailService, getToolCount: () => number): ToolDef[] {
  return [
    // ---------------------------------------------------------------- Browser
    defineTool({
      name: 'browser_search',
      title: 'Search the web in the virtual browser',
      description:
        'Type a query into the virtual browser\'s search bar and open the results page. Use this whenever the user asks to search for something. Engines: duckduckgo (default), google, bing, youtube (video search), news (Google News search). Returns a fresh snapshot of the page with text and numbered refs you can click.',
      category: 'browser',
      schema: z.object({
        query: z.string().min(1).max(2000).describe('What to search for, as you would type it into a search bar.'),
        engine: z.enum(SEARCH_ENGINES).optional().describe('Search engine: duckduckgo (default), google, bing, youtube, or news.'),
      }),
      annotations: { readOnlyHint: false, openWorldHint: true },
      run: async ({ query, engine }) => {
        const chosen: SearchEngine = engine ?? 'duckduckgo';
        const result = await browser.search(query, chosen);
        const s = await snap(browser, `Searched ${ENGINE_LABELS[chosen]} for "${oneLine(query, 120)}"${result.timedOut ? ' (the page is still loading).' : '.'}`);
        return ok(s.text, `Searched ${ENGINE_LABELS[chosen]}: ${oneLine(query, 60)}`);
      },
    }),
    defineTool({
      name: 'browser_navigate',
      title: 'Open a website in the virtual browser',
      description:
        'Open a web address in the virtual browser. Accepts full URLs like https://example.com, bare domains like example.com, or plain text (which becomes a DuckDuckGo search). Only public http/https sites are allowed. Returns a fresh page snapshot.',
      category: 'browser',
      schema: z.object({
        url: z.string().min(1).max(4000).describe('A website URL, domain, or search text.'),
      }),
      annotations: { readOnlyHint: false, openWorldHint: true },
      run: async ({ url }) => {
        const result = await browser.navigate(url);
        const s = await snap(browser, `Opened ${oneLine(url, 140)}${result.timedOut ? ' (the page is still loading).' : '.'}`);
        return ok(s.text, `Opened ${oneLine(url, 70)}`);
      },
    }),
    defineTool({
      name: 'browser_observe',
      title: 'Look at the current browser page',
      description:
        'Look at the active tab and get a fresh snapshot: URL, title, scroll position, readable page text, and numbered interactive elements (refs such as [e12]). Refs refresh on every snapshot, so always use the latest ones. Set includeScreenshot=true to also see a picture of the page — useful for videos, images, visual layouts, and verification.',
      category: 'browser',
      schema: z.object({
        includeScreenshot: z.boolean().optional().describe('Also capture a JPEG screenshot of the viewport. Default true.'),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
      run: async ({ includeScreenshot }) => {
        const s = await snap(browser, '', {
          screenshot: includeScreenshot !== false,
          maxText: 3200,
          maxElements: 85,
        });
        return ok(s.text, 'Looked at the page', s.images);
      },
    }),
    defineTool({
      name: 'browser_read_page',
      title: 'Read the full text of the current page',
      description:
        'Read the readable text of the active page without the clutter of a snapshot. Use this for articles, news stories, documentation, or long posts. Use browser_observe when you need clickable refs.',
      category: 'browser',
      schema: z.object({
        maxChars: z.number().int().min(1500).max(30000).optional().describe('Maximum characters to return. Default 12000.'),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
      run: async ({ maxChars }) => {
        const page = await browser.readPage(maxChars ?? 12000);
        const text = `URL: ${page.url === 'about:blank' ? '(new tab)' : page.url}\nTitle: ${page.title}\n\n${page.text || '(No readable text found on this page.)'}${
          page.truncated ? `\n\n[Truncated at ${maxChars ?? 12000} characters. Call browser_read_page with a larger maxChars or read a specific part of the page.]` : ''
        }`;
        return ok(text, 'Read the page text');
      },
    }),
    defineTool({
      name: 'browser_click',
      title: 'Click something in the virtual browser',
      description:
        'Click a link, button, checkbox, menu item, or other element in the active tab. Best way: pass the ref from the latest snapshot, for example ref="e12". You can also pass a CSS selector or visible text. As a last resort, pass viewport pixel coordinates x and y (the viewport is 1440x900). Returns a fresh snapshot after the click.',
      category: 'browser',
      schema: z.object({
        ref: targetRef,
        selector: targetSelector,
        text: z.string().optional().describe('Visible text of the element to click, for example "Sign in" or "Roblox".'),
        x: z.number().optional().describe('Viewport x coordinate in pixels (0-1439) for coordinate clicks.'),
        y: z.number().optional().describe('Viewport y coordinate in pixels (0-899) for coordinate clicks.'),
        button: z.enum(['left', 'right', 'middle']).optional().describe('Mouse button. Default left.'),
        doubleClick: z.boolean().optional().describe('Double-click the target. Default false.'),
      }),
      annotations: { readOnlyHint: false, openWorldHint: true },
      run: async ({ ref, selector, text, x, y, button, doubleClick }) => {
        if (!ref && !selector && !text && (x === undefined || y === undefined)) {
          throw new Error('Provide ref, selector, text, or both x and y.');
        }
        const result = await browser.click({ ref, selector, text, x, y, button, doubleClick });
        const s = await snap(browser, result);
        const label = ref || text || selector || `(${Math.round(Number(x))}, ${Math.round(Number(y))})`;
        return ok(s.text, `Clicked ${oneLine(label, 70)}`);
      },
    }),
    defineTool({
      name: 'browser_type',
      title: 'Type text into a field in the virtual browser',
      description:
        'Click a text field on the page, optionally clear it, and type text into it. Target the field with ref from the latest snapshot (best), a CSS selector, or its field label/placeholder. Set submit=true to press Enter after typing (useful for search boxes and login forms). Never type passwords or secrets from memory unless the user explicitly gave you that secret for this exact site. Returns a fresh snapshot.',
      category: 'browser',
      schema: z.object({
        ref: targetRef,
        selector: targetSelector,
        field: z.string().optional().describe('Visible label or placeholder of the text field, for example "Search".'),
        text: z.string().max(10000).describe('The text to enter into the field.'),
        clear: z.boolean().optional().describe('Clear existing text first. Default true.'),
        submit: z.boolean().optional().describe('Press Enter after typing. Default false.'),
      }),
      annotations: { readOnlyHint: false, openWorldHint: true },
      run: async ({ ref, selector, field, text, clear, submit }) => {
        if (!ref && !selector && !field) {
          throw new Error('Provide the field to type into using ref, selector, or field.');
        }
        const result = await browser.type({ ref, selector, targetText: field, value: text, clear, submit });
        const s = await snap(browser, result);
        return ok(s.text, `Typed into ${oneLine(field || ref || selector || 'a field', 55)}`);
      },
    }),
    defineTool({
      name: 'browser_press',
      title: 'Press a keyboard key in the virtual browser',
      description:
        'Press a single key or key combination in the active tab, such as Enter, Escape, Tab, ArrowDown, PageDown, Backspace, Space, or Control+A. Use Escape to close popups or menus.',
      category: 'browser',
      schema: z.object({
        key: z.string().min(1).max(40).describe('Playwright key name or combination, for example "Enter", "Escape", "PageDown", "Control+A".'),
      }),
      annotations: { readOnlyHint: false, openWorldHint: true },
      run: async ({ key }) => {
        const result = await browser.press(key);
        const s = await snap(browser, result);
        return ok(s.text, `Pressed ${oneLine(key, 30)}`);
      },
    }),
    defineTool({
      name: 'browser_scroll',
      title: 'Scroll the virtual browser page',
      description: 'Scroll the active page up, down, left, or right, then get a fresh snapshot with the new elements and text.',
      category: 'browser',
      schema: z.object({
        direction: z.enum(['up', 'down', 'left', 'right']).describe('Scroll direction.'),
        amount: z.number().int().min(50).max(6000).optional().describe('Distance in pixels. Default 650.'),
      }),
      annotations: { readOnlyHint: false, openWorldHint: true },
      run: async ({ direction, amount }) => {
        const result = await browser.scroll(direction, amount ?? 650);
        const s = await snap(browser, result);
        return ok(s.text, `Scrolled ${direction}`);
      },
    }),
    defineTool({
      name: 'browser_hover',
      title: 'Hover over an element in the virtual browser',
      description: 'Move the mouse over an element (for example to open a dropdown or reveal controls). Target it with ref, CSS selector, or visible text.',
      category: 'browser',
      schema: z.object({ ref: targetRef, selector: targetSelector, text: targetText }),
      annotations: { readOnlyHint: false, openWorldHint: true },
      run: async ({ ref, selector, text }) => {
        if (!ref && !selector && !text) throw new Error('Provide ref, selector, or text.');
        const result = await browser.hover({ ref, selector, text });
        const s = await snap(browser, result);
        return ok(s.text, `Hovered over ${oneLine(text || ref || selector || 'element', 55)}`);
      },
    }),
    defineTool({
      name: 'browser_select',
      title: 'Choose options in a dropdown',
      description: 'Select one or more options in a native HTML <select> dropdown. Target the dropdown with ref, CSS selector, or its visible label, and pass the option value(s) or visible label(s) in values.',
      category: 'browser',
      schema: z.object({
        ref: targetRef,
        selector: targetSelector,
        field: z.string().optional().describe('Visible label of the dropdown.'),
        values: z.array(z.string()).min(1).describe('Option value(s) or visible label(s) to select.'),
      }),
      annotations: { readOnlyHint: false, openWorldHint: true },
      run: async ({ ref, selector, field, values }) => {
        if (!ref && !selector && !field) throw new Error('Provide ref, selector, or field.');
        const result = await browser.select({ ref, selector, text: field, values });
        const s = await snap(browser, result);
        return ok(s.text, `Selected ${values.map((v) => oneLine(v, 25)).join(', ')}`);
      },
    }),
    defineTool({
      name: 'browser_wait',
      title: 'Wait for the page or for text to appear',
      description: 'Wait a number of seconds, or wait until some text appears on the page. Useful for loading pages, videos, or search results. Then returns a fresh snapshot.',
      category: 'browser',
      schema: z.object({
        seconds: z.number().min(0.2).max(60).optional().describe('How long to wait. Default 2 seconds, or up to 10 seconds when waiting for text.'),
        text: z.string().min(1).max(300).optional().describe('Wait until this text becomes visible on the page.'),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
      run: async ({ seconds, text }) => {
        const result = await browser.wait({ seconds, text });
        let prefix: string;
        if (text) {
          prefix = result.found ? `Text "${oneLine(text, 80)}" appeared.` : `The text "${oneLine(text, 80)}" did not appear within ${seconds ?? 10} seconds. Here is the page now:`;
        } else {
          prefix = `Waited ${seconds ?? 2} second${(seconds ?? 2) === 1 ? '' : 's'}.`;
        }
        const s = await snap(browser, prefix);
        return ok(s.text, text ? (result.found ? `Found text: ${oneLine(text, 55)}` : `Text not found: ${oneLine(text, 50)}`) : `Waited ${seconds ?? 2}s`);
      },
    }),
    defineTool({
      name: 'browser_back',
      title: 'Go back in browser history',
      description: 'Go back to the previous page in the active tab.',
      category: 'browser',
      schema: z.object({}),
      annotations: { readOnlyHint: false, openWorldHint: true },
      run: async () => {
        const moved = await browser.goBack();
        const s = await snap(browser, moved ? 'Went back to the previous page.' : 'There is no previous page in history.');
        return ok(s.text, moved ? 'Went back' : 'No previous page');
      },
    }),
    defineTool({
      name: 'browser_forward',
      title: 'Go forward in browser history',
      description: 'Go forward to the next page in the active tab.',
      category: 'browser',
      schema: z.object({}),
      annotations: { readOnlyHint: false, openWorldHint: true },
      run: async () => {
        const moved = await browser.goForward();
        const s = await snap(browser, moved ? 'Went forward to the next page.' : 'There is no next page in history.');
        return ok(s.text, moved ? 'Went forward' : 'No next page');
      },
    }),
    defineTool({
      name: 'browser_reload',
      title: 'Reload the current browser page',
      description: 'Reload the active tab, then return a fresh snapshot.',
      category: 'browser',
      schema: z.object({}),
      annotations: { readOnlyHint: false, openWorldHint: true },
      run: async () => {
        await browser.reload();
        const s = await snap(browser, 'Reloaded the page.');
        return ok(s.text, 'Reloaded page');
      },
    }),
    defineTool({
      name: 'browser_tabs',
      title: 'Manage browser tabs',
      description: 'List, open, switch, close, or reset tabs in the virtual browser. Actions: list, new (optionally with url), switch (requires tabId), close (tabId defaults to active tab; closing the last tab opens a fresh new tab), home (show the new-tab page in the active tab).',
      category: 'browser',
      schema: z.object({
        action: z.enum(['list', 'new', 'switch', 'close', 'home']).describe('The tab action.'),
        tabId: z.number().int().min(1).optional().describe('Tab ID for switch or close.'),
        url: z.string().max(4000).optional().describe('Optional address to open for action="new".'),
      }),
      annotations: { readOnlyHint: false, openWorldHint: true },
      run: async ({ action, tabId, url }) => {
        if (action === 'list') {
          const state = await browser.getState();
          const lines = [`Tabs (${state.tabs.length}):`];
          for (const tab of state.tabs) {
            lines.push(`Tab ${tab.id}${tab.active ? ' (active)' : ''}: "${tab.title}" — ${tab.url || 'New Tab'}${tab.loading ? ' [loading]' : ''}`);
          }
          lines.push(`Active tab ID: ${state.activeTabId ?? 'none'}`);
          return ok(lines.join('\n'), `Listed ${state.tabs.length} tabs`);
        }
        if (action === 'new') {
          const id = await browser.newTab(url);
          const s = await snap(browser, `Opened a new tab${url ? ` at ${oneLine(url, 100)}` : ''} (tab ${id}).`);
          return ok(s.text, `Opened new tab${url ? `: ${oneLine(url, 50)}` : ''}`);
        }
        if (action === 'switch') {
          if (!tabId) throw new Error('tabId is required to switch tabs. Use action="list" to see tab IDs.');
          await browser.switchTab(tabId);
          const s = await snap(browser, `Switched to tab ${tabId}.`);
          return ok(s.text, `Switched to tab ${tabId}`);
        }
        if (action === 'close') {
          await browser.closeTab(tabId);
          const s = await snap(browser, tabId ? `Closed tab ${tabId}.` : 'Closed the active tab.');
          return ok(s.text, tabId ? `Closed tab ${tabId}` : 'Closed active tab');
        }
        await browser.home();
        const s = await snap(browser, 'Opened the new-tab page.');
        return ok(s.text, 'Opened new-tab page');
      },
    }),
    defineTool({
      name: 'browser_screenshot',
      title: 'Take a screenshot of the virtual browser',
      description: 'Capture a JPEG screenshot of the active page. By default captures the visible viewport (1440x900); set fullPage=true for the whole scrollable page. Use this to visually verify what is on screen, see video frames, or inspect images.',
      category: 'browser',
      schema: z.object({
        fullPage: z.boolean().optional().describe('Capture the full scrollable page. Default false.'),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
      run: async ({ fullPage }) => {
        const shot = await browser.screenshot({ fullPage });
        return ok(
          `Screenshot of ${shot.title || 'the current page'} (${shot.url === 'about:blank' ? 'new tab' : shot.url}).${fullPage ? ' Full page.' : ' Viewport 1440x900.'}`,
          'Took a screenshot',
          [{ data: shot.data, mime: shot.mime, label: shot.title || 'Screenshot' }],
        );
      },
    }),
    defineTool({
      name: 'browser_upload',
      title: 'Upload a local workspace file to a website',
      description: 'Attach a file from the workspace (.data/uploads, .data/outputs, or .data/downloads) to a file input on the current page. Use browser_observe to find the file input; if it is hidden, click the site\'s Attach button first, then use selector "input[type=file]".',
      category: 'browser',
      schema: z.object({
        ref: targetRef,
        selector: targetSelector,
        file: z.string().min(1).describe('Path to a file inside .data/uploads, .data/outputs, or .data/downloads, relative to the project folder.'),
      }),
      annotations: { readOnlyHint: false, openWorldHint: true },
      run: async ({ ref, selector, file }) => {
        if (!ref && !selector) throw new Error('Provide ref or selector for the file input.');
        const result = await browser.upload({ ref, selector }, file);
        const s = await snap(browser, result);
        return ok(s.text, `Uploaded ${oneLine(path.basename(file), 50)}`);
      },
    }),
    defineTool({
      name: 'browser_list_downloads',
      title: 'List files downloaded by the virtual browser',
      description: 'List files that the virtual browser downloaded into .data/downloads. Useful after clicking a download link; downloaded files can then be attached to emails or uploaded again.',
      category: 'browser',
      schema: z.object({}),
      annotations: { readOnlyHint: true, openWorldHint: true },
      run: async () => {
        const downloads = await browser.getDownloads();
        if (!downloads.length) return ok('No browser downloads yet. Click a download link, wait for it to finish, then call this tool again.', 'No downloads');
        const lines = downloads.map(
          (d, i) => `${i + 1}. ${d.relativePath} (${formatBytes(d.bytes)}) from ${oneLine(d.url, 120)}`,
        );
        return ok(`Downloads (${downloads.length}):\n${lines.join('\n')}`, `Listed ${downloads.length} downloads`);
      },
    }),
    defineTool({
      name: 'browser_console',
      title: 'Read browser console messages and page errors',
      description:
        'Read JavaScript console messages and uncaught errors from the current page. Use this when a page is not behaving, when a web app you built throws an error, or to confirm that your code ran. Logs reset on each new page load. Use browser_network to see failed requests, or clear=true to empty the log after reading.',
      category: 'browser',
      schema: z.object({
        limit: z.number().int().min(1).max(100).optional().describe('How many recent messages to return. Default 40.'),
        types: z
          .array(z.enum(['log', 'info', 'warning', 'error', 'debug', 'assert', 'trace', 'pageerror']))
          .optional()
          .describe('Only include these message types. Omit for all types.'),
        clear: z.boolean().optional().describe('Clear the stored messages after reading. Default false.'),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
      run: async ({ limit, types, clear }) => {
        const result = await browser.getConsole({ limit, types, clear });
        const header = `Console for ${result.url}${result.title ? ` — ${oneLine(result.title, 100)}` : ''} (${result.entries.length} shown${
          result.total > result.entries.length ? ` of ${result.total}` : ''
        }):`;
        if (!result.entries.length) {
          return ok(
            `${header}\nNo console messages on this page. If the page seems broken, call browser_network to check failed requests and browser_observe to look at the page.`,
            'No console messages',
          );
        }
        const lines = result.entries.map((entry) => {
          const time = new Date(entry.ts).toISOString().slice(11, 19);
          const text = entry.text.length > 600 ? `${entry.text.slice(0, 597)}...` : entry.text;
          return `[${time}] ${entry.type}: ${text}`;
        });
        return ok(`${header}\n${lines.join('\n')}`, `Read ${result.entries.length} console message${result.entries.length === 1 ? '' : 's'}`);
      },
    }),
    defineTool({
      name: 'browser_network',
      title: 'Inspect network requests made by the current page',
      description:
        'List the HTTP requests the current page made (method, URL, status code, duration) and show failed or error responses. Use this to debug broken pages, missing files, failed API calls, or a web app you are building. The list resets on each new page load.',
      category: 'browser',
      schema: z.object({
        limit: z.number().int().min(1).max(100).optional().describe('How many recent requests to return. Default 40.'),
        onlyProblems: z.boolean().optional().describe('Show only failed requests and HTTP status 400 or higher. Default false.'),
        clear: z.boolean().optional().describe('Clear the stored requests after reading. Default false.'),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
      run: async ({ limit, onlyProblems, clear }) => {
        const result = await browser.getNetwork({ limit, onlyProblems, clear });
        const header = `Network requests for ${result.url} (${result.entries.length} shown${
          result.total > result.entries.length ? ` of ${result.total}` : ''
        }):`;
        if (!result.entries.length) {
          return ok(
            `${header}\nNo matching requests were recorded on this page.${onlyProblems ? ' Try again with onlyProblems=false to see all requests.' : ''}`,
            'No network requests',
          );
        }
        const lines = result.entries.map((entry) => {
          const status = entry.failed
            ? `FAILED (${entry.error || 'request failed'})`
            : typeof entry.status === 'number'
              ? `${entry.status}${entry.ok === false ? ' (error)' : ''}`
              : 'pending';
          const duration = typeof entry.durationMs === 'number' ? ` ${entry.durationMs}ms` : '';
          const type = entry.resourceType ? ` [${entry.resourceType}]` : '';
          return `${entry.method} ${oneLine(entry.url, 180)} → ${status}${duration}${type}`;
        });
        return ok(
          `${header}\n${lines.join('\n')}`,
          `Checked ${result.entries.length} network request${result.entries.length === 1 ? '' : 's'}`,
        );
      },
    }),
    defineTool({
      name: 'browser_find',
      title: 'Find text on the current browser page',
      description:
        'Search the visible text of the active page for a word or phrase. It scrolls to and highlights the first match and returns the total count with short context snippets around each match. Use it to locate something in a long page before clicking or reading.',
      category: 'browser',
      schema: z.object({
        text: z.string().min(1).max(300).describe('Word or phrase to find on the page.'),
        matchCase: z.boolean().optional().describe('Match upper/lower case exactly. Default false.'),
        maxMatches: z.number().int().min(1).max(40).optional().describe('Maximum context snippets to return. Default 10.'),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
      run: async ({ text, matchCase, maxMatches }) => {
        const result = await browser.findText(text, { matchCase, maxMatches });
        if (!result.count) {
          return ok(
            `"${oneLine(text, 80)}" was not found in the visible text of the current page. Use browser_read_page to read the page, or browser_observe to see links, buttons, and other elements.`,
            `No matches for "${oneLine(text, 45)}"`,
          );
        }
        const lines = result.matches.map((match, i) => `${i + 1}. ${match.context}`);
        return ok(
          `Found ${result.count} match${result.count === 1 ? '' : 'es'} for "${oneLine(text, 80)}"${
            result.scrolled ? ' (scrolled to the first match)' : ''
          }${result.truncated ? ` — showing ${result.matches.length}` : ''}:\n${lines.join('\n')}`,
          `Found ${result.count} match${result.count === 1 ? '' : 'es'}: ${oneLine(text, 45)}`,
        );
      },
    }),

    // ------------------------------------------------------------------ Gmail
    defineTool({
      name: 'gmail_status',
      title: 'Check Gmail connection',
      description: 'Check whether Gmail is connected and which account is signed in. Call this when a Gmail tool reports that Gmail is not connected, or before starting an email task.',
      category: 'gmail',
      schema: z.object({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
      run: async () => {
        const account = await gmail.getAccount();
        if (account.connected) {
          return ok(`Gmail is connected as ${account.email || 'your account'}.`, 'Gmail is connected');
        }
        return ok(
          account.error
            ? `Gmail is not available: ${account.error} Tell the user to open Settings → Gmail and reconnect.`
            : 'Gmail is not connected. Ask the user to open Settings → Gmail in the app and connect their Google account. You can still use Gmail inside the virtual browser if the user signs in there.',
          'Gmail is not connected',
        );
      },
    }),
    defineTool({
      name: 'gmail_list_messages',
      title: 'Search and list Gmail messages',
      description:
        'Search the connected Gmail inbox and list matching messages with IDs. Supports full Gmail search syntax in query: "is:unread", "from:alice@example.com", "to:me", "subject:invoice", "newer_than:2d", "has:attachment", "label:work", or plain keywords. Use gmail_read_message with an ID to read a full message.',
      category: 'gmail',
      schema: z.object({
        query: z.string().max(500).optional().describe('Gmail search query, for example "is:unread" or "from:boss@example.com newer_than:7d". Omit for the newest inbox messages.'),
        maxResults: z.number().int().min(1).max(50).optional().describe('Maximum messages to return. Default 10.'),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
      run: async ({ query, maxResults }) => {
        const result = await gmail.listMessages({ query, maxResults: maxResults ?? 10 });
        if (!result.messages.length) {
          return ok(
            `No Gmail messages matched${query ? ` "${query}"` : ''}.${query ? ' Try a broader query or check the spelling.' : ''}`,
            'No messages found',
          );
        }
        const lines = result.messages.map((m, i) => {
          const tags = [m.unread ? 'UNREAD' : '', ...m.labels.filter((l) => !['INBOX', 'UNREAD', 'SENT', 'CATEGORY_PERSONAL', 'CATEGORY_UPDATES', 'CATEGORY_PROMOTIONS', 'CATEGORY_SOCIAL', 'CATEGORY_FORUMS'].includes(l))].filter(Boolean);
          return `${i + 1}. id="${m.id}"\n   Subject: ${oneLine(m.subject, 150)}\n   From: ${oneLine(m.from, 120)}\n   Date: ${oneLine(m.date, 80)}${tags.length ? `\n   Labels: ${tags.join(', ')}` : ''}\n   Snippet: ${oneLine(m.snippet, 190)}`;
        });
        return ok(
          `Gmail messages${query ? ` matching "${oneLine(query, 100)}"` : ''} (${result.messages.length} shown, estimated ${result.resultSizeEstimate}):\n\n${lines.join('\n\n')}`,
          `Found ${result.messages.length} email${result.messages.length === 1 ? '' : 's'}`,
        );
      },
    }),
    defineTool({
      name: 'gmail_read_message',
      title: 'Read a Gmail message',
      description: 'Read a Gmail message by its ID: sender, recipients, subject, date, labels, body text, and attachment list. Use gmail_list_messages first to find the message ID. This tool does not mark the message as read.',
      category: 'gmail',
      schema: z.object({
        id: z.string().min(1).describe('Gmail message ID from gmail_list_messages.'),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
      run: async ({ id }) => {
        const m = await gmail.getMessage(id);
        const bodyLimit = 14000;
        const truncated = m.body.length > bodyLimit;
        const attachments = m.attachments.length
          ? `\nAttachments:\n${m.attachments.map((a, i) => `  ${i + 1}. ${a.filename} (${a.mimeType}, ${formatBytes(a.size)}) attachmentId="${a.attachmentId}"`).join('\n')}`
          : '\nAttachments: none';
        const text = `ID: ${m.id}\nThread ID: ${m.threadId}\nFrom: ${m.from}\nTo: ${m.to}${m.cc ? `\nCc: ${m.cc}` : ''}\nDate: ${m.date}\nSubject: ${m.subject}\nLabels: ${m.labelIds.join(', ') || '(none)'}${attachments}\n\n--- Message body ---\n${m.body.slice(0, bodyLimit) || '(empty message body)'}${
          truncated ? `\n\n[Body truncated at ${bodyLimit} characters.]` : ''
        }`;
        return ok(text, `Read email: ${oneLine(m.subject, 55)}`);
      },
    }),
    defineTool({
      name: 'gmail_send_message',
      title: 'Send an email with Gmail',
      description:
        'Send a new email from the connected Gmail account. Only use this when the user explicitly asks to send an email, and make sure recipients, subject, and content are what the user intended. Recipients must be plain email addresses like name@example.com (display names like "Name <name@example.com>" also work). Attachments may be workspace files inside .data/uploads, .data/outputs, or .data/downloads (for example an image made with generate_image).',
      category: 'gmail',
      schema: z.object({
        to: z.string().min(3).describe('Recipient email address(es), comma-separated.'),
        subject: z.string().max(500).describe('Email subject.'),
        body: z.string().max(100000).describe('Plain-text email body.'),
        cc: z.string().optional().describe('Optional Cc email address(es), comma-separated.'),
        bcc: z.string().optional().describe('Optional Bcc email address(es), comma-separated.'),
        attachments: z.array(z.string()).max(10).optional().describe('Optional file paths inside .data/uploads, .data/outputs, or .data/downloads.'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      run: async ({ to, subject, body, cc, bcc, attachments }) => {
        const sent = await gmail.sendMessage({ to, subject, body, cc, bcc, attachments });
        return ok(
          `Email sent successfully.\nTo: ${to}\nSubject: ${subject}\nMessage ID: ${sent.id}\nThread ID: ${sent.threadId}${attachments?.length ? `\nAttachments: ${attachments.join(', ')}` : ''}`,
          `Sent email to ${oneLine(to, 45)}: "${oneLine(subject, 45)}"`,
        );
      },
    }),
    defineTool({
      name: 'gmail_reply',
      title: 'Reply to a Gmail message',
      description:
        'Reply in the same thread to a message. It uses the original sender, sets the subject to "Re: …", and keeps the thread/subject headers correct. Set replyAll=true to also include the other original To/Cc recipients (excluding the user). Only use when the user explicitly asks to reply; read the message first with gmail_read_message.',
      category: 'gmail',
      schema: z.object({
        messageId: z.string().min(1).describe('ID of the message to reply to.'),
        body: z.string().max(100000).describe('Plain-text reply body.'),
        replyAll: z.boolean().optional().describe('Reply to all original recipients. Default false.'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      run: async ({ messageId, body, replyAll }) => {
        const sent = await gmail.replyToMessage({ messageId, body, replyAll });
        return ok(
          `Reply sent successfully.\nTo: ${sent.to}\nSubject: ${sent.subject}\nMessage ID: ${sent.id}\nThread ID: ${sent.threadId}`,
          `Replied to ${oneLine(sent.to, 45)}`,
        );
      },
    }),
    defineTool({
      name: 'gmail_create_draft',
      title: 'Create a Gmail draft',
      description: 'Create a draft email without sending it. Use this when the user wants a draft prepared for review. Supports the same fields and workspace attachments as gmail_send_message. Returns the draft ID so it can be sent later with gmail_send_draft.',
      category: 'gmail',
      schema: z.object({
        to: z.string().min(3).describe('Recipient email address(es), comma-separated.'),
        subject: z.string().max(500).describe('Email subject.'),
        body: z.string().max(100000).describe('Plain-text email body.'),
        cc: z.string().optional().describe('Optional Cc email address(es), comma-separated.'),
        bcc: z.string().optional().describe('Optional Bcc email address(es), comma-separated.'),
        attachments: z.array(z.string()).max(10).optional().describe('Optional file paths inside .data/uploads, .data/outputs, or .data/downloads.'),
      }),
      annotations: { readOnlyHint: false, openWorldHint: true },
      run: async ({ to, subject, body, cc, bcc, attachments }) => {
        const draft = await gmail.createDraft({ to, subject, body, cc, bcc, attachments });
        return ok(
          `Draft created (not sent).\nDraft ID: ${draft.draftId}\nMessage ID: ${draft.messageId}\nTo: ${to}\nSubject: ${subject}`,
          `Created draft: "${oneLine(subject, 50)}"`,
        );
      },
    }),
    defineTool({
      name: 'gmail_list_drafts',
      title: 'List Gmail drafts',
      description: 'List saved Gmail drafts with their draft IDs, recipients, subjects, and snippets. Use gmail_send_draft to send one, or gmail_read_message to inspect its message.',
      category: 'gmail',
      schema: z.object({
        maxResults: z.number().int().min(1).max(25).optional().describe('Maximum drafts to list. Default 10.'),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
      run: async ({ maxResults }) => {
        const drafts = await gmail.listDrafts(maxResults ?? 10);
        if (!drafts.length) return ok('There are no Gmail drafts.', 'No drafts');
        const lines = drafts.map(
          (d, i) => `${i + 1}. draftId="${d.draftId}"\n   To: ${oneLine(d.to, 120)}\n   Subject: ${oneLine(d.subject, 150)}\n   Snippet: ${oneLine(d.snippet, 180)}`,
        );
        return ok(`Drafts (${drafts.length}):\n\n${lines.join('\n\n')}`, `Listed ${drafts.length} draft${drafts.length === 1 ? '' : 's'}`);
      },
    }),
    defineTool({
      name: 'gmail_send_draft',
      title: 'Send an existing Gmail draft',
      description: 'Send an existing draft by its draft ID. Only use when the user explicitly asks to send that draft.',
      category: 'gmail',
      schema: z.object({
        draftId: z.string().min(1).describe('Draft ID from gmail_list_drafts or gmail_create_draft.'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      run: async ({ draftId }) => {
        const sent = await gmail.sendDraft(draftId);
        return ok(`Draft sent successfully.\nMessage ID: ${sent.id}\nThread ID: ${sent.threadId}`, 'Sent draft');
      },
    }),
    defineTool({
      name: 'gmail_mark_read',
      title: 'Mark a Gmail message as read or unread',
      description: 'Mark a Gmail message as read (default) or unread again. Use this only when the user asks, or when marking messages they have clearly reviewed.',
      category: 'gmail',
      schema: z.object({
        messageId: z.string().min(1).describe('Gmail message ID.'),
        read: z.boolean().optional().describe('true to mark as read (default), false to mark as unread.'),
      }),
      annotations: { readOnlyHint: false, openWorldHint: true },
      run: async ({ messageId, read }) => {
        const result = await gmail.markRead(messageId, read !== false);
        return ok(`Message ${result.id} marked as ${read === false ? 'unread' : 'read'}.`, `Marked email as ${read === false ? 'unread' : 'read'}`);
      },
    }),
    defineTool({
      name: 'gmail_archive',
      title: 'Archive a Gmail message',
      description: 'Archive a Gmail message by removing it from the Inbox. The message stays in All Mail.',
      category: 'gmail',
      schema: z.object({
        messageId: z.string().min(1).describe('Gmail message ID.'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
      run: async ({ messageId }) => {
        const result = await gmail.archive(messageId);
        return ok(`Message ${result.id} archived (removed from Inbox).`, 'Archived email');
      },
    }),
    defineTool({
      name: 'gmail_trash',
      title: 'Move a Gmail message to Trash',
      description: 'Move a Gmail message to Trash. Only use when the user explicitly asks to delete or trash that message. It can be restored from Trash in Gmail for 30 days.',
      category: 'gmail',
      schema: z.object({
        messageId: z.string().min(1).describe('Gmail message ID.'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
      run: async ({ messageId }) => {
        const result = await gmail.trash(messageId);
        return ok(`Message ${result.id} moved to Trash.`, 'Moved email to Trash');
      },
    }),
    defineTool({
      name: 'gmail_list_labels',
      title: 'List Gmail labels',
      description: 'List the Gmail labels available in the connected account (for example INBOX, UNREAD, STARRED, or custom labels) so you can use them in searches and organization.',
      category: 'gmail',
      schema: z.object({}),
      annotations: { readOnlyHint: true, openWorldHint: true },
      run: async () => {
        const labels = await gmail.listLabels();
        const lines = labels.map((l) => `- ${l.name} (id: ${l.id}, ${l.type})`);
        return ok(`Gmail labels (${labels.length}):\n${lines.join('\n')}`, `Listed ${labels.length} labels`);
      },
    }),
    defineTool({
      name: 'gmail_download_attachment',
      title: 'Download a Gmail attachment',
      description: 'Download an attachment from a Gmail message into .data/downloads. Use gmail_read_message first to get the attachmentId. The saved file can then be uploaded to a site with browser_upload or attached to a new email.',
      category: 'gmail',
      schema: z.object({
        messageId: z.string().min(1).describe('ID of the message that contains the attachment.'),
        attachmentId: z.string().min(1).describe('Attachment ID from gmail_read_message.'),
        filename: z.string().max(200).optional().describe('Optional filename to use for the saved file.'),
      }),
      annotations: { readOnlyHint: false, openWorldHint: true },
      run: async ({ messageId, attachmentId, filename }) => {
        const file = await gmail.downloadAttachment({ messageId, attachmentId, filename });
        return ok(`Attachment downloaded to ${file.relativePath} (${formatBytes(file.bytes)}).`, `Downloaded attachment ${oneLine(filename || file.filename, 45)}`);
      },
    }),

    // ---------------------------------------------------------- Coding sandbox
    defineTool({
      name: 'file_list',
      title: 'List files in the coding workspace',
      description:
        'List files and folders in the coding workspace (.data/workspace). All paths are relative to the workspace root. Use recursive=true to see nested files. Use this before editing an existing project, or right after creating files.',
      category: 'code',
      schema: z.object({
        path: z.string().max(300).optional().describe('Folder inside the workspace to list, for example "site" or "src". Omit for the workspace root.'),
        recursive: z.boolean().optional().describe('Also list files inside subfolders. Default false.'),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
      run: async ({ path: folder, recursive }) => {
        const result = listWorkspace({ path: folder, recursive, limit: 300 });
        const where = result.base === '.' ? 'workspace root' : result.base;
        if (!result.entries.length) return ok(`Folder "${where}" is empty. Use file_write to create files.`, `Listed ${where}`);
        const lines = result.entries.map((entry) => {
          const suffix = entry.type === 'directory' ? '/' : `  (${formatBytes(entry.size)})`;
          return `${entry.path}${suffix}`;
        });
        return ok(
          `Files in ${where} (${result.entries.length} items${result.truncated ? ', list shortened' : ''}):\n${lines.join('\n')}${
            result.truncated ? '\n[More items exist. List a subfolder or use file_search.]' : ''
          }`,
          `Listed ${result.entries.length} item${result.entries.length === 1 ? '' : 's'} in ${where}`,
        );
      },
    }),
    defineTool({
      name: 'file_read',
      title: 'Read a text file from the coding workspace',
      description:
        'Read a text or code file from the coding workspace (.data/workspace), with line numbers. Use startLine and endLine to read part of a long file. Limit is 512 KB and 500 lines per call. Binary files cannot be read as text.',
      category: 'code',
      schema: z.object({
        path: z.string().min(1).max(300).describe('File path relative to the workspace root, for example "site/index.html".'),
        startLine: z.number().int().min(1).optional().describe('First line to read (1-based). Default 1.'),
        endLine: z.number().int().min(1).optional().describe('Last line to read (inclusive). Default end of file, capped at 500 lines.'),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
      run: async ({ path: filePath, startLine, endLine }) => {
        const result = readWorkspaceFile({ path: filePath, startLine, endLine });
        const text = `${result.path} (lines ${result.startLine}–${result.endLine} of ${result.totalLines}):\n${result.content}${
          result.truncated ? `\n[Showing lines ${result.startLine}–${result.endLine} of ${result.totalLines}. Call file_read with startLine=${result.endLine + 1} to read more.]` : ''
        }`;
        return ok(text, `Read ${oneLine(result.path, 50)}`);
      },
    }),
    defineTool({
      name: 'file_write',
      title: 'Create or overwrite a file in the coding workspace',
      description:
        'Create a new text/code file or overwrite an existing one in the coding workspace (.data/workspace). Parent folders are created automatically. Use this for HTML, CSS, JavaScript, TypeScript, Python, JSON, Markdown, notes, and any other text file. Content limit is 400,000 characters per call. Paths must be relative to the workspace, for example "my-site/index.html" or "notes/todo.md". For a small change to an existing file, use file_edit instead of rewriting the whole file.',
      category: 'code',
      schema: z.object({
        path: z.string().min(1).max(300).describe('File path relative to the workspace root.'),
        content: z.string().max(400_000).describe('Full text content of the file.'),
        append: z.boolean().optional().describe('Add the content to the end of the file instead of replacing it. Default false.'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      run: async ({ path: filePath, content, append }) => {
        const result = writeWorkspaceFile({ path: filePath, content, append });
        const verb = append ? (result.created ? 'Created' : 'Appended to') : result.created ? 'Created' : 'Wrote';
        return ok(
          `${verb} ${result.path} (${result.bytes} bytes, ${result.lines} lines).${filePath.match(/\.html?$/i) ? ' Tip: call sandbox_preview with this path to get a browser preview link.' : ''}`,
          `${verb} ${oneLine(result.path, 50)}`,
        );
      },
    }),
    defineTool({
      name: 'file_edit',
      title: 'Edit part of a file in the coding workspace',
      description:
        'Change part of an existing text/code file by replacing exact text. Copy oldText exactly from file_read, including spaces and line breaks. oldText must match one place unless replaceAll=true. Prefer this over file_write for small edits because it keeps the rest of the file unchanged. If oldText is not found, read the file again first.',
      category: 'code',
      schema: z.object({
        path: z.string().min(1).max(300).describe('File path relative to the workspace root.'),
        oldText: z.string().min(1).max(100_000).describe('Exact existing text to replace.'),
        newText: z.string().max(100_000).describe('New text to put in its place. Use an empty string to delete the old text.'),
        replaceAll: z.boolean().optional().describe('Replace every match instead of requiring a unique match. Default false.'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      run: async ({ path: filePath, oldText, newText, replaceAll }) => {
        const result = editWorkspaceFile({ path: filePath, oldText, newText, replaceAll });
        return ok(
          `Edited ${result.path}: replaced ${result.replaced} match${result.replaced === 1 ? '' : 'es'} (${result.bytes} bytes now).`,
          `Edited ${oneLine(result.path, 50)}`,
        );
      },
    }),
    defineTool({
      name: 'file_delete',
      title: 'Delete a file or folder in the coding workspace',
      description:
        'Delete a file or folder inside the coding workspace (.data/workspace). Folders must be empty unless recursive=true. The workspace root cannot be deleted. Only use when the user asked to delete, or when cleaning up temporary files you created yourself.',
      category: 'code',
      schema: z.object({
        path: z.string().min(1).max(300).describe('File or folder path relative to the workspace root.'),
        recursive: z.boolean().optional().describe('Delete a folder and everything inside it. Default false.'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      run: async ({ path: target, recursive }) => {
        const result = deleteWorkspacePath({ path: target, recursive });
        return ok(`Deleted ${result.type} ${result.path}.`, `Deleted ${oneLine(result.path, 50)}`);
      },
    }),
    defineTool({
      name: 'file_move',
      title: 'Move or rename a file or folder in the coding workspace',
      description:
        'Move or rename a file or folder inside the coding workspace (.data/workspace). Both paths are relative to the workspace root. The destination must not already exist; parent folders are created automatically.',
      category: 'code',
      schema: z.object({
        from: z.string().min(1).max(300).describe('Current path relative to the workspace root.'),
        to: z.string().min(1).max(300).describe('New path relative to the workspace root.'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      run: async ({ from, to }) => {
        const result = moveWorkspacePath({ from, to });
        return ok(`Moved ${result.type} ${result.from} → ${result.to}.`, `Moved ${oneLine(result.to, 50)}`);
      },
    }),
    defineTool({
      name: 'file_make_dir',
      title: 'Create a folder in the coding workspace',
      description: 'Create a folder (including parent folders) inside the coding workspace (.data/workspace). Paths are relative to the workspace root.',
      category: 'code',
      schema: z.object({
        path: z.string().min(1).max(300).describe('Folder path relative to the workspace root.'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      run: async ({ path: folder }) => {
        const result = makeWorkspaceDir({ path: folder });
        return ok(
          result.created ? `Created folder ${result.path}.` : `Folder ${result.path} already exists.`,
          `${result.created ? 'Created' : 'Found'} folder ${oneLine(result.path, 45)}`,
        );
      },
    }),
    defineTool({
      name: 'file_search',
      title: 'Search files and text in the coding workspace',
      description:
        'Search the coding workspace (.data/workspace) for text in file names and file contents. Returns matching paths, line numbers, and short previews. Skips binary files, node_modules, .git, and files larger than 800 KB. Use this to find where something is defined before editing.',
      category: 'code',
      schema: z.object({
        query: z.string().min(1).max(200).describe('Text to find (literal text, not a regular expression).'),
        path: z.string().max(300).optional().describe('Optional folder or file to search inside. Default whole workspace.'),
        maxResults: z.number().int().min(1).max(150).optional().describe('Maximum matches to return. Default 40.'),
        caseSensitive: z.boolean().optional().describe('Match upper/lower case exactly. Default false.'),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
      run: async ({ query, path: scope, maxResults, caseSensitive }) => {
        const result = searchWorkspace({ query, path: scope, maxResults: maxResults ?? 40, caseSensitive });
        if (!result.matches.length) {
          return ok(`No matches for "${oneLine(query, 80)}" in the coding workspace.`, 'No matches found');
        }
        const lines = result.matches.map((match) =>
          match.type === 'filename'
            ? `${match.path}  (file name match)`
            : `${match.path}:${match.line}  ${oneLine(match.preview || '', 150)}`,
        );
        return ok(
          `Matches for "${oneLine(query, 80)}" (${result.matches.length}${result.truncated ? '+' : ''}):\n${lines.join('\n')}${
            result.truncated ? '\n[More matches may exist. Narrow the path or query.]' : ''
          }`,
          `Found ${result.matches.length} match${result.matches.length === 1 ? '' : 'es'} for "${oneLine(query, 40)}"`,
        );
      },
    }),
    defineTool({
      name: 'terminal_run',
      title: 'Run a shell command in the coding workspace terminal',
      description:
        'Run a non-interactive terminal command in the coding workspace (.data/workspace). Use it to run Node.js or Python scripts, tests, build tools, list or inspect files, and use installed command-line tools. Each call starts in the workspace root unless cwd is given (for example cwd="site"). To change folders, run "cd folder" by itself; it returns the new cwd to pass in the next call. The command runs with a cleaned environment and limited permissions: parent-folder paths, absolute paths, system/process commands, and app data or secret files are blocked. No interactive input. Default timeout is 15 seconds; max is 55 seconds. Output is captured. Do not start long-running servers; use sandbox_preview for HTML pages.',
      category: 'code',
      schema: z.object({
        command: z.string().min(1).max(4000).describe('Shell command to run, for example "node --version" or "node app.js".'),
        cwd: z.string().max(300).optional().describe('Working folder relative to the workspace root, for example "site". Default workspace root.'),
        timeoutMs: z.number().int().min(250).max(55_000).optional().describe('Timeout in milliseconds. Default 15000, maximum 55000.'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      run: async ({ command, cwd, timeoutMs }) => {
        const cwdBefore = cwd?.trim() || '.';
        const result = await runTerminalCommand({ command, cwd, timeoutMs });
        const text = formatTerminalResult(result, command, cwdBefore);
        const summary = result.changedCwd
          ? `Now in ${result.cwd === '.' ? 'workspace root' : result.cwd}`
          : result.timedOut
            ? `Timed out: ${oneLine(command, 45)}`
            : result.ok
              ? `Ran: ${oneLine(command, 50)}`
              : `Command failed (exit ${result.exitCode ?? 'none'}): ${oneLine(command, 40)}`;
        if (result.ok || result.changedCwd) return ok(text, summary);
        return { text, summary, isError: true };
      },
    }),
    defineTool({
      name: 'sandbox_preview',
      title: 'Open a preview link for an HTML page in the coding workspace',
      description:
        'Create a private browser preview link for an HTML file you built in the coding workspace (.data/workspace). The link serves the whole workspace folder, so relative CSS, JavaScript, images, and other files load normally. Use relative paths in HTML (for example href="style.css" or src="app.js"). Links work for 7 days. Share the URL in your final answer so the user can click it. Good for landing pages, dashboards, mini apps, and HTML reports.',
      category: 'code',
      schema: z.object({
        path: z.string().min(1).max(300).describe('HTML file path relative to the workspace root, for example "site/index.html".'),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
      run: async ({ path: filePath }) => {
        const preview = createPreviewLink(filePath);
        return ok(
          `Preview ready for ${preview.path}.\nURL: ${preview.url}\nOpen this URL in a browser tab to see the page with its CSS, JavaScript, and images. The link is valid for 7 days and serves files from the coding workspace using relative paths. Show this URL to the user as a clickable Markdown link.`,
          `Preview ready: ${oneLine(preview.path, 45)}`,
        );
      },
    }),

    // --------------------------------------------------------------- Creative
    defineTool({
      name: 'generate_image',
      title: 'Generate an AI image for free',
      description:
        'Create an original AI image from a text prompt using Pollinations\' free, keyless Classic API (Sana model). No account or API key is needed. Free limits: about one image every 45 seconds per network; this tool waits and retries when the service asks. Output is scaled to fit within 768x768 and gets a small Pollinations watermark. The image is saved to .data/outputs and shown to the user automatically; it can also be attached to a Gmail message. If the user specifically asks for a different site (like Google Flow), use the browser instead. Write detailed prompts: subject, setting, style, lighting, colors, composition.',
      category: 'creative',
      schema: z.object({
        prompt: z.string().min(2).max(800).describe('Detailed description of the image to create.'),
        width: z.number().int().min(256).max(1024).optional().describe('Requested width in pixels (256-1024). Default 768. The free Classic API scales output to fit within 768x768.'),
        height: z.number().int().min(256).max(1024).optional().describe('Requested height in pixels (256-1024). Default 768. The free Classic API scales output to fit within 768x768.'),
      }),
      annotations: { readOnlyHint: false, openWorldHint: true },
      run: async ({ prompt, width, height }) => {
        const w = width ?? 768;
        const h = height ?? 768;
        const image = await generateFreeImage(prompt, w, h);
        return ok(
          `Image generated successfully and saved to ${image.relativePath}.\nPrompt: ${prompt}\nRequested size: ${w}x${h} (the free Classic API scales output to fit within 768x768 and adds a small watermark). File: ${formatBytes(image.bytes)} (${image.mime}).\nThe image is shown to the user in this tool card. Mention it in your answer. You can attach it to an email with gmail_send_message or gmail_create_draft using attachments: ["${image.relativePath}"].`,
          `Created image: "${oneLine(prompt, 45)}"`,
          [{ data: image.data, mime: image.mime, label: image.filename }],
        );
      },
    }),
    defineTool({
      name: 'youtube_transcript',
      title: 'Fetch a YouTube video transcript',
      description:
        'Fetch the captions/transcript and basic details (title, channel, length) of a public YouTube video by URL or 11-character video ID. Works without an API key or login. Returns time-stamped caption text so you can summarize or review what is said in the video. Some videos have no captions, and YouTube may limit automated caption requests from cloud servers; if this fails, the tool explains how to check the video in the browser instead.',
      category: 'creative',
      schema: z.object({
        url: z.string().min(2).describe('YouTube video URL or 11-character video ID.'),
        language: z.string().max(10).optional().describe('Optional caption language code such as "en". Omit to use YouTube\'s default captions.'),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
      run: async ({ url, language }) => {
        const videoId = extractYouTubeId(url);
        if (!videoId) {
          return fail('That does not look like a YouTube video URL or 11-character video ID.', 'Invalid YouTube URL');
        }
        type CaptionSegment = { text: string; offset: number; duration: number; lang?: string };
        type VideoInfo = { title?: string; author?: string; lengthSeconds?: number; viewCount?: number; description?: string; isLiveContent?: boolean };
        let segments: CaptionSegment[] | null = null;
        let details: VideoInfo | null = null;
        let lastErr = '';
        const configs: { lang?: string }[] = language ? [{ lang: language }, {}] : [{}];
        for (const config of configs) {
          try {
            const result: any = await fetchYouTubeTranscript(videoId, {
              ...config,
              videoDetails: true,
              retries: 0,
              signal: AbortSignal.timeout(25_000),
            } as any);
            const list: CaptionSegment[] = Array.isArray(result) ? result : Array.isArray(result?.segments) ? result.segments : [];
            if (list.length > 0) {
              segments = list;
              details = Array.isArray(result) ? null : result?.videoDetails || null;
              break;
            }
            lastErr = 'The caption track came back empty.';
          } catch (err) {
            lastErr = err instanceof Error ? err.message : String(err);
          }
        }
        if (!segments) {
          return fail(
            `Could not fetch a transcript for YouTube video ${videoId}. ${oneLine(lastErr.replace(/\[YoutubeTranscript\][^\w]*/g, ''), 240)}\n\nThis can happen when the video has no captions, is live/private/age-restricted, or when YouTube limits automated caption requests from this server's network. What to do instead: open the video in the virtual browser, use browser_read_page to read its title and description, and use browser_observe with includeScreenshot=true to inspect the current frame. If the YouTube page shows a "Show transcript" button, click it and read the page again. Clearly tell the user what you could verify and what you could not. Do not invent a review of a video you could not read or see.`,
            'Could not fetch transcript',
          );
        }

        const lines: string[] = [];
        let bucket = '';
        let bucketStart = 0;
        let totalChars = 0;
        let truncated = false;
        for (let i = 0; i < segments.length; i++) {
          const seg = segments[i];
          const clean = cleanCaptionText(seg.text);
          if (!clean) continue;
          const seconds = Math.max(0, Number(seg.offset) || 0);
          if (!bucket) bucketStart = seconds;
          bucket = bucket ? `${bucket} ${clean}` : clean;
          const next = segments[i + 1];
          const nextSeconds = next ? Math.max(0, Number(next.offset) || 0) : Infinity;
          if (!next || nextSeconds - bucketStart >= 25 || bucket.length > 500) {
            const line = `[${formatTimestamp(bucketStart)}] ${bucket}`;
            if (totalChars + line.length > 18000) {
              truncated = true;
              break;
            }
            lines.push(line);
            totalChars += line.length + 1;
            bucket = '';
          }
        }

        const header: string[] = [];
        header.push(
          `YouTube video: ${details?.title ? `"${oneLine(details.title, 160)}"` : '(title unavailable)'}${
            details?.author ? ` by ${oneLine(details.author, 80)}` : ''
          } (${videoId})`,
        );
        if (details?.lengthSeconds) header.push(`Length: ${formatTimestamp(Number(details.lengthSeconds))}`);
        if (details?.viewCount) header.push(`Views: ${Number(details.viewCount).toLocaleString('en-US')}`);
        if (details?.isLiveContent) header.push('Marked as live content.');
        if (details?.description && details.description.trim()) {
          header.push(`Description (excerpt): ${oneLine(details.description, 800)}`);
        }
        header.push(`Caption language: ${segments[0]?.lang || language || 'auto/default'} (${segments.length} caption segments)`);

        const text = `${header.join('\n')}\n\n--- Transcript ---\n${lines.join('\n')}${
          truncated ? '\n\n[Transcript truncated at about 18,000 characters.]' : ''
        }`;
        return ok(text, `Read YouTube transcript: ${oneLine(details?.title || videoId, 45)}`);
      },
    }),

    // ---------------------------------------------------------------- Utility
    defineTool({
      name: 'computer_status',
      title: 'Check the whole virtual computer',
      description:
        'Get a live overview of the virtual computer: open browser tabs and the current page, Gmail connection, AI model, coding workspace size, host and memory, and the number of available tools. Use this to check the environment before a task or to answer "what is the computer doing?".',
      category: 'utility',
      schema: z.object({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
      run: async () => {
        const lines: string[] = [];
        lines.push(`Free Computer v${APP_VERSION}`);
        lines.push(`Host: ${os.platform()} ${os.release()} (${os.arch()}) · Node ${process.version}`);
        const uptimeSec = Math.max(0, Math.round(process.uptime()));
        const hours = Math.floor(uptimeSec / 3600);
        const minutes = Math.floor((uptimeSec % 3600) / 60);
        const totalMb = Math.round(os.totalmem() / (1024 * 1024));
        const freeMb = Math.round(os.freemem() / (1024 * 1024));
        lines.push(`Server uptime: ${hours}h ${minutes}m · Memory: ${freeMb} MB free of ${totalMb} MB`);
        try {
          const state = await browser.getState();
          lines.push('', `Virtual browser: ${state.ready ? 'ready' : state.error ? `error — ${state.error}` : 'starting'}`);
          if (state.tabs.length) {
            for (const tab of state.tabs) {
              lines.push(
                `  Tab ${tab.id}${tab.active ? ' (active)' : ''}: ${oneLine(tab.title, 70)} — ${tab.url || 'New Tab'}${tab.loading ? ' [loading]' : ''}`,
              );
            }
          } else {
            lines.push('  No open tabs yet.');
          }
        } catch (err) {
          lines.push('', `Virtual browser: ${oneLine(cleanError(err), 200)}`);
        }
        try {
          const account = await gmail.getAccount();
          lines.push(
            '',
            account.connected
              ? `Gmail: connected as ${account.email || 'your account'} (${account.method === 'app-password' ? 'app password' : 'Google sign-in'})`
              : account.error
                ? `Gmail: not available — ${oneLine(account.error, 200)}`
                : 'Gmail: not connected',
          );
        } catch (err) {
          lines.push('', `Gmail: ${oneLine(cleanError(err), 200)}`);
        }
        const ai = getConfig().ai;
        lines.push(
          `AI operator: ${isAiConfigured(ai) ? `${ai.provider} · ${oneLine(ai.model, 80)}` : 'not connected'} · vision ${ai.vision ? 'on' : 'off'} · max steps ${ai.maxSteps}`,
        );
        try {
          const listing = listWorkspace({ recursive: true, limit: 600 });
          let files = 0;
          let folders = 0;
          let bytes = 0;
          for (const entry of listing.entries) {
            if (entry.type === 'directory') folders += 1;
            else {
              files += 1;
              bytes += entry.size;
            }
          }
          lines.push(
            `Coding workspace: ${files} file${files === 1 ? '' : 's'} in ${folders} folder${folders === 1 ? '' : 's'} (${formatBytes(bytes)})${listing.truncated ? ' — more items exist' : ''}`,
          );
        } catch (err) {
          lines.push(`Coding workspace: ${oneLine(cleanError(err), 200)}`);
        }
        lines.push(cloudSyncSummary());
        try {
          const mem = getMemoryGdStatus();
          const count = memoryCount();
          lines.push(
            `Memory: ${count} saved note${count === 1 ? '' : 's'} · mcp.gd: ${
              mem.connected
                ? `connected (${mem.toolCount} tools)`
                : mem.hasToken
                  ? `not connected${mem.error ? ` — ${oneLine(mem.error, 120)}` : ''}`
                  : 'not connected (add a token in Settings → Memory)'
            }`,
          );
        } catch {
          // Memory status is optional.
        }
        const base = getSandboxPublicBaseUrl();
        lines.push(`Tools: ${getToolCount()} available${base ? ` · MCP endpoint: ${base}/mcp` : ''}`);
        return ok(lines.join('\n'), 'Checked the virtual computer');
      },
    }),
    defineTool({
      name: 'get_current_time',
      title: 'Get the current date and time',
      description: 'Get the current date and time in UTC and in a chosen timezone. Use this to anchor "today", "recent", or "latest" searches and news queries.',
      category: 'utility',
      schema: z.object({
        timezone: z.string().max(80).optional().describe('IANA timezone such as "America/New_York" or "Europe/London". Default UTC.'),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
      run: async ({ timezone }) => {
        const tz = timezone?.trim() || 'UTC';
        let formatted: string;
        try {
          formatted = new Intl.DateTimeFormat('en-US', {
            timeZone: tz,
            weekday: 'long',
            year: 'numeric',
            month: 'long',
            day: 'numeric',
            hour: 'numeric',
            minute: '2-digit',
            second: '2-digit',
            timeZoneName: 'short',
          }).format(new Date());
        } catch {
          throw new Error(`Unknown timezone "${tz}". Use an IANA timezone like "America/New_York" or omit it for UTC.`);
        }
        const now = new Date();
        return ok(`Current time in ${tz}: ${formatted}\nISO (UTC): ${now.toISOString()}`, 'Checked the current time');
      },
    }),
    // ---------------------------------------------------------------- Memory
    defineTool({
      name: 'memory_save',
      title: 'Save a long-term memory',
      description:
        'Save a short durable note to long-term memory. Memories survive across sessions, are synced with the cloud backup, and are shown to you at the start of every chat. Use this when the user tells you something worth remembering (their name, preferences, ongoing projects, decisions, important results) or asks you to remember something. Pass an existing id to update that note. Do not save passwords, API keys, or other secrets.',
      category: 'memory',
      schema: z.object({
        text: z.string().min(1).max(8000).describe('The note to remember, written as a clear standalone sentence or short paragraph.'),
        tags: z.array(z.string().max(30)).max(8).optional().describe('Optional short labels, for example ["preferences", "project-x"].'),
        id: z.string().max(40).optional().describe('Optional id of an existing memory to update.'),
      }),
      annotations: { readOnlyHint: false, idempotentHint: false, openWorldHint: false },
      run: async ({ text, tags, id }) => {
        try {
          const result = saveMemory({ text, tags, id });
          const tagText = result.item.tags.length ? ` (tags: ${result.item.tags.join(', ')})` : '';
          if (result.duplicate) return ok(`Already remembered as ${result.item.id}: "${oneLine(result.item.text, 160)}"${tagText}`, 'Memory already saved');
          return ok(`${result.created ? 'Saved' : 'Updated'} memory ${result.item.id}: "${oneLine(result.item.text, 160)}"${tagText}`, result.created ? 'Saved memory' : 'Updated memory');
        } catch (err) {
          return fail(cleanError(err), 'Could not save memory');
        }
      },
    }),
    defineTool({
      name: 'memory_search',
      title: 'Search long-term memory',
      description:
        'Search your saved long-term memories by keywords. Use this before saying you do not know something about the user or an earlier session, and when the user asks what you remember.',
      category: 'memory',
      schema: z.object({
        query: z.string().min(1).max(300).describe('Words to look for in saved memories.'),
        limit: z.number().int().min(1).max(20).optional().describe('Maximum results (default 8).'),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
      run: async ({ query, limit }) => {
        const found = searchMemories(query, limit ?? 8);
        if (!found.length) return ok(`No saved memories match "${oneLine(query, 80)}". Use memory_list to see recent notes, or memory_save to add one.`, 'No memories found');
        const lines = found.map((item) => `- ${item.id} (${item.updatedAt.slice(0, 10)}${item.tags.length ? `, tags: ${item.tags.join(', ')}` : ''}): ${item.text}`);
        return ok(`Memories matching "${oneLine(query, 80)}" (${found.length}):\n${lines.join('\n')}`, `Found ${found.length} memories`);
      },
    }),
    defineTool({
      name: 'memory_list',
      title: 'List saved memories',
      description: 'List your most recently updated long-term memories.',
      category: 'memory',
      schema: z.object({
        limit: z.number().int().min(1).max(50).optional().describe('Maximum notes to show (default 20).'),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
      run: async ({ limit }) => {
        const all = listMemories();
        if (!all.length) return ok('No saved memories yet. Use memory_save to remember something.', 'No saved memories');
        const shown = all.slice(0, limit ?? 20);
        const lines = shown.map((item) => `- ${item.id} (${item.updatedAt.slice(0, 10)}${item.tags.length ? `, tags: ${item.tags.join(', ')}` : ''}): ${item.text}`);
        return ok(`Saved memories (${all.length} total, showing ${shown.length}):\n${lines.join('\n')}`, `Listed ${shown.length} memor${shown.length === 1 ? 'y' : 'ies'}`);
      },
    }),
    defineTool({
      name: 'memory_delete',
      title: 'Delete a long-term memory',
      description: 'Delete one saved memory by its id. Use only when the user asks to forget or remove something.',
      category: 'memory',
      schema: z.object({
        id: z.string().min(1).max(40).describe('The memory id, for example "mem_ab12cd34".'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      run: async ({ id }) => {
        const removed = deleteMemory(id);
        if (!removed) return fail(`No memory with id "${oneLine(id, 40)}" was found. Use memory_list to see saved ids.`, 'Memory not found');
        return ok(`Deleted memory ${id}.`, 'Deleted memory');
      },
    }),
  ];
}

export interface ToolObserver {
  onToolStart?(info: { name: string; args: Record<string, unknown> }): string | undefined | void;
  onToolEnd?(info: {
    id?: string;
    name: string;
    args: Record<string, unknown>;
    ok: boolean;
    summary: string;
    durationMs: number;
  }): void;
}

export class ToolRegistry {
  private tools: ToolDef[];
  private baseTools: ToolDef[];
  private remoteTools: ToolDef[] = [];
  private byName = new Map<string, ToolDef>();
  private observer?: ToolObserver;
  private browser: BrowserManager;

  constructor(deps: { browser: BrowserManager; gmail: GmailService }, observer?: ToolObserver) {
    this.browser = deps.browser;
    this.observer = observer;
    this.baseTools = buildTools(deps.browser, deps.gmail, () => this.tools.length);
    this.tools = this.baseTools;
    for (const tool of this.tools) this.byName.set(tool.name, tool);
  }

  /** Replace the remote (mcp.gd memory) tools. Called when the connection to mcp.gd changes. */
  setRemoteTools(tools: ToolDef[]): void {
    this.remoteTools = tools;
    this.tools = [...this.baseTools, ...this.remoteTools];
    this.byName.clear();
    for (const tool of this.tools) this.byName.set(tool.name, tool);
  }

  /** Fresh screenshot of the active browser tab, used to give vision models eyes after actions. */
  async captureVisual(): Promise<ToolImage | null> {
    try {
      const shot = await this.browser.screenshot({ fullPage: false, quality: 55 });
      return { data: shot.data, mime: shot.mime, label: 'Current browser view' };
    } catch {
      return null;
    }
  }

  list(): ToolDef[] {
    return this.tools;
  }

  get(name: string): ToolDef | undefined {
    return this.byName.get(name);
  }

  countByCategory(): Record<string, number> {
    const counts: Record<string, number> = {};
    for (const tool of this.tools) counts[tool.category] = (counts[tool.category] ?? 0) + 1;
    return counts;
  }

  async execute(name: string, rawArgs: unknown): Promise<ToolResult> {
    const tool = this.byName.get(name);
    if (!tool) {
      return fail(`Unknown tool "${name}". Available tools: ${this.tools.map((t) => t.name).join(', ')}`, 'Unknown tool');
    }
    const startedAt = Date.now();
    const parsed = tool.schema.safeParse(rawArgs ?? {});
    if (!parsed.success) {
      const detail = parsed.error.issues
        .map((issue) => `${issue.path.join('.') || 'input'}: ${issue.message}`)
        .join('; ');
      try {
        this.observer?.onToolEnd?.({
          name,
          args: {},
          ok: false,
          summary: 'Invalid input',
          durationMs: Date.now() - startedAt,
        });
      } catch {
        // An observer must never break a tool call.
      }
      return fail(`Invalid input for ${name}: ${detail}`, 'Invalid input');
    }
    const argsRecord =
      parsed.data && typeof parsed.data === 'object' && !Array.isArray(parsed.data)
        ? (parsed.data as Record<string, unknown>)
        : {};
    let observationId: string | undefined;
    try {
      const maybeId = this.observer?.onToolStart?.({ name, args: argsRecord });
      observationId = typeof maybeId === 'string' ? maybeId : undefined;
    } catch {
      observationId = undefined;
    }
    try {
      const result = await tool.run(parsed.data as any);
      const final = { ...result, summary: result.summary || tool.title };
      try {
        this.observer?.onToolEnd?.({
          ...(observationId ? { id: observationId } : {}),
          name,
          args: argsRecord,
          ok: !final.isError,
          summary: final.summary || tool.title,
          durationMs: Date.now() - startedAt,
        });
      } catch {
        // Ignore observer failures.
      }
      return final;
    } catch (err) {
      const final = fail(cleanError(err), `${tool.title} failed`);
      try {
        this.observer?.onToolEnd?.({
          ...(observationId ? { id: observationId } : {}),
          name,
          args: argsRecord,
          ok: false,
          summary: final.summary || 'Tool failed',
          durationMs: Date.now() - startedAt,
        });
      } catch {
        // Ignore observer failures.
      }
      return final;
    }
  }

  openAiTools(): { type: 'function'; function: { name: string; description: string; parameters: Record<string, unknown> } }[] {
    return this.tools.map((tool) => {
      const schema = (tool.parametersSchema ? { ...tool.parametersSchema } : (z.toJSONSchema(tool.schema as any) as Record<string, unknown>));
      delete schema.$schema;
      if (typeof schema.type !== 'string') schema.type = 'object';
      if (!schema.properties) schema.properties = {};
      return {
        type: 'function' as const,
        function: {
          name: tool.name,
          description: tool.description,
          parameters: schema,
        },
      };
    });
  }
}
