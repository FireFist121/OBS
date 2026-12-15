/**
 * Zero-dependency website & live-sync server for the OBS Goal & QR Overlay.
 * Works locally (http://127.0.0.1:3456) and on cloud platforms like Render.com
 * (respecting process.env.PORT and binding 0.0.0.0).
 *
 * Serves index.html, admin.html, and overlay.html and relays live state/commands
 * via Server-Sent Events (SSE) with keepalive heartbeats.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT) || 3456;
const HOST = process.env.HOST || '0.0.0.0';
const ROOT = __dirname;
const STATE_FILE = path.join(ROOT, 'overlay-state.json');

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
  for (const res of sseClients) {
    try {
      res.write(': keepalive\n\n');
    } catch (_) {
      sseClients.delete(res);
    }
  }
}, 25000);

function sendJson(res, status, obj) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(JSON.stringify(obj));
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

  // Health check endpoint (also used by Render healthCheckPath)
  if (req.method === 'GET' && urlPath === '/api/health') {
    return sendJson(res, 200, { ok: true, obsOverlayServer: true, port: PORT });
  }

  // Current persisted overlay settings
  if (req.method === 'GET' && urlPath === '/api/state') {
    return sendJson(res, 200, savedState);
  }

  // Update settings from admin.html and broadcast to all connected clients
  if (req.method === 'POST' && urlPath === '/api/state') {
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

  // Relay instant commands (flip, celebrate) to connected overlays
  if (req.method === 'POST' && urlPath === '/api/command') {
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

  // Server-Sent Events stream for overlay.html and multi-device admin.html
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

  // Serve static project files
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
