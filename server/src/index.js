// LAST CREDIT authoritative server.
// Clients send inputs/actions only. The server owns positions, credits,
// jobs, marks, deaths, meetings/votes, radar, transfers, chat and outcomes.
// Rendering stays 100% on the client.
const http = require('http');
const crypto = require('crypto');
const { Server } = require('socket.io');
const { Match, sanitizeName } = require('./match');
const W = require('./world');
const { Pe } = W;

const PORT = process.env.PORT || 3000;
const HOST = '0.0.0.0';
const ROOM_TTL_MS = 20 * 60 * 1000;
const OVER_TTL_MS = 10 * 60 * 1000;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const PALETTE = [11019802, 14071084, 13656090, 5012764, 1085316, 8830166, 2375582, 15393478, 8004744, 7235700];

const allowedOrigins = (process.env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
function corsOrigin(origin, cb) {
  if (!allowedOrigins.length || !origin || allowedOrigins.includes(origin) || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return cb(null, true);
  return cb(new Error('origin not allowed'));
}

const httpServer = http.createServer((req, res) => {
  if (req.url === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, rooms: rooms.size, seats: tokenSeat.size }));
  }
  if (req.url === '/') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ name: 'last-credit-server', rooms: rooms.size }));
  }
  res.writeHead(404); res.end('not found');
});

const io = new Server(httpServer, {
  cors: { origin: corsOrigin, credentials: false },
  maxHttpBufferSize: 8192,
  transports: ['websocket', 'polling'],
});

// ---------------- wins persistence (single-writer, Firebase REST + service account JWT) ----------------
class WinsStore {
  constructor() {
    this.enabled = false;
    this.dbUrl = (process.env.FIREBASE_DATABASE_URL || '').replace(/\/+$/, '');
    this.cache = new Map(); // token -> {n,g,name,t}
    this.seen = new Set();
    this._token = null; this._tokenExp = 0; this._sa = null;
  }
  async init() {
    const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    if (!raw || !this.dbUrl) { console.log('[wins] persistence disabled (memory only)'); return; }
    try {
      this._sa = JSON.parse(raw);
      const data = await this._rest('/wins.json');
      if (data && typeof data === 'object') for (const [k, v] of Object.entries(data)) if (v && typeof v === 'object') this.cache.set(k, { n: v.n | 0, g: v.g | 0, name: String(v.name || 'CREW').slice(0, 8), t: v.t | 0 });
      this.enabled = true;
      console.log('[wins] persistence enabled, loaded', this.cache.size);
    } catch (e) { console.error('[wins] init failed, memory only:', e.message); }
  }
  async _accessToken() {
    if (this._token && this._tokenExp > Date.now() + 60000) return this._token;
    const now = Math.floor(Date.now() / 1000);
    const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const unsigned = b64({ alg: 'RS256', typ: 'JWT' }) + '.' + b64({
      iss: this._sa.client_email, scope: 'https://www.googleapis.com/auth/firebase.database',
      aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600,
    });
    const sign = crypto.createSign('RSA-SHA256');
    sign.update(unsigned);
    const jwt = unsigned + '.' + sign.sign(String(this._sa.private_key).replace(/\\n/g, '\n'), 'base64url');
    const r = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt }),
    });
    if (!r.ok) throw new Error('oauth ' + r.status);
    const j = await r.json();
    this._token = j.access_token; this._tokenExp = Date.now() + ((+j.expires_in || 3600) * 1000);
    return this._token;
  }
  async _rest(path) {
    const tok = await this._accessToken();
    const r = await fetch(this.dbUrl + path + '?auth=' + encodeURIComponent(tok));
    if (!r.ok) throw new Error('rest ' + r.status);
    return r.json();
  }
  async _put(path, body) {
    const tok = await this._accessToken();
    const r = await fetch(this.dbUrl + path + '?auth=' + encodeURIComponent(tok), { method: 'PUT', body: JSON.stringify(body) });
    if (!r.ok) throw new Error('put ' + r.status);
  }
  record(matchId, token, win, name) {
    const key = matchId + ':' + token;
    if (this.seen.has(key)) return;
    this.seen.add(key);
    const cur = this.cache.get(token) || { n: 0, g: 0 };
    const next = { n: (cur.n | 0) + (win ? 1 : 0), g: (cur.g | 0) + 1, name: String(name || 'CREW').slice(0, 8), t: Date.now() };
    this.cache.set(token, next);
    if (this.enabled) this._put('/wins/' + token + '.json', next).catch((e) => console.error('[wins] put failed:', e.message));
  }
  top() {
    const arr = [...this.cache.entries()].map(([id, v]) => [id, v]).sort((a, b) => (b[1].n - a[1].n) || (b[1].g - a[1].g)).slice(0, 12);
    return Object.fromEntries(arr);
  }
}
const wins = new WinsStore();

// ---------------- state ----------------
const failedJoins = new Map(); // ip -> [timestamps] (brute-force code guessing limiter)
function joinRateLimited(socket) {
  const ip = ((socket.handshake && socket.handshake.address) || 'unknown').split(',')[0].trim();
  const now = Date.now();
  const arr = (failedJoins.get(ip) || []).filter((t) => now - t < 60000);
  failedJoins.set(ip, arr);
  return arr.length >= 15;
}
function noteFailedJoin(socket) {
  const ip = ((socket.handshake && socket.handshake.address) || 'unknown').split(',')
    [0].trim();
  const arr = failedJoins.get(ip) || [];
  arr.push(Date.now());
  failedJoins.set(ip, arr);
}

const rooms = new Map();      // code -> room
const tokenSeat = new Map();  // token -> {room, seat}
const tokenInfo = new Map();  // token -> {name, colour}
const tokenSocket = new Map();// token -> socket

const bus = {
  toSeat(seat, event, data) { if (seat.socket) seat.socket.emit(event, data); },
  toRoom(code, event, data) { io.to('room:' + code).emit(event, data); },
};

function newCode() {
  for (let tries = 0; tries < 50; tries++) {
    let c = '';
    for (let i = 0; i < 6; i++) c += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
    if (!rooms.has(c)) return c;
  }
  return crypto.randomBytes(4).toString('hex').toUpperCase().slice(0, 6);
}
function newSeatId() { return crypto.randomBytes(9).toString('base64url'); }
function newToken() { return crypto.randomBytes(24).toString('hex'); }
function validToken(t) { return typeof t === 'string' && /^[a-f0-9]{32,64}$/.test(t); }

function dedupeName(room, base) {
  const used = new Set([...room.seats.values()].map((s) => s.name));
  let name = base;
  let n = 2;
  while (used.has(name)) { name = base.slice(0, 7) + n; n++; }
  return name;
}
function sanitizeNick(raw) {
  // Per-room nickname: a little longer than the 8-char landing callsign.
  return String(raw || '').replace(/[<>&"']/g, '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 16);
}
function effectiveHostSeat(room) {
  const host = room.seats.get(room.hostSeatId);
  if (host && host.socket) return host;
  return [...room.seats.values()].find((s) => s.socket) || host || null;
}
function seatList(room) {
  return [...room.seats.values()].map((s) => ({
    id: s.id, name: s.name, colour: s.colour, host: s.id === room.hostSeatId, conn: s.socket ? 1 : 0, nick: !!s.nick,
  }));
}
function emitRoomState(room) {
  const host = effectiveHostSeat(room);
  for (const seat of room.seats.values()) {
    if (!seat.socket) continue;
    seat.socket.emit('room:state', {
      code: room.code, name: room.name, priv: room.priv,
      expInSec: Math.max(0, Math.round((room.expiresAt - Date.now()) / 1000)),
      seats: seatList(room), hostSeatId: room.hostSeatId,
      isHost: !!(host && host.id === seat.id), mySeatId: seat.id,
      phase: room.phase, over: room.phase === 'over',
    });
  }
}
function lobbyPayload() {
  const now = Date.now();
  const list = [];
  for (const room of rooms.values()) {
    if (room.phase !== 'lobby' || room.expiresAt < now || room.priv) continue;
    list.push({ code: room.code, name: room.name, n: room.seats.size, exp: room.expiresAt, started: false });
  }
  list.sort((a, b) => b.exp - a.exp);
  return { rooms: list, wins: wins.top() };
}
function broadcastLobby() {
  const payload = lobbyPayload();
  for (const sock of io.sockets.sockets.values()) {
    if (!sock.data.seatId) sock.emit('lobby:list', payload);
  }
}
function err(socket, msg, target = 'lobby') { socket.emit('error', { msg, target }); }

function detachSeat(seat, room) {
  if (seat.player) { seat.player = null; }
  seat.inMatch = false;
  room.seats.delete(seat.id);
  if (tokenSeat.get(seat.token)?.seat === seat) tokenSeat.delete(seat.token);
  if (room.hostSeatId === seat.id) {
    const next = [...room.seats.values()][0];
    room.hostSeatId = next ? next.id : null;
  }
}
function deleteRoom(room, reason) {
  for (const seat of [...room.seats.values()]) {
    if (seat.socket) {
      seat.socket.leave('room:' + room.code);
      seat.socket.data.seatId = null;
      if (reason) seat.socket.emit('kicked', { reason });
    }
    if (tokenSeat.get(seat.token)?.seat === seat) tokenSeat.delete(seat.token);
  }
  rooms.delete(room.code);
  broadcastLobby();
}
function resetRoomToLobby(room) {
  if (room.match) {
    for (const seat of room.seats.values()) { seat.player = null; seat.inMatch = false; }
  }
  room.match = null;
  room.phase = 'lobby';
  room.expiresAt = Date.now() + ROOM_TTL_MS;
  room.overAt = 0;
  emitRoomState(room);
  broadcastLobby();
}
function bindSeat(socket, room, seat) {
  seat.socket = socket;
  socket.data.seatId = seat.id;
  socket.data.roomCode = room.code;
  socket.join('room:' + room.code);
  tokenSeat.set(seat.token, { room, seat });
  tokenSocket.set(seat.token, socket);
  if (seat.player) seat.player.lastSeenAt = Date.now();
}
function createSeat(socket, room) {
  const info = tokenInfo.get(socket.data.token) || {};
  const base = sanitizeName(info.name, 'CREW');
  const seat = {
    id: newSeatId(), token: socket.data.token,
    name: dedupeName(room, base),
    colour: Number.isInteger(info.colour) && info.colour >= 0 && info.colour <= 0xffffff ? info.colour : PALETTE[crypto.randomInt(PALETTE.length)],
    socket: null, player: null, inMatch: false, joinedAt: Date.now(), nick: false,
  };
  room.seats.set(seat.id, seat);
  return seat;
}
function matchPayloadFor(room, seat, resume) {
  const m = room.match;
  const p = seat.player;
  return {
    code: room.code, seatId: seat.id, matchId: m ? m.id : '', isHost: (() => { const h = effectiveHostSeat(room); return !!(h && h.id === seat.id); })(),
    role: p ? p.role : 'citizen', myName: seat.name, myColour: seat.colour,
    x: p ? p.x : 0, z: p ? p.z : 0, yaw: p ? p.yaw : 0,
    alive: p ? p.alive : true, resume: !!resume,
    over: room.phase === 'over', outcome: m ? m.outcome : null,
    roster: seatList(room).map((s) => ({ id: s.id, n: s.name, c: s.colour })),
  };
}
function matchPlayer(socket) {
  const code = socket.data.roomCode;
  const room = code ? rooms.get(code) : null;
  if (!room || !room.match) return null;
  const seat = room.seats.get(socket.data.seatId);
  if (!seat || !seat.player) return null;
  return { room, seat, match: room.match, player: seat.player };
}

// ---------------- socket handling ----------------
io.on('connection', (socket) => {
  socket.data.lastActionAt = 0;
  socket.data.inputCount = 0; socket.data.inputWindow = Date.now();

  socket.on('hello', (data) => {
    try {
      let token = data && validToken(data.token) ? data.token : newToken();
      const old = tokenSocket.get(token);
      if (old && old !== socket) { old.data.replaced = true; try { old.disconnect(true); } catch (e) {} }
      const info = tokenInfo.get(token) || {};
      if (data && data.name) info.name = sanitizeName(data.name, 'CREW');
      if (data && Number.isInteger(data.colour)) info.colour = data.colour;
      tokenInfo.set(token, info);
      socket.data.token = token;
      tokenSocket.set(token, socket);
      socket.emit('welcome', { token, wins: wins.top() });

      const binding = tokenSeat.get(token);
      if (binding) {
        const { room, seat } = binding;
        if (rooms.get(room.code) !== room) { tokenSeat.delete(token); return; }
        bindSeat(socket, room, seat);
        socket.emit('room:joined', { code: room.code, seatId: seat.id });
        if (room.phase === 'match' && seat.player) {
          socket.emit('match:start', matchPayloadFor(room, seat, true));
          if (room.match) socket.emit('snap', room.match.snapshotFor(seat.player));
        } else {
          emitRoomState(room);
        }
        emitRoomState(room);
      } else {
        socket.emit('lobby:list', lobbyPayload());
      }
    } catch (e) { console.error('hello', e); }
  });

  socket.on('lobby:get', () => socket.emit('lobby:list', lobbyPayload()));

  socket.on('room:create', (data) => {
    try {
      if (!socket.data.token) return err(socket, 'Still connecting — try again in a moment.');
      const code = newCode();
      const prev = tokenSeat.get(socket.data.token);
      if (prev) {
        if (prev.room.phase === 'match') return err(socket, 'You are still in a running shift. Rejoin it first.');
        detachSeat(prev.seat, prev.room);
        if (!prev.room.seats.size) deleteRoom(prev.room, null); else { emitRoomState(prev.room); broadcastLobby(); }
      }
      const room = {
        code, name: sanitizeName(data && data.name, 'Shift').slice(0, 22) || 'Shift',
        priv: !!(data && data.priv), hostSeatId: null,
        seats: new Map(), createdAt: Date.now(), expiresAt: Date.now() + ROOM_TTL_MS,
        phase: 'lobby', match: null, overAt: 0, kickedTokens: new Set(),
      };
      rooms.set(code, room);
      const seat = createSeat(socket, room);
      room.hostSeatId = seat.id;
      bindSeat(socket, room, seat);
      socket.emit('room:joined', { code, seatId: seat.id });
      emitRoomState(room);
      broadcastLobby();
    } catch (e) { console.error('create', e); err(socket, 'Could not create the room.'); }
  });

  socket.on('room:join', (data) => {
    try {
      if (!socket.data.token) return err(socket, 'Still connecting — try again in a moment.');
      const code = String((data && data.code) || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
      if (code.length < 4) return err(socket, 'Type the six-character code.');
      if (joinRateLimited(socket)) return err(socket, 'Too many attempts — wait a minute and try again.');
      const room = rooms.get(code);
      if (!room) { noteFailedJoin(socket); return err(socket, `No room called ${code}. Check the code, or the host's twenty minutes ran out.`); }
      if (room.kickedTokens && room.kickedTokens.has(socket.data.token)) return err(socket, 'The host removed you from this room — you cannot rejoin it.');
      const existing = tokenSeat.get(socket.data.token);
      if (existing && existing.room === room) {
        bindSeat(socket, room, existing.seat);
        socket.emit('room:joined', { code, seatId: existing.seat.id });
        if (room.phase === 'match' && existing.seat.player) {
          socket.emit('match:start', matchPayloadFor(room, existing.seat, true));
          if (room.match) socket.emit('snap', room.match.snapshotFor(existing.seat.player));
        }
        emitRoomState(room);
        return;
      }
      if (room.phase === 'lobby' && room.expiresAt < Date.now()) return err(socket, `Room ${code} has expired.`);
      if (existing) {
        if (existing.room.phase === 'match') return err(socket, 'You are still in a running shift. Rejoin it first.');
        detachSeat(existing.seat, existing.room);
        if (!existing.room.seats.size) deleteRoom(existing.room, null); else { emitRoomState(existing.room); broadcastLobby(); }
      }
      if (room.phase === 'match') return err(socket, 'That shift is already running. Join once it ends.');
      if (room.seats.size >= 10) return err(socket, `Room ${code} is full.`);
      const seat = createSeat(socket, room);
      bindSeat(socket, room, seat);
      socket.emit('room:joined', { code, seatId: seat.id });
      emitRoomState(room);
      broadcastLobby();
    } catch (e) { console.error('join', e); err(socket, 'Could not join that room.'); }
  });

  socket.on('room:delete', () => {
    try {
      const code = socket.data.roomCode;
      const room = code ? rooms.get(code) : null;
      if (!room) return;
      const seat = room.seats.get(socket.data.seatId);
      const host = effectiveHostSeat(room);
      if (!seat || !host || host.id !== seat.id) return err(socket, 'Only the host can delete this room.', 'room');
      if (room.phase === 'match') return err(socket, 'The room can only be deleted before the shift starts.', 'room');
      for (const s of [...room.seats.values()]) {
        const ss = s.socket;
        if (tokenSeat.get(s.token)?.seat === s) tokenSeat.delete(s.token);
        if (ss) {
          ss.leave('room:' + room.code);
          ss.data.seatId = null;
          ss.data.roomCode = null;
          if (tokenSocket.get(s.token) === ss) tokenSocket.delete(s.token);
          if (s === seat) ss.emit('leftRoom', {});
          else ss.emit('kicked', { reason: 'The host deleted this room.' });
        }
      }
      rooms.delete(room.code);
      broadcastLobby();
    } catch (e) { console.error('delete', e); err(socket, 'Could not delete the room.', 'room'); }
  });

  socket.on('room:leave', () => {
    const code = socket.data.roomCode;
    const room = code ? rooms.get(code) : null;
    const seat = room ? room.seats.get(socket.data.seatId) : null;
    if (!room || !seat) { socket.emit('leftRoom', {}); return; }
    socket.leave('room:' + room.code);
    socket.data.seatId = null; socket.data.roomCode = null;
    if (tokenSocket.get(seat.token) === socket) tokenSocket.delete(seat.token);
    if (room.phase === 'match') {
      // Voluntary exit mid-match = disconnect; seat kept for the grace timer.
      seat.socket = null;
      if (seat.player) seat.player.lastSeenAt = Date.now();
    } else {
      seat.socket = null;
      detachSeat(seat, room);
      if (!room.seats.size) deleteRoom(room, null);
      else { emitRoomState(room); broadcastLobby(); }
    }
    socket.emit('leftRoom', {});
    socket.emit('lobby:list', lobbyPayload());
  });

  socket.on('room:nick', (data) => {
    try {
      const code = socket.data.roomCode;
      const room = code ? rooms.get(code) : null;
      const seat = room ? room.seats.get(socket.data.seatId) : null;
      if (!room || !seat) return err(socket, 'Join a room first, then pick your nickname.', 'nick');
      if (room.phase === 'match') return err(socket, 'Your nickname is locked for this shift — the match has already started.', 'nick');
      const nick = sanitizeNick(data && data.nick);
      if (!nick) return err(socket, 'That nickname is empty — type something else.', 'nick');
      const lower = nick.toLowerCase();
      for (const s of room.seats.values()) {
        if (s !== seat && s.name && s.name.toLowerCase() === lower) {
          return err(socket, `"${nick}" is already taken in this room — someone else is using that nickname. Pick another one.`, 'nick');
        }
      }
      seat.name = nick;
      seat.nick = true;
      emitRoomState(room);
    } catch (e) { console.error('nick', e); err(socket, 'Could not save that nickname.', 'nick'); }
  });

  socket.on('room:kick', (data) => {
    try {
      const code = socket.data.roomCode;
      const room = code ? rooms.get(code) : null;
      if (!room) return;
      const seat = room.seats.get(socket.data.seatId);
      const host = effectiveHostSeat(room);
      if (!seat || !host || host.id !== seat.id) return err(socket, 'Only the host can kick players.', 'room');
      if (room.phase === 'match') return err(socket, 'Kicking works in the room before the shift starts — once it starts, everyone is locked in.', 'room');
      const targetId = String((data && data.seatId) || '');
      if (targetId === seat.id) return err(socket, 'You cannot kick yourself.', 'room');
      const target = room.seats.get(targetId);
      if (!target) return err(socket, 'That player is not in the room anymore.', 'room');
      if (!room.kickedTokens) room.kickedTokens = new Set();
      room.kickedTokens.add(target.token);
      const tSocket = target.socket;
      detachSeat(target, room);
      if (tSocket) {
        tSocket.leave('room:' + room.code);
        tSocket.data.seatId = null;
        tSocket.data.roomCode = null;
        if (tokenSocket.get(target.token) === tSocket) tokenSocket.delete(target.token);
        tSocket.emit('kicked', { reason: 'The host removed you from this room.' });
        tSocket.emit('lobby:list', lobbyPayload());
      }
      emitRoomState(room);
      broadcastLobby();
    } catch (e) { console.error('kick', e); err(socket, 'Could not kick that player.', 'room'); }
  });

  socket.on('match:start', () => {
    try {
      const code = socket.data.roomCode;
      const room = code ? rooms.get(code) : null;
      if (!room || room.phase !== 'lobby') return;
      const seat = room.seats.get(socket.data.seatId);
      const host = effectiveHostSeat(room);
      if (!seat || !host || host.id !== seat.id) return err(socket, 'Only the host can start the match.', 'room');
      const connected = [...room.seats.values()].filter((s) => s.socket);
      if (connected.length < 2) return err(socket, 'Somebody else has to be in the room first — a shift needs at least two.', 'room');
      // Reconnect grace only applies *inside* a started match: seats that are
      // offline when Start is tapped do not enter this match.
      for (const s of [...room.seats.values()]) {
        if (!s.socket) { detachSeat(s, room); }
      }
      room.phase = 'match';
      room.match = new Match(room, connected, bus, {
        onOutcome: (rm, match) => {
          rm.phase = 'over';
          for (const p of match.players.values()) {
            const win = (match.outcome.winner === 'imposter') === (p.role === 'imposter');
            wins.record(match.id, p.seat.token, win, p.name);
          }
          broadcastLobby();
          setTimeout(() => { if (rooms.get(rm.code) === rm && rm.phase === 'over') { /* kept for play-again */ } }, 1000);
        },
      });
      for (const s of connected) {
        s.socket.emit('match:start', matchPayloadFor(room, s, false));
      }
      broadcastLobby();
    } catch (e) { console.error('start', e); err(socket, 'Could not start the match.', 'room'); }
  });

  socket.on('room:again', () => {
    const code = socket.data.roomCode;
    const room = code ? rooms.get(code) : null;
    if (!room) return;
    const seat = room.seats.get(socket.data.seatId);
    if (!seat) return;
    if (room.phase === 'over') {
      const host = effectiveHostSeat(room);
      if (host && host.id === seat.id) resetRoomToLobby(room);
      else socket.emit('room:state', {
        code: room.code, name: room.name, priv: room.priv, expInSec: 0,
        seats: seatList(room), hostSeatId: room.hostSeatId, isHost: false,
        mySeatId: seat.id, phase: 'over', over: true,
      });
    } else if (room.phase === 'lobby') {
      emitRoomState(room);
    }
  });

  // ---- in-match actions ----
  socket.on('input', (data) => {
    const ctx = matchPlayer(socket);
    if (!ctx) return;
    const now = Date.now();
    if (now - socket.data.inputWindow > 1000) { socket.data.inputWindow = now; socket.data.inputCount = 0; }
    if (++socket.data.inputCount > 90) return;
    ctx.match.setInput(ctx.player, data);
  });
  const action = (fn) => (data) => {
    try {
      const now = Date.now();
      if (now - socket.data.lastActionAt < 80) return;
      socket.data.lastActionAt = now;
      const ctx = matchPlayer(socket);
      if (!ctx) return;
      fn(ctx, data || {});
    } catch (e) { console.error('action', e); }
  };
  socket.on('act:work', action((ctx, d) => ctx.match.startWork(ctx.player, d.idx | 0)));
  socket.on('act:mark', action((ctx, d) => ctx.match.mark(ctx.player, +d.delay || 0)));
  socket.on('act:radar', action((ctx) => ctx.match.toggleRadar(ctx.player)));
  socket.on('act:meet', action((ctx) => ctx.match.callMeeting(ctx.player)));
  socket.on('act:transfer', action((ctx, d) => ctx.match.transfer(ctx.player, d.amount, d.targetId ? String(d.targetId) : null)));
  socket.on('chat', action((ctx, d) => ctx.match.chat(ctx.player, d.text, d.scope === 'meet' ? 'meet' : 'say')));
  socket.on('vote', action((ctx, d) => ctx.match.vote(ctx.player, d.target === 'skip' ? 'skip' : String(d.target || ''))));

  socket.on('disconnect', () => {
    if (socket.data.replaced) return;
    const token = socket.data.token;
    if (token && tokenSocket.get(token) === socket) tokenSocket.delete(token);
    const code = socket.data.roomCode;
    const room = code ? rooms.get(code) : null;
    const seat = room ? room.seats.get(socket.data.seatId) : null;
    if (seat && seat.socket === socket) {
      seat.socket = null;
      if (seat.player) seat.player.lastSeenAt = Date.now();
      if (room.phase === 'lobby' || room.phase === 'over') emitRoomState(room);
    }
  });
});

// ---------------- global tick: one loop for every room (12 games = 120 players is trivial) ----------------
let lastTick = Date.now();
let tickCount = 0;
setInterval(() => {
  const now = Date.now();
  const dt = Math.min(0.1, Math.max(0.001, (now - lastTick) / 1000));
  lastTick = now;
  tickCount++;
  for (const room of rooms.values()) {
    const m = room.match;
    if (!m) continue;
    try {
      m.step(dt);
      if (m.phase === 'play') m.snapshotAll();
      else if (m.phase === 'meeting' && tickCount % 4 === 0) m.snapshotAll();
    } catch (e) { console.error('tick', room.code, e); }
  }
}, 50);

// ---------------- cleanup ----------------
setInterval(() => {
  const now = Date.now();
  for (const room of [...rooms.values()]) {
    if (room.phase === 'lobby' && room.expiresAt < now) deleteRoom(room, 'This room expired.');
    else if (room.phase === 'over' && room.overAt && now - room.overAt > OVER_TTL_MS) deleteRoom(room, 'This room has closed.');
    else if (!room.seats.size) deleteRoom(room, null);
  }
  broadcastLobby();
}, 30000);

process.on('SIGTERM', () => { try { io.close(); httpServer.close(); } catch (e) {} process.exit(0); });

httpServer.listen(PORT, HOST, async () => {
  console.log(`last-credit server listening on ${HOST}:${PORT}`);
  await wins.init();
});
