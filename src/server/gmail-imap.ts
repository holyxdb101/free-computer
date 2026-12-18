import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ImapFlow, type FetchMessageObject, type ListResponse, type MessageAddressObject } from 'imapflow';
import nodemailer from 'nodemailer';
import { simpleParser, type ParsedMail, type AddressObject } from 'mailparser';
import { DOWNLOADS_DIR, GMAIL_APP_PASSWORD_PATH, relativeToRoot } from './config';
import {
  GmailError,
  buildRawEmail,
  parseAddressList,
  extractEmail,
  stripHtml,
  sanitizeHeaderValue,
  resolveAllowedFile,
  mimeForFile,
  type OutgoingAttachment,
  type ParsedMessage,
} from './gmail';

export interface AppPasswordCredentials {
  email: string;
  appPassword: string;
}

const IMAP_HOST = 'imap.gmail.com';
const SMTP_HOST = 'smtp.gmail.com';
const MESSAGE_CACHE_TTL = 10 * 60_000;

/** Remove spaces and dashes that Google shows inside app passwords. */
export function normalizeAppPassword(input: string): string {
  return String(input ?? '').replace(/[\s-]+/g, '');
}

export function normalizeGmailAddress(input: string): string {
  return String(input ?? '').trim().toLowerCase();
}

export function validateAppPasswordInput(emailInput: string, passwordInput: string): AppPasswordCredentials {
  const email = normalizeGmailAddress(emailInput);
  const appPassword = normalizeAppPassword(passwordInput);
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
    throw new GmailError('Enter your full Gmail address, for example name@gmail.com.');
  }
  if (!appPassword) {
    throw new GmailError('Enter the 16-character app password from myaccount.google.com/apppasswords.');
  }
  if (!/^[A-Za-z0-9]{16}$/.test(appPassword)) {
    throw new GmailError(
      'A Google app password has 16 letters or numbers. Copy the full 16-character password from myaccount.google.com/apppasswords. Do not use your normal Google password.',
    );
  }
  return { email, appPassword };
}

export function encodeImapMessageId(mailbox: string, uid: number): string {
  return `ap.${Buffer.from(mailbox, 'utf8').toString('base64url')}.${uid}`;
}

export function decodeImapMessageId(id: string): { mailbox: string; uid: number } | null {
  const match = /^ap\.([A-Za-z0-9_-]+)\.(\d+)$/.exec(String(id ?? '').trim());
  if (!match) return null;
  const mailbox = Buffer.from(match[1], 'base64url').toString('utf8');
  const uid = Number(match[2]);
  if (!mailbox || !Number.isSafeInteger(uid) || uid <= 0) return null;
  return { mailbox, uid };
}

function friendlyImapError(err: unknown, fallback = 'Gmail request failed.'): string {
  const e = err as any;
  const message = String(e?.message || e?.responseText || err || '').slice(0, 500);
  const status = String(e?.serverResponseCode || e?.code || '');
  if (e?.authenticationFailed || /authenticationfailed|invalid credentials|invalid login|auth/i.test(`${status} ${message}`)) {
    return 'Gmail rejected the email address or app password. Open Settings → Gmail and connect again with a fresh 16-character app password from myaccount.google.com/apppasswords. Make sure 2-Step Verification is on.';
  }
  if (e?.code === 'ETIMEDOUT' || /timed? ?out/i.test(message)) {
    return 'Connecting to Gmail timed out. Check your internet connection and try again.';
  }
  if (['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ECONNRESET', 'EAI_AGAIN'].includes(String(e?.code || ''))) {
    return `Could not reach ${IMAP_HOST}:${993}. Check your internet connection (and firewall/VPN), then try again.`;
  }
  return message ? `${fallback} ${message}` : fallback;
}

function friendlySmtpError(err: unknown, fallback = 'Could not send the email.'): string {
  const e = err as any;
  const message = String(e?.message || e?.response || err || '').slice(0, 500);
  if (e?.code === 'EAUTH' || /auth|invalid login|credentials/i.test(message)) {
    return 'Gmail rejected the email address or app password while sending. Open Settings → Gmail and connect again with a fresh 16-character app password.';
  }
  if (e?.code === 'EENVELOPE') return `Gmail rejected an email address. ${message}`;
  if (e?.code === 'ETIMEDOUT' || e?.code === 'ECONNECTION' || e?.code === 'ESOCKET') {
    return `Could not reach Gmail's sending server (${SMTP_HOST}:465). Check your internet connection and try again.`;
  }
  return message ? `${fallback} ${message}` : fallback;
}

function readCredentialsFile(): AppPasswordCredentials | null {
  try {
    if (!fs.existsSync(GMAIL_APP_PASSWORD_PATH)) return null;
    const raw = JSON.parse(fs.readFileSync(GMAIL_APP_PASSWORD_PATH, 'utf8'));
    const email = normalizeGmailAddress(raw?.email);
    const appPassword = normalizeAppPassword(raw?.appPassword);
    if (!email || !appPassword) return null;
    return { email, appPassword };
  } catch {
    return null;
  }
}

function addressText(value: AddressObject | AddressObject[] | undefined): string {
  if (!value) return '';
  if (Array.isArray(value)) return value.map((item) => item.text).filter(Boolean).join(', ');
  return value.text || '';
}

function formatEnvelopeAddresses(list: MessageAddressObject[] | undefined): string {
  return (list ?? [])
    .map((item) => {
      const name = String(item.name || '').replace(/"/g, '').trim();
      const address = String(item.address || '').trim();
      if (!address) return '';
      return name ? `"${name}" <${address}>` : address;
    })
    .filter(Boolean)
    .join(', ');
}

function formatDate(value: unknown): string {
  if (!value) return '';
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? String(value) : date.toUTCString();
}

function headerText(headers: ParsedMail['headers'], name: string): string {
  try {
    const value = headers.get(name) as any;
    if (!value) return '';
    if (typeof value === 'string') return value;
    if (typeof value.text === 'string') return value.text;
    if (Array.isArray(value)) return value.map((item) => (typeof item === 'string' ? item : item?.text || '')).filter(Boolean).join(' ');
    return String(value);
  } catch {
    return '';
  }
}

function specialUseId(label: string): string {
  switch (label.toLowerCase()) {
    case '\\inbox':
      return 'INBOX';
    case '\\sent':
      return 'SENT';
    case '\\drafts':
      return 'DRAFT';
    case '\\trash':
      return 'TRASH';
    case '\\junk':
      return 'SPAM';
    case '\\all':
    case '\\archive':
      return 'ALL';
    case '\\flagged':
      return 'STARRED';
    case '\\important':
      return 'IMPORTANT';
    default:
      return '';
  }
}

function labelsForMessage(msg: FetchMessageObject, mailbox: string): string[] {
  const labels: string[] = [];
  for (const label of msg.labels ?? []) {
    const mapped = specialUseId(label);
    if (mapped) labels.push(mapped);
    else if (!label.startsWith('\\')) labels.push(label);
  }
  if (mailbox.toUpperCase() === 'INBOX') labels.push('INBOX');
  if (!msg.flags?.has('\\Seen')) labels.push('UNREAD');
  if (msg.flags?.has('\\Flagged')) labels.push('STARRED');
  if (msg.flags?.has('\\Answered')) labels.push('ANSWERED');
  return [...new Set(labels)];
}

function findSpecialMailbox(boxes: ListResponse[], use: string, fallbackName: string): string | null {
  const wanted = use.toLowerCase();
  const bySpecialUse = boxes.find((box) => (box.specialUse || '').toLowerCase() === wanted);
  if (bySpecialUse) return bySpecialUse.path;
  const fallback = boxes.find(
    (box) => box.path.toLowerCase() === fallbackName.toLowerCase() || box.name.toLowerCase() === fallbackName.toLowerCase(),
  );
  return fallback ? fallback.path : null;
}

function chooseMailbox(query: string | undefined, boxes: ListResponse[]): string {
  const q = String(query || '').toLowerCase();
  const inMatch = q.match(/\bin\s*:\s*"?([a-z]+)"?/);
  const where = inMatch?.[1] || '';
  if (where === 'sent' || /\blabel\s*:\s*"?sent"?/.test(q)) {
    return findSpecialMailbox(boxes, '\\Sent', '[Gmail]/Sent Mail') || 'INBOX';
  }
  if (where === 'trash') return findSpecialMailbox(boxes, '\\Trash', '[Gmail]/Trash') || 'INBOX';
  if (where === 'spam') return findSpecialMailbox(boxes, '\\Junk', '[Gmail]/Spam') || 'INBOX';
  if (where === 'draft' || where === 'drafts') return findSpecialMailbox(boxes, '\\Drafts', '[Gmail]/Drafts') || 'INBOX';
  if (where === 'anywhere' || where === 'all') return findSpecialMailbox(boxes, '\\All', '[Gmail]/All Mail') || 'INBOX';
  return 'INBOX';
}

function decodeQuotedPrintable(input: string): string {
  return input
    .replace(/=\r?\n/g, '')
    .replace(/=([0-9A-Fa-f]{2})/g, (_match, hex: string) => {
      try {
        return String.fromCharCode(parseInt(hex, 16));
      } catch {
        return '';
      }
    });
}

function heuristicSnippet(raw: string): string {
  let body = raw;
  const split = body.search(/\r?\n\r?\n/);
  if (split >= 0 && split < 3000) body = body.slice(split).replace(/^\r?\n\r?\n/, '');
  const text = decodeQuotedPrintable(body)
    .replace(/^--[^\r\n]*$/gm, ' ')
    .replace(/^Content-[A-Za-z-]+:.*$/gim, ' ')
    .replace(/^[A-Za-z-]+:\s.*$/gm, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/[A-Za-z0-9+/=]{80,}/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text.slice(0, 200);
}

async function snippetFromSource(source: Buffer | string | undefined): Promise<string> {
  if (!source) return '';
  const raw = Buffer.isBuffer(source) ? source.toString('utf8') : String(source);
  try {
    const parsed = await simpleParser(raw);
    const text = parsed.text || (parsed.html ? stripHtml(String(parsed.html)) : '');
    const clean = text.replace(/\s+/g, ' ').trim();
    if (clean) return clean.slice(0, 200);
  } catch {
    // Truncated messages and unusual MIME types fall back to the quick text scan.
  }
  return heuristicSnippet(raw);
}

function parsedAttachments(parsed: ParsedMail): { filename: string; mimeType: string; size: number; content: Buffer }[] {
  return (parsed.attachments || []).map((item, index) => ({
    filename: item.filename || `attachment-${index + 1}`,
    mimeType: item.contentType || 'application/octet-stream',
    size: item.size || item.content?.length || 0,
    content: Buffer.isBuffer(item.content) ? item.content : Buffer.from(item.content || ''),
  }));
}

interface LoadedImapMessage {
  parsed: ParsedMessage;
  attachments: { filename: string; mimeType: string; size: number; content: Buffer }[];
}

export class GmailImapService {
  private credentials: AppPasswordCredentials | null = readCredentialsFile();
  private cache = new Map<string, { expires: number; loaded: LoadedImapMessage }>();

  hasCredentials(): boolean {
    return Boolean(this.credentials);
  }

  getEmail(): string {
    return this.credentials?.email || '';
  }

  private requireCredentials(): AppPasswordCredentials {
    if (!this.credentials) {
      throw new GmailError(
        'Gmail is not connected. Open Settings → Gmail and connect with your Gmail address and app password, or use Google sign-in.',
      );
    }
    return this.credentials;
  }

  private writeCredentialsFile(): void {
    if (!this.credentials) {
      try {
        fs.rmSync(GMAIL_APP_PASSWORD_PATH, { force: true });
      } catch {
        // Ignore.
      }
      return;
    }
    const tmp = `${GMAIL_APP_PASSWORD_PATH}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.credentials, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, GMAIL_APP_PASSWORD_PATH);
    try {
      fs.chmodSync(GMAIL_APP_PASSWORD_PATH, 0o600);
    } catch {
      // Best effort on platforms without chmod.
    }
  }

  private makeImapClient(creds: AppPasswordCredentials): ImapFlow {
    return new ImapFlow({
      host: IMAP_HOST,
      port: 993,
      secure: true,
      auth: { user: creds.email, pass: creds.appPassword },
      logger: false,
      disableAutoIdle: true,
      greetingTimeout: 15_000,
      connectionTimeout: 15_000,
      socketTimeout: 45_000,
    });
  }

  private async verifyImap(creds: AppPasswordCredentials): Promise<void> {
    const client = this.makeImapClient(creds);
    const onError = () => undefined;
    client.on('error', onError);
    try {
      await client.connect();
      const boxes = await client.list();
      if (!boxes.length) throw new GmailError('Gmail connected, but no mail folders were returned. Make sure IMAP access is available for this account.');
    } catch (err) {
      if (err instanceof GmailError) throw err;
      throw new GmailError(friendlyImapError(err, 'Could not sign in to Gmail with that email and app password.'));
    } finally {
      client.off('error', onError);
      try {
        if (client.usable) await client.logout();
        else client.close();
      } catch {
        try {
          client.close();
        } catch {
          // Ignore.
        }
      }
    }
  }

  private makeSmtpTransport(creds: AppPasswordCredentials) {
    return nodemailer.createTransport({
      host: SMTP_HOST,
      port: 465,
      secure: true,
      auth: { user: creds.email, pass: creds.appPassword },
      connectionTimeout: 15_000,
      greetingTimeout: 15_000,
      socketTimeout: 35_000,
      tls: { minVersion: 'TLSv1.2' },
    });
  }

  private async verifySmtp(creds: AppPasswordCredentials): Promise<void> {
    const transporter = this.makeSmtpTransport(creds);
    try {
      await transporter.verify();
    } catch (err) {
      throw new GmailError(friendlySmtpError(err, 'Gmail IMAP sign-in worked, but the sending server rejected the login.'));
    } finally {
      transporter.close();
    }
  }

  async connect(emailInput: string, passwordInput: string): Promise<{ email: string }> {
    const creds = validateAppPasswordInput(emailInput, passwordInput);
    await this.verifyImap(creds);
    await this.verifySmtp(creds);
    this.credentials = creds;
    this.writeCredentialsFile();
    this.cache.clear();
    return { email: creds.email };
  }

  async disconnect(): Promise<void> {
    this.credentials = null;
    this.cache.clear();
    this.writeCredentialsFile();
  }

  private async withImap<T>(fn: (client: ImapFlow) => Promise<T>, fallback = 'Gmail request failed.'): Promise<T> {
    const creds = this.requireCredentials();
    const client = this.makeImapClient(creds);
    const onError = () => undefined;
    client.on('error', onError);
    try {
      await client.connect();
      return await fn(client);
    } catch (err) {
      if (err instanceof GmailError) throw err;
      throw new GmailError(friendlyImapError(err, fallback));
    } finally {
      client.off('error', onError);
      try {
        if (client.usable) await client.logout();
        else client.close();
      } catch {
        try {
          client.close();
        } catch {
          // Ignore.
        }
      }
    }
  }

  private async loadAttachments(paths?: string[]): Promise<OutgoingAttachment[]> {
    if (!paths?.length) return [];
    if (paths.length > 10) throw new GmailError('Too many attachments (maximum 10).');
    let total = 0;
    const out: OutgoingAttachment[] = [];
    for (const item of paths) {
      const real = resolveAllowedFile(item);
      const stat = fs.statSync(real);
      total += stat.size;
      if (total > 20 * 1024 * 1024) throw new GmailError('Attachments are too large. The total limit is 20 MB.');
      out.push({
        filename: path.basename(real),
        mimeType: mimeForFile(real),
        content: fs.readFileSync(real),
      });
    }
    return out;
  }

  private async sendViaSmtp(email: {
    to: string[];
    cc?: string[];
    bcc?: string[];
    subject: string;
    body: string;
    inReplyTo?: string;
    references?: string;
    attachments?: OutgoingAttachment[];
  }): Promise<{ id: string; threadId: string }> {
    const creds = this.requireCredentials();
    const transporter = this.makeSmtpTransport(creds);
    try {
      const info = await transporter.sendMail({
        from: creds.email,
        to: email.to.join(', '),
        ...(email.cc?.length ? { cc: email.cc.join(', ') } : {}),
        ...(email.bcc?.length ? { bcc: email.bcc.join(', ') } : {}),
        subject: sanitizeHeaderValue(email.subject || '(no subject)'),
        text: email.body,
        ...(email.inReplyTo ? { inReplyTo: sanitizeHeaderValue(email.inReplyTo) } : {}),
        ...(email.references ? { references: sanitizeHeaderValue(email.references) } : {}),
        attachments: (email.attachments ?? []).map((file) => ({
          filename: file.filename,
          content: file.content,
          contentType: file.mimeType,
        })),
      });
      return { id: String(info.messageId || '').replace(/^<|>$/g, ''), threadId: '' };
    } catch (err) {
      if (err instanceof GmailError) throw err;
      throw new GmailError(friendlySmtpError(err));
    } finally {
      transporter.close();
    }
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
    const body = String(input.body ?? '');
    if (body.length > 150_000) throw new GmailError('Email body is too long.');
    const attachments = await this.loadAttachments(input.attachments);
    const sent = await this.sendViaSmtp({
      to,
      cc,
      bcc,
      subject: sanitizeHeaderValue(input.subject || '(no subject)'),
      body,
      attachments,
      inReplyTo: input.inReplyTo,
      references: input.references,
    });
    return { id: sent.id, threadId: input.threadId || sent.id, labelIds: ['SENT'] };
  }

  async sendMessage(input: {
    to: string;
    subject: string;
    body: string;
    cc?: string;
    bcc?: string;
    attachments?: string[];
  }) {
    return this.sendPrepared(input);
  }

  async replyToMessage(input: { messageId: string; body: string; replyAll?: boolean }): Promise<{ id: string; threadId: string; to: string; subject: string }> {
    const original = await this.getMessage(input.messageId);
    const me = this.getEmail().toLowerCase();
    const primary = extractEmail(original.replyTo || original.from);
    if (!primary) throw new GmailError('The original message has no sender address to reply to.');
    const recipients = new Set<string>([primary]);
    if (input.replyAll) {
      const others = [original.to, original.cc, original.replyTo]
        .flatMap((value) => value.match(/[^\s<>@",;:]+@[^\s<>@",;:]+/g) || [])
        .map((value) => value.replace(/^[<(]+|[>).,;:]+$/g, '').toLowerCase());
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
    return { id: sent.id, threadId: sent.threadId, to: [...recipients].join(', '), subject };
  }

  async listMessages(input: { query?: string; maxResults?: number; labelIds?: string[] }) {
    const query = input.query?.trim() || '';
    const maxResults = Math.min(50, Math.max(1, Math.round(input.maxResults || 10)));
    return this.withImap(async (client) => {
      const boxes = await client.list();
      const mailbox = chooseMailbox(query, boxes);
      const lock = await client.getMailboxLock(mailbox);
      try {
        const found = query ? await client.search({ gmraw: query }, { uid: true }) : await client.search({ all: true }, { uid: true });
        if (found === false) {
          throw new GmailError('Gmail could not run that search. Try a simpler query such as "is:unread" or "from:name@example.com".');
        }
        const uids = Array.isArray(found) ? [...found].sort((a, b) => a - b) : [];
        if (!uids.length) return { messages: [], resultSizeEstimate: 0 };
        const chosen = uids.slice(-maxResults).reverse();
        const fetched = await client.fetchAll(
          chosen,
          {
            uid: true,
            envelope: true,
            flags: true,
            labels: true,
            threadId: true,
            internalDate: true,
            size: true,
            source: { start: 0, maxLength: 8000 },
          },
          { uid: true },
        );
        const byUid = new Map(fetched.map((msg) => [msg.uid, msg]));
        const messages: {
          id: string;
          threadId: string;
          from: string;
          to: string;
          subject: string;
          date: string;
          snippet: string;
          unread: boolean;
          labels: string[];
        }[] = [];
        for (const uid of chosen) {
          const msg = byUid.get(uid);
          if (!msg) continue;
          const env = msg.envelope;
          const labels = labelsForMessage(msg, mailbox);
          messages.push({
            id: encodeImapMessageId(mailbox, uid),
            threadId: msg.threadId || encodeImapMessageId(mailbox, uid),
            from: formatEnvelopeAddresses(env?.from),
            to: formatEnvelopeAddresses(env?.to),
            subject: env?.subject || '(no subject)',
            date: formatDate(env?.date || msg.internalDate),
            snippet: await snippetFromSource(msg.source),
            unread: labels.includes('UNREAD'),
            labels,
          });
        }
        return { messages, resultSizeEstimate: uids.length };
      } finally {
        lock.release();
      }
    }, 'Could not list Gmail messages.');
  }

  private async loadMessage(id: string): Promise<LoadedImapMessage> {
    const cleanId = String(id || '').trim();
    if (!cleanId) throw new GmailError('A Gmail message ID is required.');
    const cached = this.cache.get(cleanId);
    if (cached && cached.expires > Date.now()) return cached.loaded;
    const loc = decodeImapMessageId(cleanId);
    if (!loc) {
      throw new GmailError('That message ID is not valid for the app-password Gmail connection. Call gmail_list_messages again to get a fresh ID.');
    }
    const loaded = await this.withImap(async (client) => {
      const lock = await client.getMailboxLock(loc.mailbox);
      try {
        const msg = await client.fetchOne(
          String(loc.uid),
          { uid: true, envelope: true, flags: true, labels: true, threadId: true, internalDate: true, source: true },
          { uid: true },
        );
        if (!msg || !msg.source) {
          throw new GmailError('Gmail message not found. It may have been moved or deleted. Call gmail_list_messages again to get fresh IDs.');
        }
        const parsed = await simpleParser(msg.source);
        const body = (parsed.text || (parsed.html ? stripHtml(String(parsed.html)) : '') || '')
          .replace(/\r\n/g, '\n')
          .replace(/[ \t]+\n/g, '\n')
          .replace(/\n{3,}/g, '\n\n')
          .trim();
        const files = parsedAttachments(parsed);
        const publicMessage: ParsedMessage = {
          id: cleanId,
          threadId: msg.threadId || cleanId,
          labelIds: labelsForMessage(msg, loc.mailbox),
          from: addressText(parsed.from) || formatEnvelopeAddresses(msg.envelope?.from),
          to: addressText(parsed.to) || formatEnvelopeAddresses(msg.envelope?.to),
          cc: addressText(parsed.cc) || formatEnvelopeAddresses(msg.envelope?.cc),
          subject: parsed.subject || msg.envelope?.subject || '(no subject)',
          date: formatDate(parsed.date || msg.envelope?.date || msg.internalDate),
          snippet: body.replace(/\s+/g, ' ').slice(0, 200),
          body,
          attachments: files.map((file, index) => ({
            filename: file.filename,
            mimeType: file.mimeType,
            size: file.size,
            attachmentId: `att-${index}`,
          })),
          messageId: parsed.messageId || msg.envelope?.messageId || '',
          references: headerText(parsed.headers, 'references'),
          replyTo: addressText(parsed.replyTo) || formatEnvelopeAddresses(msg.envelope?.replyTo),
        };
        return { parsed: publicMessage, attachments: files };
      } finally {
        lock.release();
      }
    }, 'Could not read the email.');
    if (this.cache.size >= 15) {
      const oldest = this.cache.keys().next().value;
      if (oldest) this.cache.delete(oldest);
    }
    this.cache.set(cleanId, { expires: Date.now() + MESSAGE_CACHE_TTL, loaded });
    return loaded;
  }

  async getMessage(id: string): Promise<ParsedMessage> {
    const loaded = await this.loadMessage(id);
    return loaded.parsed;
  }

  async createDraft(input: { to: string; subject: string; body: string; cc?: string; bcc?: string; attachments?: string[] }) {
    const to = parseAddressList(input.to, 'to');
    if (to.length === 0) throw new GmailError('At least one "to" email address is required.');
    const cc = parseAddressList(input.cc, 'cc');
    const bcc = parseAddressList(input.bcc, 'bcc');
    const body = String(input.body ?? '');
    if (body.length > 150_000) throw new GmailError('Email body is too long.');
    const attachments = await this.loadAttachments(input.attachments);
    const localMessageId = `<fc.${Date.now()}.${crypto.randomBytes(5).toString('hex')}@freecomputer.local>`;
    const raw = buildRawEmail({
      to,
      cc,
      bcc,
      subject: sanitizeHeaderValue(input.subject || '(no subject)'),
      body,
      messageId: localMessageId,
      attachments,
    });
    return this.withImap(async (client) => {
      const boxes = await client.list();
      const draftsBox = findSpecialMailbox(boxes, '\\Drafts', '[Gmail]/Drafts');
      if (!draftsBox) throw new GmailError('Gmail did not show a Drafts folder for this account.');
      const appended = await client.append(draftsBox, Buffer.from(raw, 'utf8'), ['\\Draft']);
      if (!appended) throw new GmailError('Gmail did not accept the draft.');
      let uid = appended.uid;
      if (!uid || !Number.isFinite(uid)) {
        const lock = await client.getMailboxLock(draftsBox);
        try {
          const uids = await client.search({ header: { 'message-id': localMessageId } }, { uid: true });
          if (Array.isArray(uids) && uids.length) uid = Math.max(...uids);
        } finally {
          lock.release();
        }
      }
      if (!uid || !Number.isFinite(uid)) {
        throw new GmailError('The draft was saved in Gmail Drafts, but its ID could not be read. Open Gmail → Drafts to find it.');
      }
      const encoded = encodeImapMessageId(draftsBox, uid);
      return { draftId: encoded, messageId: encoded, threadId: encoded };
    }, 'Could not create the draft.');
  }

  async listDrafts(maxResults = 10) {
    const limit = Math.min(25, Math.max(1, Math.round(maxResults || 10)));
    return this.withImap(async (client) => {
      const boxes = await client.list();
      const draftsBox = findSpecialMailbox(boxes, '\\Drafts', '[Gmail]/Drafts');
      if (!draftsBox) return [];
      const lock = await client.getMailboxLock(draftsBox);
      try {
        const found = await client.search({ all: true }, { uid: true });
        const uids = Array.isArray(found) ? [...found].sort((a, b) => a - b) : [];
        if (!uids.length) return [];
        const chosen = uids.slice(-limit).reverse();
        const fetched = await client.fetchAll(
          chosen,
          { uid: true, envelope: true, flags: true, internalDate: true, source: { start: 0, maxLength: 3000 } },
          { uid: true },
        );
        const byUid = new Map(fetched.map((msg) => [msg.uid, msg]));
        const out: { draftId: string; messageId: string; to: string; subject: string; snippet: string }[] = [];
        for (const uid of chosen) {
          const msg = byUid.get(uid);
          if (!msg) continue;
          const encoded = encodeImapMessageId(draftsBox, uid);
          out.push({
            draftId: encoded,
            messageId: encoded,
            to: formatEnvelopeAddresses(msg.envelope?.to) || formatEnvelopeAddresses(msg.envelope?.from),
            subject: msg.envelope?.subject || '(no subject)',
            snippet: await snippetFromSource(msg.source),
          });
        }
        return out;
      } finally {
        lock.release();
      }
    }, 'Could not list drafts.');
  }

  async sendDraft(draftId: string) {
    if (!draftId) throw new GmailError('A draft ID is required.');
    const loc = decodeImapMessageId(draftId);
    if (!loc) throw new GmailError('That draft ID is not valid. Call gmail_list_drafts to get fresh draft IDs.');
    const draft = await this.withImap(async (client) => {
      const lock = await client.getMailboxLock(loc.mailbox);
      try {
        const msg = await client.fetchOne(String(loc.uid), { uid: true, envelope: true, source: true }, { uid: true });
        if (!msg || !msg.source) throw new GmailError('Draft not found. It may have been sent or deleted already.');
        const parsed = await simpleParser(msg.source);
        const files = parsedAttachments(parsed);
        return {
          to: addressText(parsed.to) || formatEnvelopeAddresses(msg.envelope?.to),
          cc: addressText(parsed.cc) || formatEnvelopeAddresses(msg.envelope?.cc),
          bcc: addressText(parsed.bcc) || formatEnvelopeAddresses(msg.envelope?.bcc),
          subject: parsed.subject || msg.envelope?.subject || '(no subject)',
          body: parsed.text || (parsed.html ? stripHtml(String(parsed.html)) : ''),
          inReplyTo: headerText(parsed.headers, 'in-reply-to') || '',
          references: headerText(parsed.headers, 'references') || '',
          attachments: files,
        };
      } finally {
        lock.release();
      }
    }, 'Could not open the draft.');
    const to = parseAddressList(draft.to, 'to');
    if (to.length === 0) throw new GmailError('The draft has no recipient address. Add a "To" address before sending it.');
    const cc = parseAddressList(draft.cc, 'cc');
    const bcc = parseAddressList(draft.bcc, 'bcc');
    const sent = await this.sendViaSmtp({
      to,
      cc,
      bcc,
      subject: sanitizeHeaderValue(draft.subject || '(no subject)'),
      body: draft.body,
      attachments: draft.attachments,
      inReplyTo: draft.inReplyTo || undefined,
      references: draft.references || undefined,
    });
    // The email is already sent; removing the draft is best-effort.
    await this.withImap(async (client) => {
      const lock = await client.getMailboxLock(loc.mailbox);
      try {
        await client.messageDelete(String(loc.uid), { uid: true });
      } finally {
        lock.release();
      }
    }, 'Sent the draft, but could not remove it from Drafts.').catch(() => undefined);
    this.cache.delete(draftId);
    return { id: sent.id, threadId: sent.threadId || sent.id };
  }

  async modifyMessage(id: string, addLabelIds?: string[], removeLabelIds?: string[]) {
    const add = (addLabelIds || []).map((label) => label.toUpperCase());
    const remove = (removeLabelIds || []).map((label) => label.toUpperCase());
    if (add.includes('UNREAD') || remove.includes('UNREAD')) {
      const result = await this.markRead(id, add.includes('UNREAD'));
      return { id: result.id, labelIds: result.labelIds };
    }
    if (remove.includes('INBOX')) {
      const result = await this.archive(id);
      return { id: result.id, labelIds: result.labelIds || [] };
    }
    throw new GmailError('With app-password Gmail, only marking read/unread and archiving can be changed this way.');
  }

  async markRead(id: string, read: boolean) {
    const loc = decodeImapMessageId(id);
    if (!loc) throw new GmailError('That message ID is not valid. Call gmail_list_messages for a fresh ID.');
    const newId = await this.withImap(async (client) => {
      const lock = await client.getMailboxLock(loc.mailbox);
      try {
        if (read) await client.messageFlagsAdd(String(loc.uid), ['\\Seen'], { uid: true });
        else await client.messageFlagsRemove(String(loc.uid), ['\\Seen'], { uid: true });
        return id;
      } finally {
        lock.release();
      }
    }, 'Could not update the message.');
    return { id: newId, labelIds: read ? [] : ['UNREAD'] };
  }

  private async moveToSpecial(id: string, use: string, fallbackName: string): Promise<{ id: string; threadId: string; labelIds: string[] }> {
    const loc = decodeImapMessageId(id);
    if (!loc) throw new GmailError('That message ID is not valid. Call gmail_list_messages for a fresh ID.');
    return this.withImap(async (client) => {
      const boxes = await client.list();
      const destination = findSpecialMailbox(boxes, use, fallbackName);
      if (!destination) throw new GmailError(`Gmail did not show the ${fallbackName} folder for this account.`);
      if (destination === loc.mailbox) {
        throw new GmailError(`That message is already in ${fallbackName}.`);
      }
      const lock = await client.getMailboxLock(loc.mailbox);
      try {
        let moved: any = await client.messageMove(String(loc.uid), destination, { uid: true }).catch(() => false);
        if (!moved) {
          await client.messageCopy(String(loc.uid), destination, { uid: true });
          await client.messageDelete(String(loc.uid), { uid: true });
        }
        const newUid = moved?.uidMap && typeof moved.uidMap.get === 'function' ? moved.uidMap.get(loc.uid) : undefined;
        const newId = newUid ? encodeImapMessageId(destination, newUid) : id;
        return { id: newId, threadId: newId, labelIds: [] };
      } finally {
        lock.release();
      }
    }, 'Could not move the message.');
  }

  async archive(id: string) {
    const result = await this.moveToSpecial(id, '\\All', '[Gmail]/All Mail');
    return { id: result.id, labelIds: result.labelIds };
  }

  async trash(id: string) {
    const result = await this.moveToSpecial(id, '\\Trash', '[Gmail]/Trash');
    this.cache.delete(id);
    return { id: result.id, threadId: result.threadId, trashed: true };
  }

  async listLabels() {
    return this.withImap(async (client) => {
      const boxes = await client.list();
      const labels: { id: string; name: string; type: string }[] = [];
      const seen = new Set<string>();
      for (const box of boxes) {
        const mapped = specialUseId(box.specialUse || '') || (box.path.toUpperCase() === 'INBOX' ? 'INBOX' : '');
        if (mapped) {
          if (seen.has(mapped)) continue;
          seen.add(mapped);
          const name = mapped === 'ALL' ? 'ALL MAIL' : mapped;
          labels.push({ id: mapped, name, type: 'system' });
        } else if (!box.path.startsWith('[Gmail]') && !box.path.startsWith('[Google Mail]')) {
          if (seen.has(`user:${box.path}`)) continue;
          seen.add(`user:${box.path}`);
          labels.push({ id: box.path, name: box.path, type: 'user' });
        }
      }
      return labels.sort((a, b) => {
        if (a.type !== b.type) return a.type === 'system' ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
    }, 'Could not list Gmail labels.');
  }

  async downloadAttachment(input: { messageId: string; attachmentId: string; filename?: string }) {
    const loaded = await this.loadMessage(input.messageId);
    const match = /^att-(\d+)$/.exec(String(input.attachmentId || '').trim());
    if (!match) {
      throw new GmailError('That attachment ID is not valid. Call gmail_read_message again and use the attachmentId it shows (for example "att-0").');
    }
    const file = loaded.attachments[Number(match[1])];
    if (!file) throw new GmailError('Attachment not found on that message. Call gmail_read_message to see the attachment list.');
    const safeName = sanitizeHeaderValue(input.filename || file.filename || 'attachment.bin')
      .replace(/[^A-Za-z0-9._ -]+/g, '_')
      .replace(/^\.+/, '')
      .slice(0, 120) || 'attachment.bin';
    const filename = `gmail-${Date.now()}-${safeName}`;
    const filePath = path.join(DOWNLOADS_DIR, filename);
    fs.writeFileSync(filePath, file.content);
    return { filename, relativePath: relativeToRoot(filePath), bytes: file.content.length };
  }
}
