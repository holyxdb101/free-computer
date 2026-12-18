import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { OUTPUTS_DIR, relativeToRoot } from './config';

// Stay under the 60-second default timeout used by MCP clients.
const MAX_WAIT_MS = 46_000;
const MAX_ATTEMPTS = 5;
const IMAGE_API_BASE = (process.env.POLLINATIONS_IMAGE_BASE_URL || 'https://image.pollinations.ai').replace(/\/+$/, '');

export interface GeneratedImage {
  filename: string;
  relativePath: string;
  mime: string;
  data: string;
  bytes: number;
  width: number;
  height: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseImageError(rawBody: string): string {
  try {
    const parsed = JSON.parse(rawBody);
    const raw = parsed?.error?.message || parsed?.error || parsed?.message || '';
    const message = String(raw).replace(/\s+/g, ' ').trim();
    return message.split(/\.\s*Retry after|, or get unlimited|, or get full access/i)[0].slice(0, 200);
  } catch {
    return rawBody.replace(/[^\x20-\x7E]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160);
  }
}

/**
 * Generates an image with Pollinations' free, keyless Classic API (Sana model).
 * The free route is limited to roughly one image every 45 seconds per network IP,
 * scales output to fit within 768x768, and adds a small Pollinations wordmark.
 * When the service says to wait (HTTP 402/429/503 with retry-after), this function
 * waits and retries within a bounded time budget.
 */
export async function generateFreeImage(prompt: string, width: number, height: number): Promise<GeneratedImage> {
  const cleanPrompt = prompt.replace(/\s+/g, ' ').trim().slice(0, 900);
  if (!cleanPrompt) throw new Error('The image prompt is empty.');

  const w = Math.min(1024, Math.max(256, Math.round(Number(width) || 768)));
  const h = Math.min(1024, Math.max(256, Math.round(Number(height) || 768)));
  const params = new URLSearchParams({
    width: String(w),
    height: String(h),
    seed: String(crypto.randomInt(1, 2_000_000_000)),
  });
  const url = `${IMAGE_API_BASE}/prompt/${encodeURIComponent(cleanPrompt)}?${params.toString()}`;

  const startedAt = Date.now();
  let lastStatus = 0;
  let lastDetail = '';
  let retryAfterSeconds = 10;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    let response: Response;
    try {
      response = await fetch(url, {
        signal: AbortSignal.timeout(150_000),
        headers: { Accept: 'image/*' },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(`Could not reach the free image service: ${message}`);
    }

    const contentType = (response.headers.get('content-type') || '').toLowerCase();
    if (response.ok && contentType.startsWith('image/')) {
      const buffer = Buffer.from(await response.arrayBuffer());
      if (buffer.length < 500) {
        throw new Error('The free image service returned an empty image. Try again.');
      }
      const mime = contentType.split(';')[0].trim();
      const ext = mime.includes('png') ? 'png' : mime.includes('webp') ? 'webp' : 'jpg';
      const filename = `image-${Date.now()}.${ext}`;
      const filePath = path.join(OUTPUTS_DIR, filename);
      fs.writeFileSync(filePath, buffer);
      return {
        filename,
        relativePath: relativeToRoot(filePath),
        mime,
        data: buffer.toString('base64'),
        bytes: buffer.length,
        width: w,
        height: h,
      };
    }

    lastStatus = response.status;
    const rawBody = await response.text().catch(() => '');
    // Pollinations sends an image (a "Free limit reached" notice) with HTTP 402.
    // Never put raw image bytes into the error message.
    lastDetail = contentType.startsWith('image/')
      ? response.status === 402
        ? 'free limit notice'
        : 'service busy notice'
      : parseImageError(rawBody);
    const retryHeader = Number(response.headers.get('retry-after') || 0);
    retryAfterSeconds = Number.isFinite(retryHeader) && retryHeader > 0 ? Math.min(90, Math.max(1, Math.ceil(retryHeader))) : 10;

    const busy = [402, 429, 502, 503, 504].includes(response.status);
    if (!busy) {
      throw new Error(`The free image service returned HTTP ${response.status}${lastDetail ? `: ${lastDetail}` : ''}. Try a different prompt.`);
    }

    const waitMs = (retryAfterSeconds + 0.5) * 1000;
    const elapsed = Date.now() - startedAt;
    if (attempt >= MAX_ATTEMPTS || elapsed + waitMs > MAX_WAIT_MS) break;
    await sleep(waitMs);
  }

  const seconds = Math.max(1, Math.min(retryAfterSeconds, 90));
  throw new Error(
    `The free image service is still busy or rate-limited (HTTP ${lastStatus}${lastDetail ? `: ${lastDetail}` : ''}). The free tier allows about one image every 45 seconds per network, and shared or cloud networks are often busy. Try again in about ${seconds} seconds, ask me to use a free image generator in the browser instead, or try again later.`,
  );
}
