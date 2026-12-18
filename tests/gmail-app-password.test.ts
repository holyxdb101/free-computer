import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let tempData = '';
let imap: typeof import('../src/server/gmail-imap');
let gmail: typeof import('../src/server/gmail');

before(async () => {
  tempData = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-gmail-test-'));
  process.env.DATA_DIR = tempData;
  imap = await import('../src/server/gmail-imap');
  gmail = await import('../src/server/gmail');
});

after(() => {
  if (tempData) fs.rmSync(tempData, { recursive: true, force: true });
});

test('app-password input is validated and spaces or dashes are removed', () => {
  assert.equal(imap.normalizeAppPassword('abcd efgh ijkl mnop'), 'abcdefghijklmnop');
  assert.equal(imap.normalizeAppPassword('abcd-efgh-ijkl-mnop'), 'abcdefghijklmnop');
  assert.equal(imap.normalizeGmailAddress('  Person@Example.COM '), 'person@example.com');

  const good = imap.validateAppPasswordInput(' Person@Gmail.com ', 'abcd efgh ijkl mnop');
  assert.deepEqual(good, { email: 'person@gmail.com', appPassword: 'abcdefghijklmnop' });

  assert.throws(() => imap.validateAppPasswordInput('not-an-email', 'abcdefghijklmnop'), /full Gmail address/);
  assert.throws(() => imap.validateAppPasswordInput('person@gmail.com', ''), /16-character app password/);
  assert.throws(() => imap.validateAppPasswordInput('person@gmail.com', 'my normal Google password'), /16 letters or numbers/);
  assert.throws(() => imap.validateAppPasswordInput('person@gmail.com', 'short'), /16 letters or numbers/);
  assert.throws(() => imap.validateAppPasswordInput('person@gmail.com', 'abcde fghij klmno'), /16 letters or numbers/);
});

test('IMAP message IDs round-trip mailbox names and UIDs', () => {
  const id = imap.encodeImapMessageId('[Gmail]/Sent Mail', 98765);
  assert.match(id, /^ap\./);
  assert.deepEqual(imap.decodeImapMessageId(id), { mailbox: '[Gmail]/Sent Mail', uid: 98765 });
  assert.equal(imap.decodeImapMessageId('plain-gmail-api-id'), null);
  assert.equal(imap.decodeImapMessageId('ap.bad.0'), null);
  assert.equal(imap.decodeImapMessageId('ap.bad.notanumber'), null);
});

test('GmailImapService starts disconnected and reports a clear error without network access', async () => {
  const service = new imap.GmailImapService();
  assert.equal(service.hasCredentials(), false);
  assert.equal(service.getEmail(), '');
  await assert.rejects(() => service.listMessages({ query: 'is:unread' }), /Gmail is not connected/);
  await assert.rejects(() => service.getMessage('ap.INBOX.1'), /Gmail is not connected/);
  await assert.rejects(() => service.connect('not-an-email', 'abcdefghijklmnop'), /full Gmail address/);
});

test('GmailService combines app-password and OAuth status reporting', async () => {
  const service = new gmail.GmailService();
  const initial = await service.getAccount();
  assert.equal(initial.connected, false);
  assert.equal(service.hasAppPassword(), false);
  assert.equal(service.appPasswordEmail(), '');
  await service.connectAppPassword; // method exists for the quick-connect route
  assert.equal(typeof service.connectAppPassword, 'function');
  await service.disconnect();
});
