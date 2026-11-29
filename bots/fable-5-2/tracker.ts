// Per-match belief state & exact SimState reconstruction from Observation + Match.
// Strictly isolated per (match, seat), idempotent on repeated ticks, resilient to reconnects.

// geo.ts is not published: it holds the shipped map data and grid math taken from the Victris
// simulator, which has no public licence. This bot does not load without it. See bots/README.md.
import {
  MapGeo,
  FALLBACK_MAPS,
  getMapGeo,
  DIRS,
  DIR_TO_IDX,
  SUB,
  octantIdx,
} from "./geo.ts";
// sim.ts is not published: it re-implements the Victris match rules for look-ahead, and the
// Victris engine has no public licence. This bot does not load without it. See bots/README.md.
import {
  extractRules,
  advanceProjectileInPlace,
  STATE_IDLE,
  STATE_DASHING,
  STATE_RECOVERING,
  STATE_STUNNED,
  STATE_DEAD,
  type SimRules,
  type SimFighter,
  type SimProjectile,
  type SimArea,
  type SimPickup,
  type SimState,
} from "./sim.ts";
import { createEvalScratch, type EvalScratch } from "./eval.ts";

export interface RawObservation {
  tick: number;
  self: {
    id?: number;
    pos: [number, number];
    hp: number;
    max_hp: number;
    state: string;
    state_ticks_left?: number;
    slow_ticks_left?: number;
    buffs?: Record<string, number>;
    cooldowns: Record<string, number>;
  };
  enemies: {
    id?: number;
    pos: [number, number];
    hp?: number;
    dash_cooldown: number;
    state?: string;
    state_ticks_left?: number;
    slow_ticks_left: number;
    buffs?: Record<string, number>;
  }[];
  projectiles?: {
    id: number;
    pos: [number, number];
    exact_pos: [number, number];
    origin: [number, number];
    target: [number, number];
    speed: number;
    owner: number;
    damage: number;
    attack: string;
    bounces_left: number;
  }[];
  areas?: {
    id: number;
    owner: number;
    attack: string;
    pos: [number, number];
    damage: number;
    radius: number;
    slow?: number;
    ticks_left: number;
    tiles: [number, number][];
  }[];
  moves: { dir: string; tile: [number, number] }[];
  dashes: { dir: string; tile: [number, number]; distance?: number }[];
  danger: { tile: [number, number]; tick: number; attack?: string; owner?: number; damage?: number; source?: string }[];
  pickups: { id?: number; pos: [number, number]; kind: string; ready_in: number }[];
  zone: { center: [number, number]; radius: number; next_radius: number | null; shrinks_in: number | null };
  events?: any[];
}

export interface RawMatch {
  id: string;
  rules: any;
  hello?: {
    match_id?: string;
    bot_id?: number;
    map?: string[];
    map_name?: string;
    pickups?: { id: number; pos: [number, number]; kind: string }[];
    seed_public?: number;
    rules?: any;
  };
}

export interface Turn {
  move?: "N" | "NE" | "E" | "SE" | "S" | "SW" | "W" | "NW";
  dash?: "N" | "NE" | "E" | "SE" | "S" | "SW" | "W" | "NW";
  attack?: { name: string; target?: [number, number] };
}

export interface MatchTracker {
  matchId: string;
  seat: number;
  seedSalt: number;
  geo: MapGeo;
  fallbackMaps: MapGeo[] | null;
  rules: SimRules;
  lastTick: number;
  lastTurn: Turn;
  prevMyPos: number;
  myLastDir: number;
  prevPlannedPos: number;
  prevMyWasMove: boolean;
  myTicksOutside: number;
  oppTicksOutside: number;
  myDamageDealt: number;
  oppDamageDealt: number;
  oppId: number;
  oppVisible: boolean;
  oppConsecVisible: number;
  oppSeenTick: number;
  oppPos: number;
  oppHp: number;
  oppState: number;
  oppStateEnd: number;
  oppCdMove: number;
  oppCdDash: number;
  oppCdRanged: number;
  oppCdFrost: number;
  oppCdRepulsor: number;
  oppPowerUntil: number;
  oppWasSlowed: boolean;
  oppLastDir: number;
  pickups: SimPickup[];
  trackedProjs: Map<number, SimProjectile>;
  trackedAreas: Map<number, SimArea>;
  fogBelief: Float32Array;
  fogInitialized: boolean;
  evalScratch: EvalScratch;
  nextId: number;
  // Lightweight online opponent tendencies (for mild prior blending, never hard-coding)
  oppMoveOps: number;
  oppMovesTaken: number;
  oppDirectShots: number;
  oppTotalShots: number;
}

function hashSeed(seedPublic: number, matchId: string, seat: number): number {
  let h = (2166136261 ^ (seedPublic | 0) ^ Math.imul(seat | 0, 16777619)) >>> 0;
  for (let i = 0; i < matchId.length; i++) {
    h = Math.imul(h ^ matchId.charCodeAt(i), 16777619) >>> 0;
  }
  return h;
}

export function detHash(salt: number, tick: number, idx: number): number {
  let n = (salt ^ Math.imul(tick + 17, 0x85ebca6b) ^ Math.imul(idx + 31, 0xc2b2ae35)) >>> 0;
  n = Math.imul(n ^ (n >>> 16), 0x21f0aaad) >>> 0;
  n = Math.imul(n ^ (n >>> 15), 0x735a2d97) >>> 0;
  return ((n ^ (n >>> 15)) >>> 0) / 4294967296;
}

function parseState(s: string | undefined): number {
  if (s === "dashing") return STATE_DASHING;
  if (s === "recovering") return STATE_RECOVERING;
  if (s === "stunned") return STATE_STUNNED;
  if (s === "dead") return STATE_DEAD;
  return STATE_IDLE;
}

export function createTracker(match: RawMatch, obs: RawObservation): MatchTracker {
  const rules = extractRules(match.rules ?? match.hello?.rules);
  const seat = obs.self.id ?? match.hello?.bot_id ?? 1;
  const oppId = seat === 1 ? 2 : 1;
  let geo: MapGeo;
  let fallbackMaps: MapGeo[] | null = null;
  if (match.hello?.map && Array.isArray(match.hello.map) && match.hello.map.length >= 11) {
    geo = getMapGeo(match.hello.map);
  } else {
    fallbackMaps = [...FALLBACK_MAPS];
    geo = fallbackMaps[0];
  }

  const pickups: SimPickup[] = [];
  if (match.hello?.pickups && match.hello.pickups.length > 0) {
    for (const p of match.hello.pickups) {
      pickups.push({
        id: p.id,
        pos: geo.cell(p.pos[0], p.pos[1]),
        isHealth: p.kind === "health",
        available: obs.tick >= rules.pickupFirstSpawn,
        respawnTick: rules.pickupFirstSpawn,
      });
    }
  } else {
    const defCoords: [number, number, boolean][] = [
      [10, 2, true],
      [10, 18, true],
      [10, 8, false],
      [10, 12, false],
    ];
    for (let i = 0; i < defCoords.length; i++) {
      const [x, y, isHealth] = defCoords[i];
      if (geo.isOpenXY(x, y)) {
        pickups.push({
          id: i + 1,
          pos: geo.cell(x, y),
          isHealth,
          available: obs.tick >= rules.pickupFirstSpawn,
          respawnTick: rules.pickupFirstSpawn,
        });
      }
    }
  }

  const myX = obs.self.pos[0];
  const myY = obs.self.pos[1];
  const guessOppX = myY === 10 && (myX === 3 || myX === 17) ? 20 - myX : geo.width - 1 - myX;
  const guessOppY = myY;
  const oppPos = geo.isOpenXY(guessOppX, guessOppY) ? geo.cell(guessOppX, guessOppY) : geo.centerCell;

  const fogBelief = new Float32Array(geo.cells);
  fogBelief[oppPos] = 1.0;

  return {
    matchId: match.id ?? match.hello?.match_id ?? "unknown",
    seat,
    seedSalt: hashSeed(match.hello?.seed_public ?? 0, match.id ?? "", seat),
    geo,
    fallbackMaps,
    rules,
    lastTick: -1,
    lastTurn: {},
    prevMyPos: geo.cell(myX, myY),
    myLastDir: -1,
    prevPlannedPos: -1,
    prevMyWasMove: false,
    myTicksOutside: 0,
    oppTicksOutside: 0,
    myDamageDealt: 0,
    oppDamageDealt: 0,
    oppId,
    oppVisible: false,
    oppConsecVisible: 0,
    oppSeenTick: -999,
    oppPos,
    oppHp: rules.maxHp,
    oppState: STATE_IDLE,
    oppStateEnd: 0,
    oppCdMove: 0,
    oppCdDash: 0,
    oppCdRanged: 0,
    oppCdFrost: 0,
    oppCdRepulsor: 0,
    oppPowerUntil: -1,
    oppWasSlowed: false,
    oppLastDir: -1,
    pickups,
    trackedProjs: new Map(),
    trackedAreas: new Map(),
    fogBelief,
    fogInitialized: myY === 10 && (myX === 3 || myX === 17),
    evalScratch: createEvalScratch(geo.cells),
    nextId: 1000,
    oppMoveOps: 4,
    oppMovesTaken: 2.2,
    oppDirectShots: 2,
    oppTotalShots: 4,
  };
}

function recognizeFallbackMap(tr: MatchTracker, obs: RawObservation): void {
  if (!tr.fallbackMaps || tr.fallbackMaps.length <= 1 || obs.self.state !== "idle") return;
  const enemy = obs.enemies.length > 0 ? obs.enemies[0].pos : null;
  const fits = tr.fallbackMaps.filter((g) => {
    const here = g.cell(obs.self.pos[0], obs.self.pos[1]);
    const eCell = enemy ? g.cell(enemy[0], enemy[1]) : -1;
    if ((obs.self.cooldowns.move ?? 0) === 0) {
      for (let d = 0; d < 8; d++) {
        const expected = g.walk(here, d, 1, eCell);
        const found = obs.moves.find((m) => m.dir === DIRS[d]);
        const actual = found ? g.cell(found.tile[0], found.tile[1]) : here;
        if (expected !== actual) return false;
      }
    }
    if ((obs.self.cooldowns.dash ?? 0) === 0) {
      for (let d = 0; d < 8; d++) {
        const expected = g.walk(here, d, tr.rules.dashDist, eCell);
        const found = obs.dashes.find((m) => m.dir === DIRS[d]);
        const actual = found ? g.cell(found.tile[0], found.tile[1]) : here;
        if (expected !== actual) return false;
      }
    }
    return true;
  });
  if (fits.length > 0) {
    tr.fallbackMaps = fits;
    tr.geo = fits[0];
    if (tr.geo.cells !== tr.evalScratch.haz0.length) {
      tr.evalScratch = createEvalScratch(tr.geo.cells);
    }
  }
}

function advanceFogBelief(tr: MatchTracker, myPos: number, zoneRadius: number): void {
  const geo = tr.geo;
  const prev = tr.fogBelief;
  const next = new Float32Array(geo.cells);
  const sight = tr.rules.sightRadius;
  const cx = geo.centerX, cy = geo.centerY;

  for (let c = 0; c < geo.cells; c++) {
    const p = prev[c];
    if (p < 1e-4) continue;
    // Stay weight
    next[c] += p * 0.35;
    // Neighbor step weights (biased slightly toward center if outside zone)
    let deg = 0;
    for (let d = 0; d < 8; d++) {
      if (geo.steps[c * 8 + d] >= 0) deg++;
    }
    if (deg > 0) {
      const share = (p * 0.65) / deg;
      for (let d = 0; d < 8; d++) {
        const nb = geo.steps[c * 8 + d];
        if (nb >= 0) {
          const outsidePen = geo.dist(nb, geo.centerCell) > zoneRadius ? 0.25 : 1.0;
          next[nb] += share * outsidePen;
        }
      }
    } else {
      next[c] += p * 0.65;
    }
  }

  // Zero out cells currently visible to us (since enemy isn't visible!) and walls
  let sum = 0;
  for (let c = 0; c < geo.cells; c++) {
    if (geo.walls[c] || geo.canSee(myPos, c, sight)) {
      next[c] = 0;
    } else {
      sum += next[c];
    }
  }

  if (sum < 1e-6) {
    // Re-seed uniform over all unseen open tiles inside safe zone
    for (let c = 0; c < geo.cells; c++) {
      if (!geo.walls[c] && !geo.canSee(myPos, c, sight) && geo.dist(c, geo.centerCell) <= zoneRadius + 1) {
        const dc = Math.max(Math.abs(geo.xs[c] - cx), Math.abs(geo.ys[c] - cy));
        next[c] = 1 / (1 + 0.15 * dc);
        sum += next[c];
      }
    }
  }
  if (sum > 0) {
    const inv = 1 / sum;
    let bestCell = tr.oppPos;
    let bestW = -1;
    for (let c = 0; c < geo.cells; c++) {
      const v = next[c] * inv;
      next[c] = v;
      if (v > bestW) {
        bestW = v;
        bestCell = c;
      }
    }
    tr.oppPos = bestCell;
  }
  tr.fogBelief = next;
}

export function updateTracker(tr: MatchTracker, obs: RawObservation): void {
  recognizeFallbackMap(tr, obs);
  const geo = tr.geo;
  const rules = tr.rules;
  const t = obs.tick;
  const dt = tr.lastTick >= 0 ? Math.max(1, t - tr.lastTick) : 0;
  const consecutive = tr.lastTick >= 0 && t === tr.lastTick + 1;
  const myPos = geo.cell(obs.self.pos[0], obs.self.pos[1]);
  const myId = tr.seat;

  // Decrement tracked opponent cooldowns by dt
  if (dt > 0) {
    tr.oppCdMove = Math.max(0, tr.oppCdMove - dt);
    tr.oppCdDash = Math.max(0, tr.oppCdDash - dt);
    tr.oppCdRanged = Math.max(0, tr.oppCdRanged - dt);
    tr.oppCdFrost = Math.max(0, tr.oppCdFrost - dt);
    tr.oppCdRepulsor = Math.max(0, tr.oppCdRepulsor - dt);
    if ((tr.oppState === STATE_RECOVERING || tr.oppState === STATE_STUNNED) && tr.oppStateEnd < t) {
      tr.oppState = STATE_IDLE;
    }
    if (tr.oppPowerUntil >= 0 && tr.oppPowerUntil < t) {
      tr.oppPowerUntil = -1;
    }
  }

  // Process events from tick t - 1
  let oppDashed = false;
  let oppPushed = false;
  let myDisplaced = false;
  let myRejected = false;
  let myTookZone = false;
  let oppTookZone = false;
  let oppKnockbackFrom = -1;
  let oppKnockbackTo = -1;
  let oppFogDmgTaken = 0;

  for (const ev of obs.events ?? []) {
    if (ev.kind === "attack" && ev.fighter !== myId) {
      const atk = ev.attack;
      if (atk === "ranged") tr.oppCdRanged = Math.max(0, rules.rangedCd - 1);
      else if (atk === "frostburst") tr.oppCdFrost = Math.max(0, rules.frostCd - 1);
      else if (atk === "repulsor") tr.oppCdRepulsor = Math.max(0, rules.repulsorCd - 1);
    } else if (ev.kind === "repulse" && ev.owner !== myId) {
      tr.oppCdRepulsor = Math.max(0, rules.repulsorCd - 1);
    } else if (ev.kind === "dash" && ev.fighter !== myId) {
      oppDashed = true;
      tr.oppCdDash = Math.max(0, rules.dashCd - 1);
    } else if (ev.kind === "knockback") {
      if (ev.target === myId) myDisplaced = true;
      else {
        oppPushed = true;
        if (Array.isArray(ev.from)) oppKnockbackFrom = geo.cell(ev.from[0], ev.from[1]);
        if (Array.isArray(ev.to)) oppKnockbackTo = geo.cell(ev.to[0], ev.to[1]);
      }
    } else if (ev.kind === "zone_damage") {
      if (ev.fighter === myId) myTookZone = true;
      else {
        oppTookZone = true;
        oppFogDmgTaken += ev.damage ?? 0;
      }
    } else if (ev.kind === "rejected" && ev.fighter === myId) {
      myRejected = true;
    } else if (ev.kind === "hit" || ev.kind === "wall_slam") {
      const dmg = ev.damage ?? 0;
      if (ev.attacker === myId && ev.target !== myId) tr.myDamageDealt += dmg;
      else if (ev.attacker !== myId && ev.target === myId) tr.oppDamageDealt += dmg;
      if (ev.target !== myId) oppFogDmgTaken += dmg;
    } else if (ev.kind === "collision" && Array.isArray(ev.fighters)) {
      const dmg = ev.damage ?? 0;
      if (ev.fighters.includes(tr.oppId)) oppFogDmgTaken += dmg;
    } else if (ev.kind === "pickup" && Array.isArray(ev.pos)) {
      const pc = geo.cell(ev.pos[0], ev.pos[1]);
      for (const pad of tr.pickups) {
        if (pad.pos === pc) {
          pad.available = false;
          pad.respawnTick = (t - 1) + (pad.isHealth ? rules.healRespawn : rules.powerRespawn);
        }
      }
    } else if (ev.kind === "projectile_end" && typeof ev.projectile === "number") {
      tr.trackedProjs.delete(ev.projectile);
    } else if (ev.kind === "projectile_spawn" && ev.owner !== myId && Array.isArray(ev.pos) && Array.isArray(ev.target) && consecutive) {
      const vx = ev.target[0] - ev.pos[0];
      const vy = ev.target[1] - ev.pos[1];
      const dx = geo.xs[tr.prevMyPos] - ev.pos[0];
      const dy = geo.ys[tr.prevMyPos] - ev.pos[1];
      const direct = vx * dy === vy * dx && (vx * dx + vy * dy) > 0;
      tr.oppDirectShots = 0.92 * tr.oppDirectShots + (direct ? 1 : 0);
      tr.oppTotalShots = 0.92 * tr.oppTotalShots + 1;
    }
  }

  // Track exact myTicksOutside from Phase-6 zone_damage events (avoids shrink-tick off-by-1)
  if (t === 0) {
    tr.myTicksOutside = 0;
  } else if (myTookZone) {
    tr.myTicksOutside = consecutive ? tr.myTicksOutside + 1 : 1;
  } else {
    tr.myTicksOutside = 0;
  }

  // Update opponent state from obs.enemies
  const enemy = obs.enemies.length > 0 ? obs.enemies[0] : null;
  if (enemy) {
    const newPos = geo.cell(enemy.pos[0], enemy.pos[1]);
    const prevPos = tr.oppPos;
    const wasVisible = tr.oppVisible && tr.oppSeenTick === t - 1;
    if (enemy.id !== undefined) tr.oppId = enemy.id;

    // Detect opponent step & contested step for exact oppCdMove tracking (including across repulsor knockbacks!)
    const postMovePos = oppPushed && oppKnockbackFrom >= 0 ? oppKnockbackFrom : newPos;
    if (wasVisible && consecutive) {
      const movedDist = geo.dist(prevPos, postMovePos);
      const contested =
        !oppDashed && !myDisplaced && !myRejected &&
        tr.prevMyWasMove && myPos === tr.prevMyPos && postMovePos === prevPos &&
        tr.prevPlannedPos >= 0 && geo.dist(prevPos, tr.prevPlannedPos) === 1;
      if (!oppDashed && tr.oppState === STATE_IDLE && tr.oppCdMove === 0) {
        const stepped = movedDist === 1 || contested;
        tr.oppMoveOps = 0.95 * tr.oppMoveOps + 1;
        tr.oppMovesTaken = 0.95 * tr.oppMovesTaken + (stepped ? 1 : 0);
      }
      if (!oppDashed && (movedDist === 1 || contested)) {
        tr.oppCdMove = rules.moveCd + (tr.oppWasSlowed ? rules.frostSlow : 0) - 1;
        const targetCell = contested ? tr.prevPlannedPos : postMovePos;
        tr.oppLastDir = octantIdx(geo.xs[prevPos], geo.ys[prevPos], geo.xs[targetCell], geo.ys[targetCell]);
      } else if (oppDashed) {
        tr.oppLastDir = octantIdx(geo.xs[prevPos], geo.ys[prevPos], geo.xs[postMovePos], geo.ys[postMovePos]);
      } else if (tr.oppState === STATE_IDLE && tr.oppCdMove === 0) {
        // Enemy was free to move and chose to stand still -> clear stale direction
        tr.oppLastDir = -1;
      }
    } else {
      // Enemy just entered sight from fog (or reconnect gap): clear stale direction!
      tr.oppLastDir = -1;
      // If we could already see postMovePos on tick t-1 and enemy wasn't visible, enemy MUST have stepped onto it!
      if (!wasVisible && consecutive && !oppDashed && geo.canSee(tr.prevMyPos, postMovePos, rules.sightRadius)) {
        // Check if every unseen neighbor enemy could have stepped from was inside our active frostburst on tick t-1
        let unseenNeighbors = 0;
        let slowedNeighbors = 0;
        const prevT = t - 1;
        for (let d = 0; d < 8; d++) {
          const nb = geo.steps[postMovePos * 8 + d];
          if (nb < 0 || geo.canSee(tr.prevMyPos, nb, rules.sightRadius)) continue;
          unseenNeighbors++;
          for (const area of tr.trackedAreas.values()) {
            if (area.owner === myId && prevT > area.launchedTick && prevT <= area.explodesTick) {
              let hitNb = false;
              const tiles = area.tiles;
              for (let j = 0; j < tiles.length; j++) {
                if (tiles[j] === nb) { hitNb = true; break; }
              }
              if (hitNb) {
                slowedNeighbors++;
                break;
              }
            }
          }
        }
        const wasSlowedFromFog = unseenNeighbors > 0 && slowedNeighbors === unseenNeighbors;
        tr.oppCdMove = Math.max(tr.oppCdMove, rules.moveCd + (wasSlowedFromFog ? rules.frostSlow : 0) - 1);
      }
    }

    tr.oppConsecVisible = wasVisible && consecutive ? tr.oppConsecVisible + 1 : 1;
    tr.oppVisible = true;
    tr.oppSeenTick = t;
    tr.oppPos = newPos;
    if (enemy.hp !== undefined) tr.oppHp = enemy.hp;
    tr.oppCdDash = enemy.dash_cooldown;
    tr.oppState = parseState(enemy.state);
    const stl = enemy.state_ticks_left ?? 0;
    tr.oppStateEnd = (tr.oppState === STATE_RECOVERING || tr.oppState === STATE_STUNNED) && stl > 0
      ? t + stl - 1
      : 0;
    tr.oppPowerUntil = enemy.buffs?.power !== undefined ? t + enemy.buffs.power - 1 : -1;
    tr.oppWasSlowed = enemy.slow_ticks_left > 0;

    if (t === 0) {
      tr.oppTicksOutside = 0;
    } else if (oppTookZone) {
      tr.oppTicksOutside = consecutive ? tr.oppTicksOutside + 1 : 1;
    } else {
      tr.oppTicksOutside = 0;
    }

    // Collapse fog belief to exact position
    tr.fogBelief.fill(0);
    tr.fogBelief[newPos] = 1.0;
    tr.fogInitialized = true;
  } else {
    tr.oppVisible = false;
    tr.oppConsecVisible = 0;
    tr.oppLastDir = -1;
    if (oppFogDmgTaken > 0) {
      tr.oppHp = Math.max(1, tr.oppHp - oppFogDmgTaken);
    }
    if (oppKnockbackTo >= 0) {
      tr.fogBelief.fill(0);
      tr.fogBelief[oppKnockbackTo] = 1.0;
      tr.oppPos = oppKnockbackTo;
    } else if (dt > 0) {
      for (let k = 0; k < Math.min(dt, 4); k++) {
        advanceFogBelief(tr, myPos, obs.zone.radius);
      }
    }
    if (oppTookZone || geo.dist(tr.oppPos, geo.centerCell) > obs.zone.radius) {
      tr.oppTicksOutside = consecutive ? tr.oppTicksOutside + 1 : 1;
    } else {
      tr.oppTicksOutside = 0;
    }
  }

  // Sync pickups + infer hidden enemy pickup grabs
  for (const p of obs.pickups) {
    const pc = geo.cell(p.pos[0], p.pos[1]);
    let pad = tr.pickups.find((x) => x.pos === pc);
    if (!pad) {
      pad = {
        id: p.id ?? tr.pickups.length + 1,
        pos: pc,
        isHealth: p.kind === "health",
        available: p.ready_in === 0,
        respawnTick: t + p.ready_in,
      };
      tr.pickups.push(pad);
    }
    const newRespawn = t + p.ready_in;
    // If pad became unavailable while enemy was unseen, infer enemy took it!
    if (!enemy && p.ready_in > 0 && newRespawn > pad.respawnTick && pc !== myPos) {
      const takenTick = newRespawn - (pad.isHealth ? rules.healRespawn : rules.powerRespawn);
      if (takenTick >= 0 && takenTick < t && takenTick >= tr.oppSeenTick) {
        tr.oppPos = pc;
        tr.fogBelief.fill(0);
        tr.fogBelief[pc] = 1.0;
        if (pad.isHealth) {
          tr.oppHp = Math.min(rules.maxHp, tr.oppHp + rules.healAmount);
        } else {
          tr.oppPowerUntil = Math.max(tr.oppPowerUntil, takenTick + rules.powerDuration - 1);
        }
        // Propagate belief forward for ticks since grab
        for (let k = 0; k < Math.min(t - takenTick, 4); k++) {
          advanceFogBelief(tr, myPos, obs.zone.radius);
        }
      }
    }
    pad.available = p.ready_in === 0;
    pad.respawnTick = newRespawn;
  }
  // Auto-respawn unseen pads whose respawnTick <= t
  for (const pad of tr.pickups) {
    if (!pad.available && pad.respawnTick <= t) {
      pad.available = true;
    }
  }

  // Sync projectiles (advance unseen tracked projectiles, overwrite with seen ones)
  const seenProjIds = new Set<number>();
  for (const p of obs.projectiles ?? []) {
    const isNew = !tr.trackedProjs.has(p.id);
    seenProjIds.add(p.id);
    if (p.id >= tr.nextId) tr.nextId = p.id + 1;
    const dx = p.target[0] - p.origin[0];
    const dy = p.target[1] - p.origin[1];
    const ax = dx < 0 ? -dx : dx;
    const ay = dy < 0 ? -dy : dy;
    const traveled = ax >= ay
      ? Math.abs(p.exact_pos[0] - p.origin[0] * SUB)
      : Math.abs(p.exact_pos[1] - p.origin[1] * SUB);

    // Infer oppCdRanged and fog firing tile from newly appearing enemy projectiles
    if (isNew && p.owner !== myId && p.speed > 0) {
      const segTicks = Math.max(1, Math.round(traveled / (p.speed * SUB)));
      const unbounced = p.bounces_left >= rules.rangedBounces;
      const elapsed = unbounced ? segTicks : segTicks + 1;
      const inferredCd = Math.max(0, rules.rangedCd - elapsed);
      if (inferredCd > tr.oppCdRanged) tr.oppCdRanged = inferredCd;
      if (!enemy && unbounced && geo.isOpenXY(p.origin[0], p.origin[1])) {
        const fireTick = t - elapsed;
        if (fireTick >= tr.oppSeenTick) {
          const origCell = geo.cell(p.origin[0], p.origin[1]);
          tr.oppPos = origCell;
          tr.fogBelief.fill(0);
          tr.fogBelief[origCell] = 1.0;
          tr.fogInitialized = true;
          for (let k = 0; k < Math.min(elapsed, 4); k++) {
            advanceFogBelief(tr, myPos, obs.zone.radius);
          }
        }
      }
    }

    tr.trackedProjs.set(p.id, {
      id: p.id,
      owner: p.owner,
      ox: p.origin[0],
      oy: p.origin[1],
      tx: p.target[0],
      ty: p.target[1],
      traveled,
      maxTravel: rules.rangedRange,
      posX: p.pos[0],
      posY: p.pos[1],
      exactX: p.exact_pos[0],
      exactY: p.exact_pos[1],
      speed: p.speed,
      damage: p.damage,
      bouncesLeft: p.bounces_left,
    });
  }
  if (dt > 0) {
    for (const [id, proj] of tr.trackedProjs) {
      if (seenProjIds.has(id)) continue;
      let alive = true;
      for (let k = 0; k < Math.min(dt, 4); k++) {
        const res = advanceProjectileInPlace(geo, proj, null, null);
        if (res.end !== 0 && res.end !== 1) {
          alive = false;
          break;
        }
      }
      if (!alive || proj.owner === myId) tr.trackedProjs.delete(id);
    }
  }

  // Sync frostburst areas (and infer oppCdFrost / fog cast region from newly seen enemy areas)
  for (const a of obs.areas ?? []) {
    const isNew = !tr.trackedAreas.has(a.id);
    if (a.id >= tr.nextId) tr.nextId = a.id + 1;
    const posCell = geo.cell(a.pos[0], a.pos[1]);
    const explodesTick = t + a.ticks_left - 1;
    const launchedTick = explodesTick - rules.frostFuse;

    if (isNew && a.owner !== myId) {
      const elapsed = Math.max(1, t - launchedTick);
      const inferredCd = Math.max(0, rules.frostCd - elapsed);
      if (inferredCd > tr.oppCdFrost) tr.oppCdFrost = inferredCd;
      if (!enemy && launchedTick >= tr.oppSeenTick) {
        // Restrict fog belief to unseen open tiles that had range+LOS to cast this frostburst
        const next = new Float32Array(geo.cells);
        let sum = 0;
        const maxR = Math.min(rules.frostRange, rules.sightRadius);
        for (let c = 0; c < geo.cells; c++) {
          if (geo.walls[c] || geo.canSee(myPos, c, rules.sightRadius)) continue;
          if (geo.dist(c, posCell) <= maxR && geo.hasLOS(c, posCell)) {
            const w = tr.fogBelief[c] > 1e-4 ? tr.fogBelief[c] : 1e-3;
            next[c] = w;
            sum += w;
          }
        }
        if (sum > 0) {
          const inv = 1 / sum;
          let bestCell = tr.oppPos;
          let bestW = -1;
          for (let c = 0; c < geo.cells; c++) {
            const v = next[c] * inv;
            next[c] = v;
            if (v > bestW) { bestW = v; bestCell = c; }
          }
          tr.fogBelief = next;
          tr.oppPos = bestCell;
          tr.fogInitialized = true;
          for (let k = 0; k < Math.min(elapsed, 4); k++) {
            advanceFogBelief(tr, myPos, obs.zone.radius);
          }
        }
      }
    }

    tr.trackedAreas.set(a.id, {
      id: a.id,
      owner: a.owner,
      pos: posCell,
      launchedTick,
      explodesTick,
      radius: a.radius,
      damage: a.damage,
      slow: a.slow ?? rules.frostSlow,
      tiles: geo.blastTiles(posCell, a.radius),
    });
  }
  for (const [id, area] of tr.trackedAreas) {
    if (area.explodesTick < t) tr.trackedAreas.delete(id);
  }

  if (consecutive && myPos !== tr.prevMyPos && !myDisplaced && geo.dist(tr.prevMyPos, myPos) === 1) {
    tr.myLastDir = octantIdx(geo.xs[tr.prevMyPos], geo.ys[tr.prevMyPos], geo.xs[myPos], geo.ys[myPos]);
  } else if (consecutive && obs.self.state === "idle" && (obs.self.cooldowns.move ?? 0) === 0) {
    tr.myLastDir = -1;
  }
  tr.prevMyPos = myPos;
}

export function buildSimState(tr: MatchTracker, obs: RawObservation): SimState {
  const geo = tr.geo;
  const t = obs.tick;
  const cd = obs.self.cooldowns;
  const myState = parseState(obs.self.state);
  const myStl = obs.self.state_ticks_left ?? 0;

  const f0: SimFighter = {
    id: tr.seat,
    pos: geo.cell(obs.self.pos[0], obs.self.pos[1]),
    hp: obs.self.hp,
    alive: true,
    state: myState,
    stateEnd: (myState === STATE_RECOVERING || myState === STATE_STUNNED) && myStl > 0 ? t + myStl - 1 : 0,
    cdMove: cd.move ?? 0,
    cdDash: cd.dash ?? 0,
    cdRanged: cd.ranged ?? 0,
    cdFrost: cd.frostburst ?? 0,
    cdRepulsor: cd.repulsor ?? 0,
    powerUntil: obs.self.buffs?.power !== undefined ? t + obs.self.buffs.power - 1 : -1,
    ticksOutside: tr.myTicksOutside,
    invuln: false,
    damageDealt: tr.myDamageDealt,
  };

  const f1: SimFighter = {
    id: tr.oppId,
    pos: tr.oppPos,
    hp: tr.oppHp,
    alive: true,
    state: tr.oppState,
    stateEnd: tr.oppStateEnd,
    cdMove: tr.oppCdMove,
    cdDash: tr.oppCdDash,
    cdRanged: tr.oppCdRanged,
    cdFrost: tr.oppCdFrost,
    cdRepulsor: tr.oppCdRepulsor,
    powerUntil: tr.oppPowerUntil,
    ticksOutside: tr.oppTicksOutside,
    invuln: false,
    damageDealt: tr.oppDamageDealt,
  };

  const projectiles: SimProjectile[] = [];
  for (const p of tr.trackedProjs.values()) {
    projectiles.push({ ...p });
  }
  const areas: SimArea[] = [];
  for (const a of tr.trackedAreas.values()) {
    areas.push(a);
  }
  const pickups: SimPickup[] = tr.pickups.map((p) => ({ ...p }));

  return {
    tick: t,
    f0,
    f1,
    projectiles,
    areas,
    pickups,
    nextId: tr.nextId,
    zoneRadius: obs.zone.radius,
    winner: 0,
  };
}
