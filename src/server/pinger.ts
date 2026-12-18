import http from 'node:http';

/**
 * Tiny keep-alive service ("the pinger"). Runs on its own free Render instance
 * (start command: npm run pinger) and requests /health on the app backends in
 * PING_URLS every few minutes so they stay warm and never hit the 15-minute
 * free-tier spin-down. The backends ping this service back through PEER_URLS,
 * so every service in the group stays awake. It uses almost no memory or CPU.
 */

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const PING_URLS = (process.env.PING_URLS || '')
  .split(',')
  .map((value) => value.trim().replace(/\/+$/, ''))
  .filter((value) => /^https?:\/\//.test(value));
const INTERVAL_MS = Math.max(60_000, Number(process.env.PING_INTERVAL_MS) || 4 * 60_000);

let lastPingAt: string | null = null;
let lastResults: Record<string, number | string> = {};

async function pingAll(): Promise<void> {
  const results: Record<string, number | string> = {};
  await Promise.all(
    PING_URLS.map(async (base) => {
      try {
        const res = await fetch(`${base}/health`, { signal: AbortSignal.timeout(25_000), headers: { 'cache-control': 'no-cache' } });
        results[base] = res.status;
      } catch (err) {
        results[base] = err instanceof Error ? err.name : 'error';
      }
    }),
  );
  lastResults = results;
  lastPingAt = new Date().toISOString();
  console.log(`[pinger] ${lastPingAt} ${JSON.stringify(results)}`);
}

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(
    JSON.stringify({
      ok: true,
      role: 'pinger',
      targets: PING_URLS,
      intervalSeconds: Math.round(INTERVAL_MS / 1000),
      lastPingAt,
      lastResults,
    }),
  );
});

server.listen(PORT, HOST, () => {
  console.log(`Free Computer keep-alive pinger on ${HOST}:${PORT} -> ${PING_URLS.join(', ') || '(no targets)'}`);
  void pingAll();
  const timer = setInterval(() => void pingAll(), INTERVAL_MS);
  timer.unref?.();
});
