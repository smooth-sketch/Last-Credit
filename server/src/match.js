// Authoritative match simulation. One Match per room.
// The server owns: positions (from inputs), balances, jobs, marks, deaths,
// meetings/votes, radar, transfers, chat routing, outcomes.
// bus: { toSeat(seat, event, data), toRoom(code, event, data) }
const crypto = require('crypto');
const W = require('./world');
const { Pe } = W;

const CAUSE_LABEL = { marked: 'marked', dry: 'ran dry', ejected: 'ejected', signal: 'signal lost' };
const DISCONNECT_GRACE_MS = 90 * 1000; // only counts down once the match has started

function sanitizeName(raw, fallback) {
  const s = String(raw || '').replace(/[<>&"']/g, '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 8);
  return s || fallback || 'CREW';
}

class Match {
  constructor(room, seats, bus, hooks) {
    this.room = room;
    this.bus = bus;
    this.hooks = hooks; // { onOutcome(room, match, winner) }
    this.id = crypto.randomBytes(9).toString('hex');
    this.phase = 'play'; // play | meeting | over
    this.timeLeft = Pe.MATCH;
    this.startedAt = Date.now();
    this.graceUntil = 0;
    this.marks = 0;
    this.deaths = []; // {seat,name,room,cause,at,reported}
    this.meeting = null;
    this.lastResult = null;
    this.outcome = null;
    this.round = 0;

    const spawns = W.atriumSpawns(seats.length);
    const roles = new Array(seats.length).fill('citizen');
    const order = seats.map((_, i) => i).sort(() => Math.random() - 0.5);
    roles[order[0]] = 'imposter';
    if (seats.length > 2) roles[order[1]] = 'mint';

    this.players = new Map(); // seatId -> player state
    seats.forEach((seat, i) => {
      const p = {
        seat, id: seat.id, name: seat.name, colour: seat.colour,
        role: roles[i], x: spawns[i][0], z: spawns[i][1], yaw: Math.random() * Math.PI * 2,
        alive: true, bal: Pe.START, jobs: new Set(), work: null,
        markReadyAt: 0, pendingDeath: null, deathCause: null,
        radarOn: false, radarUsed: 0, calls: 0, lastCallAt: 0,
        input: { f: 0, s: 0, yaw: 0, at: 0 },
        lastSeenAt: Date.now(),
      };
      seat.player = p;
      seat.inMatch = true;
      this.players.set(seat.id, p);
    });
  }

  alivePlayers() { return [...this.players.values()].filter((p) => p.alive); }
  playerBySeat(seat) { return seat ? this.players.get(seat.id) : null; }

  send(p, event, data) { if (p && p.seat.socket) this.bus.toSeat(p.seat, event, data); }
  toast(p, text, cls = 'bad') { this.send(p, 'event', { kind: 'toast', text, cls }); }
  logAll(text, cls = 'bad', except = null) {
    for (const p of this.players.values()) if (p !== except) this.send(p, 'event', { kind: 'log', text, cls });
  }

  // ---------- actions (all validated here) ----------
  setInput(p, data) {
    const f = clampNum(data && data.f, -1, 1), s = clampNum(data && data.s, -1, 1);
    const yaw = clampNum(data && data.yaw, -1e4, 1e4);
    p.input = { f, s, yaw: Number.isFinite(yaw) ? yaw : p.yaw, at: Date.now() };
    p.lastSeenAt = Date.now();
  }

  startWork(p, idx) {
    if (this.phase !== 'play' || !p.alive) return;
    if (!Number.isInteger(idx) || idx < 0 || idx >= W.CONSOLES.length) { this.toast(p, 'No workstation here.'); return; }
    const c = W.CONSOLES[idx];
    if (p.jobs.has(idx)) { this.toast(p, `${c.name} is spent. One shift per job.`); return; }
    if (Math.hypot(c.x - p.x, c.z - p.z) > Pe.WORK_RANGE) { this.toast(p, 'No workstation here.'); return; }
    p.work = { idx, startedAt: Date.now() };
  }

  mark(p, delayRaw) {
    if (this.phase !== 'play') return;
    if (p.role !== 'imposter') return this.toast(p, 'You are not the Imposter.');
    if (!p.alive) return;
    const now = Date.now();
    if (now < this.graceUntil) return this.toast(p, 'Grace — marks are blocked for a few seconds.');
    if (p.markReadyAt > now) return this.toast(p, `Mark recharging — ${Math.ceil((p.markReadyAt - now) / 1000)}s`);
    if (p.bal < Pe.MARK_COST) return this.toast(p, 'Not enough thermal credits to mark.');
    const choices = [0, 15, 30, 45];
    let delay = choices.reduce((best, v) => (Math.abs(v - (delayRaw || 0)) < Math.abs(best - (delayRaw || 0)) ? v : best), 15);
    const range = W.idRange(p.x, p.z);
    let best = null, bestD = Infinity;
    for (const o of this.players.values()) {
      if (!o.alive || o.id === p.id) continue;
      const d = Math.hypot(o.x - p.x, o.z - p.z);
      if (d <= range && d < bestD && W.los(p.x, p.z, o.x, o.z)) { best = o; bestD = d; }
    }
    if (!best) return this.toast(p, 'Nobody in reach. You must be close, and seen.');
    const t = Math.min(delay, Math.max(5, this.timeLeft - 2));
    p.bal -= Pe.MARK_COST;
    p.markReadyAt = now + Pe.MARK_CD * 1000;
    best.pendingDeath = { dueAt: now + t * 1000, byId: p.id };
    this.send(p, 'event', { kind: 'markSent', name: best.name, dist: Math.round(bestD * 10) / 10, delay: Math.round(t) });
  }

  toggleRadar(p) {
    if (p.role !== 'mint' || !p.alive) return;
    if (!p.radarOn && p.radarUsed >= Pe.RADAR_BUDGET) return this.toast(p, 'Radar spent for this match.');
    p.radarOn = !p.radarOn;
    if (p.radarOn) {
      this.send(p, 'event', { kind: 'log', text: 'RADAR ACTIVE', cls: 'cold' });
      for (const o of this.players.values()) if (o !== p && o.alive) this.send(o, 'event', { kind: 'log', text: `${p.name} is sweeping radar.`, cls: 'cold' });
    }
  }

  callMeeting(p) {
    if (this.phase !== 'play' || !p.alive) return;
    if (p.role === 'imposter') return this.toast(p, 'The Imposter cannot call a meeting.');
    if (p.calls >= Pe.MEET_CALLS) return this.toast(p, 'No meetings left this shift.');
    const now = Date.now();
    if (p.lastCallAt && now - p.lastCallAt < Pe.MEET_GAP * 1000) {
      return this.toast(p, `Meetings are ${Pe.MEET_GAP}s apart — ${Math.ceil(Pe.MEET_GAP - (now - p.lastCallAt) / 1000)}s to go.`);
    }
    p.calls++; p.lastCallAt = now; p.radarOn = false;
    const report = [];
    for (const d of this.deaths) {
      if (!d.reported && d.cause !== 'ejected') { report.push({ name: d.name, room: d.room }); d.reported = true; }
    }
    this.round++;
    this.meeting = {
      round: this.round, stage: 'discuss', byId: p.id,
      endsAt: now + Pe.DISCUSS * 1000, report, votes: new Map(),
    };
    this.phase = 'meeting';
    this.snapshotAll();
  }

  vote(p, target) {
    const m = this.meeting;
    if (!m || m.stage !== 'vote' || !p.alive || m.votes.has(p.id)) return;
    if (target !== 'skip' && (!this.players.has(target) || target === p.id)) return;
    m.votes.set(p.id, target);
    this.snapshotAll();
  }

  transfer(p, amountRaw, targetId) {
    if (this.phase !== 'play' || !p.alive) return;
    const n = Math.floor(clampNum(amountRaw, 0, 1e9));
    if (!n || n > Math.floor(p.bal)) return this.toast(p, 'Nothing to give.');
    let best = null, bestD = Infinity;
    const prefer = targetId ? this.players.get(targetId) : null;
    const candidates = prefer ? [prefer] : [...this.players.values()];
    for (const o of candidates) {
      if (!o || !o.alive || o.id === p.id) continue;
      const d = Math.hypot(o.x - p.x, o.z - p.z);
      if (d <= Pe.TRANSFER_RANGE && d < bestD) { best = o; bestD = d; }
    }
    if (!best) return this.toast(p, 'Nobody within reach to hand thermal credits to.');
    p.bal -= n; best.bal += n;
    this.send(p, 'event', { kind: 'giftSent', name: best.name, amount: n });
    this.send(best, 'event', { kind: 'giftGot', amount: n });
  }

  chat(p, textRaw, scope) {
    const text = String(textRaw || '').trim().slice(0, 120);
    if (!text) return;
    const now = Date.now();
    if (p.lastChatAt && now - p.lastChatAt < 700) return;
    p.lastChatAt = now;
    if (this.phase === 'meeting' && scope === 'meet') {
      for (const o of this.players.values()) if (o !== p) this.send(o, 'event', { kind: 'chat', from: p.name, text, meeting: true });
      return;
    }
    if (!p.alive || this.phase !== 'play') return;
    for (const o of this.players.values()) {
      if (o === p || !o.alive) continue;
      if (Math.hypot(o.x - p.x, o.z - p.z) <= Pe.CHAT) this.send(o, 'event', { kind: 'chat', from: p.name, text, meeting: false });
    }
  }

  // ---------- deaths / outcomes ----------
  kill(p, causeKey, byId) {
    if (!p.alive) return;
    p.alive = false;
    p.deathCause = CAUSE_LABEL[causeKey] || causeKey;
    p.work = null; p.radarOn = false; p.pendingDeath = null;
    this.deaths.push({ seat: p.id, name: p.name, room: W.zoneAt(p.x, p.z), cause: causeKey, at: Date.now(), reported: false });
    if (causeKey === 'marked') {
      this.marks++;
      const by = byId ? this.players.get(byId) : null;
      if (by) {
        const amt = Math.round(p.bal * Pe.INHERIT);
        by.bal += amt;
        if (amt > 0 && by.alive) this.send(by, 'event', { kind: 'inherit', amount: amt, from: p.name });
      }
    }
    this.send(p, 'event', { kind: 'youDied', cause: p.deathCause });
    if (causeKey !== 'ejected') this.logAll(`${p.name} has died. Cause: ${p.deathCause}.`, 'bad', p);
    if (p.role === 'mint') this.logAll('The Mint is gone. The heat stops being paid for.', 'bad', p);
    this.checkWin();
  }

  checkWin() {
    if (this.phase === 'over') return;
    const imp = [...this.players.values()].find((p) => p.role === 'imposter');
    if (!imp || !imp.alive) return this.finishMatch('crew', 'The Imposter was ejected.');
    const alive = this.alivePlayers();
    if (alive.includes(imp) && alive.length <= (this.players.size > 2 ? 2 : 1)) {
      return this.finishMatch('imposter', 'Only two are left, and one of them is the Imposter.');
    }
  }

  finishMatch(winner, reason) {
    if (this.phase === 'over') return;
    this.phase = 'over';
    this.meeting = null;
    const imp = [...this.players.values()].find((p) => p.role === 'imposter');
    this.outcome = { winner, imposterName: imp ? imp.name : 'unknown', reason };
    this.room.overAt = Date.now();
    this.snapshotAll();
    for (const p of this.players.values()) {
      this.send(p, 'event', { kind: 'outcome', winner, imposterName: this.outcome.imposterName, reason });
    }
    if (this.hooks && this.hooks.onOutcome) this.hooks.onOutcome(this.room, this);
  }

  // ---------- simulation tick ----------
  step(dt) {
    const now = Date.now();
    if (this.phase === 'over') return;

    // Disconnect grace: ONLY runs inside a started match (never in the lobby).
    for (const p of this.players.values()) {
      if (p.alive && !p.seat.socket && now - p.lastSeenAt > DISCONNECT_GRACE_MS) this.kill(p, 'signal', null);
      if (this.phase === 'over') return;
    }

    if (this.phase === 'meeting') { this.stepMeeting(now); return; }
    if (this.phase !== 'play') return;

    this.timeLeft -= dt;
    if (this.timeLeft <= 0) { this.timeLeft = 0; return this.finishMatch('crew', 'The shift ended.'); }

    for (const p of this.players.values()) {
      if (!p.alive) continue;
      // movement from validated inputs (stale input = stopped)
      const inp = (now - p.input.at < 250 && p.seat.socket) ? p.input : { f: 0, s: 0, yaw: p.yaw };
      p.yaw = inp.yaw;
      let o = inp.f, l = inp.s;
      const m = Math.hypot(o, l);
      if (m > 1) { o /= m; l /= m; }
      if (m > 0.01) {
        const h = Pe.SPEED * dt;
        const nx = p.x + (-Math.sin(p.yaw) * o + Math.cos(p.yaw) * l) * h;
        const nz = p.z + (-Math.cos(p.yaw) * o - Math.sin(p.yaw) * l) * h;
        const wasFree = W.freeAt(p.x, p.z);
        if ((wasFree || W.freeAt(nx, p.z)) && W.freeAt(nx, p.z)) p.x = nx;
        if ((wasFree || W.freeAt(p.x, nz)) && W.freeAt(p.x, nz)) p.z = nz;
      }
      // economy
      if (p.role === 'mint') p.bal += (Pe.MINT_RATE - Pe.BREATH) * dt;
      else if (p.role !== 'imposter') {
        p.bal -= Pe.BREATH * dt;
        if (p.bal <= 0) { p.bal = 0; this.kill(p, 'dry', null); if (this.phase === 'over') return; continue; }
      }
      if (p.bal < 0) p.bal = 0;
      // work channel
      if (p.work) {
        const c = W.CONSOLES[p.work.idx];
        if (Math.hypot(c.x - p.x, c.z - p.z) > Pe.WORK_KEEP) p.work = null;
        else if (now - p.work.startedAt >= Pe.SHIFT * 1000) {
          p.jobs.add(p.work.idx); p.bal += Pe.PAY; p.work = null;
          this.send(p, 'event', { kind: 'jobPaid', amount: Pe.PAY, jobsLeft: PeCountJobsLeft(p) });
        }
      }
      // radar budget drains only while active, only in play
      if (p.radarOn) {
        p.radarUsed += dt;
        if (p.radarUsed >= Pe.RADAR_BUDGET) { p.radarUsed = Pe.RADAR_BUDGET; p.radarOn = false; this.send(p, 'event', { kind: 'radarSpent' }); }
      }
      // pending marks landing
      if (p.pendingDeath && now >= p.pendingDeath.dueAt) {
        const byId = p.pendingDeath.byId;
        this.kill(p, 'marked', byId);
        if (this.phase === 'over') return;
      }
    }
  }

  stepMeeting(now) {
    const m = this.meeting;
    if (!m) { this.phase = 'play'; return; }
    if (m.stage === 'discuss' && now >= m.endsAt) {
      m.stage = 'vote';
      m.endsAt = now + Pe.VOTE * 1000;
      m.votes = new Map();
      this.snapshotAll();
      return;
    }
    if (m.stage === 'vote' && now >= m.endsAt) this.tally(now);
  }

  tally(now) {
    const m = this.meeting;
    const counts = {};
    for (const [voter, target] of m.votes) {
      const vp = this.players.get(voter);
      if (!vp || !vp.alive) continue;
      if (target === 'skip') continue;
      const tp = this.players.get(target);
      if (!tp || !tp.alive) continue;
      counts[target] = (counts[target] || 0) + 1;
    }
    let ejected = null, tie = false;
    const entries = Object.entries(counts).sort((a, b) => b[1] - a[1]);
    if (entries.length) {
      const top = entries[0][1];
      const leaders = entries.filter(([, c]) => c === top);
      if (leaders.length === 1) ejected = leaders[0][0]; else tie = true;
    }
    const ejPlayer = ejected ? this.players.get(ejected) : null;
    this.lastResult = {
      round: m.round, ejectedId: ejected, ejectedName: ejPlayer ? ejPlayer.name : null,
      tie, t: now,
    };
    this.meeting = null;
    this.phase = 'play';
    if (ejPlayer) this.kill(ejPlayer, 'ejected', null);
    if (this.phase === 'over') return;
    // scatter everyone alive, then grace
    const alive = this.alivePlayers();
    for (const p of alive) {
      const [x, z] = W.scatterPoint(alive, p);
      p.x = x; p.z = z; p.yaw = Math.random() * Math.PI * 2; p.work = null;
    }
    this.graceUntil = now + Pe.GRACE * 1000;
    this.snapshotAll();
  }

  // ---------- snapshots ----------
  snapshotFor(p) {
    const now = Date.now();
    const near = [], radarP = [];
    for (const o of this.players.values()) {
      if (o.id === p.id) continue;
      const d = Math.hypot(o.x - p.x, o.z - p.z);
      if (o.alive && d <= W.Pe.VIS_RANGE) near.push({ id: o.id, x: r1(o.x), z: r1(o.z), yaw: r2(o.yaw) });
      if (p.role === 'mint' && p.radarOn && o.alive) radarP.push({ id: o.id, x: r1(o.x), z: r1(o.z) });
    }
    const nearby = [];
    if (p.alive) for (const o of this.players.values()) {
      if (o !== p && o.alive && Math.hypot(o.x - p.x, o.z - p.z) <= Pe.TRANSFER_RANGE) nearby.push(o.id);
    }
    let meet = null;
    if (this.phase === 'meeting' && this.meeting) {
      const m = this.meeting;
      meet = {
        stage: m.stage, round: m.round, byName: (this.players.get(m.byId) || {}).name || 'CREW',
        endsInMs: Math.max(0, m.endsAt - now), report: m.report, votesTotal: this.alivePlayers().length,
        voted: [...m.votes.keys()],
      };
    }
    return {
      t: now, time: Math.max(0, Math.round(this.timeLeft * 10) / 10), phase: this.phase,
      graceLeft: Math.max(0, Math.round((this.graceUntil - now) / 1000)),
      marks: this.marks,
      me: {
        role: p.role, bal: Math.round(p.bal * 10) / 10, alive: p.alive, dc: p.deathCause,
        jobs: [...p.jobs], markCd: Math.max(0, Math.round(((p.markReadyAt - now) / 1000) * 10) / 10),
        work: p.work ? { idx: p.work.idx, p: Math.min(1, (now - p.work.startedAt) / (Pe.SHIFT * 1000)) } : null,
        radarOn: p.radarOn, radarUsed: Math.round(p.radarUsed * 10) / 10,
        calls: p.calls, meetCd: p.lastCallAt ? Math.max(0, Math.round((Pe.MEET_GAP * 1000 - (now - p.lastCallAt)) / 1000)) : 0,
        x: r1(p.x), z: r1(p.z), yaw: r2(p.yaw),
      },
      near, nearby, radarP,
      roster: [...this.players.values()].map((o) => ({ id: o.id, n: o.name, c: o.colour, a: o.alive ? 1 : 0, conn: o.seat.socket ? 1 : 0 })),
      meet, result: this.meeting ? null : this.lastResult,
      outcome: this.outcome,
    };
  }

  snapshotAll() {
    for (const p of this.players.values()) {
      if (p.seat.socket) this.bus.toSeat(p.seat, 'snap', this.snapshotFor(p));
    }
  }
}

function clampNum(v, lo, hi) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.max(lo, Math.min(hi, n));
}
function r1(v) { return Math.round(v * 10) / 10; }
function r2(v) { return Math.round(v * 100) / 100; }
function PeCountJobsLeft(p) { return W.CONSOLES.length - p.jobs.size; }

module.exports = { Match, sanitizeName, DISCONNECT_GRACE_MS };
