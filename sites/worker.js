// Freebuff Sites Worker for Free Computer.
//
// The Free Computer backend (Express, Socket.IO, Playwright Chromium, sandbox
// terminal, Gmail) needs Node and a real browser, so it cannot run on Workers.
// It runs on Render (several free accounts work together): this Worker serves
// the built web UI from static assets, forwards the backend routes (API, MCP,
// Socket.IO, health, previews, Google OAuth callback) to the active backend,
// and switches to a warm standby backend automatically when the active one is
// unhealthy (for example during a deploy or restart). It also stores the cloud
// backup in this site's R2 bucket (binding FILES).

const DEFAULT_LEADER = 'fc2';
// Warm backends first (kept awake by the keep-alive pinger), the original one last.
const DEFAULT_BACKENDS = [
  { id: 'fc2', url: 'https://free-computer-2.onrender.com' },
  { id: 'fc3', url: 'https://free-computer-3.onrender.com' },
  { id: 'fc1', url: 'https://free-computer.onrender.com' },
];

// ---------------------------------------------------------------- Cloud backup
// The Node app saves settings, Gmail tokens, memory, workspace files, uploads
// and outputs here through /sync, so they survive restarts and redeploys of a
// free host. Every request must carry the app access key in a Bearer
// Authorization header; the key is stored as the Worker secret SYNC_KEY.
const SNAPSHOT_KEY = 'free-computer/latest.json';
const BACKUP_PREFIX = 'free-computer/backup-';
const BACKUP_KEEP = 5;
const LEADER_KEY = 'free-computer/leader.json';
const MAX_SNAPSHOT_BYTES = 24 * 1024 * 1024;

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function safeEqualText(a, b) {
  const left = String(a || '');
  const right = String(b || '');
  if (!left || !right || left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i++) diff |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return diff === 0;
}

function isSyncAuthorized(request, env) {
  const expected = String((env && env.SYNC_KEY) || '');
  if (!expected) return false;
  const header = String(request.headers.get('authorization') || '');
  const token = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
  return safeEqualText(token, expected);
}

async function handleSync(request, env, url) {
  if (!env || !env.FILES) {
    return jsonResponse({ error: 'Cloud storage is not attached to this deployment yet. Deploy the site again.' }, 503);
  }
  if (!env.SYNC_KEY) {
    return jsonResponse({ error: 'Cloud backup is not configured: the Worker secret SYNC_KEY is missing.' }, 503);
  }
  if (!isSyncAuthorized(request, env)) {
    return jsonResponse({ error: 'Unauthorized.' }, 401);
  }

  if (url.pathname === '/sync/leader' && request.method === 'GET') {
    const backends = backendList(env);
    const leader = await getLeaderId(env, backends);
    return jsonResponse({ ok: true, leader, backends: backends.map((item) => item.id) });
  }

  if (url.pathname === '/sync/status' && request.method === 'GET') {
    const head = await env.FILES.head(SNAPSHOT_KEY);
    const backups = await env.FILES.list({ prefix: BACKUP_PREFIX, limit: 100 });
    return jsonResponse({
      ok: true,
      exists: Boolean(head),
      savedAt: head ? head.uploaded.toISOString() : null,
      bytes: head ? head.size : 0,
      backups: backups.objects.map((item) => item.key.slice(BACKUP_PREFIX.length)).sort(),
    });
  }

  if (url.pathname === '/sync' && request.method === 'GET') {
    const object = await env.FILES.get(SNAPSHOT_KEY);
    if (!object) return jsonResponse({ error: 'No saved snapshot yet.' }, 404);
    return new Response(object.body, {
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    });
  }

  if (url.pathname === '/sync' && request.method === 'PUT') {
    const text = await request.text();
    if (text.length > MAX_SNAPSHOT_BYTES) {
      return jsonResponse({ error: 'Snapshot is too large. The limit is 24 MB.' }, 413);
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return jsonResponse({ error: 'Snapshot must be JSON.' }, 400);
    }
    if (!parsed || typeof parsed !== 'object' || typeof parsed.files !== 'object' || parsed.files === null) {
      return jsonResponse({ error: 'Snapshot is missing its files object.' }, 400);
    }
    const savedAt = new Date().toISOString();
    await env.FILES.put(SNAPSHOT_KEY, text, { httpMetadata: { contentType: 'application/json' } });
    // Keep one backup copy per day and prune the oldest ones.
    const day = savedAt.slice(0, 10);
    await env.FILES.put(`${BACKUP_PREFIX}${day}.json`, text, { httpMetadata: { contentType: 'application/json' } });
    const list = await env.FILES.list({ prefix: BACKUP_PREFIX, limit: 1000 });
    const keys = list.objects.map((item) => item.key).sort();
    for (const oldKey of keys.slice(0, Math.max(0, keys.length - BACKUP_KEEP))) {
      await env.FILES.delete(oldKey);
    }
    return jsonResponse({
      ok: true,
      savedAt,
      bytes: text.length,
      files: Object.keys(parsed.files).length,
    });
  }

  return jsonResponse({ error: 'Method not allowed.' }, 405);
}

// ------------------------------------------------------------- Backend pool
// Authored order: env.UPSTREAM_URL (local dev) -> env.BACKENDS (JSON) -> default pool.
function backendList(env) {
  if (env && env.UPSTREAM_URL) {
    return [{ id: 'upstream', url: String(env.UPSTREAM_URL).replace(/\/+$/, '') }];
  }
  if (env && env.BACKENDS) {
    try {
      const parsed = JSON.parse(String(env.BACKENDS));
      if (Array.isArray(parsed)) {
        const list = parsed
          .filter((item) => item && typeof item.url === 'string' && /^https?:\/\//.test(item.url))
          .map((item) => ({ id: String(item.id || item.url), url: String(item.url).replace(/\/+$/, '') }));
        if (list.length) return list;
      }
    } catch {
      // Fall through to the default pool.
    }
  }
  return DEFAULT_BACKENDS;
}

const healthCache = new Map();
let leaderCache = { id: null, backendsKey: '', at: 0 };
const HEALTH_TTL_MS = 15_000;
const LEADER_TTL_MS = 10_000;

function backendsKeyOf(backends) {
  return backends.map((item) => `${item.id}=${item.url}`).join(',');
}

async function getLeaderId(env, backends) {
  if (backends.length === 1) return backends[0].id;
  const key = backendsKeyOf(backends);
  const now = Date.now();
  if (leaderCache.id && leaderCache.backendsKey === key && now - leaderCache.at < LEADER_TTL_MS && backends.some((item) => item.id === leaderCache.id)) {
    return leaderCache.id;
  }
  let leader = '';
  try {
    if (env && env.FILES) {
      const object = await env.FILES.get(LEADER_KEY);
      if (object) {
        const data = JSON.parse(await object.text());
        if (data && typeof data.id === 'string' && backends.some((item) => item.id === data.id)) leader = data.id;
      }
    }
  } catch {
    // Fall back to the first backend in the list.
  }
  if (!leader) leader = backends[0].id;
  leaderCache = { id: leader, backendsKey: key, at: now };
  return leader;
}

async function setLeaderId(env, id, backends) {
  leaderCache = { id, backendsKey: backends ? backendsKeyOf(backends) : '', at: Date.now() };
  try {
    if (env && env.FILES) {
      await env.FILES.put(LEADER_KEY, JSON.stringify({ id, at: new Date().toISOString() }));
    }
  } catch {
    // Leader record is best effort; routing still uses the in-memory choice.
  }
}

async function probeBackend(backend) {
  if (backend.id === 'upstream') return true;
  const now = Date.now();
  const cached = healthCache.get(backend.url);
  if (cached && now - cached.at < HEALTH_TTL_MS) return cached.ok;
  let ok = false;
  try {
    const res = await fetch(`${backend.url}/health`, {
      signal: AbortSignal.timeout(4000),
      headers: { 'cache-control': 'no-cache' },
    });
    ok = res.status === 200;
    try {
      await res.body?.cancel();
    } catch {
      // Body already closed.
    }
  } catch {
    ok = false;
  }
  healthCache.set(backend.url, { ok, at: Date.now() });
  return ok;
}

function markBackend(backend, ok) {
  healthCache.set(backend.url, { ok, at: Date.now() });
}

// Pick the active (leader) backend if it is healthy; otherwise the first healthy
// standby. The choice is saved in R2 so every Worker isolate and the backend
// snapshot writer agree on which backend is active.
async function pickBackends(env, preferred) {
  const backends = backendList(env);
  if (backends.length === 1) return { candidates: backends, leaderId: backends[0].id, backends };
  const leaderId = preferred || (await getLeaderId(env, backends));
  const ordered = [
    ...backends.filter((item) => item.id === leaderId),
    ...backends.filter((item) => item.id !== leaderId),
  ];
  for (let i = 0; i < ordered.length; i++) {
    if (await probeBackend(ordered[i])) {
      if (ordered[i].id !== leaderId) await setLeaderId(env, ordered[i].id, backends);
      const candidates = [...ordered.slice(i), ...ordered.slice(0, i)];
      return { candidates, leaderId: ordered[i].id, backends };
    }
  }
  // Nothing answered the quick health check: the current leader may simply be
  // waking up, so try it first and the rest after it.
  return { candidates: ordered, leaderId, backends };
}

function isBackendPath(pathname) {
  return (
    pathname === '/api' ||
    pathname.startsWith('/api/') ||
    pathname === '/mcp' ||
    pathname.startsWith('/mcp/') ||
    pathname.startsWith('/socket.io') ||
    pathname === '/health' ||
    pathname.startsWith('/preview/') ||
    pathname.startsWith('/auth/google/') ||
    pathname.startsWith('/auth/mcp-gd/')
  );
}

function forwardedHeaders(request, url) {
  const headers = new Headers(request.headers);
  headers.delete('host');
  headers.delete('connection');
  headers.delete('keep-alive');
  headers.delete('transfer-encoding');
  headers.delete('te');
  headers.delete('trailer');
  headers.delete('upgrade');
  headers.delete('accept-encoding');
  headers.delete('x-real-ip');
  headers.delete('x-forwarded-host');
  headers.delete('x-forwarded-proto');
  headers.delete('x-forwarded-for');
  headers.set('x-forwarded-host', url.host);
  headers.set('x-forwarded-proto', url.protocol.replace(':', ''));
  return headers;
}

function targetUrl(base, incomingUrl) {
  return new URL(incomingUrl.pathname + incomingUrl.search, `${base.replace(/\/+$/, '')}/`);
}

async function proxyWebSocket(request, target, incomingUrl) {
  // Keep the WebSocket handshake headers (Upgrade, Sec-WebSocket-*) for the upstream request.
  const upgradeHeaders = new Headers(request.headers);
  upgradeHeaders.delete('host');
  upgradeHeaders.delete('x-forwarded-host');
  upgradeHeaders.delete('x-forwarded-proto');
  upgradeHeaders.delete('x-forwarded-for');
  upgradeHeaders.set('x-forwarded-host', incomingUrl.host);
  upgradeHeaders.set('x-forwarded-proto', incomingUrl.protocol.replace(':', ''));
  let upstreamResponse;
  try {
    upstreamResponse = await fetch(target.toString(), { method: 'GET', headers: upgradeHeaders });
  } catch (error) {
    return new Response(`Could not reach the app server for the live connection: ${error && error.message ? error.message : error}`, {
      status: 502,
    });
  }
  const upstream = upstreamResponse.webSocket;
  if (!upstream) {
    try {
      await upstreamResponse.body?.cancel();
    } catch {
      // Ignore.
    }
    return new Response('The app server did not accept the WebSocket connection.', { status: 502 });
  }
  const pair = new WebSocketPair();
  const client = pair[0];
  const server = pair[1];
  server.accept();
  upstream.accept();

  const closeQuietly = (socket, code, reason) => {
    try {
      socket.close(code, reason);
    } catch {
      // Socket already closed.
    }
  };

  server.addEventListener('message', (event) => {
    try {
      upstream.send(event.data);
    } catch {
      closeQuietly(upstream, 1011, 'relay failed');
    }
  });
  upstream.addEventListener('message', (event) => {
    try {
      server.send(event.data);
    } catch {
      closeQuietly(server, 1011, 'relay failed');
    }
  });
  server.addEventListener('close', (event) => closeQuietly(upstream, event.code, event.reason));
  upstream.addEventListener('close', (event) => closeQuietly(server, event.code, event.reason));
  server.addEventListener('error', () => closeQuietly(upstream, 1011, 'relay error'));
  upstream.addEventListener('error', () => closeQuietly(server, 1011, 'upstream error'));

  return new Response(null, { status: 101, webSocket: client });
}

async function proxy(request, env, url) {
  const { candidates, leaderId, backends } = await pickBackends(env);
  const isWebSocket = String(request.headers.get('upgrade') || '').toLowerCase() === 'websocket';

  if (isWebSocket) {
    let lastError = null;
    for (const backend of candidates) {
      const response = await proxyWebSocket(request, targetUrl(backend.url, url), url);
      if (response.status === 101) {
        markBackend(backend, true);
        if (backend.id !== leaderId) await setLeaderId(env, backend.id, backends);
        return response;
      }
      markBackend(backend, false);
      lastError = response;
    }
    return lastError || new Response('No app server is available right now.', { status: 502 });
  }

  const method = request.method;
  const hasBody = method !== 'GET' && method !== 'HEAD';
  const bodyBuffer = hasBody ? await request.arrayBuffer() : undefined;
  let lastNetworkError = null;
  let lastResponse = null;

  for (let index = 0; index < candidates.length; index++) {
    const backend = candidates[index];
    const isLast = index === candidates.length - 1;
    let response;
    try {
      response = await fetch(targetUrl(backend.url, url).toString(), {
        method,
        headers: forwardedHeaders(request, url),
        redirect: 'manual',
        body: hasBody ? bodyBuffer : undefined,
      });
    } catch (error) {
      markBackend(backend, false);
      lastNetworkError = error;
      continue;
    }
    // A 502/503/504 from the edge usually means the instance is asleep, restarting
    // or failed. Try the next backend right away and remember this one as unhealthy.
    if ((response.status === 502 || response.status === 503 || response.status === 504) && !isLast) {
      markBackend(backend, false);
      try {
        await response.body?.cancel();
      } catch {
        // Ignore.
      }
      lastResponse = null;
      continue;
    }
    if (response.status < 500) markBackend(backend, true);
    if (backend.id !== leaderId) await setLeaderId(env, backend.id, backends);
    const headers = new Headers(response.headers);
    headers.delete('connection');
    headers.delete('keep-alive');
    headers.delete('transfer-encoding');
    headers.delete('upgrade');
    headers.set('x-fc-backend', backend.id);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  if (lastNetworkError) {
    const sleeping = 'The Free Computer server may be waking up. Wait about a minute and try again.';
    return new Response(
      JSON.stringify({ error: `${sleeping} (${lastNetworkError && lastNetworkError.message ? lastNetworkError.message : 'network error'})` }),
      { status: 502, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } },
    );
  }
  if (lastResponse) return lastResponse;
  return new Response(JSON.stringify({ error: 'All Free Computer backends are restarting. Try again in a moment.' }), {
    status: 503,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/sync' || url.pathname === '/sync/status' || url.pathname === '/sync/leader') {
      return handleSync(request, env, url);
    }
    if (isBackendPath(url.pathname)) {
      return proxy(request, env, url);
    }
    // Static files and SPA routes come from the uploaded build output.
    return env.ASSETS.fetch(request);
  },
};
