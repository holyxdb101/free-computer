import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

// Minimal JPEG-like bytes (SOI + APP0 + EOI + padding) so the size check passes.
function fakeJpeg(): Buffer {
  const header = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
  return Buffer.concat([header, Buffer.alloc(1200, 0x2a), Buffer.from([0xff, 0xd9])]);
}

type Mode = 'retry' | 'busy' | 'fatal' | 'promo';
let mode: Mode = 'retry';
let call = 0;
const requests: { url: string; authorization?: string }[] = [];
let tempData = '';
let server: http.Server;
let generateFreeImage: typeof import('../src/server/image').generateFreeImage;

const FREE_LIMIT_MESSAGE =
  'Free limit reached: 1 image every 45 seconds per network. Retry after 1s, or get unlimited images with an API key.';

before(async () => {
  tempData = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-image-test-'));
  server = http.createServer((req, res) => {
    requests.push({ url: req.url || '', authorization: req.headers.authorization });
    call += 1;
    if (mode === 'fatal') {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 400, error: { message: 'Prompt was rejected by the provider.' } }));
      return;
    }
    if (mode === 'promo') {
      res.writeHead(402, { 'Content-Type': 'image/jpeg', 'Retry-After': '1' });
      res.end(fakeJpeg());
      return;
    }
    if (mode === 'busy' || call === 1) {
      res.writeHead(402, { 'Content-Type': 'application/json', 'Retry-After': '1' });
      res.end(JSON.stringify({ status: 402, success: false, error: { code: 'FREE_LIMIT', message: FREE_LIMIT_MESSAGE } }));
      return;
    }
    if (call === 2) {
      res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '1' });
      res.end(
        JSON.stringify({
          status: 503,
          error: { code: 'SERVICE_UNAVAILABLE', message: 'The Classic API is at its limit right now. Retry after 1s, or get full access.' },
        }),
      );
      return;
    }
    res.writeHead(200, { 'Content-Type': 'image/jpeg' });
    res.end(fakeJpeg());
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  process.env.POLLINATIONS_IMAGE_BASE_URL = `http://127.0.0.1:${address.port}`;
  process.env.DATA_DIR = tempData;
  ({ generateFreeImage } = await import('../src/server/image'));
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  delete process.env.POLLINATIONS_IMAGE_BASE_URL;
  fs.rmSync(tempData, { recursive: true, force: true });
});

test('generateFreeImage retries when rate-limited and saves the image', async () => {
  mode = 'retry';
  call = 0;
  requests.length = 0;
  const started = Date.now();
  const image = await generateFreeImage('a small orange robot reading a book', 768, 768);
  const elapsed = Date.now() - started;
  assert.equal(call, 3, 'should retry twice before succeeding');
  assert.ok(elapsed >= 2500, `should wait for both Retry-After delays (waited ${elapsed}ms)`);
  assert.equal(image.mime, 'image/jpeg');
  assert.equal(image.width, 768);
  assert.equal(image.height, 768);
  assert.ok(image.bytes > 500);
  assert.match(image.filename, /^image-\d+\.jpg$/);
  const savedPath = path.join(tempData, 'outputs', image.filename);
  assert.ok(fs.existsSync(savedPath), 'image file should be saved in outputs');
  assert.equal(requests.length, 3);
  assert.match(requests[0].url, /^\/prompt\/a%20small%20orange%20robot%20reading%20a%20book\?/);
  assert.equal(requests[0].authorization, undefined, 'free Classic API needs no key');
  assert.ok(!/nologo/.test(requests[0].url), 'free tier watermark cannot be disabled');
  // The same prompt URL (same seed) is retried.
  assert.equal(requests[1].url, requests[0].url);
  assert.equal(requests[2].url, requests[0].url);
  // Requested dimensions are clamped to the supported range.
  assert.match(requests[0].url, /width=768/);
  assert.match(requests[0].url, /height=768/);
});

test('generateFreeImage gives a short honest error when the service stays busy', async () => {
  mode = 'busy';
  call = 0;
  requests.length = 0;
  await assert.rejects(
    () => generateFreeImage('a busy test prompt', 512, 512),
    (err: any) => {
      assert.match(err.message, /busy or rate-limited \(HTTP 402/);
      assert.match(err.message, /45 seconds per network/);
      return true;
    },
  );
  assert.equal(requests.length, 5, 'should stop after five attempts');
});

test('a 402 notice image is reported cleanly, without binary image data', async () => {
  mode = 'promo';
  call = 0;
  requests.length = 0;
  await assert.rejects(
    () => generateFreeImage('a promo notice test', 512, 512),
    (err: any) => {
      assert.match(err.message, /busy or rate-limited \(HTTP 402: free limit notice\)/);
      assert.ok(!/JFIF/.test(err.message), 'error text must not contain image bytes');
      assert.ok(err.message.length < 500, 'error text should stay short');
      return true;
    },
  );
  assert.equal(requests.length, 5);
});

test('generateFreeImage does not retry non-busy client errors', async () => {
  mode = 'fatal';
  call = 0;
  requests.length = 0;
  await assert.rejects(
    () => generateFreeImage('a rejected prompt', 512, 512),
    (err: any) => {
      assert.match(err.message, /HTTP 400: Prompt was rejected by the provider/);
      return true;
    },
  );
  assert.equal(requests.length, 1);
});
