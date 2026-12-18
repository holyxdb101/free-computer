/**
 * Peer keep-alive: pings the URLs in PEER_URLS every few minutes so free Render
 * instances do not spin down after 15 minutes without traffic. Used by the
 * always-on backends to keep the tiny pinger service awake; the pinger wakes
 * the backends in return. No-op when PEER_URLS is not set.
 */

const PEER_URLS = (process.env.PEER_URLS || '')
  .split(',')
  .map((value) => value.trim().replace(/\/+$/, ''))
  .filter((value) => /^https?:\/\//.test(value));
const PEER_INTERVAL_MS = Math.max(60_000, Number(process.env.PEER_INTERVAL_MS) || 5 * 60_000);

let timer: NodeJS.Timeout | null = null;

async function pingPeers(): Promise<void> {
  await Promise.all(
    PEER_URLS.map(async (base) => {
      try {
        await fetch(`${base}/health`, { signal: AbortSignal.timeout(20_000), headers: { 'cache-control': 'no-cache' } });
      } catch {
        // Keep-alive is best effort; the next round tries again.
      }
    }),
  );
}

export function startPeerKeepalive(): void {
  if (!PEER_URLS.length || timer) return;
  console.log(`[keepalive] Peer pings on: ${PEER_URLS.join(', ')}`);
  void pingPeers();
  timer = setInterval(() => void pingPeers(), PEER_INTERVAL_MS);
  timer.unref?.();
}
