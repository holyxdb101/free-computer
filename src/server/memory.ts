import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { MEMORY_DIR } from './config';

/**
 * Built-in long-term memory. Small notes are kept in `.data/memory/memories.json`
 * (included in the cloud backup), added to every new chat, and managed with the
 * memory_save / memory_search / memory_list / memory_delete tools.
 */

export interface MemoryItem {
  id: string;
  text: string;
  tags: string[];
  createdAt: string;
  updatedAt: string;
}

const MEMORY_FILE = path.join(MEMORY_DIR, 'memories.json');
const MAX_ITEMS = 500;
const MAX_TEXT_CHARS = 8000;
const MAX_TAGS = 8;

function cleanText(value: unknown): string {
  return String(value ?? '')
    .replace(/\r\n/g, '\n')
    .trim()
    .slice(0, MAX_TEXT_CHARS);
}

function cleanTags(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const raw of value) {
    const tag = String(raw ?? '')
      .toLowerCase()
      .replace(/[^a-z0-9 _-]/g, '')
      .replace(/\s+/g, '-')
      .slice(0, 30);
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    tags.push(tag);
    if (tags.length >= MAX_TAGS) break;
  }
  return tags;
}

function load(): MemoryItem[] {
  try {
    if (!fs.existsSync(MEMORY_FILE)) return [];
    const parsed = JSON.parse(fs.readFileSync(MEMORY_FILE, 'utf8'));
    if (!Array.isArray(parsed)) return [];
    const items: MemoryItem[] = [];
    for (const raw of parsed) {
      if (!raw || typeof raw !== 'object') continue;
      const text = cleanText((raw as any).text);
      if (!text) continue;
      items.push({
        id: String((raw as any).id || `mem_${crypto.randomBytes(4).toString('hex')}`),
        text,
        tags: cleanTags((raw as any).tags),
        createdAt: typeof (raw as any).createdAt === 'string' ? (raw as any).createdAt : new Date().toISOString(),
        updatedAt: typeof (raw as any).updatedAt === 'string' ? (raw as any).updatedAt : new Date().toISOString(),
      });
    }
    return items;
  } catch {
    return [];
  }
}

function persist(items: MemoryItem[]): void {
  fs.mkdirSync(MEMORY_DIR, { recursive: true, mode: 0o700 });
  const tmp = `${MEMORY_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(items, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, MEMORY_FILE);
}

function sortNewest(items: MemoryItem[]): MemoryItem[] {
  return [...items].sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
}

export function listMemories(limit?: number): MemoryItem[] {
  const items = sortNewest(load());
  return typeof limit === 'number' && limit > 0 ? items.slice(0, limit) : items;
}

export function memoryCount(): number {
  return load().length;
}

export function saveMemory(input: { text: string; tags?: string[]; id?: string }): {
  item: MemoryItem;
  created: boolean;
  duplicate: boolean;
} {
  const text = cleanText(input.text);
  if (!text) throw new Error('Memory text is empty.');
  const tags = cleanTags(input.tags);
  const items = load();
  const nowIso = new Date().toISOString();
  const wantedId = typeof input.id === 'string' ? input.id.trim() : '';

  // Update an existing note by id.
  if (wantedId) {
    const existing = items.find((item) => item.id === wantedId);
    if (existing) {
      existing.text = text;
      if (tags.length) existing.tags = tags;
      existing.updatedAt = nowIso;
      persist(items);
      return { item: existing, created: false, duplicate: false };
    }
  }

  // Do not store the same note twice.
  const same = items.find((item) => item.text.toLowerCase() === text.toLowerCase());
  if (same) {
    if (tags.length) {
      same.tags = cleanTags([...same.tags, ...tags]);
      same.updatedAt = nowIso;
      persist(items);
      return { item: same, created: false, duplicate: true };
    }
    return { item: same, created: false, duplicate: true };
  }

  const item: MemoryItem = {
    id: wantedId && /^[a-zA-Z0-9_-]{3,40}$/.test(wantedId) ? wantedId : `mem_${crypto.randomBytes(4).toString('hex')}`,
    text,
    tags,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  items.push(item);
  // Keep the store bounded: drop the least recently updated notes.
  if (items.length > MAX_ITEMS) {
    items.sort((a, b) => (a.updatedAt < b.updatedAt ? -1 : a.updatedAt > b.updatedAt ? 1 : 0));
    items.splice(0, items.length - MAX_ITEMS);
  }
  persist(items);
  return { item, created: true, duplicate: false };
}

export function deleteMemory(id: string): boolean {
  const wanted = String(id ?? '').trim();
  if (!wanted) return false;
  const items = load();
  const next = items.filter((item) => item.id !== wanted);
  if (next.length === items.length) return false;
  persist(next);
  return true;
}

const STOP_WORDS = new Set(['the', 'and', 'for', 'that', 'with', 'this', 'from', 'have', 'about', 'what', 'your', 'you', 'are', 'was', 'were', 'how', 'who', 'when', 'where', 'which']);

function terms(query: string): string[] {
  return Array.from(
    new Set(
      query
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((word) => word.length >= 2 && !STOP_WORDS.has(word)),
    ),
  );
}

/** Keyword search over memory text and tags. Falls back to recent notes when the query has no useful words. */
export function searchMemories(query: string, limit = 8): MemoryItem[] {
  const max = Math.min(50, Math.max(1, Math.round(Number(limit) || 8)));
  const words = terms(String(query ?? ''));
  const items = load();
  if (!words.length) return sortNewest(items).slice(0, max);
  const scored: { item: MemoryItem; score: number }[] = [];
  for (const item of items) {
    const text = item.text.toLowerCase();
    const tags = item.tags.join(' ');
    let score = 0;
    for (const word of words) {
      if (text.includes(word)) score += 3;
      if (tags.includes(word)) score += 2;
    }
    if (score > 0) scored.push({ item, score });
  }
  scored.sort((a, b) => b.score - a.score || (a.item.updatedAt < b.item.updatedAt ? 1 : -1));
  return scored.slice(0, max).map((entry) => entry.item);
}

/** Text block added to the agent's system prompt so it remembers saved notes in every chat. */
export function memoryPromptBlock(): string {
  const items = listMemories();
  const lines: string[] = [];
  lines.push('LONG-TERM MEMORY');
  lines.push(
    'You have a long-term memory that survives across sessions. Use memory_save to store durable facts the user shares (their name, preferences, ongoing projects, decisions, important results) as short clear notes. Use memory_search or memory_list to recall older notes when the user refers to earlier sessions or asks what you remember. Use memory_delete only when the user asks to forget something. Do not store passwords, API keys, or other secrets.',
  );
  if (!items.length) {
    lines.push('Saved memories: none yet.');
    return lines.join('\n');
  }
  lines.push(`Saved memories (${items.length}):`);
  let budget = 5000;
  for (const item of items.slice(0, 30)) {
    const date = item.updatedAt.slice(0, 10);
    const tags = item.tags.length ? ` [${item.tags.join(', ')}]` : '';
    let text = item.text.replace(/\s+/g, ' ').trim();
    if (text.length > 280) text = `${text.slice(0, 277)}...`;
    const line = `- (${date})${tags} ${text}`;
    if (line.length > budget) break;
    lines.push(line);
    budget -= line.length;
  }
  return lines.join('\n');
}
