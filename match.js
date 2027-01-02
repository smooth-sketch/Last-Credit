// Authoritative match simulation. One Match per room.
// The server owns positions, credits, jobs, marks, deaths, meetings/votes,
// radar, transfers, chat and outcomes. Rendering stays on the client.
const crypto = require('crypto');
const W = require('./world');
const { Pe } = W;

const CAUSE_LABEL = { marked: 'marked', dry: 'ran dry', ejected: 'ejected', signal: 'signal lost' };
const DISCONNECT_GRACE_MS = 90 * 1000;

function sanitizeName(raw, fallback) {
  const s = String(raw || '').replace(/[<>&"']/g, '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 8);
  return s || fallback || 'CREW';
}

function finiteNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}
function clampNum(value, lo, hi) {
  return Math.max(lo, Math.min(hi, finiteNumber(value)));
}
function r1(value) { return Math.round(value * 10) / 10; }
function r2(value) { return Math.round(value * 100) / 100; }
function jobsLeft(player) { return Math.max(0, W.CONSOLES.length - player.jobs.size); }

class Match {
  constructor(room, seats, bus, hooks) {
    this.room = room;
    this.bus = bus;
    this.hooks = hooks || {};
    this.id = crypto.randomBytes(9).toString('hex');
    this.phase = 'play'; // play | meeting | over
    this.timeLeft = Pe.MATCH;
    this.startedAt = Date.now();
    this.graceUntil = 0;
    this.marks = 0;
    this.deaths = [];
    this.meeting = null;
    this.lastResult = null;
    this.outcome = null;
    this.round = 0;
    this.lastMeetingAt = 0;
    this._deathBatch = false;
    this._pendingInheritances = [];
    this._snapshotDirty = false;
    this.imposterDeathCause = null;

    const spawns = W.atriumSpawns(seats.length);
    const roles = new Array(seats.length).fill('citizen');
    const order = W.shuffle(seats.map((_, i) => i));
    if (order.length) roles[order[0]] = 'imposter';
    if (seats.length > 2 && order.length > 1) roles[order[1]] = 'mint';

    this.players = new Map();
    seats.forEach((seat, i) => {
      const p = {
        seat, id: seat.id, name: seat.name, colour: seat.colour,
        role: roles[i], x: spawns[i][0], z: spawns[i][1], yaw: Math.random() * Math.PI * 2,
        alive: true, bal: Pe.START, jobs: new Set(), work: null,
        markReadyAt: 0, pendingDeath: null, deathCause: null, markTargetId: null,
        radarOn: false, radarUsed: 0, calls: 0, lastCallAt: 0, lastChatAt: 0,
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
  requestSnapshot() { this._snapshotDirty = true; }

  // ---------- actions (all validated here) ----------
  setInput(p, data) {
    if (this.phase !== 'play' || !p.alive || !p.seat.socket) return false;
    const f = clampNum(data && data.f, -1, 1);
    const s = clampNum(data && data.s, -1, 1);
    const yaw = clampNum(data && data.yaw, -1e4, 1e4);
    p.input = { f, s, yaw, at: Date.now() };
    p.lastSeenAt = Date.now();
    return true;
  }

  startWork(p, idx) {
    if (this.phase !== 'play' || !p.alive) return false;
    if (!Number.isInteger(idx) || idx < 0 || idx >= W.CONSOLES.length) {
      this.toast(p, 'No workstation here.'); return false;
    }
    const c = W.CONSOLES[idx];
    if (p.jobs.has(idx)) { this.toast(p, `${c.name} is spent. One shift per job.`); return false; }
    if (Math.hypot(c.x - p.x, c.z - p.z) > Pe.WORK_RANGE) {
      this.toast(p, 'No workstation here.'); return false;
    }
    // Starting the same job repeatedly is idempotent. Switching jobs without
    // finishing/cancelling is rejected rather than resetting the channel.
    if (p.work) {
      if (p.work.idx === idx) return true;
      this.toast(p, 'Finish the current shift first.'); return false;
    }
    p.work = { idx, startedAt: Date.now() };
    this.requestSnapshot();
    return true;
  }

  mark(p, delayRaw) {
    if (this.phase !== 'play' || !p.alive) return false;
    if (p.role !== 'imposter') { this.toast(p, 'You are not the Imposter.'); return false; }
    const now = Date.now();
    if (now < this.graceUntil) { this.toast(p, 'Grace — marks are blocked for a few seconds.'); return false; }
    if (p.markReadyAt > now) {
      this.toast(p, `Mark recharging — ${Math.ceil((p.markReadyAt - now) / 1000)}s`); return false;
    }
    if (p.bal < Pe.MARK_COST) { this.toast(p, 'Not enough thermal credits to mark.'); return false; }
    const choices = [0, 15, 30, 45];
    const raw = delayRaw === undefined || delayRaw === null ? 15 : Number(delayRaw);
    if (!choices.includes(raw)) { this.toast(p, 'Choose an immediate, 15, 30, or 45 second mark.'); return false; }
    // A player may have only one outstanding mark. This also prevents a new
    // mark from silently replacing an existing target's death timer.
    for (const o of this.players.values()) {
      if (o.pendingDeath && o.pendingDeath.byId === p.id) {
        this.toast(p, 'You are already holding a mark.'); return false;
      }
    }
    const range = W.idRange(p.x, p.z);
    let best = null, bestD = Infinity;
    for (const o of this.players.values()) {
      if (!o.alive || o.id === p.id || o.pendingDeath) continue;
      const d = Math.hypot(o.x - p.x, o.z - p.z);
      if (d <= range && d < bestD && W.los(p.x, p.z, o.x, o.z)) { best = o; bestD = d; }
    }
    if (!best) { this.toast(p, 'Nobody in reach. You must be close, and seen.'); return false; }
    const delay = Math.min(raw, Math.max(0, this.timeLeft));
    p.bal -= Pe.MARK_COST;
    p.markReadyAt = now + Pe.MARK_CD * 1000;
    p.markTargetId = best.id;
    best.pendingDeath = { dueAt: now + delay * 1000, byId: p.id };
    this.send(p, 'event', { kind: 'markSent', name: best.name, dist: Math.round(bestD * 10) / 10, delay: Math.round(delay) });
    this.requestSnapshot();
    return true;
  }

  toggleRadar(p) {
    if (this.phase !== 'play' || p.role !== 'mint' || !p.alive) return false;
    if (p.radarOn) {
      p.radarOn = false;
      this.requestSnapshot();
      return true;
    }
    if (p.radarUsed >= Pe.RADAR_BUDGET) { this.toast(p, 'Radar spent for this match.'); return false; }
    p.radarOn = true;
    this.send(p, 'event', { kind: 'log', text: 'RADAR ACTIVE', cls: 'cold' });
    for (const o of this.players.values()) if (o !== p && o.alive) this.send(o, 'event', { kind: 'log', text: `${p.name} is sweeping radar.`, cls: 'cold' });
    this.requestSnapshot();
    return true;
  }

  callMeeting(p) {
    if (this.phase !== 'play' || !p.alive) return false;
    if (this.timeLeft <= 0) { this.finishTimeout(); return false; }
    if (p.role === 'imposter') { this.toast(p, 'The Imposter cannot call a meeting.'); return false; }
    if (p.calls >= Pe.MEET_CALLS) { this.toast(p, 'No meetings left this shift.'); return false; }
    const now = Date.now();
    if (p.lastCallAt && now - p.lastCallAt < Pe.MEET_GAP * 1000) {
      this.toast(p, `Meetings are ${Pe.MEET_GAP}s apart — ${Math.ceil((Pe.MEET_GAP * 1000 - (now - p.lastCallAt)) / 1000)}s to go.`);
      return false;
    }
    p.calls++; p.lastCallAt = now;
    // Radar is a play-phase ability only. No player retains a location feed
    // during a meeting, including the Mint.
    for (const o of this.players.values()) o.radarOn = false;
    const report = [];
    for (const d of this.deaths) {
      if (!d.reported && d.cause !== 'ejected') { report.push({ name: d.name, room: d.room }); d.reported = true; }
    }
    this.round++;
    this.lastMeetingAt = now;
    this.meeting = { round: this.round, stage: 'discuss', byId: p.id, endsAt: now + Pe.DISCUSS * 1000, report, votes: new Map() };
    this.phase = 'meeting';
    this.snapshotAll();
    return true;
  }

  vote(p, target) {
    const m = this.meeting;
    if (this.phase !== 'meeting' || !m || m.stage !== 'vote' || !p.alive || m.votes.has(p.id)) return false;
    if (Date.now() >= m.endsAt) return false;
    if (target !== 'skip' && (!this.players.has(target) || target === p.id || !this.players.get(target).alive)) return false;
    m.votes.set(p.id, target);
    this.requestSnapshot();
    return true;
  }

  transfer(p, amountRaw, targetId) {
    if (this.phase !== 'play' || !p.alive) return false;
    const n = Math.floor(clampNum(amountRaw, 0, 1e9));
    if (!n || n > Math.floor(p.bal)) { this.toast(p, 'Nothing to give.'); return false; }
    let best = null, bestD = Infinity;
    const prefer = targetId ? this.players.get(String(targetId)) : null;
    if (targetId && (!prefer || !prefer.alive || prefer.id === p.id)) { this.toast(p, 'Invalid recipient.'); return false; }
    const candidates = prefer ? [prefer] : [...this.players.values()];
    for (const o of candidates) {
      if (!o || !o.alive || o.id === p.id) continue;
      const d = Math.hypot(o.x - p.x, o.z - p.z);
      if (d <= Pe.TRANSFER_RANGE && d < bestD && W.los(p.x, p.z, o.x, o.z)) { best = o; bestD = d; }
    }
    if (!best) { this.toast(p, 'Nobody within reach to hand thermal credits to.'); return false; }
    p.bal -= n; best.bal += n;
    this.send(p, 'event', { kind: 'giftSent', name: best.name, amount: n });
    this.send(best, 'event', { kind: 'giftGot', amount: n });
    this.requestSnapshot();
    return true;
  }

  chat(p, textRaw) {
    if (!p.alive || (this.phase !== 'play' && this.phase !== 'meeting')) return false;
    const text = String(textRaw || '').trim().slice(0, 120);
    if (!text) return false;
    p.lastChatAt = Date.now();
    if (this.phase === 'meeting') {
      // The server, not the client-supplied scope, decides the channel. Echo
      // to the sender too so the client never has to display an unsent message.
      for (const o of this.players.values()) this.send(o, 'event', { kind: 'chat', from: p.name, text, meeting: true });
      return true;
    }
    for (const o of this.players.values()) {
      if (!o.alive) continue;
      if (o === p || (Math.hypot(o.x - p.x, o.z - p.z) <= Pe.CHAT && W.los(p.x, p.z, o.x, o.z))) {
        this.send(o, 'event', { kind: 'chat', from: p.name, text, meeting: false });
      }
    }
    return true;
  }

  // ---------- deaths / outcomes ----------
  kill(p, causeKey, byId, deferWin = false) {
    if (!p.alive || this.phase === 'over') return false;
    p.alive = false;
    p.deathCause = CAUSE_LABEL[causeKey] || causeKey;
    p.work = null; p.radarOn = false; p.pendingDeath = null; p.markTargetId = null;
    // A dead voter or a dead target can no longer participate in the ballot.
    // Prune those votes so the UI and the no-vote/all-skip result describe the
    // same authoritative ballot.
    if (this.meeting && this.meeting.votes) {
      let changed = false;
      for (const [voter, target] of this.meeting.votes) {
        if (voter === p.id || target === p.id) { this.meeting.votes.delete(voter); changed = true; }
      }
      if (changed) this.requestSnapshot();
    }
    const death = { seat: p.id, name: p.name, room: W.zoneAt(p.x, p.z), cause: causeKey, at: Date.now(), reported: false };
    this.deaths.push(death);
    this._lastDeath = death;
    if (p.role === 'imposter') this.imposterDeathCause = causeKey;
    if (p.role === 'imposter') {
      for (const o of this.players.values()) if (o.pendingDeath && o.pendingDeath.byId === p.id) o.pendingDeath = null;
    }
    if (causeKey === 'marked') {
      this.marks++;
      const by = byId ? this.players.get(byId) : null;
      if (by) {
        const amount = Math.round(p.bal * Pe.INHERIT);
        if (this._deathBatch) this._pendingInheritances.push({ by, amount, from: p.name });
        else this.applyInheritance(by, amount, p.name);
      }
    }
    this.send(p, 'event', { kind: 'youDied', cause: p.deathCause });
    if (causeKey !== 'ejected') this.logAll(`${p.name} has died. Cause: ${p.deathCause}.`, 'bad', p);
    if (p.role === 'mint') this.logAll('The Mint is gone. The heat stops being paid for.', 'bad', p);
    if (!deferWin && !this._deathBatch) this.checkWin();
    return true;
  }

  applyInheritance(by, amount, from) {
    if (!by || !by.alive || !Number.isFinite(amount) || amount <= 0) return;
    by.bal += amount;
    this.send(by, 'event', { kind: 'inherit', amount, from });
  }

  flushInheritances() {
    const pending = this._pendingInheritances.splice(0);
    for (const item of pending) this.applyInheritance(item.by, item.amount, item.from);
  }

  checkWin() {
    if (this.phase === 'over') return;
    const imp = [...this.players.values()].find((p) => p.role === 'imposter');
    if (!imp || !imp.alive) {
      const reason = this.imposterDeathCause === 'ejected' ? 'The Imposter was ejected.' : 'The Imposter was killed.';
      return this.finishMatch('crew', reason);
    }
    const alive = this.alivePlayers();
    if (alive.includes(imp) && alive.length <= (this.players.size > 2 ? 2 : 1)) {
      return this.finishMatch('imposter', 'Only two are left, and one of them is the Imposter.');
    }
  }

  finishTimeout() {
    // If the Imposter is already dead, crew wins. If the normal two-player
    // threshold has been reached, checkWin awards the Imposter first.
    this.checkWin();
    if (this.phase === 'over') return;
    const alive = this.alivePlayers();
    const imp = [...this.players.values()].find((p) => p.role === 'imposter');
    if (alive.length >= 3) return this.finishMatch('crew', 'The shift ended.');
    // A two-player shift starts with two people. During ordinary play the
    // special two-player rule waits for a death; at timeout the documented
    // "only two are left" rule is applied explicitly.
    if (this.players.size === 2 && alive.length === 2 && imp && imp.alive) {
      return this.finishMatch('imposter', 'Only two are left, and one of them is the Imposter.');
    }
    this.checkWin();
  }

  isWinner(p) {
    if (!this.outcome || !p.alive) return false;
    if (this.outcome.winner === 'imposter') return p.role === 'imposter';
    if (p.role === 'imposter') return false;
    if (this.outcome.reason === 'The shift ended.') return this.alivePlayers().length >= 3;
    return true;
  }

  finishMatch(winner, reason) {
    if (this.phase === 'over') return;
    this.phase = 'over';
    this.meeting = null;
    for (const p of this.players.values()) { p.pendingDeath = null; p.work = null; p.radarOn = false; }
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
  step(dt, elapsedDt = dt) {
    const now = Date.now();
    if (this.phase === 'over') return;
    const moveDt = Math.max(0.001, Math.min(0.1, finiteNumber(dt, 0.001)));
    const elapsed = Math.max(0, finiteNumber(elapsedDt, moveDt));
    this.timeLeft = Math.max(0, this.timeLeft - elapsed);
    this._deathBatch = true;
    try {
      // Apply all disconnect deaths without checking the outcome between them.
      for (const p of this.players.values()) {
        if (p.alive && !p.seat.socket && now - p.lastSeenAt > DISCONNECT_GRACE_MS) this.kill(p, 'signal', null, true);
      }

      if (this.phase === 'meeting') {
        this.checkWin();
        if (this.phase !== 'over' && this.timeLeft <= 0) this.finishTimeout();
        if (this.phase !== 'over') this.stepMeeting(now);
      } else if (this.phase === 'play') {
        if (this.timeLeft <= 0) {
          this.finishTimeout();
        } else {
          for (const p of this.players.values()) {
            if (!p.alive) continue;
            const inp = (now - p.input.at < 250 && p.seat.socket) ? p.input : { f: 0, s: 0, yaw: p.yaw };
            p.yaw = inp.yaw;
            let o = inp.f, l = inp.s;
            const magnitude = Math.hypot(o, l);
            if (magnitude > 1) { o /= magnitude; l /= magnitude; }
            if (magnitude > 0.01) {
              const h = Pe.SPEED * moveDt;
              const dx = (-Math.sin(p.yaw) * o + Math.cos(p.yaw) * l) * h;
              const dz = (-Math.cos(p.yaw) * o - Math.sin(p.yaw) * l) * h;
              // Sweep in short axis-separated steps. A single 0.4 m step after
              // a stalled tick can otherwise jump over a thin blocked cell.
              const steps = Math.max(1, Math.ceil(Math.hypot(dx, dz) / 0.2));
              for (let i = 0; i < steps; i++) {
                const nx = p.x + dx / steps, nz = p.z + dz / steps;
                if (W.freeAt(nx, p.z)) p.x = nx;
                if (W.freeAt(p.x, nz)) p.z = nz;
              }
            }
            if (!Number.isFinite(p.x) || !Number.isFinite(p.z)) {
              const safe = W.atriumSpawns(1)[0]; p.x = safe[0]; p.z = safe[1];
            }

            if (p.role === 'mint') p.bal += (Pe.MINT_RATE - Pe.BREATH) * elapsed;
            else if (p.role !== 'imposter') {
              p.bal -= Pe.BREATH * elapsed;
              if (p.bal <= 0) { p.bal = 0; this.kill(p, 'dry', null, true); continue; }
            }
            if (p.bal < 0) p.bal = 0;

            if (p.work) {
              const c = W.CONSOLES[p.work.idx];
              if (Math.hypot(c.x - p.x, c.z - p.z) > Pe.WORK_KEEP) p.work = null;
              else if (now - p.work.startedAt >= Pe.SHIFT * 1000) {
                p.jobs.add(p.work.idx); p.bal += Pe.PAY; p.work = null;
                this.send(p, 'event', { kind: 'jobPaid', amount: Pe.PAY, jobsLeft: jobsLeft(p) });
              }
            }

            if (p.radarOn) {
              p.radarUsed = Math.min(Pe.RADAR_BUDGET, p.radarUsed + elapsed);
              if (p.radarUsed >= Pe.RADAR_BUDGET) {
                p.radarOn = false;
                this.send(p, 'event', { kind: 'radarSpent' });
              }
            }

            if (p.pendingDeath && now >= p.pendingDeath.dueAt) {
              if (now < this.graceUntil) p.pendingDeath.dueAt = this.graceUntil;
              else {
                const byId = p.pendingDeath.byId;
                this.kill(p, 'marked', byId, true);
              }
            }
          }
        }
      }
    } finally {
      this._deathBatch = false;
      this.flushInheritances();
    }
    // Exactly one win evaluation after all deaths in this tick.
    if (this.phase !== 'over') this.checkWin();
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
    if (!m) return;
    const counts = {};
    let validVotes = 0;
    for (const [voter, target] of m.votes) {
      const vp = this.players.get(voter);
      if (!vp || !vp.alive) continue;
      if (target === 'skip') { validVotes++; continue; }
      const tp = this.players.get(target);
      if (!tp || !tp.alive) continue;
      validVotes++;
      counts[target] = (counts[target] || 0) + 1;
    }
    let ejected = null, tie = false;
    const entries = Object.entries(counts).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    if (entries.length) {
      const top = entries[0][1];
      const leaders = entries.filter(([, c]) => c === top);
      if (leaders.length === 1) ejected = leaders[0][0]; else tie = true;
    }
    const ejPlayer = ejected ? this.players.get(ejected) : null;
    this.lastResult = {
      round: m.round, ejectedId: ejected, ejectedName: ejPlayer ? ejPlayer.name : null,
      tie, noVotes: validVotes === 0, allSkip: validVotes > 0 && entries.length === 0, t: now,
    };
    this.meeting = null;
    this.phase = 'play';
    if (ejPlayer) {
      this.kill(ejPlayer, 'ejected', null, true);
      this.checkWin();
    }
    if (this.phase === 'over') return;
    const alive = this.alivePlayers();
    for (const p of alive) {
      const [x, z] = W.scatterPoint(alive, p);
      p.x = x; p.z = z; p.yaw = Math.random() * Math.PI * 2; p.work = null;
    }
    this.graceUntil = now + Pe.GRACE * 1000;
    // A mark that expired during the meeting cannot kill somebody during the
    // post-meeting grace period. Land it when grace ends instead.
    for (const p of this.players.values()) {
      if (p.pendingDeath && p.pendingDeath.dueAt < this.graceUntil) p.pendingDeath.dueAt = this.graceUntil;
    }
    this.snapshotAll();
  }

  // ---------- snapshots ----------
  snapshotFor(p, context = {}) {
    const now = context.now || Date.now();
    const players = context.players || [...this.players.values()];
    const roster = context.roster || players.map((o) => ({ id: o.id, n: o.name, c: o.colour, a: o.alive ? 1 : 0, conn: o.seat.socket ? 1 : 0 }));
    const near = [], radarP = [], nearby = [];
    const canSee = this.phase === 'play' && p.alive;
    if (canSee) {
      for (const o of players) {
        if (o.id === p.id || !o.alive) continue;
        const d = Math.hypot(o.x - p.x, o.z - p.z);
        const visible = d <= Pe.VIS_RANGE && W.los(p.x, p.z, o.x, o.z);
        if (visible) near.push({ id: o.id, x: r1(o.x), z: r1(o.z), yaw: r2(o.yaw) });
        if (visible && d <= Pe.TRANSFER_RANGE) nearby.push(o.id);
        // This is the Mint's only extra location feed. It exists only while
        // radar is active and only for the remaining 30-second budget.
        if (p.role === 'mint' && p.radarOn && p.radarUsed < Pe.RADAR_BUDGET) radarP.push({ id: o.id, x: r1(o.x), z: r1(o.z) });
      }
    }
    let meet = null;
    if (this.phase === 'meeting' && this.meeting) {
      const m = this.meeting;
      meet = {
        stage: m.stage, round: m.round, byName: (this.players.get(m.byId) || {}).name || 'CREW',
        endsInMs: Math.max(0, m.endsAt - now), report: m.report, votesTotal: this.alivePlayers().length,
        voted: [...m.votes.keys()], votes: Object.fromEntries(m.votes),
      };
    }
    return {
      t: now, time: Math.max(0, Math.round(this.timeLeft * 10) / 10), phase: this.phase,
      graceLeft: Math.max(0, Math.round((this.graceUntil - now) / 1000)),
      marks: this.marks, meetings: this.round,
      me: {
        role: p.role, bal: Math.round(p.bal * 10) / 10, alive: p.alive, dc: p.deathCause,
        jobs: [...p.jobs], markCd: Math.max(0, Math.round(((p.markReadyAt - now) / 1000) * 10) / 10),
        work: p.work ? { idx: p.work.idx, p: Math.min(1, (now - p.work.startedAt) / (Pe.SHIFT * 1000)) } : null,
        radarOn: p.radarOn && this.phase === 'play', radarUsed: Math.round(p.radarUsed * 10) / 10,
        radarRemaining: Math.max(0, Math.round((Pe.RADAR_BUDGET - p.radarUsed) * 10) / 10),
        calls: p.calls, meetCd: p.lastCallAt ? Math.max(0, Math.round((Pe.MEET_GAP * 1000 - (now - p.lastCallAt)) / 1000)) : 0,
        x: r1(p.x), z: r1(p.z), yaw: r2(p.yaw),
      },
      near, nearby, radarP, roster, meet,
      result: this.meeting ? null : this.lastResult,
      outcome: this.outcome,
    };
  }

  snapshotAll() {
    const players = [...this.players.values()];
    const now = Date.now();
    const roster = players.map((o) => ({ id: o.id, n: o.name, c: o.colour, a: o.alive ? 1 : 0, conn: o.seat.socket ? 1 : 0 }));
    for (const p of players) {
      if (p.seat.socket) this.bus.toSeat(p.seat, 'snap', this.snapshotFor(p, { players, roster, now }));
    }
    this._snapshotDirty = false;
  }
}

module.exports = { Match, sanitizeName, DISCONNECT_GRACE_MS };
