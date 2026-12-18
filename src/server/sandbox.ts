import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { ACCESS_KEY, WORKSPACE_DIR, WORKSPACE_TMP_DIR } from './config';

export class SandboxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SandboxError';
  }
}

const MAX_READ_BYTES = 512 * 1024;
const MAX_WRITE_CHARS = 400_000;
const MAX_OUTPUT_CHARS = 28_000;
const MAX_CAPTURE_CHARS = 160_000;
const SKIP_DIRS = new Set(['node_modules', '.git', '.tmp', '.cache']);

let sandboxBaseUrl = (process.env.PUBLIC_URL?.trim() || `http://localhost:${Number(process.env.PORT) || 3000}`).replace(/\/+$/, '');

export function setSandboxPublicBaseUrl(url: string): void {
  const clean = String(url || '').trim().replace(/\/+$/, '');
  if (/^https?:\/\//i.test(clean)) sandboxBaseUrl = clean;
}

export function getSandboxPublicBaseUrl(): string {
  return sandboxBaseUrl;
}

export interface SandboxFileEntry {
  path: string;
  name: string;
  type: 'file' | 'directory';
  size: number;
}

export interface TerminalResult {
  ok: boolean;
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
  cwd: string;
  changedCwd?: boolean;
  truncated?: boolean;
}

function toPosix(value: string): string {
  return value.split(path.sep).join('/');
}

function workspaceRelative(abs: string): string {
  return toPosix(path.relative(WORKSPACE_DIR, abs)) || '.';
}

function assertInsideWorkspace(target: string): void {
  const rel = path.relative(WORKSPACE_DIR, target);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new SandboxError('Path must stay inside the coding workspace (.data/workspace).');
  }
}

function checkNoSymlinkEscape(target: string): void {
  const realRoot = fs.realpathSync(WORKSPACE_DIR);
  const rel = path.relative(WORKSPACE_DIR, target);
  const parts = rel ? rel.split(path.sep) : [];
  let current = WORKSPACE_DIR;
  for (const part of parts) {
    current = path.join(current, part);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch {
      break;
    }
    if (stat.isSymbolicLink()) {
      throw new SandboxError('Symbolic links are not allowed in the coding workspace.');
    }
    const real = fs.realpathSync(current);
    if (real !== realRoot && !real.startsWith(realRoot + path.sep)) {
      throw new SandboxError('Path escapes the coding workspace.');
    }
  }
}

/** Resolve a workspace-relative path and reject traversal, absolute paths, and symlink escapes. */
export function resolveWorkspacePath(input: unknown, opts: { allowRoot?: boolean } = {}): string {
  const raw = String(input ?? '').trim().replace(/\\/g, '/');
  if (raw.includes('\0')) throw new SandboxError('Path contains invalid characters.');
  if (!raw || raw === '.' || raw === './') {
    if (opts.allowRoot === false) throw new SandboxError('A file or folder path is required.');
    return WORKSPACE_DIR;
  }
  if (raw.startsWith('/') || raw.startsWith('~') || /^[A-Za-z]:/.test(raw)) {
    throw new SandboxError('Use a path relative to the coding workspace, for example "site/index.html".');
  }
  if (raw.split('/').some((segment) => segment === '..')) {
    throw new SandboxError('Parent-folder paths ("..") are not allowed. Stay inside the coding workspace.');
  }
  const target = path.resolve(WORKSPACE_DIR, raw);
  assertInsideWorkspace(target);
  checkNoSymlinkEscape(target);
  return target;
}

function lstatOrNull(target: string): fs.Stats | null {
  try {
    return fs.lstatSync(target);
  } catch {
    return null;
  }
}

function walkWorkspace(
  dir: string,
  recursive: boolean,
  maxEntries: number,
  out: SandboxFileEntry[],
  state: { truncated: boolean },
  depth = 0,
): void {
  if (out.length >= maxEntries) {
    state.truncated = true;
    return;
  }
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  const dirs: string[] = [];
  const files: string[] = [];
  for (const name of names) {
    const full = path.join(dir, name);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(full);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) {
      if (SKIP_DIRS.has(name)) continue;
      dirs.push(name);
    } else if (stat.isFile()) {
      files.push(name);
    }
  }
  dirs.sort((a, b) => a.localeCompare(b));
  files.sort((a, b) => a.localeCompare(b));
  for (const name of dirs) {
    if (out.length >= maxEntries) {
      state.truncated = true;
      return;
    }
    const full = path.join(dir, name);
    out.push({ path: workspaceRelative(full), name, type: 'directory', size: 0 });
    if (recursive && depth < 8) {
      walkWorkspace(full, recursive, maxEntries, out, state, depth + 1);
    }
  }
  for (const name of files) {
    if (out.length >= maxEntries) {
      state.truncated = true;
      return;
    }
    const full = path.join(dir, name);
    let size = 0;
    try {
      size = fs.lstatSync(full).size;
    } catch {
      size = 0;
    }
    out.push({ path: workspaceRelative(full), name, type: 'file', size });
  }
}

export function listWorkspace(input: { path?: string; recursive?: boolean; limit?: number } = {}): {
  base: string;
  entries: SandboxFileEntry[];
  truncated: boolean;
} {
  const baseAbs = resolveWorkspacePath(input.path ?? '', { allowRoot: true });
  const stat = lstatOrNull(baseAbs);
  if (!stat) throw new SandboxError(`Folder not found in the workspace: ${input.path}`);
  if (!stat.isDirectory()) throw new SandboxError(`Not a folder: ${input.path}`);
  const limit = Math.min(1000, Math.max(1, Math.round(input.limit ?? 300)));
  const entries: SandboxFileEntry[] = [];
  const state = { truncated: false };
  walkWorkspace(baseAbs, Boolean(input.recursive), limit, entries, state);
  return { base: workspaceRelative(baseAbs), entries, truncated: state.truncated };
}

function readTextFile(abs: string, maxBytes = MAX_READ_BYTES): { text: string; size: number } {
  const stat = lstatOrNull(abs);
  if (!stat) throw new SandboxError(`File not found: ${workspaceRelative(abs)}`);
  if (stat.isSymbolicLink()) throw new SandboxError('Symbolic links are not allowed in the coding workspace.');
  if (!stat.isFile()) throw new SandboxError(`Not a file: ${workspaceRelative(abs)}`);
  if (stat.size > maxBytes) {
    throw new SandboxError(
      `File is too large to read as text (${Math.round(stat.size / 1024)} KB). The limit is ${Math.round(maxBytes / 1024)} KB. Use file_search or terminal_run (for example head, tail, or grep) to inspect parts.`,
    );
  }
  const buffer = fs.readFileSync(abs);
  if (buffer.subarray(0, Math.min(buffer.length, 8192)).includes(0)) {
    throw new SandboxError(`"${workspaceRelative(abs)}" looks like a binary file and cannot be read as text.`);
  }
  return { text: buffer.toString('utf8'), size: stat.size };
}

export function readWorkspaceFile(input: { path: string; startLine?: number; endLine?: number }): {
  path: string;
  startLine: number;
  endLine: number;
  totalLines: number;
  content: string;
  truncated: boolean;
} {
  const abs = resolveWorkspacePath(input.path, { allowRoot: false });
  const { text } = readTextFile(abs);
  const allLines = text.replace(/\r\n/g, '\n').split('\n');
  const totalLines = allLines.length;
  const rawStart = Math.floor(Number(input.startLine) || 1);
  const startLine = Math.min(Math.max(1, rawStart), totalLines);
  const requestedEnd = Number.isFinite(Number(input.endLine)) && Number(input.endLine) > 0 ? Math.floor(Number(input.endLine)) : totalLines;
  const maxLines = 500;
  const endLine = Math.min(totalLines, requestedEnd, startLine + maxLines - 1);
  const width = String(endLine).length;
  const out: string[] = [];
  let chars = 0;
  let lastLine = startLine - 1;
  let truncated = false;
  for (let i = startLine; i <= endLine; i++) {
    const line = `${String(i).padStart(width, ' ')} | ${allLines[i - 1]}`;
    if (chars + line.length + 1 > MAX_OUTPUT_CHARS && out.length > 0) {
      truncated = true;
      break;
    }
    out.push(line.length > 2500 ? `${line.slice(0, 2500)}… [line shortened]` : line);
    chars += line.length + 1;
    lastLine = i;
  }
  if (lastLine < totalLines) truncated = true;
  return {
    path: workspaceRelative(abs),
    startLine,
    endLine: lastLine,
    totalLines,
    content: out.join('\n'),
    truncated,
  };
}

export function readWorkspaceRawFile(inputPath: string): { path: string; content: string; bytes: number } {
  const abs = resolveWorkspacePath(inputPath, { allowRoot: false });
  const { text, size } = readTextFile(abs);
  return { path: workspaceRelative(abs), content: text, bytes: size };
}

export function writeWorkspaceFile(input: { path: string; content: string; append?: boolean }): {
  path: string;
  bytes: number;
  lines: number;
  created: boolean;
} {
  const content = String(input.content ?? '');
  if (content.length > MAX_WRITE_CHARS) {
    throw new SandboxError(`Content is too large (${content.length} characters). The limit is ${MAX_WRITE_CHARS} characters per write. Split the file into parts.`);
  }
  const abs = resolveWorkspacePath(input.path, { allowRoot: false });
  const existing = lstatOrNull(abs);
  if (existing && existing.isDirectory()) throw new SandboxError(`"${workspaceRelative(abs)}" is a folder, not a file.`);
  if (existing && !existing.isFile()) throw new SandboxError('Only regular files can be written in the coding workspace.');
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  checkNoSymlinkEscape(abs);
  if (input.append) {
    fs.appendFileSync(abs, content, 'utf8');
  } else {
    fs.writeFileSync(abs, content, 'utf8');
  }
  const finalSize = fs.statSync(abs).size;
  const lines = fs.readFileSync(abs, 'utf8').split('\n').length;
  return { path: workspaceRelative(abs), bytes: finalSize, lines, created: !existing };
}

export function editWorkspaceFile(input: { path: string; oldText: string; newText: string; replaceAll?: boolean }): {
  path: string;
  replaced: number;
  bytes: number;
} {
  const abs = resolveWorkspacePath(input.path, { allowRoot: false });
  const oldText = String(input.oldText ?? '');
  const newText = String(input.newText ?? '');
  if (!oldText) throw new SandboxError('oldText must not be empty. Use file_write to create or replace a whole file.');
  if (!newText && oldText.length > 20000) throw new SandboxError('Replacement text is too large.');
  const { text } = readTextFile(abs, 1500 * 1024);
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = text.indexOf(oldText, pos);
    if (idx === -1) break;
    count += 1;
    pos = idx + oldText.length;
  }
  if (count === 0) {
    throw new SandboxError(`oldText was not found in ${workspaceRelative(abs)}. Call file_read first and copy the exact text, including spaces and line breaks.`);
  }
  if (count > 1 && !input.replaceAll) {
    throw new SandboxError(`oldText matches ${count} places in ${workspaceRelative(abs)}. Add more surrounding text so it is unique, or set replaceAll=true to replace every match.`);
  }
  const updated = input.replaceAll ? text.split(oldText).join(newText) : `${text.slice(0, text.indexOf(oldText))}${newText}${text.slice(text.indexOf(oldText) + oldText.length)}`;
  if (updated.length > MAX_WRITE_CHARS) {
    throw new SandboxError(`The edited file would be too large (${updated.length} characters). The limit is ${MAX_WRITE_CHARS} characters.`);
  }
  fs.writeFileSync(abs, updated, 'utf8');
  return { path: workspaceRelative(abs), replaced: input.replaceAll ? count : 1, bytes: Buffer.byteLength(updated, 'utf8') };
}

export function makeWorkspaceDir(input: { path: string }): { path: string; created: boolean } {
  const abs = resolveWorkspacePath(input.path, { allowRoot: false });
  const existing = lstatOrNull(abs);
  if (existing?.isFile()) throw new SandboxError(`"${workspaceRelative(abs)}" is a file, not a folder.`);
  const created = !existing;
  fs.mkdirSync(abs, { recursive: true });
  checkNoSymlinkEscape(abs);
  return { path: workspaceRelative(abs), created };
}

export function deleteWorkspacePath(input: { path: string; recursive?: boolean }): { path: string; type: 'file' | 'directory' } {
  const abs = resolveWorkspacePath(input.path, { allowRoot: false });
  if (abs === WORKSPACE_DIR) throw new SandboxError('The workspace root cannot be deleted.');
  const stat = lstatOrNull(abs);
  if (!stat) throw new SandboxError(`Path not found: ${input.path}`);
  if (stat.isDirectory()) {
    if (!input.recursive) {
      const entries = fs.readdirSync(abs);
      if (entries.length > 0) {
        throw new SandboxError(`Folder "${workspaceRelative(abs)}" is not empty. Set recursive=true to delete the folder and everything inside it.`);
      }
    }
    fs.rmSync(abs, { recursive: true, force: false });
    return { path: workspaceRelative(abs), type: 'directory' };
  }
  if (!stat.isFile()) throw new SandboxError('Only regular files and folders can be deleted.');
  fs.unlinkSync(abs);
  return { path: workspaceRelative(abs), type: 'file' };
}

export function moveWorkspacePath(input: { from: string; to: string }): { from: string; to: string; type: 'file' | 'directory' } {
  const fromAbs = resolveWorkspacePath(input.from, { allowRoot: false });
  const toAbs = resolveWorkspacePath(input.to, { allowRoot: false });
  if (fromAbs === WORKSPACE_DIR) throw new SandboxError('The workspace root cannot be moved.');
  const stat = lstatOrNull(fromAbs);
  if (!stat) throw new SandboxError(`Source not found: ${input.from}`);
  if (lstatOrNull(toAbs)) throw new SandboxError(`Destination already exists: ${input.to}`);
  fs.mkdirSync(path.dirname(toAbs), { recursive: true });
  checkNoSymlinkEscape(toAbs);
  fs.renameSync(fromAbs, toAbs);
  return {
    from: workspaceRelative(fromAbs),
    to: workspaceRelative(toAbs),
    type: stat.isDirectory() ? 'directory' : 'file',
  };
}

export interface WorkspaceSearchMatch {
  path: string;
  type: 'filename' | 'content';
  line?: number;
  preview?: string;
}

export function searchWorkspace(input: {
  query: string;
  path?: string;
  maxResults?: number;
  caseSensitive?: boolean;
}): { matches: WorkspaceSearchMatch[]; truncated: boolean; filesScanned: number } {
  const query = String(input.query ?? '').trim();
  if (!query) throw new SandboxError('Search text must not be empty.');
  if (query.length > 200) throw new SandboxError('Search text is too long (200 character limit).');
  const maxResults = Math.min(150, Math.max(1, Math.round(input.maxResults ?? 40)));
  const scopeAbs = resolveWorkspacePath(input.path ?? '', { allowRoot: true });
  const scopeStat = lstatOrNull(scopeAbs);
  if (!scopeStat) throw new SandboxError(`Path not found: ${input.path}`);
  const needle = input.caseSensitive ? query : query.toLowerCase();
  const matches: WorkspaceSearchMatch[] = [];
  let filesScanned = 0;
  let truncated = false;

  const inspectFile = (abs: string): void => {
    if (matches.length >= maxResults) {
      truncated = true;
      return;
    }
    const rel = workspaceRelative(abs);
    const name = path.basename(abs);
    const hayName = input.caseSensitive ? name : name.toLowerCase();
    if (hayName.includes(needle)) {
      matches.push({ path: rel, type: 'filename' });
      if (matches.length >= maxResults) {
        truncated = true;
        return;
      }
    }
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(abs);
    } catch {
      return;
    }
    if (!stat.isFile() || stat.size > 800 * 1024) return;
    let buffer: Buffer;
    try {
      buffer = fs.readFileSync(abs);
    } catch {
      return;
    }
    if (buffer.subarray(0, Math.min(buffer.length, 4096)).includes(0)) return;
    filesScanned += 1;
    const lines = buffer.toString('utf8').replace(/\r\n/g, '\n').split('\n');
    let perFile = 0;
    for (let i = 0; i < lines.length; i++) {
      const hay = input.caseSensitive ? lines[i] : lines[i].toLowerCase();
      if (!hay.includes(needle)) continue;
      const idx = hay.indexOf(needle);
      const start = Math.max(0, idx - 60);
      const snippet = lines[i].slice(start, start + 200).trim();
      matches.push({ path: rel, type: 'content', line: i + 1, preview: snippet });
      perFile += 1;
      if (matches.length >= maxResults) {
        truncated = true;
        return;
      }
      if (perFile >= 3) break;
    }
  };

  const walk = (dir: string): void => {
    if (truncated || matches.length >= maxResults) {
      truncated = true;
      return;
    }
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return;
    }
    names.sort((a, b) => a.localeCompare(b));
    for (const name of names) {
      if (truncated) return;
      const full = path.join(dir, name);
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(full);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        if (SKIP_DIRS.has(name)) continue;
        walk(full);
      } else if (stat.isFile()) {
        inspectFile(full);
      }
    }
  };

  if (scopeStat.isDirectory()) walk(scopeAbs);
  else inspectFile(scopeAbs);
  return { matches, truncated, filesScanned };
}

// ------------------------------------------------------------- Preview links

function previewSignature(payload: string): string {
  return crypto.createHmac('sha256', ACCESS_KEY).update(`fc-preview:${payload}`).digest('base64url');
}

export function createPreviewLink(inputPath: string): { url: string; path: string } {
  const abs = resolveWorkspacePath(inputPath, { allowRoot: false });
  const stat = lstatOrNull(abs);
  if (!stat || !stat.isFile()) throw new SandboxError(`File not found: ${inputPath}`);
  if (!/\.html?$/i.test(abs)) {
    throw new SandboxError('sandbox_preview opens HTML files (.html or .htm). For other files, use file_read or terminal_run.');
  }
  const rel = workspaceRelative(abs);
  const payload = Buffer.from(JSON.stringify({ v: 1, exp: Date.now() + 7 * 24 * 60 * 60 * 1000 })).toString('base64url');
  const token = `${payload}.${previewSignature(payload)}`;
  const encodedPath = rel.split('/').map((part) => encodeURIComponent(part)).join('/');
  return { url: `${sandboxBaseUrl}/preview/${token}/${encodedPath}`, path: rel };
}

export function verifyPreviewToken(token: string): { ok: true } | { ok: false; error: string } {
  const [payload, signature] = String(token || '').split('.');
  if (!payload || !signature) return { ok: false, error: 'Invalid preview link.' };
  const expected = previewSignature(payload);
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { ok: false, error: 'Invalid preview link.' };
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { exp?: number; v?: number };
    if (!data.exp || data.exp < Date.now()) return { ok: false, error: 'This preview link has expired. Create a new one.' };
  } catch {
    return { ok: false, error: 'Invalid preview link.' };
  }
  return { ok: true };
}

// ------------------------------------------------------------------ Terminal

const MAX_TERMINAL_MS = 55_000;
const MIN_TERMINAL_MS = 250;

function terminalShell(): string {
  if (process.platform === 'win32') return process.env.ComSpec || 'cmd.exe';
  try {
    if (fs.existsSync('/bin/bash')) return '/bin/bash';
  } catch {
    // Fall back to /bin/sh.
  }
  return '/bin/sh';
}

function safeTerminalEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH || (process.platform === 'win32' ? '' : '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'),
    HOME: WORKSPACE_DIR,
    USERPROFILE: WORKSPACE_DIR,
    TMPDIR: WORKSPACE_TMP_DIR,
    TMP: WORKSPACE_TMP_DIR,
    TEMP: WORKSPACE_TMP_DIR,
    LANG: process.env.LANG || 'C.UTF-8',
    NO_COLOR: '1',
    FORCE_COLOR: '0',
    TERM: 'dumb',
    CI: '1',
  };
  if (process.platform === 'win32') {
    for (const key of ['SystemRoot', 'SystemDrive', 'ComSpec', 'PATHEXT', 'WINDIR', 'OS']) {
      if (process.env[key]) env[key] = process.env[key];
    }
    if (!env.PATH && process.env.Path) env.PATH = process.env.Path;
  }
  return env;
}

/** Throw a clear error if a shell command tries to reach outside the workspace or touch app secrets. */
export function validateTerminalCommand(command: string): void {
  const text = String(command ?? '').trim();
  if (!text) throw new SandboxError('Enter a command to run.');
  if (text.length > 4000) throw new SandboxError('Command is too long (4,000 character limit).');
  const scan = text.replace(/\/dev\/(?:null|stdout|stderr|tty)\b/g, ' ');
  const checks: { pattern: RegExp; message: string }[] = [
    {
      pattern: /(^|[^.\w])\.\.($|[^.\w])/,
      message: 'Parent-folder paths ("..") are not allowed. Stay inside the coding workspace and pass cwd instead.',
    },
    {
      pattern: /(^|[\s"'=(;|&<>`])~(?=$|[\s/\\"'`);|&<>])/,
      message: 'Home-folder paths ("~") are not allowed in the coding terminal.',
    },
    {
      pattern: /(^|[\s"'=(;|&<>`])\/(?!\/)/,
      message: 'Absolute paths (starting with "/") are not allowed. Use paths relative to the coding workspace.',
    },
    {
      pattern: /(^|[\s"'=(;|&<>`])[A-Za-z]:[\\/]/,
      message: 'Windows drive paths are not allowed. Use relative paths inside the coding workspace.',
    },
    {
      pattern: /(^|[\s"'=(;|&<>`])\\\\/,
      message: 'Network (UNC) paths are not allowed in the coding terminal.',
    },
    {
      pattern: /\b(sudo|su|doas|shutdown|reboot|poweroff|halt|mkfs|fdisk|parted|mount|umount|systemctl|launchctl|useradd|usermod|passwd|visudo|printenv|pstree|pgrep|pkill|killall|kill|ps|top|htop|lsof)\b/,
      message: 'That system or process command is blocked in the coding terminal.',
    },
    {
      pattern: /\b(telnet|nc|ncat|netcat|socat)\b/,
      message: 'Raw network tools are blocked in the coding terminal.',
    },
    {
      pattern: /\.data\b|\bconfig\.json\b|gmail-token|gmail-app-password|access-key|browser-profile|\bCookies\b|\bLogin Data\b|(^|[\s"'=])\.env\b/i,
      message: 'That command references app data or secret files. The coding terminal can only use the coding workspace.',
    },
    {
      pattern: /(?:https?|ftp|wss?):\/\/(?:localhost|127\.|0\.0\.0\.0|10\.|192\.168\.|169\.254\.|\[::1\])/i,
      message: 'Local network URLs are blocked in the coding terminal.',
    },
  ];
  for (const check of checks) {
    if (check.pattern.test(scan)) throw new SandboxError(check.message);
  }
}

function resolveWorkingDir(cwdInput: unknown): string {
  const raw = String(cwdInput ?? '.').trim() || '.';
  const abs = resolveWorkspacePath(raw, { allowRoot: true });
  const stat = lstatOrNull(abs);
  if (!stat) throw new SandboxError(`Working folder not found: ${raw}`);
  if (!stat.isDirectory()) throw new SandboxError(`Working folder is not a folder: ${raw}`);
  return abs;
}

function resolveCdTarget(cwdAbs: string, rawTarget: string): string {
  const target = rawTarget.trim().replace(/^(['"])(.*)\1$/, '$2');
  if (/^[A-Za-z]:/.test(target) || target.startsWith('/') || target.startsWith('~')) {
    throw new SandboxError('Use a folder inside the coding workspace (for example: cd site).');
  }
  const next = path.resolve(cwdAbs, target || '.');
  assertInsideWorkspace(next);
  checkNoSymlinkEscape(next);
  const stat = lstatOrNull(next);
  if (!stat) throw new SandboxError(`Folder not found: ${target}`);
  if (!stat.isDirectory()) throw new SandboxError(`Not a folder: ${target}`);
  return next;
}

function clipOutput(text: string, max = MAX_OUTPUT_CHARS): { text: string; clipped: boolean } {
  if (text.length <= max) return { text, clipped: false };
  return { text: `${text.slice(0, max)}\n[output shortened]`, clipped: true };
}

export function runTerminalCommand(input: {
  command: string;
  cwd?: string;
  timeoutMs?: number;
}): Promise<TerminalResult> {
  return new Promise((resolve) => {
    const command = String(input.command ?? '');
    let cwdAbs: string;
    try {
      cwdAbs = resolveWorkingDir(input.cwd);
    } catch (err) {
      resolve({
        ok: false,
        exitCode: null,
        signal: null,
        stdout: '',
        stderr: err instanceof Error ? err.message : String(err),
        timedOut: false,
        durationMs: 0,
        cwd: String(input.cwd ?? '.'),
      });
      return;
    }

    // Let "cd <folder>" change the working folder for the next command without spawning a shell.
    const cdMatch = command.trim().match(/^cd(?:\s+(.+))?$/);
    if (cdMatch && !/[;&|`$<>]/.test(cdMatch[1] || '')) {
      try {
        const nextAbs = resolveCdTarget(cwdAbs, cdMatch[1] || '');
        resolve({
          ok: true,
          exitCode: 0,
          signal: null,
          stdout: '',
          stderr: '',
          timedOut: false,
          durationMs: 0,
          cwd: workspaceRelative(nextAbs),
          changedCwd: true,
        });
      } catch (err) {
        resolve({
          ok: false,
          exitCode: 1,
          signal: null,
          stdout: '',
          stderr: err instanceof Error ? err.message : String(err),
          timedOut: false,
          durationMs: 0,
          cwd: workspaceRelative(cwdAbs),
        });
      }
      return;
    }

    try {
      validateTerminalCommand(command);
    } catch (err) {
      resolve({
        ok: false,
        exitCode: 1,
        signal: null,
        stdout: '',
        stderr: err instanceof Error ? err.message : String(err),
        timedOut: false,
        durationMs: 0,
        cwd: workspaceRelative(cwdAbs),
      });
      return;
    }

    const requestedTimeout = Number(input.timeoutMs);
    const timeoutMs = Number.isFinite(requestedTimeout)
      ? Math.min(MAX_TERMINAL_MS, Math.max(MIN_TERMINAL_MS, Math.round(requestedTimeout)))
      : 15_000;
    fs.mkdirSync(WORKSPACE_TMP_DIR, { recursive: true });
    const startedAt = Date.now();
    let stdout = '';
    let stderr = '';
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;
    let settled = false;
    let timeoutTimer: NodeJS.Timeout | null = null;
    let killTimer: NodeJS.Timeout | null = null;
    let hardStopTimer: NodeJS.Timeout | null = null;

    const finish = (code: number | null, signal: NodeJS.Signals | string | null): void => {
      if (settled) return;
      settled = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      if (hardStopTimer) clearTimeout(hardStopTimer);
      const out = clipOutput(stdout);
      const err = clipOutput(stderr);
      if (timedOut && !err.text) err.text = `Command stopped after ${timeoutMs} ms because it ran too long.`;
      resolve({
        ok: !timedOut && code === 0,
        exitCode: code,
        signal: signal ? String(signal) : null,
        stdout: out.text,
        stderr: err.text,
        timedOut,
        durationMs: Date.now() - startedAt,
        cwd: workspaceRelative(cwdAbs),
        truncated: out.clipped || err.clipped || stdoutTruncated || stderrTruncated,
      });
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, {
        cwd: cwdAbs,
        shell: terminalShell(),
        env: safeTerminalEnv(),
        detached: process.platform !== 'win32',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({
        ok: false,
        exitCode: null,
        signal: null,
        stdout: '',
        stderr: err instanceof Error ? err.message : String(err),
        timedOut: false,
        durationMs: Date.now() - startedAt,
        cwd: workspaceRelative(cwdAbs),
      });
      return;
    }

    const killTree = (): void => {
      const pid = child.pid;
      if (!pid) return;
      if (process.platform === 'win32') {
        try {
          spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        } catch {
          // Ignore.
        }
        return;
      }
      try {
        process.kill(-pid, 'SIGTERM');
      } catch {
        try {
          child.kill('SIGTERM');
        } catch {
          // Ignore.
        }
      }
      killTimer = setTimeout(() => {
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {
          try {
            child.kill('SIGKILL');
          } catch {
            // Ignore.
          }
        }
      }, 1000);
      killTimer.unref?.();
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length >= MAX_CAPTURE_CHARS) {
        stdoutTruncated = true;
        return;
      }
      stdout += chunk.toString('utf8');
      if (stdout.length > MAX_CAPTURE_CHARS) {
        stdout = stdout.slice(0, MAX_CAPTURE_CHARS);
        stdoutTruncated = true;
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length >= MAX_CAPTURE_CHARS) {
        stderrTruncated = true;
        return;
      }
      stderr += chunk.toString('utf8');
      if (stderr.length > MAX_CAPTURE_CHARS) {
        stderr = stderr.slice(0, MAX_CAPTURE_CHARS);
        stderrTruncated = true;
      }
    });
    child.on('error', (err) => {
      stderr += `${stderr ? '\n' : ''}${err.message}`;
      finish(null, null);
    });
    child.on('close', (code, signal) => finish(code, signal));

    timeoutTimer = setTimeout(() => {
      timedOut = true;
      killTree();
      hardStopTimer = setTimeout(() => finish(null, 'SIGKILL'), 3500);
      hardStopTimer.unref?.();
    }, timeoutMs);
  });
}

/** Human-readable command output for tools and the UI. */
export function formatTerminalResult(result: TerminalResult, command: string, cwdBefore: string): string {
  if (result.changedCwd) {
    return `Working folder changed to ${result.cwd === '.' ? 'workspace root' : result.cwd}. Pass cwd: "${result.cwd}" with the next command.`;
  }
  const parts: string[] = [];
  parts.push(`$ ${command}`);
  parts.push(`Folder: ${cwdBefore === '.' ? 'workspace root' : cwdBefore}`);
  if (result.stdout.trim()) parts.push(result.stdout.replace(/\s+$/, ''));
  if (result.stderr.trim()) parts.push(`${result.stdout.trim() ? '--- stderr ---\n' : ''}${result.stderr.replace(/\s+$/, '')}`);
  if (!result.stdout.trim() && !result.stderr.trim()) parts.push('(no output)');
  parts.push(
    result.timedOut
      ? `[Timed out after ${result.durationMs} ms; the process was stopped.]`
      : `[Exit code ${result.exitCode === null ? 'none' : result.exitCode} in ${result.durationMs} ms${result.truncated ? '; output shortened' : ''}]`,
  );
  return parts.join('\n');
}
