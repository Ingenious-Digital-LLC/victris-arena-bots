// Simultaneous-move forward-simulation search engine with exact Nash (Regret Matching+)
// solver and selective 2-ply tactical refinement.

// geo.ts is not published: it holds the shipped map data and grid math taken from the Victris
// simulator, which has no public licence. This bot does not load without it. See bots/README.md.
import {
  MapGeo,
  DIRS,
  DIR_TO_IDX,
  DX,
  DY,
  SUB,
  rayTilesScratch,
  RAY_X,
  RAY_Y,
} from "./geo.ts";
// sim.ts is not published: it re-implements the Victris match rules for look-ahead, and the
// Victris engine has no public licence. This bot does not load without it. See bots/README.md.
import {
  simStepInPlace,
  advanceProjectileTrace,
  copyStateInto,
  resolveDashLandings,
  cloneState,
  IDLE_ACTION,
  STATE_IDLE,
  ATK_NONE,
  ATK_RANGED,
  ATK_FROST,
  ATK_REPULSOR,
  type SimRules,
  type SimState,
  type SimAction,
  type SimFighter,
} from "./sim.ts";
import { evalState, type EvalScratch } from "./eval.ts";
import { detHash, type MatchTracker, type RawObservation, type Turn } from "./tracker.ts";

interface MoveOption {
  moveDir: number; // -1 or 0..7
  dashDir: number; // -1 or 0..7
  landCell: number;
  safeOrigins: number[]; // all tiles fighter might actually land on after simultaneous collisions
}

/** Attacks on a dash must be legal from all possible landing tiles. */
export function dashAimOrigins(
  geo: MapGeo,
  rules: SimRules,
  obs: RawObservation,
  startCell: number,
  dashDir: number,
  previewEnd: number,
): number[] {
  // Keep the existing conservative origins up to the preview tile.
  const origins = [startCell];
  let cur = startCell;
  let step = 0;
  for (; step < rules.dashDist; step++) {
    const nxt = geo.steps[cur * 8 + dashDir];
    if (nxt < 0) return origins;
    cur = nxt;
    origins.push(cur);
    if (cur === previewEnd) break;
  }
  if (step + 1 >= rules.dashDist) return origins;

  // If the preview ended early but the next tile is open, an opponent occupies
  // it, even in fog. Only a simultaneous dash can vacate it in time.
  const blockedCell = geo.steps[previewEnd * 8 + dashDir];
  if (blockedCell < 0) return origins;
  const enemy = obs.enemies[0];
  if (enemy && (geo.cellPos(enemy.pos) !== blockedCell || enemy.dash_cooldown > 0
    || (enemy.state ?? "idle") !== "idle")) return origins;

  const self = { pos: startCell };
  const opponent = { pos: blockedCell };
  for (let enemyDir = 0; enemyDir < DIRS.length; enemyDir++) {
    self.pos = startCell;
    opponent.pos = blockedCell;
    resolveDashLandings(geo, rules.dashDist, self, opponent, dashDir, enemyDir);
    if (!origins.includes(self.pos)) origins.push(self.pos);
  }
  return origins;
}

/** True if any open tile within Chebyshev `maxDist` of `centerCell` is hidden from `viewerCell`. */
function hasUnseenWithin(
  geo: MapGeo,
  rules: SimRules,
  viewerCell: number,
  centerCell: number,
  maxDist: number,
): boolean {
  if (geo.isOpenArena) {
    return geo.dist(viewerCell, centerCell) + maxDist > rules.sightRadius;
  }
  const cx = geo.xs[centerCell];
  const cy = geo.ys[centerCell];
  const minX = Math.max(0, cx - maxDist);
  const maxX = Math.min(geo.width - 1, cx + maxDist);
  const minY = Math.max(0, cy - maxDist);
  const maxY = Math.min(geo.height - 1, cy + maxDist);
  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      const c = y * geo.width + x;
      if (!geo.walls[c] && !geo.canSee(viewerCell, c, rules.sightRadius)) return true;
    }
  }
  return false;
}

/** Exact possible post-Phase-3 landing origins for a legal single-tile move (`myPos -> landPos`). */
export function exactMoveOrigins(
  geo: MapGeo,
  rules: SimRules,
  obs: RawObservation,
  myPos: number,
  landPos: number,
): number[] {
  if (landPos === myPos) return [myPos];
  if (obs.enemies.length > 0) {
    for (let k = 0; k < obs.enemies.length; k++) {
      const enemy = obs.enemies[k];
      if ((enemy.state ?? "idle") !== "idle") continue;
      const ePos = geo.cell(enemy.pos[0], enemy.pos[1]);
      // Could enemy step onto landPos in Phase 3?
      if (geo.dist(ePos, landPos) === 1) {
        const base = ePos * 8;
        for (let d = 0; d < 8; d++) {
          if (geo.steps[base + d] === landPos) return [landPos, myPos];
        }
      }
      // Could enemy dash and end Phase 2 on landPos (blocking our Phase 3 move)?
      if (enemy.dash_cooldown === 0 && geo.dist(ePos, landPos) <= rules.dashDist) {
        for (let d = 0; d < 8; d++) {
          if (geo.walk(ePos, d, rules.dashDist, myPos) === landPos) return [landPos, myPos];
        }
      }
    }
    return [landPos];
  }
  // Enemy unseen: can an unseen enemy reach landPos via step or dash?
  return hasUnseenWithin(geo, rules, myPos, landPos, rules.dashDist) ? [landPos, myPos] : [landPos];
}

/** Exact possible post-Phase-2 landing origins for a legal dash (`myPos` in `dashDir`, preview `previewEnd`). */
export function exactDashOrigins(
  geo: MapGeo,
  rules: SimRules,
  obs: RawObservation,
  myPos: number,
  dashDir: number,
  previewEnd: number,
): number[] {
  if (obs.enemies.length === 1) {
    const enemy = obs.enemies[0];
    const ePos = geo.cell(enemy.pos[0], enemy.pos[1]);
    // Only a simultaneous enemy dash can alter our Phase-2 landing relative to previewEnd!
    if ((enemy.state ?? "idle") !== "idle" || enemy.dash_cooldown > 0) {
      return [previewEnd];
    }
    if (geo.dist(myPos, ePos) > 2 * rules.dashDist + 1) {
      return [previewEnd];
    }
    const origins: number[] = [];
    const self = { pos: myPos };
    const opponent = { pos: ePos };
    for (let enemyDir = -1; enemyDir < DIRS.length; enemyDir++) {
      self.pos = myPos;
      opponent.pos = ePos;
      resolveDashLandings(geo, rules.dashDist, self, opponent, dashDir, enemyDir);
      if (!origins.includes(self.pos)) origins.push(self.pos);
    }
    return origins;
  }
  if (obs.enemies.length === 0) {
    let cur = myPos;
    for (let step = 0; step < rules.dashDist; step++) {
      const nxt = geo.steps[cur * 8 + dashDir];
      if (nxt < 0) break;
      cur = nxt;
      if (hasUnseenWithin(geo, rules, myPos, cur, rules.dashDist)) {
        return dashAimOrigins(geo, rules, obs, myPos, dashDir, previewEnd);
      }
    }
    return [previewEnd];
  }
  return dashAimOrigins(geo, rules, obs, myPos, dashDir, previewEnd);
}

/** Check if frostburst targetCell is strictly legal from EVERY possible actual landing origin. */
function isFrostStrictlyLegal(
  geo: MapGeo,
  rules: SimRules,
  origins: readonly number[],
  targetCell: number,
): boolean {
  if (targetCell < 0 || targetCell >= geo.cells || geo.walls[targetCell]) return false;
  for (let i = 0; i < origins.length; i++) {
    const orig = origins[i];
    if (orig === targetCell) return false;
    if (geo.dist(orig, targetCell) > rules.frostRange) return false;
    if (!geo.canSee(orig, targetCell, rules.sightRadius)) return false;
  }
  return true;
}

/**
 * Extend ranged target along the same integer ray from `landCell` if needed so it NEVER
 * equals any possible `safeOrigin` (preventing bad_target if our move/dash is blocked!).
 */
function makeSafeRangedTarget(
  geo: MapGeo,
  landCell: number,
  origins: readonly number[],
  tx: number,
  ty: number,
): [number, number] | null {
  const ox = geo.xs[landCell];
  const oy = geo.ys[landCell];
  let dx = tx - ox;
  let dy = ty - oy;
  if (dx === 0 && dy === 0) return null;

  let hitOrigin = false;
  for (let i = 0; i < origins.length; i++) {
    if (geo.xs[origins[i]] === tx && geo.ys[origins[i]] === ty) {
      hitOrigin = true;
      break;
    }
  }
  if (!hitOrigin && Math.abs(tx) <= 1000 && Math.abs(ty) <= 1000) {
    return [tx, ty];
  }
  // Scale direction outward far past map edge (preserves exact ray angle from landCell)
  const major = Math.max(Math.abs(dx), Math.abs(dy));
  const mult = Math.max(2, Math.min(30, Math.floor(800 / major)));
  const nx = ox + dx * mult;
  const ny = oy + dy * mult;
  if (Math.abs(nx) > 1000 || Math.abs(ny) > 1000) return null;
  for (let i = 0; i < origins.length; i++) {
    if (geo.xs[origins[i]] === nx && geo.ys[origins[i]] === ny) return null;
  }
  return [nx, ny];
}

/** Check whether a ray from (ox, oy) -> (tx, ty) sweeps `targetCell` within `maxTicks` (incl. 1 bounce). */
function rayHitsCell(
  geo: MapGeo,
  rules: SimRules,
  ox: number,
  oy: number,
  tx: number,
  ty: number,
  targetCell: number,
  maxTicks: number,
): number {
  // Returns tick offset (0..maxTicks-1) of hit, or -1 if no hit
  if (ox === tx && oy === ty) return -1;
  let curOx = ox, curOy = oy, curTx = tx, curTy = ty;
  let curPx = ox, curPy = oy;
  let traveled = 0;
  let bounces = rules.rangedBounces;
  const goalX = geo.xs[targetCell];
  const goalY = geo.ys[targetCell];

  for (let h = 0; h < maxTicks; h++) {
    const to = traveled + rules.rangedSpeed * SUB;
    const count = rayTilesScratch(curOx, curOy, curTx, curTy, traveled, to);
    let lastX = curPx, lastY = curPy;
    let bounced = false;
    for (let i = 0; i < count; i++) {
      const ex = RAY_X[i];
      const ey = RAY_Y[i];
      if (geo.isWallXY(ex, ey)) {
        const wx = ex - lastX;
        const wy = ey - lastY;
        if (bounces > 0 && Math.abs(wx) + Math.abs(wy) === 1) {
          const dx = curTx - curOx;
          const dy = curTy - curOy;
          curOx = lastX; curOy = lastY;
          curTx = lastX + (wx !== 0 ? -dx : dx);
          curTy = lastY + (wy !== 0 ? -dy : dy);
          curPx = lastX; curPy = lastY;
          traveled = 0;
          bounces--;
          bounced = true;
          break;
        }
        return -1;
      }
      if (ex === goalX && ey === goalY) return h;
      lastX = ex;
      lastY = ey;
    }
    if (!bounced) {
      traveled = to;
      curPx = lastX;
      curPy = lastY;
    }
  }
  return -1;
}

/** Find a 1-bounce ricochet target from `fromCell` that hits `targetCell` when LOS is blocked. */
function findRicochetTarget(
  geo: MapGeo,
  rules: SimRules,
  fromCell: number,
  targetCell: number,
): [number, number] | null {
  if (geo.isOpenArena || rules.rangedBounces <= 0) return null;
  if (geo.dist(fromCell, targetCell) > 7) return null;
  const ox = geo.xs[fromCell], oy = geo.ys[fromCell];
  const tx = geo.xs[targetCell], ty = geo.ys[targetCell];

  // Try reflecting target across nearby walls (columns/pillars/edges) within radius 6
  const minX = Math.max(-1, Math.min(ox, tx) - 3);
  const maxX = Math.min(geo.width, Math.max(ox, tx) + 3);
  const minY = Math.max(-1, Math.min(oy, ty) - 3);
  const maxY = Math.min(geo.height, Math.max(oy, ty) + 3);

  let bestHitTicks = 99;
  let bestTarget: [number, number] | null = null;

  // Test cardinal reflections off flat wall faces adjacent to open tiles near midpoint
  const tested = new Set<number>();
  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      if (!geo.isWallXY(x, y)) continue;
      // Reflect across vertical wall face (x -> x-1 or x+1)
      if (geo.isOpenXY(x - 1, y)) {
        const rx = 2 * (x - 1) - tx;
        const ry = ty;
        const k = (rx + 50) * 100 + (ry + 50);
        if (!tested.has(k)) {
          tested.add(k);
          const h = rayHitsCell(geo, rules, ox, oy, rx, ry, targetCell, 4);
          if (h >= 0 && h < bestHitTicks) { bestHitTicks = h; bestTarget = [rx, ry]; }
        }
      }
      if (geo.isOpenXY(x + 1, y)) {
        const rx = 2 * (x + 1) - tx;
        const ry = ty;
        const k = (rx + 50) * 100 + (ry + 50);
        if (!tested.has(k)) {
          tested.add(k);
          const h = rayHitsCell(geo, rules, ox, oy, rx, ry, targetCell, 4);
          if (h >= 0 && h < bestHitTicks) { bestHitTicks = h; bestTarget = [rx, ry]; }
        }
      }
      // Reflect across horizontal wall face
      if (geo.isOpenXY(x, y - 1)) {
        const rx = tx;
        const ry = 2 * (y - 1) - ty;
        const k = (rx + 50) * 100 + (ry + 50);
        if (!tested.has(k)) {
          tested.add(k);
          const h = rayHitsCell(geo, rules, ox, oy, rx, ry, targetCell, 4);
          if (h >= 0 && h < bestHitTicks) { bestHitTicks = h; bestTarget = [rx, ry]; }
        }
      }
      if (geo.isOpenXY(x, y + 1)) {
        const rx = tx;
        const ry = 2 * (y + 1) - ty;
        const k = (rx + 50) * 100 + (ry + 50);
        if (!tested.has(k)) {
          tested.add(k);
          const h = rayHitsCell(geo, rules, ox, oy, rx, ry, targetCell, 4);
          if (h >= 0 && h < bestHitTicks) { bestHitTicks = h; bestTarget = [rx, ry]; }
        }
      }
      if (bestHitTicks <= 1) return bestTarget;
    }
  }
  return bestTarget;
}

/** Generate legal movement options for our fighter strictly from obs.moves & obs.dashes. */
function getMyMoveOptions(
  geo: MapGeo,
  rules: SimRules,
  obs: RawObservation,
): MoveOption[] {
  const myPos = geo.cell(obs.self.pos[0], obs.self.pos[1]);
  const out: MoveOption[] = [
    { moveDir: -1, dashDir: -1, landCell: myPos, safeOrigins: [myPos] },
  ];
  for (let i = 0; i < obs.moves.length; i++) {
    const m = obs.moves[i];
    const d = DIR_TO_IDX[m.dir];
    if (d === undefined) continue;
    const land = geo.cell(m.tile[0], m.tile[1]);
    out.push({
      moveDir: d,
      dashDir: -1,
      landCell: land,
      safeOrigins: exactMoveOrigins(geo, rules, obs, myPos, land),
    });
  }
  for (let i = 0; i < obs.dashes.length; i++) {
    const da = obs.dashes[i];
    const d = DIR_TO_IDX[da.dir];
    if (d === undefined) continue;
    const land = geo.cell(da.tile[0], da.tile[1]);
    out.push({
      moveDir: -1,
      dashDir: d,
      landCell: land,
      safeOrigins: exactDashOrigins(geo, rules, obs, myPos, d, land),
    });
  }
  return out;
}

/** Generate plausible legal movements for a fighter in `state`. */
function getFighterMoves(geo: MapGeo, rules: SimRules, f: SimFighter, otherPos: number): MoveOption[] {
  const out: MoveOption[] = [
    { moveDir: -1, dashDir: -1, landCell: f.pos, safeOrigins: [f.pos] },
  ];
  if (!f.alive || f.state !== STATE_IDLE) return out;
  if (f.cdMove === 0) {
    const base = f.pos * 8;
    for (let d = 0; d < 8; d++) {
      const nxt = geo.steps[base + d];
      if (nxt >= 0 && nxt !== otherPos) {
        out.push({ moveDir: d, dashDir: -1, landCell: nxt, safeOrigins: [nxt, f.pos] });
      }
    }
  }
  if (f.cdDash === 0) {
    for (let d = 0; d < 8; d++) {
      const end = geo.walk(f.pos, d, rules.dashDist, otherPos);
      if (end !== f.pos) {
        out.push({ moveDir: -1, dashDir: d, landCell: end, safeOrigins: [end, f.pos] });
      }
    }
  }
  return out;
}

/** Check if fighter is currently inside an active enemy slow area. */
function isSlowedByEnemy(state: SimState, f: SimFighter): boolean {
  for (let i = 0; i < state.areas.length; i++) {
    const a = state.areas[i];
    if (a.owner === f.id || state.tick > a.explodesTick) continue;
    const tiles = a.tiles;
    for (let j = 0; j < tiles.length; j++) {
      if (tiles[j] === f.pos) return true;
    }
  }
  return false;
}

const MAX_ACT = 48;
const NASH_REG_P = new Float64Array(MAX_ACT);
const NASH_REG_Q = new Float64Array(MAX_ACT);
const NASH_SUM_P = new Float64Array(MAX_ACT);
const NASH_SUM_Q = new Float64Array(MAX_ACT);
const NASH_CUR_P = new Float64Array(MAX_ACT);
const NASH_CUR_Q = new Float64Array(MAX_ACT);
const NASH_ROW_V = new Float64Array(MAX_ACT);
const NASH_COL_V = new Float64Array(MAX_ACT);

const ROOT_P1 = new Float64Array(MAX_ACT);
const ROOT_Q1 = new Float64Array(MAX_ACT);
const ROOT_P2 = new Float64Array(MAX_ACT);
const ROOT_Q2 = new Float64Array(MAX_ACT);
const FINAL_P = new Float64Array(MAX_ACT);
const FINAL_Q = new Float64Array(MAX_ACT);
const D3_P = new Float64Array(16);
const D3_Q = new Float64Array(16);
const D4_P = new Float64Array(16);
const D4_Q = new Float64Array(16);

const HAZ_MASK = new Uint8Array(2048); // bit 0 = area <=3t, bit 1 = proj <=2t
const HAZ_DMG_TMP = new Float32Array(2048);
const TRACE_PROJ = {
  id: 0, owner: 0, ox: 0, oy: 0, tx: 0, ty: 0,
  traveled: 0, maxTravel: 0, posX: 0, posY: 0,
  exactX: 0, exactY: 0, speed: 0, damage: 0, bouncesLeft: 0,
};

interface SubNode2 {
  V2: Float64Array;
  a0s: SimAction[];
  a1s: SimAction[];
  m2: number;
  n2: number;
  p2: Float64Array;
  q2: Float64Array;
  val2: number;
}

const SUB2_POOL: SubNode2[] = Array.from({ length: 64 }, () => ({
  V2: new Float64Array(49),
  a0s: [],
  a1s: [],
  m2: 0,
  n2: 0,
  p2: new Float64Array(8),
  q2: new Float64Array(8),
  val2: 0,
}));

const STATE_POOL: SimState[] = [];
function getPooledState(idx: number, template: SimState): SimState {
  while (STATE_POOL.length <= idx) {
    STATE_POOL.push(cloneState(template));
  }
  const s = STATE_POOL[idx];
  copyStateInto(s, template);
  return s;
}

/** Check if two aim targets (ax, ay) and (bx, by) produce the same ray direction from (ox, oy). */
function sameRayDir(ox: number, oy: number, ax: number, ay: number, bx: number, by: number): boolean {
  const dx1 = ax - ox, dy1 = ay - oy;
  const dx2 = bx - ox, dy2 = by - oy;
  return dx1 * dy2 === dy1 * dx2 && (dx1 * dx2 + dy1 * dy2) > 0;
}

/** Pick best pad or center target step for `mover` to move toward. */
function bestObjectiveStep(
  geo: MapGeo,
  state: SimState,
  mover: SimFighter,
  otherPos: number,
): number {
  let goal = geo.centerCell;
  let bestScore = -1e9;
  for (let i = 0; i < state.pickups.length; i++) {
    const p = state.pickups[i];
    const opens = p.available ? 0 : Math.max(0, p.respawnTick - state.tick);
    if (opens > 8) continue;
    if (p.isHealth && mover.hp > 118) continue;
    const d = geo.bfsDist(mover.pos, p.pos);
    if (d <= 0 || d > 7) continue;
    const sc = (p.isHealth ? 20 : 28) / (1 + 0.25 * Math.max(d, opens));
    if (sc > bestScore) { bestScore = sc; goal = p.pos; }
  }
  const curD = geo.bfsDist(mover.pos, goal);
  let bestNb = -1;
  let bestD = curD;
  let bestTie = 1e9;
  const base = mover.pos * 8;
  for (let d = 0; d < 8; d++) {
    const nb = geo.steps[base + d];
    if (nb >= 0 && nb !== otherPos) {
      const nd = geo.bfsDist(nb, goal);
      const tie = geo.wallSlamExposure[nb] * 2.0 + geo.dist(nb, geo.centerCell) * 0.25;
      if (nd < bestD || (nd === bestD && nd < curD && tie < bestTie)) {
        bestD = nd;
        bestTie = tie;
        bestNb = nb;
      }
    }
  }
  return bestNb;
}

/** Pick best perpendicular/lateral dodge neighbor for `target` relative to `shooterPos`. */
function bestLateralStep(
  geo: MapGeo,
  targetPos: number,
  shooterPos: number,
  zoneRadius: number,
): number {
  const sx = geo.xs[shooterPos], sy = geo.ys[shooterPos];
  const tx = geo.xs[targetPos], ty = geo.ys[targetPos];
  const vx = tx - sx, vy = ty - sy;
  let bestNb = -1;
  let bestSc = -1e9;
  const base = targetPos * 8;
  for (let d = 0; d < 8; d++) {
    const nb = geo.steps[base + d];
    if (nb < 0 || nb === shooterPos) continue;
    const nx = geo.xs[nb] - tx, ny = geo.ys[nb] - ty;
    // Perpendicularity: |vx*ny - vy*nx| normalized, minus wall slam exposure & outside zone
    const cross = Math.abs(vx * ny - vy * nx);
    if (cross === 0) continue;
    let sc = cross * 2.0 - geo.wallSlamExposure[nb] * 0.8 - geo.dist(nb, geo.centerCell) * 0.15;
    if (geo.dist(nb, geo.centerCell) > zoneRadius) sc -= 12;
    if (sc > bestSc) { bestSc = sc; bestNb = nb; }
  }
  return bestNb;
}

/** Generate candidate full actions (move + attack) for our fighter. */
function generateMyActions(
  geo: MapGeo,
  rules: SimRules,
  state: SimState,
  tr: MatchTracker,
  _obs: RawObservation,
  moveOpts: readonly MoveOption[],
): SimAction[] {
  const f0 = state.f0;
  const f1 = state.f1;
  const actions: SimAction[] = [];

  const canRanged = f0.cdRanged === 0;
  const canFrost = f0.cdFrost === 0;
  const canRepulsor = f0.cdRepulsor === 0;
  const oppSlowed = isSlowedByEnemy(state, f1);
  const oppX = geo.xs[f1.pos];
  const oppY = geo.ys[f1.pos];
  const oppMobile = tr.oppVisible && f1.state === STATE_IDLE && f1.cdMove === 0;

  // Multi-hypothesis enemy 1-step lead cells (only when opponent can step this tick)
  const dFightNow = geo.dist(f0.pos, f1.pos);
  const oppMoveRate = tr.oppMoveOps >= 8 ? tr.oppMovesTaken / tr.oppMoveOps : 0.50;
  const leadCells: number[] = [];
  if (oppMobile) {
    if (tr.oppConsecVisible >= 2 && tr.oppLastDir >= 0) {
      const cont = geo.steps[f1.pos * 8 + tr.oppLastDir];
      if (cont >= 0 && cont !== f0.pos) leadCells.push(cont);
    }
    // Only add pad-approach lead if opponent actually has a nearby opening pad within 5 tiles
    let hasNearPad = false;
    for (let pi = 0; pi < state.pickups.length; pi++) {
      const pk = state.pickups[pi];
      const opens = pk.available ? 0 : Math.max(0, pk.respawnTick - state.tick);
      if (opens <= 4 && geo.bfsDist(f1.pos, pk.pos) <= 5) { hasNearPad = true; break; }
    }
    if (hasNearPad) {
      const objStep = bestObjectiveStep(geo, state, f1, f0.pos);
      if (objStep >= 0 && !leadCells.includes(objStep)) leadCells.push(objStep);
    }
    if (dFightNow <= 4) {
      const latStep = bestLateralStep(geo, f1.pos, f0.pos, state.zoneRadius);
      if (latStep >= 0 && !leadCells.includes(latStep)) leadCells.push(latStep);
    }
  }

  for (let i = 0; i < moveOpts.length; i++) {
    const m = moveOpts[i];
    const land = m.landCell;
    const dOpp = geo.dist(land, f1.pos);
    const hasLos = geo.hasLOS(land, f1.pos);

    // 1. Move with NO attack (holding weapons is often optimal!)
    actions.push({
      moveDir: m.moveDir,
      dashDir: m.dashDir,
      atkKind: ATK_NONE,
      atkTargetX: 0,
      atkTargetY: 0,
    });

    // 2. Repulsor (adjacent OR adjacent to enemy step OR adjacent if enemy dashes onto us)
    if (canRepulsor && tr.oppVisible && dOpp > 0 && (dOpp <= (f1.cdMove === 0 ? 2 : 1) || (dOpp === 3 && f1.cdDash === 0 && f0.hp > 25))) {
      actions.push({
        moveDir: m.moveDir,
        dashDir: m.dashDir,
        atkKind: ATK_REPULSOR,
        atkTargetX: 0,
        atkTargetY: 0,
      });
    }

    // 3. Ranged (direct aim, multi-lead aims, and 1-bounce ricochet when LOS blocked)
    if (canRanged && tr.oppVisible && dOpp <= 10 && land !== f1.pos) {
      if (hasLos) {
        const directTgt = makeSafeRangedTarget(geo, land, m.safeOrigins, oppX, oppY);
        const addedTargets: [number, number][] = [];
        if (directTgt) {
          actions.push({
            moveDir: m.moveDir,
            dashDir: m.dashDir,
            atkKind: ATK_RANGED,
            atkTargetX: directTgt[0],
            atkTargetY: directTgt[1],
          });
          addedTargets.push(directTgt);
        }
        const ox = geo.xs[land], oy = geo.ys[land];
        const maxLeads = dOpp > 6 ? 0 : (oppMoveRate < 0.25 ? 1 : (m.moveDir < 0 && m.dashDir < 0 ? 2 : 1));
        let leadsAdded = 0;
        for (let k = 0; k < leadCells.length && leadsAdded < maxLeads; k++) {
          const lc = leadCells[k];
          if (lc === land || !geo.hasLOS(land, lc)) continue;
          const lx = geo.xs[lc], ly = geo.ys[lc];
          let dup = false;
          for (let a = 0; a < addedTargets.length; a++) {
            if (sameRayDir(ox, oy, lx, ly, addedTargets[a][0], addedTargets[a][1])) {
              dup = true;
              break;
            }
          }
          if (dup) continue;
          const leadTgt = makeSafeRangedTarget(geo, land, m.safeOrigins, lx, ly);
          if (leadTgt) {
            actions.push({
              moveDir: m.moveDir,
              dashDir: m.dashDir,
              atkKind: ATK_RANGED,
              atkTargetX: leadTgt[0],
              atkTargetY: leadTgt[1],
            });
            addedTargets.push(leadTgt);
            leadsAdded++;
          }
        }
      } else if (dOpp <= 4 && m.moveDir < 0 && m.dashDir < 0) {
        const bank = findRicochetTarget(geo, rules, land, f1.pos);
        if (bank) {
          const safeBank = makeSafeRangedTarget(geo, land, m.safeOrigins, bank[0], bank[1]);
          if (safeBank) {
            actions.push({
              moveDir: m.moveDir,
              dashDir: m.dashDir,
              atkKind: ATK_RANGED,
              atkTargetX: safeBank[0],
              atkTargetY: safeBank[1],
            });
          }
        }
      }
    }

    // 4. Frostburst (centered on enemy, or 1 step ahead if at range+1 and enemy mobile)
    if (canFrost && tr.oppVisible && !oppSlowed) {
      if (dOpp <= rules.frostRange) {
        if (isFrostStrictlyLegal(geo, rules, m.safeOrigins, f1.pos)) {
          actions.push({
            moveDir: m.moveDir,
            dashDir: m.dashDir,
            atkKind: ATK_FROST,
            atkTargetX: oppX,
            atkTargetY: oppY,
          });
        }
      } else if (dOpp === rules.frostRange + 1 && oppMobile && f1.cdDash > 0 && m.dashDir < 0) {
        let bestStep = -1;
        let bestD = dOpp;
        const base = f1.pos * 8;
        for (let d = 0; d < 8; d++) {
          const nb = geo.steps[base + d];
          if (nb >= 0 && geo.dist(land, nb) < bestD) { bestD = geo.dist(land, nb); bestStep = nb; }
        }
        if (bestStep >= 0 && isFrostStrictlyLegal(geo, rules, m.safeOrigins, bestStep)) {
          actions.push({
            moveDir: m.moveDir,
            dashDir: m.dashDir,
            atkKind: ATK_FROST,
            atkTargetX: geo.xs[bestStep],
            atkTargetY: geo.ys[bestStep],
          });
        }
      }
    }
  }

  return actions;
}

/** Generate plausible candidate actions for opponent (incl. lead shots, bank shots, dash+repulsor). */
function generateOppActions(
  geo: MapGeo,
  rules: SimRules,
  state: SimState,
  tr: MatchTracker,
): SimAction[] {
  const f0 = state.f0;
  const f1 = state.f1;
  if (!f1.alive || f1.state !== STATE_IDLE) return [IDLE_ACTION];
  if (!tr.oppVisible) {
    // In fog: stay + smart moves toward center, nearest available pad, and toward us
    const moves = getFighterMoves(geo, rules, f1, f0.pos);
    const out: SimAction[] = [IDLE_ACTION];
    const picked = new Set<number>([f1.pos]);
    const objStep = bestObjectiveStep(geo, state, f1, f0.pos);
    const pushCell = (cell: number) => {
      if (picked.has(cell)) return;
      for (let i = 1; i < moves.length; i++) {
        if (moves[i].landCell === cell && moves[i].dashDir < 0) {
          picked.add(cell);
          out.push({ moveDir: moves[i].moveDir, dashDir: -1, atkKind: ATK_NONE, atkTargetX: 0, atkTargetY: 0 });
          return;
        }
      }
    };
    if (objStep >= 0) pushCell(objStep);
    // Closest step toward us + closest toward center + up to 2 others
    let bestUs = -1, bestUsD = 999, bestCtr = -1, bestCtrD = 999;
    for (let i = 1; i < moves.length; i++) {
      if (moves[i].dashDir >= 0) continue;
      const du = geo.bfsDist(moves[i].landCell, f0.pos);
      const dc = geo.dist(moves[i].landCell, geo.centerCell);
      if (du < bestUsD) { bestUsD = du; bestUs = moves[i].landCell; }
      if (dc < bestCtrD) { bestCtrD = dc; bestCtr = moves[i].landCell; }
    }
    if (bestUs >= 0) pushCell(bestUs);
    if (bestCtr >= 0) pushCell(bestCtr);
    for (let i = 1; i < moves.length && out.length < 5; i++) {
      if (moves[i].dashDir < 0) pushCell(moves[i].landCell);
    }
    return out;
  }

  const moves = getFighterMoves(geo, rules, f1, f0.pos);
  const actions: SimAction[] = [];
  const myX = geo.xs[f0.pos];
  const myY = geo.ys[f0.pos];
  const mySlowed = isSlowedByEnemy(state, f0);
  const myMobile = f0.state === STATE_IDLE && f0.cdMove === 0;

  // Opponent lead targets predicting OUR movement!
  const oppLeads: number[] = [];
  if (myMobile && f1.cdRanged === 0) {
    if (tr.myLastDir >= 0) {
      const cont = geo.steps[f0.pos * 8 + tr.myLastDir];
      if (cont >= 0 && cont !== f1.pos) oppLeads.push(cont);
    }
    const objStep = bestObjectiveStep(geo, state, f0, f1.pos);
    if (objStep >= 0 && !oppLeads.includes(objStep)) oppLeads.push(objStep);
    const latStep = bestLateralStep(geo, f0.pos, f1.pos, state.zoneRadius);
    if (latStep >= 0 && !oppLeads.includes(latStep)) oppLeads.push(latStep);
  }

  for (let i = 0; i < moves.length; i++) {
    const m = moves[i];
    const land = m.landCell;
    const dMe = geo.dist(land, f0.pos);

    actions.push({
      moveDir: m.moveDir,
      dashDir: m.dashDir,
      atkKind: ATK_NONE,
      atkTargetX: 0,
      atkTargetY: 0,
    });

    // Enemy repulsor (including 4-tile dash+repulsor!)
    if (f1.cdRepulsor === 0 && dMe <= (f0.cdMove === 0 ? 2 : 1) && dMe > 0) {
      actions.push({
        moveDir: m.moveDir,
        dashDir: m.dashDir,
        atkKind: ATK_REPULSOR,
        atkTargetX: 0,
        atkTargetY: 0,
      });
    }

    // Enemy ranged: direct + lead shots + bank shots
    if (f1.cdRanged === 0 && dMe <= 9 && land !== f0.pos) {
      if (geo.hasLOS(land, f0.pos)) {
        actions.push({
          moveDir: m.moveDir,
          dashDir: m.dashDir,
          atkKind: ATK_RANGED,
          atkTargetX: myX,
          atkTargetY: myY,
        });
        if (oppLeads.length > 0 && m.dashDir < 0) {
          const ox = geo.xs[land], oy = geo.ys[land];
          const maxOppLeads = i === 0 ? 3 : 1;
          let added = 0;
          for (let k = 0; k < oppLeads.length && added < maxOppLeads; k++) {
            const lc = oppLeads[k];
            if (lc === land || !geo.hasLOS(land, lc)) continue;
            const lx = geo.xs[lc], ly = geo.ys[lc];
            if (sameRayDir(ox, oy, lx, ly, myX, myY)) continue;
            actions.push({
              moveDir: m.moveDir,
              dashDir: m.dashDir,
              atkKind: ATK_RANGED,
              atkTargetX: lx,
              atkTargetY: ly,
            });
            added++;
          }
        }
      } else if (dMe <= 4 && m.moveDir < 0 && m.dashDir < 0) {
        const bank = findRicochetTarget(geo, rules, land, f0.pos);
        if (bank && (bank[0] !== geo.xs[land] || bank[1] !== geo.ys[land])) {
          actions.push({
            moveDir: m.moveDir,
            dashDir: m.dashDir,
            atkKind: ATK_RANGED,
            atkTargetX: bank[0],
            atkTargetY: bank[1],
          });
        }
      }
    }

    // Enemy frostburst centered on our pos
    if (f1.cdFrost === 0 && !mySlowed && dMe <= rules.frostRange && land !== f0.pos && geo.canSee(land, f0.pos, rules.sightRadius)) {
      actions.push({
        moveDir: m.moveDir,
        dashDir: m.dashDir,
        atkKind: ATK_FROST,
        atkTargetX: myX,
        atkTargetY: myY,
      });
    }
  }

  return actions;
}

/** Pick top K diverse actions by score, ensuring representation across movement & weapon kinds. */
function selectTopDiverse(
  actions: readonly SimAction[],
  scores: readonly number[],
  maxK: number,
  maximize: boolean,
): SimAction[] {
  const n = actions.length;
  if (n <= maxK) return [...actions];
  const idxs = Array.from({ length: n }, (_, i) => i);
  idxs.sort((a, b) => maximize ? scores[b] - scores[a] : scores[a] - scores[b]);

  const picked: SimAction[] = [];
  const used = new Uint8Array(n);
  const add = (idx: number) => {
    if (!used[idx] && picked.length < maxK) {
      used[idx] = 1;
      picked.push(actions[idx]);
    }
  };

  add(idxs[0]);
  add(idxs[1]);
  let hasDash = false, hasRep = false, hasFrost = false, hasRanged = false, hasHold = false, hasStay = false;
  for (let k = 0; k < n && picked.length < Math.min(maxK, 8); k++) {
    const idx = idxs[k];
    const a = actions[idx];
    if (!hasStay && a.moveDir < 0 && a.dashDir < 0) { hasStay = true; add(idx); }
    else if (!hasDash && a.dashDir >= 0) { hasDash = true; add(idx); }
    else if (!hasRep && a.atkKind === ATK_REPULSOR) { hasRep = true; add(idx); }
    else if (!hasFrost && a.atkKind === ATK_FROST) { hasFrost = true; add(idx); }
    else if (!hasRanged && a.atkKind === ATK_RANGED) { hasRanged = true; add(idx); }
    else if (!hasHold && a.atkKind === ATK_NONE) { hasHold = true; add(idx); }
  }
  for (let k = 0; k < n && picked.length < maxK; k++) {
    add(idxs[k]);
  }
  return picked;
}

/**
 * Solve M x N zero-sum payoff matrix V[i * N + j] (f0 maximizes, f1 minimizes)
 * using Regret Matching+. Writes strategies into `outP` and `outQ` and returns game value.
 */
function solveZeroSumNash(
  V: Float64Array,
  M: number,
  N: number,
  iters: number,
  outP: Float64Array,
  outQ: Float64Array,
): number {
  if (M === 1) {
    outP[0] = 1;
    let bestJ = 0, minV = V[0];
    outQ[0] = 0;
    for (let j = 1; j < N; j++) {
      outQ[j] = 0;
      if (V[j] < minV) { minV = V[j]; bestJ = j; }
    }
    outQ[bestJ] = 1;
    return minV;
  }
  if (N === 1) {
    outQ[0] = 1;
    let bestI = 0, maxV = V[0];
    outP[0] = 0;
    for (let i = 1; i < M; i++) {
      outP[i] = 0;
      if (V[i] > maxV) { maxV = V[i]; bestI = i; }
    }
    outP[bestI] = 1;
    return maxV;
  }
  // Exact pure saddle-point fast-path for inner subgames (preserves 48-iter RM+ mixing at Stage 4)
  if (iters <= 28) {
    let maxMin = -1e18, bestI = 0;
    for (let i = 0; i < M; i++) {
      let rowMin = 1e18;
      const base = i * N;
      for (let j = 0; j < N; j++) {
        const v = V[base + j];
        if (v < rowMin) rowMin = v;
      }
      if (rowMin > maxMin) { maxMin = rowMin; bestI = i; }
    }
    let minMax = 1e18, bestJ = 0;
    for (let j = 0; j < N; j++) {
      let colMax = -1e18;
      for (let i = 0; i < M; i++) {
        const v = V[i * N + j];
        if (v > colMax) colMax = v;
      }
      if (colMax < minMax) { minMax = colMax; bestJ = j; }
    }
    if (minMax - maxMin <= 1e-9) {
      for (let i = 0; i < M; i++) outP[i] = 0;
      for (let j = 0; j < N; j++) outQ[j] = 0;
      outP[bestI] = 1;
      outQ[bestJ] = 1;
      return maxMin;
    }
  }

  const regP = M <= MAX_ACT ? NASH_REG_P : new Float64Array(M);
  const regQ = N <= MAX_ACT ? NASH_REG_Q : new Float64Array(N);
  const curP = M <= MAX_ACT ? NASH_CUR_P : new Float64Array(M);
  const curQ = N <= MAX_ACT ? NASH_CUR_Q : new Float64Array(N);
  const rowVal = M <= MAX_ACT ? NASH_ROW_V : new Float64Array(M);
  const colVal = N <= MAX_ACT ? NASH_COL_V : new Float64Array(N);
  const sumP = M <= MAX_ACT ? NASH_SUM_P : new Float64Array(M);
  const sumQ = N <= MAX_ACT ? NASH_SUM_Q : new Float64Array(N);

  for (let i = 0; i < M; i++) { regP[i] = 0; sumP[i] = 0; }
  for (let j = 0; j < N; j++) { regQ[j] = 0; sumQ[j] = 0; }

  const invM = 1 / M;
  const invN = 1 / N;

  for (let it = 0; it < iters; it++) {
    let sp = 0;
    for (let i = 0; i < M; i++) sp += regP[i];
    if (sp > 1e-12) {
      const inv = 1 / sp;
      for (let i = 0; i < M; i++) curP[i] = regP[i] * inv;
    } else {
      for (let i = 0; i < M; i++) curP[i] = invM;
    }

    let sq = 0;
    for (let j = 0; j < N; j++) sq += regQ[j];
    if (sq > 1e-12) {
      const inv = 1 / sq;
      for (let j = 0; j < N; j++) curQ[j] = regQ[j] * inv;
    } else {
      for (let j = 0; j < N; j++) curQ[j] = invN;
    }

    const w = it + 1;
    for (let i = 0; i < M; i++) sumP[i] += curP[i] * w;
    for (let j = 0; j < N; j++) sumQ[j] += curQ[j] * w;

    let ev = 0;
    for (let i = 0; i < M; i++) {
      let rv = 0;
      const base = i * N;
      for (let j = 0; j < N; j++) rv += V[base + j] * curQ[j];
      rowVal[i] = rv;
      ev += curP[i] * rv;
    }
    for (let j = 0; j < N; j++) {
      let cv = 0;
      for (let i = 0; i < M; i++) cv += curP[i] * V[i * N + j];
      colVal[j] = cv;
    }

    for (let i = 0; i < M; i++) {
      const r = regP[i] + (rowVal[i] - ev);
      regP[i] = r > 0 ? r : 0;
    }
    for (let j = 0; j < N; j++) {
      const r = regQ[j] + (ev - colVal[j]);
      regQ[j] = r > 0 ? r : 0;
    }
  }

  let totP = 0, totQ = 0;
  for (let i = 0; i < M; i++) totP += sumP[i];
  for (let j = 0; j < N; j++) totQ += sumQ[j];
  for (let i = 0; i < M; i++) outP[i] = totP > 0 ? sumP[i] / totP : invM;
  for (let j = 0; j < N; j++) outQ[j] = totQ > 0 ? sumQ[j] / totQ : invN;

  let value = 0;
  for (let i = 0; i < M; i++) {
    const base = i * N;
    for (let j = 0; j < N; j++) value += outP[i] * V[base + j] * outQ[j];
  }
  return value;
}

/** Mark immediate 2-tick projectile & 3-tick area hazards into HAZ_MASK[cell] for `victim`. */
function markImmediateHazards(geo: MapGeo, state: SimState, victimId: number): boolean {
  const nProjs = state.projectiles.length;
  const nAreas = state.areas.length;
  if (nProjs === 0 && nAreas === 0) return false;

  let hasEnemyThreat = false;
  for (let i = 0; i < nProjs; i++) {
    if (state.projectiles[i].owner !== victimId) { hasEnemyThreat = true; break; }
  }
  if (!hasEnemyThreat) {
    for (let i = 0; i < nAreas; i++) {
      const a = state.areas[i];
      if (a.owner !== victimId) {
        const h = a.explodesTick - state.tick;
        if (h >= 0 && h <= 3) { hasEnemyThreat = true; break; }
      }
    }
  }
  if (!hasEnemyThreat) return false;

  HAZ_MASK.fill(0, 0, geo.cells);

  let any = false;
  for (let i = 0; i < nAreas; i++) {
    const a = state.areas[i];
    if (a.owner === victimId) continue;
    const h = a.explodesTick - state.tick;
    if (h < 0 || h > 3) continue;
    any = true;
    const tiles = a.tiles;
    for (let j = 0; j < tiles.length; j++) HAZ_MASK[tiles[j]] |= 1;
  }
  for (let i = 0; i < nProjs; i++) {
    const src = state.projectiles[i];
    if (src.owner === victimId) continue;
    any = true;
    const p = TRACE_PROJ;
    p.id = src.id; p.owner = src.owner;
    p.ox = src.ox; p.oy = src.oy; p.tx = src.tx; p.ty = src.ty;
    p.traveled = src.traveled; p.maxTravel = src.maxTravel;
    p.posX = src.posX; p.posY = src.posY;
    p.exactX = src.exactX; p.exactY = src.exactY;
    p.speed = src.speed; p.damage = src.damage; p.bouncesLeft = src.bouncesLeft;
    for (let h = 0; h < 2; h++) {
      const end = advanceProjectileTrace(geo, p, HAZ_DMG_TMP, HAZ_MASK, 0, 2, 1);
      if (end !== 0 && end !== 1) break;
    }
  }
  return any;
}

/** Generate up to `maxF` hazard-aware tactical follow-up actions for `isF0` in `state`. */
function tacticalFollowUps(
  geo: MapGeo,
  rules: SimRules,
  state: SimState,
  isF0: boolean,
  maxF: number,
): SimAction[] {
  const me = isF0 ? state.f0 : state.f1;
  const opp = isF0 ? state.f1 : state.f0;
  if (!me.alive || me.state !== STATE_IDLE) return [IDLE_ACTION];

  const out: SimAction[] = [];
  const d0 = geo.dist(me.pos, opp.pos);
  const ox = geo.xs[opp.pos], oy = geo.ys[opp.pos];
  const hasHaz = markImmediateHazards(geo, state, me.id);
  const hereHaz = hasHaz ? HAZ_MASK[me.pos] : 0;
  const oppSlowed = isSlowedByEnemy(state, opp);

  // Best attack from current position (avoid speculative d>6 shots vs mobile enemy)
  const oppMobileNow = opp.state === STATE_IDLE && opp.cdMove === 0;
  let stayAtk = ATK_NONE;
  if (me.cdRepulsor === 0 && d0 === 1) stayAtk = ATK_REPULSOR;
  else if (me.cdRanged === 0 && (d0 <= 6 || !oppMobileNow) && d0 <= 8 && me.pos !== opp.pos && geo.hasLOS(me.pos, opp.pos)) stayAtk = ATK_RANGED;
  else if (me.cdFrost === 0 && d0 <= rules.frostRange && me.pos !== opp.pos && geo.canSee(me.pos, opp.pos, rules.sightRadius) && !oppSlowed && (opp.cdDash > 0 || opp.state !== STATE_IDLE)) stayAtk = ATK_FROST;

  out.push({
    moveDir: -1,
    dashDir: -1,
    atkKind: stayAtk,
    atkTargetX: stayAtk === ATK_RANGED || stayAtk === ATK_FROST ? ox : 0,
    atkTargetY: stayAtk === ATK_RANGED || stayAtk === ATK_FROST ? oy : 0,
  });

  // Always include stay + hold if stayAtk was ranged/frost (holding cooldown is key!)
  if ((stayAtk === ATK_RANGED || stayAtk === ATK_FROST) && out.length < maxF) {
    out.push(IDLE_ACTION);
  }

  const urgentProj = (hereHaz & 2) !== 0 && me.cdMove === 0;

  // 1-tile steps (offensive/objective + hazard-dodging evasive step + pad race step)
  if (me.cdMove === 0 && out.length < maxF) {
    let bestDir = -1;
    let bestStepScore = -1e9;
    let bestStepAtk = ATK_NONE;

    let evadeDir = -1;
    let evadeScore = -1e9;
    let evadeAtk = ATK_NONE;

    const base = me.pos * 8;
    for (let d = 0; d < 8; d++) {
      const nxt = geo.steps[base + d];
      if (nxt < 0 || nxt === opp.pos) continue;
      const nd = geo.dist(nxt, opp.pos);
      const haz = hasHaz ? HAZ_MASK[nxt] : 0;
      const hazPen = ((haz & 2) ? 24 : 0) + ((haz & 1) ? 10 : 0);
      const outZone = geo.dist(nxt, geo.centerCell) > state.zoneRadius ? 16 : 0;
      const slamPen = opp.cdRepulsor <= 2 ? geo.wallSlamExposure[nxt] * (geo.isOpenArena ? 1.4 : 1.85) : 0;

      // Offensive / tactical score
      let s = -geo.dist(nxt, geo.centerCell) * 0.2 - hazPen - outZone - slamPen * 0.65;
      let atk = ATK_NONE;
      if (me.cdRepulsor === 0 && nd === 1) {
        s += 12;
        atk = ATK_REPULSOR;
      } else if (me.cdRanged === 0 && (nd <= 4 || !oppMobileNow) && nd <= 6 && geo.hasLOS(nxt, opp.pos)) {
        s += nd <= 2 ? 7 : 3;
        atk = ATK_RANGED;
      } else {
        s -= Math.abs(nd - 3) * 0.6;
      }
      if (s > bestStepScore) { bestStepScore = s; bestDir = d; bestStepAtk = atk; }

      // Evasive / hazard-dodging score (never lure into high wall-slam tiles!)
      let es = -hazPen - outZone - slamPen - geo.dist(nxt, geo.centerCell) * 0.15;
      es += Math.min(nd, 5) * 0.9;
      let eAtk = ATK_NONE;
      if (me.cdRepulsor === 0 && nd === 1) { eAtk = ATK_REPULSOR; es += 4; }
      else if (me.cdRanged === 0 && (nd <= 4 || !oppMobileNow) && nd <= 6 && geo.hasLOS(nxt, opp.pos)) { eAtk = ATK_RANGED; }
      if (es > evadeScore) { evadeScore = es; evadeDir = d; evadeAtk = eAtk; }
    }

    // Prioritize evade step first when standing in immediate projectile fire!
    if (urgentProj && evadeDir >= 0 && out.length < maxF) {
      out.push({
        moveDir: evadeDir,
        dashDir: -1,
        atkKind: evadeAtk,
        atkTargetX: evadeAtk === ATK_RANGED ? ox : 0,
        atkTargetY: evadeAtk === ATK_RANGED ? oy : 0,
      });
    }
    if (bestDir >= 0 && (!urgentProj || bestDir !== evadeDir) && out.length < maxF) {
      out.push({
        moveDir: bestDir,
        dashDir: -1,
        atkKind: bestStepAtk,
        atkTargetX: bestStepAtk === ATK_RANGED ? ox : 0,
        atkTargetY: bestStepAtk === ATK_RANGED ? oy : 0,
      });
    }
    if (!urgentProj && evadeDir >= 0 && evadeDir !== bestDir && out.length < maxF) {
      out.push({
        moveDir: evadeDir,
        dashDir: -1,
        atkKind: evadeAtk,
        atkTargetX: evadeAtk === ATK_RANGED ? ox : 0,
        atkTargetY: evadeAtk === ATK_RANGED ? oy : 0,
      });
    }
  }

  // Offensive dash+repulsor / finisher OR defensive escape dash BEFORE padStep/leadShot (fixes dash starvation!)
  if (me.cdDash === 0 && out.length < maxF) {
    let bestDash = -1;
    let bestDashAtk = ATK_NONE;
    let bestDashScore = -1e9;
    const inDanger = (hereHaz & 2) !== 0 || ((hereHaz & 1) !== 0 && me.cdMove > 0);
    for (let d = 0; d < 8; d++) {
      const end = geo.walk(me.pos, d, rules.dashDist, opp.pos);
      if (end === me.pos) continue;
      const nd = geo.dist(end, opp.pos);
      const endHaz = hasHaz ? HAZ_MASK[end] : 0;
      const hazPen = ((endHaz & 2) ? 24 : 0) + ((endHaz & 1) ? 10 : 0);
      let s = (inDanger ? 8 : -5.5) - hazPen;
      let atk = ATK_NONE;
      if (me.cdRepulsor === 0 && nd === 1) {
        const pushDir = octantIdxSafe(geo, end, opp.pos);
        const slams = pushDir >= 0 && geo.pushSlams[opp.pos * 8 + pushDir] === 1;
        s += slams ? 22 : 12;
        atk = ATK_REPULSOR;
      } else if (me.cdRanged === 0 && nd <= 2 && geo.hasLOS(end, opp.pos) && (inDanger || opp.hp <= 20 || opp.cdMove >= 1)) {
        s += opp.hp <= 20 ? 14 : 7;
        atk = ATK_RANGED;
      } else if (inDanger) {
        s += Math.min(nd, 6) * 0.8 - geo.wallSlamExposure[end] * 1.2;
      }
      if (geo.dist(end, geo.centerCell) > state.zoneRadius) s -= 20;
      if (s > bestDashScore) { bestDashScore = s; bestDash = d; bestDashAtk = atk; }
    }
    if (bestDash >= 0 && bestDashScore > 0) {
      out.push({
        moveDir: -1,
        dashDir: bestDash,
        atkKind: bestDashAtk,
        atkTargetX: bestDashAtk === ATK_RANGED ? ox : 0,
        atkTargetY: bestDashAtk === ATK_RANGED ? oy : 0,
      });
    }
  }

  // Pad-approach step if a valuable pad opens within 6 ticks and <= 5 BFS tiles
  if (me.cdMove === 0 && out.length < maxF) {
    let nearPad = false;
    for (let pi = 0; pi < state.pickups.length; pi++) {
      const pk = state.pickups[pi];
      const opens = pk.available ? 0 : Math.max(0, pk.respawnTick - state.tick);
      if (opens <= 6 && (!pk.isHealth || me.hp <= rules.maxHp - 14) && geo.bfsDist(me.pos, pk.pos) <= 5) {
        nearPad = true; break;
      }
    }
    if (nearPad) {
      const objCell = bestObjectiveStep(geo, state, me, opp.pos);
      if (objCell >= 0) {
        const objHaz = hasHaz ? HAZ_MASK[objCell] : 0;
        if ((objHaz & 2) === 0) {
          const objDir = octantIdxSafe(geo, me.pos, objCell);
          if (objDir >= 0 && !out.some((a) => a.moveDir === objDir && a.dashDir < 0)) {
            const pAtk = me.cdRepulsor === 0 && geo.dist(objCell, opp.pos) === 1
              ? ATK_REPULSOR
              : (me.cdRanged === 0 && geo.dist(objCell, opp.pos) <= 5 && geo.hasLOS(objCell, opp.pos) ? ATK_RANGED : ATK_NONE);
            out.push({
              moveDir: objDir,
              dashDir: -1,
              atkKind: pAtk,
              atkTargetX: pAtk === ATK_RANGED ? ox : 0,
              atkTargetY: pAtk === ATK_RANGED ? oy : 0,
            });
          }
        }
      }
    }
  }

  // Lead shot from current tile if ranged ready & enemy mobile (only if not urgently dodging first)
  if (!urgentProj && me.cdRanged === 0 && opp.state === STATE_IDLE && opp.cdMove === 0 && d0 <= 6 && me.pos !== opp.pos && geo.hasLOS(me.pos, opp.pos) && out.length < maxF) {
    const lat = bestLateralStep(geo, opp.pos, me.pos, state.zoneRadius);
    if (lat >= 0 && lat !== me.pos && geo.hasLOS(me.pos, lat)) {
      const lx = geo.xs[lat], ly = geo.ys[lat];
      if (!sameRayDir(geo.xs[me.pos], geo.ys[me.pos], lx, ly, ox, oy)) {
        out.push({ moveDir: -1, dashDir: -1, atkKind: ATK_RANGED, atkTargetX: lx, atkTargetY: ly });
      }
    }
  }

  return out;
}

function octantIdxSafe(geo: MapGeo, fromCell: number, toCell: number): number {
  const dx = geo.xs[toCell] - geo.xs[fromCell];
  const dy = geo.ys[toCell] - geo.ys[fromCell];
  if (dx === 0 && dy === 0) return -1;
  const ax = dx < 0 ? -dx : dx;
  const ay = dy < 0 ? -dy : dy;
  if (ay * 100000000 < ax * 41421356) return dx > 0 ? 2 : 6;
  if (ax * 100000000 < ay * 41421356) return dy > 0 ? 4 : 0;
  if (dx > 0) return dy > 0 ? 3 : 1;
  return dy > 0 ? 5 : 7;
}

/** Convert SimAction to strict Zod-clean Turn object. */
function actionToTurn(a: SimAction): Turn {
  const turn: Turn = {};
  if (a.moveDir >= 0) turn.move = DIRS[a.moveDir];
  else if (a.dashDir >= 0) turn.dash = DIRS[a.dashDir];

  if (a.atkKind === ATK_REPULSOR) {
    turn.attack = { name: "repulsor" };
  } else if (a.atkKind === ATK_RANGED) {
    turn.attack = { name: "ranged", target: [a.atkTargetX | 0, a.atkTargetY | 0] };
  } else if (a.atkKind === ATK_FROST) {
    turn.attack = { name: "frostburst", target: [a.atkTargetX | 0, a.atkTargetY | 0] };
  }
  return turn;
}

/**
 * Main search entry point:
 * - Unbiased Stage 1 root pruning (`<= 16 x 14`)
 * - Full 1-ply matrix
 * - Simultaneous-move Depth-2 Nash on refined `topM x topN` subgame (`<= 7 x 7`)
 * - Iterative Depth-3 & selective Depth-4 equilibrium-PV refinement under deterministic node & wall-clock budgets
 * - Unpredictable mixed-strategy sampling when under ranged threat
 */
export function chooseBestTurn(
  tr: MatchTracker,
  obs: RawObservation,
  state: SimState,
  t0 = performance.now(),
): { turn: Turn; plannedCell: number; wasMove: boolean } {
  const HARD_TIME_MS = 135;
  const STAGE1_TIME_MS = 75;
  const SOFT_D3_TIME_MS = 85;
  const SOFT_D4_TIME_MS = 45;

  const geo = tr.geo;
  const rules = tr.rules;
  const sc = tr.evalScratch;
  const myPos = state.f0.pos;

  if (state.f0.state !== STATE_IDLE) {
    return { turn: {}, plannedCell: myPos, wasMove: false };
  }

  const myMoveOpts = getMyMoveOptions(geo, rules, obs);
  const rawMyActions = generateMyActions(geo, rules, state, tr, obs, myMoveOpts);
  const rawOppActions = generateOppActions(geo, rules, state, tr);

  const probeState = getPooledState(0, state);
  const s2Buf = getPooledState(1, state);
  const s3Buf = getPooledState(2, state);
  const s4Buf = getPooledState(3, state);
  const POOL_BASE = 4;

  // Stage 1a: Unbiased diverse probe set for opponent pruning (keep up to 14)
  let oppActions: SimAction[];
  let earlyStop = false;
  if (rawOppActions.length <= 14) {
    oppActions = rawOppActions;
  } else {
    const probeMy: SimAction[] = [IDLE_ACTION];
    let towardOpt: MoveOption | null = null, awayOpt: MoveOption | null = null;
    let bestTowD = 999, bestAwayD = -1;
    for (let i = 1; i < myMoveOpts.length; i++) {
      const m = myMoveOpts[i];
      if (m.dashDir >= 0) continue;
      const d = geo.dist(m.landCell, state.f1.pos);
      if (d < bestTowD) { bestTowD = d; towardOpt = m; }
      if (d > bestAwayD) { bestAwayD = d; awayOpt = m; }
    }
    if (towardOpt) probeMy.push({ moveDir: towardOpt.moveDir, dashDir: -1, atkKind: ATK_NONE, atkTargetX: 0, atkTargetY: 0 });
    if (awayOpt && awayOpt !== towardOpt) probeMy.push({ moveDir: awayOpt.moveDir, dashDir: -1, atkKind: ATK_NONE, atkTargetX: 0, atkTargetY: 0 });
    for (let i = 0; i < rawMyActions.length && probeMy.length < 4; i++) {
      if (rawMyActions[i].atkKind !== ATK_NONE && rawMyActions[i].dashDir < 0) {
        probeMy.push(rawMyActions[i]);
        break;
      }
    }
    for (let i = 1; i < myMoveOpts.length && probeMy.length < 4; i++) {
      const m = myMoveOpts[i];
      if (m.dashDir < 0 && m !== towardOpt && m !== awayOpt) {
        probeMy.push({ moveDir: m.moveDir, dashDir: -1, atkKind: ATK_NONE, atkTargetX: 0, atkTargetY: 0 });
      }
    }

    const oppScores = new Float64Array(rawOppActions.length);
    for (let j = 0; j < rawOppActions.length; j++) {
      if (performance.now() - t0 >= STAGE1_TIME_MS) { earlyStop = true; break; }
      let sum = 0;
      let bestForOpp = 1e9;
      for (let i = 0; i < probeMy.length; i++) {
        copyStateInto(probeState, state);
        simStepInPlace(geo, rules, probeState, probeMy[i], rawOppActions[j]);
        const v = evalState(geo, rules, probeState, sc, tr.oppVisible);
        sum += v;
        if (v < bestForOpp) bestForOpp = v;
      }
      oppScores[j] = 0.65 * (sum / probeMy.length) + 0.35 * bestForOpp;
    }
    oppActions = earlyStop ? rawOppActions.slice(0, 10) : selectTopDiverse(rawOppActions, oppScores, 14, false);
  }

  // Stage 1b: Pre-prune my actions against up to 4 diverse opponent actions (keep up to 16)
  let myActions: SimAction[];
  if (rawMyActions.length <= 16 || earlyStop) {
    myActions = rawMyActions.length <= 16 ? rawMyActions : rawMyActions.slice(0, 16);
  } else {
    const probeOpp = oppActions.slice(0, Math.min(4, oppActions.length));
    const myScores = new Float64Array(rawMyActions.length);
    for (let i = 0; i < rawMyActions.length; i++) {
      if (performance.now() - t0 >= STAGE1_TIME_MS) { earlyStop = true; break; }
      let sum = 0;
      let worst = 1e9;
      for (let j = 0; j < probeOpp.length; j++) {
        copyStateInto(probeState, state);
        simStepInPlace(geo, rules, probeState, rawMyActions[i], probeOpp[j]);
        const v = evalState(geo, rules, probeState, sc, tr.oppVisible);
        sum += v;
        if (v < worst) worst = v;
      }
      myScores[i] = 0.60 * (sum / probeOpp.length) + 0.40 * worst;
    }
    myActions = earlyStop ? rawMyActions.slice(0, 12) : selectTopDiverse(rawMyActions, myScores, 16, true);
  }

  // Top-2 fog-of-war belief hypotheses when enemy is unseen (S4)
  let fogMode2 = -1;
  let fogAlpha = 0;
  if (!tr.oppVisible && performance.now() - t0 < HARD_TIME_MS) {
    const mode1 = state.f1.pos;
    const w1 = tr.fogBelief[mode1];
    let best2 = -1, w2 = 0;
    for (let c = 0; c < geo.cells; c++) {
      const w = tr.fogBelief[c];
      if (w > w2 && geo.dist(c, mode1) >= 4) {
        w2 = w;
        best2 = c;
      }
    }
    if (best2 >= 0 && w2 >= 0.22 * (w1 + w2)) {
      fogMode2 = best2;
      fogAlpha = Math.min(0.45, w2 / (w1 + w2));
    }
  }

  // Stage 2: Exact M x N 1-ply payoff matrix
  const M = myActions.length;
  const N = oppActions.length;
  const V1 = new Float64Array(M * N);
  const V = new Float64Array(M * N);

  if (earlyStop) {
    // Evaluate all M rows quickly against oppActions[0] if Stage 1 aborted on a JIT/GC spike
    for (let i = 0; i < M; i++) {
      copyStateInto(probeState, state);
      simStepInPlace(geo, rules, probeState, myActions[i], oppActions[0]);
      const val = evalState(geo, rules, probeState, sc, tr.oppVisible);
      for (let j = 0; j < N; j++) { V1[i * N + j] = val; V[i * N + j] = val; }
    }
  } else {
    for (let i = 0; i < M; i++) {
      if (i > 0 && performance.now() - t0 >= HARD_TIME_MS) {
        earlyStop = true;
        for (let ii = i; ii < M; ii++) {
          for (let jj = 0; jj < N; jj++) { V1[ii * N + jj] = -1e6; V[ii * N + jj] = -1e6; }
        }
        break;
      }
      const base = i * N;
      for (let j = 0; j < N; j++) {
        if (j > 0 && performance.now() - t0 >= HARD_TIME_MS) {
          earlyStop = true;
          const prevVal = V1[base + j - 1];
          for (let jj = j; jj < N; jj++) { V1[base + jj] = prevVal; V[base + jj] = prevVal; }
          for (let ii = i + 1; ii < M; ii++) {
            for (let jj = 0; jj < N; jj++) { V1[ii * N + jj] = -1e6; V[ii * N + jj] = -1e6; }
          }
          break;
        }
        copyStateInto(probeState, state);
        simStepInPlace(geo, rules, probeState, myActions[i], oppActions[j]);
        let val = evalState(geo, rules, probeState, sc, tr.oppVisible);
        if (fogMode2 >= 0) {
          copyStateInto(s2Buf, state);
          s2Buf.f1.pos = fogMode2;
          simStepInPlace(geo, rules, s2Buf, myActions[i], IDLE_ACTION);
          const val2 = evalState(geo, rules, s2Buf, sc, false);
          val = (1 - fogAlpha) * val + fogAlpha * val2;
        }
        V1[base + j] = val;
        V[base + j] = val;
      }
      if (earlyStop) break;
    }
  }

  const dNow = geo.dist(state.f0.pos, state.f1.pos);
  const tactical = (tr.oppVisible && (dNow <= 8 || state.projectiles.length > 0 || state.areas.length > 0))
    || state.projectiles.length > 0 || state.areas.length > 0;

  let activeMyIdxs: number[] = Array.from({ length: M }, (_, i) => i);
  let activeOppIdxs: number[] = Array.from({ length: N }, (_, j) => j);
  let activeV = V;
  let activeM = M;
  let activeN = N;

  // Disengaged pickup-race 4-tick rollout (S1): simulates grabbing pads & positioning when not in close combat
  if (!tactical && !earlyStop && M >= 2 && performance.now() - t0 < SOFT_D3_TIME_MS) {
    let hasPadSoon = false;
    for (let pi = 0; pi < state.pickups.length; pi++) {
      const pk = state.pickups[pi];
      const opens = pk.available ? 0 : Math.max(0, pk.respawnTick - state.tick);
      if (opens <= 10 && (!pk.isHealth || state.f0.hp <= rules.maxHp - 10) && geo.bfsDist(state.f0.pos, pk.pos) <= 10) {
        hasPadSoon = true; break;
      }
    }
    if (hasPadSoon) {
      // Roll ALL M rows uniformly and commit atomically so no unrolled row has horizon asymmetry!
      let rollComplete = true;
      for (let i = 0; i < M; i++) {
        if (performance.now() - t0 >= HARD_TIME_MS) { rollComplete = false; break; }
        for (let j = 0; j < N; j++) {
          copyStateInto(s2Buf, state);
          simStepInPlace(geo, rules, s2Buf, myActions[i], oppActions[j]);
          for (let step = 0; step < 3 && s2Buf.winner === 0; step++) {
            let a0: SimAction = IDLE_ACTION;
            if (s2Buf.f0.alive && s2Buf.f0.state === STATE_IDLE && s2Buf.f0.cdMove === 0) {
              const stepCell = bestObjectiveStep(geo, s2Buf, s2Buf.f0, s2Buf.f1.pos);
              if (stepCell >= 0) {
                const d = octantIdxSafe(geo, s2Buf.f0.pos, stepCell);
                if (d >= 0) a0 = { moveDir: d, dashDir: -1, atkKind: ATK_NONE, atkTargetX: 0, atkTargetY: 0 };
              }
            }
            let a1: SimAction = IDLE_ACTION;
            if (s2Buf.f1.alive && s2Buf.f1.state === STATE_IDLE && s2Buf.f1.cdMove === 0) {
              const stepCell = bestObjectiveStep(geo, s2Buf, s2Buf.f1, s2Buf.f0.pos);
              if (stepCell >= 0) {
                const d = octantIdxSafe(geo, s2Buf.f1.pos, stepCell);
                if (d >= 0) a1 = { moveDir: d, dashDir: -1, atkKind: ATK_NONE, atkTargetX: 0, atkTargetY: 0 };
              }
            }
            simStepInPlace(geo, rules, s2Buf, a0, a1);
          }
          const vRoll = evalState(geo, rules, s2Buf, sc, tr.oppVisible);
          V[i * N + j] = 0.30 * V1[i * N + j] + 0.70 * vRoll;
        }
      }
      activeV = rollComplete ? V : V1;
    }
  }

  if (tactical && !earlyStop && M >= 2 && N >= 2 && performance.now() - t0 < HARD_TIME_MS) {
    solveZeroSumNash(V1, M, N, 28, ROOT_P1, ROOT_Q1);

    const myRankScore = new Float64Array(M);
    let bestMyR = -1e9;
    for (let i = 0; i < M; i++) {
      let ev = 0, worst = 1e9;
      const base = i * N;
      for (let j = 0; j < N; j++) {
        const v = V1[base + j];
        ev += v * ROOT_Q1[j];
        if (v < worst) worst = v;
      }
      myRankScore[i] = 0.72 * ev + 0.28 * worst;
      if (myRankScore[i] > bestMyR) bestMyR = myRankScore[i];
    }
    const myOrder = Array.from({ length: M }, (_, i) => i);
    myOrder.sort((a, b) => myRankScore[b] - myRankScore[a]);

    const oppRankScore = new Float64Array(N);
    for (let j = 0; j < N; j++) {
      let ev = 0, bestCounter = 1e9;
      for (let i = 0; i < M; i++) {
        const v = V1[i * N + j];
        ev += ROOT_P1[i] * v;
        if (v < bestCounter) bestCounter = v;
      }
      oppRankScore[j] = 0.72 * ev + 0.28 * bestCounter;
    }
    const oppOrder = Array.from({ length: N }, (_, j) => j);
    oppOrder.sort((a, b) => oppRankScore[a] - oppRankScore[b]);

    // Size 6x6 so Depth-2 completes uniformly on ALL 36 pairs with ~32% fewer nodes than 7x7!
    const topM = Math.min(6, M);
    const topN = Math.min(6, N);
    const pickedMy: number[] = [];
    const usedMy = new Uint8Array(M);
    const addMy = (idx: number) => {
      if (!usedMy[idx] && pickedMy.length < topM) { usedMy[idx] = 1; pickedMy.push(idx); }
    };
    addMy(myOrder[0]);
    if (M > 1) addMy(myOrder[1]);
    let hasStay = false, hasD = false, hasR = false, hasRep = false, hasH = false;
    for (let k = 0; k < M && pickedMy.length < Math.min(topM, 5); k++) {
      const idx = myOrder[k];
      if (myRankScore[idx] < bestMyR - 5.5) break;
      const a = myActions[idx];
      if (!hasStay && a.moveDir < 0 && a.dashDir < 0) { hasStay = true; addMy(idx); }
      else if (!hasD && a.dashDir >= 0) { hasD = true; addMy(idx); }
      else if (!hasRep && a.atkKind === ATK_REPULSOR) { hasRep = true; addMy(idx); }
      else if (!hasR && a.atkKind === ATK_RANGED) { hasR = true; addMy(idx); }
      else if (!hasH && a.atkKind === ATK_NONE) { hasH = true; addMy(idx); }
    }
    for (let k = 0; k < M && pickedMy.length < topM; k++) addMy(myOrder[k]);

    const pickedOpp = oppOrder.slice(0, topN);
    const subV = new Float64Array(topM * topN);
    // Pre-fill subV from V1 so an anytime abort never leaves 0.0 cells!
    for (let ii = 0; ii < topM; ii++) {
      const i = pickedMy[ii];
      for (let jj = 0; jj < topN; jj++) {
        subV[ii * topN + jj] = V1[i * N + pickedOpp[jj]];
      }
    }

    let nodes = 0;
    const NODE_CAP_D2 = 1000;
    const NODE_CAP_D3 = 1450;
    const NODE_CAP_D4 = 1650;
    let timeOut = false;
    let d2Complete = true;

    // Depth 2: Uniform simultaneous-move Nash at T+1 -> T+2 across all topM x topN pairs
    for (let ii = 0; ii < topM && !timeOut; ii++) {
      const i = pickedMy[ii];
      for (let jj = 0; jj < topN; jj++) {
        if (performance.now() - t0 >= HARD_TIME_MS || nodes >= NODE_CAP_D2) {
          timeOut = true;
          d2Complete = false;
          break;
        }
        const slot = ii * topN + jj;
        const s1 = getPooledState(POOL_BASE + slot, state);
        simStepInPlace(geo, rules, s1, myActions[i], oppActions[pickedOpp[jj]]);
        nodes++;

        const sn = SUB2_POOL[slot];
        if (s1.winner !== 0 || !s1.f0.alive || !s1.f1.alive) {
          const vLeaf = evalState(geo, rules, s1, sc, tr.oppVisible);
          sn.m2 = 0;
          sn.n2 = 0;
          sn.val2 = vLeaf;
          subV[slot] = 0.15 * V1[i * N + pickedOpp[jj]] + 0.85 * vLeaf;
          continue;
        }

        const a0s = tacticalFollowUps(geo, rules, s1, true, 5);
        const a1s = tacticalFollowUps(geo, rules, s1, false, 5);
        const m2 = a0s.length;
        const n2 = a1s.length;
        sn.a0s = a0s;
        sn.a1s = a1s;
        sn.m2 = m2;
        sn.n2 = n2;

        for (let x = 0; x < m2; x++) {
          if (performance.now() - t0 >= HARD_TIME_MS) {
            timeOut = true;
            d2Complete = false;
            break;
          }
          const base2 = x * n2;
          for (let y = 0; y < n2; y++) {
            copyStateInto(s2Buf, s1);
            simStepInPlace(geo, rules, s2Buf, a0s[x], a1s[y]);
            sn.V2[base2 + y] = evalState(geo, rules, s2Buf, sc, tr.oppVisible);
            nodes++;
          }
        }
        if (timeOut) break;
        const v2 = solveZeroSumNash(sn.V2, m2, n2, 24, sn.p2, sn.q2);
        sn.val2 = v2;
        subV[slot] = 0.15 * V1[i * N + pickedOpp[jj]] + 0.85 * v2;
      }
    }

    if (d2Complete) {
      activeMyIdxs = pickedMy;
      activeOppIdxs = pickedOpp;
      activeV = subV;
      activeM = topM;
      activeN = topN;
    }

    // Depth 3: Refine top 3x3 equilibrium support inside subV (atomic commit + zero-alloc top-2 scan!)
    if (d2Complete && !timeOut && nodes < NODE_CAP_D3 && performance.now() - t0 < SOFT_D3_TIME_MS && topM >= 2 && topN >= 2) {
      solveZeroSumNash(subV, topM, topN, 28, ROOT_P2, ROOT_Q2);

      const d3MyRank = Array.from({ length: topM }, (_, ii) => ii);
      d3MyRank.sort((a, b) => {
        let va = 0, vb = 0;
        for (let jj = 0; jj < topN; jj++) { va += subV[a * topN + jj] * ROOT_Q2[jj]; vb += subV[b * topN + jj] * ROOT_Q2[jj]; }
        return (ROOT_P2[b] * 4 + vb * 0.05) - (ROOT_P2[a] * 4 + va * 0.05);
      });
      const d3OppRank = Array.from({ length: topN }, (_, jj) => jj);
      d3OppRank.sort((a, b) => {
        let va = 0, vb = 0;
        for (let ii = 0; ii < topM; ii++) { va += ROOT_P2[ii] * subV[ii * topN + a]; vb += ROOT_P2[ii] * subV[ii * topN + b]; }
        return (ROOT_Q2[b] * 4 - vb * 0.05) - (ROOT_Q2[a] * 4 - va * 0.05);
      });

      const k3M = Math.min(3, topM);
      const k3N = Math.min(3, topN);
      const d3V = new Float64Array(16);
      const d3SlotIdx = new Int16Array(k3M * k3N);
      const d3SlotVal = new Float64Array(k3M * k3N);
      let d3Count = 0;
      let d3Complete = true;

      for (let r = 0; r < k3M && !timeOut; r++) {
        const ii = d3MyRank[r];
        const i = pickedMy[ii];
        for (let c = 0; c < k3N; c++) {
          if (nodes >= NODE_CAP_D3 || performance.now() - t0 >= SOFT_D3_TIME_MS) {
            timeOut = true;
            d3Complete = false;
            break;
          }
          const jj = d3OppRank[c];
          const slot = ii * topN + jj;
          const sn = SUB2_POOL[slot];
          if (sn.m2 === 0 || sn.n2 === 0) continue;

          const s1 = STATE_POOL[POOL_BASE + slot];
          // Zero-alloc 2-best-pair scan by equilibrium weight (p2[x] + 0.05) * (q2[y] + 0.05)
          let b1W = -1, b1X = 0, b1Y = 0;
          let b2W = -1, b2X = 0, b2Y = 0;
          for (let x = 0; x < sn.m2; x++) {
            const px = sn.p2[x] + 0.05;
            for (let y = 0; y < sn.n2; y++) {
              const w = px * (sn.q2[y] + 0.05);
              if (w > b1W) {
                b2W = b1W; b2X = b1X; b2Y = b1Y;
                b1W = w; b1X = x; b1Y = y;
              } else if (w > b2W) {
                b2W = w; b2X = x; b2Y = y;
              }
            }
          }
          const numCont = sn.m2 * sn.n2 >= 2 ? 2 : 1;
          let contCompleted = true;

          for (let kc = 0; kc < numCont; kc++) {
            if (performance.now() - t0 >= HARD_TIME_MS) {
              timeOut = true;
              d3Complete = false;
              contCompleted = false;
              break;
            }
            const x = kc === 0 ? b1X : b2X;
            const y = kc === 0 ? b1Y : b2Y;
            copyStateInto(s2Buf, s1);
            simStepInPlace(geo, rules, s2Buf, sn.a0s[x], sn.a1s[y]);

            let v3: number;
            if (s2Buf.winner !== 0 || !s2Buf.f0.alive || !s2Buf.f1.alive) {
              v3 = evalState(geo, rules, s2Buf, sc, tr.oppVisible);
              nodes++;
            } else {
              const a2s = tacticalFollowUps(geo, rules, s2Buf, true, 4);
              const b2s = tacticalFollowUps(geo, rules, s2Buf, false, 4);
              const m3 = a2s.length, n3 = b2s.length;
              for (let p = 0; p < m3; p++) {
                if (performance.now() - t0 >= HARD_TIME_MS) {
                  timeOut = true;
                  d3Complete = false;
                  contCompleted = false;
                  break;
                }
                const base3 = p * n3;
                for (let q = 0; q < n3; q++) {
                  copyStateInto(s3Buf, s2Buf);
                  simStepInPlace(geo, rules, s3Buf, a2s[p], b2s[q]);
                  d3V[base3 + q] = evalState(geo, rules, s3Buf, sc, tr.oppVisible);
                  nodes++;
                }
              }
              if (!contCompleted) break;
              v3 = solveZeroSumNash(d3V, m3, n3, 20, D3_P, D3_Q);

              // Selective Depth 4 on top 2 PV lines when engaged closely and budget remains
              if (r === 0 && c <= 1 && kc === 0 && dNow <= 6 && nodes < NODE_CAP_D4 && performance.now() - t0 < SOFT_D4_TIME_MS) {
                let bestP3 = 0, bestQ3 = 0;
                for (let p = 1; p < m3; p++) if (D3_P[p] > D3_P[bestP3]) bestP3 = p;
                for (let q = 1; q < n3; q++) if (D3_Q[q] > D3_Q[bestQ3]) bestQ3 = q;
                copyStateInto(s3Buf, s2Buf);
                simStepInPlace(geo, rules, s3Buf, a2s[bestP3], b2s[bestQ3]);
                if (s3Buf.winner === 0 && s3Buf.f0.alive && s3Buf.f1.alive) {
                  const a3s = tacticalFollowUps(geo, rules, s3Buf, true, 3);
                  const b3s = tacticalFollowUps(geo, rules, s3Buf, false, 3);
                  const m4 = a3s.length, n4 = b3s.length;
                  const d4V = new Float64Array(m4 * n4);
                  let d4Ok = true;
                  for (let p4 = 0; p4 < m4; p4++) {
                    if (performance.now() - t0 >= HARD_TIME_MS) { d4Ok = false; break; }
                    for (let q4 = 0; q4 < n4; q4++) {
                      copyStateInto(s4Buf, s3Buf);
                      simStepInPlace(geo, rules, s4Buf, a3s[p4], b3s[q4]);
                      d4V[p4 * n4 + q4] = evalState(geo, rules, s4Buf, sc, tr.oppVisible);
                      nodes++;
                    }
                  }
                  if (d4Ok) {
                    const v4 = solveZeroSumNash(d4V, m4, n4, 16, D4_P, D4_Q);
                    d3V[bestP3 * n3 + bestQ3] = 0.25 * d3V[bestP3 * n3 + bestQ3] + 0.75 * v4;
                    v3 = solveZeroSumNash(d3V, m3, n3, 20, D3_P, D3_Q);
                  }
                }
              }
            }

            sn.V2[x * sn.n2 + y] = 0.20 * sn.V2[x * sn.n2 + y] + 0.80 * v3;
          }
          if (!contCompleted) break;

          const v2Deep = solveZeroSumNash(sn.V2, sn.m2, sn.n2, 24, sn.p2, sn.q2);
          d3SlotIdx[d3Count] = slot;
          d3SlotVal[d3Count] = 0.12 * V1[i * N + pickedOpp[jj]] + 0.88 * v2Deep;
          d3Count++;
        }
      }
      if (d3Complete && d3Count > 0) {
        for (let k = 0; k < d3Count; k++) subV[d3SlotIdx[k]] = d3SlotVal[k];
      }
    }
  }

  // Stage 4: Final simultaneous-move Nash equilibrium + empirical opp-model blend
  const nashVal = solveZeroSumNash(activeV, activeM, activeN, 48, FINAL_P, FINAL_Q);

  const oppMoveRate = tr.oppMoveOps >= 8 ? tr.oppMovesTaken / tr.oppMoveOps : 0.50;
  const oppDirectRate = tr.oppTotalShots >= 5 ? tr.oppDirectShots / tr.oppTotalShots : 0.65;
  const myCurX = geo.xs[myPos], myCurY = geo.ys[myPos];

  const nashEV = new Float64Array(activeM);
  const blendEV = new Float64Array(activeM);
  const oppSoft = new Float64Array(activeN);
  let minOppV = 1e9;
  const oppAvg = new Float64Array(activeN);
  for (let j = 0; j < activeN; j++) {
    let s = 0;
    for (let i = 0; i < activeM; i++) s += FINAL_P[i] * activeV[i * activeN + j];
    oppAvg[j] = s;
    if (s < minOppV) minOppV = s;
  }
  let softSum = 0;
  for (let j = 0; j < activeN; j++) {
    let prior = 1.0;
    const oa = oppActions[activeOppIdxs[j]];
    if (tr.oppMoveOps >= 8) {
      if (oa.moveDir >= 0) prior *= 0.65 + 0.70 * oppMoveRate;
      else if (oa.dashDir < 0) prior *= 1.35 - 0.70 * oppMoveRate;
    }
    if (tr.oppTotalShots >= 5 && oa.atkKind === ATK_RANGED) {
      const isDirect = oa.atkTargetX === myCurX && oa.atkTargetY === myCurY;
      prior *= isDirect ? (0.60 + 0.80 * oppDirectRate) : (1.40 - 0.80 * oppDirectRate);
    }
    const w = prior * Math.exp(-(oppAvg[j] - minOppV) / 4.2);
    oppSoft[j] = w;
    softSum += w;
  }
  for (let j = 0; j < activeN; j++) oppSoft[j] /= softSum;

  let bestScore = -1e9;
  let bestSubIdx = 0;
  for (let i = 0; i < activeM; i++) {
    let evNash = 0;
    let evSoft = 0;
    const base = i * activeN;
    for (let j = 0; j < activeN; j++) {
      evNash += activeV[base + j] * FINAL_Q[j];
      evSoft += activeV[base + j] * oppSoft[j];
    }
    nashEV[i] = evNash;
    const score = 0.78 * evNash + 0.22 * evSoft;
    blendEV[i] = score;
    if (score > bestScore) {
      bestScore = score;
      bestSubIdx = i;
    }
  }

  // Stage 5: S3-aware mixing (NEVER jitter-step into self-move-lock when standing still is best!)
  const bestAct = myActions[activeMyIdxs[bestSubIdx]];
  const bestKeepsFree = bestAct.moveDir < 0 && bestAct.dashDir < 0;
  const underActiveProj = state.projectiles.length > 0;
  const underRangedThreat = tr.oppVisible && state.f1.cdRanged <= 1 && dNow >= 3 && dNow <= 9;

  let chosenSubIdx = bestSubIdx;
  const nearIdxs: number[] = [];
  let nearWeight = 0;
  for (let i = 0; i < activeM; i++) {
    const cand = myActions[activeMyIdxs[i]];
    const sacrificesFree = bestKeepsFree && underRangedThreat && !underActiveProj && cand.moveDir >= 0;
    const blendSlack = sacrificesFree ? 0.14 : (underActiveProj ? 0.65 : (underRangedThreat ? 0.40 : 0.25));
    const nashSlack = sacrificesFree ? 0.30 : (underActiveProj ? 1.00 : 0.75);
    const sharp = sacrificesFree ? 6.0 : (underActiveProj ? 2.4 : 3.5);
    if (blendEV[i] >= bestScore - blendSlack && nashEV[i] >= nashVal - nashSlack) {
      const w = Math.max(0.04, FINAL_P[i]) * Math.exp((blendEV[i] - bestScore) * sharp);
      nearIdxs.push(i);
      nearWeight += w;
    }
  }
  if (nearIdxs.length > 1 && nearWeight > 0) {
    let r = detHash(tr.seedSalt, obs.tick, 991) * nearWeight;
    for (let k = 0; k < nearIdxs.length; k++) {
      const i = nearIdxs[k];
      const cand = myActions[activeMyIdxs[i]];
      const sacrificesFree = bestKeepsFree && underRangedThreat && !underActiveProj && cand.moveDir >= 0;
      const sharp = sacrificesFree ? 6.0 : (underActiveProj ? 2.4 : 3.5);
      const w = Math.max(0.04, FINAL_P[i]) * Math.exp((blendEV[i] - bestScore) * sharp);
      r -= w;
      if (r <= 0) {
        chosenSubIdx = i;
        break;
      }
    }
  }

  const chosen = myActions[activeMyIdxs[chosenSubIdx]];
  const matchedOpt = myMoveOpts.find((m) => m.moveDir === chosen.moveDir && m.dashDir === chosen.dashDir);
  const plannedCell = matchedOpt ? matchedOpt.landCell : myPos;

  return {
    turn: actionToTurn(chosen),
    plannedCell,
    wasMove: chosen.moveDir >= 0,
  };
}
