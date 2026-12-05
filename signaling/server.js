const { WebSocketServer } = require('ws');
const http = require('http');
const express = require('express');
const path = require('path');
const os = require('os');

function getLocalIP() {
  for (const ifaces of Object.values(os.networkInterfaces())) {
    for (const iface of ifaces) {
      if (iface.family === 'IPv4' && !iface.internal) return iface.address;
    }
  }
  return null;
}

const PORT = process.env.PORT || 5821;
const HOST = process.env.HOST || '0.0.0.0';
// Comma-separated list of allowed page origins, e.g. "https://hotdrop.example.com".
// Empty = allow any origin (fine for LAN / same-origin setups).
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '')
  .split(',').map(s => s.trim().replace(/\/+$/, '')).filter(Boolean);
const HEARTBEAT_MS = 30 * 1000;
const MAX_PEERS_PER_ROOM = Number(process.env.MAX_PEERS_PER_ROOM) || 16;

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 'loopback'); // nginx on the same box

// Serve the PWA frontend from ../public
app.use(express.static(path.join(__dirname, '..', 'public')));

// Health check
app.get('/status', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ status: 'hotdrop online', rooms: rooms.size, peers: wss.clients.size });
});

// ICE servers — STUN always, plus short-lived Cloudflare TURN credentials when
// CF_TURN_KEY_ID + CF_TURN_API_TOKEN are set. The API token never leaves the server.
const CF_TURN_KEY_ID = process.env.CF_TURN_KEY_ID || '';
const CF_TURN_API_TOKEN = process.env.CF_TURN_API_TOKEN || '';
const TURN_TTL_S = Number(process.env.TURN_TTL_SECONDS) || 2 * 60 * 60;
const ICE_CACHE_MS = 10 * 60 * 1000;
const STUN_ONLY = [
  { urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }
];
let iceCache = { servers: null, at: 0 };
let iceInflight = null;

async function fetchTurnServers() {
  const res = await fetch(
    `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(CF_TURN_KEY_ID)}/credentials/generate-ice-servers`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${CF_TURN_API_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ttl: TURN_TTL_S }),
      signal: AbortSignal.timeout(5000)
    }
  );
  if (!res.ok) throw new Error(`Cloudflare TURN ${res.status}`);
  const data = await res.json();
  if (!Array.isArray(data.iceServers) || !data.iceServers.length) throw new Error('Cloudflare TURN: empty iceServers');
  // Browsers refuse port 53; drop any such URL defensively
  return data.iceServers.map(s => ({
    ...s,
    urls: [].concat(s.urls).filter(u => !/:53(\?|$)/.test(u))
  })).filter(s => s.urls.length);
}

async function getIceServers() {
  if (!CF_TURN_KEY_ID || !CF_TURN_API_TOKEN) return STUN_ONLY;
  if (iceCache.servers && Date.now() - iceCache.at < ICE_CACHE_MS) return iceCache.servers;
  if (!iceInflight) {
    iceInflight = fetchTurnServers()
      .then(servers => { iceCache = { servers, at: Date.now() }; return servers; })
      .catch(err => { console.error('ICE:', err.message); return iceCache.servers || STUN_ONLY; })
      .finally(() => { iceInflight = null; });
  }
  return iceInflight;
}

// Per-IP rate limit so nobody can farm TURN credentials and burn the free allowance
const ICE_RATE_WINDOW_MS = 10 * 60 * 1000;
const ICE_RATE_MAX = Number(process.env.ICE_RATE_MAX) || 30;
const iceHits = new Map(); // ip -> { count, start }
setInterval(() => {
  const now = Date.now();
  for (const [ip, h] of iceHits) if (now - h.start > ICE_RATE_WINDOW_MS) iceHits.delete(ip);
}, ICE_RATE_WINDOW_MS).unref();

app.get('/api/ice', async (req, res) => {
  const ip = req.get('cf-connecting-ip') || req.ip || 'unknown';
  const now = Date.now();
  let h = iceHits.get(ip);
  if (!h || now - h.start > ICE_RATE_WINDOW_MS) { h = { count: 0, start: now }; iceHits.set(ip, h); }
  h.count++;
  res.set('Cache-Control', 'no-store');
  if (h.count > ICE_RATE_MAX) return res.status(429).json({ iceServers: STUN_ONLY });
  res.json({ iceServers: await getIceServers() });
});

// Local IP — used by the client to generate a scannable QR when running on localhost
app.get('/api/local-ip', (req, res) => {
  res.json({ ip: getLocalIP() });
});

// Fallback to index.html for any unmatched route (PWA deep links)
app.get('*splat', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'index.html'));
});

const httpServer = http.createServer(app);
const wss = new WebSocketServer({
  server: httpServer,
  maxPayload: 256 * 1024, // signaling messages are SDP/ICE only — a few KB
  verifyClient: ({ origin }) => {
    if (!ALLOWED_ORIGINS.length) return true;
    return ALLOWED_ORIGINS.includes((origin || '').replace(/\/+$/, ''));
  }
});

// Heartbeat: drop dead sockets and keep proxies (Render, nginx, Caddy) from idling us out
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) { ws.terminate(); continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch (_) {}
  }
}, HEARTBEAT_MS);
wss.on('close', () => clearInterval(heartbeat));

// rooms: Map<roomCode, { peers: Set<ws>, timer: ReturnType<typeof setTimeout> | null }>
const rooms = new Map();
const ROOM_TTL = 5 * 60 * 1000; // 5-minute grace period after last peer leaves

function generateCode() {
  return Math.random().toString(36).slice(2, 8).toUpperCase();
}

function send(ws, data) {
  if (ws.readyState === 1) ws.send(JSON.stringify(data));
}

function broadcast(roomCode, data, exclude = null) {
  const room = rooms.get(roomCode);
  if (!room) return;
  for (const peer of room.peers) {
    if (peer !== exclude) send(peer, data);
  }
}

wss.on('connection', ws => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.room = null;
  ws.peerId = Math.random().toString(36).slice(2, 10);

  ws.on('message', raw => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }

    switch (msg.type) {

      case 'create': {
        if (ws.room) return; // one room per socket
        let code = generateCode();
        while (rooms.has(code)) code = generateCode();
        rooms.set(code, { peers: new Set([ws]), timer: null });
        ws.room = code;
        send(ws, { type: 'created', code, peerId: ws.peerId });
        console.log(`Room created: ${code}`);
        break;
      }

      case 'join': {
        const code = (msg.code || '').toUpperCase().trim();
        if (!rooms.has(code)) {
          send(ws, { type: 'error', message: 'Room not found' });
          return;
        }
        if (ws.room) return; // one room per socket
        const room = rooms.get(code);
        if (room.peers.size >= MAX_PEERS_PER_ROOM) {
          send(ws, { type: 'error', message: 'Room is full' });
          return;
        }
        // Cancel expiry timer if the room was in grace period
        if (room.timer) {
          clearTimeout(room.timer);
          room.timer = null;
        }
        // A client whose signaling socket dropped may rejoin under its old id,
        // so peers with a live direct link to it keep that link.
        if (typeof msg.peerId === 'string' && /^[a-z0-9]{6,12}$/.test(msg.peerId)) {
          for (const p of room.peers) {
            if (p.peerId === msg.peerId) { room.peers.delete(p); p.room = null; p.terminate(); }
          }
          ws.peerId = msg.peerId;
        }
        const existingPeerIds = [...room.peers].map(p => p.peerId);
        room.peers.add(ws);
        ws.room = code;
        send(ws, { type: 'joined', code, peerId: ws.peerId, peers: existingPeerIds });
        broadcast(code, { type: 'peer_joined', peerId: ws.peerId }, ws);
        console.log(`Peer joined room: ${code} (${room.peers.size} peers)`);
        break;
      }

      case 'offer':
      case 'answer':
      case 'ice': {
        if (!ws.room) return;
        const room = rooms.get(ws.room);
        if (!room) return;
        const payload = { ...msg, from: ws.peerId };
        if (msg.to) {
          // Route to specific peer
          for (const peer of room.peers) {
            if (peer.peerId === msg.to) { send(peer, payload); break; }
          }
        } else {
          broadcast(ws.room, payload, ws);
        }
        break;
      }
    }
  });

  ws.on('close', () => {
    if (!ws.room || !rooms.has(ws.room)) return;
    const room = rooms.get(ws.room);
    room.peers.delete(ws);
    broadcast(ws.room, { type: 'peer_left', peerId: ws.peerId });
    if (room.peers.size === 0) {
      const code = ws.room;
      room.timer = setTimeout(() => {
        rooms.delete(code);
        console.log(`Room expired: ${code}`);
      }, ROOM_TTL);
      console.log(`Room empty, expires in ${ROOM_TTL / 1000}s: ${ws.room}`);
    }
  });

  ws.on('error', () => {});
});

function shutdown() {
  console.log('Shutting down...');
  clearInterval(heartbeat);
  for (const ws of wss.clients) { try { ws.close(1001, 'server restarting'); } catch (_) {} }
  httpServer.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

httpServer.listen(PORT, HOST, () => {
  const ip = getLocalIP();
  const url = ip ? `http://${ip}:${PORT}` : `http://localhost:${PORT}`;
  // OSC 8 hyperlink — clickable in iTerm2, modern Terminal.app, VS Code terminal, etc.
  const link = `\x1b]8;;${url}\x07${url}\x1b]8;;\x07`;
  console.log(`\n  HotDrop is running\n`);
  console.log(`  \x1b[36m${link}\x1b[0m\n`);
});