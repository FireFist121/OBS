/**
 * Zero-dependency website & live-sync server for the OBS Goal & QR Overlay.
 * Works locally (http://127.0.0.1:3456) and on Render.com (0.0.0.0:$PORT).
 *
 * Security model:
 * - overlay.html, GET /api/health, GET /api/state, and GET /api/events are public
 *   so OBS Studio Browser Source can render unattended on stream.
 * - Admin actions (POST /api/state, POST /api/command, GET /api/sessions,
 *   POST /api/logout-all) require an authenticated session cookie.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3456;
const HOST = process.env.HOST || '0.0.0.0';
const ROOT = __dirname;
const STATE_FILE = path.join(ROOT, 'overlay-state.json');

const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || 'FF@Mail.com').trim();
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'obs_FF';
const COOKIE_NAME = 'obs_admin_session';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml'
};

let savedState = { settings: null };
try {
  if (fs.existsSync(STATE_FILE)) {
    savedState = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) || { settings: null };
  }
} catch (_) {
  savedState = { settings: null };
}

/* Active authenticated sessions: token -> session metadata */
const sessions = new Map();
const sseClients = new Set();

function broadcastSse(payload) {
  const data = `data: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(data);
    } catch (_) {
      sseClients.delete(res);
    }
  }
}

// Keep SSE connections alive through Render / Nginx reverse proxies
const heartbeatTimer = setInterval(() => {
  const now = Date.now();
  for (const [token, sess] of sessions.entries()) {
    if (now - sess.createdAt > SESSION_TTL_MS) {
      sessions.delete(token);
    }
  }
  for (const res of sseClients) {
    try {
      res.write(': keepalive\n\n');
    } catch (_) {
      sseClients.delete(res);
    }
  }
}, 25000);

function sendJson(res, status, obj, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders
  });
  res.end(JSON.stringify(obj));
}

function parseCookies(req) {
  const header = req.headers.cookie || '';
  const out = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        out[key] = decodeURIComponent(val);
      } catch (_) {
        out[key] = val;
      }
    }
  }
  return out;
}

function getSessionFromReq(req) {
  const cookies = parseCookies(req);
  const token = cookies[COOKIE_NAME];
  if (!token) return null;
  const sess = sessions.get(token);
  if (!sess) return null;
  if (Date.now() - sess.createdAt > SESSION_TTL_MS) {
    sessions.delete(token);
    return null;
  }
  sess.lastSeen = Date.now();
  return { token, sess };
}

function isHttpsReq(req) {
  const proto = String(req.headers['x-forwarded-proto'] || '').toLowerCase();
  return proto === 'https' || Boolean(req.socket && req.socket.encrypted);
}

function buildSessionCookie(req, token, maxAgeSeconds) {
  const parts = [
    `${COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSeconds}`
  ];
  if (isHttpsReq(req)) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

function safeEqualText(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function summarizeUserAgent(ua) {
  const s = String(ua || 'Browser');
  let browser = 'Browser';
  if (/Edg\//i.test(s)) browser = 'Edge';
  else if (/Chrome\//i.test(s)) browser = 'Chrome';
  else if (/Firefox\//i.test(s)) browser = 'Firefox';
  else if (/Safari\//i.test(s)) browser = 'Safari';
  else if (/OBS/i.test(s)) browser = 'OBS Browser';

  let os = 'Device';
  if (/Windows/i.test(s)) os = 'Windows';
  else if (/Android/i.test(s)) os = 'Android';
  else if (/iPhone|iPad/i.test(s)) os = 'iOS';
  else if (/Mac OS/i.test(s)) os = 'macOS';
  else if (/Linux/i.test(s)) os = 'Linux';

  return `${browser} on ${os}`;
}

function readJsonBody(req, limitBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > limitBytes) {
        reject(new Error('Payload too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const urlPath = (req.url || '/').split('?')[0];

  /* =====================================================================
     PUBLIC ENDPOINTS (Health + Overlay State & SSE)
     ===================================================================== */
  if (req.method === 'GET' && urlPath === '/api/health') {
    return sendJson(res, 200, { ok: true, obsOverlayServer: true, authEnabled: true, port: PORT });
  }

  if (req.method === 'GET' && urlPath === '/api/state') {
    return sendJson(res, 200, savedState);
  }

  if (req.method === 'GET' && urlPath === '/api/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    res.write('retry: 1500\n\n');
    sseClients.add(res);
    req.on('close', () => sseClients.delete(res));
    return;
  }

  /* =====================================================================
     AUTHENTICATION & SESSION MANAGEMENT
     ===================================================================== */
  if (req.method === 'GET' && urlPath === '/api/auth/status') {
    const auth = getSessionFromReq(req);
    if (!auth) {
      return sendJson(res, 200, { authenticated: false, activeSessionsCount: 0, sessions: [] });
    }
    const list = [];
    for (const [tok, s] of sessions.entries()) {
      list.push({
        id: s.id,
        device: s.device,
        createdAt: s.createdAt,
        lastSeen: s.lastSeen,
        isCurrent: tok === auth.token
      });
    }
    list.sort((a, b) => b.lastSeen - a.lastSeen);
    return sendJson(res, 200, {
      authenticated: true,
      email: auth.sess.email,
      activeSessionsCount: list.length,
      sessions: list
    });
  }

  if (req.method === 'POST' && urlPath === '/api/login') {
    try {
      const body = await readJsonBody(req, 16 * 1024);
      const emailInput = String(body.email || '').trim().toLowerCase();
      const passInput = String(body.password || '');

      const emailMatch = safeEqualText(emailInput, ADMIN_EMAIL.toLowerCase());
      const passMatch = safeEqualText(passInput, ADMIN_PASSWORD);

      if (!emailMatch || !passMatch) {
        return sendJson(res, 401, { ok: false, error: 'Invalid email or password' });
      }

      const token = crypto.randomBytes(32).toString('hex');
      const now = Date.now();
      sessions.set(token, {
        id: crypto.randomBytes(6).toString('hex'),
        email: ADMIN_EMAIL,
        device: summarizeUserAgent(req.headers['user-agent']),
        createdAt: now,
        lastSeen: now
      });

      return sendJson(
        res,
        200,
        { ok: true, email: ADMIN_EMAIL, activeSessionsCount: sessions.size },
        { 'Set-Cookie': buildSessionCookie(req, token, Math.floor(SESSION_TTL_MS / 1000)) }
      );
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: 'Invalid request' });
    }
  }

  if (req.method === 'POST' && urlPath === '/api/logout') {
    const auth = getSessionFromReq(req);
    if (auth) {
      sessions.delete(auth.token);
    }
    return sendJson(
      res,
      200,
      { ok: true },
      { 'Set-Cookie': buildSessionCookie(req, '', 0) }
    );
  }

  if (req.method === 'POST' && urlPath === '/api/logout-all') {
    const auth = getSessionFromReq(req);
    if (!auth) {
      return sendJson(res, 401, { ok: false, error: 'Unauthorized' });
    }
    const revokedCount = sessions.size;
    sessions.clear();
    broadcastSse({ type: 'auth_revoked', ts: Date.now() });
    return sendJson(
      res,
      200,
      { ok: true, revokedCount },
      { 'Set-Cookie': buildSessionCookie(req, '', 0) }
    );
  }

  /* =====================================================================
     PROTECTED ADMIN MUTATION ENDPOINTS
     ===================================================================== */
  if (req.method === 'POST' && urlPath === '/api/state') {
    if (!getSessionFromReq(req)) {
      return sendJson(res, 401, { ok: false, error: 'Authentication required' });
    }
    try {
      const body = await readJsonBody(req);
      if (body && body.settings && typeof body.settings === 'object') {
        savedState = { settings: body.settings, updatedAt: Date.now() };
        try {
          fs.writeFileSync(STATE_FILE, JSON.stringify(savedState, null, 2), 'utf8');
        } catch (_) {}
        broadcastSse({
          type: 'settings',
          payload: body.settings,
          sourceId: body.sourceId || null
        });
      }
      return sendJson(res, 200, { ok: true });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (req.method === 'POST' && urlPath === '/api/command') {
    if (!getSessionFromReq(req)) {
      return sendJson(res, 401, { ok: false, error: 'Authentication required' });
    }
    try {
      const body = await readJsonBody(req);
      if (body && body.command) {
        broadcastSse({ type: 'command', command: body.command });
      }
      return sendJson(res, 200, { ok: true });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  /* =====================================================================
     STATIC FILE SERVING
     ===================================================================== */
  const safeRel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const resolved = path.resolve(ROOT, safeRel);
  if (!resolved.startsWith(ROOT + path.sep) && resolved !== ROOT) {
    res.writeHead(403);
    return res.end('Forbidden');
  }

  fs.readFile(resolved, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Not found');
    }
    const ext = path.extname(resolved).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-store'
    });
    res.end(data);
  });
});

function shutdown() {
  clearInterval(heartbeatTimer);
  for (const res of sseClients) {
    try {
      res.end();
    } catch (_) {}
  }
  sseClients.clear();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

server.listen(PORT, HOST, () => {
  console.log(`OBS Overlay Website listening on http://${HOST}:${PORT}`);
});
