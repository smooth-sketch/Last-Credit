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

function blockedAt(x, z) {
  if (x < 0 || z < 0 || x >= SIZE || z >= SIZE) return true;
  const i = Math.floor(x / BRES), j = Math.floor(z / BRES);
  const row = BLOCKED[j];
  return !row || row[i] === '1';
}
// Bitmap was probed with the client's Nt (0.34m clearance), so a point test
// already includes player-radius clearance.
function freeAt(x, z) { return !blockedAt(x, z); }

function gridWall(x, z) {
  const cx = Math.floor(x), cz = Math.floor(z);
  if (cx < 0 || cz < 0 || cx >= SIZE || cz >= SIZE) return true;
  const c = GRID[cz][cx];
  return c === '#' || c === 'S';
}
// Line of sight exactly like client's Da(): sample grid walls every 0.4m.
function los(x1, z1, x2, z2) {
  const d = Math.hypot(x2 - x1, z2 - z1);
  const steps = Math.ceil(d / 0.4);
  for (let a = 1; a < steps; a++) {
    const t = a / steps;
    if (gridWall(x1 + (x2 - x1) * t, z1 + (z2 - z1) * t)) return false;
  }
  return true;
}

function lightAt(x, z) {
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

function randSpawn() { return SPAWNS[(Math.random() * SPAWNS.length) | 0]; }

const ATRIUM_SPAWNS = SPAWNS.filter(([x, z]) => x > 39 && x < 56 && z > 39 && z < 56);
function atriumSpawns(count) {
  const pts = [];
  const pool = [...SPAWNS].sort(() => Math.random() - 0.5);
  const atr = ATRIUM_SPAWNS.length ? ATRIUM_SPAWNS : pool;
  // Prefer atrium points at least 6m apart (mirrors client start scatter).
  for (const [x, z] of atr) {
    if (pts.every(([px, pz]) => Math.hypot(px - x, pz - z) > 6)) pts.push([x, z]);
    if (pts.length >= count) break;
  }
  for (const [x, z] of pool) {
    if (pts.length >= count) break;
    if (pts.every(([px, pz]) => Math.hypot(px - x, pz - z) > 6)) pts.push([x, z]);
  }
  while (pts.length < count) pts.push(randSpawn());
  return pts.slice(0, count);
}

// Post-meeting scatter, mirroring client's hy(): random point in a random
// zone rect, free, >12m from every other alive player, 400 tries max.
function scatterPoint(alivePlayers, self) {
  const Hs = (a, b) => a + Math.random() * (b - a);
  for (let tries = 0; tries < 400; tries++) {
    const zone = ZONES[(Math.random() * ZONES.length) | 0];
    const x = Hs(zone[1] + 2, zone[3] - 2), z = Hs(zone[2] + 2, zone[4] - 2);
    if (freeAt(x, z) && alivePlayers.every((p) => p === self || Math.hypot(p.x - x, p.z - z) > 12)) return [x, z];
  }
  return randSpawn();
}

module.exports = { Pe, SIZE, GRID, ZONES, CONSOLES, SPAWNS, blockedAt, freeAt, gridWall, los, lightAt, idRange, zoneAt, randSpawn, atriumSpawns, scatterPoint };
