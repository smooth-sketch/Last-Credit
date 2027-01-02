// Shared world data + physics helpers for the authoritative server.
// Data generated from the client build (grid, blocked bitmap probed via the
// game's own Nt collision fn, light field recomputed with the game's own
// algorithm, consoles/zones taken verbatim from the shipped code).
const fs = require('fs');
const path = require('path');

const DATA = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'game-data.json'), 'utf8'));
const SIZE = DATA.size; // 96
const GRID = DATA.grid;
const BLOCKED = DATA.blocked; // 384 strings of '0'/'1' at 0.25m, pre-inflated by Nt clearance
const BRES = DATA.blockedRes;
const LIGHT = DATA.light;
const ZONES = DATA.zones;
const CONSOLES = DATA.consoles;
const SPAWNS = DATA.spawns;

const Pe = {
  START: 300, BREATH: 10 / 6, MINT_RATE: 40 / 6, SHIFT: 4, PAY: 50,
  MARK_COST: 250, INHERIT: 0.7, MARK_CD: 25, SPEED: 4, MATCH: 720,
  MEET_GAP: 60, MEET_CALLS: 7, DISCUSS: 45, VOTE: 15, GRACE: 15,
  RADAR_BUDGET: 30, CHAT: 11, TRANSFER_RANGE: 9, WORK_RANGE: 2.6, WORK_KEEP: 3.0,
  VIS_RANGE: 40,
};

function finitePoint(x, z) { return Number.isFinite(x) && Number.isFinite(z); }
function blockedAt(x, z) {
  if (!finitePoint(x, z) || x < 0 || z < 0 || x >= SIZE || z >= SIZE) return true;
  const i = Math.floor(x / BRES), j = Math.floor(z / BRES);
  const row = BLOCKED[j];
  return !row || row[i] === '1';
}
// The bitmap was probed with the client's Nt (0.34m clearance), so a point
// test already includes player-radius clearance.
function freeAt(x, z) { return !blockedAt(x, z); }

function gridWall(x, z) {
  if (!finitePoint(x, z)) return true;
  const cx = Math.floor(x), cz = Math.floor(z);
  if (cx < 0 || cz < 0 || cx >= SIZE || cz >= SIZE) return true;
  const c = GRID[cz][cx];
  return c === '#' || c === 'S';
}

// Traverse the pre-inflated collision bitmap as well as the visual grid.
// This prevents a mark or transfer from crossing a prop even when the prop's
// grid cell is otherwise open. The DDA uses cell units, so no sample spacing
// can skip a thin blocked cell.
function blockedLos(x1, z1, x2, z2) {
  if (!finitePoint(x1, z1) || !finitePoint(x2, z2)) return false;
  if (blockedAt(x1, z1) || blockedAt(x2, z2)) return false;
  const sx = x1 / BRES, sz = z1 / BRES, ex = x2 / BRES, ez = z2 / BRES;
  let cx = Math.floor(sx), cz = Math.floor(sz);
  const endX = Math.floor(ex), endZ = Math.floor(ez);
  if (cx === endX && cz === endZ) return true;
  const dx = ex - sx, dz = ez - sz;
  const stepX = dx > 0 ? 1 : dx < 0 ? -1 : 0;
  const stepZ = dz > 0 ? 1 : dz < 0 ? -1 : 0;
  const absDx = Math.abs(dx), absDz = Math.abs(dz);
  const tDeltaX = stepX ? 1 / absDx : Infinity;
  const tDeltaZ = stepZ ? 1 / absDz : Infinity;
  let tMaxX = stepX ? (stepX > 0 ? cx + 1 - sx : sx - cx) / absDx : Infinity;
  let tMaxZ = stepZ ? (stepZ > 0 ? cz + 1 - sz : sz - cz) / absDz : Infinity;
  let guard = 0;
  while ((cx !== endX || cz !== endZ) && guard++ < SIZE * 8) {
    if (tMaxX < tMaxZ - 1e-12) {
      cx += stepX; tMaxX += tDeltaX;
    } else if (tMaxZ < tMaxX - 1e-12) {
      cz += stepZ; tMaxZ += tDeltaZ;
    } else {
      const sideAX = (cx + stepX + 0.5) * BRES, sideAZ = (cz + 0.5) * BRES;
      const sideBX = (cx + 0.5) * BRES, sideBZ = (cz + stepZ + 0.5) * BRES;
      if (blockedAt(sideAX, sideAZ) || blockedAt(sideBX, sideBZ)) return false;
      cx += stepX; cz += stepZ; tMaxX += tDeltaX; tMaxZ += tDeltaZ;
    }
    if (blockedAt((cx + 0.5) * BRES, (cz + 0.5) * BRES)) return false;
  }
  return cx === endX && cz === endZ;
}

// Grid supercover traversal. Unlike fixed-distance sampling, this cannot jump
// over a thin wall between two samples. Corner crossings are checked on both
// adjacent cells so a diagonal cannot slip through a corner either.
function los(x1, z1, x2, z2) {
  if (!finitePoint(x1, z1) || !finitePoint(x2, z2)) return false;
  let cx = Math.floor(x1), cz = Math.floor(z1);
  const endX = Math.floor(x2), endZ = Math.floor(z2);
  if (gridWall(x1, z1) || gridWall(x2, z2)) return false;
  if (!blockedLos(x1, z1, x2, z2)) return false;
  if (cx === endX && cz === endZ) return true;

  const dx = x2 - x1, dz = z2 - z1;
  const stepX = dx > 0 ? 1 : dx < 0 ? -1 : 0;
  const stepZ = dz > 0 ? 1 : dz < 0 ? -1 : 0;
  const absDx = Math.abs(dx), absDz = Math.abs(dz);
  const tDeltaX = stepX ? 1 / absDx : Infinity;
  const tDeltaZ = stepZ ? 1 / absDz : Infinity;
  let tMaxX = stepX ? (stepX > 0 ? (cx + 1 - x1) : (x1 - cx)) / absDx : Infinity;
  let tMaxZ = stepZ ? (stepZ > 0 ? (cz + 1 - z1) : (z1 - cz)) / absDz : Infinity;
  let guard = 0;

  while ((cx !== endX || cz !== endZ) && guard++ < SIZE * 4) {
    if (tMaxX < tMaxZ - 1e-12) {
      cx += stepX;
      tMaxX += tDeltaX;
    } else if (tMaxZ < tMaxX - 1e-12) {
      cz += stepZ;
      tMaxZ += tDeltaZ;
    } else {
      // At an exact corner, both side cells must be clear.
      if (gridWall(cx + stepX, cz) || gridWall(cx, cz + stepZ)) return false;
      cx += stepX; cz += stepZ;
      tMaxX += tDeltaX; tMaxZ += tDeltaZ;
    }
    if (gridWall(cx + 0.5, cz + 0.5)) return false;
  }
  return cx === endX && cz === endZ;
}

function lightAt(x, z) {
  if (!finitePoint(x, z)) return 0.12;
  const cx = Math.floor(x), cz = Math.floor(z);
  if (cx < 0 || cz < 0 || cx >= SIZE || cz >= SIZE) return 0.12;
  return LIGHT[cz * SIZE + cx];
}
// Mark identification range from attacker's light level (client: Ia()).
function idRange(x, z) { return 3.6 + 4.6 * lightAt(x, z); }

function zoneAt(x, z) {
  for (const [name, x1, z1, x2, z2] of ZONES) {
    if (x >= x1 && x <= x2 && z >= z1 && z <= z2) return name;
  }
  if (x <= 8 || x >= 87 || z <= 8 || z >= 87) return 'THE LOOP';
  return 'SERVICE CORRIDOR';
}

// Fisher–Yates is deliberately used instead of sort(() => Math.random() - .5),
// whose distribution depends on the JavaScript engine and is measurably biased.
function shuffle(array, random = Math.random) {
  for (let i = array.length - 1; i > 0; i--) {
    const j = Math.min(i, Math.max(0, Math.floor(random() * (i + 1))));
    [array[i], array[j]] = [array[j], array[i]];
  }
  return array;
}

const FREE_SPAWNS = [...new Set(SPAWNS.filter(([x, z]) => freeAt(x, z)).map(([x, z]) => `${x},${z}`))]
  .map((key) => key.split(',').map(Number));
const ATRIUM_ZONE = ZONES.find(([name]) => name === 'ATRIUM') || ['ATRIUM', 37, 37, 58, 58];
const ATRIUM_SPAWNS = FREE_SPAWNS.filter(([x, z]) =>
  x >= ATRIUM_ZONE[1] + 0.5 && x <= ATRIUM_ZONE[3] - 0.5 &&
  z >= ATRIUM_ZONE[2] + 0.5 && z <= ATRIUM_ZONE[4] - 0.5);

function randSpawn() {
  const pool = FREE_SPAWNS.length ? FREE_SPAWNS : SPAWNS;
  return [...(pool[(Math.random() * pool.length) | 0] || [47.5, 47.5])];
}

function atriumSpawns(count) {
  count = Number(count);
  if (!Number.isInteger(count) || count < 0 || count > 10) throw new RangeError('spawn count must be 0..10');
  if (!count) return [];
  const unique = [...new Set(ATRIUM_SPAWNS.map(([x, z]) => `${x},${z}`))].map((key) => key.split(',').map(Number));
  if (count > unique.length) throw new RangeError('not enough free atrium spawns');

  // Prefer the original six-metre spacing, but never fall back outside the
  // atrium. The later passes are only a guarantee for crowded/random layouts.
  for (const minDistance of [6, 5.5, 5, 4.5, 4, 3.5, 3, 0]) {
    const attempts = minDistance === 6 ? 16 : 4;
    for (let attempt = 0; attempt < attempts; attempt++) {
      const pts = [];
      for (const p of shuffle([...unique])) {
        if (pts.every(([px, pz]) => Math.hypot(px - p[0], pz - p[1]) > minDistance)) pts.push(p);
        if (pts.length === count) return shuffle(pts).map((p) => [...p]);
      }
    }
  }
  // The final pass is still atrium-only and duplicate-free.
  return shuffle([...unique]).slice(0, count).map((p) => [...p]);
}

// Post-meeting scatter: prefer a random zone point, then use the prevalidated
// spawn pool. Every fallback is free and in bounds; if the twelve-metre rule
// cannot be met, choose the point with the greatest available separation.
function scatterPoint(alivePlayers, self) {
  const others = alivePlayers.filter((p) => p !== self);
  const farEnough = ([x, z]) => others.every((p) => Math.hypot(p.x - x, p.z - z) > 12);
  for (let tries = 0; tries < 96; tries++) {
    const zone = ZONES[(Math.random() * ZONES.length) | 0];
    const x = zone[1] + 2 + Math.random() * Math.max(0, zone[3] - zone[1] - 4);
    const z = zone[2] + 2 + Math.random() * Math.max(0, zone[4] - zone[2] - 4);
    if (freeAt(x, z) && farEnough([x, z])) return [x, z];
  }
  const candidates = FREE_SPAWNS.filter(farEnough);
  if (candidates.length) return [...candidates[(Math.random() * candidates.length) | 0]];

  let best = null, bestScore = -Infinity;
  for (const p of FREE_SPAWNS) {
    const score = others.length ? Math.min(...others.map((o) => Math.hypot(o.x - p[0], o.z - p[1]))) : Infinity;
    if (score > bestScore) { bestScore = score; best = p; }
  }
  return best ? [...best] : randSpawn();
}

module.exports = {
  Pe, SIZE, GRID, ZONES, CONSOLES, SPAWNS, FREE_SPAWNS, ATRIUM_SPAWNS,
  blockedAt, freeAt, gridWall, blockedLos, los, lightAt, idRange, zoneAt, randSpawn,
  shuffle, atriumSpawns, scatterPoint,
};
