// LAST CREDIT authoritative, headless game server.
// Clients send inputs/actions only. This process never loads or renders the
// browser graphics; the browser renderer remains in index.html.
const http = require('http');
const crypto = require('crypto');
const { Server } = require('socket.io');
const { Match, sanitizeName } = require('./match');
const W = require('./world');
const { Pe } = W;

const HOST = '0.0.0.0';
const ROOM_TTL_MS = 20 * 60 * 1000;
const OVER_TTL_MS = 10 * 60 * 1000;
const TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const PALETTE = [11019802, 14071084, 13656090, 5012764, 1085316, 8830166, 2375582, 15393478, 8004744, 7235700];
const MAX_ROOMS = 100;
const MAX_CONNECTIONS = 500;
const MAX_WINS_RECORDS = 5000;
const MAX_TOKEN_INFO = 5000;

function validToken(token) { return typeof token === 'string' && /^[a-f0-9]{48}$/.test(token); }
function newToken() { return crypto.randomBytes(24).toString('hex'); }
function newPublicId() { return crypto.randomBytes(12).toString('base64url'); }
function sanitizeNick(raw) {
  return String(raw || '').replace(/[<>&"']/g, '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 16);
}
function publicWinsRecord(record) {
  return { id: record.publicId, name: String(record.name || 'CREW').slice(0, 8), n: record.n | 0, g: record.g | 0, t: Number.isFinite(record.t) ? record.t : Date.now() };
}

class WinsStore {
  constructor(options = {}) {
    this.enabled = false;
    this.dbUrl = (options.dbUrl ?? process.env.FIREBASE_DATABASE_URL ?? '').replace(/\/+$/, '');
    this.serviceAccount = options.serviceAccount ?? process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    this.cache = new Map(); // private token -> {n,g,name,t,publicId}; never sent publicly
    this.seen = new Set();
    this.seenOrder = [];
    this.pending = new Set();
    this.queues = new Map(); // per-token write serialization
    this.dirty = new Map(); // token -> {record, keys} not yet durably written
    this.retryTimers = new Map();
    this._token = null; this._tokenExp = 0; this._sa = null;
  }

  async init() {
    const raw = this.serviceAccount;
    if (!raw || !this.dbUrl) { console.log('[wins] persistence disabled (memory only)'); return; }
    try {
      this._sa = typeof raw === 'string' ? JSON.parse(raw) : raw;
      const data = await this._rest('/wins.json');
      if (data && typeof data === 'object' && !Array.isArray(data)) {
        for (const [token, value] of Object.entries(data)) {
          if (!validToken(token) || !value || typeof value !== 'object') continue;
          this.cache.set(token, {
            n: Math.max(0, value.n | 0), g: Math.max(0, value.g | 0),
            name: String(value.name || 'CREW').slice(0, 8), t: Number.isFinite(value.t) ? value.t : Date.now(),
            publicId: typeof value.publicId === 'string' && value.publicId.length >= 8 ? value.publicId : newPublicId(),
          });
        }
      }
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
    const response = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt }),
    });
    if (!response.ok) throw new Error('oauth ' + response.status);
    const body = await response.json();
    this._token = body.access_token;
    this._tokenExp = Date.now() + ((+body.expires_in || 3600) * 1000);
    return this._token;
  }

  async _rest(path) {
    const token = await this._accessToken();
    const response = await fetch(this.dbUrl + path + '?auth=' + encodeURIComponent(token));
    if (!response.ok) throw new Error('rest ' + response.status);
    return response.json();
  }

  async _put(path, body) {
    const token = await this._accessToken();
    const response = await fetch(this.dbUrl + path + '?auth=' + encodeURIComponent(token), { method: 'PUT', body: JSON.stringify(body) });
    if (!response.ok) throw new Error('put ' + response.status);
  }

  playerId(token) {
    let record = this.cache.get(token);
    if (!record) {
      record = { n: 0, g: 0, name: 'CREW', t: Date.now(), publicId: newPublicId() };
      this.cache.set(token, record);
    }
    return record.publicId;
  }

  _trim() {
    if (this.seenOrder.length > MAX_WINS_RECORDS) this.seen.delete(this.seenOrder.shift());
    if (this.cache.size > MAX_WINS_RECORDS) {
      const oldest = [...this.cache.entries()].sort((a, b) => a[1].t - b[1].t)[0];
      if (oldest) this.cache.delete(oldest[0]);
    }
  }

  _enqueue(token, fn) {
    const previous = this.queues.get(token) || Promise.resolve();
    const operation = previous.catch(() => {}).then(fn);
    this.queues.set(token, operation);
    const clean = () => { if (this.queues.get(token) === operation) this.queues.delete(token); };
    operation.then(clean, clean);
    return operation;
  }

  async _flush(token) {
    const entry = this.dirty.get(token);
    if (!entry) return;
    if (this.enabled) await this._put('/wins/' + token + '.json', entry.record);
    this.cache.set(token, entry.record);
    for (const key of entry.keys) { this.seen.add(key); this.seenOrder.push(key); }
    if (this.dirty.get(token) === entry) this.dirty.delete(token);
    this._trim();
  }

  _scheduleRetry(token) {
    if (!this.enabled || this.retryTimers.has(token) || !this.dirty.has(token)) return;
    const timer = setTimeout(() => {
      this.retryTimers.delete(token);
      this._enqueue(token, () => this._flush(token)).catch(() => this._scheduleRetry(token));
    }, 1000);
    if (timer.unref) timer.unref();
    this.retryTimers.set(token, timer);
  }

  async record(matchId, token, win, name) {
    const key = matchId + ':' + token;
    if (this.seen.has(key) || this.pending.has(key)) return;
    this.pending.add(key);
    const retryExisting = !!(this.dirty.get(token) && this.dirty.get(token).keys.has(key));
    try {
      await this._enqueue(token, async () => {
        if (!retryExisting && this.seen.has(key)) return;
        if (!retryExisting) {
          const existing = this.dirty.get(token);
          const current = (existing && existing.record) || this.cache.get(token) ||
            { n: 0, g: 0, publicId: this.playerId(token) };
          const next = {
            n: (current.n | 0) + (win ? 1 : 0), g: (current.g | 0) + 1,
            name: String(name || 'CREW').slice(0, 8), t: Date.now(), publicId: current.publicId,
          };
          const entry = existing || { record: current, keys: new Set() };
          entry.record = next; entry.keys.add(key); this.dirty.set(token, entry);
          // Keep the in-memory leaderboard accurate even while a durable write
          // is offline. The dirty entry is not marked seen until _flush works.
          this.cache.set(token, next);
        }
        try { await this._flush(token); }
        catch (e) { this._scheduleRetry(token); throw e; }
      });
    } finally { this.pending.delete(key); }
  }

  top() {
    return Object.fromEntries([...this.cache.values()]
      .filter((record) => record.g > 0)
      .sort((a, b) => (b.n - a.n) || (b.g - a.g) || (b.t - a.t))
      .slice(0, 12)
      .map((record) => [record.publicId, publicWinsRecord(record)]));
  }

  prune(now = Date.now()) {
    for (const [token, record] of this.cache) {
      if (record.g === 0 && now - record.t > TOKEN_TTL_MS) this.cache.delete(token);
    }
  }
}

class SlidingWindow {
  constructor(limit, windowMs, maxEntries = 2000) {
    this.limit = limit; this.windowMs = windowMs; this.maxEntries = maxEntries; this.entries = new Map();
  }
  values(key, now = Date.now()) {
    const values = (this.entries.get(key) || []).filter((at) => now - at < this.windowMs);
    if (values.length) this.entries.set(key, values); else this.entries.delete(key);
    return values;
  }
  limited(key, now = Date.now()) {
    this.prune(now);
    return this.values(key, now).length >= this.limit;
  }
  hit(key, now = Date.now()) {
    const values = this.values(key, now); values.push(now); this.entries.set(key, values);
    if (this.entries.size > this.maxEntries) this.entries.delete(this.entries.keys().next().value);
  }
  prune(now = Date.now()) {
    if (this.entries.size <= this.maxEntries) {
      for (const [key, values] of this.entries) if (!this.values(key, now).length) this.entries.delete(key);
      return;
    }
    for (const key of this.entries.keys()) { this.values(key, now); if (this.entries.size <= this.maxEntries) break; }
  }
}

function createGameServer(options = {}) {
  const port = options.port ?? process.env.PORT ?? 3000;
  const allowedOrigins = new Set(String(options.allowedOrigins ?? process.env.ALLOWED_ORIGINS ?? '')
    .split(',').map((s) => s.trim()).filter(Boolean));
  const wins = new WinsStore(options.wins || {});
  const rooms = new Map();
  const tokenSeat = new Map();
  const tokenInfo = new Map();
  const tokenSocket = new Map();
  const failedJoins = new SlidingWindow(15, 60000);
  const lobbyRequests = new SlidingWindow(30, 1000);
  let connectionCount = 0;
  let tickTimer = null, cleanupTimer = null, lastTick = Date.now(), tickCount = 0;

  function originAllowed(origin) {
    // Non-browser Socket.IO clients have no Origin header. Browser origins
    // are allowlisted; localhost is retained for development only.
    if (!origin) return true;
    if (allowedOrigins.has(origin)) return true;
    return /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
  }
  function corsOrigin(origin, callback) {
    if (originAllowed(origin)) callback(null, true);
    else callback(new Error('origin not allowed'));
  }
  function allowRequest(request, callback) {
    const allowed = originAllowed(request.headers && request.headers.origin);
    callback(allowed ? null : new Error('origin not allowed'), allowed);
  }

  const httpServer = http.createServer((req, res) => {
    if (req.url === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ ok: true }));
    }
    if (req.url === '/') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ name: 'last-credit-server', mode: 'authoritative', graphics: 'client' }));
    }
    res.writeHead(404); res.end('not found');
  });
  const io = new Server(httpServer, {
    cors: { origin: corsOrigin, credentials: false },
    allowRequest,
    maxHttpBufferSize: 8192,
    transports: ['websocket', 'polling'],
  });

  const bus = {
    toSeat(seat, event, data) { if (seat.socket) seat.socket.emit(event, data); },
    toRoom(code, event, data) { io.to('room:' + code).emit(event, data); },
  };
  function err(socket, msg, target = 'lobby') { socket.emit('error', { msg, target }); }
  function reply(callback, value) { if (typeof callback === 'function') callback(value); }
  function fail(socket, ack, msg, target = 'lobby') {
    err(socket, msg, target); reply(ack, { ok: false, error: msg }); return false;
  }
  function joinFail(socket, ack, msg) { return fail(socket, ack, msg, 'join'); }
  function ackFrom(data, ack) { return typeof data === 'function' ? data : ack; }
  function clientIp(socket) { return String(socket.handshake?.address || 'unknown').split(',')[0].trim(); }
  function newCode() {
    for (let tries = 0; tries < 50; tries++) {
      let code = '';
      for (let i = 0; i < 6; i++) code += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
      if (!rooms.has(code)) return code;
    }
    return crypto.randomBytes(4).toString('hex').toUpperCase().slice(0, 6);
  }
  function newSeatId() { return crypto.randomBytes(9).toString('base64url'); }
  function dedupeName(room, base) {
    const used = new Set([...room.seats.values()].map((s) => s.name.toLowerCase()));
    let name = base, n = 2;
    while (used.has(name.toLowerCase())) { name = base.slice(0, 7) + n; n++; }
    return name;
  }
  function syncHost(room) {
    const current = room.seats.get(room.hostSeatId);
    if (!current || !current.socket) {
      const next = [...room.seats.values()].find((s) => s.socket);
      room.hostSeatId = next ? next.id : null;
    }
  }
  function effectiveHostSeat(room) { syncHost(room); return room.seats.get(room.hostSeatId) || null; }
  function seatList(room) {
    syncHost(room);
    return [...room.seats.values()].map((s) => ({
      id: s.id, name: s.name, colour: s.colour, host: s.id === room.hostSeatId,
      conn: s.socket ? 1 : 0, nick: !!s.nick,
    }));
  }
  function emitRoomState(room) {
    syncHost(room);
    for (const seat of room.seats.values()) {
      if (!seat.socket) continue;
      seat.socket.emit('room:state', {
        code: room.code, name: room.name, priv: room.priv,
        expInSec: Math.max(0, Math.round((room.expiresAt - Date.now()) / 1000)),
        seats: seatList(room), hostSeatId: room.hostSeatId,
        isHost: room.hostSeatId === seat.id, mySeatId: seat.id,
        phase: room.phase, over: room.phase === 'over',
      });
    }
  }
  function lobbyPayload() {
    const now = Date.now(), list = [];
    for (const room of rooms.values()) {
      if (room.phase !== 'lobby' || room.expiresAt < now || room.priv) continue;
      list.push({ code: room.code, name: room.name, n: room.seats.size, exp: room.expiresAt, started: false });
    }
    list.sort((a, b) => b.exp - a.exp);
    return { rooms: list, wins: wins.top() };
  }
  function broadcastLobby() {
    const payload = lobbyPayload();
    for (const socket of io.sockets.sockets.values()) if (!socket.data.seatId) socket.emit('lobby:list', payload);
  }
  function clearSocketData(socket) {
    socket.data.seatId = null; socket.data.roomCode = null;
  }
  function roomExpired(room, now = Date.now()) {
    return !!room && ((room.phase === 'lobby' && room.expiresAt <= now) ||
      (room.phase === 'over' && room.overAt && now - room.overAt > OVER_TTL_MS));
  }
  function expireRoom(room, socket, ack, target = 'lobby') {
    if (!roomExpired(room)) return false;
    const message = room.phase === 'over' ? 'This shift has closed.' : 'This room has expired.';
    deleteRoom(room, message);
    if (socket) fail(socket, ack, message, target);
    return true;
  }
  function unbindSocket(seat, socket) {
    if (!seat || !socket) return;
    if (seat.socket === socket) seat.socket = null;
    try { socket.leave('room:' + seat.roomCode); } catch {}
    if (socket.data.seatId === seat.id) clearSocketData(socket);
    if (tokenSocket.get(seat.token) === socket) tokenSocket.delete(seat.token);
  }
  function detachSeat(seat, room) {
    if (!seat || !room.seats.has(seat.id)) return;
    const socket = seat.socket;
    room.seats.delete(seat.id);
    if (tokenSeat.get(seat.token)?.seat === seat) tokenSeat.delete(seat.token);
    if (socket) unbindSocket(seat, socket);
    seat.socket = null; seat.player = null; seat.inMatch = false;
    if (room.hostSeatId === seat.id) room.hostSeatId = null;
    syncHost(room);
  }
  function deleteRoom(room, reason, hostSeat = null) {
    for (const seat of [...room.seats.values()]) {
      const socket = seat.socket;
      if (tokenSeat.get(seat.token)?.seat === seat) tokenSeat.delete(seat.token);
      if (socket) {
        try { socket.leave('room:' + room.code); } catch {}
        clearSocketData(socket);
        if (tokenSocket.get(seat.token) === socket) tokenSocket.delete(seat.token);
        if (reason) socket.emit(seat === hostSeat ? 'leftRoom' : 'kicked', { reason });
      }
      seat.socket = null; seat.player = null; seat.inMatch = false;
    }
    rooms.delete(room.code);
    broadcastLobby();
  }
  function resetRoomToLobby(room) {
    for (const seat of [...room.seats.values()]) if (!seat.socket) detachSeat(seat, room);
    room.match = null; room.phase = 'lobby'; room.expiresAt = Date.now() + ROOM_TTL_MS; room.overAt = 0;
    for (const seat of room.seats.values()) { seat.player = null; seat.inMatch = false; }
    syncHost(room);
    if (!room.seats.size) return deleteRoom(room, null);
    emitRoomState(room); broadcastLobby();
  }
  function bindSeat(socket, room, seat) {
    if (!seat || seat.token !== socket.data.token || room.seats.get(seat.id) !== seat) throw new Error('seat ownership mismatch');
    const oldRoom = socket.data.roomCode ? rooms.get(socket.data.roomCode) : null;
    const oldSeat = oldRoom?.seats.get(socket.data.seatId);
    if (oldSeat && (oldRoom !== room || oldSeat !== seat)) {
      if (oldRoom.phase === 'match') throw new Error('leave the running shift first');
      detachSeat(oldSeat, oldRoom);
    }
    if (seat.socket && seat.socket !== socket) {
      seat.socket.data.replaced = true;
      try { seat.socket.disconnect(true); } catch {}
    }
    seat.socket = socket; seat.roomCode = room.code;
    socket.data.seatId = seat.id; socket.data.roomCode = room.code;
    socket.join('room:' + room.code);
    tokenSeat.set(seat.token, { room, seat });
    tokenSocket.set(seat.token, socket);
    if (seat.player) seat.player.lastSeenAt = Date.now();
  }
  function createSeat(socket, room) {
    const info = tokenInfo.get(socket.data.token) || {};
    const seat = {
      id: newSeatId(), token: socket.data.token, roomCode: room.code,
      name: dedupeName(room, sanitizeName(info.name, 'CREW')),
      colour: Number.isInteger(info.colour) && info.colour >= 0 && info.colour <= 0xffffff ? info.colour : PALETTE[crypto.randomInt(PALETTE.length)],
      socket: null, player: null, inMatch: false, joinedAt: Date.now(), nick: false,
    };
    room.seats.set(seat.id, seat);
    return seat;
  }
  function matchPayloadFor(room, seat, resume) {
    const match = room.match, p = seat.player, host = effectiveHostSeat(room);
    return {
      code: room.code, seatId: seat.id, matchId: match ? match.id : '', isHost: !!(host && host.id === seat.id),
      role: p ? p.role : 'citizen', myName: seat.name, myColour: seat.colour,
      x: p ? p.x : 0, z: p ? p.z : 0, yaw: p ? p.yaw : 0,
      alive: p ? p.alive : true, resume: !!resume,
      over: room.phase === 'over', outcome: match ? match.outcome : null,
      roster: seatList(room).map((s) => ({ id: s.id, n: s.name, c: s.colour })),
    };
  }
  function matchPlayer(socket) {
    const code = socket.data.roomCode, token = socket.data.token;
    const room = code ? rooms.get(code) : null;
    if (!room || room.phase !== 'match' || !room.match || room.match.phase === 'over') return null;
    const seat = room.seats.get(socket.data.seatId);
    const binding = tokenSeat.get(token);
    if (!seat || !seat.player || seat.socket !== socket || seat.token !== token) return null;
    if (!binding || binding.room !== room || binding.seat !== seat || tokenSocket.get(token) !== socket) return null;
    return { room, seat, match: room.match, player: seat.player };
  }
  function actionAllowed(socket, event, limit = 20) {
    if (!socket.data.actionWindows) socket.data.actionWindows = new Map();
    const key = event, now = Date.now();
    const values = (socket.data.actionWindows.get(key) || []).filter((at) => now - at < 1000);
    if (values.length >= limit) return false;
    values.push(now); socket.data.actionWindows.set(key, values);
    return true;
  }

  io.on('connection', (socket) => {
    if (connectionCount >= MAX_CONNECTIONS) { socket.disconnect(true); return; }
    connectionCount++;
    socket.data.lastActionAt = 0;
    socket.data.inputCount = 0; socket.data.inputWindow = Date.now();
    socket.data.actionWindows = new Map();
    socket.on('disconnect', () => { connectionCount = Math.max(0, connectionCount - 1); });

    socket.on('hello', (data, ack) => {
      ack = ackFrom(data, ack); if (typeof data === 'function') data = {};
      try {
        const supplied = data && validToken(data.token) ? data.token : null;
        if (socket.data.token && supplied && supplied !== socket.data.token) {
          err(socket, 'This connection is already authenticated as another player.');
          return reply(ack, { ok: false, error: 'token change rejected' });
        }
        // A valid-looking but unknown token is not adopted: this prevents
        // session fixation. Tokens loaded from durable wins storage are known
        // credentials and survive a server restart; all other tokens are new.
        const persisted = supplied && wins.cache.has(supplied);
        const token = socket.data.token || (supplied && (tokenInfo.has(supplied) || persisted) ? supplied : newToken());
        if (persisted && !tokenInfo.has(token)) tokenInfo.set(token, { lastSeenAt: Date.now() });
        const old = tokenSocket.get(token);
        if (old && old !== socket) { old.data.replaced = true; try { old.disconnect(true); } catch {} }
        const info = tokenInfo.get(token) || { lastSeenAt: Date.now() };
        if (data && data.name) info.name = sanitizeName(data.name, 'CREW');
        if (data && Number.isInteger(data.colour) && data.colour >= 0 && data.colour <= 0xffffff) info.colour = data.colour;
        info.lastSeenAt = Date.now();
        tokenInfo.set(token, info); tokenSocket.set(token, socket); socket.data.token = token;
        const playerId = wins.playerId(token);
        socket.emit('welcome', { token, playerId, wins: wins.top() });
        const binding = tokenSeat.get(token);
        if (binding) {
          const { room, seat } = binding;
          if (rooms.get(room.code) === room && roomExpired(room)) { expireRoom(room, socket, ack); return; }
          if (rooms.get(room.code) !== room || room.seats.get(seat.id) !== seat || seat.token !== token) {
            tokenSeat.delete(token); clearSocketData(socket);
            socket.emit('lobby:list', lobbyPayload());
          } else {
            bindSeat(socket, room, seat);
            socket.emit('room:joined', { code: room.code, seatId: seat.id });
            if (room.phase === 'match' && seat.player) {
              socket.emit('match:start', matchPayloadFor(room, seat, true));
              socket.emit('snap', room.match.snapshotFor(seat.player));
            } else emitRoomState(room);
          }
        } else socket.emit('lobby:list', lobbyPayload());
        reply(ack, { ok: true, playerId });
      } catch (e) { console.error('hello', e); err(socket, 'Could not authenticate.'); reply(ack, { ok: false, error: e.message }); }
    });

    socket.on('lobby:get', (data, ack) => {
      ack = ackFrom(data, ack);
      const ip = clientIp(socket);
      if (lobbyRequests.limited(ip)) return reply(ack, { ok: false, error: 'Too many lobby requests.' });
      lobbyRequests.hit(ip); socket.emit('lobby:list', lobbyPayload()); reply(ack, { ok: true });
    });

    socket.on('room:create', (data, ack) => {
      ack = ackFrom(data, ack); if (typeof data === 'function') data = {};
      try {
        if (!socket.data.token) return fail(socket, ack, 'Still connecting — try again in a moment.');
        if (rooms.size >= MAX_ROOMS) return fail(socket, ack, 'The server room limit has been reached.');
        const previous = tokenSeat.get(socket.data.token);
        if (previous?.room.phase === 'match') return fail(socket, ack, 'You are still in a running shift. Rejoin it first.');
        const code = newCode();
        const room = {
          code, name: sanitizeName(data && data.name, 'Shift').slice(0, 22) || 'Shift', priv: !!(data && data.priv),
          hostSeatId: null, seats: new Map(), createdAt: Date.now(), expiresAt: Date.now() + ROOM_TTL_MS,
          phase: 'lobby', match: null, overAt: 0, kickedTokens: new Set(),
        };
        if (previous) {
          detachSeat(previous.seat, previous.room);
          if (!previous.room.seats.size) deleteRoom(previous.room, null);
          else { emitRoomState(previous.room); broadcastLobby(); }
        }
        rooms.set(code, room);
        const seat = createSeat(socket, room); room.hostSeatId = seat.id;
        bindSeat(socket, room, seat);
        socket.emit('room:joined', { code, seatId: seat.id }); emitRoomState(room); broadcastLobby();
        reply(ack, { ok: true, code });
      } catch (e) { console.error('create', e); err(socket, 'Could not create the room.'); reply(ack, { ok: false, error: e.message }); }
    });

    socket.on('room:join', (data, ack) => {
      ack = ackFrom(data, ack); if (typeof data === 'function') data = {};
      try {
        if (!socket.data.token) return joinFail(socket, ack, 'Still connecting — try again in a moment.');
        const code = String((data && data.code) || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
        if (code.length < 4) return joinFail(socket, ack, 'Type the six-character code.');
        const ip = clientIp(socket);
        if (failedJoins.limited(ip)) return joinFail(socket, ack, 'Too many attempts — wait a minute and try again.');
        const room = rooms.get(code);
        if (!room) { failedJoins.hit(ip); return joinFail(socket, ack, `No room called ${code}. Check the code, or the host's twenty minutes ran out.`); }
        if (expireRoom(room, socket, ack, 'join')) return;
        if (room.kickedTokens.has(socket.data.token)) return joinFail(socket, ack, 'The host removed you from this room — you cannot rejoin it.');
        const existing = tokenSeat.get(socket.data.token);
        if (existing?.room === room) {
          bindSeat(socket, room, existing.seat);
          socket.emit('room:joined', { code, seatId: existing.seat.id });
          if (room.phase === 'match' && existing.seat.player) {
            socket.emit('match:start', matchPayloadFor(room, existing.seat, true));
            socket.emit('snap', room.match.snapshotFor(existing.seat.player));
          } else emitRoomState(room);
          return reply(ack, { ok: true, code });
        }
        // Validate the destination before detaching the old seat. A failed
        // join must not silently remove the player from their current room.
        if (room.phase === 'match') return joinFail(socket, ack, 'That shift is already running. Join once it ends.');
        if (room.phase === 'over') return joinFail(socket, ack, 'That shift has ended. Wait for the host to reset the room.');
        if (room.phase === 'lobby' && room.expiresAt < Date.now()) return joinFail(socket, ack, `Room ${code} has expired.`);
        if (room.seats.size >= 10) return joinFail(socket, ack, `Room ${code} is full.`);
        if (existing?.room.phase === 'match') return joinFail(socket, ack, 'You are still in a running shift. Rejoin it first.');
        if (existing) {
          detachSeat(existing.seat, existing.room);
          if (!existing.room.seats.size) deleteRoom(existing.room, null);
          else { emitRoomState(existing.room); broadcastLobby(); }
        }
        const seat = createSeat(socket, room); bindSeat(socket, room, seat);
        socket.emit('room:joined', { code, seatId: seat.id }); emitRoomState(room); broadcastLobby();
        reply(ack, { ok: true, code });
      } catch (e) { console.error('join', e); err(socket, 'Could not join that room.', 'join'); reply(ack, { ok: false, error: e.message }); }
    });

    socket.on('room:leave', (data, ack) => {
      ack = ackFrom(data, ack); if (typeof data === 'function') data = {};
      const code = socket.data.roomCode, room = code ? rooms.get(code) : null;
      const seat = room?.seats.get(socket.data.seatId);
      if (!room || !seat || seat.socket !== socket) { clearSocketData(socket); socket.emit('leftRoom', {}); return reply(ack, { ok: true }); }
      if (room.phase === 'match') {
        unbindSocket(seat, socket);
        if (seat.player) seat.player.lastSeenAt = Date.now();
        syncHost(room); emitRoomState(room);
        // Keep the match seat and token binding for the reconnect grace period.
      } else {
        detachSeat(seat, room);
        if (!room.seats.size) deleteRoom(room, null); else { emitRoomState(room); broadcastLobby(); }
      }
      socket.emit('leftRoom', {}); socket.emit('lobby:list', lobbyPayload()); reply(ack, { ok: true });
    });

    socket.on('room:delete', (data, ack) => {
      ack = ackFrom(data, ack); if (typeof data === 'function') data = {};
      try {
        const code = socket.data.roomCode, room = code ? rooms.get(code) : null;
        const seat = room?.seats.get(socket.data.seatId), host = room ? effectiveHostSeat(room) : null;
        if (!room || !seat || seat.socket !== socket) return fail(socket, ack, 'Join a room first.', 'room');
        if (!host || host.id !== seat.id) return fail(socket, ack, 'Only the host can delete this room.', 'room');
        if (room.phase === 'match') return fail(socket, ack, 'The room can only be deleted before the shift starts.', 'room');
        deleteRoom(room, 'The host deleted this room.', seat); reply(ack, { ok: true });
      } catch (e) { console.error('delete', e); reply(ack, { ok: false, error: e.message }); }
    });

    socket.on('room:nick', (data, ack) => {
      ack = ackFrom(data, ack); if (typeof data === 'function') data = {};
      try {
        const code = socket.data.roomCode, room = code ? rooms.get(code) : null;
        const seat = room?.seats.get(socket.data.seatId);
        if (!room || !seat || seat.socket !== socket) return fail(socket, ack, 'Join a room first, then pick your nickname.', 'nick');
        if (room.phase === 'match') return fail(socket, ack, 'Your nickname is locked for this shift — the match has already started.', 'nick');
        const nick = sanitizeNick(data && data.nick);
        if (!nick) return fail(socket, ack, 'That nickname is empty — try again.', 'nick');
        const lower = nick.toLowerCase();
        for (const other of room.seats.values()) if (other !== seat && other.name.toLowerCase() === lower) return fail(socket, ack, `"${nick}" is already taken in this room.`, 'nick');
        seat.name = nick; seat.nick = true; emitRoomState(room); reply(ack, { ok: true });
      } catch (e) { console.error('nick', e); reply(ack, { ok: false, error: e.message }); }
    });

    socket.on('room:kick', (data, ack) => {
      ack = ackFrom(data, ack); if (typeof data === 'function') data = {};
      try {
        const code = socket.data.roomCode, room = code ? rooms.get(code) : null;
        const seat = room?.seats.get(socket.data.seatId), host = room ? effectiveHostSeat(room) : null;
        if (!room || !seat || seat.socket !== socket) return fail(socket, ack, 'Join a room first.', 'room');
        if (!host || host.id !== seat.id) return fail(socket, ack, 'Only the host can kick players.', 'room');
        if (room.phase === 'match') return fail(socket, ack, 'Kicking works in the room before the shift starts.', 'room');
        const target = room.seats.get(String(data && data.seatId || ''));
        if (!target || target.id === seat.id) return fail(socket, ack, 'That player is not in the room.', 'room');
        room.kickedTokens.add(target.token);
        const targetSocket = target.socket;
        detachSeat(target, room);
        if (targetSocket) { targetSocket.emit('kicked', { reason: 'The host removed you from this room.' }); targetSocket.emit('lobby:list', lobbyPayload()); }
        emitRoomState(room); broadcastLobby(); reply(ack, { ok: true });
      } catch (e) { console.error('kick', e); reply(ack, { ok: false, error: e.message }); }
    });

    socket.on('match:start', (data, ack) => {
      ack = ackFrom(data, ack); if (typeof data === 'function') data = {};
      let room = null;
      try {
        const code = socket.data.roomCode; room = code ? rooms.get(code) : null;
        if (room && expireRoom(room, socket, ack)) return;
        if (!room || room.phase !== 'lobby') return fail(socket, ack, 'The room is not ready for a shift.', 'room');
        const seat = room.seats.get(socket.data.seatId), host = room ? effectiveHostSeat(room) : null;
        if (!seat || seat.socket !== socket || !host || host.id !== seat.id) return fail(socket, ack, 'Only the host can start the match.', 'room');
        for (const s of [...room.seats.values()]) if (!s.socket) detachSeat(s, room);
        const connected = [...room.seats.values()].filter((s) => s.socket && s.socket.connected !== false);
        if (connected.length < 2) return fail(socket, ack, 'Somebody else has to be in the room first — a shift needs at least two.', 'room');
        room.phase = 'match';
        room.match = new Match(room, connected, bus, {
          onOutcome: (rm, match) => {
            rm.phase = 'over';
            emitRoomState(rm);
            const writes = [];
            for (const p of match.players.values()) writes.push(wins.record(match.id, p.seat.token, match.isWinner(p), p.name));
            Promise.allSettled(writes).then(broadcastLobby).catch((e) => console.error('wins', e));
          },
        });
        for (const s of connected) s.socket.emit('match:start', matchPayloadFor(room, s, false));
        broadcastLobby(); reply(ack, { ok: true });
      } catch (e) { console.error('start', e); if (room) { room.phase = 'lobby'; room.match = null; } err(socket, 'Could not start the match.', 'room'); reply(ack, { ok: false, error: e.message }); }
    });

    socket.on('room:again', (data, ack) => {
      ack = ackFrom(data, ack); if (typeof data === 'function') data = {};
      const code = socket.data.roomCode, room = code ? rooms.get(code) : null;
      if (room && expireRoom(room, socket, ack)) return;
      const seat = room?.seats.get(socket.data.seatId);
      if (!room || !seat || seat.socket !== socket) return fail(socket, ack, 'Join a room first.', 'room');
      if (room.phase === 'over') {
        const host = effectiveHostSeat(room);
        if (host?.id === seat.id) resetRoomToLobby(room); else emitRoomState(room);
      } else if (room.phase === 'lobby') emitRoomState(room);
      reply(ack, { ok: true });
    });

    socket.on('input', (data) => {
      const ctx = matchPlayer(socket); if (!ctx) return;
      const now = Date.now();
      if (now - socket.data.inputWindow > 1000) { socket.data.inputWindow = now; socket.data.inputCount = 0; }
      if (++socket.data.inputCount > 90) return;
      ctx.match.setInput(ctx.player, data);
    });
    const action = (event, fn, limit = 20) => (data, ack) => {
      ack = ackFrom(data, ack); if (typeof data === 'function') data = {};
      const ctx = matchPlayer(socket);
      if (!ctx) return reply(ack, { ok: false, error: 'not in a running shift' });
      if (!actionAllowed(socket, event, limit)) {
        const message = 'Slow down — too many actions.';
        err(socket, message, 'toast'); return reply(ack, { ok: false, error: message });
      }
      try { const result = fn(ctx, data || {}); reply(ack, { ok: result !== false }); }
      catch (e) { console.error('action', e); reply(ack, { ok: false, error: 'action failed' }); }
    };
    socket.on('act:work', action('work', (ctx, d) => ctx.match.startWork(ctx.player, Number.isInteger(d.idx) ? d.idx : -1), 20));
    socket.on('act:mark', action('mark', (ctx, d) => ctx.match.mark(ctx.player, d.delay), 5));
    socket.on('act:radar', action('radar', (ctx) => ctx.match.toggleRadar(ctx.player), 5));
    socket.on('act:meet', action('meet', (ctx) => ctx.match.callMeeting(ctx.player), 5));
    socket.on('act:transfer', action('transfer', (ctx, d) => ctx.match.transfer(ctx.player, d.amount, d.targetId ? String(d.targetId) : null), 10));
    socket.on('chat', action('chat', (ctx, d) => ctx.match.chat(ctx.player, d.text), 20));
    socket.on('vote', action('vote', (ctx, d) => ctx.match.vote(ctx.player, d.target === 'skip' ? 'skip' : String(d.target || '')), 20));

    socket.on('disconnect', () => {
      if (socket.data.replaced) return;
      const token = socket.data.token;
      if (token && tokenSocket.get(token) === socket) tokenSocket.delete(token);
      const code = socket.data.roomCode, room = code ? rooms.get(code) : null;
      const seat = room?.seats.get(socket.data.seatId);
      if (!room || !seat || seat.socket !== socket) return;
      if (room.phase === 'match') {
        seat.socket = null;
        if (seat.player) seat.player.lastSeenAt = Date.now();
        syncHost(room); emitRoomState(room);
      } else {
        detachSeat(seat, room);
        if (!room.seats.size) deleteRoom(room, null); else { emitRoomState(room); if (room.phase === 'lobby') broadcastLobby(); }
      }
    });
  });

  function start() {
    if (tickTimer) return;
    lastTick = Date.now();
    tickTimer = setInterval(() => {
      const now = Date.now(), elapsed = Math.max(0.001, (now - lastTick) / 1000);
      lastTick = now; tickCount++;
      for (const room of rooms.values()) {
        const match = room.match; if (!match) continue;
        try {
          match.step(Math.min(0.1, elapsed), elapsed);
          if (match.phase === 'play') match.snapshotAll();
          else if (match.phase === 'meeting' && tickCount % 4 === 0) match.snapshotAll();
        } catch (e) { console.error('tick', room.code, e); }
      }
    }, 50);
    cleanupTimer = setInterval(() => {
      const now = Date.now(); let changed = false;
      for (const room of [...rooms.values()]) {
        if (room.phase === 'lobby' && room.expiresAt < now) { deleteRoom(room, 'This room expired.'); changed = true; }
        else if (room.phase === 'over' && room.overAt && now - room.overAt > OVER_TTL_MS) { deleteRoom(room, 'This room has closed.'); changed = true; }
        else if (!room.seats.size) { deleteRoom(room, null); changed = true; }
      }
      for (const [token, info] of tokenInfo) {
        if (!tokenSocket.has(token) && !tokenSeat.has(token) && now - (info.lastSeenAt || 0) > TOKEN_TTL_MS) tokenInfo.delete(token);
      }
      if (tokenInfo.size > MAX_TOKEN_INFO) {
        const oldest = [...tokenInfo.entries()]
          .filter(([token]) => !tokenSocket.has(token) && !tokenSeat.has(token))
          .sort((a, b) => (a[1].lastSeenAt || 0) - (b[1].lastSeenAt || 0));
        for (const [token] of oldest) { tokenInfo.delete(token); if (tokenInfo.size <= MAX_TOKEN_INFO) break; }
      }
      failedJoins.prune(now); lobbyRequests.prune(now); wins.prune(now);
      if (changed) broadcastLobby();
    }, 30000);
    httpServer.listen(port, HOST, () => {
      console.log(`last-credit server listening on ${HOST}:${httpServer.address().port}`);
      wins.init().catch((e) => console.error('[wins] init failed:', e.message));
    });
  }
  function stop() {
    if (tickTimer) clearInterval(tickTimer); if (cleanupTimer) clearInterval(cleanupTimer);
    tickTimer = cleanupTimer = null;
    return new Promise((resolve) => { try { io.close(() => resolve()); httpServer.close(() => resolve()); } catch { resolve(); } });
  }
  return { httpServer, io, rooms, tokenSeat, tokenInfo, tokenSocket, wins, start, stop, originAllowed };
}

if (require.main === module) {
  const app = createGameServer();
  app.start();
  const shutdown = () => app.stop().then(() => process.exit(0));
  process.on('SIGTERM', shutdown); process.on('SIGINT', shutdown);
}

module.exports = { createGameServer, WinsStore, SlidingWindow };
