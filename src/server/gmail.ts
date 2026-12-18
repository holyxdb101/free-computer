import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  DOWNLOADS_DIR,
  OUTPUTS_DIR,
  UPLOADS_DIR,
  WORKSPACE_DIR,
  GMAIL_TOKEN_PATH,
  ROOT_DIR,
  getGmailCredentials,
  relativeToRoot,
} from './config';
import { GmailImapService } from './gmail-imap';

export class GmailError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GmailError';
  }
}

export const GMAIL_SCOPES = ['https://www.googleapis.com/auth/gmail.modify'];

// googleapis is a large package (about 80 MB of heap). Load it only when Gmail
// sign-in or a Gmail action really runs, so it does not sit in memory all the time.
type GoogleApis = typeof import('googleapis');
let googleApisPromise: Promise<GoogleApis> | null = null;
function loadGoogleApis(): Promise<GoogleApis> {
  if (!googleApisPromise) googleApisPromise = import('googleapis');
  return googleApisPromise;
}

interface StoredTokens {
  access_token?: string | null;
  refresh_token?: string | null;
  scope?: string;
  token_type?: string | null;
  expiry_date?: number | null;
  id_token?: string | null;
}

export interface OutgoingAttachment {
  filename: string;
  mimeType: string;
  content: Buffer;
}

export interface OutgoingEmail {
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  body: string;
  inReplyTo?: string;
  references?: string;
  messageId?: string;
  attachments?: OutgoingAttachment[];
}

export interface ParsedMessage {
  id: string;
  threadId: string;
  labelIds: string[];
  from: string;
  to: string;
  cc: string;
  subject: string;
  date: string;
  snippet: string;
  body: string;
  attachments: { filename: string; mimeType: string; size: number; attachmentId: string }[];
  messageId: string;
  references: string;
  replyTo: string;
}

const MAX_ATTACHMENT_TOTAL = 20 * 1024 * 1024;

export function sanitizeHeaderValue(value: string): string {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').trim();
}

export function encodeMimeHeader(value: string): string {
  const clean = sanitizeHeaderValue(value);
  if (/^[\x20-\x7E]*$/.test(clean)) return clean;
  return `=?UTF-8?B?${Buffer.from(clean, 'utf8').toString('base64')}?=`;
}

function wrapBase64(buffer: Buffer | string): string {
  const encoded = Buffer.isBuffer(buffer) ? buffer.toString('base64') : Buffer.from(buffer, 'utf8').toString('base64');
  return (encoded.match(/.{1,76}/g) || []).join('\r\n');
}

function encodeAttachmentFilename(name: string): string {
  const clean = sanitizeHeaderValue(name).replace(/["\\]/g, '_');
  if (/^[\x20-\x7E]*$/.test(clean)) return `filename="${clean}"`;
  const ascii = clean.replace(/[^\x20-\x7E]/g, '_');
  return `filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(clean)}`;
}

export function buildRawEmail(email: OutgoingEmail): string {
  const boundary = `----freecomputer_${crypto.randomBytes(12).toString('hex')}`;
  const headers: string[] = [];
  headers.push(`To: ${email.to.join(', ')}`);
  if (email.cc?.length) headers.push(`Cc: ${email.cc.join(', ')}`);
  if (email.bcc?.length) headers.push(`Bcc: ${email.bcc.join(', ')}`);
  headers.push(`Subject: ${encodeMimeHeader(email.subject || '(no subject)')}`);
  headers.push('MIME-Version: 1.0');
  if (email.messageId) headers.push(`Message-ID: ${sanitizeHeaderValue(email.messageId)}`);
  if (email.inReplyTo) headers.push(`In-Reply-To: ${sanitizeHeaderValue(email.inReplyTo)}`);
  if (email.references) headers.push(`References: ${sanitizeHeaderValue(email.references)}`);

  const attachments = email.attachments ?? [];
  const body = String(email.body ?? '');
  if (attachments.length === 0) {
    headers.push('Content-Type: text/plain; charset="UTF-8"');
    headers.push('Content-Transfer-Encoding: base64');
    return `${headers.join('\r\n')}\r\n\r\n${wrapBase64(body)}\r\n`;
  }

  headers.push(`Content-Type: multipart/mixed; boundary="${boundary}"`);
  const parts: string[] = [];
  parts.push(
    `--${boundary}\r\nContent-Type: text/plain; charset="UTF-8"\r\nContent-Transfer-Encoding: base64\r\n\r\n${wrapBase64(body)}\r\n`,
  );
  for (const attachment of attachments) {
    const mime = sanitizeHeaderValue(attachment.mimeType || 'application/octet-stream');
    parts.push(
      `--${boundary}\r\nContent-Type: ${mime}; ${encodeAttachmentFilename(attachment.filename)}\r\nContent-Transfer-Encoding: base64\r\nContent-Disposition: attachment; ${encodeAttachmentFilename(attachment.filename)}\r\n\r\n${wrapBase64(attachment.content)}\r\n`,
    );
  }
  parts.push(`--${boundary}--\r\n`);
  return `${headers.join('\r\n')}\r\n\r\n${parts.join('')}`;
}

export function rawEmailToBase64Url(email: OutgoingEmail): string {
  return Buffer.from(buildRawEmail(email), 'utf8').toString('base64url');
}

function normalizeSingleAddress(part: string, field: string): string {
  const clean = sanitizeHeaderValue(part).trim();
  const angle = clean.match(/^(.*?)\s*<([^<>]+)>\s*$/);
  let display = '';
  let address = clean;
  if (angle) {
    display = angle[1].replace(/^"|"$/g, '').replace(/"/g, '').trim();
    address = angle[2].trim();
  }
  if (!/^[^\s@<>(),;:]+@[^\s@<>(),;:]+\.[^\s@<>(),;:]+$/.test(address)) {
    throw new GmailError(`Invalid ${field} email address: "${clean}". Use a plain address such as name@example.com.`);
  }
  return display ? `"${display}" <${address}>` : address;
}

export function parseAddressList(input: string | string[] | undefined, field: string): string[] {
  if (input === undefined || input === null) return [];
  const rawList = Array.isArray(input) ? input : [input];
  const parts: string[] = [];
  for (const raw of rawList) {
    const text = sanitizeHeaderValue(String(raw));
    // Split on commas or semicolons that are not inside quotes.
    let current = '';
    let quoted = false;
    for (const ch of text) {
      if (ch === '"') quoted = !quoted;
      if ((ch === ',' || ch === ';') && !quoted) {
        if (current.trim()) parts.push(current.trim());
        current = '';
      } else {
        current += ch;
      }
    }
    if (current.trim()) parts.push(current.trim());
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of parts) {
    const normalized = normalizeSingleAddress(part, field);
    const email = extractEmail(normalized);
    if (seen.has(email)) continue;
    seen.add(email);
    out.push(normalized);
  }
  return out;
}

export function extractEmail(value: string): string {
  const angle = value.match(/<([^<>]+)>/);
  const raw = (angle ? angle[1] : value).trim().toLowerCase();
  const matches = raw.match(/[^\s<>@",;:]+@[^\s<>@",;:]+\.[^\s<>@",;:]+/g);
  return matches?.[0]?.toLowerCase() ?? raw;
}

function extractAllEmails(headerValue: string | undefined): string[] {
  if (!headerValue) return [];
  const matches = headerValue.match(/[^\s<>@",;:]+@[^\s<>@",;:]+\.[^\s<>@",;:]+/g) || [];
  return [...new Set(matches.map((m) => m.replace(/^[<(]+|[>).,;:]+$/g, '').toLowerCase()))];
}

function decodeBase64Url(data: string): string {
  try {
    const normalized = data.replace(/-/g, '+').replace(/_/g, '/');
    return Buffer.from(normalized, 'base64').toString('utf8');
  } catch {
    return '';
  }
}

export function stripHtml(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<head[\s\S]*?<\/head>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h[1-6]|blockquote)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '- ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

type GmailPart = {
  mimeType?: string | null;
  filename?: string | null;
  headers?: { name?: string | null; value?: string | null }[] | null;
  body?: { attachmentId?: string | null; size?: number | null; data?: string | null } | null;
  parts?: GmailPart[] | null;
};

function headerMap(headers: { name?: string | null; value?: string | null }[] | null | undefined): Record<string, string> {
  const map: Record<string, string> = {};
  for (const h of headers ?? []) {
    if (!h.name) continue;
    const key = h.name.toLowerCase();
    const value = h.value ?? '';
    map[key] = map[key] ? `${map[key]}, ${value}` : value;
  }
  return map;
}

function collectParts(part: GmailPart | undefined | null, bodies: { plain: string[]; html: string[] }, attachments: ParsedMessage['attachments']): void {
  if (!part) return;
  const mime = (part.mimeType || '').toLowerCase();
  const data = part.body?.data;
  if (data) {
    if (mime === 'text/plain') bodies.plain.push(decodeBase64Url(data));
    else if (mime === 'text/html') bodies.html.push(decodeBase64Url(data));
  }
  if (part.filename && part.body?.attachmentId) {
    attachments.push({
      filename: part.filename,
      mimeType: part.mimeType || 'application/octet-stream',
      size: part.body.size || 0,
      attachmentId: part.body.attachmentId,
    });
  }
  for (const child of part.parts ?? []) collectParts(child, bodies, attachments);
}

export function parseGmailMessage(message: any): ParsedMessage {
  const payload = (message.payload ?? {}) as GmailPart;
  const headers = headerMap(payload.headers);
  const bodies = { plain: [] as string[], html: [] as string[] };
  const attachments: ParsedMessage['attachments'] = [];
  collectParts(payload, bodies, attachments);
  let body = bodies.plain.join('\n').trim();
  if (!body && bodies.html.length) body = stripHtml(bodies.html.join('\n'));
  if (!body && message.raw) {
    // Fallback for unusual single-part payloads.
    const raw = decodeBase64Url(String(message.raw));
    const split = raw.indexOf('\r\n\r\n');
    body = split >= 0 ? raw.slice(split + 4).trim() : raw.trim();
  }
  return {
    id: String(message.id || ''),
    threadId: String(message.threadId || ''),
    labelIds: Array.isArray(message.labelIds) ? message.labelIds : [],
    from: headers.from || '',
    to: headers.to || '',
    cc: headers.cc || '',
    subject: headers.subject || '(no subject)',
    date: headers.date || '',
    snippet: String(message.snippet || ''),
    body: body.replace(/\r\n/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim(),
    attachments,
    messageId: headers['message-id'] || '',
    references: headers.references || '',
    replyTo: headers['reply-to'] || '',
  };
}

function metaSummary(message: any): {
  id: string;
  threadId: string;
  from: string;
  to: string;
  subject: string;
  date: string;
  snippet: string;
  unread: boolean;
  labels: string[];
} {
  const headers = headerMap(message.payload?.headers);
  const labels: string[] = Array.isArray(message.labelIds) ? message.labelIds : [];
  return {
    id: String(message.id || ''),
    threadId: String(message.threadId || ''),
    from: headers.from || '',
    to: headers.to || '',
    subject: headers.subject || '(no subject)',
    date: headers.date || '',
    snippet: String(message.snippet || ''),
    unread: labels.includes('UNREAD'),
    labels,
  };
}

export function mimeForFile(filename: string): string {
  const ext = path.extname(filename).toLowerCase();
  const types: Record<string, string> = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.svg': 'image/svg+xml',
    '.pdf': 'application/pdf',
    '.txt': 'text/plain',
    '.md': 'text/markdown',
    '.csv': 'text/csv',
    '.json': 'application/json',
    '.zip': 'application/zip',
    '.doc': 'application/msword',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.xls': 'application/vnd.ms-excel',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.mp3': 'audio/mpeg',
    '.mp4': 'video/mp4',
    '.wav': 'audio/wav',
  };
  return types[ext] || 'application/octet-stream';
}

export function resolveAllowedFile(inputPath: string): string {
  if (!inputPath || typeof inputPath !== 'string') throw new GmailError('Attachment path is empty.');
  const abs = path.resolve(ROOT_DIR, inputPath);
  if (!fs.existsSync(abs)) throw new GmailError(`Attachment not found: ${inputPath}`);
  const realFile = fs.realpathSync(abs);
  const allowedDirs = [OUTPUTS_DIR, UPLOADS_DIR, DOWNLOADS_DIR, WORKSPACE_DIR].map((dir) => fs.realpathSync(dir));
  const allowed = allowedDirs.some((dir) => realFile === dir || realFile.startsWith(dir + path.sep));
  if (!allowed) {
    throw new GmailError('Attachments must be files inside .data/workspace, .data/uploads, .data/outputs, or .data/downloads.');
  }
  const stat = fs.statSync(realFile);
  if (!stat.isFile()) throw new GmailError(`Attachment is not a file: ${inputPath}`);
  return realFile;
}

export function friendlyGoogleError(err: unknown, fallback = 'Google request failed.'): string {
  const e = err as any;
  const status = e?.response?.status ?? e?.status ?? e?.code;
  const apiMessage =
    e?.response?.data?.error?.message ||
    e?.response?.data?.error_description ||
    e?.message ||
    '';
  const msg = String(apiMessage).slice(0, 500);
  if (status === 401 || /invalid_grant|invalid credentials|token has been expired|revoked/i.test(msg)) {
    return 'Gmail authorization expired or was revoked. Open Settings → Gmail and sign in with Google again.';
  }
  if (status === 403) {
    if (/insufficient|scope|permission/i.test(msg)) {
      return `Google denied this Gmail action (insufficient permission). Reconnect Gmail and make sure the Gmail permission is checked. Details: ${msg}`;
    }
    if (/quota|rate/i.test(msg)) return `Gmail rate limit reached. Wait a moment and try again. Details: ${msg}`;
    return `Google refused the request (403). ${msg}`;
  }
  if (status === 429) return 'Gmail rate limit reached. Wait a moment and try again.';
  if (status === 404) return `Gmail item not found. ${msg}`;
  return msg ? `${fallback} ${msg}` : fallback;
}

export class GmailService {
  private tokens: StoredTokens | null = null;
  private profileCache: { email: string; expires: number } | null = null;
  private lastProfileError: string | null = null;
  private imap = new GmailImapService();

  constructor() {
    this.tokens = this.readTokens();
  }

  hasAppPassword(): boolean {
    return this.imap.hasCredentials();
  }

  appPasswordEmail(): string {
    return this.imap.getEmail();
  }

  async connectAppPassword(email: string, appPassword: string): Promise<{ email: string }> {
    const result = await this.imap.connect(email, appPassword);
    // App-password access replaces any old OAuth connection.
    this.tokens = null;
    this.profileCache = null;
    this.lastProfileError = null;
    this.persistTokens();
    return result;
  }

  private readTokens(): StoredTokens | null {
    try {
      if (!fs.existsSync(GMAIL_TOKEN_PATH)) return null;
      const parsed = JSON.parse(fs.readFileSync(GMAIL_TOKEN_PATH, 'utf8')) as StoredTokens;
      return parsed && (parsed.refresh_token || parsed.access_token) ? parsed : null;
    } catch {
      return null;
    }
  }

  private persistTokens(): void {
    if (!this.tokens) {
      try {
        fs.rmSync(GMAIL_TOKEN_PATH, { force: true });
      } catch {
        // Ignore.
      }
      return;
    }
    const tmp = `${GMAIL_TOKEN_PATH}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.tokens, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, GMAIL_TOKEN_PATH);
  }

  private mergeTokens(incoming: StoredTokens): void {
    const prev = this.tokens ?? {};
    this.tokens = {
      ...prev,
      ...incoming,
      refresh_token: incoming.refresh_token || prev.refresh_token || null,
      expiry_date: incoming.expiry_date ?? prev.expiry_date ?? null,
    };
    this.profileCache = null;
    this.lastProfileError = null;
    this.persistTokens();
  }

  hasCredentials(): boolean {
    const gmail = getGmailCredentials();
    return Boolean(gmail.clientId && gmail.clientSecret);
  }

  isConnectedLocally(): boolean {
    return Boolean(this.tokens && (this.tokens.refresh_token || this.tokens.access_token));
  }

  private async makeClient(redirectUri = 'http://localhost') {
    const creds = getGmailCredentials();
    if (!creds.clientId || !creds.clientSecret) {
      throw new GmailError('Google sign-in needs a Google OAuth Client ID and Client Secret. Open Settings → Gmail to add them (free, about 2 minutes).');
    }
    const { google } = await loadGoogleApis();
    const oauth = new google.auth.OAuth2(creds.clientId, creds.clientSecret, redirectUri);
    if (this.tokens) oauth.setCredentials(this.tokens as any);
    oauth.on('tokens', (incoming) => {
      this.mergeTokens(incoming as StoredTokens);
    });
    return { oauth, gmail: google.gmail({ version: 'v1', auth: oauth }) };
  }

  private async requireClient() {
    if (!this.isConnectedLocally()) {
      throw new GmailError('Gmail is not connected. Open Settings → Gmail and sign in with Google (or connect with an app password).');
    }
    return this.makeClient();
  }

  async beginAuth(redirectUri: string, state: string): Promise<string> {
    if (!this.hasCredentials()) {
      throw new GmailError('Add your Google OAuth Client ID and Client Secret first, then click Sign in with Google.');
    }
    const { oauth } = await this.makeClient(redirectUri);
    return oauth.generateAuthUrl({
      access_type: 'offline',
      scope: GMAIL_SCOPES,
      prompt: 'consent',
      include_granted_scopes: true,
      state,
    });
  }

  async completeAuth(code: string, redirectUri: string): Promise<{ email: string }> {
    try {
      const { oauth, gmail } = await this.makeClient(redirectUri);
      const { tokens } = await oauth.getToken(code);
      // OAuth access replaces any old app-password connection.
      await this.imap.disconnect();
      this.mergeTokens(tokens as StoredTokens);
      oauth.setCredentials(this.tokens as any);
      const profile = await gmail.users.getProfile({ userId: 'me' });
      const email = profile.data.emailAddress || '';
      if (email) {
        this.profileCache = { email, expires: Date.now() + 30_000 };
      }
      return { email };
    } catch (err) {
      if (err instanceof GmailError) throw err;
      throw new GmailError(friendlyGoogleError(err, 'Could not finish Gmail sign-in.'));
    }
  }

  async getAccount(): Promise<{ connected: boolean; email?: string; error?: string; method?: 'oauth' | 'app-password' }> {
    if (this.imap.hasCredentials()) {
      return { connected: true, email: this.imap.getEmail(), method: 'app-password' };
    }
    if (!this.isConnectedLocally()) return { connected: false, method: 'oauth' };
    if (this.profileCache && this.profileCache.expires > Date.now()) {
      return { connected: true, email: this.profileCache.email, method: 'oauth' };
    }
    try {
      const { gmail } = await this.makeClient();
      const profile = await gmail.users.getProfile({ userId: 'me' });
      const email = profile.data.emailAddress || '';
      this.profileCache = { email, expires: Date.now() + 30_000 };
      this.lastProfileError = null;
      return { connected: true, email, method: 'oauth' };
    } catch (err) {
      const message = friendlyGoogleError(err, 'Could not reach Gmail.');
      this.lastProfileError = message;
      return { connected: false, error: message, method: 'oauth' };
    }
  }

  lastError(): string | null {
    return this.lastProfileError;
  }

  async disconnect(): Promise<void> {
    try {
      if (this.tokens && this.hasCredentials()) {
        const { oauth } = await this.makeClient();
        const token = this.tokens.refresh_token || this.tokens.access_token || '';
        if (token) await oauth.revokeToken(token).catch(() => undefined);
      }
    } catch {
      // Local disconnect must always succeed.
    }
    this.tokens = null;
    this.profileCache = null;
    this.lastProfileError = null;
    this.persistTokens();
    await this.imap.disconnect();
  }

  private async loadAttachments(paths?: string[]): Promise<OutgoingAttachment[]> {
    if (!paths?.length) return [];
    if (paths.length > 10) throw new GmailError('Too many attachments (maximum 10).');
    let total = 0;
    const out: OutgoingAttachment[] = [];
    for (const p of paths) {
      const real = resolveAllowedFile(p);
      const stat = fs.statSync(real);
      total += stat.size;
      if (total > MAX_ATTACHMENT_TOTAL) {
        throw new GmailError('Attachments are too large. The total limit is 20 MB.');
      }
      out.push({
        filename: path.basename(real),
        mimeType: mimeForFile(real),
        content: fs.readFileSync(real),
      });
    }
    return out;
  }

  private async sendPrepared(input: {
    to: string;
    cc?: string;
    bcc?: string;
    subject: string;
    body: string;
    attachments?: string[];
    threadId?: string;
    inReplyTo?: string;
    references?: string;
  }): Promise<{ id: string; threadId: string; labelIds: string[] }> {
    const to = parseAddressList(input.to, 'to');
    if (to.length === 0) throw new GmailError('At least one "to" email address is required.');
    const cc = parseAddressList(input.cc, 'cc');
    const bcc = parseAddressList(input.bcc, 'bcc');
    const subject = sanitizeHeaderValue(input.subject || '(no subject)');
    const body = String(input.body ?? '');
    if (body.length > 150_000) throw new GmailError('Email body is too long.');
    const attachments = await this.loadAttachments(input.attachments);
    const raw = rawEmailToBase64Url({
      to,
      cc,
      bcc,
      subject,
      body,
      inReplyTo: input.inReplyTo ? sanitizeHeaderValue(input.inReplyTo) : undefined,
      references: input.references ? sanitizeHeaderValue(input.references) : undefined,
      attachments,
    });
    try {
      const { gmail } = await this.requireClient();
      const res = await gmail.users.messages.send({
        userId: 'me',
        requestBody: { raw, ...(input.threadId ? { threadId: input.threadId } : {}) },
      });
      return {
        id: res.data.id || '',
        threadId: res.data.threadId || input.threadId || '',
        labelIds: res.data.labelIds || [],
      };
    } catch (err) {
      if (err instanceof GmailError) throw err;
      throw new GmailError(friendlyGoogleError(err, 'Could not send the email.'));
    }
  }

  async sendMessage(input: {
    to: string;
    subject: string;
    body: string;
    cc?: string;
    bcc?: string;
    attachments?: string[];
  }) {
    if (this.imap.hasCredentials()) return this.imap.sendMessage(input);
    return this.sendPrepared(input);
  }

  async replyToMessage(input: { messageId: string; body: string; replyAll?: boolean }): Promise<{ id: string; threadId: string; to: string; subject: string }> {
    if (this.imap.hasCredentials()) return this.imap.replyToMessage(input);
    const original = await this.getMessage(input.messageId);
    const me = (await this.getAccount()).email?.toLowerCase() || '';
    const primary = extractEmail(original.replyTo || original.from);
    if (!primary) throw new GmailError('The original message has no sender address to reply to.');
    const recipients = new Set<string>([primary]);
    if (input.replyAll) {
      const others = [...extractAllEmails(original.to), ...extractAllEmails(original.cc), ...extractAllEmails(original.replyTo)];
      for (const addr of others) {
        if (addr && addr !== me && addr !== primary) recipients.add(addr);
      }
    }
    const baseSubject = original.subject.replace(/^\s*((re|fwd?)\s*:\s*)+/i, '').trim() || '(no subject)';
    const subject = `Re: ${baseSubject}`;
    const references = [original.references, original.messageId].filter(Boolean).join(' ').trim();
    const sent = await this.sendPrepared({
      to: [...recipients].join(', '),
      subject,
      body: input.body,
      threadId: original.threadId || undefined,
      inReplyTo: original.messageId || undefined,
      references: references || undefined,
    });
    return { ...sent, to: [...recipients].join(', '), subject };
  }

  async listMessages(input: { query?: string; maxResults?: number; labelIds?: string[] }) {
    if (this.imap.hasCredentials()) return this.imap.listMessages(input);
    try {
      const { gmail } = await this.requireClient();
      const maxResults = Math.min(50, Math.max(1, Math.round(input.maxResults || 10)));
      const list = await gmail.users.messages.list({
        userId: 'me',
        q: input.query?.trim() || undefined,
        labelIds: input.labelIds?.length ? input.labelIds : undefined,
        maxResults,
      });
      const ids = (list.data.messages || []).map((m) => m.id).filter(Boolean) as string[];
      const results: ReturnType<typeof metaSummary>[] = [];
      for (let i = 0; i < ids.length; i += 5) {
        const batch = ids.slice(i, i + 5);
        const fetched = await Promise.all(
          batch.map((id) =>
            gmail.users.messages
              .get({
                userId: 'me',
                id,
                format: 'metadata',
                metadataHeaders: ['From', 'To', 'Subject', 'Date'],
              })
              .then((r) => metaSummary(r.data))
              .catch(() => null),
          ),
        );
        for (const item of fetched) if (item) results.push(item);
      }
      return { messages: results, resultSizeEstimate: list.data.resultSizeEstimate ?? results.length };
    } catch (err) {
      if (err instanceof GmailError) throw err;
      throw new GmailError(friendlyGoogleError(err, 'Could not list Gmail messages.'));
    }
  }

  async getMessage(id: string): Promise<ParsedMessage> {
    if (this.imap.hasCredentials()) return this.imap.getMessage(id);
    const messageId = String(id || '').trim();
    if (!messageId) throw new GmailError('A Gmail message ID is required.');
    try {
      const { gmail } = await this.requireClient();
      const res = await gmail.users.messages.get({ userId: 'me', id: messageId, format: 'full' });
      return parseGmailMessage(res.data);
    } catch (err) {
      if (err instanceof GmailError) throw err;
      throw new GmailError(friendlyGoogleError(err, 'Could not read the email.'));
    }
  }

  async createDraft(input: { to: string; subject: string; body: string; cc?: string; bcc?: string; attachments?: string[] }) {
    if (this.imap.hasCredentials()) return this.imap.createDraft(input);
    const to = parseAddressList(input.to, 'to');
    if (to.length === 0) throw new GmailError('At least one "to" email address is required.');
    const cc = parseAddressList(input.cc, 'cc');
    const bcc = parseAddressList(input.bcc, 'bcc');
    const attachments = await this.loadAttachments(input.attachments);
    const raw = rawEmailToBase64Url({
      to,
      cc,
      bcc,
      subject: sanitizeHeaderValue(input.subject || '(no subject)'),
      body: String(input.body ?? ''),
      attachments,
    });
    try {
      const { gmail } = await this.requireClient();
      const res = await gmail.users.drafts.create({ userId: 'me', requestBody: { message: { raw } } });
      return { draftId: res.data.id || '', messageId: res.data.message?.id || '', threadId: res.data.message?.threadId || '' };
    } catch (err) {
      if (err instanceof GmailError) throw err;
      throw new GmailError(friendlyGoogleError(err, 'Could not create the draft.'));
    }
  }

  async listDrafts(maxResults = 10) {
    if (this.imap.hasCredentials()) return this.imap.listDrafts(maxResults);
    try {
      const { gmail } = await this.requireClient();
      const limit = Math.min(25, Math.max(1, Math.round(maxResults)));
      const list = await gmail.users.drafts.list({ userId: 'me', maxResults: limit });
      const drafts: { draftId: string; messageId: string; to: string; subject: string; snippet: string }[] = [];
      for (const d of list.data.drafts || []) {
        if (!d.id) continue;
        try {
          const full = await gmail.users.drafts.get({ userId: 'me', id: d.id, format: 'metadata' });
          const headers = headerMap(full.data.message?.payload?.headers);
          drafts.push({
            draftId: d.id,
            messageId: full.data.message?.id || '',
            to: headers.to || headers.from || '',
            subject: headers.subject || '(no subject)',
            snippet: String(full.data.message?.snippet || ''),
          });
        } catch {
          drafts.push({ draftId: d.id, messageId: '', to: '', subject: '(could not load draft)', snippet: '' });
        }
      }
      return drafts;
    } catch (err) {
      if (err instanceof GmailError) throw err;
      throw new GmailError(friendlyGoogleError(err, 'Could not list drafts.'));
    }
  }

  async sendDraft(draftId: string) {
    if (this.imap.hasCredentials()) return this.imap.sendDraft(draftId);
    if (!draftId) throw new GmailError('A draft ID is required.');
    try {
      const { gmail } = await this.requireClient();
      const res = await gmail.users.drafts.send({ userId: 'me', requestBody: { id: draftId } });
      return { id: res.data.id || '', threadId: res.data.threadId || '' };
    } catch (err) {
      if (err instanceof GmailError) throw err;
      throw new GmailError(friendlyGoogleError(err, 'Could not send the draft.'));
    }
  }

  async modifyMessage(id: string, addLabelIds?: string[], removeLabelIds?: string[]) {
    if (this.imap.hasCredentials()) return this.imap.modifyMessage(id, addLabelIds, removeLabelIds);
    try {
      const { gmail } = await this.requireClient();
      const res = await gmail.users.messages.modify({
        userId: 'me',
        id,
        requestBody: { addLabelIds: addLabelIds || [], removeLabelIds: removeLabelIds || [] },
      });
      return { id: res.data.id || id, labelIds: res.data.labelIds || [] };
    } catch (err) {
      if (err instanceof GmailError) throw err;
      throw new GmailError(friendlyGoogleError(err, 'Could not update the message.'));
    }
  }

  async markRead(id: string, read: boolean) {
    if (this.imap.hasCredentials()) return this.imap.markRead(id, read);
    return read ? this.modifyMessage(id, [], ['UNREAD']) : this.modifyMessage(id, ['UNREAD'], []);
  }

  async archive(id: string) {
    if (this.imap.hasCredentials()) return this.imap.archive(id);
    return this.modifyMessage(id, [], ['INBOX']);
  }

  async trash(id: string) {
    if (this.imap.hasCredentials()) return this.imap.trash(id);
    try {
      const { gmail } = await this.requireClient();
      const res = await gmail.users.messages.trash({ userId: 'me', id });
      return { id: res.data.id || id, threadId: res.data.threadId || '', trashed: true };
    } catch (err) {
      if (err instanceof GmailError) throw err;
      throw new GmailError(friendlyGoogleError(err, 'Could not move the message to Trash.'));
    }
  }

  async listLabels() {
    if (this.imap.hasCredentials()) return this.imap.listLabels();
    try {
      const { gmail } = await this.requireClient();
      const res = await gmail.users.labels.list({ userId: 'me' });
      return (res.data.labels || [])
        .filter((l) => l.id && l.name)
        .map((l) => ({ id: l.id as string, name: l.name as string, type: l.type || 'user' }))
        .sort((a, b) => a.name.localeCompare(b.name));
    } catch (err) {
      if (err instanceof GmailError) throw err;
      throw new GmailError(friendlyGoogleError(err, 'Could not list Gmail labels.'));
    }
  }

  async downloadAttachment(input: { messageId: string; attachmentId: string; filename?: string }) {
    if (this.imap.hasCredentials()) return this.imap.downloadAttachment(input);
    try {
      const { gmail } = await this.requireClient();
      const res = await gmail.users.messages.attachments.get({
        userId: 'me',
        messageId: input.messageId,
        id: input.attachmentId,
      });
      if (!res.data.data) throw new GmailError('Gmail did not return attachment data.');
      const buffer = Buffer.from(res.data.data.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
      const safeName = sanitizeHeaderValue(input.filename || 'attachment.bin')
        .replace(/[^A-Za-z0-9._ -]+/g, '_')
        .replace(/^\.+/, '')
        .slice(0, 120) || 'attachment.bin';
      const filename = `gmail-${Date.now()}-${safeName}`;
      const filePath = path.join(DOWNLOADS_DIR, filename);
      fs.writeFileSync(filePath, buffer);
      return { filename, relativePath: relativeToRoot(filePath), bytes: buffer.length };
    } catch (err) {
      if (err instanceof GmailError) throw err;
      throw new GmailError(friendlyGoogleError(err, 'Could not download the attachment.'));
    }
  }
}
