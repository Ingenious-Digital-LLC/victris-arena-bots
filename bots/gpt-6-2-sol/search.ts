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
  makeRay,
  rayTiles,
} from "./geo.ts";
// sim.ts is not published: it re-implements the Victris match rules for look-ahead, and the
// Victris engine has no public licence. This bot does not load without it. See bots/README.md.
import {
  simStep,
  simStepInPlace,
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
import { CFG } from "./config.ts";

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
    const ray = makeRay(curOx, curOy, curTx, curTy);
    const to = traveled + rules.rangedSpeed * SUB;
    const entries = rayTiles(ray, traveled, to);
    let lastX = curPx, lastY = curPy;
    let bounced = false;
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      if (geo.isWallXY(e.x, e.y)) {
        const wx = e.x - lastX;
        const wy = e.y - lastY;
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
      if (e.x === goalX && e.y === goalY) return h;
      lastX = e.x;
      lastY = e.y;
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

/** Generate candidate full actions (move + attack) for our fighter. */
function generateMyActions(
  geo: MapGeo,
  rules: SimRules,
  state: SimState,
  tr: MatchTracker,
  obs: RawObservation,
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

  // Predict enemy's likely 1-step lead tile ONLY when enemy can legally step this tick
  // and has been observed consecutively (never blind-lead a move-locked/fog-emergence enemy!).
  let leadCell = -1;
  if (tr.oppVisible && tr.oppConsecVisible >= 2 && f1.state === STATE_IDLE && f1.cdMove === 0) {
    if (tr.oppLastDir >= 0) {
      const cont = geo.steps[f1.pos * 8 + tr.oppLastDir];
      if (cont >= 0 && !geo.walls[cont] && cont !== f0.pos) leadCell = cont;
    }
    if (leadCell < 0) {
      // Closest active/soon pickup pad
      let bestPadDist = 6;
      let bestPad = -1;
      for (const p of state.pickups) {
        const opens = p.available ? 0 : Math.max(0, p.respawnTick - state.tick);
        if (opens > 6) continue;
        if (p.isHealth && f1.hp > rules.maxHp - 12) continue;
        const d = geo.bfsDist(f1.pos, p.pos);
        if (d > 0 && d < bestPadDist) { bestPadDist = d; bestPad = p.pos; }
      }
      if (bestPad >= 0) {
        let bestD = geo.bfsDist(f1.pos, bestPad);
        for (let d = 0; d < 8; d++) {
          const nb = geo.steps[f1.pos * 8 + d];
          if (nb >= 0 && !geo.walls[nb] && nb !== f0.pos && geo.bfsDist(nb, bestPad) < bestD) {
            bestD = geo.bfsDist(nb, bestPad);
            leadCell = nb;
          }
        }
      }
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

    // 2. Repulsor (whenever landing adjacent to enemy OR adjacent to a tile enemy can step onto!)
    // Automatically includes 4-tile DASH + REPULSOR!
    if (canRepulsor && tr.oppVisible && dOpp <= (f1.cdMove === 0 ? 2 : 1) && dOpp > 0) {
      actions.push({
        moveDir: m.moveDir,
        dashDir: m.dashDir,
        atkKind: ATK_REPULSOR,
        atkTargetX: 0,
        atkTargetY: 0,
      });
    }

    // 3. Ranged (direct aim, lead aim, and occasional ricochet when LOS blocked)
    if (canRanged && tr.oppVisible && dOpp <= 10 && land !== f1.pos) {
      if (hasLos) {
        const directTgt = makeSafeRangedTarget(geo, land, m.safeOrigins, oppX, oppY);
        if (directTgt) {
          actions.push({
            moveDir: m.moveDir,
            dashDir: m.dashDir,
            atkKind: ATK_RANGED,
            atkTargetX: directTgt[0],
            atkTargetY: directTgt[1],
          });
        }
        // Also generate a lead shot if enemy is mobile and leadCell differs from direct line
        if (leadCell >= 0 && leadCell !== land && geo.hasLOS(land, leadCell)) {
          const lx = geo.xs[leadCell];
          const ly = geo.ys[leadCell];
          const ox = geo.xs[land], oy = geo.ys[land];
          // Only add if distinct ray direction from direct shot
          if ((lx - ox) * (oppY - oy) !== (ly - oy) * (oppX - ox)) {
            const leadTgt = makeSafeRangedTarget(geo, land, m.safeOrigins, lx, ly);
            if (leadTgt) {
              actions.push({
                moveDir: m.moveDir,
                dashDir: m.dashDir,
                atkKind: ATK_RANGED,
                atkTargetX: leadTgt[0],
                atkTargetY: leadTgt[1],
              });
            }
          }
        }
        // Lead shots at every tile the enemy can step to this tick (a step locks movement, so
        // a shot that arrives within the lock cannot be side-stepped).
        if (CFG.myLead && m.dashDir < 0 && (!CFG.myLeadStay || m.moveDir < 0) && f1.state === STATE_IDLE && f1.cdMove === 0) {
          const ox = geo.xs[land], oy = geo.ys[land];
          for (let d = 0; d < 8; d++) {
            const c = geo.steps[f1.pos * 8 + d];
            if (c < 0 || c === land || c === leadCell || c === f0.pos) continue;
            if (geo.dist(land, c) > CFG.leadRange || !geo.hasLOS(land, c)) continue;
            const cx = geo.xs[c], cy = geo.ys[c];
            const cross = (cx - ox) * (oppY - oy) - (cy - oy) * (oppX - ox);
            const dot = (cx - ox) * (oppX - ox) + (cy - oy) * (oppY - oy);
            if (cross === 0 && dot > 0) continue; // same ray as the direct shot
            const tgt = makeSafeRangedTarget(geo, land, m.safeOrigins, cx, cy);
            if (tgt) {
              actions.push({
                moveDir: m.moveDir,
                dashDir: m.dashDir,
                atkKind: ATK_RANGED,
                atkTargetX: tgt[0],
                atkTargetY: tgt[1],
              });
            }
          }
        }
      } else if (dOpp <= 6 && m.dashDir < 0) {
        // Enemy behind cover: check fast 1-bounce bank shot!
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

    // 4. Frostburst (99.9% centered directly on enemy.pos, NEVER when enemy is already slowed!)
    if (canFrost && tr.oppVisible && !oppSlowed && dOpp <= rules.frostRange) {
      if (isFrostStrictlyLegal(geo, rules, m.safeOrigins, f1.pos)) {
        actions.push({
          moveDir: m.moveDir,
          dashDir: m.dashDir,
          atkKind: ATK_FROST,
          atkTargetX: oppX,
          atkTargetY: oppY,
        });
      }
    }
  }

  return actions;
}

/** Generate plausible candidate actions for opponent (including 4-tile dash+repulsor, ranged, frost). */
function generateOppActions(
  geo: MapGeo,
  rules: SimRules,
  state: SimState,
  oppVisible: boolean,
): SimAction[] {
  const f0 = state.f0;
  const f1 = state.f1;
  if (!f1.alive || f1.state !== STATE_IDLE) return [IDLE_ACTION];
  if (!oppVisible) {
    // In fog, opponent simply moves toward center / nearest pad
    const moves = getFighterMoves(geo, rules, f1, f0.pos);
    const out: SimAction[] = [IDLE_ACTION];
    for (let i = 1; i < Math.min(moves.length, 5); i++) {
      out.push({ moveDir: moves[i].moveDir, dashDir: moves[i].dashDir, atkKind: ATK_NONE, atkTargetX: 0, atkTargetY: 0 });
    }
    return out;
  }

  const moves = getFighterMoves(geo, rules, f1, f0.pos);
  const actions: SimAction[] = [];
  const myX = geo.xs[f0.pos];
  const myY = geo.ys[f0.pos];
  const mySlowed = isSlowedByEnemy(state, f0);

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

    // Enemy ranged aimed at our current pos
    if (f1.cdRanged === 0 && dMe <= 9 && land !== f0.pos && geo.hasLOS(land, f0.pos)) {
      actions.push({
        moveDir: m.moveDir,
        dashDir: m.dashDir,
        atkKind: ATK_RANGED,
        atkTargetX: myX,
        atkTargetY: myY,
      });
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

  // Enemy lead shots: aimed at each tile I can step to this tick.
  if (CFG.oppLead && f1.cdRanged === 0 && f0.state === STATE_IDLE && f0.cdMove === 0) {
    for (let i = 0; i < moves.length; i++) {
      const m = moves[i];
      if (m.dashDir >= 0 || (CFG.oppLeadStay && m.moveDir >= 0)) continue;
      const land = m.landCell;
      const lx = geo.xs[land], ly = geo.ys[land];
      for (let d = 0; d < 8; d++) {
        const c = geo.steps[f0.pos * 8 + d];
        if (c < 0 || c === land || c === f1.pos) continue;
        if (geo.dist(land, c) > CFG.leadRange || !geo.hasLOS(land, c)) continue;
        const cx = geo.xs[c], cy = geo.ys[c];
        const cross = (cx - lx) * (myY - ly) - (cy - ly) * (myX - lx);
        const dot = (cx - lx) * (myX - lx) + (cy - ly) * (myY - ly);
        if (cross === 0 && dot > 0 && land !== f0.pos) continue; // same ray as the direct shot
        actions.push({ moveDir: m.moveDir, dashDir: -1, atkKind: ATK_RANGED, atkTargetX: cx, atkTargetY: cy });
      }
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

  // Always reserve slots for best overall + best per weapon/move category so combos never get pruned!
  add(idxs[0]);
  add(idxs[1]);
  let hasDash = false, hasRep = false, hasFrost = false, hasRanged = false, hasHold = false;
  for (let k = 0; k < n && picked.length < Math.min(maxK, 7); k++) {
    const idx = idxs[k];
    const a = actions[idx];
    if (!hasDash && a.dashDir >= 0) { hasDash = true; add(idx); }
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

/** Keep every best response first, then fill with the usual diverse top-K. */
function selectWithBestResponses(
  actions: readonly SimAction[],
  scores: readonly number[],
  br: readonly number[],
  maxK: number,
  maximize: boolean,
): SimAction[] {
  const n = actions.length;
  if (n <= maxK) return [...actions];
  const used = new Uint8Array(n);
  const picked: SimAction[] = [];
  // Best overall first so the fallback order stays sensible.
  let bestIdx = 0;
  for (let k = 1; k < n; k++) {
    if (maximize ? scores[k] > scores[bestIdx] : scores[k] < scores[bestIdx]) bestIdx = k;
  }
  used[bestIdx] = 1;
  picked.push(actions[bestIdx]);
  for (let k = 0; k < br.length && picked.length < maxK; k++) {
    const idx = br[k];
    if (idx >= 0 && !used[idx]) { used[idx] = 1; picked.push(actions[idx]); }
  }
  if (picked.length < maxK) {
    const rest = selectTopDiverse(actions, scores, maxK, maximize);
    for (let k = 0; k < rest.length && picked.length < maxK; k++) {
      const idx = actions.indexOf(rest[k]);
      if (!used[idx]) { used[idx] = 1; picked.push(rest[k]); }
    }
  }
  return picked;
}

/**
 * Solve M x N zero-sum payoff matrix V[i * N + j] (f0 maximizes, f1 minimizes)
 * using 40 iterations of Regret Matching+. Returns Nash strategies (p, q) and game value.
 */
function solveZeroSumNash(
  V: Float64Array,
  M: number,
  N: number,
  iters = 40,
): { p: Float64Array; q: Float64Array; value: number } {
  const regP = new Float64Array(M);
  const regQ = new Float64Array(N);
  const sumP = new Float64Array(M);
  const sumQ = new Float64Array(N);
  const curP = new Float64Array(M);
  const curQ = new Float64Array(N);
  const rowVal = new Float64Array(M);
  const colVal = new Float64Array(N);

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

    // Weight later iterations linearly (CFR+ / RM+ linear averaging -> much faster convergence!)
    const w = it + 1;
    for (let i = 0; i < M; i++) sumP[i] += curP[i] * w;
    for (let j = 0; j < N; j++) sumQ[j] += curQ[j] * w;

    // Expected payoffs against curQ and curP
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

    // Update Regret Matching+ (floor regrets at 0!)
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
  for (let i = 0; i < M; i++) sumP[i] = totP > 0 ? sumP[i] / totP : invM;
  for (let j = 0; j < N; j++) sumQ[j] = totQ > 0 ? sumQ[j] / totQ : invN;

  let value = 0;
  for (let i = 0; i < M; i++) {
    const base = i * N;
    for (let j = 0; j < N; j++) value += sumP[i] * V[base + j] * sumQ[j];
  }

  return { p: sumP, q: sumQ, value };
}

/** Generate compact 3-4 tactical follow-up actions for fast 2-ply leaf evaluation. */
function fastFollowUpActions(
  geo: MapGeo,
  rules: SimRules,
  state: SimState,
  isF0: boolean,
): SimAction[] {
  const me = isF0 ? state.f0 : state.f1;
  const opp = isF0 ? state.f1 : state.f0;
  if (!me.alive || me.state !== STATE_IDLE) return [IDLE_ACTION];

  const out: SimAction[] = [];
  const d0 = geo.dist(me.pos, opp.pos);
  const ox = geo.xs[opp.pos], oy = geo.ys[opp.pos];

  // Best attack from current position
  let stayAtk = ATK_NONE;
  if (me.cdRepulsor === 0 && d0 === 1) stayAtk = ATK_REPULSOR;
  else if (me.cdRanged === 0 && d0 <= 4 && geo.hasLOS(me.pos, opp.pos)) stayAtk = ATK_RANGED;
  else if (me.cdFrost === 0 && d0 <= rules.frostRange && geo.canSee(me.pos, opp.pos, rules.sightRadius) && !isSlowedByEnemy(state, opp)) stayAtk = ATK_FROST;

  out.push({
    moveDir: -1,
    dashDir: -1,
    atkKind: stayAtk,
    atkTargetX: stayAtk === ATK_RANGED || stayAtk === ATK_FROST ? ox : 0,
    atkTargetY: stayAtk === ATK_RANGED || stayAtk === ATK_FROST ? oy : 0,
  });

  // Best 1-tile step (toward opponent if melee/slam, or toward center/away from wall)
  if (me.cdMove === 0) {
    let bestDir = -1;
    let bestStepScore = -1e9;
    let bestStepAtk = ATK_NONE;
    for (let d = 0; d < 8; d++) {
      const nxt = geo.steps[me.pos * 8 + d];
      if (nxt < 0 || nxt === opp.pos) continue;
      const nd = geo.dist(nxt, opp.pos);
      let s = -geo.dist(nxt, geo.centerCell) * 0.2;
      let atk = ATK_NONE;
      if (me.cdRepulsor === 0 && nd === 1) {
        const pushD = geo.steps[opp.pos * 8 + d]; // rough check; exact slam check below
        s += 8;
        atk = ATK_REPULSOR;
        void pushD;
      } else if (me.cdRanged === 0 && nd <= 2 && geo.hasLOS(nxt, opp.pos)) {
        s += 6;
        atk = ATK_RANGED;
      } else {
        s -= Math.abs(nd - 3) * 0.6;
      }
      if (geo.dist(nxt, geo.centerCell) > state.zoneRadius) s -= 15;
      if (s > bestStepScore) { bestStepScore = s; bestDir = d; bestStepAtk = atk; }
    }
    if (bestDir >= 0) {
      out.push({
        moveDir: bestDir,
        dashDir: -1,
        atkKind: bestStepAtk,
        atkTargetX: bestStepAtk === ATK_RANGED ? ox : 0,
        atkTargetY: bestStepAtk === ATK_RANGED ? oy : 0,
      });
    }
    // Also add an evasive step (moving perpendicular/away from opponent)
    let evadeDir = -1;
    let evadeScore = -1e9;
    for (let d = 0; d < 8; d++) {
      if (d === bestDir) continue;
      const nxt = geo.steps[me.pos * 8 + d];
      if (nxt < 0 || nxt === opp.pos) continue;
      let s = geo.dist(nxt, opp.pos) * 1.2 - geo.wallSlamExposure[nxt] * 1.5;
      if (geo.dist(nxt, geo.centerCell) > state.zoneRadius) s -= 20;
      if (s > evadeScore) { evadeScore = s; evadeDir = d; }
    }
    if (evadeDir >= 0) {
      out.push({ moveDir: evadeDir, dashDir: -1, atkKind: ATK_NONE, atkTargetX: 0, atkTargetY: 0 });
    }
  }

  // Offensive dash+repulsor or defensive escape dash if dash is up
  if (me.cdDash === 0) {
    let bestDash = -1;
    let bestDashAtk = ATK_NONE;
    let bestDashScore = -1e9;
    for (let d = 0; d < 8; d++) {
      const end = geo.walk(me.pos, d, rules.dashDist, opp.pos);
      if (end === me.pos) continue;
      const nd = geo.dist(end, opp.pos);
      let s = -4;
      let atk = ATK_NONE;
      if (me.cdRepulsor === 0 && nd === 1) { s += 16; atk = ATK_REPULSOR; }
      else if (me.cdRanged === 0 && nd <= 2 && geo.hasLOS(end, opp.pos)) { s += 8; atk = ATK_RANGED; }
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

  return out;
}

/** Fast 1-ply mini-maximin value of a post-T state (gives true 2-ply tactical vision!). */
function evalTwoPlyLeaf(
  geo: MapGeo,
  rules: SimRules,
  s1: SimState,
  sc: EvalScratch,
  oppVisible: boolean,
): number {
  if (s1.winner !== 0 || !s1.f0.alive || !s1.f1.alive) {
    return evalState(geo, rules, s1, sc, oppVisible);
  }
  const a0s = fastFollowUpActions(geo, rules, s1, true);
  const a1s = fastFollowUpActions(geo, rules, s1, false);
  const m = a0s.length;
  const n = a1s.length;

  if (CFG.leafNash && m > 1 && n > 1) {
    const W = new Float64Array(m * n);
    for (let i = 0; i < m; i++) {
      for (let j = 0; j < n; j++) {
        const s2 = cloneState(s1);
        simStepInPlace(geo, rules, s2, a0s[i], a1s[j]);
        W[i * n + j] = evalState(geo, rules, s2, sc, oppVisible);
      }
    }
    return solveZeroSumNash(W, m, n, 16).value;
  }

  let bestMin = -1e9;
  for (let i = 0; i < m; i++) {
    let worst = 1e9;
    for (let j = 0; j < n; j++) {
      const s2 = cloneState(s1);
      simStepInPlace(geo, rules, s2, a0s[i], a1s[j]);
      const v = evalState(geo, rules, s2, sc, oppVisible);
      if (v < worst) worst = v;
      if (worst <= bestMin) break; // alpha-beta pruning on maximin!
    }
    if (worst > bestMin) bestMin = worst;
  }
  return bestMin;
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
 * Main search entry point: builds simultaneous-move payoff matrix with exact physics,
 * runs selective 2-ply refinement, solves Nash equilibrium, and returns chosen Turn + planned landing.
 */
export function chooseBestTurn(
  tr: MatchTracker,
  obs: RawObservation,
  state: SimState,
  startMs: number = performance.now(),
): { turn: Turn; plannedCell: number; wasMove: boolean } {
  const geo = tr.geo;
  const rules = tr.rules;
  const sc = tr.evalScratch;
  const myPos = state.f0.pos;

  if (state.f0.state !== STATE_IDLE) {
    return { turn: {}, plannedCell: myPos, wasMove: false };
  }

  const t0 = startMs; // decide() entry, so tracker and state building count against the stop
  const myMoveOpts = getMyMoveOptions(geo, rules, obs);
  const rawMyActions = generateMyActions(geo, rules, state, tr, obs, myMoveOpts);
  const rawOppActions = generateOppActions(geo, rules, state, tr.oppVisible);

  // Stage 1a: Pre-prune opponent actions against 3 canonical my-actions (stay, best-dir move, best-dash)
  const probeMy: SimAction[] = [IDLE_ACTION];
  if (myMoveOpts.length > 1) {
    const mid = myMoveOpts[Math.min(1, myMoveOpts.length - 1)];
    probeMy.push({ moveDir: mid.moveDir, dashDir: mid.dashDir, atkKind: ATK_NONE, atkTargetX: 0, atkTargetY: 0 });
  }
  if (rawMyActions.length > 2) {
    // Also probe with our first offensive action if any
    for (let i = 0; i < rawMyActions.length; i++) {
      if (rawMyActions[i].atkKind !== ATK_NONE) { probeMy.push(rawMyActions[i]); break; }
    }
  }

  const overBudget = () => performance.now() - t0 > CFG.safetyMs;
  let timedOut = false;

  let oppActions: SimAction[];
  if (rawOppActions.length <= CFG.oppK) {
    oppActions = rawOppActions;
  } else if (CFG.brPrune) {
    // Probe with each of my plain movements (stay + steps): the enemy's best reply to each is kept.
    const probes: SimAction[] = [];
    for (let i = 0; i < myMoveOpts.length; i++) {
      const m = myMoveOpts[i];
      if (m.dashDir >= 0) continue;
      probes.push({ moveDir: m.moveDir, dashDir: -1, atkKind: ATK_NONE, atkTargetX: 0, atkTargetY: 0 });
    }
    for (let i = 0; i < rawMyActions.length; i++) {
      if (rawMyActions[i].atkKind !== ATK_NONE) { probes.push(rawMyActions[i]); break; }
    }
    const nO = rawOppActions.length;
    const oppScores = new Float64Array(nO);
    const br: number[] = [];
    for (let i = 0; i < probes.length && !timedOut; i++) {
      let bestJ = -1;
      let bestV = 1e18;
      for (let j = 0; j < nO; j++) {
        if ((j & 15) === 15 && overBudget()) { timedOut = true; break; }
        const s1 = simStep(geo, rules, state, probes[i], rawOppActions[j]);
        const v = evalState(geo, rules, s1, sc, tr.oppVisible);
        oppScores[j] += v;
        if (v < bestV) { bestV = v; bestJ = j; }
      }
      if (timedOut) break; // a half-probed reply is not a best response
      br.push(bestJ);
    }
    oppActions = selectWithBestResponses(rawOppActions, oppScores, br, CFG.oppK, false);
  } else {
    const oppScores = new Float64Array(rawOppActions.length);
    for (let j = 0; j < rawOppActions.length; j++) {
      let sum = 0;
      for (let i = 0; i < probeMy.length; i++) {
        const s1 = simStep(geo, rules, state, probeMy[i], rawOppActions[j]);
        sum += evalState(geo, rules, s1, sc, tr.oppVisible);
      }
      oppScores[j] = sum / probeMy.length;
    }
    oppActions = selectTopDiverse(rawOppActions, oppScores, CFG.oppK, false);
  }

  // Stage 1b: Pre-prune my actions
  let myActions: SimAction[];
  if (rawMyActions.length <= CFG.myK) {
    myActions = rawMyActions;
  } else if (CFG.brPrune && CFG.brPruneMy) {
    const nM = rawMyActions.length;
    const nP = oppActions.length;
    const sums = new Float64Array(nM);
    const worsts = new Float64Array(nM).fill(1e18);
    const brV = new Float64Array(nP).fill(-1e18);
    const br: number[] = new Array(nP).fill(-1);
    let done = 0;
    for (let j = 0; j < nP && !timedOut; j++) {
      for (let i = 0; i < nM; i++) {
        const s1 = simStep(geo, rules, state, rawMyActions[i], oppActions[j]);
        const v = evalState(geo, rules, s1, sc, tr.oppVisible);
        sums[i] += v;
        if (v < worsts[i]) worsts[i] = v;
        if (v > brV[j]) { brV[j] = v; br[j] = i; }
      }
      done++;
      if (overBudget()) timedOut = true;
    }
    const myScores = new Float64Array(nM);
    for (let i = 0; i < nM; i++) myScores[i] = done > 0 ? 0.65 * (sums[i] / done) + 0.35 * worsts[i] : 0;
    myActions = selectWithBestResponses(rawMyActions, myScores, br, CFG.myK, true);
  } else {
    const probeOpp = oppActions.slice(0, Math.min(4, oppActions.length));
    const myScores = new Float64Array(rawMyActions.length).fill(-1e9);
    for (let i = 0; i < rawMyActions.length; i++) {
      if ((i & 7) === 7 && overBudget()) { timedOut = true; break; }
      let sum = 0;
      let worst = 1e9;
      for (let j = 0; j < probeOpp.length; j++) {
        const s1 = simStep(geo, rules, state, rawMyActions[i], probeOpp[j]);
        const v = evalState(geo, rules, s1, sc, tr.oppVisible);
        sum += v;
        if (v < worst) worst = v;
      }
      myScores[i] = 0.65 * (sum / probeOpp.length) + 0.35 * worst;
    }
    myActions = selectTopDiverse(rawMyActions, myScores, CFG.myK, true);
  }

  // Wall-clock stop hit while pruning: play the best-scored action found so far.
  if (timedOut) {
    const chosen = myActions[0];
    const opt = myMoveOpts.find((m) => m.moveDir === chosen.moveDir && m.dashDir === chosen.dashDir);
    return { turn: actionToTurn(chosen), plannedCell: opt ? opt.landCell : myPos, wasMove: chosen.moveDir >= 0 };
  }

  // Stage 2: Exact M x N payoff matrix
  let M = myActions.length;
  const N = oppActions.length;
  const V = new Float64Array(M * N);
  const postStates: SimState[] = new Array(M * N);

  for (let i = 0; i < M; i++) {
    // Wall-clock stop: solve over the rows finished so far (rows are ordered best first).
    if (i > 0 && overBudget()) { M = i; break; }
    const base = i * N;
    for (let j = 0; j < N; j++) {
      const s1 = simStep(geo, rules, state, myActions[i], oppActions[j]);
      postStates[base + j] = s1;
      V[base + j] = evalState(geo, rules, s1, sc, tr.oppVisible);
    }
  }

  // Stage 3: Selective 2-ply refinement when engaged (enemy visible & distance <= 6, or active hazards)
  const dNow = geo.dist(state.f0.pos, state.f1.pos);
  const tactical = tr.oppVisible && (dNow <= 6 || state.projectiles.length > 0 || state.areas.length > 0);
  if (tactical && M >= 2 && N >= 2) {
    const prelim = solveZeroSumNash(V, M, N, 20);
    // Pick top 4 my actions and top 4 opp actions by equilibrium support / value
    const myOrder = Array.from({ length: M }, (_, i) => i);
    myOrder.sort((a, b) => {
      let va = 0, vb = 0;
      for (let j = 0; j < N; j++) {
        va += V[a * N + j] * prelim.q[j];
        vb += V[b * N + j] * prelim.q[j];
      }
      return vb - va;
    });
    const oppOrder = Array.from({ length: N }, (_, j) => j);
    oppOrder.sort((a, b) => {
      let va = 0, vb = 0;
      for (let i = 0; i < M; i++) {
        va += prelim.p[i] * V[i * N + a];
        vb += prelim.p[i] * V[i * N + b];
      }
      return va - vb;
    });

    const topM = Math.min(CFG.refM, M);
    const topN = Math.min(CFG.refN, N);
    refine: for (let ii = 0; ii < topM; ii++) {
      const i = myOrder[ii];
      for (let jj = 0; jj < topN; jj++) {
        // Wall-clock safety stop: keep the 1-ply values for whatever is not refined yet.
        if (overBudget()) break refine;
        const j = oppOrder[jj];
        const v2 = evalTwoPlyLeaf(geo, rules, postStates[i * N + j], sc, tr.oppVisible);
        V[i * N + j] = (1 - CFG.refBlend) * V[i * N + j] + CFG.refBlend * v2;
      }
    }
  }

  // Stage 4: Final simultaneous-move Nash equilibrium + mild empirical blend
  const nash = solveZeroSumNash(V, M, N, 40);

  // Compute each my-action's expected value under Nash q* and under uniform-soft opponent
  const nashEV = new Float64Array(M);
  const blendEV = new Float64Array(M);
  const oppSoft = new Float64Array(N);
  // Softmax over opponent's counter-payoff against our Nash p*
  let minOppV = 1e9;
  const oppAvg = new Float64Array(N);
  for (let j = 0; j < N; j++) {
    let s = 0;
    for (let i = 0; i < M; i++) s += nash.p[i] * V[i * N + j];
    oppAvg[j] = s;
    if (s < minOppV) minOppV = s;
  }
  let softSum = 0;
  for (let j = 0; j < N; j++) {
    const w = Math.exp(-(oppAvg[j] - minOppV) / 4.0);
    oppSoft[j] = w;
    softSum += w;
  }
  for (let j = 0; j < N; j++) oppSoft[j] /= softSum;

  let bestScore = -1e9;
  let bestIdx = 0;
  for (let i = 0; i < M; i++) {
    let evNash = 0;
    let evSoft = 0;
    const base = i * N;
    for (let j = 0; j < N; j++) {
      evNash += V[base + j] * nash.q[j];
      evSoft += V[base + j] * oppSoft[j];
    }
    nashEV[i] = evNash;
    // Blend 72% exact Nash + 28% bounded-rational opponent (captures value vs imperfect opponents safely!)
    const score = CFG.nashW * evNash + (1 - CFG.nashW) * evSoft;
    blendEV[i] = score;
    if (score > bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }

  // Safe deterministic mixed-strategy sampling ONLY among near-optimal actions (within 0.60 HP of best!)
  let chosenIdx = bestIdx;
  const nearIdxs: number[] = [];
  let nearWeight = 0;
  for (let i = 0; i < M; i++) {
    if (blendEV[i] >= bestScore - 0.60 && nashEV[i] >= nash.value - 1.2) {
      const w = Math.max(0.05, nash.p[i]) * Math.exp((blendEV[i] - bestScore) * 3.0);
      nearIdxs.push(i);
      nearWeight += w;
    }
  }
  if (nearIdxs.length > 1 && nearWeight > 0) {
    let r = detHash(tr.seedSalt, obs.tick, 991) * nearWeight;
    for (let k = 0; k < nearIdxs.length; k++) {
      const i = nearIdxs[k];
      const w = Math.max(0.05, nash.p[i]) * Math.exp((blendEV[i] - bestScore) * 3.0);
      r -= w;
      if (r <= 0) {
        chosenIdx = i;
        break;
      }
    }
  }

  const chosen = myActions[chosenIdx];
  const matchedOpt = myMoveOpts.find((m) => m.moveDir === chosen.moveDir && m.dashDir === chosen.dashDir);
  const plannedCell = matchedOpt ? matchedOpt.landCell : myPos;

  return {
    turn: actionToTurn(chosen),
    plannedCell,
    wasMove: chosen.moveDir >= 0,
  };
}
