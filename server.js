/**
 * Zero-dependency website & live-sync server for the OBS Goal & QR Overlay.
 * Works locally (http://127.0.0.1:3456) and on Render.com (0.0.0.0:$PORT).
 *
 * Key guarantees:
 * - Stateless HMAC-signed 30-day session cookies survive server restarts/redeploys
 *   so admins are never logged out automatically.
 * - "Logout Everyone" bumps authEpoch and broadcasts auth_revoked via SSE to
 *   immediately lock out all active browsers/devices.
 * - Saves both settings and userPresets to STATE_FILE (uses DATA_DIR or /data
 *   automatically if a persistent disk is mounted on Render).
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3456;
const HOST = process.env.HOST || '0.0.0.0';
const ROOT = __dirname;

const DATA_DIR = process.env.DATA_DIR || (fs.existsSync('/data') ? '/data' : ROOT);
const STATE_FILE = path.join(DATA_DIR, 'overlay-state.json');

const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || 'FF@Mail.com').trim();
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'obs_FF';
const COOKIE_NAME = 'obs_admin_session';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

// Deterministic fallback secret ensures cookies remain valid across Render restarts
const SESSION_SECRET = process.env.AUTH_SECRET
  ? crypto.createHash('sha256').update(process.env.AUTH_SECRET).digest()
  : crypto.createHash('sha256').update(`${ADMIN_EMAIL}:${ADMIN_PASSWORD}:obs_goal_qr_secret_v1`).digest();

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml'
};

let savedState = {
  settings: null,
  userPresets: [],
  updatedAt: 0,
  authEpoch: 1
};

try {
  if (fs.existsSync(STATE_FILE)) {
    const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (parsed && typeof parsed === 'object') {
      savedState = {
        settings: parsed.settings || null,
        userPresets: Array.isArray(parsed.userPresets) ? parsed.userPresets : [],
        updatedAt: Number(parsed.updatedAt) || 0,
        authEpoch: Number(parsed.authEpoch) || 1
      };
    }
  }
} catch (_) {
  // Keep clean initial state
}

function writeStateFile() {
  try {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(savedState, null, 2), 'utf8');
  } catch (_) {}
}

/* Active session tracking for UI display (backed by signed cookies so restarts don't log out) */
const activeSessions = new Map();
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
  for (const [id, sess] of activeSessions.entries()) {
    if (now - sess.lastSeen > SESSION_TTL_MS) {
      activeSessions.delete(id);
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

function signToken(payloadObj) {
  const payloadB64 = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(payloadB64).digest('base64url');
  return `${payloadB64}.${sig}`;
}

function verifyToken(token) {
  if (!token || typeof token !== 'string') return null;
  const dotIdx = token.indexOf('.');
  if (dotIdx === -1) return null;
  const payloadB64 = token.slice(0, dotIdx);
  const sig = token.slice(dotIdx + 1);

  const expectedSig = crypto.createHmac('sha256', SESSION_SECRET).update(payloadB64).digest('base64url');
  const sigBuf = Buffer.from(sig, 'utf8');
  const expBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }

  try {
    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    if (!payload || typeof payload !== 'object') return null;
    if (Date.now() > Number(payload.exp || 0)) return null;
    if (Number(payload.epoch) !== Number(savedState.authEpoch)) return null;
    return payload;
  } catch (_) {
    return null;
  }
}

function getSessionFromReq(req) {
  const cookies = parseCookies(req);
  const rawToken = cookies[COOKIE_NAME];
  const payload = verifyToken(rawToken);
  if (!payload) return null;

  const existing = activeSessions.get(payload.id) || {
    id: payload.id,
    email: payload.email || ADMIN_EMAIL,
    device: summarizeUserAgent(req.headers['user-agent']),
    createdAt: payload.iat || Date.now(),
    lastSeen: Date.now()
  };
  existing.lastSeen = Date.now();
  activeSessions.set(payload.id, existing);
  return { payload, sess: existing };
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
     PUBLIC ENDPOINTS (Health + Public State & SSE)
     ===================================================================== */
  if (req.method === 'GET' && urlPath === '/api/health') {
    return sendJson(res, 200, { ok: true, obsOverlayServer: true, authEnabled: true, port: PORT });
  }

  if (req.method === 'GET' && urlPath === '/api/state') {
    return sendJson(res, 200, {
      settings: savedState.settings,
      userPresets: savedState.userPresets,
      updatedAt: savedState.updatedAt
    });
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
    for (const [id, s] of activeSessions.entries()) {
      list.push({
        id: s.id,
        device: s.device,
        createdAt: s.createdAt,
        lastSeen: s.lastSeen,
        isCurrent: id === auth.payload.id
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

      const now = Date.now();
      const sessionId = crypto.randomBytes(8).toString('hex');
      const token = signToken({
        id: sessionId,
        email: ADMIN_EMAIL,
        iat: now,
        exp: now + SESSION_TTL_MS,
        epoch: savedState.authEpoch
      });

      activeSessions.set(sessionId, {
        id: sessionId,
        email: ADMIN_EMAIL,
        device: summarizeUserAgent(req.headers['user-agent']),
        createdAt: now,
        lastSeen: now
      });

      return sendJson(
        res,
        200,
        { ok: true, email: ADMIN_EMAIL, activeSessionsCount: activeSessions.size },
        { 'Set-Cookie': buildSessionCookie(req, token, Math.floor(SESSION_TTL_MS / 1000)) }
      );
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: 'Invalid request' });
    }
  }

  if (req.method === 'POST' && urlPath === '/api/logout') {
    const auth = getSessionFromReq(req);
    if (auth) {
      activeSessions.delete(auth.payload.id);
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
    const revokedCount = activeSessions.size;
    activeSessions.clear();
    savedState.authEpoch = Date.now();
    writeStateFile();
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
      let changed = false;
      if (body && body.settings && typeof body.settings === 'object') {
        savedState.settings = body.settings;
        changed = true;
      }
      if (body && Array.isArray(body.userPresets)) {
        savedState.userPresets = body.userPresets;
        changed = true;
      }
      if (changed) {
        savedState.updatedAt = Date.now();
        writeStateFile();
        broadcastSse({
          type: 'settings',
          payload: savedState.settings,
          userPresets: savedState.userPresets,
          updatedAt: savedState.updatedAt,
          sourceId: body.sourceId || null
        });
      }
      return sendJson(res, 200, { ok: true, updatedAt: savedState.updatedAt });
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
        broadcastSse({ type: 'command', command: body.command, cmdId: body.cmdId || null });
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
  console.log(`OBS Overlay Website listening on http://${HOST}:${PORT} (state: ${STATE_FILE})`);
});
