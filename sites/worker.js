// Freebuff Sites Worker for Free Computer.
//
// The Free Computer backend (Express, Socket.IO, Playwright Chromium, sandbox
// terminal, Gmail) needs Node and a real browser, so it cannot run on Workers.
// It runs on Render (https://free-computer.onrender.com). This Worker serves the
// built web UI from static assets and forwards the backend routes (API, MCP,
// Socket.IO, health, previews, Google OAuth callback) to that server.

const DEFAULT_UPSTREAM = 'https://free-computer.onrender.com';

// ---------------------------------------------------------------- Cloud backup
// The Node app saves settings, Gmail tokens, workspace files, uploads and
// outputs here through /sync, so they survive restarts and redeploys of a free
// host. Data lives in this site's R2 bucket (binding FILES). Every request must
// carry the app access key in a Bearer Authorization header; the key is stored
// as the Worker secret SYNC_KEY.
const SNAPSHOT_KEY = 'free-computer/latest.json';
const BACKUP_PREFIX = 'free-computer/backup-';
const BACKUP_KEEP = 5;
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

function upstreamBase(env) {
  return String((env && env.UPSTREAM_URL) || DEFAULT_UPSTREAM).replace(/\/+$/, '');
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
    pathname.startsWith('/auth/google/')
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
  const target = new URL(url.pathname + url.search, upstreamBase(env));
  const isWebSocket = String(request.headers.get('upgrade') || '').toLowerCase() === 'websocket';

  if (isWebSocket) {
    return proxyWebSocket(request, target, url);
  }

  const init = {
    method: request.method,
    headers: forwardedHeaders(request, url),
    redirect: 'manual',
  };
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    init.body = request.body;
  }

  let response;
  try {
    response = await fetch(target.toString(), init);
  } catch (error) {
    const sleeping = 'The Free Computer server may be waking up. Wait about a minute and try again.';
    return new Response(
      JSON.stringify({ error: `${sleeping} (${error && error.message ? error.message : 'network error'})` }),
      { status: 502, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } },
    );
  }

  const headers = new Headers(response.headers);
  headers.delete('connection');
  headers.delete('keep-alive');
  headers.delete('transfer-encoding');
  headers.delete('upgrade');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/sync' || url.pathname === '/sync/status') {
      return handleSync(request, env, url);
    }
    if (isBackendPath(url.pathname)) {
      return proxy(request, env, url);
    }
    // Static files and SPA routes come from the uploaded build output.
    return env.ASSETS.fetch(request);
  },
};
