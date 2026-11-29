// Fast tactical & strategic state evaluator for Victris Arena search.
// Includes exact multi-tick projectile/frostburst escape-cost DP for both fighters,
// 4-tile dash+repulsor slam threat/offense, stun/recovery follow-up, pickup racing, and zone control.

// geo.ts is not published: it holds the shipped map data and grid math taken from the Victris
// simulator, which has no public licence. This bot does not load without it. See bots/README.md.
import { MapGeo, DX, DY, idiv } from "./geo.ts";
// sim.ts is not published: it re-implements the Victris match rules for look-ahead, and the
// Victris engine has no public licence. This bot does not load without it. See bots/README.md.
import {
  advanceProjectileTrace,
  zoneRadiusAt,
  STATE_IDLE,
  STATE_RECOVERING,
  STATE_STUNNED,
  type SimRules,
  type SimState,
  type SimFighter,
  type SimProjectile,
} from "./sim.ts";

const ESC_HORIZON = 6; // ticks ahead for exact projectile/area escape DP

export interface EvalScratch {
  // Flattened [h * cells + cell] damage grids for f0 (incoming from f1) and f1 (incoming from f0)
  dmg0: Float32Array;
  dmg1: Float32Array;
  haz0: Uint8Array; // bitmask of ticks h=0..5 with incoming damage
  haz1: Uint8Array;
  slow0: Uint8Array; // ticks remaining of enemy slow area at cell (for f0)
  slow1: Uint8Array; // ticks remaining of enemy slow area at cell (for f1)
  hasHazards: boolean;
  hasHaz0: boolean;
  hasHaz1: boolean;
  hasAreas: boolean;
  dpCache: Float32Array;
  dpStamp: Int32Array;
  stamp: number;
}

export function createEvalScratch(cells: number): EvalScratch {
  return {
    dmg0: new Float32Array(ESC_HORIZON * cells),
    dmg1: new Float32Array(ESC_HORIZON * cells),
    haz0: new Uint8Array(cells),
    haz1: new Uint8Array(cells),
    slow0: new Uint8Array(cells),
    slow1: new Uint8Array(cells),
    hasHazards: false,
    hasHaz0: false,
    hasHaz1: false,
    hasAreas: false,
    // DP state: (h: 0..5, sw: 0..6, cell: 0..cells-1)
    dpCache: new Float32Array(ESC_HORIZON * (ESC_HORIZON + 1) * cells),
    dpStamp: new Int32Array(ESC_HORIZON * (ESC_HORIZON + 1) * cells),
    stamp: 0,
  };
}

function powerMult(rules: SimRules, f: SimFighter, tick: number): number {
  return f.powerUntil >= tick ? rules.powerMultNum / rules.powerMultDen : 1.0;
}

const projScratch: SimProjectile = {
  id: 0, owner: 0, ox: 0, oy: 0, tx: 0, ty: 0,
  traveled: 0, maxTravel: 0, posX: 0, posY: 0,
  exactX: 0, exactY: 0, speed: 0, damage: 0, bouncesLeft: 0,
};

/** Populate future hazard & slow grids for both fighters over h = 0..ESC_HORIZON-1. */
function buildHazardGrids(
  geo: MapGeo,
  rules: SimRules,
  state: SimState,
  sc: EvalScratch,
): void {
  const numProjs = state.projectiles.length;
  const numAreas = state.areas.length;
  if (numProjs === 0 && numAreas === 0) {
    sc.hasHazards = false;
    sc.hasHaz0 = false;
    sc.hasHaz1 = false;
    sc.hasAreas = false;
    return;
  }

  const cells = geo.cells;
  const tick = state.tick;
  const f0 = state.f0;
  const f1 = state.f1;

  let need0 = false;
  let need1 = false;
  for (let i = 0; i < numProjs; i++) {
    if (state.projectiles[i].owner !== f0.id) need0 = true;
    else need1 = true;
  }
  let needAreas = false;
  for (let i = 0; i < numAreas; i++) {
    const a = state.areas[i];
    if (a.explodesTick >= tick) {
      needAreas = true;
      if (a.owner !== f0.id) need0 = true;
      else need1 = true;
    }
  }

  sc.hasHaz0 = need0;
  sc.hasHaz1 = need1;
  sc.hasHazards = need0 || need1;
  if (need0) { sc.dmg0.fill(0); sc.haz0.fill(0); }
  if (need1) { sc.dmg1.fill(0); sc.haz1.fill(0); }
  if (needAreas) {
    sc.hasAreas = true;
    sc.slow0.fill(0);
    sc.slow1.fill(0);
  } else {
    sc.hasAreas = false;
  }

  // Sweep active projectiles for up to ESC_HORIZON ticks using exact engine rayTiles
  for (let i = 0; i < numProjs; i++) {
    const src = state.projectiles[i];
    const hitsF0 = src.owner !== f0.id;
    const owner = hitsF0 ? f1 : f0;
    const dmgArr = hitsF0 ? sc.dmg0 : sc.dmg1;
    const hazArr = hitsF0 ? sc.haz0 : sc.haz1;
    // Reuse scratch projectile locally to trace flight (zero-alloc)
    const p = projScratch;
    p.id = src.id;
    p.owner = src.owner;
    p.ox = src.ox;
    p.oy = src.oy;
    p.tx = src.tx;
    p.ty = src.ty;
    p.traveled = src.traveled;
    p.maxTravel = src.maxTravel;
    p.posX = src.posX;
    p.posY = src.posY;
    p.exactX = src.exactX;
    p.exactY = src.exactY;
    p.speed = src.speed;
    p.damage = src.damage;
    p.bouncesLeft = src.bouncesLeft;

    const baseDmg = Math.max(1, p.damage - rules.armor);
    for (let h = 0; h < ESC_HORIZON; h++) {
      const t = tick + h;
      const scaled = owner.powerUntil >= t
        ? idiv(baseDmg * rules.powerMultNum, rules.powerMultDen)
        : baseDmg;
      const hOffset = h * cells;
      const hBit = 1 << h;
      const end = advanceProjectileTrace(geo, p, dmgArr, hazArr, hOffset, hBit, scaled);
      if (end !== 0 && end !== 1) break;
    }
  }

  // Record active frostburst areas
  for (let i = 0; i < numAreas; i++) {
    const a = state.areas[i];
    const h = a.explodesTick - tick;
    if (h < 0) continue;
    const hitsF0 = a.owner !== f0.id;
    const owner = hitsF0 ? f1 : f0;
    const dmgArr = hitsF0 ? sc.dmg0 : sc.dmg1;
    const hazArr = hitsF0 ? sc.haz0 : sc.haz1;
    const slowArr = hitsF0 ? sc.slow0 : sc.slow1;
    const baseDmg = Math.max(1, a.damage - rules.armor);
    const scaled = owner.powerUntil >= a.explodesTick
      ? idiv(baseDmg * rules.powerMultNum, rules.powerMultDen)
      : baseDmg;
    const tiles = a.tiles;
    const slowLeft = h + 1; // ticks until explosion (inclusive)
    for (let j = 0; j < tiles.length; j++) {
      const c = tiles[j];
      if (slowLeft > slowArr[c]) slowArr[c] = slowLeft;
      if (h < ESC_HORIZON) {
        dmgArr[h * cells + c] += scaled;
        hazArr[c] |= 1 << h;
      }
    }
  }
}

function solveWalkDP(
  geo: MapGeo,
  rules: SimRules,
  sc: EvalScratch,
  dmgArr: Float32Array,
  hazArr: Uint8Array,
  slowArr: Uint8Array,
  otherPos: number,
  zoneRadius: number,
  cells: number,
  stamp: number,
  h: number,
  tile: number,
  stepReadyH: number,
): number {
  if (h >= ESC_HORIZON) return 0;
  if ((hazArr[tile] >>> h) === 0) return 0;
  const sw = stepReadyH > ESC_HORIZON ? ESC_HORIZON : (stepReadyH < h ? h : stepReadyH);
  const key = (h * 7 + sw) * cells + tile;
  if (sc.dpStamp[key] === stamp) return sc.dpCache[key];

  // Exact fast-forward over move-locked ticks (no movement branching possible while h < sw)
  if (sw > h) {
    let dmg = 0;
    let mult = 1.0;
    for (let t = h; t < sw; t++) {
      dmg += mult * dmgArr[t * cells + tile];
      mult *= 0.95;
      if ((hazArr[tile] >>> (t + 1)) === 0) {
        sc.dpStamp[key] = stamp;
        sc.dpCache[key] = dmg;
        return dmg;
      }
    }
    const best = sw >= ESC_HORIZON
      ? dmg
      : dmg + mult * solveWalkDP(geo, rules, sc, dmgArr, hazArr, slowArr, otherPos, zoneRadius, cells, stamp, sw, tile, sw);
    sc.dpStamp[key] = stamp;
    sc.dpCache[key] = best;
    return best;
  }

  const hereDmg = dmgArr[h * cells + tile];
  let best = hereDmg + 0.95 * solveWalkDP(geo, rules, sc, dmgArr, hazArr, slowArr, otherPos, zoneRadius, cells, stamp, h + 1, tile, sw);

  const slowCost = sc.hasAreas && slowArr[tile] > h ? rules.frostSlow : 0;
  const stepPen = 0.25 + (slowCost > 0 ? 1.4 : 0);
  if (best > stepPen + 1e-5) {
    const nextStepH = h + rules.moveCd + slowCost;
    const base = tile * 8;
    // Fast exact check: if any neighbor is hazard-free for h..ESC_HORIZON-1 and inside zone, stepPen is the exact lower bound!
    for (let d = 0; d < 8; d++) {
      const nxt = geo.steps[base + d];
      if (nxt < 0 || (h === 0 && nxt === otherPos)) continue;
      if ((hazArr[nxt] >>> h) === 0 && geo.dist(nxt, geo.centerCell) <= zoneRadius) {
        sc.dpStamp[key] = stamp;
        sc.dpCache[key] = stepPen;
        return stepPen;
      }
    }
    for (let d = 0; d < 8; d++) {
      const nxt = geo.steps[base + d];
      if (nxt < 0 || (h === 0 && nxt === otherPos)) continue;
      const zonePen = geo.dist(nxt, geo.centerCell) > zoneRadius ? rules.zoneDmgBase : 0;
      const c0 = stepPen + zonePen + dmgArr[h * cells + nxt];
      if (c0 >= best) continue;
      const c = c0 + 0.95 * solveWalkDP(geo, rules, sc, dmgArr, hazArr, slowArr, otherPos, zoneRadius, cells, stamp, h + 1, nxt, nextStepH);
      if (c < best) {
        best = c;
        if (best <= stepPen + 1e-5) break;
      }
    }
  }

  sc.dpStamp[key] = stamp;
  sc.dpCache[key] = best;
  return best;
}

/**
 * Compute minimum expected cost (damage + dash-burn penalty + zone penalty) for fighter `f`
 * to escape remaining visible hazards over h = 0..ESC_HORIZON-1.
 */
function minEscapeCost(
  geo: MapGeo,
  rules: SimRules,
  f: SimFighter,
  otherPos: number,
  tick: number,
  zoneRadius: number,
  dmgArr: Float32Array,
  hazArr: Uint8Array,
  slowArr: Uint8Array,
  sc: EvalScratch,
): number {
  if (!f.alive) return 0;
  const cells = geo.cells;
  const startCell = f.pos;
  // Fast exit: no hazard on current tile across entire horizon!
  if (hazArr[startCell] === 0) return 0;

  const lockRem = (f.state === STATE_RECOVERING || f.state === STATE_STUNNED)
    ? Math.max(0, f.stateEnd - tick + 1)
    : 0;
  const initStep = Math.max(lockRem, f.cdMove);
  const initDash = Math.max(lockRem, f.cdDash);

  if (sc.stamp >= 0x70000000) {
    sc.dpStamp.fill(0);
    sc.stamp = 0;
  }
  sc.stamp += 1;
  const stamp = sc.stamp;

  const walkCost = solveWalkDP(geo, rules, sc, dmgArr, hazArr, slowArr, otherPos, zoneRadius, cells, stamp, 0, startCell, initStep);
  if (walkCost <= 4.5 || initDash >= ESC_HORIZON) {
    return walkCost;
  }

  // Try dashing on the earliest hazardous tick >= initDash (or right now if initDash === 0)
  let bestWithDash = walkCost;
  const dashBurnCost = 7.2; // burning 12t dash + 1t recovery

  // Check dashing immediately at h = initDash (from startCell if we stayed, or at h=0)
  if (initDash === 0) {
    for (let d = 0; d < 8; d++) {
      const end = geo.walk(startCell, d, rules.dashDist, otherPos);
      if (end === startCell) continue;
      const zonePen = geo.dist(end, geo.centerCell) > zoneRadius ? rules.zoneDmgBase : 0;
      if (dashBurnCost + zonePen >= bestWithDash) continue;
      const nextStepH = Math.max(initStep, 1 + rules.dashRecovery);
      const after = solveWalkDP(geo, rules, sc, dmgArr, hazArr, slowArr, otherPos, zoneRadius, cells, stamp, 1, end, nextStepH);
      const total = dashBurnCost + zonePen + 0.95 * after;
      if (total < bestWithDash) {
        bestWithDash = total;
        if (bestWithDash <= dashBurnCost + 1e-5) break;
      }
    }
  } else {
    // Wait until h = initDash (taking any intermediate damage) then dash out on h = initDash
    let preDmg = 0;
    for (let h = 0; h < initDash; h++) preDmg += dmgArr[h * cells + startCell];
    if (preDmg + dashBurnCost < bestWithDash) {
      for (let d = 0; d < 8; d++) {
        const end = geo.walk(startCell, d, rules.dashDist, -1);
        if (end === startCell) continue;
        const zonePen = geo.dist(end, geo.centerCell) > zoneRadius ? rules.zoneDmgBase : 0;
        if (preDmg + dashBurnCost + zonePen >= bestWithDash) continue;
        const nextStepH = Math.max(initStep, initDash + 1 + rules.dashRecovery);
        const after = solveWalkDP(geo, rules, sc, dmgArr, hazArr, slowArr, otherPos, zoneRadius, cells, stamp, initDash + 1, end, nextStepH);
        const total = preDmg + dashBurnCost + zonePen + 0.95 * after;
        if (total < bestWithDash) {
          bestWithDash = total;
          if (bestWithDash <= preDmg + dashBurnCost + 1e-5) break;
        }
      }
    }
  }

  return bestWithDash;
}

/**
 * Evaluate maximum wall-slam / zone-shove threat that `attacker` can execute on `defender`
 * on the NEXT tick (T+1), including 4-tile `dash + repulsor` reach!
 */
function nextTickRepulsorThreat(
  geo: MapGeo,
  rules: SimRules,
  attacker: SimFighter,
  defender: SimFighter,
  tick: number,
  zoneRadius: number,
): number {
  if (!attacker.alive || !defender.alive) return 0;
  if (attacker.cdRepulsor > 1) return 0;
  const atkLock = (attacker.state === STATE_RECOVERING || attacker.state === STATE_STUNNED)
    ? Math.max(0, attacker.stateEnd - tick + 1)
    : 0;
  if (atkLock > 1) return 0;

  const d0 = geo.dist(attacker.pos, defender.pos);
  const maxReach = 1 + (attacker.cdDash <= 0 && atkLock === 0 ? rules.dashDist : attacker.cdMove <= 0 && atkLock === 0 ? 1 : 0);
  if (d0 > maxReach + 1) return 0;

  const mult = powerMult(rules, attacker, tick);
  const defLock = (defender.state === STATE_RECOVERING || defender.state === STATE_STUNNED)
    ? Math.max(0, defender.stateEnd - tick + 1)
    : 0;
  const defMoveLocked = defLock > 0 || defender.cdMove > 0;
  const defDashReady = defLock === 0 && defender.cdDash === 0;

  const dxDef = geo.xs[defender.pos];
  const dyDef = geo.ys[defender.pos];

  let bestThreat = 0;

  // Inspect all 8 adjacent launch tiles around defender
  for (let pushDir = 0; pushDir < 8; pushDir++) {
    // Attacker launches from (dxDef - DX[pushDir], dyDef - DY[pushDir])
    const lx = dxDef - DX[pushDir];
    const ly = dyDef - DY[pushDir];
    if (!geo.isOpenXY(lx, ly)) continue;
    const launchCell = geo.cell(lx, ly);

    const slams = geo.pushSlams[defender.pos * 8 + pushDir] === 1;
    const endCell = geo.pushWallEnd[defender.pos * 8 + pushDir];
    const endOut = Math.max(0, geo.dist(endCell, geo.centerCell) - zoneRadius);
    const curOut = Math.max(0, geo.dist(defender.pos, geo.centerCell) - zoneRadius);
    if (!slams && endOut <= curOut) continue;

    // Can attacker reach `launchCell` on this tick (T+1)?
    let reachMode = 0; // 1 = stay, 2 = step, 3 = dash
    if (launchCell === attacker.pos && atkLock === 0) {
      reachMode = 1;
    } else if (atkLock === 0 && attacker.cdMove === 0 && geo.dist(attacker.pos, launchCell) === 1) {
      // Verify legal step (no corner cut)
      for (let d = 0; d < 8; d++) {
        if (geo.steps[attacker.pos * 8 + d] === launchCell) { reachMode = 2; break; }
      }
    }
    if (reachMode === 0 && atkLock === 0 && attacker.cdDash === 0 && geo.dist(attacker.pos, launchCell) <= rules.dashDist) {
      // Check if a dash from attacker.pos lands on launchCell
      for (let d = 0; d < 8; d++) {
        if (geo.walk(attacker.pos, d, rules.dashDist, defender.pos) === launchCell) {
          reachMode = 3;
          break;
        }
      }
    }
    if (reachMode === 0) continue;

    // Raw value of the slam / zone shove
    let val = rules.repulsorDmg * mult;
    if (slams) {
      val += rules.wallSlamDmg * mult;
      // Follow-up value of 3-tick stun (guaranteed ranged if ready within stun window!)
      const followRanged = attacker.cdRanged <= rules.wallSlamStun ? rules.rangedDmg * mult * 0.85 : 4.0;
      val += followRanged + 4.5;
    }
    if (endOut > curOut) {
      val += (endOut - curOut) * rules.zoneDmgBase * (slams ? 2.2 : 1.4);
    }
    if (reachMode === 3) val -= 3.5; // attacker must spend dash
    if (attacker.cdRepulsor === 1) val *= 0.55; // 1 tick warning

    // Discount by defender's ability to escape
    let prob = 0.22;
    if (defLock > 0) prob = 0.96; // stunned or recovering -> sitting duck!
    else if (defMoveLocked && !defDashReady) prob = 0.90; // move-locked, no dash -> doomed!
    else if (defMoveLocked && defDashReady) prob = 0.45; // forced to burn dash (or eat slam)
    else if (!defDashReady) prob = 0.32;

    const threat = val * prob;
    if (threat > bestThreat) bestThreat = threat;
  }

  return bestThreat;
}

/**
 * Full tactical & strategic evaluation of `state` from f0's (our) perspective.
 * Units are roughly in HP-equivalents.
 */
export function evalState(
  geo: MapGeo,
  rules: SimRules,
  state: SimState,
  sc: EvalScratch,
  oppVisible: boolean,
): number {
  const f0 = state.f0;
  const f1 = state.f1;
  const tick = state.tick;

  // 1. Terminal outcomes
  if (state.winner !== 0) {
    if (state.winner === f0.id) return 5000 - tick * 0.2;
    if (state.winner === f1.id) return -5000 + tick * 0.2;
    return 0; // draw
  }
  if (!f0.alive && !f1.alive) return 0;
  if (!f0.alive) return -5000 + tick * 0.2;
  if (!f1.alive) return 5000 - tick * 0.2;

  let score = 0;

  // 2. HP & survival curve
  const hpDiff = f0.hp - f1.hp;
  score += hpDiff * 1.15;
  if (f0.hp <= 45) score -= (45 - f0.hp) * 0.35;
  if (f0.hp <= 22) score -= 14;
  if (f1.hp <= 45) score += (45 - f1.hp) * 0.35;
  if (f1.hp <= 22) score += 14;

  // Late-game tiebreak awareness
  if (tick >= 480) {
    score += Math.max(-15, Math.min(15, (f0.damageDealt - f1.damageDealt) * 0.08));
  }

  // 3. Exact multi-tick projectile & frostburst escape-cost DP
  buildHazardGrids(geo, rules, state, sc);
  if (sc.hasHazards) {
    const esc0 = sc.hasHaz0 ? minEscapeCost(geo, rules, f0, f1.pos, tick, state.zoneRadius, sc.dmg0, sc.haz0, sc.slow0, sc) : 0;
    const esc1 = sc.hasHaz1 ? minEscapeCost(geo, rules, f1, f0.pos, tick, state.zoneRadius, sc.dmg1, sc.haz1, sc.slow1, sc) : 0;

    // Incoming hazard hurts us slightly more than outgoing helps (risk aversion against lethal)
    const myLethalMult = esc0 >= f0.hp ? 2.5 : 1.08;
    const oppLethalMult = esc1 >= f1.hp ? 1.8 : 0.96;
    score -= esc0 * myLethalMult;
    score += esc1 * oppLethalMult;
  }

  const dFight = geo.dist(f0.pos, f1.pos);
  const hasLos = geo.hasLOS(f0.pos, f1.pos);
  const myPow = powerMult(rules, f0, tick);
  const oppPow = powerMult(rules, f1, tick);
  const oppSlowHere = sc.hasAreas ? sc.slow1[f1.pos] : 0;
  const mySlowHere = sc.hasAreas ? sc.slow0[f0.pos] : 0;

  // 4. Slow-lock -> ranged follow-up combo (slowed step = move_cd 4 -> undodgeable up to d=6 when dash is down!)
  if (oppSlowHere >= 2) {
    const oppDashLocked = f1.cdDash >= 4 || f1.state === STATE_STUNNED;
    if (oppDashLocked) {
      if (hasLos && dFight <= 6 && f0.cdRanged <= 2) {
        score += (f1.state === STATE_STUNNED ? 8.5 : 6.5) * myPow;
      } else {
        score += 1.2;
      }
    }
  }
  if (mySlowHere >= 2) {
    const myDashLocked = f0.cdDash >= 4 || f0.state === STATE_STUNNED;
    if (myDashLocked) {
      if (hasLos && dFight <= 6 && f1.cdRanged <= 2) {
        score -= 9.5 * oppPow;
      } else {
        score -= 4.0;
      }
    } else if (f0.cdDash > 0) {
      if (hasLos && dFight <= 6 && f1.cdRanged <= 2) {
        score -= 4.5 * oppPow;
      } else {
        score -= 1.8;
      }
    } else {
      if (hasLos && dFight <= 6 && f1.cdRanged <= 2) {
        score -= 1.4 * oppPow;
      } else {
        score -= 0.5;
      }
    }
  }

  // 5. Stun & dash-recovery punishment (both directions)
  const myLock = (f0.state === STATE_RECOVERING || f0.state === STATE_STUNNED)
    ? Math.max(0, f0.stateEnd - tick + 1) : 0;
  const oppLock = (f1.state === STATE_RECOVERING || f1.state === STATE_STUNNED)
    ? Math.max(0, f1.stateEnd - tick + 1) : 0;

  if (oppLock > 0) {
    score += f1.state === STATE_RECOVERING && oppLock === 1 ? 3.2 : oppLock * 4.0;
    if (hasLos && dFight <= 2 * oppLock && f0.cdRanged < oppLock) {
      score += rules.rangedDmg * myPow * 0.85;
    }
    if (f0.cdFrost === 0 && oppSlowHere === 0 && dFight <= rules.frostRange && hasLos && f1.cdDash >= 3) {
      score += 7.0;
    }
  }
  if (myLock > 0) {
    score -= f0.state === STATE_RECOVERING && myLock === 1 ? 3.2 : myLock * 4.5;
    if (hasLos && dFight <= 2 * myLock && f1.cdRanged < myLock) {
      score -= rules.rangedDmg * oppPow * 0.90;
    }
    if (f1.cdFrost === 0 && mySlowHere === 0 && dFight <= rules.frostRange && hasLos && f0.cdDash >= 3) {
      score -= 7.5;
    }
  }

  // 6. 4-tile Dash + Repulsor wall-slam threat & offense
  if (oppVisible || dFight <= 6) {
    const slamOnUs = nextTickRepulsorThreat(geo, rules, f1, f0, tick, state.zoneRadius);
    const slamOnOpp = nextTickRepulsorThreat(geo, rules, f0, f1, tick, state.zoneRadius);
    score -= slamOnUs * (geo.isOpenArena ? 1.15 : 1.25);
    score += slamOnOpp * 0.90;
  }

  // 7. Ranged exposure when move-locked (d <= 6) & cdMove=0 dodge-readiness preservation (d = 3..6)
  if (hasLos && dFight <= 6 && oppVisible) {
    const flightTicks = Math.max(0, Math.ceil(dFight / rules.rangedSpeed) - 1);
    // Blend v3 (ladder data 2026-11-28): caught mid-step at d3-6 while the enemy holds a shot is Neon's biggest
    // arena leak (direct shots on a move-locked target hit 95%). Count cdMove == flightTicks too, and weigh it more.
    if (f1.cdRanged === 0 && oppLock === 0 && f0.cdMove >= flightTicks && f0.cdMove > 0 && myLock === 0) {
      const hitChance = f0.cdDash === 0 ? 0.42 : 0.85;
      const rangeWeight = dFight <= 2 ? 0.78 : (dFight <= 4 ? 0.70 : 0.60);
      score -= rules.rangedDmg * oppPow * hitChance * rangeWeight;
    }
    if (f0.cdRanged === 0 && myLock === 0 && f1.cdMove > flightTicks && oppLock === 0) {
      const hitChance = f1.cdDash === 0 ? 0.42 : 0.82;
      const rangeWeight = dFight <= 2 ? 0.72 : (dFight <= 4 ? 0.50 : 0.38);
      score += rules.rangedDmg * myPow * hitChance * rangeWeight;
    }
    const wallTrapRisk = !geo.isOpenArena && f1.cdRepulsor <= 2 && dFight <= 4 && geo.wallSlamExposure[f0.pos] >= 2;
    if (
      dFight >= 3 && f1.cdRanged <= 1 && oppLock === 0 && myLock === 0 &&
      mySlowHere === 0 && (!sc.hasHaz0 || sc.haz0[f0.pos] === 0) && !wallTrapRisk
    ) {
      if (f0.cdMove === 0 && (f0.cdRepulsor > 0 || dFight > 3)) {
        const b = geo.isOpenArena ? (f1.cdRanged === 0 ? 2.7 : 1.9) : (f1.cdRanged === 0 ? 1.1 : 0.7);
        score += b;
      } else if (f1.cdRanged === 1 && f0.cdMove > flightTicks) {
        score -= 1.0;
      }
    }
  }

  // 8. Cooldown & resource economy
  // Dash readiness: keep opening dash protected (ticks 0..15), while mid/late total dash burn
  // (~12.8 HP including 3.2 recovery) stays below a 12-dmg hit (13.8 HP) without wasting dashes vs slams.
  const dashBaseVal = tick < 16 ? 11.5 : 7.8;
  score += f0.cdDash === 0 ? dashBaseVal : (dashBaseVal * (1 - f0.cdDash / rules.dashCd) - 2.4);
  score -= f1.cdDash === 0 ? (dashBaseVal * 0.85) : (dashBaseVal * 0.85 * (1 - f1.cdDash / rules.dashCd) - 2.0);

  // Weapon cooldown opportunity cost (naturally prevents blind d=3..4 ranged spam without hard-gating!)
  const rangedOppCost = dFight >= 7 ? 0.30 : (dFight >= 3 && dFight <= 5 ? 0.62 : 0.45);
  score -= f0.cdRanged * rangedOppCost;
  score += f1.cdRanged * 0.38;
  score -= f0.cdFrost * 0.30;
  score += f1.cdFrost * 0.22;
  score -= f0.cdRepulsor * 0.22;
  score += f1.cdRepulsor * 0.18;

  // Power buff remaining duration
  if (f0.powerUntil >= tick) {
    score += 6.0 + (f0.powerUntil - tick + 1) * 0.38;
  }
  if (f1.powerUntil >= tick) {
    score -= 6.0 + (f1.powerUntil - tick + 1) * 0.38;
  }

  // 9. Pickup control, pre-positioning, multi-pad & denial (strictly monotonic post-grab!)
  let myBestPad = 0;
  let mySecondPad = 0;
  let oppBestPad = 0;
  let oppSecondPad = 0;
  for (let i = 0; i < state.pickups.length; i++) {
    const pad = state.pickups[i];
    const opens = pad.available ? 0 : Math.max(0, pad.respawnTick - tick);
    if (opens > 28) continue;
    const padCenterDist = geo.dist(pad.pos, geo.centerCell);
    const padOut = padCenterDist - state.zoneRadius;
    if (padOut > 1) continue;
    if (opens > 0 && padCenterDist - zoneRadiusAt(rules, geo, tick + opens) > 1) continue;

    const myDist = geo.bfsDist(f0.pos, pad.pos);
    const oppDist = geo.bfsDist(f1.pos, pad.pos);
    const myEta = myDist === 0 ? 0 : f0.cdMove + 1 + (myDist - 1) * rules.moveCd;
    const oppEta = oppDist === 0 ? 0 : f1.cdMove + 1 + (oppDist - 1) * rules.moveCd;

    let myWorth = 0;
    let oppWorth = 0;
    if (pad.isHealth) {
      const myMiss = rules.maxHp - f0.hp;
      const oppMiss = rules.maxHp - f1.hp;
      const myHeal = Math.min(rules.healAmount, myMiss);
      const oppHeal = Math.min(rules.healAmount, oppMiss);
      const myLow = f0.hp <= 45 ? Math.min(myHeal, 45 - f0.hp) * 0.35 : 0;
      const oppLow = f1.hp <= 45 ? Math.min(oppHeal, 45 - f1.hp) * 0.35 : 0;
      myWorth = myHeal * 1.15 + myLow;
      oppWorth = oppHeal * 1.15 + oppLow;
    } else {
      const myRem = f0.powerUntil >= tick ? f0.powerUntil - tick + 1 : 0;
      const oppRem = f1.powerUntil >= tick ? f1.powerUntil - tick + 1 : 0;
      myWorth = 24.0 * (1 - 0.65 * (myRem / rules.powerDuration));
      oppWorth = 24.0 * (1 - 0.65 * (oppRem / rules.powerDuration));
    }
    if (padOut > 0) {
      const zCost = rules.zoneDmgBase * 1.4;
      myWorth = Math.max(0, myWorth - zCost);
      oppWorth = Math.max(0, oppWorth - zCost);
    }

    const myW = pad.isHealth ? 0.80 : 0.74;
    if (myWorth > 1) {
      const delay = opens > myEta ? opens + 0.45 * myEta : myEta;
      const raceBonus = oppEta > myEta + 1 ? 1.15 : (myEta <= oppEta ? 1.04 : (myEta > oppEta + 2 && opens <= oppEta ? 0.50 : 0.90));
      const campBonus = opens > 0 && myDist === 0 && opens <= 2 ? myWorth * 0.22 : 0;
      const val = ((myWorth * raceBonus) / (1 + 0.10 * delay) + campBonus) * myW;
      if (val > myBestPad) { mySecondPad = myBestPad; myBestPad = val; }
      else if (val > mySecondPad) { mySecondPad = val; }
    }
    if (oppWorth > 1) {
      const delay = opens > oppEta ? opens + 0.45 * oppEta : oppEta;
      const raceBonus = myEta < oppEta ? 0.68 : (oppEta <= myEta ? 1.12 : 0.95);
      const val = (oppWorth * raceBonus) / (1 + 0.10 * delay);
      if (val > oppBestPad) { oppSecondPad = oppBestPad; oppBestPad = val; }
      else if (val > oppSecondPad) { oppSecondPad = val; }
    }
  }
  score += myBestPad + mySecondPad * 0.22 - oppBestPad * 0.70 - oppSecondPad * 0.14;

  // 10. Zone safety & upcoming shrink (includes ticksOutside escalation!)
  const myCenterDist = geo.dist(f0.pos, geo.centerCell);
  const oppCenterDist = geo.dist(f1.pos, geo.centerCell);
  if (myCenterDist > state.zoneRadius) {
    const stepsBack = geo.stepsToZone(f0.pos, geo.centerCell, state.zoneRadius);
    const ticksOut = Math.max(1, f0.cdMove + (stepsBack - 1) * rules.moveCd);
    const zoneRate = rules.zoneDmgBase + rules.zoneDmgStep * idiv(f0.ticksOutside, rules.zoneDmgStepTicks);
    const zoneCost = ticksOut * zoneRate + (myCenterDist - state.zoneRadius) * 3.5;
    score -= zoneCost;
    if (f0.hp <= ticksOut * zoneRate) score -= 45;
  }
  if (oppCenterDist > state.zoneRadius) {
    const stepsBack = geo.stepsToZone(f1.pos, geo.centerCell, state.zoneRadius);
    const ticksOut = Math.max(1, f1.cdMove + (stepsBack - 1) * rules.moveCd);
    const oppZoneRate = rules.zoneDmgBase + rules.zoneDmgStep * idiv(f1.ticksOutside, rules.zoneDmgStepTicks);
    score += ticksOut * oppZoneRate * 0.85;
  }

  // Anticipate next shrink (18 ticks ahead)
  const futureRad = zoneRadiusAt(rules, geo, tick + 18);
  if (futureRad < state.zoneRadius) {
    if (myCenterDist > futureRad) score -= (myCenterDist - futureRad) * 3.2;
    if (oppCenterDist > futureRad) score += (oppCenterDist - futureRad) * 2.0;
  }

  // Centre control & edge avoidance (strong on open arena-21; gentle on walled maps)
  if (state.zoneRadius <= 5) {
    score -= myCenterDist * (1.2 + (5 - state.zoneRadius) * 0.35);
    score += oppCenterDist * 0.7;
  } else if (geo.isOpenArena) {
    score -= myCenterDist * 0.34;
    if (myCenterDist > 4) {
      const over = myCenterDist - 4;
      score -= over * over * 0.12;
    }
    score += oppCenterDist * 0.16;
    if (oppCenterDist > 4) {
      const over = oppCenterDist - 4;
      score += over * over * 0.06;
    }
  } else {
    score -= myCenterDist * 0.16;
    if (myCenterDist >= 9) score -= (myCenterDist - 8) * 0.8;
  }

  // 11. Combat spacing, cover & wall-slam geometry
  const bfsFight = geo.bfsDist(f0.pos, f1.pos);
  let prefRange = 3.2;
  if (myPow > oppPow) prefRange = 2.3;
  else if (oppPow > myPow) prefRange = 5.4;
  else if (hpDiff >= 22) prefRange = 4.5;
  else if (hpDiff <= -22) prefRange = 2.5;
  if (f0.cdRanged === 0 && f1.cdRanged > 1) prefRange = Math.max(2.0, prefRange - 0.8);
  else if (f1.cdRanged === 0 && f0.cdRanged > 1) prefRange += 0.9;
  if (f0.cdRepulsor > 2 && f1.cdRepulsor <= 1 && geo.wallSlamExposure[f0.pos] >= 2) {
    prefRange = Math.max(prefRange, 3.6);
  }
  if (state.zoneRadius <= 4) {
    prefRange = Math.min(prefRange, state.zoneRadius * 1.35);
  }

  if (tick >= 20 || oppVisible) {
    const spacingW = state.zoneRadius <= 3 ? 0.35 : 0.65;
    score -= Math.abs(bfsFight - prefRange) * spacingW;
  }

  // Cover when ahead or enemy ranged is ready / power-buffed; press LOS when we hold power
  // Never reward hugging high-slam pillars right next to an enemy with repulsor ready, or stepping outside zone!
  if (!geo.isOpenArena && dFight <= 8 && myCenterDist <= state.zoneRadius) {
    if (!hasLos) {
      const slamTrap = dFight <= 4 && f1.cdRepulsor <= 2 && geo.wallSlamExposure[f0.pos] >= 3;
      if (myPow > oppPow && f0.hp > 60 && f1.cdRepulsor > 1) score -= 1.2;
      else if (oppPow > myPow && !slamTrap) score += 3.2;
      else if (f1.cdRanged <= 1 && f0.cdRanged >= 2 && !slamTrap) score += 2.2;
      else if (hpDiff >= 20 && !slamTrap) score += 1.6;
      else if (hpDiff < 0 && myPow >= oppPow) score -= 1.2;
    }
  }

  // Penalty for hugging walls when close to enemy with repulsor up
  if (dFight <= 5) {
    if (f1.cdRepulsor <= 2) {
      const wMult = geo.isOpenArena ? 0.55 : (f0.cdDash > 0 ? 1.00 : 0.72);
      score -= geo.wallSlamExposure[f0.pos] * wMult;
    } else if (!geo.isOpenArena && f0.cdDash > 0 && f1.cdRepulsor <= 3) {
      score -= geo.wallSlamExposure[f0.pos] * 0.30;
    }
    if (f0.cdRepulsor <= 2) score += geo.wallSlamExposure[f1.pos] * 0.40;
  }

  return score;
}
