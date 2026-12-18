import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  ACCESS_KEY,
  DATA_DIR,
  MEMORY_DIR,
  OUTPUTS_DIR,
  UPLOADS_DIR,
  WORKSPACE_DIR,
  reloadConfig,
} from './config';

/**
 * Cloud backup for the things that must survive a restart, a redeploy, or a
 * cold start of a free host: AI + Gmail settings, Gmail tokens, the coding
 * workspace, uploads, and generated outputs.
 *
 * Snapshots are stored in the site's Cloudflare R2 bucket through the Freebuff
 * Sites Worker (`SYNC_URL/sync`). The Worker checks the same access key, so no
 * extra secret or account is needed. SYNC_URL turns the feature on; when it is
 * not set the app works exactly as before with local-only .data storage.
 */

const SYNC_URL = (process.env.SYNC_URL || '').trim().replace(/\/+$/, '');
// Set on multi-instance deployments: each Render backend has its own id (for example
// "fc2"). The Worker stores which backend is active (the single writer); the others
// stay warm standbys and do not push, so two instances never overwrite each other.
const BACKEND_ID = (process.env.BACKEND_ID || '').trim();
const SYNC_INTERVAL_MS = 12_000;
const MAX_FILE_BYTES = 3 * 1024 * 1024;
const MAX_TOTAL_BYTES = 12 * 1024 * 1024;
const MAX_FILES = 400;
const SINGLE_FILES = ['config.json', 'gmail-token.json', 'gmail-app-password.json'];
const TREE_ROOTS: { dir: string; prefix: string }[] = [
  { dir: WORKSPACE_DIR, prefix: 'workspace' },
  { dir: UPLOADS_DIR, prefix: 'uploads' },
  { dir: OUTPUTS_DIR, prefix: 'outputs' },
  { dir: MEMORY_DIR, prefix: 'memory' },
];
const SKIP_DIRS = new Set(['node_modules', '.git', '.tmp', '.cache']);

interface SnapshotFile {
  data: string;
  mtimeMs: number;
  size: number;
}

interface SnapshotPayload {
  version: 1;
  savedAt: string;
  files: Record<string, SnapshotFile>;
}

export type SyncRole = 'solo' | 'leader' | 'standby';

interface SyncState {
  enabled: boolean;
  url: string;
  backendId: string;
  role: SyncRole;
  restoredAt: string | null;
  restoredFiles: number;
  lastSavedAt: string | null;
  lastAttemptAt: string | null;
  lastError: string | null;
  files: number;
  bytes: number;
  lastHash: string;
}

const state: SyncState = {
  enabled: Boolean(SYNC_URL),
  url: SYNC_URL,
  backendId: BACKEND_ID,
  role: BACKEND_ID ? 'standby' : 'solo',
  restoredAt: null,
  restoredFiles: 0,
  lastSavedAt: null,
  lastAttemptAt: null,
  lastError: null,
  files: 0,
  bytes: 0,
  lastHash: '',
};

let busy = false;
let timer: NodeJS.Timeout | null = null;
let isLeader = !BACKEND_ID;

function safeRelative(rel: string): string | null {
  const normalized = path.posix.normalize(rel.replace(/\\/g, '/'));
  if (!normalized || normalized.startsWith('/') || normalized.startsWith('..') || normalized.includes('\0')) return null;
  const allowed =
    SINGLE_FILES.includes(normalized) ||
    normalized.startsWith('workspace/') ||
    normalized.startsWith('uploads/') ||
    normalized.startsWith('outputs/') ||
    normalized.startsWith('memory/');
  return allowed ? normalized : null;
}

function absFor(rel: string): string {
  return path.join(DATA_DIR, ...rel.split('/'));
}

function collectFiles(): { files: Record<string, SnapshotFile>; bytes: number; truncated: boolean } {
  const files: Record<string, SnapshotFile> = {};
  let count = 0;
  let bytes = 0;
  let truncated = false;

  const addFile = (rel: string, abs: string, mtimeMs: number, size: number): void => {
    if (count >= MAX_FILES || size > MAX_FILE_BYTES || bytes + size > MAX_TOTAL_BYTES) {
      truncated = true;
      return;
    }
    try {
      const buffer = fs.readFileSync(abs);
      files[rel] = { data: buffer.toString('base64'), mtimeMs: Math.round(mtimeMs), size: buffer.length };
      count += 1;
      bytes += buffer.length;
    } catch {
      // File vanished or cannot be read; skip it.
    }
  };

  for (const name of SINGLE_FILES) {
    const abs = path.join(DATA_DIR, name);
    try {
      const stat = fs.lstatSync(abs);
      if (stat.isFile()) addFile(name, abs, stat.mtimeMs, stat.size);
    } catch {
      // Not present.
    }
  }

  const walk = (dir: string, prefix: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const abs = path.join(dir, entry.name);
      const rel = `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(abs, rel);
      } else if (entry.isFile()) {
        try {
          const stat = fs.lstatSync(abs);
          addFile(rel, abs, stat.mtimeMs, stat.size);
        } catch {
          // Skip unreadable entries.
        }
      }
    }
  };

  for (const root of TREE_ROOTS) walk(root.dir, root.prefix);
  return { files, bytes, truncated };
}

function hashFiles(files: Record<string, SnapshotFile>): string {
  const hash = crypto.createHash('sha256');
  for (const rel of Object.keys(files).sort()) {
    const entry = files[rel];
    hash.update(rel);
    hash.update('\0');
    hash.update(entry.data);
    hash.update('\0');
  }
  return hash.digest('hex');
}

function authHeaders(): Record<string, string> {
  return { Authorization: `Bearer ${ACCESS_KEY}`, 'Content-Type': 'application/json' };
}

async function restoreFromCloud(): Promise<void> {
  if (!SYNC_URL) return;
  try {
    // Cache-buster: a CDN or proxy must never answer with a stale page instead of the snapshot.
    const res = await fetch(`${SYNC_URL}/sync?t=${Date.now()}`, {
      headers: { Authorization: `Bearer ${ACCESS_KEY}`, 'Cache-Control': 'no-cache' },
      signal: AbortSignal.timeout(30_000),
    });
    if (res.status === 404) return;
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const payload = (await res.json()) as Partial<SnapshotPayload>;
    const files = payload && typeof payload.files === 'object' && payload.files ? payload.files : {};
    let restored = 0;
    let updated = 0;
    let configTouched = false;
    for (const [rawRel, entry] of Object.entries(files)) {
      const rel = safeRelative(rawRel);
      if (!rel || !entry || typeof entry.data !== 'string') continue;
      const abs = absFor(rel);
      const cloudMtime = Number(entry.mtimeMs) || 0;
      let local: fs.Stats | null = null;
      try {
        local = fs.lstatSync(abs);
      } catch {
        local = null;
      }
      if (local && !local.isFile()) continue;
      // A cloud file wins when the local copy is missing or older. A standby
      // backend taking over has an old config.json; the newer cloud copy (with the
      // latest API keys and tokens) must replace it, or those settings are lost.
      if (local && !(cloudMtime > Math.round(local.mtimeMs) + 500)) continue;
      const buffer = Buffer.from(entry.data, 'base64');
      if (!buffer.length && !SINGLE_FILES.includes(rel)) continue;
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, buffer, { mode: 0o600 });
      if (cloudMtime > 0) {
        try {
          const when = new Date(cloudMtime);
          fs.utimesSync(abs, when, when);
        } catch {
          // Keep the fresh mtime if setting it fails.
        }
      }
      if (local) updated += 1;
      else restored += 1;
      if (SINGLE_FILES.includes(rel)) configTouched = true;
    }
    if (configTouched) reloadConfig();
    state.restoredAt = new Date().toISOString();
    state.restoredFiles = restored + updated;
    if (restored + updated > 0) {
      console.log(`[cloud-sync] Restored ${restored} new and updated ${updated} changed file(s) from cloud backup.`);
    }
  } catch (err) {
    state.lastError = `restore failed: ${err instanceof Error ? err.message : String(err)}`;
    console.warn(`[cloud-sync] Could not restore the cloud backup: ${state.lastError}`);
  }
}

async function fetchLeaderId(): Promise<string | null> {
  try {
    const res = await fetch(`${SYNC_URL}/sync/leader?t=${Date.now()}`, {
      headers: { Authorization: `Bearer ${ACCESS_KEY}`, 'Cache-Control': 'no-cache' },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { leader?: unknown };
    return typeof data.leader === 'string' && data.leader ? data.leader : null;
  } catch {
    return null;
  }
}

async function pushSnapshot(): Promise<boolean> {
  if (!SYNC_URL || busy) return false;
  busy = true;
  try {
    if (BACKEND_ID) {
      // Only the active backend writes the cloud snapshot. Standbys stay warm and wait.
      const leader = await fetchLeaderId();
      if (leader !== BACKEND_ID) {
        isLeader = false;
        state.role = 'standby';
        return true;
      }
      if (!isLeader) {
        isLeader = true;
        state.role = 'leader';
        // This standby just became active: merge the newest cloud snapshot first.
        await restoreFromCloud();
      }
    }
    const { files, bytes } = collectFiles();
    state.files = Object.keys(files).length;
    state.bytes = bytes;
    const hash = hashFiles(files);
    if (hash === state.lastHash) return true;
    state.lastAttemptAt = new Date().toISOString();
    const payload: SnapshotPayload = { version: 1, savedAt: new Date().toISOString(), files };
    const res = await fetch(`${SYNC_URL}/sync`, {
      method: 'PUT',
      headers: authHeaders(),
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(45_000),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status}${text ? `: ${text.slice(0, 160)}` : ''}`);
    }
    state.lastHash = hash;
    state.lastSavedAt = new Date().toISOString();
    state.lastError = null;
    return true;
  } catch (err) {
    state.lastError = err instanceof Error ? err.message : String(err);
    return false;
  } finally {
    busy = false;
  }
}

/** Start the restore-on-boot and periodic save loop. Called once at server start. */
export function startCloudSync(): void {
  if (!SYNC_URL) {
    console.log('[cloud-sync] Cloud backup is off (set SYNC_URL to the published Freebuff Sites address to turn it on).');
    return;
  }
  console.log(`[cloud-sync] Cloud backup is on: ${SYNC_URL}`);
  void (async () => {
    await restoreFromCloud();
    await pushSnapshot();
    if (timer) clearInterval(timer);
    timer = setInterval(() => void pushSnapshot(), SYNC_INTERVAL_MS);
    timer.unref?.();
  })();
}

/** Push immediately if anything changed. Used by the API and on shutdown. */
export async function flushCloudSync(): Promise<boolean> {
  // If a periodic push is already in flight, wait for it to finish first so a manual
  // "Save now" never reports a false error.
  const deadline = Date.now() + 50_000;
  while (busy && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
  if (busy) return false;
  return pushSnapshot();
}

export function getCloudSyncStatus(): {
  enabled: boolean;
  url: string;
  backendId: string;
  role: SyncRole;
  restoredAt: string | null;
  restoredFiles: number;
  lastSavedAt: string | null;
  lastAttemptAt: string | null;
  lastError: string | null;
  files: number;
  bytes: number;
} {
  return {
    enabled: state.enabled,
    url: state.url,
    backendId: state.backendId,
    role: state.role,
    restoredAt: state.restoredAt,
    restoredFiles: state.restoredFiles,
    lastSavedAt: state.lastSavedAt,
    lastAttemptAt: state.lastAttemptAt,
    lastError: state.lastError,
    files: state.files,
    bytes: state.bytes,
  };
}

export function cloudSyncSummary(): string {
  if (!state.enabled) return 'Cloud backup: off';
  if (state.role === 'leader') return `${baseCloudSummary()} · active backend (${state.backendId})`;
  if (state.role === 'standby') return `Cloud backup: stand-by backend (${state.backendId}) — the active backend saves changes`;
  return baseCloudSummary();
}

function baseCloudSummary(): string {
  if (!state.enabled) return 'Cloud backup: off';
  if (state.lastError && !state.lastSavedAt) return `Cloud backup: not working (${state.lastError.slice(0, 120)})`;
  if (state.lastSavedAt) {
    const when = new Date(state.lastSavedAt).toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
    return `Cloud backup: saved ${when} (${state.files} file${state.files === 1 ? '' : 's'}, ${Math.round(state.bytes / 1024)} KB)${state.lastError ? ` · last retry error: ${state.lastError.slice(0, 100)}` : ''}`;
  }
  return 'Cloud backup: waiting for the first save';
}
